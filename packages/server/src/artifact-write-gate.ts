// Process-wide bound on the artifact bytes that task-store writes hold in
// flight (issue #640). File artifacts travel inline as Base64 and every
// artifact-bearing write keeps its serialized task (plus the driver's protocol
// buffers) alive until Postgres answers, so N concurrent tasks hold N full
// copies at once; in the 512 MiB deployment that is what exhausts the V8 heap.
// The gate does not shrink a single write, it only stops many of them from
// overlapping.
//
// Waiters are admitted strictly FIFO. A write is charged at most the whole
// budget, so one larger than the budget still runs, alone, once everything
// before it has drained. Writes with nothing to charge never wait.
//
// The budget is not a hard bound. `charge()` counts bytes without waiting, so
// the writes that use it can push the in-flight total past the budget: those
// carry no artifacts themselves but re-send the ones they read from the row
// (the executor's status/history writes on a legacy dispatch, legacy
// markExecution, failUnsent, the executor's tasks/cancel write). Only writes
// that know their payload before locking the row are held back.
//
// Which writes those are is decided by the caller, not by whether the
// artifacts changed: on message/stream the SDK attaches the task's artifacts
// to every status write once one exists. A replay-capable dispatch skips them
// through its revision check, but a legacy one sends them, so its heartbeats
// queue here like any other artifact-bearing write when the budget is full.

const DEFAULT_BUDGET_BYTES = 16 * 1024 * 1024;

const release0 = () => {};

export class ByteBudgetGate {
  private inFlight = 0;
  private readonly waiters: { weight: number; grant: () => void }[] = [];

  // A budget of 0 (or less) disables the gate.
  constructor(readonly budgetBytes: number) {}

  get inFlightBytes(): number { return this.inFlight; }
  get waiting(): number { return this.waiters.length; }

  // Wait for room for `bytes`, then hold it until the returned release is
  // called (idempotent).
  async acquire(bytes: number): Promise<() => void> {
    const weight = this.weight(bytes);
    if (weight === 0) return release0;
    if (this.waiters.length === 0 && this.fits(weight)) {
      this.inFlight += weight;
      return this.releaser(weight);
    }
    await new Promise<void>(grant => this.waiters.push({ weight, grant }));
    return this.releaser(weight);
  }

  // Account for `bytes` without waiting, for a write whose payload is only
  // known once its row lock is held. Waiting there could deadlock: the gate
  // holder ahead of it may itself be queued on that row lock.
  charge(bytes: number): () => void {
    const weight = this.weight(bytes);
    if (weight === 0) return release0;
    this.inFlight += weight;
    return this.releaser(weight);
  }

  private weight(bytes: number): number {
    if (!(this.budgetBytes > 0) || !(bytes > 0)) return 0;
    return Math.min(Math.ceil(bytes), this.budgetBytes);
  }

  private fits(weight: number): boolean {
    return this.inFlight + weight <= this.budgetBytes;
  }

  private releaser(weight: number): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= weight;
      // Admit in order; a head that does not fit yet blocks those behind it.
      while (this.waiters.length > 0 && this.fits(this.waiters[0]!.weight)) {
        const next = this.waiters.shift()!;
        this.inFlight += next.weight;
        next.grant();
      }
    };
  }
}

// VICOOP_TASKSTORE_ARTIFACT_WRITE_BUDGET_BYTES: unset or invalid → 16 MiB,
// "0" disables the gate.
export function parseArtifactWriteBudget(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_BUDGET_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_BUDGET_BYTES;
}

let shared: ByteBudgetGate | undefined;

export function sharedArtifactWriteGate(): ByteBudgetGate {
  shared ??= new ByteBudgetGate(parseArtifactWriteBudget(process.env.VICOOP_TASKSTORE_ARTIFACT_WRITE_BUDGET_BYTES));
  return shared;
}

// Cheap size estimate of what serializing `value` costs: string lengths
// (Base64 / text dominate) plus a small constant per other node. It walks the
// structure without building a string.
export function estimateSerializedBytes(value: unknown, depth = 0): number {
  if (typeof value === 'string') return value.length + 2;
  if (value === null || typeof value !== 'object') return 8;
  if (depth > 64) {
    // Too deep to keep walking recursively, but it still has a size: measure
    // it the direct way rather than calling it negligible.
    try {
      return JSON.stringify(value)?.length ?? 8;
    } catch {
      return 8;
    }
  }
  let total = 2;
  if (Array.isArray(value)) {
    for (const item of value) total += estimateSerializedBytes(item, depth + 1) + 1;
    return total;
  }
  for (const key in value) {
    total += key.length + 4 + estimateSerializedBytes((value as Record<string, unknown>)[key], depth + 1);
  }
  return total;
}

// The gate weight of a write that sends `artifacts`: 0 when it sends none.
export function artifactBytes(artifacts: readonly unknown[] | undefined): number {
  return artifacts?.length ? estimateSerializedBytes(artifacts) : 0;
}
