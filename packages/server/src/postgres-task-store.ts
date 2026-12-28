import { operationGrantIsActive } from './operation-callers.js';
import { canonicalJson } from './canonical-json.js';
import { createHash, randomUUID } from 'node:crypto';
import type {
  Artifact,
  Task,
  Message,
  CreateTaskParams,
  SendMessageParams,
  ListTasksParams,
  ListTasksResult,
  TaskUpdate,
  TaskStore,
} from '@a2x/sdk';
import { InvalidParamsError, TaskNotFoundError, TaskState, TERMINAL_STATES } from '@a2x/sdk';
import { normalizeTaskParts } from './parts.js';
import { ByteBudgetGate, artifactBytes, sharedArtifactWriteGate } from './artifact-write-gate.js';
import { blobRefArtifactIds, hasBlobRefs, rehydrateTaskArtifacts } from './artifact-blob-store.js';
import { currentArtifactReadScope, releaseHeldArtifactRead } from './artifact-read-scope.js';
import { sharedArtifactReadGate } from './artifact-ingest-gate.js';
import { OPENAI_COMPAT_EXTENSION_URI } from '@vicoop-bridge/protocol';
import type postgres from 'postgres';
import type { Sql, SqlExecutor } from './db.js';
import { PUBLIC_TASK_PROFILE, type TaskListAccess } from './task-access.js';
import { logEvent, truncate } from './log.js';
import { IDENTITY_VC_PRESENTED_METADATA_KEY } from './identity-vc/types.js';
import { executionMarker, executionWriter, withExecutionMarker, type ExecutionMark } from './execution-marker.js';

const MAX_CONTEXT_TASKS = 10;

// Diagnostic threshold (issue #414): emit a `task_store_slow_update` log event
// when an `updateTask` takes at least this long. `updateTask` sits on the A2A
// SSE critical path — the @a2x/sdk `await`s it (un-caught) before yielding each
// streamed non-terminal status, INCLUDING every 10s liveness heartbeat, to the
// router's stream — so a slow/blocked write here freezes the outbound stream
// and can trip the router's stall watchdog while the client runs on to a normal
// completion. Logging slow writes lets a router stall be correlated against a
// concrete write duration. Configurable via `VICOOP_TASKSTORE_SLOW_MS`
// (milliseconds); default 1000. Set to 0 to log every write. Read per call
// (the cost is nil next to a DB round-trip) so it stays reconfigurable/testable.
function slowUpdateThresholdMs(): number {
  const raw = process.env.VICOOP_TASKSTORE_SLOW_MS;
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : 1000;
}

type MessageWithMetadata = Message & { metadata?: Record<string, unknown> };

interface TaskAuthorizationBinding {
  principalId?: string;
  actorId?: string;
  profileId?: string;
  authorizationKey?: string;
  operationGrantKey?: string;
}

function authorizationBindingFromMetadata(
  metadata: Record<string, unknown> | undefined,
): TaskAuthorizationBinding {
  const stringValue = (key: string) => {
    const value = metadata?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  return {
    principalId: stringValue('_principalId'),
    actorId: stringValue('_actorId'),
    profileId: stringValue('_authorizationProfile'),
    authorizationKey: stringValue('_authorizationKey'),
    operationGrantKey: stringValue('_operationGrantKey'),
  };
}

function extractOwnerPrincipal(task: Task): string | undefined {
  for (const msg of task.history ?? []) {
    const principal = (msg as MessageWithMetadata).metadata?._principalId;
    if (typeof principal === 'string') return principal;
  }
  const statusPrincipal = (task.status?.message as MessageWithMetadata | undefined)?.metadata
    ?._principalId;
  if (typeof statusPrincipal === 'string') return statusPrincipal;
  return undefined;
}

function extractAuthorizationField(
  task: Task,
  key: '_actorId' | '_authorizationProfile' | '_authorizationKey',
): string | undefined {
  for (const msg of task.history ?? []) {
    const value = (msg as MessageWithMetadata).metadata?.[key];
    if (typeof value === 'string') return value;
  }
  const statusValue = (task.status?.message as MessageWithMetadata | undefined)?.metadata?.[key];
  return typeof statusValue === 'string' ? statusValue : undefined;
}

function stripMessageMetadata(msg: Message): Message {
  const metadata = (msg as MessageWithMetadata).metadata ?? {};
  const {
    _bearerToken,
    _principalId,
    _actorId,
    _authorizationProfile,
    _authorizationKey,
    _operationGrantKey,
    [IDENTITY_VC_PRESENTED_METADATA_KEY]: _presented,
    ...rest
  } = metadata;
  void _bearerToken;
  void _principalId;
  void _actorId;
  void _authorizationProfile;
  void _authorizationKey;
  void _operationGrantKey;
  void _presented;
  const clean = Object.keys(rest).length ? rest : undefined;
  if (clean) return { ...msg, metadata: clean };
  const { metadata: _meta, ...m } = msg as MessageWithMetadata;
  void _meta;
  return m as Message;
}

function stripTaskMetadata(metadata: Record<string, unknown> | undefined) {
  if (!metadata) return undefined;
  const {
    _bearerToken,
    _principalId,
    _actorId,
    _authorizationProfile,
    _authorizationKey,
    _operationGrantKey,
    [IDENTITY_VC_PRESENTED_METADATA_KEY]: _presented,
    ...rest
  } = metadata;
  void _bearerToken;
  void _principalId;
  void _actorId;
  void _authorizationProfile;
  void _authorizationKey;
  void _operationGrantKey;
  void _presented;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// Drop the request-scoped `chat_completions_request` envelope from the
// persisted copy of an openai-compat task. Per the openai-compat/v1 extension
// (planetarium/oai2a2a), the gateway is stateless and re-emits the full
// request envelope on EVERY turn, so the agent/server is never expected to read
// it back from storage — persisting it just bloats the row (it is ~half of
// task_json on this deployment, see issue #408). The response side of the
// envelope (`chat_completion` / `terminal_error`, carried on message metadata)
// is the codec's read-back source and is intentionally left untouched.
//
// Non-mutating: returns the input unchanged when there is no envelope to strip
// (non-openai-compat tasks, admin agent), and otherwise returns a shallow copy
// with a pruned `metadata` so the live task object the caller still forwards
// from is never altered.
function stripPersistedEnvelope(task: Task): Task {
  const metadata = task.metadata as Record<string, unknown> | undefined;
  const ext: unknown = metadata?.[OPENAI_COMPAT_EXTENSION_URI];
  if (
    !ext ||
    typeof ext !== 'object' ||
    Array.isArray(ext) ||
    !('chat_completions_request' in ext)
  ) {
    return task;
  }
  const { chat_completions_request: _drop, ...restExt } = ext;
  void _drop;
  const nextMetadata = { ...metadata };
  if (Object.keys(restExt).length > 0) {
    nextMetadata[OPENAI_COMPAT_EXTENSION_URI] = restExt;
  } else {
    delete nextMetadata[OPENAI_COMPAT_EXTENSION_URI];
  }
  const hasMetadata = Object.keys(nextMetadata).length > 0;
  return { ...task, metadata: hasMetadata ? nextMetadata : undefined };
}

export function stripSensitiveMetadata(
  task: Task,
  opts?: { preserveEnvelope?: boolean },
): Task {
  // `preserveEnvelope` keeps the request envelope on the persisted row (see
  // PostgresTaskStore's persistRequestEnvelope flag / issue #419); the
  // message-metadata scrub below (bearer token / principal) always runs
  // regardless — those must never be persisted.
  const base = opts?.preserveEnvelope ? task : stripPersistedEnvelope(task);
  const result = { ...base };
  result.metadata = stripTaskMetadata(result.metadata);
  if (result.history?.length) {
    result.history = result.history.map(stripMessageMetadata);
  }
  if (result.status?.message) {
    result.status = { ...result.status, message: stripMessageMetadata(result.status.message) };
  }
  return result;
}

export interface ContextAwareTaskStore extends TaskStore {
  loadByContextId(contextId: string, principalId: string, excludeTaskId?: string): Promise<Task[]>;
}

export interface PostgresTaskStoreOptions {
  // Retain the full inbound request envelope (`chat_completions_request`) on the
  // persisted task row instead of stripping it at write time (issue #419).
  //
  // Default (false) strips the envelope on every write — the post-#409 behavior
  // that keeps the table lean. The envelope is redundant by design (the gateway
  // re-sends the full conversation every turn) and, re-persisted per turn up to
  // MAX_CONTEXT_TASKS times per context, was the near-quadratic source of the
  // #408 disk-full incident, so stripping stays the safe default.
  //
  // Flipping it to true is an operational forensics switch: it makes every
  // persisted task a complete, replayable record of its input — needed when a
  // failure only surfaces at the very end (e.g. an error carried inside an
  // otherwise-"completed" terminal frame, which a task-state test would miss),
  // so we cannot reliably decide per-task at write time whether to keep it.
  // Ops turns it on for a debugging window and off again; it re-introduces the
  // #408 growth for as long as it is on, so it is NOT meant to be left on.
  // (Reads still strip on the hot replay path regardless — see loadByContextId.)
  persistRequestEnvelope?: boolean;

  // Restrict every task read and mutation to one owning A2A agent (issue #476).
  // Runtime request handlers must always set this; leaving it undefined is
  // reserved for maintenance jobs and low-level store tests that intentionally
  // operate across all agents.
  ownerAgent?: string;

  // Runtime listings require a request-local authenticated scope. Undefined
  // results fail closed; omitting the callback is for internal store consumers.
  listAccess?: () => TaskListAccess | undefined;

  // Gate bounding artifact bytes held by in-flight writes (issue #640).
  // Defaults to the process-wide gate sized by
  // VICOOP_TASKSTORE_ARTIFACT_WRITE_BUDGET_BYTES; tests inject their own.
  artifactWriteGate?: ByteBudgetGate;
}

// Parse the A2A_PERSIST_REQUEST_ENVELOPE env value into the store flag. Accepts
// the usual truthy spellings (case-insensitive); anything else — including
// unset, empty, "0", "false", "off", or garbage — is false, so the lean,
// disk-safe default (issue #419) holds unless it is explicitly turned on. Kept
// pure (no process.env read) so both the caller and its unit test drive it.
export function parsePersistRequestEnvelope(raw: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(raw ?? '');
}

export class PostgresTaskStore implements ContextAwareTaskStore {
  private readonly persistRequestEnvelope: boolean;
  private readonly ownerAgent: string | undefined;
  private readonly listAccess: PostgresTaskStoreOptions['listAccess'];
  private readonly artifactWriteGate: ByteBudgetGate;

  constructor(
    private readonly sql: Sql,
    options?: PostgresTaskStoreOptions,
  ) {
    this.persistRequestEnvelope = options?.persistRequestEnvelope ?? false;
    this.ownerAgent = options?.ownerAgent;
    this.listAccess = options?.listAccess;
    this.artifactWriteGate = options?.artifactWriteGate ?? sharedArtifactWriteGate();
  }

  // Hook in patches/@a2x__sdk@0.25.1.patch. Returning a replay must bypass
  // the SDK's WORKING write, push registration and executor, even for SSE.
  async resolveInitialMessage({ message, metadata }: SendMessageParams): Promise<Task | { replayedTask: Task }> {
    const params = { contextId: message.contextId, metadata };
    const access = this.listAccess?.();
    // Anonymous requests have no trustworthy caller namespace. Never share
    // their results by message ID, even when a principal appears in the body.
    if (!access?.principalId || access.agentId !== this.ownerAgent || !access.canReplay ||
        typeof message.messageId !== 'string' || !message.messageId) {
      return this.createTask(params);
    }
    const binding = authorizationBindingFromMetadata(metadata);
    const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
    const key = digest([this.ownerAgent, access.principalId, binding.actorId, binding.profileId,
      binding.authorizationKey, message.messageId]);
    // Include context and execution metadata, excluding server-injected
    // credentials and delivery options such as blocking/historyLength.
    const fingerprint = digest([stripMessageMetadata(message), stripTaskMetadata(metadata)]);
    const task = this.newTask(params);
    const previous = await this.sql.begin(async tx => {
      const inserted = await tx`
        INSERT INTO infra.a2a_initial_messages (message_key, fingerprint, task_id)
        VALUES (${key}, ${fingerprint}, ${task.id})
        ON CONFLICT DO NOTHING RETURNING task_id`;
      if (inserted.length) {
        await this.insertTask(task, binding, tx);
        return null;
      }
      // A fresh statement sees the winner after ON CONFLICT waited for it.
      const [row] = await tx<{ task_id: string; fingerprint: string }[]>`
        SELECT task_id, fingerprint FROM infra.a2a_initial_messages WHERE message_key = ${key}`;
      if (!row) throw new TaskNotFoundError('Task not found');
      return row;
    });
    if (!previous) return task;
    if (!await access.canReplay(previous.task_id)) throw new TaskNotFoundError('Task not found');
    if (previous.fingerprint !== fingerprint) {
      throw new InvalidParamsError('messageId already used with different content or context');
    }
    const replayedTask = await this.getTask(previous.task_id);
    if (!replayedTask) throw new TaskNotFoundError('Task not found');
    return { replayedTask };
  }

  private newTask(params: CreateTaskParams): Task {
    return {
      id: randomUUID(),
      contextId: params.contextId ?? randomUUID(),
      status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
      // A caller cannot pre-seed the server-owned dispatch marker.
      metadata: withExecutionMarker(stripTaskMetadata(params.metadata), undefined),
    };
  }

  async createTask(params: CreateTaskParams): Promise<Task> {
    const binding = authorizationBindingFromMetadata(params.metadata);
    const task = this.newTask(params);
    if (binding.operationGrantKey && this.ownerAgent !== undefined) {
      await this.sql.begin(tx => this.insertTask(task, binding, tx));
    } else {
      await this.writeTask(task, this.sql, binding);
    }
    return task;
  }

  private async insertTask(task: Task, binding: TaskAuthorizationBinding, tx: postgres.TransactionSql) {
    const grant = binding.operationGrantKey;
    if (grant && this.ownerAgent !== undefined) {
      // Serialize the initial grant binding with allowlist edits.
      const [agent] = await tx<{ allowed_callers: string[] }[]>`
        SELECT allowed_callers FROM agents WHERE id = ${this.ownerAgent} FOR SHARE`;
      const allowed = agent && operationGrantIsActive(grant, agent.allowed_callers);
      binding = { ...binding, operationGrantKey: allowed ? grant : undefined };
    }
    await this.writeTask(task, tx, binding);
  }

  // Rehydrate a task's offloaded file-artifact bytes (artifact-blob-store.ts)
  // before it is returned to a caller, so the external A2A contract still hands
  // back inline bytes. No-op (and no query) for tasks with no offloaded bytes:
  // legacy inline rows and file-less tasks are untouched. The materialization is
  // charged against the shared in-transit byte budget and WAITS when a burst of
  // concurrent reads (e.g. many detached tasks finishing at once) would
  // otherwise land every task's bytes on the heap together. The small size
  // probe runs before the gate is acquired, so a waiter holds no DB connection.
  private shouldReadBack(requested: boolean | undefined): boolean {
    if (requested !== undefined) return requested;
    return currentArtifactReadScope()?.streaming !== true;
  }

  private async rehydrateForRead(task: Task): Promise<Task> {
    return (await this.rehydrateManyForRead([task]))[0]!;
  }

  // Rehydrate every task of one read under a single reservation for their
  // combined size. Taking one reservation per task would let a read of several
  // tasks hold some and wait for the rest, against itself.
  private async rehydrateManyForRead(tasks: Task[]): Promise<Task[]> {
    if (!tasks.some((task) => hasBlobRefs(task.artifacts))) return tasks;
    const scope = currentArtifactReadScope();
    const read = async (): Promise<Task[]> => {
      let total = 0;
      for (const task of tasks) {
        if (!hasBlobRefs(task.artifacts)) continue;
        const [sized] = await this.sql<{ total: string | number }[]>`
          SELECT COALESCE(sum(octet_length(payload)), 0)::bigint AS total
          FROM infra.a2a_task_artifacts
          WHERE task_id = ${task.id} AND artifact_id = ANY(${blobRefArtifactIds(task.artifacts)})
        `;
        // payload is already Base64, so its stored length is what lands on the heap.
        total += Number(sized?.total ?? 0);
      }
      // Reads use their own gate (not the ingest/offload write gate) so a read
      // burst cannot starve offload drain and keep producer sockets paused.
      const gate = sharedArtifactReadGate();
      // One task is bounded by the per-task cap. A page of them is not, and
      // the gate admits an oversized read alone rather than refusing it, so a
      // listing that would not fit is refused here instead of being built.
      if (tasks.length > 1 && gate.budgetBytes > 0 && total > gate.budgetBytes) {
        throw new Error(
          `the artifacts of the ${tasks.length} requested tasks total ${total} bytes, over the ${gate.budgetBytes}-byte read limit; ` +
          'request fewer tasks at once, or fetch them individually',
        );
      }
      // Inside a request scope the reservation is kept until the response has
      // been built, because the rehydrated tasks are still in memory until
      // then. Give up whatever this request already holds first.
      releaseHeldArtifactRead();
      const release = await gate.acquire(total);
      try {
        const out: Task[] = [];
        for (const task of tasks) out.push(await rehydrateTaskArtifacts(this.sql, task));
        if (scope) scope.hold(release);
        return out;
      } catch (err) {
        release();
        throw err;
      } finally {
        if (!scope) release();
      }
    };
    return scope ? scope.exclusive(read) : read();
  }

  async getTask(taskId: string): Promise<Task | null> {
    const rows = this.ownerAgent === undefined
      ? await this.sql<{ task_json: Task }[]>`
          SELECT task_json FROM infra.a2a_tasks WHERE task_id = ${taskId} LIMIT 1
        `
      : await this.sql<{ task_json: Task }[]>`
          SELECT task_json FROM infra.a2a_tasks
          WHERE task_id = ${taskId} AND owner_agent = ${this.ownerAgent}
          LIMIT 1
        `;
    // Retain the request envelope when persistRequestEnvelope is on (#419),
    // while normalizing legacy parts for the SDK response mappers.
    // Unlike loadByContextId (hot per-turn replay), this is a single on-demand
    // fetch, so carrying the envelope here is not a bloat concern. The envelope
    // is never read back for request forwarding (the gateway re-sends it every
    // turn), so returning it here changes no execution behavior.
    return rows[0] ? normalizeTaskParts(await this.rehydrateForRead(rows[0].task_json)) : null;
  }

  async listTasks(params: ListTasksParams): Promise<ListTasksResult> {
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 100);
    const rawOffset = Number(params.pageToken ?? 0);
    const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const status = params.status === undefined
      ? null
      : String(params.status)
          .toLowerCase()
          .replace(/^task_state_/, '')
          .replaceAll('_', '-');
    const parsedAfter = params.statusTimestampAfter === undefined
      ? null
      : Date.parse(params.statusTimestampAfter);

    // Match InMemoryTaskStore's behavior for an invalid timestamp filter: it
    // selects no tasks rather than sending an invalid timestamptz to Postgres.
    if (parsedAfter !== null && !Number.isFinite(parsedAfter)) {
      return { tasks: [], nextPageToken: '', pageSize, totalSize: 0 };
    }

    const access = this.listAccess?.();
    if (this.listAccess && (!access || !access.principalId || access.agentId !== this.ownerAgent)) {
      return { tasks: [], nextPageToken: '', pageSize, totalSize: 0 };
    }
    const restrictCaller = this.listAccess !== undefined;
    const principal = access?.principalId ?? null;
    const profile = principal === null ? PUBLIC_TASK_PROFILE : null;
    const ownerAgent = this.ownerAgent ?? null;
    const contextId = params.contextId ?? null;
    const after = parsedAfter === null ? null : new Date(parsedAfter).toISOString();
    const countRows = await this.sql<{ total_size: string | number }[]>`
      SELECT count(*) AS total_size
      FROM infra.a2a_tasks
      WHERE (${ownerAgent}::text IS NULL OR owner_agent = ${ownerAgent})
        AND (NOT ${restrictCaller} OR (
          owner_principal IS NOT DISTINCT FROM ${principal}::text
          AND authorization_profile IS NOT DISTINCT FROM ${profile}::text
          AND owner_actor IS NULL AND authorization_key IS NULL
          AND authorization_revoked_at IS NULL
        ))
        AND (${contextId}::text IS NULL OR context_id = ${contextId})
        AND (${status}::text IS NULL OR task_json->'status'->>'state' = ${status})
        AND (
          ${after}::timestamptz IS NULL
          OR (task_json->'status'->>'timestamp')::timestamptz >= ${after}::timestamptz
        )
    `;
    const totalSize = Number(countRows[0]?.total_size ?? 0);
    const rows = await this.sql<{ task_json: Task }[]>`
      SELECT task_json
      FROM infra.a2a_tasks
      WHERE (${ownerAgent}::text IS NULL OR owner_agent = ${ownerAgent})
        AND (NOT ${restrictCaller} OR (
          owner_principal IS NOT DISTINCT FROM ${principal}::text
          AND authorization_profile IS NOT DISTINCT FROM ${profile}::text
          AND owner_actor IS NULL AND authorization_key IS NULL
          AND authorization_revoked_at IS NULL
        ))
        AND (${contextId}::text IS NULL OR context_id = ${contextId})
        AND (${status}::text IS NULL OR task_json->'status'->>'state' = ${status})
        AND (
          ${after}::timestamptz IS NULL
          OR (task_json->'status'->>'timestamp')::timestamptz >= ${after}::timestamptz
        )
      ORDER BY updated_at DESC, task_id DESC
      OFFSET ${offset}
      LIMIT ${pageSize}
    `;
    const shapedTasks = rows.map(({ task_json }) => {
      const shaped: Task = {
        ...task_json,
        ...(params.historyLength !== undefined
          ? {
              history: params.historyLength === 0
                ? []
                : (task_json.history ?? []).slice(-params.historyLength),
            }
          : {}),
        ...(!params.includeArtifacts ? { artifacts: undefined } : {}),
      };
      return shaped;
    });
    // Offloaded bytes are rehydrated only when artifacts are actually
    // returned; the default listing (artifacts dropped) never touches blobs.
    const tasks = (params.includeArtifacts ? await this.rehydrateManyForRead(shapedTasks) : shapedTasks)
      .map((task) => normalizeTaskParts(task));
    const nextOffset = offset + tasks.length;
    return {
      tasks,
      nextPageToken: nextOffset < totalSize ? String(nextOffset) : '',
      pageSize,
      totalSize,
    };
  }

  // The returned task has its offloaded artifact bytes read back only when
  // someone will read them. Reading every blob of the task back costs memory
  // proportional to its whole artifact set, per write:
  //   - `options.readBack: false` never reads back. The executor uses it; it
  //     discards the result.
  //   - With no option (the SDK's calls), bytes are read back, because the SDK
  //     returns some of these results to the caller (the accepted task of a
  //     nonblocking send, the final task of a blocking one) — except inside a
  //     streaming request, where the SDK writes once per event and reads only
  //     `status` off the result (see artifact-read-scope.ts).
  async updateTask(taskId: string, update: TaskUpdate, options?: { readBack?: boolean; requireCommit?: boolean }): Promise<Task> {
    const readBack = options?.readBack;
    // read-modify-write must be serialized per task row. Two concurrent
    // updateTask calls for the same taskId (e.g. executeStream's terminal
    // save racing message/cancel's save — separate HTTP requests) would
    // otherwise both read the same `existing`, each merge only their own
    // fields, and the later write would clobber the earlier one's changes
    // (lost update): one writes `status`, the other `history`/`artifacts`,
    // and only one survives. `ON CONFLICT DO UPDATE` serializes the row
    // write but not the JS merge spanning the read→write await boundary.
    //
    // SELECT ... FOR UPDATE inside a transaction takes a row lock so a
    // concurrent updateTask blocks until this one commits, then reads the
    // freshly-written row and merges on top of it. READ COMMITTED (the
    // default) is sufficient: FOR UPDATE blocks the second SELECT until the
    // first transaction commits, after which it reads the just-written row —
    // we don't need REPEATABLE READ because the lock, not snapshot isolation,
    // is what serializes the two read-modify-writes.
    // Diagnostic timing (issue #414): time the FOR UPDATE transaction and the
    // (terminal-only) retention DELETE separately so a slow beat can be
    // attributed to the right phase. `retentionMs` stays 0 for non-terminal
    // writes (heartbeats), where enforceRetention is a no-op — so a heartbeat's
    // cost is purely the transaction below.
    const startedAt = Date.now();
    let txnMs = 0;
    let retentionStart = 0;
    let retentionMs = 0;
    const writer = executionWriter.getStore();
    // Issue #640: avoid parsing and re-sending artifacts a write does not
    // change. When this write replaces `artifacts` anyway, lock the row without
    // them. When the replacement is a replay-capable dispatch's snapshot that
    // this dispatch already committed at its current revision (see
    // ExecutionWriter), the row keeps its stored artifacts SQL-side. The
    // revision is captured before any await, so a later in-place mutation can
    // only make the recorded revision conservative, never ahead of the row.
    const snapshot = writer?.marked ? writer.artifacts : undefined;
    const snapshotDispatchId = writer?.dispatchId;
    const snapshotRevision = writer?.artifactsRevision ?? 0;
    const unchangedSnapshot = snapshot !== undefined &&
      writer?.persistedArtifactsRevision === snapshotRevision;
    const withoutArtifacts = snapshot !== undefined || update.artifacts !== undefined;
    let persistedSnapshot = false;
    let skipped: { reason: string; current: string | null } | undefined;
    // Bound the artifact bytes in flight across all writes (see
    // artifact-write-gate.ts), waiting BEFORE the transaction so a queued write
    // holds neither a connection nor the row lock. A write whose payload is
    // only known under the lock (it rewrites the stored artifacts) is charged
    // there without waiting instead.
    const outgoing = unchangedSnapshot ? undefined : snapshot ?? update.artifacts;
    const release = await this.artifactWriteGate.acquire(artifactBytes(outgoing));
    let releaseCharge: (() => void) | undefined;
    const txnStart = Date.now();
    const gateWaitMs = txnStart - startedAt;
    try {
      const merged = await this.sql.begin(async (sql) => {
        const locked = await this.lockTask(sql, taskId, withoutArtifacts);
        if (!locked) {
          throw new Error(`Task not found: ${taskId}`);
        }
        const { task: existing, dispatchId } = locked;
        // Detached message work may finish payment checks or a progress write
        // after tasks/cancel has committed. Preserve that cancellation, while
        // still letting superseded writers return their own execution view.
        if (writer?.message && existing.status.state === TaskState.CANCELED &&
          (!writer.marked || writer.dispatchId === dispatchId)) {
          skipped = { reason: 'canceled', current: dispatchId };
          return withoutArtifacts ? this.withStoredArtifacts(sql, taskId, existing) : existing;
        }
        let next: Task = { ...existing };
        if (update.status !== undefined) next.status = update.status;
        if (update.artifacts !== undefined) next.artifacts = update.artifacts;
        if (update.history !== undefined) next.history = update.history;
        if (update.metadata !== undefined) next.metadata = update.metadata;
        // A replay-capable dispatch's output is its own execution's artifacts,
        // never the SDK's merge with earlier turns of a reused task ID. Legacy
        // dispatches carry no snapshot and keep the accumulated artifacts.
        const replayArtifacts = writer?.marked ? writer.artifacts : undefined;
        if (replayArtifacts) next.artifacts = replayArtifacts.length ? replayArtifacts : undefined;
        // The writer can only lose its snapshot while the lock was pending if
        // its dispatch was finalized meanwhile; fall back to the stored ones.
        const rewritesStored = !replayArtifacts && update.artifacts === undefined;
        if (withoutArtifacts && rewritesStored) {
          next = await this.withStoredArtifacts(sql, taskId, next);
        }
        // See ExecutionWriter (execution-marker.ts) for the write rules.
        const reason = !writer?.message ? undefined
          : !writer.marked ? (dispatchId !== null ? 'not_dispatched' : undefined)
            : writer.dispatchId !== dispatchId ? 'superseded' : undefined;
        if (reason) {
          // Not persisted: the caller sees its own outcome, labelled with its
          // own execution (if any), and the stored row stays the newer one's.
          skipped = { reason, current: dispatchId };
          next.metadata = withExecutionMarker(next.metadata as Record<string, unknown> | undefined,
            writer?.marked ? writer.executionId : undefined);
          return next;
        }
        // The marker is store-owned: keep the stored one whatever the update carries.
        next.metadata = withExecutionMarker(next.metadata as Record<string, unknown> | undefined,
          executionMarker(existing.metadata as Record<string, unknown> | undefined));
        const ownSnapshot = replayArtifacts !== undefined && replayArtifacts === snapshot;
        if (rewritesStored) releaseCharge = this.artifactWriteGate.charge(artifactBytes(next.artifacts));
        await this.writeTask(next, sql, undefined, ownSnapshot && unchangedSnapshot);
        persistedSnapshot = ownSnapshot;
        return next;
      }).finally(() => {
        release();
        releaseCharge?.();
      });
      txnMs = Date.now() - txnStart;
      if (persistedSnapshot && writer && writer.dispatchId === snapshotDispatchId && writer.artifacts === snapshot) {
        writer.persistedArtifactsRevision = Math.max(writer.persistedArtifactsRevision ?? 0, snapshotRevision);
      }
      if (skipped) {
        if (options?.requireCommit) throw new Error('Caller output was not committed');
        logEvent('task_store_stale_execution_write', {
          taskId, reason: skipped.reason, dispatchId: writer?.dispatchId ?? null,
          executionId: writer?.executionId ?? null, currentDispatchId: skipped.current,
          state: update.status?.state ?? null,
        });
        return this.shouldReadBack(readBack) ? this.rehydrateForRead(merged) : merged;
      }
      // Retention runs AFTER the transaction commits, on the pool connection —
      // deliberately NOT inside the FOR UPDATE transaction. Two same-context
      // tasks reaching a terminal state at once would otherwise each hold the
      // lock on their own row while the retention DELETE tries to remove the
      // OTHER's row, producing a lock-order cycle: Postgres aborts one and
      // rolls back its task-state write with it. Running retention post-commit
      // keeps the state write durable (it has already committed) and confines
      // the row lock to the single task being updated, so two updateTask calls
      // can never deadlock each other.
      retentionStart = Date.now();
      await this.enforceRetention(merged);
      retentionMs = Date.now() - retentionStart;
      const totalMs = Date.now() - startedAt;
      if (totalMs >= slowUpdateThresholdMs()) {
        logEvent('task_store_slow_update', {
          taskId,
          state: merged.status.state,
          totalMs,
          gateWaitMs,
          txnMs,
          retentionMs,
        });
      }
      // Blocking message/send returns this task to the caller directly (the SDK
      // reads its artifacts off updateTask's result), so the offloaded file
      // bytes must be rehydrated here as well as on getTask.
      return this.shouldReadBack(readBack) ? this.rehydrateForRead(merged) : merged;
    } catch (err) {
      // Surface the timing on the failure path too. The SDK's streamed
      // updateTask (@a2x/sdk `_handleStreamMessage`) is un-caught, so a throw
      // here otherwise tears down the SSE with no local trace of how long it
      // ran or which phase it died in. Attribute the elapsed time to whichever
      // phase was in flight when it threw — a `begin()` throw (a wedged FOR
      // UPDATE / statement_timeout abort, the primary case this exists to
      // catch) would otherwise be misreported as `txnMs: 0`.
      if (txnMs === 0) txnMs = Date.now() - txnStart;
      else if (retentionMs === 0 && retentionStart !== 0) {
        retentionMs = Date.now() - retentionStart;
      }
      logEvent('task_store_update_error', {
        taskId,
        state: update.status?.state ?? null,
        totalMs: Date.now() - startedAt,
        gateWaitMs,
        txnMs,
        retentionMs,
        error: truncate(String(err), 500),
      });
      throw err;
    }
  }

  // See ExecutionMarkingStore. Called before the execution is bound, so the
  // execution it supersedes is already stale when bindTask fails it.
  async markExecution(taskId: string, executionId: string | undefined, artifacts: Artifact[]): Promise<void | ExecutionMark> {
    const dispatchId = executionId ?? randomUUID();
    let releaseCharge: (() => void) | undefined;
    const terminal = await this.sql.begin(async (sql) => {
      // A replay-capable dispatch drops the prior artifacts, so do not read them
      // unless the task turns out to be terminal and is returned as it stands.
      const locked = await this.lockTask(sql, taskId, executionId !== undefined);
      if (!locked) throw new Error(`Task not found: ${taskId}`);
      if (TERMINAL_STATES.has(locked.task.status.state)) {
        return executionId !== undefined ? this.withStoredArtifacts(sql, taskId, locked.task) : locked.task;
      }
      // Only a replay-capable dispatch (one with a public marker) starts with
      // clean artifacts; a legacy dispatch keeps the task's accumulated ones.
      const { artifacts: prior, ...rest } = locked.task;
      if (executionId === undefined) releaseCharge = this.artifactWriteGate.charge(artifactBytes(prior));
      await this.writeTask({
        ...rest,
        ...(executionId === undefined && prior !== undefined ? { artifacts: prior } : {}),
        status: { state: TaskState.WORKING, timestamp: new Date().toISOString() },
        metadata: withExecutionMarker(locked.task.metadata as Record<string, unknown> | undefined, executionId),
      }, sql);
      await sql`UPDATE infra.a2a_tasks SET dispatch_id = ${dispatchId} WHERE task_id = ${taskId}`;
      return undefined;
    }).finally(() => releaseCharge?.());
    if (terminal) return { terminal };
    const writer = executionWriter.getStore();
    if (writer) {
      Object.assign(writer, { message: true, marked: true, dispatchId, executionId,
        artifacts: executionId === undefined ? undefined : artifacts });
      // The row holds none of this dispatch's artifacts: its first write sends them.
      delete writer.persistedArtifactsRevision;
    }
    return { failUnsent: async status => {
      // The previous writer can already have observed its dispatch as stale.
      // Keep the new private generation fenced and give it a durable terminal
      // outcome, even if no further SDK or WebSocket write ever arrives.
      let releaseFailCharge: (() => void) | undefined;
      const result = await this.sql.begin(async sql => {
        const current = await this.lockTask(sql, taskId);
        if (!current || current.dispatchId !== dispatchId) return undefined;
        releaseFailCharge = this.artifactWriteGate.charge(artifactBytes(current.task.artifacts));
        const failed = {
          ...current.task,
          status: TERMINAL_STATES.has(current.task.status.state) ? current.task.status : status,
          metadata: withExecutionMarker(current.task.metadata, undefined),
        };
        await this.writeTask(failed, sql);
        return failed;
      }).finally(() => releaseFailCharge?.());
      // If finalization throws, leave the writer bound to its own generation
      // so normal dispatch-failure handling can still persist a terminal state.
      if (writer?.dispatchId === dispatchId) {
        Object.assign(writer, {
          message: true, marked: false, dispatchId: undefined, executionId: undefined, artifacts: undefined,
        });
        delete writer.persistedArtifactsRevision;
      }
      return result;
    } };
  }

  // `withoutArtifacts` reads the row minus its `artifacts` key, for callers
  // that replace them anyway: the stored Base64 is then neither transferred
  // nor parsed (issue #640).
  private async lockTask(
    sql: SqlExecutor,
    taskId: string,
    withoutArtifacts = false,
  ): Promise<{ task: Task; dispatchId: string | null } | null> {
    type Row = { task_json: Task; dispatch_id: string | null };
    const rows = this.ownerAgent === undefined
      ? withoutArtifacts
        ? await sql<Row[]>`
            SELECT task_json - 'artifacts' AS task_json, dispatch_id FROM infra.a2a_tasks
            WHERE task_id = ${taskId} FOR UPDATE
          `
        : await sql<Row[]>`
            SELECT task_json, dispatch_id FROM infra.a2a_tasks WHERE task_id = ${taskId} FOR UPDATE
          `
      : withoutArtifacts
        ? await sql<Row[]>`
            SELECT task_json - 'artifacts' AS task_json, dispatch_id FROM infra.a2a_tasks
            WHERE task_id = ${taskId} AND owner_agent = ${this.ownerAgent}
            FOR UPDATE
          `
        : await sql<Row[]>`
            SELECT task_json, dispatch_id FROM infra.a2a_tasks
            WHERE task_id = ${taskId} AND owner_agent = ${this.ownerAgent}
            FOR UPDATE
          `;
    const row = rows[0];
    return row ? { task: normalizeTaskParts(row.task_json), dispatchId: row.dispatch_id ?? null } : null;
  }

  // Complete a task read by lockTask(..., true) with the row's stored
  // artifacts, for the rare paths that return the stored task as it stands.
  // The caller holds the row lock, so the row is the one lockTask scoped.
  private async withStoredArtifacts(sql: SqlExecutor, taskId: string, task: Task): Promise<Task> {
    const [row] = await sql<{ artifacts: Task['artifacts'] | null }[]>`
      SELECT task_json->'artifacts' AS artifacts FROM infra.a2a_tasks WHERE task_id = ${taskId}
    `;
    const { artifacts: _replaced, ...rest } = task;
    void _replaced;
    return row?.artifacts ? normalizeTaskParts({ ...rest, artifacts: row.artifacts }) : rest;
  }

  async deleteTask(taskId: string): Promise<void> {
    if (this.ownerAgent === undefined) {
      await this.sql`DELETE FROM infra.a2a_tasks WHERE task_id = ${taskId}`;
      return;
    }
    await this.sql`
      DELETE FROM infra.a2a_tasks
      WHERE task_id = ${taskId} AND owner_agent = ${this.ownerAgent}
    `;
  }

  async loadByContextId(
    contextId: string,
    principalId: string,
    excludeTaskId?: string,
  ): Promise<Task[]> {
    const rows = this.ownerAgent === undefined
      ? excludeTaskId
        ? await this.sql<{ task_json: Task }[]>`
            SELECT task_json FROM infra.a2a_tasks
            WHERE context_id = ${contextId}
              AND owner_principal = ${principalId}
              AND task_id != ${excludeTaskId}
            ORDER BY created_at DESC, task_id DESC
            LIMIT ${MAX_CONTEXT_TASKS}
          `
        : await this.sql<{ task_json: Task }[]>`
            SELECT task_json FROM infra.a2a_tasks
            WHERE context_id = ${contextId}
              AND owner_principal = ${principalId}
            ORDER BY created_at DESC, task_id DESC
            LIMIT ${MAX_CONTEXT_TASKS}
          `
      : excludeTaskId
        ? await this.sql<{ task_json: Task }[]>`
            SELECT task_json FROM infra.a2a_tasks
            WHERE owner_agent = ${this.ownerAgent}
              AND context_id = ${contextId}
              AND owner_principal = ${principalId}
              AND task_id != ${excludeTaskId}
            ORDER BY created_at DESC, task_id DESC
            LIMIT ${MAX_CONTEXT_TASKS}
          `
        : await this.sql<{ task_json: Task }[]>`
            SELECT task_json FROM infra.a2a_tasks
            WHERE owner_agent = ${this.ownerAgent}
              AND context_id = ${contextId}
              AND owner_principal = ${principalId}
            ORDER BY created_at DESC, task_id DESC
            LIMIT ${MAX_CONTEXT_TASKS}
          `;
    // Strip the request envelope from replayed tasks unconditionally — even
    // when persistRequestEnvelope is on and the stored rows carry it (issue
    // #419). The per-turn context replay must stay lean: re-reading a large
    // cumulative envelope for up to MAX_CONTEXT_TASKS rows every turn is exactly
    // the read amplification #409 removed, and replay never needs it (the
    // gateway re-sends the envelope every turn). Forensic access to the retained
    // envelope is via getTask / SQL instead.
    const rehydrated = (await this.rehydrateManyForRead(rows.map((r) => r.task_json)))
      .map((task) => normalizeTaskParts(stripPersistedEnvelope(task)));
    return rehydrated.reverse();
  }

  /**
   * Time-based retention. Deletes every task belonging to an agent/context
   * pair that has been idle (no task created or updated) for longer than
   * `retentionDays` AND has no in-flight (non-terminal) task.
   *
   * Pruning is agent/context-scoped rather than per-row on purpose: an
   * actively-used long-running context keeps ALL its turns for that agent (its
   * newest task's updated_at is recent, so the pair is spared), and only pairs
   * with no recent activity are reclaimed. This is the orthogonal axis to the
   * count-based cap in enforceRetention() (which bounds one agent/context pair
   * to MAX_CONTEXT_TASKS): the count cap stops one context from bloating, this
   * stops the table from growing monotonically with the number of stale
   * contexts over time (the root cause in #385). It also reclaims old terminal
   * contexts whose rows have no owner_principal, which the count-based path
   * skips.
   *
   * Any context that still holds a non-terminal task is spared regardless of
   * age: the executor only persists a task at terminal/stream-end (no
   * intermediate writes), so a legitimately long-running task's updated_at
   * stays frozen at creation time, and a per-row age test would reap it out
   * from under the live executor. Genuinely-stuck non-terminal tasks are
   * therefore not collected here by design — handle those separately if needed.
   *
   * Purely timestamp-driven (no dependence on task_json contents). Deletion
   * relies on autovacuum to return space for reuse; it does not shrink the
   * relation on disk (run VACUUM FULL / pg_repack once for the historical
   * backlog). Returns the number of rows deleted.
   */
  async pruneStaleContexts(retentionDays: number): Promise<number> {
    const res = await this.sql`
      DELETE FROM infra.a2a_tasks AS task
      USING (
        SELECT owner_agent, context_id FROM infra.a2a_tasks
        GROUP BY owner_agent, context_id
        HAVING max(updated_at) < now() - ${retentionDays} * interval '1 day'
           AND count(*) FILTER (
                 WHERE state NOT IN ('completed', 'failed', 'canceled', 'rejected')
               ) = 0
      ) AS stale
      WHERE task.context_id = stale.context_id
        AND task.owner_agent IS NOT DISTINCT FROM stale.owner_agent
    `;
    return res.count;
  }

  // Write (insert-or-replace) the full task row. `sql` defaults to the pool
  // connection but updateTask passes its transaction-scoped connection so the
  // row write participates in the same FOR UPDATE transaction that read it.
  //
  // `keepStoredArtifacts` writes everything but `artifacts`, which the row
  // keeps as stored (absent stays absent). Only valid for an existing row
  // locked by the caller, whose stored artifacts are known to equal
  // `task.artifacts` (issue #640).
  private async writeTask(
    task: Task,
    sql: SqlExecutor = this.sql,
    initialBinding?: TaskAuthorizationBinding,
    keepStoredArtifacts = false,
  ): Promise<void> {
    const ownerPrincipal = initialBinding?.principalId ?? extractOwnerPrincipal(task);
    const ownerActor = initialBinding?.actorId ?? extractAuthorizationField(task, '_actorId');
    const authorizationProfile =
      initialBinding?.profileId ?? extractAuthorizationField(task, '_authorizationProfile');
    const authorizationKey =
      initialBinding?.authorizationKey ?? extractAuthorizationField(task, '_authorizationKey');
    const sanitized = stripSensitiveMetadata(keepStoredArtifacts ? { ...task, artifacts: undefined } : task, {
      preserveEnvelope: this.persistRequestEnvelope,
    });
    const contextId = task.contextId ?? task.id;

    // postgres.js serializes a json parameter with a single JSON.stringify when
    // it binds the query, which already drops `undefined` fields exactly as the
    // former JSON.parse(JSON.stringify(...)) round trip did. That round trip
    // only satisfied the driver's JSONValue typing, at the cost of an extra
    // full string and a full parsed copy of every artifact per write (#640).
    const persisted = sql.json(sanitized as unknown as postgres.JSONValue);
    if (this.ownerAgent === undefined) {
      await sql`
        INSERT INTO infra.a2a_tasks
          (task_id, context_id, state, task_json, owner_principal, owner_agent,
           owner_actor, authorization_profile, authorization_key)
        VALUES (
          ${task.id}, ${contextId}, ${task.status.state}, ${persisted},
          ${ownerPrincipal ?? null}, NULL, ${ownerActor ?? null},
          ${authorizationProfile ?? null}, ${authorizationKey ?? null}
        )
        ON CONFLICT (task_id) DO UPDATE SET
          context_id = EXCLUDED.context_id,
          state = EXCLUDED.state,
          task_json = CASE
            WHEN ${keepStoredArtifacts} AND infra.a2a_tasks.task_json ? 'artifacts'
              THEN EXCLUDED.task_json || jsonb_build_object('artifacts', infra.a2a_tasks.task_json->'artifacts')
            ELSE EXCLUDED.task_json
          END,
          owner_principal = COALESCE(infra.a2a_tasks.owner_principal, EXCLUDED.owner_principal),
          owner_actor = COALESCE(infra.a2a_tasks.owner_actor, EXCLUDED.owner_actor),
          authorization_profile = COALESCE(
            infra.a2a_tasks.authorization_profile,
            EXCLUDED.authorization_profile
          ),
          authorization_key = COALESCE(infra.a2a_tasks.authorization_key, EXCLUDED.authorization_key),
          updated_at = now()
      `;
      return;
    }
    await sql`
      INSERT INTO infra.a2a_tasks
        (task_id, context_id, state, task_json, owner_principal, owner_agent,
         owner_actor, authorization_profile, authorization_key, operation_grant_key, operation_owner_revision)
      VALUES (
        ${task.id}, ${contextId}, ${task.status.state}, ${persisted},
        ${ownerPrincipal ?? null}, ${this.ownerAgent},
        ${ownerActor ?? null}, ${authorizationProfile ?? null}, ${authorizationKey ?? null},
        ${initialBinding?.operationGrantKey ?? null}, (SELECT owner_revision FROM agents WHERE id=${this.ownerAgent})
      )
      ON CONFLICT (task_id) DO UPDATE SET
        context_id = EXCLUDED.context_id,
        state = EXCLUDED.state,
        task_json = CASE
          WHEN ${keepStoredArtifacts} AND infra.a2a_tasks.task_json ? 'artifacts'
            THEN EXCLUDED.task_json || jsonb_build_object('artifacts', infra.a2a_tasks.task_json->'artifacts')
          ELSE EXCLUDED.task_json
        END,
        owner_principal = COALESCE(infra.a2a_tasks.owner_principal, EXCLUDED.owner_principal),
        owner_actor = COALESCE(infra.a2a_tasks.owner_actor, EXCLUDED.owner_actor),
        authorization_profile = COALESCE(
          infra.a2a_tasks.authorization_profile,
          EXCLUDED.authorization_profile
        ),
        authorization_key = COALESCE(infra.a2a_tasks.authorization_key, EXCLUDED.authorization_key),
        updated_at = now()
      WHERE infra.a2a_tasks.owner_agent = EXCLUDED.owner_agent
    `;
  }

  // Trim a context's terminal tasks down to MAX_CONTEXT_TASKS. Always runs on
  // the pool connection (never a caller's transaction) so it can't hold a
  // task-row lock while scanning/deleting sibling rows — that held lock is
  // what let the old in-transaction version deadlock (see the note in
  // updateTask), and dropping it removes the cycle entirely. Two concurrent
  // retention passes for the same context could in principle still contend on
  // the same victim rows, but the blast radius is tiny: retention only fires
  // for owned terminal tasks, deletes a short tail beyond the cap, and holds
  // no other lock — so they serialize on row locks rather than deadlocking in
  // practice. (Lock-acquisition order across a `DELETE ... WHERE task_id IN
  // (SELECT ... ORDER BY ...)` is planner-dependent, so this is a
  // probabilistic argument, not a guarantee — acceptable given the rarity.)
  // No-op unless the task is terminal and owned.
  private async enforceRetention(task: Task): Promise<void> {
    const ownerPrincipal = extractOwnerPrincipal(task);
    if (!ownerPrincipal || !TERMINAL_STATES.has(task.status.state)) return;
    const contextId = task.contextId ?? task.id;

    if (this.ownerAgent === undefined) {
      await this.sql`
        DELETE FROM infra.a2a_tasks
        WHERE task_id IN (
          SELECT task_id FROM infra.a2a_tasks
          WHERE context_id = ${contextId}
            AND owner_principal = ${ownerPrincipal}
            AND state IN ('completed', 'failed', 'canceled', 'rejected')
          ORDER BY created_at DESC, task_id DESC
          OFFSET ${MAX_CONTEXT_TASKS}
        )
      `;
      return;
    }
    await this.sql`
      DELETE FROM infra.a2a_tasks
      WHERE task_id IN (
        SELECT task_id FROM infra.a2a_tasks
        WHERE owner_agent = ${this.ownerAgent}
          AND context_id = ${contextId}
          AND owner_principal = ${ownerPrincipal}
          AND state IN ('completed', 'failed', 'canceled', 'rejected')
        ORDER BY created_at DESC, task_id DESC
        OFFSET ${MAX_CONTEXT_TASKS}
      )
    `;
  }
}
