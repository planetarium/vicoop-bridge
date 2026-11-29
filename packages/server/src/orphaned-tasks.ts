import { APPROVAL_EXTENSION_URI } from '@vicoop-bridge/protocol';
import type { Sql } from './db.js';
import { logEvent, truncate } from './log.js';
import { terminalErrorMetadata } from './terminal-error.js';

// Startup reconciliation of tasks a previous server process left mid-execution
// (issue #640).
//
// Everything that keeps an execution alive lives in process memory: the task
// binding and its sink (registry.ts), the reconnect grace hold, the pending
// tool approval (tool-approvals.ts) and the inactivity watchdog (executor.ts).
// When the process dies, none of it survives, so a row it left executing has
// nobody left to finish it — the replaying client's frames find no binding and
// are dropped, and `tasks/get` would report `working` forever. Only a later
// `tasks/cancel` used to write a terminal, and until then retention
// (`pruneStaleContexts`) spared the whole context.
//
// This relies on the deployment being SINGLE-INSTANCE (fly.toml:
// `max_machines_running = 1`): when this process boots, no other process can
// hold a binding, so every executing row is orphaned. Once requests can be
// served by more than one process (#363 / #399), an executing row may belong to
// a live sibling and this must be replaced by ownership-aware recovery — keep
// BRIDGE_RECONCILE_ORPHANED_TASKS in mind when that lands.
//
// Which rows are reconciled. Only the stored row is available, and it does not
// record whether a status reached the caller as `final`, so the rule is per
// persisted state:
// - `working`: written by the SDK before it calls the executor, by
//   markExecution at dispatch, and by progress checkpoints. Normally an
//   in-memory execution was in progress and its outcome is gone. A client can
//   also end a stream with a non-terminal `task.complete` carrying `working`
//   (TaskCompleteFrame accepts any state; ws.ts pushes it `final: true` and
//   unbinds), leaving a resting `working` row. That row is indistinguishable
//   from an orphan and is failed too. Acceptable: no shipped backend does it,
//   A2A defines `working` as "the agent is processing", not as an interrupted
//   state a caller is expected to continue, and such a row would otherwise
//   report `working` forever with nothing left to change it.
// - `submitted`: written by createTask and replaced within the same request by
//   `working`, dispatch, a terminal or an `input-required` halt. The same
//   non-terminal `task.complete` caveat applies, with the same reasoning.
// - `auth-required` ONLY when the stored status is the one `approvalStatus()`
//   (tool-approvals.ts) writes for a tool approval — owner and requester
//   approvals share that registry and that shape. Such a status is held by an
//   in-memory approval record that cannot survive a restart ("grants are
//   invalid after a server restart"), so the execution can never resume. The
//   discriminator is the approval extension entry on `status.message.metadata`
//   carrying a `requestId` and an `executionId` equal to the task's dispatch
//   marker (both server-written; see APPROVAL_HELD below).
// NOT reconciled:
// - any other `auth-required`: A2A v1.0 treats it as an interrupted state the
//   caller may continue, and the SDK's `_resolveTaskForMessage` does continue a
//   resting one (e.g. written by a `task.complete` with that state). A
//   client-sent non-final `task.status` with `auth-required` is the one such
//   row that was in fact still executing; it is left alone as well, since it
//   cannot be told apart and a continuable interrupted state is a truthful
//   enough answer for `tasks/get`.
// - `input-required` (x402 payment halt, agent asking for input): the stream
//   has already ended and a later `message/send` legitimately continues it.
//   Operation approvals (operations.ts) are persisted in their own table and
//   gate on `completed` / `input-required`, so they never park a task here.
// - every terminal state.
//
// The approval extension entry survives persistence: stripSensitiveMetadata
// only removes `_`-prefixed keys and the identity-VC key from message metadata.
const APPROVAL_HELD = (sql: Sql) => sql`(
  jsonb_typeof(task_json->'status'->'message'->'metadata'->${APPROVAL_EXTENSION_URI}::text->'requestId') = 'string'
  AND task_json->'status'->'message'->'metadata'->${APPROVAL_EXTENSION_URI}::text->>'executionId'
    = task_json->'metadata'->${APPROVAL_EXTENSION_URI}::text->>'executionId'
)`;
const ORPHANED = (sql: Sql) => sql`(
  state IN ('submitted', 'working') OR (state = 'auth-required' AND ${APPROVAL_HELD(sql)})
)`;

export const BRIDGE_RESTARTED_ERROR = {
  code: 'bridge_restarted',
  message: 'bridge server restarted while the task was in flight; its execution cannot be recovered',
  messageIdSuffix: 'bridge_restarted',
} as const;

// Bounded so one boot after a long outage cannot emit an unbounded log line.
const SAMPLE_SIZE = 20;

// Largest batch. jsonb_set detoasts and rewrites each whole value (measured
// ~80 ms for a 3 MB row locally; production rows reach 18 MB on a slower,
// shared-CPU database), so batches are sized from measured cost rather than
// fixed — see the sizing rule in reconcileWith. This is only the ceiling.
export const RECONCILE_BATCH_SIZE = 25;

// Sizing (see reconcileWith). A batch is sized so its estimated cost is at most
// 1 / SIZE_MARGIN of the budget left, and grows at most GROWTH_FACTOR-fold per
// batch. A multi-row batch's statement_timeout is capped at
// max(MIN_MULTI_ROW_CAP_MS, CAP_MARGIN x its estimated cost), so one whose rows
// turn out much heavier than estimated is cut off early instead of eating the
// rest of the budget.
const SIZE_MARGIN = 2;
const GROWTH_FACTOR = 2;
const CAP_MARGIN = 4;
const MIN_MULTI_ROW_CAP_MS = 500;

// Total time startup may spend reconciling. It runs before the HTTP listener
// and WebSocket server exist, so this is time during which the bridge serves
// nothing and every client is reconnecting. Steady-state restarts reconcile a
// handful of rows in milliseconds; the budget only bites on a historical
// backlog (first deploy), which then shrinks across restarts — the log reports
// what remains. Each batch's statement_timeout is capped to what is left of the
// budget, so a batch cannot overrun it. Overridable at boot with
// BRIDGE_RECONCILE_BUDGET_MS (see resolveReconcileBudgetMs).
export const RECONCILE_BUDGET_MS = 10_000;

// Bounds for BRIDGE_RECONCILE_BUDGET_MS.
// - Floor: a value below one second is rejected rather than honored. `0` is
//   NOT "off" (BRIDGE_RECONCILE_ORPHANED_TASKS is the off switch) and must
//   never mean "unlimited" either; a sub-second budget is almost certainly a
//   unit mistake (seconds typed as ms) and would stall on any heavy row.
// - Ceiling: two minutes. The server listens on nothing until reconciliation
//   ends, so this caps how long a misconfigured boot can stay dark, while still
//   covering a single ~300 MB row at the measured ~0.4 s per stored MB. It is
//   also far inside setTimeout's and statement_timeout's integer ranges.
export const MIN_RECONCILE_BUDGET_MS = 1_000;
export const MAX_RECONCILE_BUDGET_MS = 120_000;

/**
 * Parse BRIDGE_RECONCILE_BUDGET_MS. Pure, and returns where the value came
 * from so the reconcile log can say so (same shape as resolveDisconnectGraceMs
 * in registry.ts):
 * - unset / blank → the default (`default`);
 * - not a finite number, or below MIN_RECONCILE_BUDGET_MS (including 0 and
 *   negatives) → the default (`invalid`), never disabled and never unbounded.
 *   A numeral too large to represent ("1e999", hundreds of digits) parses to
 *   Infinity and lands here, not at the ceiling;
 * - finite and above MAX_RECONCILE_BUDGET_MS → the ceiling (`clamped`);
 * - otherwise the value, floored to whole ms (`env`).
 */
export function resolveReconcileBudgetMs(raw: string | undefined): {
  ms: number;
  source: 'default' | 'env' | 'clamped' | 'invalid';
} {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === '') return { ms: RECONCILE_BUDGET_MS, source: 'default' };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < MIN_RECONCILE_BUDGET_MS) return { ms: RECONCILE_BUDGET_MS, source: 'invalid' };
  if (n > MAX_RECONCILE_BUDGET_MS) return { ms: MAX_RECONCILE_BUDGET_MS, source: 'clamped' };
  return { ms: Math.floor(n), source: 'env' };
}

/**
 * Parse BRIDGE_RECONCILE_ORPHANED_TASKS. On unless explicitly switched off:
 * the default must be the behavior that makes stuck tasks terminal, and the
 * switch exists only as a rollback lever. Pure so its test drives it directly.
 */
export function parseReconcileOrphanedTasks(raw: string | undefined): boolean {
  return !/^(0|false|off|no)$/i.test(raw?.trim() ?? '');
}

export interface OrphanReconciliation {
  reconciled: number;
  byState: { submitted: number; working: number; 'auth-required': number };
  // Reconciled tasks that still have an x402 offering row (paid or payment in
  // progress). Their settlement is NOT reconciled here; the count exists so an
  // operator can find them. See the note on reconcileOrphanedTaskBatch.
  withX402Offering: number;
  sampleTaskIds: string[];
  batches: number;
  // Rows still matching after the run; null when even counting them failed.
  remaining: number | null;
  // Derived so it never contradicts `remaining`:
  // - `drained`: no batch failed and `remaining` is 0.
  // - `locked`: the batches ran out of claimable rows (a short batch) but rows
  //   still match — held FOR UPDATE by another session, so SKIP LOCKED passed
  //   over them — or the remainder could not be counted.
  // - `budget`: stopped on the time budget with rows left.
  // - `error`: a batch failed (earlier batches stay committed).
  outcome: 'drained' | 'locked' | 'budget' | 'error';
  error?: string;
  // Batches rolled back by their statement_timeout cap (their rows stay for a
  // later run), and the size of the last one. `lastCutOffSize: 1` with
  // `reconciled: 0` means the newest orphan alone cannot be rewritten within
  // the budget: every boot will retry it first and stall behind it. Raise
  // BRIDGE_RECONCILE_BUDGET_MS (no code deploy needed) above that row's cost.
  cutOffBatches: number;
  lastCutOffSize: number | null;
}

export interface ReconcileOptions {
  batchSize?: number;
  budgetMs?: number;
  // Injectable clock for tests.
  now?: () => number;
}

// One claimed-and-failed row, as a batch reports it.
export interface ReconciledRow {
  task_id: string;
  previous_state: string;
  has_offering: boolean;
}

// The two database operations the loop needs. Injectable so the sizing logic
// can be tested against simulated row costs.
export interface ReconcileOps {
  batch(size: number, timeoutMs: number): Promise<ReconciledRow[]>;
  count(): Promise<number>;
}

/**
 * Fail one batch of orphaned rows, across ALL agents (and legacy unowned rows),
 * with a terminal `failed` status whose reason is `bridge_restarted`. Its own
 * transaction: a later failure never undoes it. `FOR UPDATE SKIP LOCKED` means
 * it never waits on a row some other session still holds.
 *
 * Done in SQL so `task_json` — which can hold many MiB of Base64 attachments
 * per row — is never loaded into Node.
 *
 * Shape of the terminal, matching what the executor/registry persist for an
 * in-flight failure (failBinding, the `inactivity_timeout` terminal): status
 * `{ state, timestamp, message }`, the same message appended to history, and
 * artifacts, history and other metadata left as stored. The one deliberate
 * difference is the message's extension fields. `terminalErrorMessageFields`
 * adds the openai-compat terminal_error only when the dispatching request
 * activated that extension, and that is not knowable here: the request
 * envelope is stripped at write time and the triggering message is not
 * guaranteed to be in persisted history. So the message carries the
 * `terminalErrorMetadata` keys (namespaced terminal_error plus the plain
 * `error` fallback) as data, but does NOT declare `extensions` — it never
 * claims an extension the caller may not have activated.
 *
 * Fencing: `dispatch_id` is replaced with a fresh value. Every message-request
 * writer is checked against it (execution-marker.ts), so a writer from the dead
 * generation is `superseded` and cannot overwrite this terminal. The public
 * execution marker in `task_json.metadata` is deliberately KEPT: it names the
 * execution that failed, so a client recovering an approval through
 * `tasks/get` sees a marker equal to its approval's executionId and correctly
 * attributes the `bridge_restarted` failure to that execution. (failUnsent
 * clears the marker because its dispatch never reached the agent; here it did.)
 *
 * x402: a paid task's offering is left as it is. An `exact` payer was charged
 * before dispatch and this terminal carries no receipt; the offering keeps its
 * claim (so a resubmission is not charged twice) until the lifecycle TTL sweep.
 * An `upto` authorization was never settled and, per the failed-upto policy,
 * is not charged.
 */
async function reconcileOrphanedTaskBatch(sql: Sql, batchSize: number, timeoutMs: number) {
  const metadata = sql.json(terminalErrorMetadata(BRIDGE_RESTARTED_ERROR) as Parameters<Sql['json']>[0]);
  return sql.begin(async (tx) => {
    // Cap this batch at what is left of the budget, without ever loosening an
    // operator's tighter VICOOP_DB_STATEMENT_TIMEOUT_MS. Transaction-local.
    await tx`
      SELECT set_config('statement_timeout', (
        CASE WHEN current.ms = 0 OR current.ms > ${timeoutMs}::bigint THEN ${timeoutMs}::bigint ELSE current.ms END
      )::text, true)
      FROM (SELECT (extract(epoch FROM current_setting('statement_timeout')::interval) * 1000)::bigint AS ms) AS current
    `;
    return tx<{ task_id: string; previous_state: string; has_offering: boolean }[]>`
      WITH orphaned AS (
        SELECT task_id, state AS previous_state,
          jsonb_build_object(
            'messageId', task_id || ${'-' + BRIDGE_RESTARTED_ERROR.messageIdSuffix}::text,
            'role', 'agent',
            'parts', jsonb_build_array(jsonb_build_object('text', ${BRIDGE_RESTARTED_ERROR.message}::text)),
            'metadata', ${metadata}::jsonb,
            'taskId', task_id,
            'contextId', context_id
          ) AS message
        FROM infra.a2a_tasks
        WHERE ${ORPHANED(tx as unknown as Sql)}
        -- Most recently active first: the rows orphaned by THIS restart are the
        -- ones a caller is polling right now. Without an order, a historical
        -- backlog larger than one boot's budget could starve them for several
        -- restarts. task_id makes the order total. ORDER BY / LIMIT / FOR
        -- UPDATE SKIP LOCKED is the standard queue-claim form: locked rows are
        -- skipped before the limit applies.
        ORDER BY updated_at DESC, task_id DESC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      ),
      updated AS (
        UPDATE infra.a2a_tasks AS task SET
          state = 'failed',
          dispatch_id = 'bridge_restarted:' || gen_random_uuid()::text,
          updated_at = now(),
          task_json = jsonb_set(
            jsonb_set(
              task.task_json,
              '{status}',
              jsonb_build_object(
                'state', 'failed',
                'timestamp', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'message', orphaned.message
              )
            ),
            '{history}',
            CASE jsonb_typeof(task.task_json->'history')
              WHEN 'array' THEN task.task_json->'history'
              ELSE '[]'::jsonb
            END || jsonb_build_array(orphaned.message)
          )
        FROM orphaned
        WHERE task.task_id = orphaned.task_id
        RETURNING task.task_id, task.owner_agent, orphaned.previous_state
      )
      SELECT task_id, previous_state, EXISTS (
        SELECT 1 FROM x402_offerings offering
        WHERE offering.task_id = updated.task_id AND offering.agent_id = updated.owner_agent
      ) AS has_offering
      FROM updated
    `;
  });
}

async function countOrphanedTasks(sql: Sql): Promise<number> {
  const [row] = await sql<{ remaining: string }[]>`
    SELECT count(*) AS remaining FROM infra.a2a_tasks WHERE ${ORPHANED(sql)}
  `;
  return Number(row?.remaining ?? 0);
}

/**
 * Reconcile orphaned rows in batches until none remain or the time budget is
 * spent. Never throws: a failed batch stops the run with `outcome: 'error'`,
 * keeping everything earlier batches committed.
 */
export async function reconcileOrphanedTasks(
  sql: Sql,
  opts: ReconcileOptions = {},
): Promise<OrphanReconciliation> {
  return reconcileWith({
    batch: (size, timeoutMs) => reconcileOrphanedTaskBatch(sql, size, timeoutMs),
    count: () => countOrphanedTasks(sql),
  }, opts);
}

/**
 * The batching loop.
 *
 * Sizing rule. Nothing is known about row cost up front, and newest-first puts
 * whatever this restart orphaned — possibly the heaviest rows — in the first
 * batch, so a fixed first batch can be cut off and roll back, reconciling
 * nothing on every boot. Instead:
 * - Probe with ONE row, its statement_timeout capped only by the budget left.
 *   Any row that can be rewritten within the budget therefore commits, so a
 *   boot always makes progress unless the newest row alone exceeds the budget
 *   (reported via `lastCutOffSize: 1`).
 * - Size each later batch from the LAST committed batch's per-row cost (not an
 *   average: the newest-first order is not by size, and the most recent
 *   measurement is the best guess for the rows next to it): as many rows as
 *   fit in 1/SIZE_MARGIN of the budget left, at most GROWTH_FACTOR times the
 *   previous batch, at most RECONCILE_BATCH_SIZE, at least 1. Gradual growth
 *   bounds what a light probe can mislead: the batch after a 1-row probe has
 *   at most 2 rows. A heavy probe only shrinks batches; it never stops the
 *   run, since a 1-row batch is always attempted while budget is left.
 * - Cap a multi-row batch's statement_timeout at CAP_MARGIN x its estimated
 *   cost (at least MIN_MULTI_ROW_CAP_MS). If its rows are much heavier than
 *   estimated it is cut off early with budget to spare, and the run falls back
 *   to a 1-row batch (uncapped but for the budget) and grows again.
 * The ordinary restart — a few small rows — drains in about log2(n) + 1
 * round trips (1, 2, 4, … rows).
 */
export async function reconcileWith(
  ops: ReconcileOps,
  opts: ReconcileOptions = {},
): Promise<OrphanReconciliation> {
  const batchSize = Math.max(1, opts.batchSize ?? RECONCILE_BATCH_SIZE);
  const budgetMs = opts.budgetMs ?? RECONCILE_BUDGET_MS;
  const now = opts.now ?? Date.now;
  const deadline = now() + budgetMs;
  const result: OrphanReconciliation = {
    reconciled: 0,
    byState: { submitted: 0, working: 0, 'auth-required': 0 },
    withX402Offering: 0,
    sampleTaskIds: [],
    batches: 0,
    remaining: null,
    outcome: 'drained',
    cutOffBatches: 0,
    lastCutOffSize: null,
  };
  // How the loop ended, before `remaining` is known.
  let stop: 'short' | 'budget' | 'error' = 'short';
  // Per-row cost of the last committed batch; undefined until one commits, or
  // after a cut-off (forcing the next batch back to a single row).
  let perRowMs: number | undefined;
  let previousSize = 0;
  for (;;) {
    const startedAt = now();
    const left = deadline - startedAt;
    if (left <= 0) {
      stop = 'budget';
      break;
    }
    const size = perRowMs === undefined ? 1 : Math.max(1, Math.min(
      batchSize,
      previousSize * GROWTH_FACTOR,
      Math.floor(left / (SIZE_MARGIN * Math.max(perRowMs, 1e-3))),
    ));
    const timeoutMs = Math.ceil(size === 1 || perRowMs === undefined
      ? left
      : Math.min(left, Math.max(MIN_MULTI_ROW_CAP_MS, CAP_MARGIN * size * perRowMs)));
    let rows;
    try {
      rows = await ops.batch(size, timeoutMs);
    } catch (err) {
      // 57014 is query_canceled: this batch's statement_timeout cap fired and
      // it rolled back (earlier batches stay committed).
      const code = (err as { code?: unknown }).code;
      if (code !== '57014') {
        stop = 'error';
        result.error = truncate(String(err), 500);
        break;
      }
      result.cutOffBatches++;
      result.lastCutOffSize = size;
      // A single row cut off had the whole remaining budget (or hit an
      // operator's tighter statement timeout): nothing smaller is possible.
      if (size === 1 || deadline - now() <= 0) {
        stop = 'budget';
        break;
      }
      // Heavier than estimated: fall back to one row and grow again.
      perRowMs = undefined;
      previousSize = 0;
      continue;
    }
    result.batches++;
    if (rows.length > 0) perRowMs = (now() - startedAt) / rows.length;
    previousSize = size;
    for (const row of rows) {
      result.reconciled++;
      const state = row.previous_state as keyof OrphanReconciliation['byState'];
      if (state in result.byState) result.byState[state]++;
      if (row.has_offering) result.withX402Offering++;
      if (result.sampleTaskIds.length < SAMPLE_SIZE) result.sampleTaskIds.push(row.task_id);
    }
    // SKIP LOCKED applies before LIMIT, so a short batch means no unlocked
    // candidate is left (locked ones may remain; see `outcome`).
    if (rows.length < size) break;
  }
  try {
    result.remaining = await ops.count();
  } catch {
    result.remaining = null;
  }
  result.outcome = stop === 'error' ? 'error'
    : result.remaining === 0 ? 'drained'
      : stop === 'budget' ? 'budget'
        : 'locked';
  return result;
}

/**
 * Startup hook. Must complete before this process can dispatch anything (it
 * runs before the HTTP listener and WebSocket server exist), otherwise it would
 * fail tasks this process itself owns. It never runs again once serving starts:
 * from then on every executing row may be live.
 *
 * A failure is logged and startup continues. Each batch is atomic, so a failed
 * run changed nothing beyond the batches that already committed, and puts no
 * live task at risk; refusing to start would turn a cosmetic leftover (stuck
 * rows) into a full outage.
 */
export async function reconcileOrphanedTasksAtStartup(
  sql: Sql,
  env: NodeJS.ProcessEnv = process.env,
  opts: ReconcileOptions = {},
): Promise<OrphanReconciliation | undefined> {
  if (!parseReconcileOrphanedTasks(env.BRIDGE_RECONCILE_ORPHANED_TASKS)) {
    logEvent('orphaned_tasks_reconcile_disabled', {});
    return undefined;
  }
  // An explicit opts.budgetMs (tests) wins over the environment.
  const budget = opts.budgetMs !== undefined
    ? { ms: opts.budgetMs, source: 'option' as const }
    : resolveReconcileBudgetMs(env.BRIDGE_RECONCILE_BUDGET_MS);
  const startedAt = Date.now();
  const result = await reconcileOrphanedTasks(sql, { ...opts, budgetMs: budget.ms });
  logEvent('orphaned_tasks_reconciled', {
    budgetMs: budget.ms,
    budgetSource: budget.source,
    ...(budget.source === 'invalid' || budget.source === 'clamped'
      ? { budgetRequested: truncate(String(env.BRIDGE_RECONCILE_BUDGET_MS), 64) }
      : {}),
    reconciled: result.reconciled,
    byState: result.byState,
    withX402Offering: result.withX402Offering,
    sampleTaskIds: result.sampleTaskIds,
    remaining: result.remaining,
    batches: result.batches,
    cutOffBatches: result.cutOffBatches,
    lastCutOffSize: result.lastCutOffSize,
    outcome: result.outcome,
    ...(result.error !== undefined ? { error: result.error } : {}),
    reason: BRIDGE_RESTARTED_ERROR.code,
    durationMs: Date.now() - startedAt,
  });
  return result;
}
