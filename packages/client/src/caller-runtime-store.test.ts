import { formatFederatedPrincipal } from '@vicoop-bridge/protocol';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  realpath,
  readFile,
  writeFile,
  stat,
  rm,
} from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { CallerRuntimeStore, scopeDigest } from './caller-runtime-store.js';
import { openCallerDatabase } from './caller-runtime-sqlite.js';

async function fixture(t: TestContext) {
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), 'caller-identity-')),
  );
  const store = new CallerRuntimeStore(directory, 'agent');
  t.after(async () => {
    await store.unlock();
    await rm(directory, { recursive: true, force: true });
  });
  const id = scopeDigest('agent', 'alice');
  const path = join(directory, 'state.sqlite');
  const jsonPath = join(directory, `${id}.json`);
  const manifestPath = join(directory, 'manifest.json');
  const record = {
    id,
    kind: 'claude',
    namespace: store.namespace,
    agentId: 'agent',
    principalId: 'alice',
  };
  return {
    directory,
    store,
    id,
    path,
    jsonPath,
    manifestPath,
    record,
    async sql(sql: string, ...args: (string | number | null)[]) {
      const db = await openCallerDatabase(path);
      try {
        return db.prepare(sql).all(...args);
      } finally {
        db.close();
      }
    },
    async execute(sql: string, ...args: (string | number | null)[]) {
      const db = await openCallerDatabase(path);
      try {
        db.prepare(sql).run(...args);
      } finally {
        db.close();
      }
    },
    async read() {
      const db = await openCallerDatabase(path);
      try {
        return db.prepare('SELECT * FROM scopes WHERE id = ?').get(id);
      } finally {
        db.close();
      }
    },
    async legacy(version = 3) {
      await writeFile(
        manifestPath,
        JSON.stringify({ version, agentId: 'agent', host: hostname() }),
      );
      const { id, kind, namespace } = record;
      await writeFile(
        jsonPath,
        JSON.stringify(
          version === 2 ? { id, kind, namespace } : { version: 3, ...record },
        ),
      );
    },
  };
}

test('SQLite identity persists privately across restart and identity-free reconciliation', async (t) => {
  const f = await fixture(t);
  await f.store.lock();
  assert.equal(await f.store.reserve(f.id, 'claude', 'alice'), true);
  assert.deepEqual(await f.read(), f.record);
  assert.equal((await stat(f.path)).mode & 0o777, 0o600);
  assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
  assert.equal(
    (await readFile(f.path)).subarray(0, 16).toString(),
    'SQLite format 3\0',
  );
  assert.deepEqual(await f.sql('PRAGMA user_version'), [{ user_version: 4 }]);
  await assert.rejects(readFile(f.jsonPath), { code: 'ENOENT' });
  await f.store.unlock();
  await f.store.lock();
  assert.equal(await f.store.reserve(f.id, 'claude'), false);
  assert.deepEqual(await f.read(), f.record);
  await assert.rejects(
    f.store.reserve(f.id, 'claude', 'bob'),
    /identity mismatch/,
  );
  await assert.rejects(
    f.store.reserve(f.id, 'codex', 'alice'),
    /identity mismatch/,
  );
  assert.deepEqual(await f.read(), f.record);
});

test('legacy hash-only records migrate without guessing identity, then accept a validated mapping', async (t) => {
  const f = await fixture(t);
  await f.legacy(2);
  await f.store.lock();
  assert.deepEqual(await f.read(), { ...f.record, principalId: null });
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).version, 4);
  await f.store.reserve(f.id, 'claude');
  await f.store.unlock();
  await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice');
  assert.deepEqual(await f.read(), f.record);
});

test('v3 JSON identities and mixed legacy records migrate together', async (t) => {
  const f = await fixture(t);
  await f.legacy();
  const bob = scopeDigest('agent', 'bob');
  await writeFile(
    join(f.directory, `${bob}.json`),
    JSON.stringify({ id: bob, kind: 'claude', namespace: f.store.namespace }),
  );
  await f.store.lock();
  assert.deepEqual(await f.read(), f.record);
  assert.deepEqual(await f.store.scopes(), [f.id, bob].sort());
  assert.deepEqual(
    await f.sql('SELECT principalId FROM scopes WHERE id = ?', bob),
    [{ principalId: null }],
  );
});

test('invalid identity is rejected before insertion and writes require exclusive ownership', async (t) => {
  const f = await fixture(t);
  await f.store.lock();
  await assert.rejects(
    f.store.reserve(f.id, 'claude', 'bob'),
    /identity mismatch/,
  );
  await assert.rejects(
    f.store.reserve(f.id, 'claude', ''),
    /identity mismatch/,
  );
  assert.equal((await f.read()) ?? null, null);
  await f.store.unlock();
  await assert.rejects(
    f.store.reserve(f.id, 'claude', 'alice'),
    /exclusive ownership/,
  );
  await assert.rejects(f.store.forget(f.id), /exclusive ownership/);
});

test('invalid JSON aborts the entire import and preserves sources for retry', async (t) => {
  const f = await fixture(t);
  await f.legacy();
  const bob = scopeDigest('agent', 'bob');
  const badPath = join(f.directory, `${bob}.json`);
  await writeFile(
    badPath,
    JSON.stringify({ version: 3, ...f.record, id: bob }),
  );
  const original = await readFile(f.jsonPath, 'utf8');
  await assert.rejects(f.store.lock(), /identity mismatch/);
  assert.deepEqual(await f.sql('PRAGMA user_version'), [{ user_version: 0 }]);
  assert.deepEqual(
    await f.sql("SELECT name FROM sqlite_master WHERE type = 'table'"),
    [],
  );
  assert.equal(await readFile(f.jsonPath, 'utf8'), original);
  await rm(badPath);
  await f.store.lock();
  assert.deepEqual(await f.read(), f.record);
});

test('corrupt, mismatched or unsupported JSON records are not imported', async (t) => {
  for (const changes of [
    { version: 4 },
    { agentId: 'other' },
    { principalId: 'bob' },
    { namespace: 'other' },
    { id: scopeDigest('agent', 'bob') },
    { token: 'unexpected' },
  ]) {
    const f = await fixture(t);
    await f.legacy();
    const content = JSON.stringify({ version: 3, ...f.record, ...changes });
    await writeFile(f.jsonPath, content);
    await assert.rejects(f.store.lock());
    assert.equal(await readFile(f.jsonPath, 'utf8'), content);
  }
});

test('interruption before database creation resumes JSON migration', async (t) => {
  const f = await fixture(t);
  await f.legacy();
  await writeFile(
    f.manifestPath,
    JSON.stringify({
      version: 4,
      agentId: 'agent',
      host: hostname(),
      migration: 'json',
    }),
  );
  await f.store.lock();
  assert.deepEqual(await f.read(), f.record);
});

test('interruption after commit never reimports stale JSON or resurrects deleted scopes', async (t) => {
  const f = await fixture(t);
  await f.legacy();
  await f.store.lock();
  await f.store.forget(f.id);
  await assert.rejects(readFile(f.jsonPath), { code: 'ENOENT' });
  // Simulate a backup left behind by interruption after the SQL delete.
  await writeFile(f.jsonPath, JSON.stringify({ version: 3, ...f.record }));
  await f.store.unlock();
  await writeFile(
    f.manifestPath,
    JSON.stringify({
      version: 4,
      agentId: 'agent',
      host: hostname(),
      migration: 'json',
    }),
  );
  await f.store.lock();
  assert.deepEqual(await f.store.scopes(), []);
  await f.store.unlock();
  await f.store.lock();
  assert.deepEqual(await f.store.scopes(), []);
});

test('missing committed database is not silently recreated from stale JSON', async (t) => {
  const f = await fixture(t);
  await f.legacy();
  await f.store.lock();
  await f.store.unlock();
  await rm(f.path);
  await assert.rejects(f.store.lock(), /incomplete/);
});

test('unsupported manifest and database versions fail closed', async (t) => {
  const f = await fixture(t);
  await writeFile(
    f.manifestPath,
    JSON.stringify({ version: 5, agentId: 'agent', host: hostname() }),
  );
  await assert.rejects(f.store.lock(), /incompatible/);
  await rm(f.manifestPath);
  await f.store.lock();
  await f.store.unlock();
  await f.execute('PRAGMA user_version = 5');
  await assert.rejects(f.store.lock(), /incompatible/);
});

test('database identity tampering is rejected on restart and reserve', async (t) => {
  const f = await fixture(t);
  await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice');
  await f.execute('UPDATE scopes SET principalId = ?', 'bob');
  await assert.rejects(
    f.store.reserve(f.id, 'claude', 'alice'),
    /identity mismatch/,
  );
  await f.store.unlock();
  await assert.rejects(f.store.lock(), /identity mismatch/);
});

test('ownership conflict cannot close or modify the active store', async (t) => {
  const f = await fixture(t);
  await f.store.lock();
  await assert.rejects(f.store.lock(), /live owner/);
  const other = new CallerRuntimeStore(f.directory, 'agent');
  await assert.rejects(other.lock(), /live owner/);
  await f.store.reserve(f.id, 'claude', 'alice');
  assert.deepEqual(await f.read(), f.record);
});

test('allocation completion survives restart and is forgotten with scope identity', async (t) => {
  const f = await fixture(t);
  await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice');
  assert.equal(await f.store.allocationComplete(f.id), false);
  await f.store.markAllocationComplete(f.id);
  await f.store.unlock();
  await f.store.lock();
  assert.equal(await f.store.allocationComplete(f.id), true);
  await f.store.forget(f.id);
  await f.store.reserve(f.id, 'claude', 'alice');
  assert.equal(await f.store.allocationComplete(f.id), false);
});

test('reservation preflight evidence is durable and cleared only on confirmation or removal', async (t) => {
  const f = await fixture(t);
  await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice', true);
  await f.store.unlock();
  await f.store.lock();
  assert.equal(await f.store.reservationPending(f.id), true);
  await f.store.confirmReservation(f.id);
  assert.equal(await f.store.reservationPending(f.id), false);
  await f.store.forget(f.id);
  await f.store.reserve(f.id, 'claude', 'alice', true);
  await f.store.forget(f.id);
  assert.equal(await f.store.reservationPending(f.id), false);
});

test('principal lookup exposes exact identities without adopting legacy records', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.store.records(), /exclusive ownership/);
  await f.store.lock();
  await f.store.reserve(f.id, 'claude');
  assert.equal(await f.store.findPrincipal('alice'), undefined);
  assert.equal((await f.store.records())[0].principalId, null);
  await f.store.reserve(f.id, 'claude', 'alice');
  assert.equal((await f.store.findPrincipal('alice'))?.id, f.id);
  assert.equal(await f.store.findPrincipal('Alice'), undefined);
  assert.equal(await f.store.findPrincipal('bob'), undefined);
  await assert.rejects(f.store.findPrincipal(''), /principal ID/);
  await f.store.forget(f.id);
  assert.equal(await f.store.findPrincipal('alice'), undefined);
});

test('preparation state persists across reopen and is deleted with scope', async t => {
  const f = await fixture(t);
  await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice');
  assert.equal(await f.store.preparation(f.id), undefined);
  await f.store.setPreparation(f.id, 'v1', false);
  await f.store.unlock();
  await f.store.lock();
  assert.deepEqual(await f.store.preparation(f.id), { version: 'v1', ready: false });
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).version, 6);
  await f.store.setPreparation(f.id, 'v1', true);
  await f.store.unlock();
  await f.store.lock();
  assert.deepEqual(await f.store.preparation(f.id), { version: 'v1', ready: true });
  await f.store.forget(f.id);
  assert.equal(await f.store.preparation(f.id), undefined);
});

test('unallocated pending preparation is visible and explicitly cancellable', async t => {
  const f = await fixture(t);
  await f.store.lock();
  await f.store.setPrincipalPreparation('alice', 'v1');
  assert.deepEqual(await f.store.preparations(), [{ id: f.id, version: 'v1', ready: false }]);
  await f.store.cancelUnallocatedPreparation(f.id);
  assert.deepEqual(await f.store.preparations(), []);
  await f.store.setPrincipalPreparation('alice', 'v1');
  await f.store.reserve(f.id, 'claude', 'alice');
  await assert.rejects(f.store.cancelUnallocatedPreparation(f.id), /allocated scope/);
});

test('federated preparation and reservation survive reopening with stable canonical identity and block old manifests', async (t) => {
  const f = await fixture(t);
  const key = formatFederatedPrincipal({ issuer: 'did:web:connector.example', method: 'slack', subject: 'slack:T/U' })!;
  await f.store.lock();
  const id = await f.store.setPrincipalPreparation(key, 'v1');
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).version, 7);
  await f.store.reserve(id, 'claude', key);
  await f.store.setPreparation(id, 'v1', true);
  await f.store.setPrincipalPreparation('apikey:direct', 'v1');
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).version, 7, 'direct writes must not downgrade the manifest');
  await f.store.unlock();
  await f.store.lock();
  assert.equal((await f.store.findPrincipal(key))?.id, id);
  assert.deepEqual(await f.store.preparation(id), { version: 'v1', ready: true });
  assert.equal(await f.store.findPrincipal('slack:T/U'), undefined);
});

test('failed federated marker write cannot be bypassed by retry in the same process', async t => {
  const f = await fixture(t); await f.store.lock();
  const key = formatFederatedPrincipal({ issuer: 'did:web:example', method: 'slack', subject: 'slack:T/U' })!;
  const store = f.store as unknown as { atomicWrite(path: string, value: unknown): Promise<void> };
  const write = store.atomicWrite.bind(store); let attempts = 0;
  store.atomicWrite = async (path, value) => { if (path === f.manifestPath && attempts++ === 0) throw new Error('injected manifest failure'); await write(path, value); };
  await assert.rejects(f.store.reserve(scopeDigest('agent', key), 'claude', key), /injected/);
  assert.equal(await f.store.findPrincipal(key), undefined);
  await f.store.reserve(scopeDigest('agent', key), 'claude', key);
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).version, 7);
});

test('overlapping storage and federated markers cannot downgrade the manifest', async t => {
  const f = await fixture(t); await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice');
  const key = formatFederatedPrincipal({ issuer: 'did:web:example', method: 'slack', subject: 'slack:T/U' })!;
  const store = f.store as unknown as { atomicWrite(path: string, value: unknown): Promise<void> };
  const write = store.atomicWrite.bind(store);
  let release!: () => void; let started!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  store.atomicWrite = async (path, value) => {
    if (path === f.manifestPath && (value as { version: number }).version === 5) { started(); await blocked; }
    await write(path, value);
  };
  const direct = f.store.recordFixedStorage(f.id, 'fixture'); await entered;
  const federated = f.store.reserve(scopeDigest('agent', key), 'claude', key);
  release(); await Promise.all([direct, federated]);
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).version, 7);
});

test('idle lifecycle inspection survives ownership transfer without changing retained resources', async t => {
  const f = await fixture(t);
  await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice');
  await f.store.markAllocationComplete(f.id);
  await f.store.recordFixedStorage(f.id, '{"reservation":"unchanged"}');
  await f.store.setPreparation(f.id, 'v1', true);
  const lastIdleStop = { at: new Date().toISOString(), reason: 'idle-timeout' as const, outcome: 'stopped' as const };
  await f.store.recordLifecycle(f.id, { lastIdleStop });
  await f.store.unlock();
  await f.store.lock();
  const lastResume = { at: new Date().toISOString(), outcome: 'conversation-reset' as const };
  await f.store.recordLifecycle(f.id, { lastResume });
  assert.deepEqual(await f.store.lifecycle(f.id), { lastIdleStop, lastResume });
  assert.deepEqual(await f.store.scopes(), [f.id]);
  assert.equal((await f.store.findPrincipal('alice'))?.id, f.id);
  assert.equal(await f.store.fixedStorage(f.id), '{"reservation":"unchanged"}');
  assert.deepEqual(await f.store.preparation(f.id), { version: 'v1', ready: true });
  assert.equal(await f.store.allocationComplete(f.id), true);
  await f.store.forget(f.id);
  assert.deepEqual(await f.store.lifecycle(f.id), {});
});

test('retained context keys and limits survive restart, block older clients, and delete with their scope', async t => {
  const f = await fixture(t);
  await f.store.lock();
  await f.store.reserve(f.id, 'claude', 'alice');
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  await f.store.reserveContext(f.id, a, 1);
  assert.equal(await f.store.contextReady(f.id, a), false);
  await f.store.markContextReady(f.id, a);
  await f.store.reserveContext(f.id, a, 1);
  await assert.rejects(f.store.reserveContext(f.id, b, 1), /context capacity/);
  await assert.rejects(f.store.reserveContext(f.id, '../escape', 2));
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).version, 8);
  await f.store.unlock();
  await f.store.lock();
  assert.deepEqual(await f.store.contexts(f.id), [a]);
  assert.equal(await f.store.contextReady(f.id, a), true);
  await assert.rejects(f.store.reserveContext(f.id, b, 1), /context capacity/);
  await f.store.reserveContext(f.id, b, 2);
  assert.deepEqual(await f.store.contexts(f.id), [a, b]);
  await f.store.forget(f.id);
  assert.deepEqual(await f.store.contexts(f.id), []);
});

test('legacy callers start with a full idle interval; activity, delivery holds and reset notices survive restart', async t => {
  const f = await fixture(t);
  await f.legacy(2);
  await f.store.lock();
  const before = Date.now();
  await f.store.enableRetentionTracking();
  const used = f.store.lastUsed(f.id)!;
  assert.ok(used >= before);
  assert.equal(f.store.removable(f.id), false);
  await f.store.markAllocationComplete(f.id);
  assert.equal(f.store.removable(f.id), true);
  await f.store.setPreparation(f.id, 'pending', false);
  assert.equal(f.store.removable(f.id), false);
  await f.store.setPreparation(f.id, 'ready', true);
  const first = f.store.holdFileDelivery(f.id, 'execution');
  const second = f.store.holdFileDelivery(f.id, 'execution');
  await f.store.unlock();
  await f.store.lock();
  await f.store.enableRetentionTracking();
  assert.equal(f.store.lastUsed(f.id), used);
  f.store.confirmStoredOutput(f.id, 'execution', first);
  assert.equal(f.store.removable(f.id), false);
  f.store.confirmStoredOutput(f.id, 'execution', second);
  assert.equal(f.store.removable(f.id), true);
  await f.store.beginRemoval(f.id, 'operator');
  assert.equal(f.store.removable(f.id), false);
  await f.store.forget(f.id);
  await f.store.unlock();
  await f.store.lock();
  assert.equal(f.store.workspaceReset(f.id), true);
  assert.equal(f.store.lastUsed(f.id), null);
  const reset = f.store.resetReceipt(f.id);
  f.store.confirmStoredOutput(f.id, 'earlier', first);
  assert.equal(f.store.workspaceReset(f.id), true);
  f.store.confirmStoredOutput(f.id, 'return', reset);
  assert.equal(f.store.workspaceReset(f.id), false);
});
