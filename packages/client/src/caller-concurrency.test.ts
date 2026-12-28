import { CallerDockerError } from './caller-runtime-diagnostics.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CallerScopedBackend, type CallerWorker } from './caller-scoped-backend.js';
import { CallerRuntimeConfig } from './caller-runtime-config.js';
import { scopeDigest } from './caller-runtime-store.js';
import type { DockerCallerRuntimePool } from './caller-runtime-docker.js';
import type { TaskAssignFrame, UpFrame } from '@vicoop-bridge/protocol';
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function gate() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function task(taskId: string, contextId = taskId, principalId = 'alice'): TaskAssignFrame {
  return { type: 'task.assign', taskId, contextId, executionId: `exec-${taskId}`,
    executionScope: { policy: 'direct-principal-v1', agentId: 'agent', principalId, id: scopeDigest('agent', principalId) },
    caller: { version: 2, principal: { id: principalId }, attestations: [] },
    message: { role: 'user', messageId: taskId, parts: [{ kind: 'text', text: taskId }] } } as TaskAssignFrame;
}
function fixture(kind: 'claude' | 'codex', overrides = {}, beforeFactory?: () => Promise<void>) {
  const started: string[] = [], stopped: string[] = [], closed: string[] = [];
  const gates = new Map<string, ReturnType<typeof gate>>();
  const cleanup = new Map<string, ReturnType<typeof gate>>();
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: '/fixture',
    fixedImageStorage: { image: `sha256:${'b'.repeat(64)}`, poolVolume: 'pool', capacityMiB: 4096, reserveMiB: 64, reservationBoundary: 'docker-filesystem' },
    concurrency: { perCaller: 2, global: 2 }, ...overrides });
  const pool = { kind, options, store: { touch() {}, restoreReceipt: () => undefined, workspaceReset: () => false }, initialize: async () => [], close: async () => {},
    acquireContext: async (id: string, context: string, _signal: AbortSignal, _principal: string, retained: () => void) => {
      retained(); return { id, context, name: context, recovered: false };
    },
    stopContext: async (_id: string, context: string) => { stopped.push(context); },
  } as unknown as DockerCallerRuntimePool;
  const backend = new CallerScopedBackend('agent', pool, async container => {
    if (beforeFactory) await beforeFactory();
    let current: string | undefined;
    const worker: CallerWorker = { backend: { name: kind, async handle(t, emit) {
      current = t.taskId;
      started.push(t.taskId);
      await gates.get(t.taskId)?.promise;
      emit({ type: 'task.complete', taskId: t.taskId, status: { state: 'completed', timestamp: '' } });
    } }, close: () => { closed.push(container.context!); }, healthy: () => true,
    settle: async () => { if (current) await cleanup.get(current)?.promise; } };
    return worker;
  });
  const run = (t: TaskAssignFrame, signal = new AbortController().signal) => {
    const frames: UpFrame[] = [];
    return { frames, done: backend.handle(t, frame => frames.push(frame), signal) };
  };
  const hold = (id: string) => { const g = gate(); gates.set(id, g); return g; };
  return { backend, pool, started, stopped, closed, cleanup, run, hold };
}
for (const kind of ['claude', 'codex'] as const) {
  test(`${kind}: independent contexts overlap, same-context ordering and cleanup own the lease`, async () => {
    const f = fixture(kind);
    const a = f.hold('A1'), b = f.hold('B1'), cleanup = gate();
    f.cleanup.set('A1', cleanup);
    const a1 = f.run(task('A1', 'A')), a2 = f.run(task('A2', 'A')), b1 = f.run(task('B1', 'B'));
    await tick();
    assert.deepEqual(f.started, ['A1', 'B1']);
    a.resolve();
    await tick();
    assert.deepEqual(f.started, ['A1', 'B1']);
    assert.equal(a1.frames.some(frame => frame.type === 'task.complete'), false);
    cleanup.resolve();
    await a1.done;
    await a2.done;
    assert.deepEqual(f.started, ['A1', 'B1', 'A2']);
    b.resolve(); await b1.done;
    assert.equal(f.closed.length, 0);
    await f.backend.close();
  });
  test(`${kind}: canceling a running context leaves its sibling running and suppresses late frames`, async () => {
    const f = fixture(kind), controller = new AbortController();
    const a = f.hold('A'), b = f.hold('B');
    const a1 = f.run(task('A'), controller.signal), b1 = f.run(task('B'));
    await tick();
    controller.abort(); await a1.done;
    assert.equal(f.closed.length, 1);
    assert.equal(f.stopped.length, 1);
    assert.equal(b1.frames.some(frame => frame.type === 'task.fail'), false);
    b.resolve(); await b1.done;
    a.resolve(); await tick();
    assert.equal(a1.frames.filter(frame => frame.type === 'task.complete').length, 0);
    assert.equal(b1.frames.at(-1)?.type, 'task.complete');
    await f.backend.close();
  });
  test(`${kind}: queue timeout does not run or cancel either active context`, async () => {
    const f = fixture(kind);
    // Shorten only the test clock after schema validation.
    f.pool.options.concurrency!.queueTimeoutMs = 10;
    const a = f.hold('A'), b = f.hold('B');
    const runs = [f.run(task('A')), f.run(task('B'))];
    const queued = f.run(task('C'));
    await queued.done;
    assert.equal((queued.frames.at(-1) as any).error.code, 'runtime_queue_timeout');
    assert.deepEqual(f.started, ['A', 'B']);
    assert.equal(f.stopped.length, 0);
    a.resolve(); b.resolve(); await Promise.all(runs.map(run => run.done));
    await f.backend.close();
  });
}

test('concurrency requires enforced storage and sizes file replay retention by global slots', () => {
  const config = { image: `sha256:${'a'.repeat(64)}`, stateDirectory: '/fixture', concurrency: {} };
  assert.throws(() => CallerRuntimeConfig.parse(config), /requires fixedImageStorage/);
  const f = fixture('claude', { maxScopes: 32, concurrency: { global: 2 }, fileDelivery: { allowedRoots: ['/workspace/output'] } });
  assert.equal(f.pool.options.concurrency!.global, 2);
});

for (const kind of ['claude', 'codex'] as const) {
  test(`${kind}: unconfirmed cleanup quarantines the context and keeps its global slot charged`, async () => {
    const f = fixture(kind), a = f.hold('A'), b = f.hold('B');
    let first: string | undefined;
    f.pool.stopContext = async (_id, context) => {
      first ??= context;
      if (context === first) throw Error('Docker unavailable');
      f.stopped.push(context);
    };
    const runs = [f.run(task('A')), f.run(task('B'))];
    await tick();
    a.resolve(); await runs[0].done;
    assert.equal((runs[0].frames.at(-1) as any).error.code, 'runtime_quarantined');
    const same = f.run(task('retry', 'A')); await same.done;
    assert.equal((same.frames.at(-1) as any).error.code, 'runtime_quarantined');
    const controller = new AbortController();
    const queued = f.run(task('C'), controller.signal);
    await tick();
    assert.deepEqual(f.started, ['A', 'B']);
    b.resolve(); await runs[1].done;
    await queued.done;
    assert.deepEqual(f.started, ['A', 'B', 'C']);
    assert.equal(runs[1].frames.at(-1)?.type, 'task.complete');
    await f.backend.close();
  });
}

for (const kind of ['claude', 'codex'] as const) {
  test(`${kind}: an execution timeout resets only that context`, async () => {
    const f = fixture(kind);
    f.pool.options.taskTimeoutMs = 15;
    const held = f.hold('A');
    const a = f.run(task('A')), b = f.run(task('B'));
    await b.done;
    assert.equal(b.frames.at(-1)?.type, 'task.complete');
    await a.done;
    assert.equal((a.frames.at(-1) as any).error.code, 'runtime_timeout');
    assert.equal(f.closed.length, 1);
    held.resolve(); await tick();
    const next = f.run(task('next', 'B')); await next.done;
    assert.equal(next.frames.at(-1)?.type, 'task.complete');
    await f.backend.close();
  });
}

for (const kind of ['claude', 'codex'] as const) {
  test(`${kind}: legacy idle timeout cannot reclaim running, queued or settling context work`, async () => {
    const f = fixture(kind, { idleTimeoutMs: 1 });
    const a = f.hold('A'), b = f.hold('B'), cleanup = gate();
    f.cleanup.set('A', cleanup);
    const runs = [f.run(task('A')), f.run(task('B')), f.run(task('C'))];
    await tick();
    a.resolve();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(f.started, ['A', 'B']);
    assert.equal(f.stopped.length, 0);
    assert.equal(f.closed.length, 0);
    cleanup.resolve();
    await runs[0].done;
    await runs[2].done;
    assert.deepEqual(f.started, ['A', 'B', 'C']);
    assert.equal(f.closed.length, 0);
    b.resolve(); await runs[1].done;
    await f.backend.close();
  });
}

test('context allocation logs safe network diagnostics and releases the slot for another caller', async t => {
  const f = fixture('codex');
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  const acquire = f.pool.acquireContext.bind(f.pool);
  f.pool.acquireContext = async (id, context, signal, principal, reserved) => {
    if (principal !== 'alice') return acquire(id, context, signal, principal, reserved);
    reserved();
    throw new CallerDockerError('network create', 80, {
      exitCode: 1, stdout: 'PRIVATE', stderr: 'all predefined address pools have been fully subnetted PRIVATE',
    });
  };
  const failed = f.run(task('failed'));
  await failed.done;
  assert.equal((failed.frames.at(-1) as any).error.code, 'runtime_failed');
  assert.ok(!JSON.stringify(failed.frames).includes('docker_address_pool'));
  assert.ok(JSON.stringify(logs).includes('docker_address_pool_exhausted'));
  assert.ok(!JSON.stringify(logs).includes('PRIVATE'));
  const other = f.run(task('other', 'other', 'bob'));
  await other.done;
  assert.equal(other.frames.at(-1)?.type, 'task.complete');
  await f.backend.close();
});

test('a saturated execution scheduler cannot evict an idle workspace for a rejected request', async () => {
  const f = fixture('codex', { maxScopes: 2, queueLimit: 0, concurrency: { global: 1 },
    retention: { evictWhenFull: true, minIdleMs: 0 } });
  Object.assign(f.pool.store, { preparation: async () => undefined,
    removable: () => true, lastUsed: () => 0 });
  await f.run(task('one')).done;
  const hold = f.hold('two');
  const running = f.run(task('two', 'ctx', 'bob'));
  await tick();
  const rejected = f.run(task('three', 'ctx', 'carol'));
  await rejected.done;
  assert.match(JSON.stringify(rejected.frames), /runtime_capacity/);
  hold.resolve();
  await running.done;
  await f.backend.close();
});

test('full with no eligible scope returns retained capacity immediately even with a busy scheduler', async () => {
  const f = fixture('codex', { maxScopes: 1, concurrency: { global: 1, queueTimeoutMs: 1000 },
    retention: { evictWhenFull: true, minIdleMs: 0 } });
  Object.assign(f.pool.store, { preparation: async () => undefined });
  const hold = f.hold('active');
  const running = f.run(task('active'));
  await tick();
  const denied = f.run(task('new', 'other', 'bob'));
  await denied.done;
  assert.match(JSON.stringify(denied.frames), /runtime_capacity/);
  hold.resolve();
  await running.done;
  await f.backend.close();
});

test('cached context workers repeat a reset until a stored-output receipt clears it', async () => {
  const f = fixture('codex');
  let reset = true;
  Object.assign(f.pool.store, { workspaceReset: () => reset, resetReceipt: () => 'cbd7d219-bf92-432d-83db-559630fd4872' });
  for (const key of ['first', 'again', 'confirmed']) {
    if (key === 'confirmed') reset = false;
    const turn = f.run(task(key, 'context'));
    await turn.done;
    assert.equal(turn.frames.some(frame => frame.type === 'task.status' && frame.callerOutputId), reset);
  }
  await f.backend.close();
});

test('a returning caller spends one queue deadline across removal and scheduler waits', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const f = fixture('codex', { maxScopes: 2, concurrency: { global: 1, queueTimeoutMs: 1000 } });
  Object.assign(f.pool.store, { removable: () => true, beginRemoval: async () => {} });
  const deleting = gate(), releaseDeletion = gate();
  Object.assign(f.pool, { validateRetainedStorage: async () => {},
    remove: async () => { deleting.resolve(); await releaseDeletion.promise; } });
  await f.run(task('original')).done;
  const removal = f.backend.removeIdle(scopeDigest('agent', 'alice'));
  await deleting.promise;
  const hold = f.hold('occupy');
  const occupying = f.run(task('occupy', 'other', 'bob'));
  await tick();
  const returning = f.run(task('return'));
  t.mock.timers.tick(650);
  releaseDeletion.resolve();
  await removal;
  await tick();
  t.mock.timers.tick(351);
  await returning.done;
  assert.match(JSON.stringify(returning.frames), /runtime_queue_timeout/);
  hold.resolve();
  await occupying.done;
  await f.backend.close();
});

test('a reset receipt cleared by a sibling during worker construction cannot fail the slower request', async () => {
  const waiting = gate(), resume = gate();
  let first = true, pending = true;
  const f = fixture('codex', {}, async () => {
    if (first) { first = false; waiting.resolve(); await resume.promise; }
  });
  Object.assign(f.pool.store, { workspaceReset: () => pending, resetReceipt: () => {
    assert.ok(pending, 'the sibling already confirmed this receipt');
    return '5e3cfb2a-27a0-4cb8-8216-b4c41505c12a';
  } });
  const slow = f.run(task('slow'));
  await waiting.promise;
  const fast = f.run(task('fast'));
  await fast.done;
  assert.ok(fast.frames.some(frame => frame.type === 'task.status' && frame.callerOutputId));
  pending = false;
  resume.resolve();
  await slow.done;
  assert.equal(slow.frames.at(-1)?.type, 'task.complete');
  await f.backend.close();
});
