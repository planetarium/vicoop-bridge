import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import type { WebSocket } from 'ws';
import { TaskState, type Task } from '@a2x/sdk';
import { SIWE_BEARER_AUTH_EXTENSION_URI, type DownFrame } from '@vicoop-bridge/protocol';
import { createHttpApp } from './http.js';
import { ensureSchema } from './db.js';
import { Registry } from './registry.js';
import { PostgresTaskStore } from './postgres-task-store.js';
import { issueSessionToken } from './auth/caller-token.js';
import { EXECUTION_MARKER_KEY } from './execution-marker.js';
import {
  BRIDGE_RESTARTED_ERROR,
  parseReconcileOrphanedTasks,
  reconcileOrphanedTasksAtStartup,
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
  const authRequiredId = await seed(TaskState.AUTH_REQUIRED);
  const inputRequiredId = await seed(TaskState.INPUT_REQUIRED);
  const completedId = await seed(TaskState.COMPLETED);
  const failedId = await seed(TaskState.FAILED);
  const untouched = await Promise.all([inputRequiredId, completedId, failedId].map(async id => [id, await row(id)] as const));

  // --- Restart: the new process reconciles before it serves anything.
  await t.test('reconciliation fails orphaned rows and logs a bounded summary', async (t) => {
    const events = captureLogs(t);
    const result = await reconcileOrphanedTasksAtStartup(sql, {});
    assert.ok(result);
    // The DB is shared with other suites; assert on this test's rows only.
    assert.ok(result.reconciled >= 3, JSON.stringify(result));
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

  await t.test('submitted and auth-required rows are failed too', async () => {
    for (const id of [submittedId, authRequiredId]) {
      const stored = await row(id);
      assert.equal(stored.state, 'failed', id);
      assert.equal(stored.json_state, 'failed', id);
      assert.equal((await restarted.get(id)).status.state, TaskState.FAILED);
    }
    const auth = await row(authRequiredId);
    assert.deepEqual(auth.task_json.artifacts, [{ artifactId: 'kept', parts: [{ text: 'artifact' }] }]);
    assert.equal(auth.task_json.history?.length, 2);
  });

  await t.test('input-required and terminal rows are untouched', async () => {
    for (const [id, previous] of untouched) {
      const stored = await row(id);
      assert.equal(stored.state, previous.state, id);
      assert.equal(stored.json_state, previous.state, id);
      assert.deepEqual(stored.task_json, previous.task_json, id);
      assert.equal(stored.updated_at.getTime(), previous.updated_at.getTime(), id);
      assert.equal(stored.dispatch_id, previous.dispatch_id, id);
    }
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
