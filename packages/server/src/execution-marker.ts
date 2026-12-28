import { AsyncLocalStorage } from 'node:async_hooks';
import { APPROVAL_EXTENSION_URI } from '@vicoop-bridge/protocol';
import type { Artifact, Task, TaskStatus } from '@a2x/sdk';

// Server-written dispatch marker (docs/tool-approval-v1.md): the public
// Task.metadata entry keyed by the approval extension URI carries the
// executionId of the latest dispatch for that task ID. A client that lost its
// stream recovers an approval's original result through tasks/get by matching
// the approval's executionId against this marker; a reused task ID gets a new
// marker on every dispatch. The marker has no authorization meaning.
//
// The task store owns the value: caller-supplied entries are discarded and
// only markExecution() changes it.
export const EXECUTION_MARKER_KEY = APPROVAL_EXTENSION_URI;

export function executionMarker(metadata: Record<string, unknown> | undefined): string | undefined {
  const entry = metadata?.[EXECUTION_MARKER_KEY];
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
  const id = (entry as Record<string, unknown>).executionId;
  return typeof id === 'string' ? id : undefined;
}

// Replace whatever the metadata carries under the marker key with the given
// executionId (or remove it), preserving every other key.
export function withExecutionMarker(
  metadata: Record<string, unknown> | undefined,
  executionId: string | undefined,
): Record<string, unknown> | undefined {
  const { [EXECUTION_MARKER_KEY]: _previous, ...rest } = metadata ?? {};
  void _previous;
  if (executionId !== undefined) return { ...rest, [EXECUTION_MARKER_KEY]: { executionId } };
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// Accept only the runtime fields understood by blocking and polling clients.
export function workspaceNotice(metadata: Record<string, unknown> | undefined) {
  const runtime = metadata?.['vicoop.runtime'] as Record<string, unknown> | undefined;
  if (runtime?.archiveRestored === true)
    return { archiveRestored: true, workspaceRestored: runtime.workspaceRestored === true,
      ...(runtime.conversationPending === true ? { conversationPending: true } : { conversationReset: runtime.conversationReset !== false }),
      ...(runtime.workspaceReset === true ? { workspaceReset: true } : {}) };
  if (runtime?.workspaceReset === true) return { workspaceReset: true, workspaceRestored: false,
    ...(runtime.conversationPending === true ? { conversationPending: true } : { conversationReset: runtime.conversationReset !== false }) };
}
// Notices describe a specific execution. Clear the previous turn's notice in
// the same write that publishes the new dispatch to polling clients.
export function dispatchMetadata(metadata: Record<string, unknown> | undefined, executionId: string | undefined) {
  const next = withExecutionMarker(metadata, executionId);
  if (next && workspaceNotice(next))
    delete next['vicoop.runtime'];
  return next;
}

// Request-scoped dispatch state. Each agent A2A request runs inside its own
// holder (http.tsx). Requests without a holder (admin, maintenance) and
// non-message requests (tasks/cancel, tasks/get) are not guarded.
//
// For a message request the task store enforces, per write:
// - before/without its own dispatch (`marked` false) it may not write a task
//   row that has ever been dispatched: pre-dispatch rejections, payment halts
//   and marker-persistence failures must not relabel another execution's
//   state. A fresh, never-dispatched task is still writable.
// - after markExecution (`marked` true) it may write only while its
//   `dispatchId` is still the row's latest dispatch, so a superseded
//   execution (replay-capable or not) cannot overwrite the newer one.
// - for a replay-capable dispatch, its writes persist `artifacts` — the
//   executor's own per-execution accumulation — instead of whatever the SDK
//   merged from earlier turns. Legacy dispatches keep the accumulated ones.
// A skipped write returns the request's own view of the update without
// persisting it, so a superseded caller still sees its own outcome.
//
// `artifacts` is mutated in place by the executor as output streams in, so it
// carries a revision (issue #640): the executor bumps `artifactsRevision` on
// every mutation, and the store records in `persistedArtifactsRevision` the
// revision it last committed for this dispatch. While the two match, a write
// (typically a status-only progress or heartbeat save) leaves the stored
// artifacts in place instead of re-sending every Base64 payload.
//
// This rests on an invariant the store does not enforce: while a dispatch is
// current and not canceled, nothing but its own writer changes the stored
// artifacts. Today the only other writers of an agent task are the cancel
// paths, which end in CANCELED and are fenced by the canceled-task guard. A
// new writer that edits artifacts under a live dispatch would break it.
export interface ExecutionWriter {
  message?: boolean;
  marked?: boolean;
  dispatchId?: string;
  executionId?: string;
  artifacts?: Artifact[];
  artifactsRevision?: number;
  persistedArtifactsRevision?: number;
}
export const executionWriter = new AsyncLocalStorage<ExecutionWriter>();

export function markMessageRequest(): void {
  const writer = executionWriter.getStore();
  if (writer) writer.message = true;
}

// Called by the executor after every in-place change to its artifact snapshot.
export function noteArtifactsChanged(): void {
  const writer = executionWriter.getStore();
  if (writer) writer.artifactsRevision = (writer.artifactsRevision ?? 0) + 1;
}

export type ExecutionMark =
  | { terminal: Task }
  | { failUnsent: (status: TaskStatus) => Promise<Task | undefined> };

export interface ExecutionMarkingStore {
  // Atomically record a new dispatch for `taskId`: replace the public marker
  // (or clear it when `executionId` is undefined), reset status to working,
  // and bind the current request's writes to it. With an `executionId` it also
  // drops prior artifacts (history is kept) and uses `artifacts` as the
  // execution's output snapshot; a legacy dispatch keeps accumulated artifacts.
  // A task already terminal when its row is locked wins over this dispatch.
  // The new marker otherwise irrevocably supersedes the previous generation.
  markExecution(taskId: string, executionId: string | undefined, artifacts: Artifact[]): Promise<void | ExecutionMark>;
}

export function supportsExecutionMarking(store: unknown): store is ExecutionMarkingStore {
  return typeof (store as Partial<ExecutionMarkingStore> | null)?.markExecution === 'function';
}
