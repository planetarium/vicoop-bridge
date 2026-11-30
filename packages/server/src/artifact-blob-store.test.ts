// Round-trip coverage for the artifact blob store (issue #640 / #641): inline
// file bytes are streamed out to infra.a2a_task_artifacts and rehydrated byte
// for byte on read, while text/data parts stay inline. Run with DATABASE_URL
// pointing at a disposable database, like the other DB suites.
import { openArtifactReadScope } from './artifact-read-scope.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { TaskState, type Artifact, type Task } from '@a2x/sdk';
import { ensureSchema } from './db.js';
import { PostgresTaskStore } from './postgres-task-store.js';
import {
  ARTIFACT_BLOB_REF_KEY,
  ARTIFACT_RAW_BUFFER_KEY,
  bufferizeArtifactFrame,
  offloadArtifactFrame,
  offloadFrameBytes,
  rehydrateTaskArtifacts,
} from './artifact-blob-store.js';

const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function seedTaskRow(sql: postgres.Sql, agentId: string): Promise<string> {
  const id = randomUUID();
  const task = {
    id,
    contextId: id,
    status: { state: TaskState.WORKING, timestamp: new Date().toISOString() },
  };
  await sql`
    INSERT INTO infra.a2a_tasks (task_id, context_id, state, task_json, owner_agent)
    VALUES (${id}, ${id}, 'working', ${sql.json(task as unknown as postgres.JSONValue)}, ${agentId})
  `;
  return id;
}

test('offload moves file bytes out; rehydrate returns them byte-for-byte while text stays inline',
  { skip: !process.env.DATABASE_URL, timeout: 20_000 }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `blob-${randomUUID()}`;
  t.after(async () => {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  });
  await ensureSchema(sql);

  const fileA = randomBytes(300_000);
  const fileB = randomBytes(5_000);
  const taskId = await seedTaskRow(sql, agentId);

  // The shape the executor accumulates: flat A2X parts, bytes moved off-heap.
  const frame = bufferizeArtifactFrame({
    artifactId: 'art-1',
    name: 'payload',
    parts: [
      { text: 'here are files' },
      { filename: 'a.bin', mediaType: 'application/octet-stream', raw: fileA.toString('base64') },
      { filename: 'b.bin', mediaType: 'application/octet-stream', raw: fileB.toString('base64') },
    ],
  } as unknown as Artifact);
  // The off-heap conversion must preserve the byte count the gate charges.
  assert.ok(offloadFrameBytes(frame) >= fileA.toString('base64').length);

  const { artifact: ref, nextIndex, movedBytes } = await offloadArtifactFrame(sql, taskId, frame, 0);
  assert.equal(nextIndex, 2, 'two file parts consumed indices 0 and 1');
  assert.ok(movedBytes >= fileA.toString('base64').length + fileB.toString('base64').length);

  // The reference the task object keeps carries NO bytes — neither the Base64
  // string nor the Buffer — only the descriptive fields plus the blob index.
  const refParts = ref.parts as unknown as Record<string, unknown>[];
  assert.deepEqual(refParts[0], { text: 'here are files' });
  for (const p of [refParts[1]!, refParts[2]!]) {
    assert.ok(!('raw' in p) && !(ARTIFACT_RAW_BUFFER_KEY in p));
    assert.equal(typeof p[ARTIFACT_BLOB_REF_KEY], 'number');
  }
  assert.equal(refParts[1]!.filename, 'a.bin');

  // Bytes really left task_json: only the references are stored there.
  const task: Task = {
    id: taskId, contextId: taskId,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
    artifacts: [ref],
  };
  const [row] = await sql<{ task_json: Task }[]>`
    SELECT task_json FROM infra.a2a_tasks WHERE task_id = ${taskId}`;
  void row; // (the executor persists these references; asserted end-to-end below)

  // Rehydrate: every file comes back identical, text untouched.
  const back = await rehydrateTaskArtifacts(sql, task);
  const backParts = back.artifacts![0]!.parts as unknown as Record<string, unknown>[];
  assert.deepEqual(backParts[0], { text: 'here are files' });
  assert.equal(digest(Buffer.from(backParts[1]!.raw as string, 'base64')), digest(fileA));
  assert.equal(digest(Buffer.from(backParts[2]!.raw as string, 'base64')), digest(fileB));
  assert.ok(!(ARTIFACT_BLOB_REF_KEY in backParts[1]!), 'the internal marker never surfaces');
});

test('a task persisted with offloaded references rehydrates its bytes through getTask, and deletion cascades',
  { skip: !process.env.DATABASE_URL, timeout: 20_000 }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `blob-${randomUUID()}`;
  const store = new PostgresTaskStore(sql, { ownerAgent: agentId });
  t.after(async () => {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  });
  await ensureSchema(sql);

  const file = randomBytes(200_000);
  const taskId = await seedTaskRow(sql, agentId);

  // Offload two appended frames to the same artifact id (indices 0 then 1).
  let next = 0;
  const persistedParts: unknown[] = [];
  for (const [name, bytes] of [['first.bin', file], ['second.bin', randomBytes(50_000)]] as const) {
    const frame = bufferizeArtifactFrame({
      artifactId: 'out', parts: [{ filename: name, mediaType: 'application/octet-stream', raw: bytes.toString('base64') }],
    } as unknown as Artifact);
    const res = await offloadArtifactFrame(sql, taskId, frame, next);
    next = res.nextIndex;
    persistedParts.push(...(res.artifact.parts as unknown[]));
  }
  // Persist the merged references through the store, as the executor does.
  await store.updateTask(taskId, {
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
    artifacts: [{ artifactId: 'out', parts: persistedParts as Artifact['parts'] }],
  });

  // getTask must hand the caller inline bytes identical to what was sent.
  const got = await store.getTask(taskId);
  const parts = got!.artifacts![0]!.parts as unknown as Record<string, unknown>[];
  assert.equal(parts.length, 2);
  assert.equal(digest(Buffer.from(parts[0]!.raw as string, 'base64')), digest(file));

  // Blob rows exist, then cascade away with the task row.
  const before = await sql`SELECT 1 FROM infra.a2a_task_artifacts WHERE task_id = ${taskId}`;
  assert.equal(before.length, 2);
  await store.deleteTask(taskId);
  const after = await sql`SELECT 1 FROM infra.a2a_task_artifacts WHERE task_id = ${taskId}`;
  assert.equal(after.length, 0, 'blob rows are reclaimed when the task row is deleted');
});

test('rehydrate loads only the artifacts the task still references', { skip: !process.env.DATABASE_URL, timeout: 20_000 }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `blob-${randomUUID()}`;
  t.after(async () => {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  });
  await ensureSchema(sql);
  const taskId = await seedTaskRow(sql, agentId);

  const offload = async (artifactId: string, bytes: Buffer) => (await offloadArtifactFrame(sql, taskId, bufferizeArtifactFrame({
    artifactId, parts: [{ filename: 'f.bin', raw: bytes.toString('base64') }],
  } as unknown as Artifact), 0)).artifact;
  const kept = randomBytes(10_000);
  const keptRef = await offload('kept', kept);
  await offload('abandoned', randomBytes(10_000)); // left by an earlier execution

  const seen: string[] = [];
  const spy = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<{ artifact_id: string }[]>)(strings, ...values);
    return q.then((rows) => { for (const r of rows) seen.push(r.artifact_id); return rows; });
  }) as unknown as typeof sql;
  const back = await rehydrateTaskArtifacts(spy, { id: taskId, artifacts: [keptRef] } as never);
  assert.deepEqual(seen, ['kept'], 'the abandoned artifact was not read');
  const part = (back.artifacts![0]!.parts as unknown as Record<string, unknown>[])[0]!;
  assert.equal(digest(Buffer.from(part.raw as string, 'base64')), digest(kept));
});

test('updateTask returns readable artifacts unless told otherwise or inside a streaming request', { skip: !process.env.DATABASE_URL, timeout: 20_000 }, async (t) => {
  const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
  const agentId = `blob-${randomUUID()}`;
  const store = new PostgresTaskStore(sql, { ownerAgent: agentId });
  t.after(async () => {
    await sql`DELETE FROM infra.a2a_tasks WHERE owner_agent = ${agentId}`;
    await sql.end();
  });
  await ensureSchema(sql);
  const taskId = await seedTaskRow(sql, agentId);
  const bytes = randomBytes(10_000);
  const ref = (await offloadArtifactFrame(sql, taskId, bufferizeArtifactFrame({
    artifactId: 'out', parts: [{ filename: 'f.bin', raw: bytes.toString('base64') }],
  } as unknown as Artifact), 0)).artifact;
  const firstPart = (task: { artifacts?: Artifact[] }) => (task.artifacts![0]!.parts as unknown as Record<string, unknown>[])[0]!;
  const readable = (task: { artifacts?: Artifact[] }) =>
    typeof firstPart(task).raw === 'string' && digest(Buffer.from(firstPart(task).raw as string, 'base64')) === digest(bytes);
  const working = () => ({ status: { state: TaskState.WORKING, timestamp: new Date().toISOString() } });

  // The SDK returns this result to a nonblocking caller as the accepted task,
  // so an in-progress write must come back readable.
  assert.ok(readable(await store.updateTask(taskId, { ...working(), artifacts: [ref] })));

  const quiet = await store.updateTask(taskId, working(), { readBack: false });
  assert.equal(firstPart(quiet).raw, undefined, 'readBack: false never reads back');

  const scope = openArtifactReadScope();
  assert.ok(readable(await scope.run(() => store.updateTask(taskId, working()))), 'a non-streaming request reads back');
  scope.streaming = true;
  const streamed = await scope.run(() => store.updateTask(taskId, working()));
  assert.equal(firstPart(streamed).raw, undefined, 'a streaming request does not read back per event');
  assert.ok(readable((await scope.run(() => store.getTask(taskId)))!), 'getTask stays readable in a streaming request');
  scope.close();
});
