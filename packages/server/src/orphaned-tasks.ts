import type { Sql } from './db.js';
import { logEvent } from './log.js';
import { terminalErrorMetadata } from './terminal-error.js';

// Startup reconciliation of tasks a previous server process left mid-execution
// (issue #640).
//
// Everything that keeps an execution alive lives in process memory: the task
// binding and its sink (registry.ts), the reconnect grace hold, the pending
// tool approval (tool-approvals.ts) and the inactivity watchdog (executor.ts).
// When the process dies, none of it survives, so a row it left non-terminal
// has nobody left to finish it — the replaying client's frames find no binding
// and are dropped, and `tasks/get` would report `working` forever. Only a later
// `tasks/cancel` used to write a terminal, and until then retention
// (`pruneStaleContexts`) spared the whole context.
//
// This relies on the deployment being SINGLE-INSTANCE (fly.toml:
// `max_machines_running = 1`): when this process boots, no other process can
// hold a binding, so every actively-executing row is orphaned. Once requests
// can be served by more than one process (#363 / #399), an executing row may
// belong to a live sibling and this must be replaced by ownership-aware
// recovery — keep BRIDGE_RECONCILE_ORPHANED_TASKS in mind when that lands.
//
// Which states are orphaned:
// - `working`: set by the SDK before it calls the executor and again by
//   markExecution at dispatch. Either way an in-memory execution was in
//   progress; its outcome is gone.
// - `auth-required`: not a resting state on this bridge. The executor's stream
//   stays open while an in-memory approval (tool-approvals.ts) holds it; that
//   approval cannot survive a restart ("grants are invalid after a server
//   restart"), so the execution can never resume.
// - `submitted`: written by createTask and replaced by `working` (unary) or by
//   dispatch / an explicit terminal or `input-required` halt (streaming) within
//   the same request. No code path leaves a task resting in `submitted`, so one
//   found at boot belongs to a request that died before dispatch.
// NOT orphaned:
// - `input-required` (x402 payment halt, agent asking for input): the stream
//   has already ended and a later `message/send` legitimately continues it.
// - every terminal state.
const ORPHANED_STATES = ['submitted', 'working', 'auth-required'] as const;

export const BRIDGE_RESTARTED_ERROR = {
  code: 'bridge_restarted',
  message: 'bridge server restarted while the task was in flight; its execution cannot be recovered',
  messageIdSuffix: 'bridge_restarted',
} as const;

// Bounded so one boot after a long outage cannot emit an unbounded log line.
const SAMPLE_SIZE = 20;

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
  byState: Record<(typeof ORPHANED_STATES)[number], number>;
  // Reconciled tasks that still have an x402 offering row (paid or payment in
  // progress). Their settlement is NOT reconciled here; the count exists so an
  // operator can find them. See the note in reconcileOrphanedTasks.
  withX402Offering: number;
  sampleTaskIds: string[];
}

/**
 * Fail every task row left in an actively-executing state, across ALL agents
 * (and legacy unowned rows), with a terminal `failed` status whose reason is
 * `bridge_restarted`.
 *
 * Done in one SQL statement so `task_json` — which can hold many MiB of Base64
 * attachments per row — is never loaded into Node.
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
 * claims an extension the caller may not have activated. Callers without the
 * extension ignore unknown metadata and read the text part; openai-compat
 * readers get the code either way.
 *
 * Fencing: `dispatch_id` is replaced with a fresh value. Every message-request
 * writer is checked against it (execution-marker.ts), so a writer from the dead
 * generation — or anything that still holds its dispatch id — is `superseded`
 * and cannot overwrite this terminal. The public execution marker in
 * `task_json.metadata` is deliberately KEPT: it names the execution that
 * failed, so a client recovering an approval through `tasks/get` sees a marker
 * equal to its approval's executionId and correctly attributes the
 * `bridge_restarted` failure to that execution. (failUnsent clears the marker
 * because its dispatch never reached the agent; here it did.)
 *
 * x402: a paid task's offering is left as it is. An `exact` payer was charged
 * before dispatch and this terminal carries no receipt; the offering keeps its
 * claim (so a resubmission is not charged twice) until the lifecycle TTL sweep.
 * An `upto` authorization was never settled and, per the failed-upto policy,
 * is not charged. `withX402Offering` in the log counts the affected tasks.
 */
export async function reconcileOrphanedTasks(sql: Sql): Promise<OrphanReconciliation> {
  const metadata = sql.json(terminalErrorMetadata(BRIDGE_RESTARTED_ERROR) as Parameters<Sql['json']>[0]);
  const [row] = await sql<{
    reconciled: string;
    submitted: string;
    working: string;
    auth_required: string;
    with_x402_offering: string;
    sample: string[] | null;
  }[]>`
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
      WHERE state IN ${sql(ORPHANED_STATES as unknown as string[])}
      FOR UPDATE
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
    SELECT
      count(*) AS reconciled,
      count(*) FILTER (WHERE previous_state = 'submitted') AS submitted,
      count(*) FILTER (WHERE previous_state = 'working') AS working,
      count(*) FILTER (WHERE previous_state = 'auth-required') AS auth_required,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM x402_offerings offering
        WHERE offering.task_id = updated.task_id AND offering.agent_id = updated.owner_agent
      )) AS with_x402_offering,
      (array_agg(task_id ORDER BY task_id))[1:${SAMPLE_SIZE}] AS sample
    FROM updated
  `;
  return {
    reconciled: Number(row?.reconciled ?? 0),
    byState: {
      submitted: Number(row?.submitted ?? 0),
      working: Number(row?.working ?? 0),
      'auth-required': Number(row?.auth_required ?? 0),
    },
    withX402Offering: Number(row?.with_x402_offering ?? 0),
    sampleTaskIds: row?.sample ?? [],
  };
}

/**
 * Startup hook. Must complete before this process can dispatch anything (it
 * runs before the HTTP listener and WebSocket server exist), otherwise it would
 * fail tasks this process itself owns.
 *
 * A failure is logged and startup continues. The statement is atomic, so a
 * failed run changed nothing and puts no live task at risk; refusing to start
 * would turn a cosmetic leftover (stuck rows) into a full outage. It is NOT
 * retried later in the process lifetime: once the server is serving, every
 * executing row may be live, and failing them would be exactly the bug this
 * ordering avoids.
 */
export async function reconcileOrphanedTasksAtStartup(
  sql: Sql,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrphanReconciliation | undefined> {
  if (!parseReconcileOrphanedTasks(env.BRIDGE_RECONCILE_ORPHANED_TASKS)) {
    logEvent('orphaned_tasks_reconcile_disabled', {});
    return undefined;
  }
  const startedAt = Date.now();
  try {
    const result = await reconcileOrphanedTasks(sql);
    logEvent('orphaned_tasks_reconciled', {
      reconciled: result.reconciled,
      byState: result.byState,
      withX402Offering: result.withX402Offering,
      sampleTaskIds: result.sampleTaskIds,
      reason: BRIDGE_RESTARTED_ERROR.code,
      durationMs: Date.now() - startedAt,
    });
    return result;
  } catch (err) {
    logEvent('orphaned_tasks_reconcile_failed', {
      durationMs: Date.now() - startedAt,
      error: String(err).slice(0, 500),
    });
    return undefined;
  }
}
