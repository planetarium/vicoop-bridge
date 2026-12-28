import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CallerArchives } from './caller-archives.js';
import { CallerRuntimeConfig } from './caller-runtime-config.js';
import { CallerRuntimeStore, scopeDigest } from './caller-runtime-store.js';
import type { CallerStorage } from './caller-storage.js';

test('verified archive is the only generation eligible for restore, expiry or collection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'caller-archives-'));
  const image = 'sha256:' + 'a'.repeat(64);
  const opts = CallerRuntimeConfig.parse({ image, stateDirectory: dir, retention: { archive: { enabled: true, maxStorageMiB: 1 } },
    fixedImageStorage: { image, poolVolume: 'pool', capacityMiB: 1024, reserveMiB: 64, reservationBoundary: 'docker-filesystem' } });
  const store = new CallerRuntimeStore(dir, 'agent');
  await store.lock();
  t.after(async () => { await store.unlock(); await rm(dir, { recursive: true, force: true }); });
  const id = scopeDigest('agent', 'alice');
  const context = 'b'.repeat(64);
  const bytes = Buffer.alloc(1048576, 'x');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const record = { uuid: randomUUID(), size: bytes.length, pool: 'pool' };
  let fail: 'space' | 'checksum' | undefined;
  const storage = { record: async () => record, async manage(action: string, scope: string, _signal: unknown, a: { path: string }) {
    assert.equal(scope, id);
    if (action === 'restore') { assert.deepEqual(await readFile(a.path), bytes); return; }
    await writeFile(a.path, bytes);
    if (fail === 'space') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return fail === 'checksum' ? '0'.repeat(64) : digest;
  } } as unknown as CallerStorage;
  const archives = new CallerArchives(store, storage, opts);
  const save = async (reason: 'expired' | 'capacity') => archives.save(await archives.prepareSave(id), reason);
  await archives.initialize();
  await store.reserve(id, 'claude', 'alice');
  await store.markAllocationComplete(id);
  await store.reserveContext(id, context, 2);
  await store.markContextReady(id, context);
  await store.setPreparation(id, 'v1', true);
  await writeFile(join(dir, 'archives', 'operator-file'), 'x');
  await assert.rejects(save('capacity'), /quota/);
  await rm(join(dir, 'archives', 'operator-file'));
  const track = store.trackArchiveFile;
  store.trackArchiveFile = async () => { throw new Error('injected journal disk full'); };
  try { await assert.rejects(save('expired'), /injected journal disk full/); }
  finally { store.trackArchiveFile = track; }
  await archives.collect();
  assert.deepEqual(await readdir(join(dir, 'archives')), []);
  for (fail of ['space', 'checksum'] as const) {
    await assert.rejects(save('expired'), /disk full|checksum/);
    assert.equal(store.removal(id), undefined);
    assert.equal(store.archive(id), undefined);
    assert.equal(store.removable(id), true);
  }
  fail = undefined;
  const binding = { nativeId: randomUUID(), identity: 'a'.repeat(64) };
  await store.configureConversations(true, 'context');
  store.setConversation(id, context, 'context', binding);
  await save('expired');
  const a = store.archive(id)!;
  assert.equal(store.removal(id), 'expired');
  assert.equal((await stat(join(dir, 'archives', a.generation + '.img'))).mode & 0o777, 0o600);
  assert.deepEqual(a.contexts, [context]);
  store.expireArchive(id, a.expires + 1);
  assert.deepEqual(store.archive(id), a, 'a removal in progress pins its recovery copy');
  await store.forget(id);
  await store.unlock();
  await store.lock();
  assert.deepEqual(store.archive(id), a);
  assert.equal(store.archive(scopeDigest('agent', 'bob')), undefined);
  await store.reserve(id, 'claude', 'alice');
  store.expireArchive(id, a.expires + 1);
  assert.deepEqual(store.archive(id), a, 'a restore in progress pins its recovery copy');
  await archives.restore(a);
  store.completeRestore(a);
  assert.deepEqual(store.restoredConversation(id, context, 'context'), binding);
  assert.equal(store.restoredConversation(id, context, 'shared'), undefined);
  assert.equal(store.restoredConversation(scopeDigest('agent', 'bob'), context, 'context'), undefined);
  assert.equal(store.archive(id), undefined);
  assert.equal(store.workspaceReset(id), false);
  assert.equal(await store.contextReady(id, context), true);
  assert.deepEqual(await store.preparation(id), { version: 'v1', ready: true });
  const { receipt } = store.restoreReceipt(id)!;
  assert.equal(store.restoreReceipt(id, context)?.workspaceRestored, true);
  assert.equal(store.restoreReceipt(id, 'c'.repeat(64))?.workspaceRestored, false);
  store.confirmStoredOutput(id, 'execution', randomUUID());
  assert.equal(store.restoreReceipt(id)?.receipt, receipt);
  store.confirmStoredOutput(id, 'execution', receipt);
  assert.equal(store.restoreReceipt(id), undefined);
  const firstAttempt = store.claimConversationNotice(id, context, true, true)!;
  const retry = store.claimConversationNotice(id, context, true, true)!;
  assert.notEqual(retry.receipt, firstAttempt.receipt);
  store.confirmStoredOutput(id, 'prior-turn', firstAttempt.receipt);
  assert.equal(store.restoreReceipt(id, context, context)?.receipt, retry.receipt);
  store.confirmStoredOutput(id, 'retry', retry.receipt);
  assert.equal(store.restoreReceipt(id, context, context), undefined);
  await archives.collect();
  assert.deepEqual(await readdir(join(dir, 'archives')), []);
  store.resetConversations(id);
  assert.equal(store.restoredConversation(id, context, 'context'), undefined);
  await save('capacity');
  const next = store.archive(id)!;
  assert.notEqual(next.generation, a.generation);
  assert.equal(next.conversations?.[0].binding, null);
  assert.throws(() => store.completeRestore(a), /generation changed/);
  await store.forget(id);
  store.expireArchive(id, next.expires);
  await archives.collect();
  assert.equal(store.workspaceReset(id), true);
  assert.deepEqual(await readdir(join(dir, 'archives')), []);
  await store.reserve(id, 'claude', 'alice');
  await store.markAllocationComplete(id);
  await save('capacity');
  await store.forget(id);
  store.retireDormantArchive(id);
  await store.unlock();
  await store.lock();
  await assert.rejects(store.reserve(id, 'claude', 'alice'), /purge/);
  const audit: unknown[][] = [], warn = console.warn;
  try {
    console.warn = (...args) => { audit.push(args); };
    await archives.collect();
  } finally { console.warn = warn; }
  assert.deepEqual(audit, [['Caller scope removal:', JSON.stringify({ scope: id, reason: 'operator', resources: 'absent', archived: true })]]);
  assert.equal(store.purgePending(id), false);
  assert.deepEqual(await readdir(join(dir, 'archives')), []);
});

test('legacy and unusable session records restore workspace registrations without a native binding', async t => {
  const { openCallerDatabase } = await import('./caller-runtime-sqlite.js');
  const dir = await mkdtemp(join(tmpdir(), 'caller-legacy-archive-'));
  const store = new CallerRuntimeStore(dir, 'agent');
  await store.lock();
  t.after(async () => { await store.unlock(); await rm(dir, { recursive: true, force: true }); });
  const id = scopeDigest('agent', 'alice'), context = 'd'.repeat(64);
  for (const conversations of [undefined, [{ context, layout: 'context', binding: { nativeId: '../invalid', identity: '0'.repeat(64) } }]]) {
    const record = { id, principalId: 'alice', kind: 'claude', namespace: store.namespace, generation: randomUUID(),
      uuid: randomUUID(), pool: 'pool', bytes: 1048576, digest: 'a'.repeat(64), expires: Date.now() + 60000,
      contexts: [context], conversations };
    const db = await openCallerDatabase(join(dir, 'state.sqlite'));
    try { db.prepare('INSERT INTO scope_archives VALUES (?,?)').run(id, JSON.stringify(record)); } finally { db.close(); }
    await store.reserve(id, 'claude', 'alice');
    store.completeRestore(store.archive(id)!);
    assert.equal(await store.contextReady(id, context), true);
    assert.equal(store.restoredConversation(id, context, 'context'), undefined);
    assert.equal(store.restoreReceipt(id, context, context)?.workspaceRestored, true);
    await store.forget(id);
  }
});
