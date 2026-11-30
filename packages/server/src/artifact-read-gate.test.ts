// The read gate is a process-wide singleton sized from the environment, so this
// file sets a small budget before anything creates it.
process.env.VICOOP_ARTIFACT_READ_BUDGET_BYTES = '9000';

import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { TaskState, type Artifact } from '@a2x/sdk';
import { ensureSchema } from './db.js';
import { PostgresTaskStore } from './postgres-task-store.js';
import { bufferizeArtifactFrame, offloadArtifactFrame } from './artifact-blob-store.js';
import { openArtifactReadScope } from './artifact-read-scope.js';

// 4000 raw bytes are 5336 Base64 bytes: one task fits the 9000-byte budget, two do not.
async function seedTaskWithFile(sql: postgres.Sql, store: PostgresTaskStore, agentId: string, contextId: string): Promise<string> {
  const id = randomUUID();
  const task = { id, contextId, status: { state: TaskState.WORKING, timestamp: new Date().toISOString() } };
  await sql`
    INSERT INTO infra.a2a_tasks (task_id, context_id, state, task_json, owner_agent)
    VALUES (${id}, ${contextId}, 'working', ${sql.json(task as unknown as postgres.JSONValue)}, ${agentId})
  `;
  const ref = (await offloadArtifactFrame(sql, id, bufferizeArtifactFrame({
    artifactId: 'out', parts: [{ filename: 'f.bin', raw: randomBytes(4000).toString('base64') }],
  } as unknown as Artifact), 0)).artifact;
  await store.updateTask(id, { status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() }, artifacts: [ref] }, { readBack: false });
  return id;
}

const within = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => Promise.race([
  promise,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms).unref()),
]);

const hasBytes = (task: { artifacts?: Artifact[] } | null): boolean =>
  typeof (task?.artifacts?.[0]?.parts as unknown as Record<string, unknown>[] | undefined)?.[0]?.raw === 'string';

test('a request that reads two tasks at once does not wait on its own reservation', { skip: !process.env.DATABASE_URL, timeout: 20_000 }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `gate-${randomUUID()}`;
  const store = new PostgresTaskStore(sql, { ownerAgent: agentId });
  t.after(async () => {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  });
  await ensureSchema(sql);
  const a = await seedTaskWithFile(sql, store, agentId, randomUUID());
  const b = await seedTaskWithFile(sql, store, agentId, randomUUID());

  const scope = openArtifactReadScope();
  const [first, second] = await within(
    scope.run(() => Promise.all([store.getTask(a), store.getTask(b)])), 5_000, 'two reads in one request',
  );
  assert.ok(hasBytes(first) && hasBytes(second));

  // The reservation is still held for the response; another request waits for
  // it and proceeds once this one is done.
  const other = store.getTask(a);
  let settled = false;
  void other.then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(settled, false, 'held until the response has been built');
  scope.close();
  assert.ok(hasBytes(await within(other, 5_000, 'the next request')));
});

test('a listing whose artifacts do not fit is refused, and leaves the gate usable', { skip: !process.env.DATABASE_URL, timeout: 20_000 }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `gate-${randomUUID()}`;
  const store = new PostgresTaskStore(sql, { ownerAgent: agentId });
  t.after(async () => {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  });
  await ensureSchema(sql);
  const contextId = randomUUID();
  const a = await seedTaskWithFile(sql, store, agentId, contextId);
  await seedTaskWithFile(sql, store, agentId, contextId);

  const scope = openArtifactReadScope();
  await assert.rejects(
    within(scope.run(() => store.listTasks({ contextId, includeArtifacts: true })), 5_000, 'the oversized listing'),
    /over the 9000-byte read limit/,
  );
  scope.close();

  const one = await within(store.listTasks({ contextId, includeArtifacts: true, pageSize: 1 }), 5_000, 'a one-task page');
  assert.equal(one.tasks.length, 1);
  assert.ok(hasBytes(one.tasks[0]!));
  const listed = await within(store.listTasks({ contextId }), 5_000, 'a listing without artifacts');
  assert.equal(listed.tasks.length, 2);
  assert.ok(hasBytes(await within(store.getTask(a), 5_000, 'a single read afterwards')));
});
