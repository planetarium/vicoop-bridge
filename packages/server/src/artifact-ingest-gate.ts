// Process-wide bound on the artifact bytes held RESIDENT in executor memory
// while they are IN TRANSIT (issue #640 / #641 — bridge OOM under concurrent
// attachments, CWE-770).
//
// Since inline file-artifact bytes are now streamed out to the blob table and
// dropped from the task object the moment they are persisted (see
// artifact-blob-store.ts), the executor no longer pins every in-flight task's
// full artifact set — only the frame(s) it is currently moving out of the heap.
// This gate bounds the SUM of those in-transit bytes across all executions so a
// burst of concurrent attachment frames cannot pile their Base64 into the heap
// faster than they can be offloaded.
//
// Over-budget callers WAIT rather than fail. Waiting is safe here (and the
// correct behavior) because the memory an in-transit frame holds is released as
// soon as its bytes reach the blob table — the reservation is short-lived and
// always makes progress, so every task completes instead of a doomed subset
// being dropped. (The predecessor of this gate failed over-budget tasks; that
// kept the process alive only by rejecting work, which the offload makes
// unnecessary.) Waiters are admitted strictly FIFO; a reservation is charged at
// most the whole budget, so one frame larger than the budget still runs, alone,
// once everything ahead of it has drained.

import { estimateSerializedBytes } from './artifact-write-gate.js';

const DEFAULT_BUDGET_BYTES = 128 * 1024 * 1024;
// A read's bytes stay in memory, in several copies, until its response has
// been built (the reservation is held that long; see artifact-read-scope.ts),
// so reads get a smaller budget than writes. One task at the per-task file cap
// fits; a larger read is admitted alone.
const DEFAULT_READ_BUDGET_BYTES = 64 * 1024 * 1024;

const release0 = () => {};

export class ArtifactResidencyGate {
  private inFlight = 0;
  private readonly waiters: { weight: number; grant: () => void }[] = [];

  // A budget of 0 (or less) disables the gate.
  constructor(readonly budgetBytes: number) {}

  get residentBytes(): number { return this.inFlight; }
  get waiting(): number { return this.waiters.length; }

  // Wait for room for `bytes`, then hold it until the returned release is
  // called (idempotent). Nothing to charge → returns immediately.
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

// VICOOP_ARTIFACT_INGEST_BUDGET_BYTES: unset or invalid → 128 MiB, "0" disables
// the gate. Sized to let many within-budget attachment frames move out of the
// heap concurrently while staying well under the V8 old-space limit.
export function parseArtifactIngestBudget(raw: string | undefined, fallback = DEFAULT_BUDGET_BYTES): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

let shared: ArtifactResidencyGate | undefined;

export function sharedArtifactIngestGate(): ArtifactResidencyGate {
  shared ??= new ArtifactResidencyGate(parseArtifactIngestBudget(process.env.VICOOP_ARTIFACT_INGEST_BUDGET_BYTES));
  return shared;
}

// Reads (rehydrateForRead) get their OWN gate, separate from the ingest/offload
// writes (issue #640). Sharing one FIFO let a burst of `tasks/get` reads starve
// the offload drain, which kept producer sockets paused under the resident
// budget. A dedicated read gate bounds the heap a read burst materializes
// without contending with the write path. Env-overridable like the write gate.
let sharedRead: ArtifactResidencyGate | undefined;

export function sharedArtifactReadGate(): ArtifactResidencyGate {
  sharedRead ??= new ArtifactResidencyGate(parseArtifactIngestBudget(process.env.VICOOP_ARTIFACT_READ_BUDGET_BYTES, DEFAULT_READ_BUDGET_BYTES));
  return sharedRead;
}

// Resident weight of a single streamed artifact: its Base64 / text bytes
// dominate, so reuse the write gate's structural size estimate.
export function artifactResidentBytes(artifact: unknown): number {
  return estimateSerializedBytes(artifact);
}
