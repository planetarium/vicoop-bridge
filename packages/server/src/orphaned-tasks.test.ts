import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import type { WebSocket } from 'ws';
import { TaskState, type Task } from '@a2x/sdk';
import { APPROVAL_EXTENSION_URI, SIWE_BEARER_AUTH_EXTENSION_URI, type DownFrame } from '@vicoop-bridge/protocol';
import { createHttpApp } from './http.js';
import { ensureSchema } from './db.js';
import { Registry } from './registry.js';
import { PostgresTaskStore } from './postgres-task-store.js';
import { issueSessionToken } from './auth/caller-token.js';
import { EXECUTION_MARKER_KEY } from './execution-marker.js';
import { approvalStatus } from './tool-approvals.js';
import { partToA2X } from './parts.js';
import {
  BRIDGE_RESTARTED_ERROR,
  parseReconcileOrphanedTasks,
  resolveReconcileBudgetMs,
  MAX_RECONCILE_BUDGET_MS,
  RECONCILE_BUDGET_MS,
  reconcileOrphanedTasks,
  reconcileOrphanedTasksAtStartup,
  reconcileWith,
  type ReconcileOps,
} from './orphaned-tasks.js';

test('parseReconcileOrphanedTasks is on unless explicitly switched off', () => {
  for (const raw of [undefined, '', ' ', '1', 'true', 'yes', 'garbage']) {
    assert.equal(parseReconcileOrphanedTasks(raw), true, String(raw));
  }
  for (const raw of ['0', 'false', 'FALSE', ' off ', 'no']) {
    assert.equal(parseReconcileOrphanedTasks(raw), false, raw);
  }
});

const hasDb = !!process.env.DATABASE_URL;

function captureLogs(t: { mock: { method: (o: object, m: string, impl: (...a: unknown[]) => void) => unknown } }) {
  const events: Record<string, unknown>[] = [];
  t.mock.method(console, 'log', (line: unknown) => {
    try {
      const parsed = JSON.parse(String(line)) as Record<string, unknown>;
      if (typeof parsed.event === 'string') events.push(parsed);
    } catch { /* not a structured event */ }
  });
  return events;
}

test('a task left executing by a previous process is terminal after restart, without tasks/cancel', {
  skip: !hasDb,
}, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  await ensureSchema(sql);
  const agentId = `orphaned-${randomUUID()}`;
  const principal = `eth:0x${randomUUID().replaceAll('-', '')}00000000`;
  const { rawToken } = await issueSessionToken(sql, { principalId: principal, provider: 'siwe', audience: 'caller' });
  const card = { name: agentId, description: 'Restart reconciliation test', version: '1', protocolVersion: '0.3.0', capabilities: { streaming: true } };

  // One in-memory "process": its own Registry and HTTP app over the shared DB.
  const startProcess = () => {
    const frames: DownFrame[] = [];
    const registry = new Registry();
    registry.registerAgent({ agentId, clientId: agentId, ownerPrincipal: principal, agentCard: card,
      allowedCallers: [principal], protocolCapabilities: ['task-replay-v1'], connectedAt: Date.now(),
      ws: { close() {}, send(raw: string) { frames.push(JSON.parse(raw)); } } as unknown as WebSocket });
    const app = createHttpApp({ registry, db: sql, publicUrl: 'http://localhost' });
    const rpc = async (method: string, params: unknown) => (await app.request(`/agents/${agentId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'A2A-Extensions': SIWE_BEARER_AUTH_EXTENSION_URI,
        Authorization: `Bearer ${rawToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })).json() as { result?: Task; error?: unknown };
    const get = async (id: string) => {
      const body = await rpc('tasks/get', { id });
      assert.ok(body.result, JSON.stringify(body));
      return body.result;
    };
    const send = async (text: string) => {
      const body = await rpc('message/send', {
        message: { role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text }] },
        configuration: { blocking: false },
      });
      assert.ok(body.result?.id, JSON.stringify(body));
      return body.result;
    };
    return { frames, registry, rpc, get, send };
  };
  const waitFor = async (predicate: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 400; i++) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  const row = async (id: string) => (await sql<{ state: string; json_state: string; dispatch_id: string | null;
    updated_at: Date; task_json: Task }[]>`
    SELECT state, task_json->'status'->>'state' AS json_state, dispatch_id, updated_at, task_json
    FROM infra.a2a_tasks WHERE task_id = ${id}`)[0]!;

  const before = startProcess();
  const after: { current?: ReturnType<typeof startProcess> } = {};
  t.after(async () => {
    for (const proc of [before, after.current]) {
      for (const frame of proc?.frames ?? []) if (frame.type === 'task.assign') {
        const binding = proc!.registry.getBinding(frame.taskId);
        if (binding) {
          binding.sink.pushStatus({ taskId: frame.taskId, contextId: frame.contextId, final: true,
            status: { state: TaskState.CANCELED, timestamp: new Date().toISOString() } });
          binding.sink.finish();
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql`DELETE FROM callers WHERE principal_id = ${principal}`;
    await sql.end();
  });

  // --- Previous process: a dispatched task is `working` with partial output.
  const accepted = await before.send('long running work');
  const orphanId = accepted.id;
  await waitFor(() => !!before.registry.getBinding(orphanId), 'dispatch');
  const assign = before.frames.find(frame => frame.type === 'task.assign' && frame.taskId === orphanId);
  assert.ok(assign?.type === 'task.assign' && assign.executionId);
  const executionId = assign.executionId;
  const binding = before.registry.getBinding(orphanId)!;
  const bytes = Buffer.from('partial output').toString('base64');
  binding.sink.pushArtifact({ taskId: orphanId, contextId: accepted.contextId!, artifact: { artifactId: 'file',
    parts: [{ raw: bytes, filename: 'partial.txt', mediaType: 'text/plain' }] } as never });
  await waitFor(async () => (await before.get(orphanId)).artifacts?.length === 1, 'partial artifact');
  assert.equal((await before.get(orphanId)).status.state, TaskState.WORKING);
  const historyBefore = (await row(orphanId)).task_json.history ?? [];

  // Rows in every other relevant state, written the way the stores write them.
  const store = new PostgresTaskStore(sql, { ownerAgent: agentId });
  const seed = async (state: TaskState | undefined) => {
    const task = await store.createTask({ contextId: randomUUID(), metadata: { _principalId: principal } });
    if (state === undefined) return task.id;
    await store.updateTask(task.id, {
      status: { state, timestamp: new Date().toISOString(),
        message: { messageId: randomUUID(), role: 'agent', parts: [{ text: `${state} message` }] } },
      history: [{ messageId: randomUUID(), role: 'user', parts: [{ text: 'hello' }] }],
      artifacts: [{ artifactId: 'kept', parts: [{ text: 'artifact' }] }],
    });
    return task.id;
  };
  const submittedId = await seed(undefined);
  // `auth-required` with no tool-approval status: continuable, never failed.
  const plainAuthRequiredId = await seed(TaskState.AUTH_REQUIRED);
  const inputRequiredId = await seed(TaskState.INPUT_REQUIRED);
  const completedId = await seed(TaskState.COMPLETED);
  const failedId = await seed(TaskState.FAILED);

  // An execution parked on an in-memory tool approval, driven the way ws.ts
  // drives an `approval.request` frame, so the row is what the executor and
  // store actually persist for it.
  const approvalTask = await before.send('needs a tool approval');
  await waitFor(() => !!before.registry.getBinding(approvalTask.id), 'approval dispatch');
  const approvalBinding = before.registry.getBinding(approvalTask.id)!;
  const approval = before.registry.approvals.request(approvalBinding, {
    requestId: randomUUID(), toolName: 'Bash', input: { command: 'ls' },
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  });
  const held = approvalStatus(approval);
  approvalBinding.sink.pushStatus({ taskId: approvalTask.id, contextId: approvalTask.contextId!, final: false,
    status: { ...held, message: { ...held.message, parts: held.message.parts.map(partToA2X),
      taskId: approvalTask.id, contextId: approvalTask.contextId! } } as never });
  await waitFor(async () => (await row(approvalTask.id)).state === 'auth-required', 'approval to persist');
  // Evidence for the discriminator: the approval entry survives
  // stripSensitiveMetadata and matches the dispatch marker.
  const heldRow = (await row(approvalTask.id)).task_json as unknown as {
    status: { message: { metadata: Record<string, { requestId: string; executionId: string }> } };
    metadata: Record<string, { executionId: string }>;
  };
  assert.equal(heldRow.status.message.metadata[APPROVAL_EXTENSION_URI]?.requestId, approval.requestId);
  assert.equal(heldRow.status.message.metadata[APPROVAL_EXTENSION_URI]?.executionId,
    heldRow.metadata[EXECUTION_MARKER_KEY]?.executionId);

  // A resting `auth-required`: a client ending its stream with a non-terminal
  // `task.complete` (ws.ts pushes it final, finishes the sink and unbinds).
  const restingTask = await before.send('stop and ask for auth');
  await waitFor(() => !!before.registry.getBinding(restingTask.id), 'resting dispatch');
  const restingBinding = before.registry.getBinding(restingTask.id)!;
  restingBinding.sink.pushStatus({ taskId: restingTask.id, contextId: restingTask.contextId!, final: true,
    status: { state: TaskState.AUTH_REQUIRED, timestamp: new Date().toISOString(),
      message: { messageId: randomUUID(), role: 'agent', parts: [{ text: 'sign in first' }],
        taskId: restingTask.id, contextId: restingTask.contextId! } } });
  restingBinding.sink.finish();
  await waitFor(() => !before.registry.getBinding(restingTask.id), 'resting stream to end');
  await waitFor(async () => (await row(restingTask.id)).state === 'auth-required', 'resting state to persist');

  const untouched = await Promise.all([inputRequiredId, completedId, failedId, plainAuthRequiredId, restingTask.id]
    .map(async id => [id, await row(id)] as const));

  // --- Restart: the new process reconciles before it serves anything.
  await t.test('reconciliation fails orphaned rows and logs a bounded summary', async (t) => {
    const events = captureLogs(t);
    const result = await reconcileOrphanedTasksAtStartup(sql, {});
    assert.ok(result);
    // The DB is shared with other suites; assert on this test's rows only.
    assert.ok(result.reconciled >= 3, JSON.stringify(result));
    assert.equal(result.outcome, 'drained');
    assert.equal(result.remaining, 0);
    assert.ok(result.sampleTaskIds.length <= 20);
    const event = events.find(e => e.event === 'orphaned_tasks_reconciled');
    assert.ok(event, JSON.stringify(events));
    assert.equal(event.reconciled, result.reconciled);
    assert.equal(event.reason, 'bridge_restarted');
    assert.ok(Array.isArray(event.sampleTaskIds) && event.sampleTaskIds.length <= 20);
  });
  after.current = startProcess();
  const restarted = after.current;

  await t.test('tasks/get returns the terminal state and reason; artifacts, history and marker are kept', async () => {
    const task = await restarted.get(orphanId);
    assert.equal(task.status.state, TaskState.FAILED);
    const message = task.status.message as unknown as {
      messageId: string; role: string; parts: { text?: string; kind?: string }[];
      metadata?: Record<string, unknown>; extensions?: string[]; taskId: string; contextId: string;
    };
    assert.equal(message.messageId, `${orphanId}-${BRIDGE_RESTARTED_ERROR.messageIdSuffix}`);
    assert.equal(message.role, 'agent');
    assert.equal(message.taskId, orphanId);
    assert.equal(message.contextId, accepted.contextId);
    assert.equal(message.parts[0]?.text, BRIDGE_RESTARTED_ERROR.message);
    assert.deepEqual(message.metadata?.error, { code: 'bridge_restarted', message: BRIDGE_RESTARTED_ERROR.message });
    // The extension is not declared: the caller may never have activated it.
    assert.equal(message.extensions, undefined);
    assert.ok(Number.isFinite(Date.parse(task.status.timestamp!)));

    assert.equal(task.artifacts?.length, 1);
    const part = task.artifacts![0]!.parts[0] as unknown as { file: { bytes: string } };
    assert.equal(part.file.bytes, bytes);
    // History keeps what was stored and gains the terminal message, once.
    const history = task.history ?? [];
    assert.equal(history.length, historyBefore.length + 1);
    assert.equal(history.at(-1)?.messageId, message.messageId);
    // The marker still names the execution that failed (approval recovery).
    assert.deepEqual((task.metadata as Record<string, unknown>)[EXECUTION_MARKER_KEY], { executionId });

    const stored = await row(orphanId);
    assert.equal(stored.state, 'failed');
    assert.equal(stored.json_state, 'failed');
    assert.match(stored.dispatch_id ?? '', /^bridge_restarted:/);
  });

  await t.test('submitted and approval-held auth-required rows are failed too', async () => {
    for (const id of [submittedId, approvalTask.id]) {
      const stored = await row(id);
      assert.equal(stored.state, 'failed', id);
      assert.equal(stored.json_state, 'failed', id);
      assert.equal((await restarted.get(id)).status.state, TaskState.FAILED);
    }
    // The failed approval keeps its history, including the approval status.
    const held = await restarted.get(approvalTask.id);
    assert.ok(held.history?.some(message => message.messageId === approval.requestId));
    assert.equal(held.history?.at(-1)?.messageId, `${approvalTask.id}-${BRIDGE_RESTARTED_ERROR.messageIdSuffix}`);
  });

  await t.test('input-required, resting auth-required and terminal rows are untouched', async () => {
    for (const [id, previous] of untouched) {
      const stored = await row(id);
      assert.equal(stored.state, previous.state, id);
      assert.equal(stored.json_state, previous.state, id);
      assert.deepEqual(stored.task_json, previous.task_json, id);
      assert.equal(stored.updated_at.getTime(), previous.updated_at.getTime(), id);
      assert.equal(stored.dispatch_id, previous.dispatch_id, id);
    }
  });

  await t.test('a follow-up message/send continues the resting auth-required task', async () => {
    assert.equal((await restarted.get(restingTask.id)).status.state, TaskState.AUTH_REQUIRED);
    const body = await restarted.rpc('message/send', {
      message: { role: 'user', messageId: randomUUID(), taskId: restingTask.id, contextId: restingTask.contextId,
        parts: [{ kind: 'text', text: 'signed in' }] },
      configuration: { blocking: false },
    });
    assert.equal(body.result?.id, restingTask.id, JSON.stringify(body));
    await waitFor(() => !!restarted.registry.getBinding(restingTask.id), 'continuation dispatch');
    assert.ok(restarted.frames.some(frame => frame.type === 'task.assign' && frame.taskId === restingTask.id));
    const live = restarted.registry.getBinding(restingTask.id)!;
    live.sink.pushStatus({ taskId: restingTask.id, contextId: restingTask.contextId!, final: true,
      status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() } });
    live.sink.finish();
    await waitFor(async () => (await restarted.get(restingTask.id)).status.state === TaskState.COMPLETED,
      'continuation to complete');
  });

  await t.test('a late write from the dead execution cannot overwrite the terminal', async (t) => {
    const events = captureLogs(t);
    // The previous process's executor is still parked on its binding here; its
    // completion stands in for any writer from the old generation.
    binding.sink.pushStatus({ taskId: orphanId, contextId: accepted.contextId!, final: true,
      status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() } });
    binding.sink.finish();
    await waitFor(() => !before.registry.getBinding(orphanId), 'old executor to finish');
    await waitFor(() => events.some(e => e.event === 'task_store_stale_execution_write' &&
      e.taskId === orphanId && e.reason === 'superseded'), 'stale write to be skipped');
    await new Promise(resolve => setTimeout(resolve, 50));
    const task = await restarted.get(orphanId);
    assert.equal(task.status.state, TaskState.FAILED);
    assert.equal((await row(orphanId)).state, 'failed');
  });

  await t.test('a task dispatched after reconciliation runs normally', async () => {
    const fresh = await restarted.send('after restart');
    await waitFor(() => !!restarted.registry.getBinding(fresh.id), 'new dispatch');
    assert.equal((await restarted.get(fresh.id)).status.state, TaskState.WORKING);
    const live = restarted.registry.getBinding(fresh.id)!;
    live.sink.pushStatus({ taskId: fresh.id, contextId: fresh.contextId!, final: true,
      status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() } });
    live.sink.finish();
    await waitFor(async () => (await restarted.get(fresh.id)).status.state === TaskState.COMPLETED, 'completion');
    assert.equal((await row(fresh.id)).state, 'completed');
  });

  await t.test('the kill switch leaves executing rows alone', async (t) => {
    const events = captureLogs(t);
    const id = await seed(TaskState.WORKING);
    const previous = await row(id);
    assert.equal(await reconcileOrphanedTasksAtStartup(sql, { BRIDGE_RECONCILE_ORPHANED_TASKS: '0' }), undefined);
    assert.ok(events.some(e => e.event === 'orphaned_tasks_reconcile_disabled'));
    const stored = await row(id);
    assert.equal(stored.state, 'working');
    assert.deepEqual(stored.task_json, previous.task_json);
  });
});

// Seed `count` rows left `working` by a "previous process", after draining any
// leftovers in the shared test DB so counts below are exact.
async function seedBacklog(sql: postgres.Sql, agentId: string, count: number): Promise<string[]> {
  await reconcileOrphanedTasks(sql as never, { budgetMs: 60_000 });
  const store = new PostgresTaskStore(sql as never, { ownerAgent: agentId });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const task = await store.createTask({ contextId: randomUUID() });
    await store.updateTask(task.id, { status: { state: TaskState.WORKING, timestamp: new Date().toISOString() } });
    ids.push(task.id);
  }
  return ids;
}

test('a backlog larger than one batch is fully reconciled', { skip: !hasDb }, async () => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `orphaned-batch-${randomUUID()}`;
  try {
    await ensureSchema(sql as never);
    const ids = await seedBacklog(sql, agentId, 5);
    const result = await reconcileOrphanedTasks(sql as never, { batchSize: 2 });
    assert.equal(result.outcome, 'drained');
    assert.equal(result.reconciled, 5);
    assert.equal(result.byState.working, 5);
    // 1-row probe, then capped at batchSize: 1 + 2 + 2, and a final empty batch.
    assert.equal(result.batches, 4);
    assert.equal(result.remaining, 0);
    assert.deepEqual([...result.sampleTaskIds].sort(), [...ids].sort());
    const states = await sql`SELECT DISTINCT state FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    assert.deepEqual(states.map(r => r.state), ['failed']);
  } finally {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  }
});

test('an exhausted budget stops, leaves the rest untouched and reports the remainder', { skip: !hasDb }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `orphaned-budget-${randomUUID()}`;
  try {
    await ensureSchema(sql as never);
    await seedBacklog(sql, agentId, 5);
    const before = await sql<{ task_id: string; task_json: unknown }[]>`
      SELECT task_id, task_json FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    const events = captureLogs(t);
    // Every clock read advances 600 ms against a 1 s budget: only the 1-row
    // probe fits.
    let calls = 0;
    const result = await reconcileOrphanedTasksAtStartup(sql as never, {},
      { batchSize: 2, budgetMs: 1_000, now: () => calls++ * 600 });
    assert.ok(result);
    assert.equal(result.outcome, 'budget');
    assert.equal(result.reconciled, 1);
    assert.equal(result.batches, 1);
    assert.equal(result.remaining, 4);
    const event = events.find(e => e.event === 'orphaned_tasks_reconciled');
    assert.ok(event);
    assert.equal(event.outcome, 'budget');
    assert.equal(event.reconciled, 1);
    assert.equal(event.remaining, 4);
    assert.equal(event.cutOffBatches, 0);
    const after = await sql<{ task_id: string; state: string; task_json: unknown }[]>`
      SELECT task_id, state, task_json FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    const rest = after.filter(r => r.state === 'working');
    assert.equal(rest.length, 4);
    for (const r of rest) {
      assert.deepEqual(r.task_json, before.find(b => b.task_id === r.task_id)?.task_json);
    }
    // The next boot picks up where this one stopped.
    const next = await reconcileOrphanedTasks(sql as never, { batchSize: 2 });
    assert.equal(next.reconciled, 4);
    assert.equal(next.remaining, 0);
  } finally {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  }
});

test('a partial run reconciles the most recently active rows first', {
  skip: !hasDb,
}, async () => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `orphaned-order-${randomUUID()}`;
  try {
    await ensureSchema(sql as never);
    const ids = await seedBacklog(sql, agentId, 10);
    // A historical backlog, plus the one row this restart orphaned.
    const fresh = ids[3]!;
    await sql`UPDATE infra.a2a_tasks SET updated_at = now() - interval '30 days'
      WHERE owner_agent = ${agentId} AND task_id <> ${fresh}`;
    // Every clock read advances 100 ms against a 500 ms budget: the 1-row probe
    // costs 100 ms, so the next batch is sized to 1 row (200 ms left, 2x
    // margin), and then the budget is gone.
    let calls = 0;
    const result = await reconcileOrphanedTasks(sql as never, {
      batchSize: 4, budgetMs: 500, now: () => calls++ * 100,
    });
    assert.equal(result.outcome, 'budget');
    assert.equal(result.batches, 2);
    assert.equal(result.reconciled, 2);
    assert.equal(result.remaining, 8);
    // Newest first, then the tie-breaker (task_id DESC) among the equally old.
    const old = ids.filter(id => id !== fresh).sort().reverse();
    const expected = [fresh, old[0]!].sort();
    assert.deepEqual([...result.sampleTaskIds].sort(), expected);
    const failed = await sql<{ task_id: string }[]>`
      SELECT task_id FROM infra.a2a_tasks WHERE owner_agent = ${agentId} AND state = 'failed'`;
    assert.deepEqual(failed.map(r => r.task_id).sort(), expected);
  } finally {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  }
});

test('rows held by another session are skipped and reported as locked, not drained', { skip: !hasDb }, async () => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const holder = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `orphaned-locked-${randomUUID()}`;
  try {
    await ensureSchema(sql as never);
    const ids = await seedBacklog(sql, agentId, 3);
    const lockedId = ids[1]!;
    await holder.begin(async (tx) => {
      await tx`SELECT task_id FROM infra.a2a_tasks WHERE task_id = ${lockedId} FOR UPDATE`;
      const result = await reconcileOrphanedTasks(sql as never, { batchSize: 2 });
      assert.equal(result.reconciled, 2);
      assert.equal(result.remaining, 1);
      assert.equal(result.outcome, 'locked');
      assert.ok(!result.sampleTaskIds.includes(lockedId));
    });
    const [row] = await sql`SELECT state FROM infra.a2a_tasks WHERE task_id = ${lockedId}`;
    assert.equal(row?.state, 'working');
    // Once the lock is gone the next run finishes the job.
    const next = await reconcileOrphanedTasks(sql as never, { batchSize: 2 });
    assert.equal(next.reconciled, 1);
    assert.equal(next.outcome, 'drained');
  } finally {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await holder.end();
    await sql.end();
  }
});

test('an ordinary restart with a few small rows drains in a few batches', { skip: !hasDb }, async () => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `orphaned-small-${randomUUID()}`;
  try {
    await ensureSchema(sql as never);
    await seedBacklog(sql, agentId, 5);
    const result = await reconcileOrphanedTasks(sql as never);
    assert.equal(result.outcome, 'drained');
    assert.equal(result.reconciled, 5);
    // 1-row probe, then 2, then 4 (2 rows, short): three round trips.
    assert.equal(result.batches, 3);
    assert.equal(result.cutOffBatches, 0);
  } finally {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  }
});

// A simulated backlog, newest first, where each row has a rewrite cost in
// virtual milliseconds. A batch whose total cost exceeds its statement timeout
// is cut off exactly like Postgres would: the clock advances by the timeout,
// nothing commits, and it throws query_canceled.
function simulatedBacklog(costs: number[]) {
  let clock = 0;
  const pending = costs.map((cost, i) => ({ id: `r${i}`, cost }));
  const calls: { size: number; timeoutMs: number; cutOff: boolean }[] = [];
  const ops: ReconcileOps = {
    async batch(size, timeoutMs) {
      const claimed = pending.slice(0, size);
      const cost = claimed.reduce((sum, row) => sum + row.cost, 0);
      if (cost > timeoutMs) {
        clock += timeoutMs;
        calls.push({ size, timeoutMs, cutOff: true });
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      }
      clock += cost;
      pending.splice(0, claimed.length);
      calls.push({ size, timeoutMs, cutOff: false });
      return claimed.map(row => ({ task_id: row.id, previous_state: 'working', has_offering: false }));
    },
    async count() { return pending.length; },
  };
  return { ops, calls, now: () => clock };
}

test('a backlog whose first full batch exceeds the budget still makes progress, newest first', async () => {
  // 25 rows of 1 s against a 5 s budget: a fixed first batch of 25 would be
  // cut off and reconcile nothing on every boot.
  const sim = simulatedBacklog(Array.from({ length: 25 }, () => 1_000));
  const result = await reconcileWith(sim.ops, { budgetMs: 5_000, now: sim.now });
  assert.equal(result.sampleTaskIds[0], 'r0', 'the newest row is reconciled');
  assert.equal(result.reconciled, 5);
  assert.equal(result.cutOffBatches, 0);
  assert.equal(result.outcome, 'budget');
  assert.equal(result.remaining, 20);
  assert.equal(sim.calls[0]?.size, 1, 'starts with a 1-row probe');
});

test('a single row heavier than the whole budget is reported as a stall', async () => {
  const sim = simulatedBacklog([20_000, 10, 10]);
  const result = await reconcileWith(sim.ops, { budgetMs: 10_000, now: sim.now });
  assert.equal(result.reconciled, 0);
  assert.equal(result.outcome, 'budget');
  assert.equal(result.cutOffBatches, 1);
  assert.equal(result.lastCutOffSize, 1);
  assert.equal(result.remaining, 3);
  // The probe was given the whole budget before giving up.
  assert.deepEqual(sim.calls, [{ size: 1, timeoutMs: 10_000, cutOff: true }]);
});

test('a light probe followed by heavy rows does not start an oversized batch', async () => {
  // A 5 ms probe, two 3 s rows, then light rows again.
  const sim = simulatedBacklog([5, 3_000, 3_000, ...Array.from({ length: 10 }, () => 5)]);
  const result = await reconcileWith(sim.ops, { budgetMs: 10_000, now: sim.now });
  assert.equal(result.outcome, 'drained');
  assert.equal(result.reconciled, 13);
  // The batch after the light probe has at most 2 rows; when its rows turn out
  // heavy it is cut off at its own small cap, not at the rest of the budget.
  assert.deepEqual(sim.calls[1], { size: 2, timeoutMs: 500, cutOff: true });
  const wasted = sim.calls.filter(c => c.cutOff).reduce((sum, c) => sum + c.timeoutMs, 0);
  assert.equal(wasted, 500);
  // Heavy rows are then taken one at a time, and batches grow again after.
  assert.deepEqual(sim.calls.slice(2, 4).map(c => c.size), [1, 1]);
  assert.ok(sim.calls.every(c => c.size <= 8));
});

test('a heavy probe shrinks batches but never stops while lighter rows fit', async () => {
  // A 6 s probe against a 10 s budget, then light rows.
  const sim = simulatedBacklog([6_000, ...Array.from({ length: 20 }, () => 10)]);
  const result = await reconcileWith(sim.ops, { budgetMs: 10_000, now: sim.now });
  assert.equal(result.outcome, 'drained');
  assert.equal(result.reconciled, 21);
  assert.equal(result.cutOffBatches, 0);
});

test('resolveReconcileBudgetMs falls back, clamps and reports its source', () => {
  assert.deepEqual(resolveReconcileBudgetMs(undefined), { ms: RECONCILE_BUDGET_MS, source: 'default' });
  assert.deepEqual(resolveReconcileBudgetMs(''), { ms: RECONCILE_BUDGET_MS, source: 'default' });
  assert.deepEqual(resolveReconcileBudgetMs('   '), { ms: RECONCILE_BUDGET_MS, source: 'default' });
  assert.deepEqual(resolveReconcileBudgetMs('30000'), { ms: 30_000, source: 'env' });
  assert.deepEqual(resolveReconcileBudgetMs(' 30000 '), { ms: 30_000, source: 'env' });
  assert.deepEqual(resolveReconcileBudgetMs('1500.9'), { ms: 1_500, source: 'env' });
  assert.deepEqual(resolveReconcileBudgetMs('1000'), { ms: 1_000, source: 'env' });
  // 0 is neither "off" (that is BRIDGE_RECONCILE_ORPHANED_TASKS) nor "unlimited".
  for (const raw of ['0', '-1', '-30000', '999', 'abc', '10s', 'NaN', 'Infinity', '-Infinity']) {
    assert.deepEqual(resolveReconcileBudgetMs(raw), { ms: RECONCILE_BUDGET_MS, source: 'invalid' }, raw);
  }
  assert.deepEqual(resolveReconcileBudgetMs('120001'), { ms: MAX_RECONCILE_BUDGET_MS, source: 'clamped' });
  assert.deepEqual(resolveReconcileBudgetMs('1e12'), { ms: MAX_RECONCILE_BUDGET_MS, source: 'clamped' });
  assert.deepEqual(resolveReconcileBudgetMs(String(MAX_RECONCILE_BUDGET_MS)), { ms: MAX_RECONCILE_BUDGET_MS, source: 'env' });
});

test('the startup wrapper takes its budget from BRIDGE_RECONCILE_BUDGET_MS and logs it', { skip: !hasDb }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `orphaned-env-budget-${randomUUID()}`;
  try {
    await ensureSchema(sql as never);
    await t.test('a valid value is used', async (t) => {
      await seedBacklog(sql, agentId, 5);
      const events = captureLogs(t);
      // Every clock read advances 1 s. With 2.5 s, only the probe fits; the
      // default 10 s would have drained all five rows.
      let calls = 0;
      const result = await reconcileOrphanedTasksAtStartup(sql as never,
        { BRIDGE_RECONCILE_BUDGET_MS: '2500' }, { now: () => calls++ * 1_000 });
      assert.equal(result?.reconciled, 1);
      assert.equal(result?.outcome, 'budget');
      const event = events.find(e => e.event === 'orphaned_tasks_reconciled');
      assert.equal(event?.budgetMs, 2_500);
      assert.equal(event?.budgetSource, 'env');
      assert.equal(event?.budgetRequested, undefined);
    });
    await t.test('an invalid value falls back to the default, neither off nor unbounded', async (t) => {
      await seedBacklog(sql, agentId, 5);
      const events = captureLogs(t);
      let calls = 0;
      const result = await reconcileOrphanedTasksAtStartup(sql as never,
        { BRIDGE_RECONCILE_BUDGET_MS: 'abc' }, { now: () => calls++ * 1_000 });
      assert.equal(result?.outcome, 'drained');
      const event = events.find(e => e.event === 'orphaned_tasks_reconciled');
      assert.equal(event?.budgetMs, RECONCILE_BUDGET_MS);
      assert.equal(event?.budgetSource, 'invalid');
      assert.equal(event?.budgetRequested, 'abc');
    });
    await t.test('zero falls back to the default too', async (t) => {
      await seedBacklog(sql, agentId, 1);
      const events = captureLogs(t);
      const result = await reconcileOrphanedTasksAtStartup(sql as never, { BRIDGE_RECONCILE_BUDGET_MS: '0' });
      assert.equal(result?.outcome, 'drained');
      const event = events.find(e => e.event === 'orphaned_tasks_reconciled');
      assert.equal(event?.budgetMs, RECONCILE_BUDGET_MS);
      assert.equal(event?.budgetSource, 'invalid');
    });
    await t.test('an oversized value is clamped and reported', async (t) => {
      await seedBacklog(sql, agentId, 1);
      const events = captureLogs(t);
      await reconcileOrphanedTasksAtStartup(sql as never, { BRIDGE_RECONCILE_BUDGET_MS: '999999999' });
      const event = events.find(e => e.event === 'orphaned_tasks_reconciled');
      assert.equal(event?.budgetMs, MAX_RECONCILE_BUDGET_MS);
      assert.equal(event?.budgetSource, 'clamped');
      assert.equal(event?.budgetRequested, '999999999');
    });
  } finally {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  }
});
