import { MANAGED_FILES_CAPABILITY } from '@vicoop-bridge/protocol';
import { attachmentId, AttachmentError, attachmentScope, type ManagedFiles } from './managed-files.js';
import {
  AgentExecutor,
  BaseAgent,
  InMemoryRunner,
  StreamingMode,
  TaskNotCancelableError,
  TaskState,
  TERMINAL_STATES,
  type Artifact,
  type AgentEvent,
  type Message,
  type Task,
  type TaskArtifactUpdateEvent,
  type TaskStatusUpdateEvent,
  type TaskStore,
  type TaskUpdate,
} from '@a2x/sdk';
import { randomUUID } from 'node:crypto';
import type { ClientConnection, Registry, TaskBinding, TaskSink, OutputReceipt } from './registry.js';
import { AsyncEventQueue } from './event-queue.js';
import { estimateSerializedBytes } from './artifact-write-gate.js';
import { pauseFor, resumeFor } from './ws-pause.js';
import { releaseHeldArtifactRead } from './artifact-read-scope.js';
import { logEvent } from './log.js';
import { terminalErrorMessageFields } from './terminal-error.js';
import { X402Gate, createPostgresX402Context, type X402Settlement } from './x402/gate.js';
import { readTaskUsage } from './x402/usage.js';
import type { Sql } from './db.js';
import {
  OPERATION_APPROVAL_EXTENSION_URI,
  TASK_REPLAY_CAPABILITY,
  CALLER_RUNTIME_V1_CAPABILITY,
  type CallerAttestationV2,
  type Part as WirePart,
} from '@vicoop-bridge/protocol';
import { IDENTITY_VC_PRESENTED_METADATA_KEY } from './identity-vc/types.js';
import { resolveExecutionScope } from './execution-scope.js';
import { operationCallerScheme, operationGrantIsActive, type OperationCallerScheme } from './operation-callers.js';
import {
  createCanonicalCallerContext,
  selectCallerContextVersion,
  serializeCallerContext,
} from './caller-context.js';
import {
  EXECUTION_MARKER_KEY, markMessageRequest, noteArtifactsChanged, supportsExecutionMarking, dispatchMetadata,
} from './execution-marker.js';
import { ArtifactResidencyGate, sharedArtifactIngestGate } from './artifact-ingest-gate.js';
import {
  ARTIFACT_BLOB_REF_KEY, bufferizeArtifactFrame, inlineArtifactFrame,
  offloadArtifactFrame, offloadFrameBytes,
} from './artifact-blob-store.js';
import {
  ResidentArtifactBudget, sharedResidentArtifactBudget, type IntakeControl, type TaskResidency,
} from './artifact-resident-budget.js';
import {
  TaskArtifactTotals, frameWeights, residentFrameWeight, sharedTaskArtifactCaps,
  type TaskArtifactCapsConfig,
} from './artifact-task-caps.js';

// How long one offload INSERT batch may run before Postgres aborts it (issue
// #640). Kept below the resident-budget pause deadline so a wedged DB fails the
// task outright (→ release charges) rather than letting a paused socket reach
// its shed deadline. 0 disables it.
const OFFLOAD_STATEMENT_TIMEOUT_MS = (() => {
  const raw = process.env.VICOOP_ARTIFACT_OFFLOAD_STATEMENT_TIMEOUT_MS;
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 8_000;
})();

/**
 * What the executor needs to run the x402 payment gate: a DB handle for the
 * offering store, and the public URL of this agent, which is what the payer
 * is shown they are paying for.
 */
export interface X402ExecutorOptions {
  sql: Sql;
  resource: string;
}


// AgentExecutor's constructor requires a Runner+BaseAgent because Layer 2
// (the in-process LLM model) is the default. Our WS-forwarding path
// bypasses Layer 2 entirely — execute/executeStream/cancel are overridden
// and never call into the runner. The dummy runner is only there so super()
// type-checks.
class NoopAgent extends BaseAgent {
  constructor() {
    super({ name: 'vicoop-bridge-noop' });
  }
  async *run(): AsyncGenerator<AgentEvent> {
    // Never invoked.
  }
}

const NOOP_RUNNER = new InMemoryRunner({
  agent: new NoopAgent(),
  appName: 'vicoop-bridge-noop',
});

// Server-authoritative inactivity backstop. If a bound task produces NO inbound
// frame — content, artifact, OR a heartbeat `task.status` — for this long, the
// bridge fabricates a terminal `failed` status so the SSE stream closes instead
// of hanging forever on a lost/absent terminal frame (a connected-but-silent
// daemon, or any future path that drops the terminal). Every inbound frame
// resets it, so a healthily-heartbeating long task is never reaped. `0`
// disables it. Default 10 min: comfortably above the longest legitimate silent
// gap for backends that heartbeat, while still reaping a genuinely dead stream.
const DEFAULT_INACTIVITY_TIMEOUT_MS = (() => {
  const raw = process.env.BRIDGE_TASK_INACTIVITY_TIMEOUT_MS;
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : 600_000;
})();

function appendArtifactChunk(accumulated: Artifact[], event: TaskArtifactUpdateEvent): void {
  if (event.append !== true) {
    accumulated.push(event.artifact);
    return;
  }

  const existing = accumulated.find((a) => a.artifactId === event.artifact.artifactId);
  if (!existing) {
    accumulated.push(event.artifact);
    return;
  }

  existing.parts = mergeArtifactParts(existing.parts, event.artifact.parts);
  existing.name = event.artifact.name ?? existing.name;
  existing.metadata = event.artifact.metadata ?? existing.metadata;
  existing.extensions = event.artifact.extensions ?? existing.extensions;
}

// Whether appendArtifactChunk will merge this frame's part into an existing
// part instead of adding one: the same condition mergeArtifactParts applies.
function foldsIntoExisting(accumulated: Artifact[], event: TaskArtifactUpdateEvent): boolean {
  if (event.append !== true || event.artifact.parts.length !== 1) return false;
  const existing = accumulated.find((a) => a.artifactId === event.artifact.artifactId);
  if (!existing || existing.parts.length !== 1) return false;
  return typeof (existing.parts[0] as Record<string, unknown>).text === 'string'
    && typeof (event.artifact.parts[0] as Record<string, unknown>).text === 'string';
}

function taskArtifacts(prior: Artifact[], current: Artifact[]): Artifact[] {
  const merged = new Map(prior.map(artifact => [artifact.artifactId, artifact]));
  for (const artifact of current) merged.set(artifact.artifactId, artifact);
  return [...merged.values()];
}

function mergeArtifactParts(existing: Artifact['parts'], chunk: Artifact['parts']): Artifact['parts'] {
  if (existing.length === 1 && chunk.length === 1) {
    const current = existing[0] as Record<string, unknown>;
    const next = chunk[0] as Record<string, unknown>;
    if (typeof current.text === 'string' && typeof next.text === 'string') {
      return [{ ...current, text: current.text + next.text }] as Artifact['parts'];
    }
  }
  return [...existing, ...chunk];
}

/**
 * Drop server-internal `_`-prefixed metadata keys (e.g. `_principalId`)
 * before forwarding a message to the connected client. The convention is
 * shared with the admin route — `_`-prefix means "bridge-internal context,
 * not for downstream". Returns undefined when nothing meaningful survives so
 * the WS frame omits the metadata field entirely (preserving the
 * pre-existing wire shape for messages that had no metadata).
 *
 * Exported for unit tests.
 */
export function stripInternalMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (metadata === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (key.startsWith('_')) continue;
    // These names are transport-owned. Caller-supplied lookalikes must not
    // cross the WS boundary where a backend might mistake them for verified
    // context.
    if (key === 'caller' || key === 'callerContext' || key === 'caller_context') continue;
    if (key === 'executionScope' || key === 'execution_scope') continue;
    if (
      key === 'mentionable' &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      const mentionable: Record<string, unknown> = {};
      for (const [mentionableKey, mentionableValue] of Object.entries(value)) {
        if (
          mentionableKey === 'identity_evidence' ||
          mentionableKey === 'verifiable_credentials'
        ) {
          continue;
        }
        mentionable[mentionableKey] = mentionableValue;
      }
      if (Object.keys(mentionable).length > 0) out[key] = mentionable;
      continue;
    }
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function appendHistoryMessage(history: Message[], message: Message | undefined): Message[] {
  if (message === undefined) return history;
  if (history.some((existing) => existing.messageId === message.messageId)) return history;
  return [...history, message];
}

/**
 * Convert the SDK's discriminator-free v1 Part shape into the bridge WS
 * protocol's v0.3-style discriminated union. v0.3 requests already carry a
 * `kind` and pass through unchanged; v1 requests use field presence
 * (`{text}`, `{data}`, `{raw|url}`), which the connected client would reject
 * if forwarded verbatim.
 */
export function partsToWire(parts: Message['parts']): WirePart[] {
  return parts.map((part) => {
    const value = part as unknown as Record<string, unknown>;
    if (value.kind === 'text' || value.kind === 'file' || value.kind === 'data') {
      return value as unknown as WirePart;
    }
    if (typeof value.text === 'string') {
      return { kind: 'text', text: value.text };
    }
    if ('data' in value) {
      if (
        typeof value.data !== 'object' ||
        value.data === null ||
        Array.isArray(value.data)
      ) {
        throw new Error('A2A DataPart.data must be an object');
      }
      return { kind: 'data', data: value.data as Record<string, unknown> };
    }
    if (typeof value.raw === 'string' || typeof value.url === 'string') {
      return {
        kind: 'file',
        file: {
          ...(typeof value.filename === 'string' ? { name: value.filename } : {}),
          ...(typeof value.mediaType === 'string' ? { mimeType: value.mediaType } : {}),
          ...(typeof value.raw === 'string' ? { bytes: value.raw } : {}),
          ...(typeof value.url === 'string' ? { uri: value.url } : {}),
        },
      };
    }
    throw new Error('Unsupported A2A message part');
  });
}

/**
 * AgentExecutor that forwards A2A requests to a WebSocket-connected
 * client and pipes the client's task.* frames back as A2A streaming
 * events.
 *
 * Each call to executeStream() / execute() owns an AsyncEventQueue;
 * the registry's TaskSink (held in the binding) is wired to that queue.
 * ws.ts converts inbound `task.status` / `task.artifact` / `task.complete`
 * / `task.fail` frames into status/artifact events and pushes them onto
 * the sink, which flows through the queue and out as wire-format SSE
 * events via the request handler.
 */
export class WSForwardingExecutor extends AgentExecutor {
  private readonly abortControllers = new Map<string, AbortController>();
  // Gate for the agent's current pricing, rebuilt when the pricing changes.
  // Pricing is read from the live `ClientConnection` on every turn rather
  // than captured here, so an admin repricing an agent takes effect on the
  // next call instead of on the next reconnect.
  private gateCache: { key: string; gate: X402Gate } | undefined;

  constructor(
    private readonly agentId: string,
    private readonly registry: Registry,
    private readonly taskStore: TaskStore,
    private readonly inactivityTimeoutMs: number = DEFAULT_INACTIVITY_TIMEOUT_MS,
    // Absent in tests and on deployments without a DB-backed payment path;
    // the gate is then never installed and every agent is free.
    private readonly x402: X402ExecutorOptions | undefined = undefined,
    private readonly operationNamesFor?: (conn: ClientConnection, scheme: OperationCallerScheme) => string[] | Promise<string[]>,
    private readonly attachments?: ManagedFiles,
    // Process-wide in-transit artifact-byte budget (issue #640). Defaults to
    // the shared singleton so every executor in the process charges the same
    // budget; injectable so tests can exercise it with a small cap.
    private readonly ingestGate: ArtifactResidencyGate = sharedArtifactIngestGate(),
    // Connection used to stream inline file-artifact bytes out of the heap into
    // the blob table (artifact-blob-store.ts). Absent in unit tests and on the
    // no-DB path, where artifacts stay inline exactly as before.
    private readonly offloadSql: Sql | undefined = undefined,
    // Process-wide resident off-heap artifact-byte backpressure (issue #640).
    // Pauses a flooding producer's socket when in-flight Buffers cross the cap
    // so RSS stays bounded; sheds on a pause deadline. Defaults to the shared
    // singleton; injectable for tests. Only engages on the offload path.
    private readonly residentBudget: ResidentArtifactBudget = sharedResidentArtifactBudget(),
    // Per-task cumulative artifact caps (issue #640). The deterministic stop for
    // an endless single-task append flood that backpressure cannot catch.
    private readonly taskCaps: TaskArtifactCapsConfig = sharedTaskArtifactCaps(),
  ) {
    super({
      runner: NOOP_RUNNER,
      runConfig: { streamingMode: StreamingMode.SSE },
    });
  }

  /**
   * The payment gate for this turn, or `undefined` when the agent is free.
   */
  private currentGate(): X402Gate | undefined {
    if (this.x402 === undefined) return undefined;
    const pricing = this.registry.getAgent(this.agentId)?.x402Pricing;
    if (pricing === undefined) {
      this.gateCache = undefined;
      return undefined;
    }
    const key = JSON.stringify(pricing);
    if (this.gateCache?.key !== key) {
      const { context, offerStore } = createPostgresX402Context(this.x402.sql, this.agentId);
      this.gateCache = {
        key,
        gate: new X402Gate(this.agentId, pricing, context, offerStore, this.x402.resource),
      };
    }
    return this.gateCache.gate;
  }

  // Persist task progress. The executor never uses the stored task that comes
  // back, so it asks the store not to read offloaded artifact bytes back
  // (PostgresTaskStore honours `readBack: false`; other stores ignore the
  // extra argument).
  private async persistTask(taskId: string, update: TaskUpdate, requireCommit = false): Promise<void> {
    const updateTask = this.taskStore.updateTask as (
      this: TaskStore, taskId: string, update: TaskUpdate, options?: { readBack?: boolean; requireCommit?: boolean },
    ) => Promise<unknown>;
    await updateTask.call(this.taskStore, taskId, update, { readBack: false, ...(requireCommit ? { requireCommit: true } : {}) });
  }

  override async execute(task: Task, message: Message): Promise<Task> {
    // The unary SDK runner only persists the final result. Publish intermediate
    // snapshots for tasks/get while draining the same execution as SSE.
    for await (const _event of this.runTask(task, message, true)) {
      // runTask applies the event to task in place.
    }
    return task;
  }

  /**
   * Fold the payment outcome into the agent's terminal event, and release the
   * offering.
   *
   * Which half runs depends on when the scheme could settle:
   *
   * - `settled` (`exact`) — already charged before the agent was contacted.
   *   Only the receipt is attached here, on success *and* on failure: the
   *   payer paid either way and the receipt is their proof. A task that fails
   *   after payment is a real cost to them, which is what
   *   `x402_paid_task_failed` counts.
   * - `deferred` (`upto`) — the charge is metered from consumption, which does
   *   not exist until now, so this is the first moment it can be computed. The
   *   token counts come from the `task.complete` frame, which `ws.ts` stashes
   *   on the binding.
   *
   * Only a completed task is settled under `upto`: a failure leaves the
   * payer's authorization unused rather than charging for work they did not
   * get. The corollary is that the output has already streamed to the caller
   * by the time this runs, so a payer who invalidates their authorization
   * mid-task receives the result and a `failed` status. `upto` cannot avoid
   * that — there is nothing to meter before the work — and
   * `x402_unpaid_delivery` counts it.
   */
  private async settleTerminal(
    gate: X402Gate,
    settlement: X402Settlement,
    event: TaskStatusUpdateEvent,
    binding: TaskBinding,
    taskId: string,
    contextId: string,
  ): Promise<TaskStatusUpdateEvent> {
    // The offering row outlives the work — under `exact` it holds the claim
    // that stops a resubmission being charged a second time — so releasing it
    // is this function's job regardless of which branch runs.
    const done = async <T>(value: T): Promise<T> => {
      await gate.clear(taskId);
      return value;
    };

    if (settlement.mode === 'settled') {
      if (event.status.state !== TaskState.COMPLETED) {
        logEvent('x402_paid_task_failed', {
          agentId: this.agentId,
          taskId,
          state: event.status.state,
        });
      }
      return done(this.withReceipt(event, settlement.metadata, taskId, contextId));
    }

    // Deliberately retain the bridge's failed-upto no-charge policy. SDK
    // MerchantGate.abort() charges partial published work; adopting that
    // billing policy is separate from this compatibility upgrade.
    if (event.status.state !== TaskState.COMPLETED) return done(event);

    const read = readTaskUsage(binding.usage, event.status.message?.metadata);
    if (read.source === 'openai-compat') {
      // The client is old enough not to send the protocol field. Billing still
      // works off the legacy key, but this is the signal to chase the client
      // upgrade — the fallback is meant to be retired.
      logEvent('x402_usage_legacy_source', { agentId: this.agentId, taskId });
    }

    const result = await gate.settle({
      taskId,
      contextId,
      obligation: settlement.obligation,
      usage: read.usage,
      ...(read.model !== undefined ? { model: read.model } : {}),
    });
    if (result.kind === 'failed') {
      // The caller already has the output — see the note above. This is the
      // event that quantifies the window, so it is emitted here rather than
      // left implicit in the settlement failure.
      logEvent('x402_unpaid_delivery', { agentId: this.agentId, taskId });
      return done(result.event);
    }
    return done(this.withReceipt(event, result.metadata, taskId, contextId));
  }

  /**
   * Attach settlement metadata to a terminal event's status message, which is
   * where the x402 transport specifies clients read receipts from.
   */
  private withReceipt(
    event: TaskStatusUpdateEvent,
    metadata: Record<string, unknown>,
    taskId: string,
    contextId: string,
  ): TaskStatusUpdateEvent {
    const existing = event.status.message;
    return {
      ...event,
      status: {
        ...event.status,
        message: {
          ...(existing ?? {
            messageId: `${taskId}-x402-receipt`,
            role: 'agent' as const,
            parts: [],
            taskId,
            contextId,
          }),
          metadata: { ...(existing?.metadata ?? {}), ...metadata },
        },
      },
    };
  }

  override executeStream(task: Task, message: Message): AsyncGenerator<TaskStatusUpdateEvent | TaskArtifactUpdateEvent> {
    return this.runTask(task, message, false);
  }

  /**
   * Build a terminal `failed` status event with a coded terminal error (issue
   * #640): the shed (`bridge_overloaded`), per-task-cap, and offload-failure
   * paths all deliver one of these instead of retaining artifact bytes.
   */
  private failureEvent(
    taskId: string,
    contextId: string,
    requestedExtensions: string[] | undefined,
    code: string,
    message: string,
    suffix: string,
  ): TaskStatusUpdateEvent {
    return {
      taskId,
      contextId,
      final: true,
      status: {
        state: TaskState.FAILED,
        timestamp: new Date().toISOString(),
        message: {
          messageId: `${taskId}-${suffix}`,
          role: 'agent',
          parts: [{ text: message }],
          ...terminalErrorMessageFields({ code, message }, requestedExtensions),
          taskId,
          contextId,
        },
      },
    };
  }

  private async *runTask(
    task: Task,
    message: Message,
    polling: boolean,
  ): AsyncGenerator<TaskStatusUpdateEvent | TaskArtifactUpdateEvent> {
    const taskId = task.id;
    const contextId = task.contextId ?? taskId;
    // Guard this request's task-store writes as a message request (see
    // ExecutionWriter) from the first one, including rejections below.
    markMessageRequest();

    // The HTTP boundary places normalized identity in request metadata only as
    // an internal handoff to this executor. Snapshot it, then delete it before
    // any payment-gate or early-return path can append the original Message to
    // task history or return it through the SDK. `_principalId` remains until
    // persistence derives the existing task-owner scope.
    const rawMetadata = (message as { metadata?: Record<string, unknown> }).metadata;
    const principalId =
      typeof rawMetadata?._principalId === 'string' ? rawMetadata._principalId : undefined;
    const actorId =
      typeof rawMetadata?._actorId === 'string' ? rawMetadata._actorId : undefined;
    const authorizationKey =
      typeof rawMetadata?._authorizationKey === 'string'
        ? rawMetadata._authorizationKey
        : undefined;
    const authorizationProfile =
      typeof rawMetadata?._authorizationProfile === 'string'
        ? rawMetadata._authorizationProfile
        : undefined;
    const directOperationGrant = typeof rawMetadata?._operationGrantKey === 'string'
      ? rawMetadata._operationGrantKey : undefined;
    if (rawMetadata) delete rawMetadata._operationGrantKey;
    const presented = rawMetadata?.[IDENTITY_VC_PRESENTED_METADATA_KEY];
    if (rawMetadata) delete rawMetadata[IDENTITY_VC_PRESENTED_METADATA_KEY];
    const forwardMetadata = stripInternalMetadata(rawMetadata);
    const requestedExtensions = message.extensions;

    const admittedConnection = this.registry.getAgent(this.agentId);
    const admittedOwner = admittedConnection?.ownerPrincipal;
    const admittedRevision = admittedConnection?.ownerRevision;
    const capabilities = admittedConnection?.protocolCapabilities;
    if (capabilities?.includes(CALLER_RUNTIME_V1_CAPABILITY) && !resolveExecutionScope({
      agentId: this.agentId, principalId, actorId, authorizationKey, authorizationProfile, capabilities,
    })) {
      const status = {
        state: TaskState.FAILED,
        timestamp: new Date().toISOString(),
        message: { messageId: randomUUID(), role: 'agent' as const,
          parts: [{ text: 'container runtime requires a supported authenticated caller scope' }], taskId, contextId },
      };
      task.status = status;
      task.history = appendHistoryMessage(appendHistoryMessage(task.history ?? [], message), status.message);
      try {
        await this.persistTask(taskId, { status, history: task.history });
      } catch (err) {
        logEvent('task_persist_error', { taskId, error: String(err) });
      }
      yield { taskId, contextId, final: true, status };
      return;
    }

    // x402 payment gate. Runs before the task is bound or forwarded, so an
    // unpaid call never reaches the connected agent and never consumes its
    // capacity. `settlement` is set only when a payment was verified and is
    // therefore owed once the work completes.
    const gate = this.currentGate();
    let settlement: X402Settlement | undefined;
    if (gate) {
      const outcome = await gate.open({ taskId, contextId, message });
      if (outcome.kind === 'halt') {
        task.status = outcome.event.status;
        task.history = appendHistoryMessage(
          appendHistoryMessage(task.history ?? [], message),
          outcome.event.status.message,
        );
        yield outcome.event;
        // The SDK persists non-terminal statuses mid-stream on the streaming
        // path but not on `message/send`, so write it here for both. The
        // resume turn does not depend on this — it reads the offering from
        // the x402 store — but `tasks/get` should report input-required
        // rather than the state the task was loaded with.
        try {
          await this.persistTask(taskId, {
            status: task.status,
            history: task.history,
          });
        } catch (err) {
          logEvent('task_persist_error', { taskId, error: String(err) });
        }
        return;
      }
      settlement = outcome.settlement;
    }

    // The SDK read this task (and, for a follow-up, its earlier files) on the
    // way here, and a request keeps that read reserved until its response is
    // built. An agent turn can take minutes; do not hold other callers' reads
    // behind it.
    releaseHeldArtifactRead();

    const queue = new AsyncEventQueue<TaskStatusUpdateEvent | TaskArtifactUpdateEvent>();
    const ac = new AbortController();

    // In-transit artifact-byte budget (issue #640). Inline file bytes are moved
    // out of the heap into the blob table and dropped from the task object as
    // each frame is persisted (see the consume loop below), so the executor no
    // longer pins every in-flight task's full artifact set — only the frames it
    // is currently offloading. This gate bounds the SUM of those in-transit
    // bytes across executions and WAITS when a burst would exceed it, so every
    // task completes instead of a doomed subset being dropped. See
    // artifact-ingest-gate.ts.
    const ingestGate = this.ingestGate;
    // Next free blob index per artifact id for this execution; appended frames
    // keep counting up so their bytes never collide in the blob table.
    const blobIndex = new Map<string, number>();

    // issue #640 — resident off-heap artifact-byte backpressure. Each enqueued
    // frame charges its resident weight; the budget pauses this agent's socket
    // when the process-wide or per-agent cap is crossed, and sheds the task on a
    // pause deadline. The charge for a frame is released once the consume loop
    // has offloaded it (or dropped it). Only the offload path charges — the
    // no-DB/unit-test path keeps bytes inline exactly as before.
    const chargeReleases = new WeakMap<object, () => void>();
    // Release the resident charge of a frame that will never be consumed (the
    // queue dropped it on shed/teardown), so its bytes free immediately.
    const disposeQueued = (item: object): void => {
      const release = chargeReleases.get(item);
      if (release) {
        chargeReleases.delete(item);
        release();
      }
    };
    // Per-task cumulative caps — the deterministic stop for an endless flood.
    const taskTotals = new TaskArtifactTotals(this.taskCaps);
    const intake: IntakeControl = {
      // Resolve the socket lazily so a reconnect's NEW socket is the one
      // paused/resumed, and tolerate a gone socket. Public ws.pause/resume only
      // (ws 8.20.x) — never a `_socket` monkeypatch.
      pause: () => { const ws = this.registry.getAgent(this.agentId)?.ws; if (ws) pauseFor(ws, 'resident'); },
      resume: () => { const ws = this.registry.getAgent(this.agentId)?.ws; if (ws) resumeFor(ws, 'resident'); },
    };
    // Assigned once the queue/binding teardown context exists below; the budget
    // only invokes it on a pause deadline, long after this assignment runs.
    let shedTask: () => void = () => {};
    const residency: TaskResidency = this.offloadSql
      ? this.residentBudget.registerTask({
          agentId: this.agentId,
          taskId,
          intake,
          onShed: () => shedTask(),
        })
      : { charge: () => () => {}, residentBytes: 0, dispose: () => {} };

    const outputReceipts = new WeakMap<object, OutputReceipt>();
    const enqueue = (event: TaskStatusUpdateEvent | TaskArtifactUpdateEvent, receipt?: OutputReceipt) => {
      if (receipt) outputReceipts.set(event, receipt);
      return queue.push(event);
    };
    const sink: TaskSink = {
      // A status frame's message waits in the same queue behind any artifact
      // being offloaded, so a producer that ignores acks could pile those up
      // just as it could artifacts. Charge its message so the same budget
      // paces it; released when the consume loop dequeues it.
      pushStatus: (event, receipt) => {
        if (!this.offloadSql) { enqueue(event, receipt); return; }
        const release = residency.charge(estimateSerializedBytes(event));
        chargeReleases.set(event, release);
        if (!enqueue(event, receipt)) release();
      },
      // Two synchronous steps the instant a frame is enqueued, both before the
      // next frame can arrive (only on the offload path):
      //   1. Move its inline file bytes OFF the V8 heap into an external Buffer,
      //      so a burst waits in external memory instead of piling Base64 into
      //      the old-space the heap limit governs.
      //   2. CHARGE those bytes against the resident budget, which PAUSES this
      //      agent's socket once the cap is crossed — the bound on RSS for a
      //      producer that ignores acks. Released when the consume loop offloads
      //      the frame, or now if the queue already closed (shed/teardown).
      pushArtifact: (event, receipt) => {
        if (!this.offloadSql) { enqueue(event, receipt); return; }
        const framed = { ...event, artifact: bufferizeArtifactFrame(event.artifact) };
        const release = residency.charge(residentFrameWeight(framed.artifact));
        chargeReleases.set(framed, release);
        if (!enqueue(framed, receipt)) release();
      },
      finish: () => queue.end(),
    };

    // The /agents/:id route stashes server-internal context on
    // `message.metadata` under `_`-prefixed keys (matching the admin route's
    // `_principalId` / `_bearerToken` convention). `_principalId` flows into
    // the binding so accept-path logs in ws.ts can correlate caller →
    // completed task without exposing it to the client agent over the wire.
    const callerContextVersion = selectCallerContextVersion(capabilities);
    const hasPresented = Array.isArray(presented) && presented.length > 0;
    const hasCallerInput = principalId !== undefined || actorId !== undefined || hasPresented;
    const canonicalCaller =
      callerContextVersion !== undefined && hasCallerInput
        ? createCanonicalCallerContext({
            ...(principalId !== undefined ? { principalId } : {}),
            ...(actorId !== undefined ? { actorId } : {}),
            ...(hasPresented
              ? { attestations: presented as CallerAttestationV2[] }
              : {}),
          })
        : undefined;
    const caller = serializeCallerContext(canonicalCaller, callerContextVersion);
    const executionScope = caller === undefined ? undefined : resolveExecutionScope({
      agentId: this.agentId, principalId, actorId, authorizationKey, authorizationProfile,
      capabilities,
    });
    if (callerContextVersion !== undefined && hasCallerInput && caller === undefined) {
      // Do not put the raw principal or schema details in logs. An invalid
      // transport-owned value is omitted instead of emitting a task.assign
      // frame that the upgraded client would reject wholesale.
      logEvent('caller_context_omitted', {
        agentId: this.agentId,
        taskId,
        reason: 'invalid_transport_owned_context',
      });
    }
    const replayCapable = capabilities?.includes(TASK_REPLAY_CAPABILITY) === true;
    const executionId = replayCapable ? randomUUID() : undefined;
    const binding: TaskBinding = {
      agentId: this.agentId,
      taskId,
      contextId,
      sink,
      ...(executionId !== undefined ? { executionId, nextClientSeq: 0 } : {}),
      ...(principalId !== undefined ? { principalId } : {}),
      ...(actorId !== undefined ? { actorId } : {}),
      ...(authorizationProfile !== undefined ? { authorizationProfile } : {}),
      ...(authorizationKey !== undefined ? { authorizationKey } : {}),
      ...(requestedExtensions !== undefined ? { requestedExtensions } : {}),
    };
    if (this.attachments && admittedConnection && capabilities?.includes(MANAGED_FILES_CAPABILITY)) {
      binding.attachmentRegistration = attachmentScope(admittedConnection, binding).registration;
    }
    // Publish this dispatch as the task's latest execution (docs/tool-approval-v1.md
    // dispatch marker) BEFORE binding: bindTask fails any execution it
    // supersedes, and that execution's writes must already be stale by then.
    // A dispatch without replay clears a stale marker. Failing to persist the
    // marker fails this dispatch closed rather than leaving the guard unset.
    // The ownership check runs first so a rejected dispatch never takes over
    // the marker from the legitimate live binding. Starting from an empty
    // artifact list keeps this execution's persisted output its own.
    const accumulatedArtifacts: Artifact[] = [];
    // Legacy tasks accumulate across turns. Persist that union ourselves:
    // strict stores reject the SDK's later merge once our final save wins.
    // Replay-capable tasks intentionally expose only this execution's output.
    const priorArtifacts = executionId === undefined ? task.artifacts ?? [] : [];
    let rejection: { code: string; message: string; suffix: string } | undefined;
    let interrupted: Task | undefined;
    let sent = false;
    let resetMetadataChanged = false;
    let history = appendHistoryMessage(task.history ?? [], message);
    const scheme = executionScope && principalId ? operationCallerScheme({ principalId, actorId }) : undefined;
    const grantKey = scheme === 'federated' ? authorizationKey : directOperationGrant;
    const lookup = scheme && grantKey && admittedRevision !== undefined &&
      requestedExtensions?.includes(OPERATION_APPROVAL_EXTENSION_URI) ? this.operationNamesFor : undefined;
    const sameRegistration = () => !!admittedConnection && admittedConnection === this.registry.getAgent(this.agentId)
      && admittedConnection.ownerPrincipal === admittedOwner && admittedConnection.ownerRevision === admittedRevision;
    const stillAdmitted = () => !lookup || (sameRegistration() && !!grantKey &&
      operationGrantIsActive(grantKey, admittedConnection!.allowedCallers));
    const dispatch = async (mark: boolean): Promise<boolean> => {
      if (!stillAdmitted()) return false;
      const operationNames = lookup && scheme && admittedConnection ? await lookup(admittedConnection, scheme) : undefined;
      // Do not displace an existing marker while policy is loading. A transfer
      // updates the same connection object, so its ownership epoch matters too.
      if (!stillAdmitted()) return false;
      const store = this.taskStore;
      const previous = this.registry.getBinding(taskId);
      if (previous && previous.agentId !== this.agentId) return false;
      const wireParts = partsToWire(message.parts);
      const managed = wireParts.flatMap((part, index) => {
        const id = part.kind === 'file' && part.file.uri ? attachmentId(part.file.uri) : undefined;
        return id && part.kind === 'file' ? [{ id, index, file: part.file }] : [];
      });
      if (managed.length) {
        if (managed.length > 16 || !principalId || !this.attachments || !admittedConnection ||
            !capabilities?.includes(MANAGED_FILES_CAPABILITY)) throw new AttachmentError();
        const scope = attachmentScope(admittedConnection, binding);
        const urls = await this.attachments.claimInputs(managed.map(part => part.id), scope, taskId);
        binding.managedInputs = new Map(managed.map(({ index, id }) => [index, id]));
        for (const { id, index, file } of managed) {
          wireParts[index] = { kind: 'file', file: { name: file.name, mimeType: file.mimeType, uri: urls.get(id)! } };
        }
        if (!sameRegistration()) throw new AttachmentError();
      }
      const marker = mark && supportsExecutionMarking(store)
        ? await store.markExecution(taskId, executionId, accumulatedArtifacts) : undefined;
      if (marker && 'terminal' in marker) {
        interrupted = marker.terminal;
        return false;
      }
      if (!stillAdmitted() || (managed.length > 0 && !sameRegistration()) || !this.registry.bindTask(binding)) {
        if (marker) {
          if (previous) this.registry.supersedeBinding(previous);
          interrupted = await marker.failUnsent({
            state: TaskState.FAILED, timestamp: new Date().toISOString(),
            message: { messageId: `${taskId}-dispatch-rejected`, role: 'agent', taskId, contextId,
              parts: [{ text: 'Agent authorization changed before dispatch' }] },
          });
        }
        return false;
      }
      resetMetadataChanged = (task.metadata?.['vicoop.runtime'] as { workspaceReset?: boolean })?.workspaceReset === true;
      task.metadata = dispatchMetadata(task.metadata, executionId);
      if (executionId !== undefined) delete task.artifacts;
      this.abortControllers.set(taskId, ac);
      task.history = history;
      if (operationNames?.length && admittedRevision !== undefined && grantKey) {
        binding.operationGrant = { names: operationNames, ownerRevision: admittedRevision, grantKey };
      }
      sent = this.registry.sendToAgent(this.agentId, {
        type: 'task.assign', taskId,
        ...(executionId !== undefined ? { executionId } : {}), contextId,
        ...(managed.length ? { managedInputIndices: managed.map(part => part.index) } : {}),
        message: {
          role: message.role, parts: wireParts, messageId: message.messageId,
          ...(forwardMetadata !== undefined ? { metadata: forwardMetadata } : {}),
          ...(message.extensions !== undefined ? { extensions: message.extensions } : {}),
        },
        ...(message.extensions !== undefined ? { requestedExtensions: message.extensions } : {}),
        ...(operationNames?.length ? { operationNames } : {}),
        ...(caller !== undefined ? { caller } : {}),
        ...(admittedConnection?.backendKind === 'orca-bot' && sameRegistration() &&
          admittedConnection.allowedCallers.length === 1 && principalId &&
          admittedConnection.allowedCallers[0] === principalId && !actorId &&
          !authorizationProfile ? { singleCaller: true as const } : {}),
        ...(executionScope !== undefined ? { executionScope } : {}),
      });
      return true;
    };
    try {
      const store = this.taskStore;
      // Acceptance can precede payment checks or marker persistence. Serialize
      // the entire dispatch (including task.assign) with cancellation so a
      // canceled task cannot be revived, nor can cancel arrive before assign.
      const bound = typeof store.getTask === 'function'
        ? await this.registry.serializeDispatch(taskId, async () => {
          const current = await store.getTask(taskId);
          if (current && TERMINAL_STATES.has(current.status.state)) {
            interrupted = current;
            return false;
          }
          const holder = this.registry.getBinding(taskId);
          if (holder && holder.agentId !== this.agentId) return false;
          return dispatch(true);
        })
        : await dispatch(false);
      if (!bound && !interrupted) {
        rejection = { code: 'task_owner_mismatch', message: 'task ownership validation failed', suffix: 'owner-mismatch' };
      }
    } catch (err) {
      if (err instanceof AttachmentError) {
        rejection = { code: 'invalid_attachment', message: err.message, suffix: 'invalid-attachment' };
      } else {
        logEvent('task_persist_error', { taskId, phase: 'execution_marker', error: String(err) });
        rejection = { code: 'task_persist_failed', message: 'task dispatch could not be recorded', suffix: 'persist-failed' };
      }
    }
    if (interrupted) {
      queue.end();
      residency.dispose();
      const event = { taskId, contextId, final: true, status: interrupted.status };
      const terminal = gate && settlement
        ? await this.settleTerminal(gate, settlement, event, binding, taskId, contextId)
        : event;
      task.status = terminal.status;
      task.history = interrupted.history;
      task.artifacts = interrupted.artifacts;
      task.metadata = interrupted.metadata;
      yield terminal;
      return;
    }
    if (rejection) {
      // This queue will never be consumed because the binding was rejected.
      // Close it now, and do not publish the AbortController into the task map.
      queue.end();
      residency.dispose();
      const failEvent: TaskStatusUpdateEvent = {
        taskId,
        contextId,
        final: true,
        status: {
          state: TaskState.FAILED,
          timestamp: new Date().toISOString(),
          message: {
            messageId: `${taskId}-${rejection.suffix}`,
            role: 'agent',
            parts: [{ text: rejection.message }],
            ...terminalErrorMessageFields(
              {
                code: rejection.code,
                message: rejection.message,
              },
              requestedExtensions,
            ),
            taskId,
            contextId,
          },
        },
      };
      const terminal =
        gate && settlement
          ? await this.settleTerminal(gate, settlement, failEvent, binding, taskId, contextId)
          : failEvent;
      task.status = terminal.status;
      task.history = appendHistoryMessage(
        appendHistoryMessage(task.history ?? [], message),
        terminal.status.message,
      );
      yield terminal;
      try {
        await this.persistTask(taskId, {
          status: task.status,
          history: task.history,
        });
      } catch (err) {
        logEvent('task_persist_error', { taskId, error: String(err) });
      }
      return;
    }
    if (!sent) {
      logEvent('task_unreachable', {
        agentId: this.agentId,
        taskId,
        contextId,
        ...(principalId !== undefined ? { principalId } : {}),
      });
      const failEvent: TaskStatusUpdateEvent = {
        taskId,
        contextId,
        final: true,
        status: {
          state: TaskState.FAILED,
          timestamp: new Date().toISOString(),
          message: {
            messageId: `${taskId}-unreach`,
            role: 'agent',
            parts: [{ text: 'client not connected' }],
            ...terminalErrorMessageFields(
              {
                code: 'client_not_connected',
                message: 'client not connected',
              },
              requestedExtensions,
            ),
            taskId,
            contextId,
          },
        },
      };
      // Nothing was dispatched, so nothing will be charged; drop out of the
      // resident budget before the awaited settlement below can throw.
      residency.dispose();
      // Route through the same terminal handling as any other failure. The
      // agent can disconnect between verify and here, and under `exact` the
      // payer has already been charged by that point — this is what attaches
      // their receipt, records `x402_paid_task_failed`, and releases the
      // offering. Skipping it also left `deferred` offerings uncleared.
      const terminal =
        gate && settlement
          ? await this.settleTerminal(gate, settlement, failEvent, binding, taskId, contextId)
          : failEvent;
      task.status = terminal.status;
      history = appendHistoryMessage(history, terminal.status.message);
      task.history = history;
      this.registry.unbindTask(taskId, binding);
      if (this.abortControllers.get(taskId) === ac) this.abortControllers.delete(taskId);
      yield terminal;
      try {
        await this.persistTask(taskId, {
          status: task.status,
          history: task.history,
        });
      } catch (err) {
        logEvent('task_persist_error', { taskId, error: String(err) });
      }
      return;
    }

    // Status events carry the execution they came from (same key and shape as
    // the task's dispatch marker), so a subscriber on a reused task ID can tell
    // a superseded execution's final event from the current one's.
    const withOrigin = (event: TaskStatusUpdateEvent): TaskStatusUpdateEvent => executionId === undefined
      ? event
      : { ...event, metadata: { ...(event.metadata ?? {}), [EXECUTION_MARKER_KEY]: { executionId } } };

    // Shed (issue #640): the resident budget calls this when this task is the
    // biggest on a socket that stayed paused past its deadline (nothing drained
    // — e.g. a stalled Postgres). Stop the native work, DISCARD this task's
    // queued frames (releasing their resident charges so they are not offloaded
    // ahead of the terminal), then deliver a retryable `bridge_overloaded`
    // terminal and close. The consume loop settles it like any other terminal.
    shedTask = () => {
      logEvent('task_shed_overloaded', {
        agentId: this.agentId, taskId, contextId,
        residentBytes: residency.residentBytes,
        ...(principalId !== undefined ? { principalId } : {}),
      });
      this.registry.sendToAgent(this.agentId, {
        type: 'task.cancel', trigger: 'bridge_overloaded', taskId,
        ...(binding.executionId !== undefined ? { executionId: binding.executionId } : {}),
      });
      queue.discardBuffered(disposeQueued);
      queue.push(this.failureEvent(
        taskId, contextId, requestedExtensions,
        'bridge_overloaded', 'bridge overloaded; retry the request', 'overloaded',
      ));
      queue.end();
    };

    // Inactivity backstop: reset on every inbound frame; on expiry, fabricate a
    // terminal `failed` status and close the queue so this generator returns
    // and the SSE stream closes. Push-after-end and end-after-terminal are
    // no-ops (AsyncEventQueue), so racing a real terminal frame is harmless.
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const clearWatchdog = (): void => {
      if (watchdog !== undefined) {
        clearTimeout(watchdog);
        watchdog = undefined;
      }
    };
    const armWatchdog = (): void => {
      if (this.inactivityTimeoutMs <= 0) return;
      clearWatchdog();
      watchdog = setTimeout(() => {
        if (this.registry.approvals.waiting(binding)) { armWatchdog(); return; }
        queue.push({
          taskId,
          contextId,
          final: true,
          status: {
            state: TaskState.FAILED,
            timestamp: new Date().toISOString(),
            message: {
              messageId: `${taskId}-inactivity`,
              role: 'agent',
              parts: [{ text: 'task timed out: no activity from the connected agent' }],
              ...terminalErrorMessageFields(
                {
                  code: 'inactivity_timeout',
                  message: 'no activity from the connected agent',
                },
                requestedExtensions,
              ),
              taskId,
              contextId,
            },
          },
        });
        queue.end();
        logEvent('task_inactivity_timeout', {
          agentId: this.agentId,
          taskId,
          contextId,
          inactivityMs: this.inactivityTimeoutMs,
          ...(principalId !== undefined ? { principalId } : {}),
        });
      }, this.inactivityTimeoutMs);
    };

    // Observability for the "response arrived but the stream never closed"
    // class: track whether the client ever sent a frame it marked `final`
    // (terminal OR a final non-terminal state like input-required). A stream
    // that closes without ever seeing one ended abnormally (client abort, or a
    // queue closed by something other than a proper terminal) — exactly the
    // shape we want to catch. Emitted once, only for those cases (clean
    // terminals are already covered by ws.ts task_completed/task_failed).
    const streamStartedAt = Date.now();
    let sawFinalEvent = false;
    let deliveryAuthorized = false;

    // Fold queued progress in FIFO order, then write the latest values of
    // every changed field together. No detached write can race the final save.
    let pending: TaskUpdate = {};
    const checkpoint = async (update: TaskUpdate, immediate: boolean) => {
      Object.assign(pending, update);
      if (!immediate && queue.hasBufferedEvents) return;
      try {
        await this.persistTask(taskId, pending);
        pending = {};
      } catch (err) {
        logEvent('task_persist_error', { taskId, phase: 'unary_progress', error: String(err) });
      }
    };

    // Confirm this individual file or reset notice only after the executor
    // accepts and persists it. A later backend failure cannot revoke that write.
    const storeOutput = async (receipt: OutputReceipt, update: TaskUpdate) => {
      if (!executionScope || !executionId) return;
      try {
        await this.persistTask(taskId, { ...pending, ...update }, true);
        pending = {};
      } catch (error) {
        logEvent('task_persist_error', { taskId, phase: 'caller_output_receipt', error: String(error) });
        return;
      }
      this.registry.sendToAgent(this.agentId, { type: 'task.ack', taskId, executionId,
        acceptedSeq: receipt.seq, storedOutput: { scope: executionScope.id, id: receipt.id } });
    };

    try {
      armWatchdog();
      for await (let event of queue.iterate(ac.signal)) {
        armWatchdog();
        if (!('artifact' in event)) disposeQueued(event);
        if (gate && settlement && !deliveryAuthorized &&
          ('artifact' in event || (event.status.message?.parts.length ?? 0) > 0)) {
          const refusal = await gate.authorizeDelivery(taskId, contextId);
          if (refusal) {
            // No output may cross the publication boundary after the payment
            // lifecycle has expired or failed. Stop native work as well.
            this.registry.sendToAgent(this.agentId, {
              type: 'task.cancel', trigger: 'payment_refused', taskId,
              ...(binding.executionId !== undefined ? { executionId: binding.executionId } : {}),
            });
            event = refusal;
          } else {
            deliveryAuthorized = true;
          }
        }
        if ('artifact' in event) {
          // Release this frame's resident-byte charge once we are done with it
          // (after offload, or after a decision to fail). Taken in
          // sink.pushArtifact; see the resident budget (issue #640).
          const releaseCharge = chargeReleases.get(event);
          chargeReleases.delete(event);

          // Per-task cumulative caps (issue #640): the deterministic stop for an
          // endless single-task append flood, which backpressure alone cannot
          // catch (a promptly-offloaded frame never raises resident bytes, and
          // the task never ends). Checked BEFORE offload so a capped task never
          // writes the frame that crossed the line.
          let failure: TaskStatusUpdateEvent | undefined;
          let failureTrigger: 'artifact_cap_exceeded' | 'artifact_offload_failed' | undefined;
          const breach = taskTotals.add(frameWeights(event.artifact, { folds: foldsIntoExisting(accumulatedArtifacts, event) }));
          if (breach) {
            logEvent('task_artifact_cap_exceeded', {
              agentId: this.agentId, taskId, field: breach.field, value: breach.value, limit: breach.limit,
            });
            failure = this.failureEvent(
              taskId, contextId, requestedExtensions, 'artifact_cap_exceeded',
              `task exceeded its artifact ${breach.field} limit`, 'cap-exceeded',
            );
            failureTrigger = 'artifact_cap_exceeded';
          }

          // Stream this frame's inline file bytes out of the heap into the blob
          // table, keeping only a lightweight reference in the task object — so
          // neither `accumulatedArtifacts`/`task.artifacts` nor the persisted
          // `task_json` pins the Base64 for the task's whole lifetime. The gate
          // bounds how many frames' bytes are in transit at once; the resident
          // budget (above) paces intake. Text/data parts stay inline. The read
          // paths (tasks/get, blocking send, file delivery) rehydrate the bytes.
          let retained = event;
          if (!failure && this.offloadSql) {
            const release = await ingestGate.acquire(offloadFrameBytes(event.artifact));
            try {
              const base = blobIndex.get(event.artifact.artifactId) ?? 0;
              const { artifact: refArtifact, nextIndex } = await offloadArtifactFrame(
                this.offloadSql, taskId, event.artifact, base, OFFLOAD_STATEMENT_TIMEOUT_MS,
              );
              blobIndex.set(event.artifact.artifactId, nextIndex);
              retained = { ...event, artifact: refArtifact };
            } catch (err) {
              // Offload failed — FAIL the task (issue #640). Retaining the bytes
              // inline under an unhealthy DB reintroduces exactly the unbounded
              // off-heap growth this fix removes, so never fall back to inline.
              logEvent('artifact_offload_error', { agentId: this.agentId, taskId, error: String(err) });
              failure = this.failureEvent(
                taskId, contextId, requestedExtensions, 'artifact_offload_failed',
                'artifact storage failed', 'offload-failed',
              );
              failureTrigger = 'artifact_offload_failed';
            } finally {
              release();
            }
          }
          // The resident bytes have now left the heap (persisted) or are being
          // abandoned (failure) — release the charge either way, which resumes a
          // paused socket once the connection falls below the low-water mark.
          releaseCharge?.();

          if (failure) {
            // Stop native work, DISCARD any frames still queued for this task
            // (releasing their charges), and deliver the terminal through the
            // normal status path below (no `continue`).
            this.registry.sendToAgent(this.agentId, {
              type: 'task.cancel', trigger: failureTrigger!, taskId,
              ...(binding.executionId !== undefined ? { executionId: binding.executionId } : {}),
            });
            queue.discardBuffered(disposeQueued);
            event = failure;
          } else {
            // Mirror the (now dereferenced) artifact onto the task object so the
            // post-stream read path (push notifications, sync `message/send`)
            // and `tasks/get` see the same artifacts the streaming consumers
            // received.
            appendArtifactChunk(accumulatedArtifacts, retained);
            noteArtifactsChanged();
            task.artifacts = taskArtifacts(priorArtifacts, accumulatedArtifacts);
            const receipt = outputReceipts.get(event);
            if (receipt) await storeOutput(receipt, { artifacts: task.artifacts });
            else if (polling) {
              const hasFile = retained.artifact.parts.some(
                part => 'raw' in part || 'url' in part || ARTIFACT_BLOB_REF_KEY in part,
              );
              await checkpoint({ artifacts: task.artifacts }, hasFile && event.lastChunk !== false);
            }
            // The unary path (execute: blocking + nonblocking) has no streaming
            // reader — blocking reads the rehydrated task back from the store —
            // so it yields the dereferenced frame and never re-inflates the
            // bytes, which keeps a concurrent nonblocking burst off the heap. A
            // live SSE consumer (executeStream) needs the bytes on the wire, so
            // that one frame is re-materialized from its off-heap Buffer. The
            // SDK's streaming loop keeps what it is handed until the next
            // status event replaces it with the task's reference form, so on
            // this path a task's files can be inline at once; the per-task cap
            // is what bounds that.
            if (polling) {
              yield retained;
            } else {
              yield { ...event, artifact: inlineArtifactFrame(event.artifact) };
            }
            continue;
          }
        }
        // Only a consumed notice can be reflected in the blocking response.
        const receipt = outputReceipts.get(event);
        if (receipt && executionScope && (event.metadata?.['vicoop.runtime'] as { workspaceReset?: boolean })?.workspaceReset === true) {
          task.metadata = { ...task.metadata, 'vicoop.runtime': {
            workspaceReset: true, workspaceRestored: false, conversationReset: true,
          } };
          resetMetadataChanged = true;
        }
        const metadataUpdate = resetMetadataChanged ? { metadata: task.metadata } : {};
        if (event.final) sawFinalEvent = true;
        if (TERMINAL_STATES.has(event.status.state)) {
          // Settle before recording anything: a settlement failure replaces
          // the agent's terminal event outright, and appending the original
          // first would leave both in history.
          const terminal =
            gate && settlement
              ? await this.settleTerminal(gate, settlement, event, binding, taskId, contextId)
              : event;
          // Terminal — mutate task in place so the request-handler's
          // post-stream read reflects the final state.
          history = appendHistoryMessage(history, terminal.status.message);
          task.history = history;
          task.status = terminal.status;
          if (accumulatedArtifacts.length > 0) {
            task.artifacts = taskArtifacts(priorArtifacts, accumulatedArtifacts);
          }
          // Settlement may copy the message to attach payment metadata while
          // retaining its file parts; a replacement failure has different parts.
          if (receipt && event.status.message && terminal.status.message?.parts === event.status.message.parts)
            await storeOutput(receipt, { status: task.status, history, ...metadataUpdate });
          yield withOrigin(terminal);
          break;
        }
        const previousState = task.status.state;
        history = appendHistoryMessage(history, event.status.message);
        task.history = history;
        task.status = event.status;
        // Polling/subscribing clients must see the suspended state while the
        // original streaming call remains open, and its subsequent resumption.
        if (receipt) await storeOutput(receipt, { status: task.status, history, ...metadataUpdate });
        else if ((previousState === TaskState.AUTH_REQUIRED) !== (event.status.state === TaskState.AUTH_REQUIRED)) {
          // Approval can suspend all further frames. A failed transition must
          // surface even if there will be no later checkpoint to retry it.
          await this.persistTask(taskId, { ...pending, status: task.status, history, ...metadataUpdate });
          pending = {};
        } else if (polling) {
          await checkpoint({ status: task.status, history, ...metadataUpdate }, event.final ||
            previousState !== event.status.state || event.status.state !== TaskState.WORKING);
        }
        yield withOrigin(event);
      }
      // Stop the watchdog before the awaited persist below — the stream is done
      // producing, so a timer firing during the DB write would be spurious.
      clearWatchdog();

      if (!TERMINAL_STATES.has(task.status.state)) {
        // Stream ended without a terminal frame (e.g. queue closed by
        // disconnect handler that already pushed a failed status — that
        // status is now in `task.status`). Defensive: mark canceled.
        if (ac.signal.aborted) {
          task.status = {
            state: TaskState.CANCELED,
            timestamp: new Date().toISOString(),
          };
        }
      }

      try {
        await this.persistTask(taskId, {
          ...(resetMetadataChanged ? { metadata: task.metadata } : {}),
          status: task.status,
          history: task.history,
          ...(accumulatedArtifacts.length > 0 ? { artifacts: task.artifacts } : {}),
        });
      } catch (err) {
        logEvent('task_persist_error', { taskId, error: String(err) });
      }
    } finally {
      clearWatchdog();
      // Defensively release every resident-byte charge this task still holds
      // (issue #640): any frame left buffered on an aborted stream, or a charge
      // whose per-frame release was missed, is zeroed here so a torn-down task
      // never leaves the budget pinned and a paused peer wedged. Also drops the
      // task from the budget, resuming the socket if it was the last one.
      residency.dispose();
      if (!sawFinalEvent) {
        // Closed without any client-marked-final frame — abnormal teardown.
        logEvent('task_stream_closed', {
          agentId: this.agentId,
          taskId,
          contextId,
          durationMs: Date.now() - streamStartedAt,
          reason: ac.signal.aborted ? 'aborted' : 'no_final_frame',
          finalState: task.status.state,
          ...(principalId !== undefined ? { principalId } : {}),
        });
      }
      this.registry.unbindTask(taskId, binding);
      if (this.abortControllers.get(taskId) === ac) this.abortControllers.delete(taskId);
    }
  }

  override async cancel(task: Task): Promise<Task> {
    return this.registry.serializeDispatch(task.id, () => this.cancelCurrent(task));
  }

  private async cancelCurrent(task: Task): Promise<Task> {
    const latest = await this.taskStore.getTask?.(task.id);
    if (latest) task = latest;
    if (TERMINAL_STATES.has(task.status.state)) throw new TaskNotCancelableError('Task cannot be canceled');
    const taskId = task.id;
    const contextId = task.contextId ?? taskId;
    const ac = this.abortControllers.get(taskId);
    const binding = this.registry.getBinding(taskId);

    if (binding && binding.agentId !== this.agentId) {
      logEvent('binding_owner_mismatch', {
        agentId: this.agentId,
        ownerAgentId: binding.agentId,
        taskId,
        operation: 'cancel',
      });
      throw new TaskNotCancelableError('Task cannot be canceled');
    }

    // Notify the connected client so it can abort in-flight work and
    // emit its own task.fail / task.complete frame.
    this.registry.sendToAgent(this.agentId, {
      type: 'task.cancel', trigger: 'explicit_request',
      taskId,
      ...(binding?.executionId !== undefined ? { executionId: binding.executionId } : {}),
    });

    // Deliver the CANCELED terminal through the sink FIRST, then finish the
    // queue: the executor's iterate() consumes the terminal event (breaking on
    // TERMINAL_STATES) and yields it to the client before the stream closes.
    // Aborting first would resolve iterate() with `done` and leave this event
    // buffered-but-unyielded — the stream would close without ever delivering
    // the terminal frame. The ac.abort() below is then only a fallback to
    // unblock a parked executor when there was no binding to deliver through.
    if (binding) {
      const cancelStatus: TaskStatusUpdateEvent = {
        taskId,
        contextId,
        final: true,
        status: {
          state: TaskState.CANCELED,
          timestamp: new Date().toISOString(),
        },
      };
      binding.sink.pushStatus(cancelStatus);
      binding.sink.finish();
    }

    if (ac && !ac.signal.aborted) ac.abort();

    task.status = {
      state: TaskState.CANCELED,
      timestamp: new Date().toISOString(),
    };
    try {
      await this.persistTask(taskId, { status: task.status });
    } catch (err) {
      logEvent('task_persist_error', { taskId, error: String(err) });
    }
    return task;
  }
}
