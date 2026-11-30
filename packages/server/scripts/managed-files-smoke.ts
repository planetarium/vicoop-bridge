// Run with DATABASE_URL and the documented VICOOP_ATTACHMENT_* settings for a
// disposable database and bucket. Only this run's objects and records are removed.
import assert from 'node:assert/strict';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AttachmentStore } from '../src/attachment-store.js';
import { SIWE_BEARER_AUTH_EXTENSION_URI } from '@vicoop-bridge/protocol';
import { managedDelivery } from '../../client/src/managed-files.js';
import { Client } from '../../client/src/client.js';
import { createCallerFileDelivery, CallerFileDeliveryConfig } from '../../client/src/caller-file-delivery.js';
import { issueSessionToken } from '../src/auth/caller-token.js';
import { createDb, ensureSchema } from '../src/db.js';
import { createHttpApp } from '../src/http.js';
import { Registry } from '../src/registry.js';
import { attachmentLifetime, ManagedFiles } from '../src/managed-files.js';
import { attachWsServer } from '../src/ws.js';
import { hashToken } from '../src/token.js';

assert.ok(process.env.DATABASE_URL, 'Set disposable DATABASE_URL');
const db = createDb(process.env.DATABASE_URL);
const store = AttachmentStore.configured(process.env);
assert.ok(store, 'Set disposable bucket and storage credentials');
const agent = 'files-' + randomUUID(), token = randomUUID();
const storage = new ManagedFiles(db, store);
const registry = new Registry(1500);
const app = createHttpApp({ db, registry, attachments: storage, publicUrl: 'http://localhost' });
const server = createServer();
attachWsServer(server, { registry, db, attachments: storage });
const principals = [0, 1].map(() => 'eth:0x' + randomBytes(20).toString('hex'));
const issued = [];
let worker: Client | undefined;
const networkFetch = globalThis.fetch;
const output = randomBytes(2 * 1024 * 1024);
const input = randomBytes(1024);
let delayPut = true, rejectPut = false, loseConfirmation = true;
let confirmationCount = 0, largestFrame = 0, queuedArtifactId: string | undefined;
try {
  await ensureSchema(db);
  await db`INSERT INTO agents (id,owner_principal,name,token_hash,allowed_callers)
    VALUES (${agent},${principals[0]},'file smoke',${hashToken(token)},${principals})`;
  for (const principalId of principals) issued.push(await issueSessionToken(db, { principalId, audience: 'caller', provider: 'siwe' }));
  const headers = (i: number) => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + issued[i].rawToken,
    'A2A-Extensions': SIWE_BEARER_AUTH_EXTENSION_URI });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  worker = new Client({ token, agentId: agent, serverUrl: 'ws://127.0.0.1:' + address.port, backendKind: 'echo', reconnectDelayMs: 30, reconnectJitterRatio: 0,
    backend: { name: 'file-smoke', async handle(task, emit, signal) {
      for (const p of task.message.parts) {
        if (p.kind !== 'file') continue;
        // Model a delayed worker whose dispatch URL expired in the queue.
        assert.equal((await networkFetch(p.file.uri!)).status, 200);
        const readInput = managedDelivery.getStore()!.readInput!;
        await assert.rejects(readInput(task.message.parts.length, signal));
        const index = task.message.parts.indexOf(p);
        const conn = registry.getAgent(agent)!;
        const revision = conn.ownerRevision;
        const download = storage.download.bind(storage);
        storage.download = async (...args) => {
          const url = await download(...args);
          conn.ownerRevision = (revision ?? 0) + 1;
          return url;
        };
        try { await assert.rejects(readInput(index, signal), 'discard a grant if ownership changes during signing'); }
        finally { conn.ownerRevision = revision; storage.download = download; }
        await delay(10_000);
        assert.equal((await networkFetch(p.file.uri!)).status, 403);
        attachmentLifetime.download = 300;
        const fresh = await readInput(index, signal);
        assert.deepEqual(Buffer.from(await (await networkFetch(fresh)).arrayBuffer()), input);
      }
      const local = createCallerFileDelivery('test', task.taskId, emit, signal,
        CallerFileDeliveryConfig.parse({ allowedRoots: ['/workspace/output'] }),
        async () => ({ exitCode: 0, stdout: JSON.stringify({ bytes: output.toString('base64') }), stderr: '' }));
      const started = performance.now();
      const receipt = await local.send({ path: '/workspace/output/test.bin' }, signal) as { queued: boolean; artifactId: string };
      assert.equal(receipt.queued, true);
      assert.ok(performance.now() - started < 20_000, 'helper deadline');
      queuedArtifactId = receipt.artifactId;
      emit({ type: 'task.complete', taskId: task.taskId, status: { state: 'completed' } });
    } } });
  worker.start();
  for (let i = 0; !registry.getAgent(agent) && i < 200; i++) await delay(25);
  function observeSocket() {
    const socket = registry.getAgent(agent)!.ws;
    socket.on('message', raw => { largestFrame = Math.max(largestFrame, Buffer.byteLength(String(raw))); });
    const send = socket.send.bind(socket);
    socket.send = function(raw, ...args) {
      const frame = JSON.parse(String(raw));
      if (frame.type === 'attachment.result' && frame.result && !frame.result.uploadUrl && !frame.result.downloadUrl) {
        confirmationCount++;
        if (loseConfirmation) { loseConfirmation = false; return; }
      }
      return send(raw, ...args);
    } as typeof socket.send;
  }
  observeSocket();
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'PUT') {
      if (rejectPut) return new Response(null, { status: 403 });
      if (delayPut) {
        delayPut = false;
        const oldSocket = registry.getAgent(agent)!.ws;
        oldSocket.close(1012);
        for (let i = 0; i < 200; i++) {
          const current = registry.getAgent(agent)?.ws;
          if (current && current !== oldSocket) break;
          await delay(10);
        }
        assert.notEqual(registry.getAgent(agent)!.ws, oldSocket);
        observeSocket();
        await delay(21_000);
      }
    }
    return networkFetch(url, init);
  };
  const route = '/agents/' + agent;
  const descriptor = { size: input.length, sha256: createHash('sha256').update(input).digest('hex'), mediaType: 'image/png' };
  const reserved = await app.request(route + '/attachments', { method: 'POST', headers: headers(0), body: JSON.stringify(descriptor) });
  assert.equal(reserved.status, 201, await reserved.clone().text());
  const { uri, uploadUrl, headers: putHeaders } = await reserved.json();
  assert.deepEqual(new URL(uploadUrl).searchParams.get('X-Amz-SignedHeaders')?.split(';').sort(),
    ['content-length', 'content-type', 'host', 'if-none-match', 'x-amz-checksum-sha256']);
  const wrongBytes = await networkFetch(uploadUrl, { method: 'PUT', headers: putHeaders, body: randomBytes(input.length) });
  assert.equal(wrongBytes.ok, false, 'store must validate the actual checksum');
  const wrongType = await networkFetch(uploadUrl, { method: 'PUT', headers: { ...putHeaders, 'content-type': 'text/plain' }, body: input });
  assert.equal(wrongType.status, 403, 'signed upload headers are immutable');
  assert.equal((await networkFetch(uploadUrl, { method: 'PUT', headers: putHeaders, body: input })).status, 200);
  assert.equal((await networkFetch(uploadUrl, { method: 'PUT', headers: putHeaders, body: input })).status, 412);
  const message = { messageId: randomUUID(), role: 'user', parts: [{ kind: 'file', file: { uri, mimeType: 'image/png' } }] };
  const rpc = async (v1: boolean, caller: number, method: string, params: unknown) => app.request(route + (v1 ? '/v1' : ''), {
    method: 'POST', headers: headers(caller), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  attachmentLifetime.download = 6;
  const events = (await (await rpc(false, 0, 'message/stream', { message })).text()).split('\n')
    .filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)).result);
  const artifacts = events.filter(e => e.artifact);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].artifact.artifactId, queuedArtifactId);
  assert.equal(events.at(-1).status.state, 'completed');
  assert.equal(confirmationCount, 2, 'lost confirmation retries the same object');
  const task = artifacts[0].taskId;
  async function verify(url: string) {
    assert.deepEqual(Buffer.from(await (await networkFetch(url)).arrayBuffer()), output);
  }
  await verify(artifacts[0].artifact.parts[0].file.uri);
  const [outputRow] = await db`SELECT id FROM bridge_private.attachments WHERE task_id=${task} AND execution_id IS NOT NULL`;
  const expiringUrl = store.download(outputRow.id, 6);
  await verify(expiringUrl);
  await delay(10_000);
  assert.equal((await networkFetch(expiringUrl)).status, 403);
  for (const v1 of [false, true]) {
    const get = await (await rpc(v1, 0, v1 ? 'GetTask' : 'tasks/get', { id: task })).json();
    const part = get.result.artifacts[0].parts[0];
    await verify(v1 ? part.url : part.file.uri);
    const denied = await (await rpc(v1, 1, v1 ? 'GetTask' : 'tasks/get', { id: task })).json();
    assert.ok(denied.error);
  }
  const denied = await (await rpc(false, 1, 'message/send', { message: { ...message, messageId: randomUUID() },
    configuration: { blocking: true } })).json();
  assert.equal(denied.result?.status?.state ?? 'failed', 'failed');
  assert.equal(denied.result?.artifacts?.length ?? 0, 0);
  const [row] = await db`SELECT task_json::text AS json FROM infra.a2a_tasks WHERE task_id=${task}`;
  assert.ok(row.json.includes(uri) && !row.json.includes('X-Amz-') && row.json.length < 16_384);
  assert.ok(largestFrame < 16_384);
  rejectPut = true;
  const failure = await (await rpc(false, 0, 'message/send', { message: { role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text: 'fail' }] },
    configuration: { blocking: true } })).json();
  assert.equal(failure.result.status.state, 'failed');
  assert.equal(failure.result.artifacts?.length ?? 0, 0);
  console.log({ bytes: output.length, largestFrame, taskJsonBytes: row.json.length, confirmationCount });
} finally {
  globalThis.fetch = networkFetch;
  worker?.stop();
  await new Promise(resolve => server.close(resolve));
  for (const row of await db`SELECT id FROM bridge_private.attachments WHERE agent=${agent}`) await store.remove(row.id);
  await db`DELETE FROM bridge_private.attachments WHERE agent=${agent}`;
  await db`DELETE FROM infra.a2a_tasks WHERE owner_agent=${agent}`;
  await db`DELETE FROM agents WHERE id=${agent}`;
  for (const session of issued) await db`DELETE FROM callers WHERE id=${session.callerId}`;
  await db.end();
}
