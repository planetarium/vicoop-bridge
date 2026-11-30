// Bound on bytes held while inbound WebSocket messages are still being
// assembled (issue #640).
//
// The resident-artifact budget charges a frame once it exists. Before that,
// `ws` buffers a message's bytes per connection until the message is complete,
// up to `maxPayload`. That memory is outside the resident budget, and pausing a
// socket does not return it, so without a bound of its own the process can hold
// up to connections x maxPayload in half-received messages.
//
// This budget tracks, per connection, the bytes read from the transport since
// the last complete message — an upper bound on what the receiver is holding —
// and enforces:
//
//   * a PRE-AUTH cap per connection: a connection that has not authenticated
//     only ever needs to send a hello, so it is closed as soon as it has sent
//     more than that without completing a message. Unauthenticated bytes are
//     kept out of everything below — they have their own small process-wide
//     cap — so a peer that has not authenticated can neither slow down
//     authenticated agents nor be kept from sending its hello.
//
//   * a PROCESS-WIDE cap, by taking messages in one at a time. Many senders
//     starting large messages at the same moment are not misbehaving, and
//     closing them would fail their tasks for nothing. So when the sum crosses
//     the cap, intake is paused on every connection that is in the middle of
//     a message but one — the RUNNER, the one furthest along — which is left
//     to finish. Each time a message completes the next connection gets its
//     turn, and once the sum is back under a low-water mark everyone resumes.
//     Paused connections hold what they had already sent and nothing more. A
//     connection with nothing pending is never paused, so an idle agent keeps
//     answering its heartbeat; it is paused only once it starts a message.
//
//   * eviction only for a sender that does not finish. The runner is closed if
//     it sends nothing for a while or keeps its turn too long, so a sender that
//     stalls mid-message cannot hold intake for everyone. Above a HARD cap
//     (twice the cap) the largest holders are closed regardless. An evicted
//     agent reconnects and its tasks get the ordinary reconnect grace.
//
// The count comes from the transport's public `bytesRead`, sampled when data
// arrives, so nothing here depends on `ws` internals. It runs slightly high
// (framing overhead) and can miss up to one read chunk that was already
// buffered when the previous message completed; the caps are far above that
// margin.

const KiB = 1024;
const MiB = 1024 * KiB;

export interface IngressAssemblyBudgetConfig {
  // Sum of pending bytes across connections at which intake goes one at a time.
  processCapBytes: number;
  // Pending bytes one unauthenticated connection may hold.
  preAuthCapBytes: number;
  // Pending bytes all unauthenticated connections may hold together. Defaults
  // to 16 times the per-connection cap.
  preAuthProcessCapBytes?: number;
  // Sum at which the largest holders are closed. Defaults to twice the cap.
  hardCapBytes?: number;
  // Everyone resumes once the sum is at or below cap * resumeFraction.
  resumeFraction?: number;
  // The runner is closed after this long without receiving anything...
  runnerIdleMs?: number;
  // ...or after holding its turn this long without completing its message.
  runnerTurnMs?: number;
}

export type IngressEvictReason = 'pre_auth_oversize' | 'process_saturated' | 'stalled';

// The transport under one WebSocket. `net.Socket` satisfies it.
export interface IngressTransport {
  readonly bytesRead: number;
}

// How the budget stops and restarts reading from one connection.
export interface IngressIntake {
  pause(): void;
  resume(): void;
  // True while something other than this budget has the connection paused, in
  // which case a lack of progress is not the peer's doing.
  heldElsewhere?(): boolean;
}

export interface IngressConnection {
  // Call whenever the transport delivered data.
  onData(): void;
  // Call when a complete message was emitted.
  onMessage(): void;
  // Call when a control frame (ping/pong) of `frameBytes` was consumed. Those
  // never emit a message, so without this an idle connection's heartbeats
  // would add up as pending bytes indefinitely. Only the frame's own bytes are
  // discounted, so a message being assembled around it stays counted.
  onControlFrame(frameBytes: number): void;
  // Call once the connection has authenticated.
  markAuthenticated(): void;
  // Stop tracking. Safe to call more than once.
  dispose(): void;
  readonly pendingBytes: number;
}

interface Node {
  transport: IngressTransport;
  mark: number;
  pending: number;
  authed: boolean;
  evict: (reason: IngressEvictReason) => void;
  intake: IngressIntake;
  paused: boolean;
  lastDataAt: number;
}

// Connections holding less than this are not worth closing to recover memory.
const EVICTION_FLOOR_BYTES = 64 * KiB;
const noIntake: IngressIntake = { pause: () => {}, resume: () => {} };

export class IngressAssemblyBudget {
  // Authenticated connections only; unauthenticated bytes are in preAuthTotal.
  private total = 0;
  private preAuthTotal = 0;
  private readonly nodes = new Set<Node>();
  private evictions = 0;
  private peakTotal = 0;
  private saturated = false;
  private runner: Node | undefined;
  private runnerSince = 0;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private saturations = 0;

  constructor(
    private readonly config: IngressAssemblyBudgetConfig,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.config.processCapBytes > 0;
  }

  get pendingBytes(): number {
    return this.total + this.preAuthTotal;
  }

  stats(): { pendingBytes: number; peakPendingBytes: number; connections: number; evictions: number; saturations: number; saturated: boolean } {
    return {
      pendingBytes: this.total + this.preAuthTotal,
      peakPendingBytes: this.peakTotal,
      connections: this.nodes.size,
      evictions: this.evictions,
      saturations: this.saturations,
      saturated: this.saturated,
    };
  }

  // Track one connection. `evict` must close it promptly (terminate, not a
  // graceful close that waits on the peer); it is called at most once and the
  // connection is untracked before it runs.
  track(
    transport: IngressTransport,
    evict: (reason: IngressEvictReason) => void,
    intake: IngressIntake = noIntake,
  ): IngressConnection {
    if (!this.enabled) return disabledConnection;
    const node: Node = {
      transport, mark: transport.bytesRead, pending: 0, authed: false, evict, intake,
      paused: false, lastDataAt: this.now(),
    };
    this.nodes.add(node);
    const self = this;
    return {
      get pendingBytes() {
        return node.pending;
      },
      onData: () => {
        if (!self.nodes.has(node)) return;
        node.lastDataAt = self.now();
        self.setPending(node, Math.max(0, node.transport.bytesRead - node.mark));
        if (!node.authed) {
          self.enforcePreAuth(node);
          return;
        }
        self.schedule();
      },
      onMessage: () => {
        if (!self.nodes.has(node)) return;
        node.mark = node.transport.bytesRead;
        self.setPending(node, 0);
        // Its turn is over: let the next one in.
        if (self.runner === node) self.runner = undefined;
        self.schedule();
      },
      onControlFrame: (frameBytes: number) => {
        if (!self.nodes.has(node) || !(frameBytes > 0)) return;
        node.mark = Math.min(node.transport.bytesRead, node.mark + Math.ceil(frameBytes));
        self.setPending(node, Math.max(0, node.transport.bytesRead - node.mark));
      },
      markAuthenticated: () => {
        if (node.authed || !self.nodes.has(node)) return;
        const pending = node.pending;
        self.setPending(node, 0);
        node.authed = true;
        self.setPending(node, pending);
        self.schedule();
      },
      dispose: () => {
        if (!self.nodes.has(node)) return;
        self.remove(node);
        self.schedule();
      },
    };
  }

  // Close a runner that is not finishing. Driven by the watchdog while
  // saturated; exposed so tests can step it.
  checkRunner(): void {
    const runner = this.runner;
    if (!this.saturated || !runner) return;
    if (runner.intake.heldElsewhere?.()) {
      // Not reading because of other backpressure; its turn starts over.
      this.runnerSince = this.now();
      runner.lastDataAt = this.now();
      return;
    }
    const idleMs = this.config.runnerIdleMs ?? 5_000;
    const turnMs = this.config.runnerTurnMs ?? 30_000;
    const now = this.now();
    if (now - runner.lastDataAt >= idleMs || now - this.runnerSince >= turnMs) {
      this.evictNode(runner, 'stalled');
      this.schedule();
    }
  }

  private setPending(node: Node, pending: number): void {
    if (node.authed) this.total += pending - node.pending;
    else this.preAuthTotal += pending - node.pending;
    node.pending = pending;
    const sum = this.total + this.preAuthTotal;
    if (sum > this.peakTotal) this.peakTotal = sum;
  }

  private enforcePreAuth(node: Node): void {
    const perConn = this.config.preAuthCapBytes;
    if (perConn > 0 && node.pending > perConn) {
      this.evictNode(node, 'pre_auth_oversize');
      return;
    }
    const processCap = this.config.preAuthProcessCapBytes ?? perConn * 16;
    while (processCap > 0 && this.preAuthTotal > processCap) {
      let victim: Node | undefined;
      for (const other of this.nodes) {
        if (other.authed) continue;
        if (!victim || other.pending > victim.pending) victim = other;
      }
      if (!victim || victim.pending <= 0) return;
      this.evictNode(victim, 'pre_auth_oversize');
    }
  }

  private remove(node: Node): void {
    if (!this.nodes.delete(node)) return;
    this.setPending(node, 0);
    if (this.runner === node) this.runner = undefined;
    this.resumeNode(node);
  }

  private evictNode(node: Node, reason: IngressEvictReason): void {
    this.remove(node);
    this.evictions++;
    try {
      node.evict(reason);
    } catch {
      // A connection that cannot be closed must not stop the sweep.
    }
  }

  private pauseNode(node: Node): void {
    if (node.paused) return;
    node.paused = true;
    try { node.intake.pause(); } catch { /* a gone socket must not stop the sweep */ }
  }

  private resumeNode(node: Node): void {
    if (!node.paused) return;
    node.paused = false;
    try { node.intake.resume(); } catch { /* see pauseNode */ }
  }

  // The authenticated connection holding the most.
  private largest(): Node | undefined {
    let pick: Node | undefined;
    for (const node of this.nodes) {
      if (!node.authed || node.pending <= 0) continue;
      if (!pick || node.pending > pick.pending) pick = node;
    }
    return pick;
  }

  // Decide who may read. Called after every change to the counts.
  private schedule(): void {
    const cap = this.config.processCapBytes;
    const hardCap = this.config.hardCapBytes ?? cap * 2;
    while (this.total > hardCap) {
      const victim = this.largest();
      if (!victim || victim.pending < EVICTION_FLOOR_BYTES) break;
      this.evictNode(victim, 'process_saturated');
    }

    if (!this.saturated && this.total > cap) {
      this.saturated = true;
      this.saturations++;
    } else if (this.saturated && this.total <= cap * (this.config.resumeFraction ?? 0.5)) {
      this.saturated = false;
    }

    if (!this.saturated) {
      this.runner = undefined;
      for (const node of this.nodes) this.resumeNode(node);
      this.stopWatchdog();
      return;
    }

    if (!this.runner) {
      // The one furthest along finishes soonest and returns the most.
      this.runner = this.largest();
      this.runnerSince = this.now();
      if (this.runner) this.runner.lastDataAt = this.now();
    }
    for (const node of this.nodes) {
      // Only a connection that is in the middle of a message waits. One with
      // nothing pending holds no memory and must stay able to answer pings (or,
      // unauthenticated, to send its hello); it is paused here on the first
      // bytes of a message it starts.
      if (node !== this.runner && node.authed && node.pending > 0) this.pauseNode(node);
      else this.resumeNode(node);
    }
    this.startWatchdog();
  }

  private startWatchdog(): void {
    if (this.watchdog !== undefined) return;
    this.watchdog = setInterval(() => this.checkRunner(), 1_000);
    this.watchdog.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdog === undefined) return;
    clearInterval(this.watchdog);
    this.watchdog = undefined;
  }
}

const disabledConnection: IngressConnection = {
  onData: () => {},
  onMessage: () => {},
  onControlFrame: () => {},
  markAuthenticated: () => {},
  dispose: () => {},
  pendingBytes: 0,
};

function parseBytes(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function ingressAssemblyConfigFromEnv(env: NodeJS.ProcessEnv = process.env): IngressAssemblyBudgetConfig {
  return {
    // Four maximum-size messages may be arriving at once before intake goes
    // one at a time; the hard cap is twice that.
    processCapBytes: parseBytes(env.VICOOP_INGRESS_ASSEMBLY_BUDGET_BYTES, 64 * MiB),
    // A hello carries a token and, at most, an inline agent card.
    preAuthCapBytes: parseBytes(env.VICOOP_INGRESS_PRE_AUTH_BYTES, 1 * MiB),
  };
}

let shared: IngressAssemblyBudget | undefined;

export function sharedIngressAssemblyBudget(): IngressAssemblyBudget {
  shared ??= new IngressAssemblyBudget(ingressAssemblyConfigFromEnv());
  return shared;
}
