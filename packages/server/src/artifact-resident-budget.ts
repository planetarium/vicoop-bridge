// Resident off-heap artifact-byte backpressure (issue #640).
//
// 6bee034 moved inbound file-artifact bytes off the V8 heap into a Postgres
// blob table, which stopped the heapUsed OOM. But the bytes still sit in
// off-heap Buffers while a frame waits in the executor's AsyncEventQueue and
// while it is being offloaded, and those Buffers count against the container's
// RSS. `ws.on('message')` acks a frame the instant it is enqueued, so a
// producer that ignores acks can pile up resident Buffers faster than the
// offload loop drains them — RSS then scales with offered concurrency and the
// container is OOM-killed (exit 137) even though the heap stays flat.
//
// This budget is the missing backpressure. Resident bytes are CHARGED when a
// frame is enqueued (executor's `sink.pushArtifact`) and RELEASED when the
// consume loop has offloaded/persisted it. Two tiers are enforced:
//
//   * a PER-AGENT cap (fairness) — a single flooding connection crosses only
//     its own cap and only its own socket is paused; well-behaved peers are
//     untouched.
//   * a PROCESS-WIDE cap (safety) — when the sum across every connection is
//     high, every connection is paused. Intake has to stop everywhere: a
//     connection that holds nothing yet can still deliver a whole frame before
//     any per-connection rule sees it, so pausing only the heavy connections
//     lets the total grow by one frame per connection.
//
// Pausing is only a delay. What must not spread is the SHED (below): a
// connection that was paused for someone else's bytes is never made to fail a
// task for it.
//
// A paused connection resumes only once BOTH tiers fall back below a low-water
// mark (hysteresis), so a connection does not flap pause/resume around the cap.
//
// Producers are paused with the public `ws.pause()` / `ws.resume()` — never a
// `_socket` monkeypatch. Pausing stops the receiver from emitting further
// `message` events; frames the receiver had already buffered still arrive
// (bounded overshoot ≈ one read chunk), which is why the caps sit below the
// hard container limit.
//
// Anti-deadlock: a paused socket must not hang forever if nothing drains (a
// stalled Postgres, say). Each pause arms a DEADLINE; on expiry the connection
// SHEDS — the task holding the most resident bytes on it is failed with a
// retryable terminal (`bridge_overloaded`), its queued frames discarded and
// its charges released — and the socket is resumed. If the stall persists the
// next pause sheds the next-biggest task, so RSS stays bounded instead of the
// process wedging or being OOM-killed.
//
// Only a RESPONSIBLE connection sheds: one over its own cap, or, while the
// process is saturated, one holding at least a fair share (process cap /
// contributing connections). A connection paused for process saturation that
// holds less than that is resumed at its deadline without failing anything —
// it is paused again by the next re-evaluation if the process is still
// saturated — so one tenant's burst delays other tenants but does not fail
// their tasks.
//
// The deadline also bounds how long a socket stays paused in one stretch. A
// paused socket does not answer WebSocket pings, and the client drops a
// connection whose ping is still unanswered at its next heartbeat tick (30 s
// by default), so the deadline is clamped well under that.

const MiB = 1024 * 1024;
// Upper bound for the configurable pause deadline; see the ping note above.
const MAX_PAUSE_DEADLINE_MS = 20_000;

export interface ResidentArtifactBudgetConfig {
  // Sum across every connection before all sockets are paused.
  processCapBytes: number;
  // Sum for one connection before that socket alone is paused.
  perAgentCapBytes: number;
  // Resume a paused connection once both tiers are at/below cap*resumeFraction.
  resumeFraction: number;
  // How long a connection may stay paused before it sheds its biggest task.
  pauseDeadlineMs: number;
}

// Pause/resume handle for one connection's intake. The executor builds it from
// the live socket (resolved lazily by agentId so a reconnect's new socket is
// the one paused/resumed); calls are wrapped so a gone socket cannot throw.
export interface IntakeControl {
  pause(): void;
  resume(): void;
}

export interface TaskResidency {
  // Charge `bytes` of resident weight; returns an idempotent release. A disabled
  // budget (cap <= 0) or non-positive weight returns a no-op release.
  charge(bytes: number): () => void;
  // Resident bytes this task currently holds (charged and not yet released).
  readonly residentBytes: number;
  // Release everything still charged and detach the task from the budget. Safe
  // to call more than once. Called by the executor in its `finally`.
  dispose(): void;
}

interface TaskNode {
  taskId: string;
  bytes: number;
  onShed: () => void;
  shed: boolean;
}

interface ConnNode {
  agentId: string;
  intake: IntakeControl;
  bytes: number;
  paused: boolean;
  deadline: ReturnType<typeof setTimeout> | undefined;
  // By identity, not by taskId: a task id can be live in two executions at
  // once (a retried or continued request while the earlier run is still
  // winding down), and one run's teardown must not remove the other's node.
  tasks: Set<TaskNode>;
}

const noopRelease = () => {};

export class ResidentArtifactBudget {
  private total = 0;
  private readonly conns = new Map<string, ConnNode>();
  // Observability counters (issue #640): how often the backpressure fired.
  private pauses = 0;
  private resumes = 0;
  private sheds = 0;
  private peakTotal = 0;

  constructor(private readonly config: ResidentArtifactBudgetConfig) {}

  // Snapshot for the verifier / ops: resident bytes, peak, and how many times
  // sockets were paused/resumed/shed.
  stats(): { residentBytes: number; peakResidentBytes: number; connections: number; pauses: number; resumes: number; sheds: number } {
    return {
      residentBytes: this.total,
      peakResidentBytes: this.peakTotal,
      connections: this.conns.size,
      pauses: this.pauses,
      resumes: this.resumes,
      sheds: this.sheds,
    };
  }

  get enabled(): boolean {
    return this.config.processCapBytes > 0 && this.config.perAgentCapBytes > 0;
  }

  get residentBytes(): number {
    return this.total;
  }

  // Resident bytes currently charged to one agent's connection.
  agentResidentBytes(agentId: string): number {
    return this.conns.get(agentId)?.bytes ?? 0;
  }

  isPaused(agentId: string): boolean {
    return this.conns.get(agentId)?.paused ?? false;
  }

  // Register a task so its frames can be charged. `intake` pauses/resumes the
  // owning socket; `onShed` fails this task (called at most once, from the
  // pause deadline). Multiple tasks of one agent share a single ConnNode keyed
  // by agentId, so the per-agent cap sums across them and one pause stops the
  // whole connection.
  registerTask(params: {
    agentId: string;
    taskId: string;
    intake: IntakeControl;
    onShed: () => void;
  }): TaskResidency {
    const { agentId, taskId, intake, onShed } = params;
    if (!this.enabled) return disabledResidency;

    let conn = this.conns.get(agentId);
    if (!conn) {
      conn = { agentId, intake, bytes: 0, paused: false, deadline: undefined, tasks: new Set() };
      this.conns.set(agentId, conn);
    } else {
      // Refresh the intake handle so pause/resume always targets the live socket.
      conn.intake = intake;
    }
    const node: TaskNode = { taskId, bytes: 0, onShed, shed: false };
    conn.tasks.add(node);

    const self = this;
    let disposed = false;
    return {
      get residentBytes() {
        return node.bytes;
      },
      charge(bytes: number): () => void {
        if (disposed) return noopRelease;
        const weight = Math.ceil(bytes);
        if (!(weight > 0)) return noopRelease;
        self.add(conn!, node, weight);
        let released = false;
        return () => {
          // `dispose` already returned everything this task held; a release
          // that runs after it must not subtract the same bytes a second time,
          // or the totals drift negative and the caps stop meaning anything.
          if (released || disposed) return;
          released = true;
          self.sub(conn!, node, weight);
        };
      },
      dispose(): void {
        if (disposed) return;
        disposed = true;
        self.removeTask(conn!, node);
      },
    };
  }

  private add(conn: ConnNode, node: TaskNode, weight: number): void {
    node.bytes += weight;
    conn.bytes += weight;
    this.total += weight;
    if (this.total > this.peakTotal) this.peakTotal = this.total;
    this.reevaluate();
  }

  private sub(conn: ConnNode, node: TaskNode, weight: number): void {
    node.bytes -= weight;
    conn.bytes -= weight;
    this.total -= weight;
    this.reevaluate();
  }

  private removeTask(conn: ConnNode, node: TaskNode): void {
    if (node.bytes !== 0) {
      conn.bytes -= node.bytes;
      this.total -= node.bytes;
      node.bytes = 0;
    }
    conn.tasks.delete(node);
    if (conn.tasks.size === 0) {
      this.resumeConn(conn);
      if (this.conns.get(conn.agentId) === conn) this.conns.delete(conn.agentId);
    }
    this.reevaluate();
  }

  // The process-wide tier is shared, so a change to one connection can change
  // the pause verdict for every connection: when the process total crosses the
  // cap every socket pauses; when it falls back below the low-water mark a
  // previously process-saturated peer may resume (if its own tier is also low).
  // Re-evaluate all connections on every charge/release. Pausing/resuming does
  // not change any count, so the sweep order is irrelevant.
  private reevaluate(): void {
    const { processCapBytes, perAgentCapBytes, resumeFraction } = this.config;
    const processLow = processCapBytes * resumeFraction;
    const agentLow = perAgentCapBytes * resumeFraction;
    for (const conn of this.conns.values()) {
      const over = this.total >= processCapBytes || conn.bytes >= perAgentCapBytes;
      if (!conn.paused && over) {
        this.pauseConn(conn);
      } else if (conn.paused && this.total <= processLow && conn.bytes <= agentLow) {
        this.resumeConn(conn);
      }
    }
  }

  // Whether this connection is one whose own bytes are the problem: over its
  // own cap, or holding at least a fair share while the process is saturated.
  private isResponsible(conn: ConnNode): boolean {
    if (conn.bytes <= 0) return false;
    if (conn.bytes >= this.config.perAgentCapBytes) return true;
    if (this.total < this.config.processCapBytes) return false;
    let contributing = 0;
    for (const other of this.conns.values()) if (other.bytes > 0) contributing++;
    return conn.bytes >= this.config.processCapBytes / Math.max(1, contributing);
  }

  // A reconnect replaces the agent's socket, and a fresh socket starts
  // unpaused. If the connection is still logically paused, pause the new
  // socket too — otherwise it would keep reading until the next charge happened
  // to re-evaluate it, while the budget believed intake was stopped. Called by
  // the WebSocket layer once the reconnected agent is registered.
  reapplyPause(agentId: string): void {
    const conn = this.conns.get(agentId);
    if (!conn?.paused) return;
    try {
      conn.intake.pause();
    } catch {
      // ignore — see pauseConn.
    }
  }

  private pauseConn(conn: ConnNode): void {
    conn.paused = true;
    this.pauses++;
    try {
      conn.intake.pause();
    } catch {
      // A socket that cannot be paused (already gone) must not abort the charge.
    }
    this.armDeadline(conn);
  }

  private resumeConn(conn: ConnNode): void {
    if (conn.deadline !== undefined) {
      clearTimeout(conn.deadline);
      conn.deadline = undefined;
    }
    if (!conn.paused) return;
    conn.paused = false;
    this.resumes++;
    try {
      conn.intake.resume();
    } catch {
      // ignore — see pauseConn.
    }
  }

  private armDeadline(conn: ConnNode): void {
    if (!(this.config.pauseDeadlineMs > 0)) return;
    if (conn.deadline !== undefined) clearTimeout(conn.deadline);
    conn.deadline = setTimeout(() => {
      conn.deadline = undefined;
      this.shedConn(conn);
    }, this.config.pauseDeadlineMs);
    // Do not keep the event loop alive solely for a pause deadline.
    conn.deadline.unref?.();
  }

  // Deadline fired: nothing drained in time. If this connection is responsible,
  // fail its biggest task. Either way resume the socket, so the process makes
  // forward progress and a paused peer gets to answer its heartbeat. If the
  // stall persists the next re-evaluation pauses it again.
  private shedConn(conn: ConnNode): void {
    let victim: TaskNode | undefined;
    if (this.isResponsible(conn)) {
      for (const node of conn.tasks) {
        if (node.shed || node.bytes <= 0) continue;
        if (!victim || node.bytes > victim.bytes) victim = node;
      }
    }
    if (victim) {
      victim.shed = true;
      this.sheds++;
      try {
        victim.onShed();
      } catch {
        // The shed handler failing must not wedge the connection.
      }
    }
    // Resume regardless: shedding releases the victim's charges (which may bring
    // us below the low-water mark), but we resume unconditionally to guarantee
    // the paused socket cannot hang even if other tasks still hold bytes.
    this.resumeConn(conn);
  }
}

const disabledResidency: TaskResidency = {
  residentBytes: 0,
  charge: () => noopRelease,
  dispose: () => {},
};

function parseBytes(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function parseFraction(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n < 1 ? n : fallback;
}

export function residentBudgetConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ResidentArtifactBudgetConfig {
  return {
    // The process-wide cap is where every connection pauses; what was already
    // on its way in when that happens still lands, so the peak sits somewhat
    // above it. The per-agent cap gives a single flooder its own ceiling.
    // Values are env-overridable like the other gates so an operator can
    // retune without a redeploy.
    processCapBytes: parseBytes(env.VICOOP_ARTIFACT_RESIDENT_BUDGET_BYTES, 48 * MiB),
    perAgentCapBytes: parseBytes(env.VICOOP_ARTIFACT_RESIDENT_PER_AGENT_BYTES, 16 * MiB),
    resumeFraction: parseFraction(env.VICOOP_ARTIFACT_RESIDENT_RESUME_FRACTION, 0.5),
    pauseDeadlineMs: Math.min(
      parseBytes(env.VICOOP_ARTIFACT_PAUSE_DEADLINE_MS, 10_000),
      MAX_PAUSE_DEADLINE_MS,
    ),
  };
}

let shared: ResidentArtifactBudget | undefined;

export function sharedResidentArtifactBudget(): ResidentArtifactBudget {
  shared ??= new ResidentArtifactBudget(residentBudgetConfigFromEnv());
  return shared;
}
