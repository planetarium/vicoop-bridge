import { CallerDockerError } from './caller-runtime-diagnostics.js';
import test, { type TestContext } from 'node:test';
import dns from 'node:dns/promises';
import https from 'node:https';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { managedDelivery } from './managed-files.js';
import assert from 'node:assert/strict';
import {
  CallerScopedBackend,
  type CallerWorker,
} from './caller-scoped-backend.js';
import { CallerRuntimeConfig } from './caller-runtime-config.js';
import { CallerRuntimeStore, scopeDigest } from './caller-runtime-store.js';
import { onlineCallerAdmin } from './caller-runtime-control.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CallerRuntimeLifecycle } from './caller-runtime-store.js';
import { setImmediate as flush } from 'node:timers/promises';
import { CallerEnvironmentPendingError, CallerAllocationIncompleteError, CallerOrphanedResourcesError, CallerStorageMissingError, CallerStorageLimitError, type DockerCallerRuntimePool } from './caller-runtime-docker.js';
import type { Backend } from './backend.js';
import { formatFederatedPrincipal, TRACEABILITY_EXTENSION_URI, type TaskAssignFrame, type UpFrame } from '@vicoop-bridge/protocol';

const options = CallerRuntimeConfig.parse({
  image: `sha256:${'a'.repeat(64)}`,
  stateDirectory: '/fixture',
});
function task(
  principal = 'alice',
  contextId = 'shared',
  taskId = 'task',
): TaskAssignFrame {
  return {
    type: 'task.assign',
    taskId,
    contextId,
    executionId: `exec-${taskId}`,
    caller: { version: 2, principal: { id: principal }, attestations: [] },
    executionScope: {
      policy: 'direct-principal-v1',
      agentId: 'agent',
      principalId: principal,
      id: scopeDigest('agent', principal),
    },
    message: {
      messageId: 'm',
      role: 'user',
      parts: [{ kind: 'text', text: 'hello' }],
    },
  } as TaskAssignFrame;
}
function fixture(handle?: Backend['handle'], opts = {}) {
  const allocations: string[] = [],
    stops: string[] = [],
    workers: string[] = [],
    contexts: string[] = [];
  const existing = new Set<string>();
  const workerInstances: CallerWorker[] = [];
  const lifecycle: Array<{ id: string; update: CallerRuntimeLifecycle }> = [];
  let storageFails = false,
    stopFails = false;
  const pool = {
    kind: 'claude',
    options: { ...options, ...opts },
    store: { touch() {}, restoreReceipt: () => undefined, workspaceReset: () => false }, initialize: async () => [],
    acquire: async (
      id: string,
      _signal?: AbortSignal,
      principalId?: string,
      onReserved?: () => void,
      onMutation?: () => void,
    ) => {
      assert.ok(
        principalId,
        'validated identity must reach storage allocation',
      );
      assert.equal(scopeDigest('agent', principalId), id);
      if (!existing.has(id)) {
        allocations.push(id);
        existing.add(id);
      }
      onReserved?.();
      onMutation?.();
      return { id, name: id, recovered: false };
    },
    checkStorage: async () => {
      if (storageFails) throw new CallerStorageLimitError();
    },
    stop: async (id: string) => {
      stops.push(id);
      if (stopFails) throw Error('Docker unavailable');
      existing.delete(id);
    },
    close: async () => {},
    recordLifecycle: async (id: string, update: CallerRuntimeLifecycle) => { lifecycle.push({ id, update }); },
  } as unknown as DockerCallerRuntimePool;
  const backend = new CallerScopedBackend('agent', pool, async (c) => {
    workers.push(c.id);
    const worker: CallerWorker = {
      backend: {
        name: 'fixture',
        handle: async (t, e, s) => {
          contexts.push(t.contextId);
          if (handle) await handle(t, e, s);
          else
            e({
              type: 'task.complete',
              taskId: t.taskId,
              status: {
                state: 'completed',
                timestamp: new Date().toISOString(),
              },
            });
        },
      },
      healthy: () => true,
      settle: async () => {},
      close: () => {},
    };
    workerInstances.push(worker);
    return worker;
  });
  const run = async (t = task(), signal = new AbortController().signal) => {
    const frames: UpFrame[] = [];
    await backend.handle(t, (f) => frames.push(f), signal);
    return frames;
  };
  return {
    backend,
    run,
    pool,
    allocations,
    stops,
    workers,
    contexts,
    workerInstances,
    lifecycle,
    failStorage: () => {
      storageFails = true;
    },
    failStop: () => {
      stopFails = true;
    },
  };
}

test('A/B/A reuses one container per principal including new context; identical contexts remain scoped', async () => {
  const f = fixture();
  await f.backend.initialize();
  for (const t of [task(), task('bob'), task(), task('alice', 'new')])
    assert.equal((await f.run(t)).at(-1)?.type, 'task.complete');
  assert.equal(f.allocations.length, 2);
  assert.equal(f.workers.length, 2);
  assert.equal(f.stops.length, 0);
  assert.equal(f.contexts[0], f.contexts[2]);
  assert.notEqual(f.contexts[0], f.contexts[1]);
  assert.notEqual(f.contexts[0], f.contexts[3]);
  await f.backend.close();
});
test('rejects forged/missing scope, generation, actor, data and URI inputs before allocation', async () => {
  const cases = [
    { executionScope: undefined },
    { executionId: undefined },
    { executionScope: { ...task().executionScope, id: 'b'.repeat(64) } },
    { caller: { ...task().caller, actor: { id: 'delegated' } } },
    { caller: { version: 2, principal: { id: 'mallory' } } },
    { message: { ...task().message, parts: [{ kind: 'data', data: {} }] } },
    {
      message: {
        ...task().message,
        parts: [{ kind: 'file', file: { uri: 'http://localhost/secret' } }],
      },
    },
    { requestedExtensions: ['https://vicoop.ai/extensions/openai-compat/v1'] },
  ];
  // Use the actual extension constant for the last case.
  const { OPENAI_COMPAT_EXTENSION_URI } = await import(
    '@vicoop-bridge/protocol'
  );
  cases.at(-1)!.requestedExtensions = [OPENAI_COMPAT_EXTENSION_URI];
  for (const changes of cases) {
    const f = fixture();
    const frames = await f.run({ ...task(), ...changes } as TaskAssignFrame);
    assert.equal(frames.at(-1)?.type, 'task.fail');
    assert.equal(f.allocations.length, 0);
  }
});
test('concurrent same-scope requests deduplicate allocation and serialize execution', async () => {
  let running = 0,
    max = 0;
  const f = fixture(async (t, e) => {
    running++;
    max = Math.max(max, running);
    await new Promise((r) => setTimeout(r, 10));
    running--;
    e({
      type: 'task.complete',
      taskId: t.taskId,
      status: { state: 'completed', timestamp: '' },
    });
  });
  await Promise.all([f.run(task()), f.run(task('alice', 'new', 'two'))]);
  assert.equal(max, 1);
  assert.equal(f.allocations.length, 1);
});
test('canceling a waiter does not release active lease or interrupt another caller', async () => {
  let finish!: () => void, entered!: () => void;
  const ready = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (finish = r));
  const observed: string[] = [];
  const f = fixture(async (t, e) => {
    observed.push(t.taskId);
    if (t.taskId === 'first') {
      entered();
      await gate;
    }
    e({
      type: 'task.complete',
      taskId: t.taskId,
      status: { state: 'completed', timestamp: '' },
    });
  });
  const first = f.run(task('alice', 'a', 'first'));
  await ready;
  const canceled = new AbortController();
  const second = f.run(task('alice', 'b', 'second'), canceled.signal);
  canceled.abort();
  await second;
  const third = f.run(task('alice', 'c', 'third'));
  await f.run(task('bob', 'a', 'bob'));
  assert.deepEqual(observed, ['first', 'bob']);
  assert.equal(f.stops.length, 0);
  finish();
  await Promise.all([first, third]);
  assert.deepEqual(observed, ['first', 'bob', 'third']);
});
test('active cancellation stops only that scope before terminal delivery and reports retained files', async () => {
  let entered!: () => void;
  const ready = new Promise<void>((r) => (entered = r));
  const f = fixture(async (t, e, s) => {
    if (t.taskId === 'cancel') {
      entered();
      await new Promise<void>((r) =>
        s.addEventListener('abort', () => r(), { once: true }),
      );
    } else
      e({
        type: 'task.complete',
        taskId: t.taskId,
        status: { state: 'completed', timestamp: '' },
      });
  });
  const controller = new AbortController(),
    work = f.run(task('alice', 'a', 'cancel'), controller.signal);
  await ready;
  await f.run(task('bob'));
  controller.abort();
  const frames = await work;
  assert.deepEqual(f.stops, [scopeDigest('agent', 'alice')]);
  assert.equal(frames.at(-1)?.type, 'task.fail');
  assert.match(JSON.stringify(frames), /partial writes/);
  const next = await f.run(task('alice'));
  assert.match(JSON.stringify(next), /conversationReset/);
  assert.match(JSON.stringify(await f.run(task('alice', 'fresh'))), /conversationReset/);
  assert.doesNotMatch(JSON.stringify(await f.run(task('alice', 'fresh'))), /conversationReset/);
});
test('failed cleanup quarantines only the affected scope', async () => {
  const f = fixture(async (t, e) => {
    if (t.taskId === 'fail') throw Error('backend failure');
    e({
      type: 'task.complete',
      taskId: t.taskId,
      status: { state: 'completed', timestamp: '' },
    });
  });
  f.failStop();
  await f.run(task('alice', 'a', 'fail'));
  assert.match(JSON.stringify(await f.run(task())), /runtime_quarantined/);
  assert.equal((await f.run(task('bob'))).at(-1)?.type, 'task.complete');
});
test('retained scope and context limits reject without clearing existing conversations', async () => {
  const f = fixture(undefined, { maxScopes: 1, maxContexts: 1 });
  await f.run();
  const incoming = task('bob');
  incoming.managedInputIndices = [0];
  incoming.message.parts = [{ kind: 'file', file: { uri: 'https://127.0.0.1/private', mimeType: 'image/png' } }];
  assert.match(JSON.stringify(await f.run(incoming)), /runtime_capacity/);
  assert.match(JSON.stringify(await f.run(task('bob'))), /runtime_capacity/);
  assert.match(
    JSON.stringify(await f.run(task('alice', 'new'))),
    /runtime_capacity/,
  );
  await f.run();
  assert.equal(f.workers.length, 1);
  assert.equal(f.stops.length, 0);
});
test('storage failure prevents successful completion and stops the affected container', async () => {
  const f = fixture();
  f.failStorage();
  const frames = await f.run();
  assert.equal(frames.at(-1)?.type, 'task.fail');
  assert.equal(f.stops.length, 1);
});
test('configuration rejects mutable images, unknown options and unbounded limits', () => {
  for (const change of [
    { image: 'latest' },
    { maxScopes: 0 },
    { storageMiB: Infinity },
    { pids: 100000 },
    { credential: 'secret' },
  ])
    assert.throws(() => CallerRuntimeConfig.parse({ ...options, ...change }));
});


test('canceling before allocation releases capacity for another principal', async () => {
  const f = fixture(undefined, { maxScopes: 1 });
  const controller = new AbortController();
  const work = f.run(task(), controller.signal);
  controller.abort();
  assert.match(JSON.stringify(await work), /runtime_canceled/);
  assert.equal(f.allocations.length, 0);
  assert.equal((await f.run(task('bob'))).at(-1)?.type, 'task.complete');
});

test('canceling a first request preserves the same-scope successor barrier and slot', async () => {
  const f = fixture(undefined, { maxScopes: 1 });
  const controller = new AbortController();
  const first = f.run(task(), controller.signal);
  const successor = f.run(task('alice', 'next'));
  controller.abort();
  await first;
  assert.match(JSON.stringify(await f.run(task('bob'))), /runtime_capacity/);
  assert.equal((await successor).at(-1)?.type, 'task.complete');
  assert.equal(f.allocations.length, 1);
});

test('caller state paths must be absolute regardless of launch directory', () => {
  for (const stateDirectory of ['state', './state', '../state', '~/state'])
    assert.throws(() => CallerRuntimeConfig.parse({ ...options, stateDirectory }), /absolute path/);
});


test('factory initialization receives cancellation and stops the container before failure', async () => {
  const f = fixture();
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const backend = new CallerScopedBackend('agent', f.pool, async (_container, signal) => {
    entered();
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    throw Error('unreachable');
  });
  const controller = new AbortController();
  const frames: UpFrame[] = [];
  const work = backend.handle(task(), (frame) => frames.push(frame), controller.signal);
  await ready;
  controller.abort();
  await work;
  assert.match(JSON.stringify(frames), /runtime_canceled/);
  assert.deepEqual(f.stops, [scopeDigest('agent', 'alice')]);
  assert.equal(f.workers.length, 0);
});

test('periodic Docker storage-check failure is not reported as quota or caller cancellation', async () => {
  const f = fixture(async () => new Promise<void>(() => {}));
  f.pool.checkStorage = async () => { throw Error('Docker unavailable'); };
  const frames = await f.run();
  assert.match(JSON.stringify(frames), /runtime_failed/);
  assert.doesNotMatch(JSON.stringify(frames), /runtime_storage_limit|runtime_canceled/);
  assert.equal(f.stops.length, 1);
});


test('task deadline also aborts worker initialization before any backend work', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const f = fixture(undefined, { taskTimeoutMs: 20 });
  const backend = new CallerScopedBackend('agent', f.pool, async (_container, signal) => {
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    throw Error('unreachable');
  });
  const frames: UpFrame[] = [];
  await backend.handle(task(), (frame) => frames.push(frame), new AbortController().signal);
  assert.match(JSON.stringify(frames), /runtime_canceled/);
  assert.equal(f.stops.length, 1);
  assert.equal(f.workers.length, 0);
  const record = log.mock.calls.find(call => call.arguments[0] === 'Caller runtime cancellation:');
  assert.ok(record);
  const { elapsedMs, ...fields } = JSON.parse(record.arguments[1]);
  assert.ok(Number.isInteger(elapsedMs) && elapsedMs >= 0);
  assert.deepEqual(fields, { taskId: 'unknown', source: 'task_deadline',
    phase: 'backend-initialization', runtimeDeadlineMs: 20 });
});


test('a task deadline during recovery preserves the initiating backend failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'error', () => {});
  const f = fixture(async () => { throw new Error('backend failed'); }, { taskTimeoutMs: 20 });
  f.pool.stop = async () => { t.mock.timers.tick(21); };
  assert.match(JSON.stringify(await f.run()), /runtime_failed/);
  assert.ok(!log.mock.calls.some(call => call.arguments[0] === 'Caller runtime cancellation:'));
});

test('missing retained storage quarantines only its caller without starting a worker', async () => {
  const f = fixture();
  const acquire = f.pool.acquire.bind(f.pool);
  f.pool.acquire = async (...args) => {
    if (args[0] === scopeDigest('agent', 'alice')) { args[3]?.(); throw new CallerStorageMissingError(); }
    return acquire(...args);
  };
  assert.match(JSON.stringify(await f.run()), /runtime_storage_missing/);
  assert.equal(f.workers.length, 0);
  assert.match(JSON.stringify(await f.run()), /runtime_quarantined/);
  assert.match(JSON.stringify(await f.run(task('bob'))), /completed/);
  await f.backend.close();
});


test('cancellation at acquire entry frees unreserved capacity, but post-reservation failure retains it', async () => {
  for (const reserved of [false, true]) {
    const f = fixture(undefined, { maxScopes: 1 });
    const acquire = f.pool.acquire.bind(f.pool);
    const controller = new AbortController();
    f.pool.acquire = async (...args) => {
      if (args[0] !== scopeDigest('agent', 'alice')) return acquire(...args);
      if (reserved) args[3]?.();
      controller.abort();
      args[1]!.throwIfAborted();
      throw new Error('unreachable');
    };
    assert.match(JSON.stringify(await f.run(task(), controller.signal)), /runtime_canceled/);
    assert.match(JSON.stringify(await f.run(task('bob'))), reserved ? /runtime_capacity/ : /task.complete/);
    await f.backend.close();
  }
});


test('cancellation during read-only acquisition preserves the existing worker and conversation', async () => {
  const f = fixture();
  await f.run();
  const acquire = f.pool.acquire.bind(f.pool);
  const controller = new AbortController();
  f.pool.acquire = async (...args) => {
    args[3]?.(); // Retained SQLite reservation, but no Docker mutations yet.
    controller.abort();
    args[1]!.throwIfAborted();
    throw new Error('unreachable');
  };
  assert.match(JSON.stringify(await f.run(task(), controller.signal)), /runtime_canceled/);
  assert.equal(f.stops.length, 0);
  f.pool.acquire = acquire;
  assert.equal((await f.run()).at(-1)?.type, 'task.complete');
  assert.equal(f.workers.length, 1);
  assert.equal(f.contexts[0], f.contexts[1]);
  await f.backend.close();
});

test('canceling an in-flight periodic storage check aborts it without reporting an infrastructure failure', async () => {
  const f = fixture(async () => new Promise<void>(() => {}));
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  let checkSignal: AbortSignal | undefined;
  f.pool.checkStorage = async (_id, signal) => {
    checkSignal = signal;
    ready();
    await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
  };
  const controller = new AbortController();
  const pending = f.run(task(), controller.signal);
  await started;
  controller.abort();
  const frames = JSON.stringify(await pending);
  assert.equal(checkSignal?.aborted, true);
  assert.match(frames, /runtime_canceled/);
  assert.doesNotMatch(frames, /runtime_failed|runtime_storage_limit/);
  await f.backend.close();
});


test('backend-specific MIME and size admission rejects inline files before consuming caller capacity', async () => {
  const tooLarge = Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64');
  const atLimit = Buffer.alloc(5 * 1024 * 1024).toString('base64');
  for (const kind of ['claude', 'codex']) {
    for (const [mimeType, bytes] of [
      [kind === 'claude' ? 'text/plain' : 'application/pdf', 'aGVsbG8='],
      ['', 'aGVsbG8='], ['image/png', tooLarge],
    ]) {
      const f = fixture(undefined, { maxScopes: 1 });
      Object.assign(f.pool, { kind });
      const input = task();
      input.message.parts = [{ kind: 'file', file: { mimeType, bytes } }];
      assert.match(JSON.stringify(await f.run(input)), /invalid_attachment/);
      assert.equal(f.allocations.length, 0);
      assert.equal(f.workers.length, 0);
      assert.equal((await f.run(task('bob'))).at(-1)?.type, 'task.complete');
      await f.backend.close();
    }
    const f = fixture();
    Object.assign(f.pool, { kind });
    for (const mimeType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', ...(kind === 'claude' ? ['application/pdf'] : [])]) {
      const input = task();
      input.message.parts = [{ kind: 'file', file: { mimeType, bytes: atLimit } }];
      assert.equal((await f.run(input)).at(-1)?.type, 'task.complete');
    }
    await f.backend.close();
  }
});


test('orphan resources quarantine their caller without stopping or adopting Docker resources', async () => {
  const f = fixture();
  f.pool.acquire = async () => { throw new CallerOrphanedResourcesError(); };
  assert.match(JSON.stringify(await f.run()), /runtime_orphaned_resources/);
  assert.match(JSON.stringify(await f.run()), /runtime_quarantined/);
  assert.equal(f.workers.length, 0);
  assert.equal(f.stops.length, 0);
  await f.backend.close();
});


test('externally stopped or removed retained containers get a fresh worker and explicit reset without affecting another caller', async () => {
  for (const recovery of ['restarted', 'recreated']) {
    const f = fixture();
    await f.run(task());
    await f.run(task('bob'));
    const acquire = f.pool.acquire.bind(f.pool);
    let restart = true;
    f.pool.acquire = async (...args) => {
      const container = await acquire(...args);
      const restarted = restart && args[0] === scopeDigest('agent', 'alice');
      if (restarted) restart = false;
      return { ...container, [recovery]: restarted };
    };
    const frames = await f.run();
    assert.equal(frames.at(-1)?.type, 'task.complete');
    assert.match(JSON.stringify(frames), /conversationReset/);
    assert.equal(f.workers.length, 3);
    assert.doesNotMatch(JSON.stringify(await f.run(task('bob'))), /conversationReset/);
    assert.equal(f.workers.length, 3);
    await f.backend.close();
  }
});

test('traceability requested through either negotiation surface is rejected before allocation', async () => {
  for (const surface of ['request', 'message']) {
    const f = fixture();
    const request = task();
    if (surface === 'request') request.requestedExtensions = [TRACEABILITY_EXTENSION_URI];
    else request.message.extensions = [TRACEABILITY_EXTENSION_URI];
    const frames = await f.run(request);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.type, 'task.fail');
    assert.equal(frames[0].error.code, 'invalid_input');
    assert.equal(f.allocations.length, 0);
    assert.equal(f.workers.length, 0);
  }
});

test('canceled waiters retain queue slots until the active predecessor settles', async () => {
  let finish!: () => void, enter!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const f = fixture(async (request, emit) => {
    if (request.taskId === 'active') { enter(); await gate; }
    emit({ type: 'task.complete', taskId: request.taskId, status: { state: 'completed', timestamp: '' } });
  }, { maxScopes: 1, queueLimit: 1 });
  const active = f.run(task('alice', 'active', 'active'));
  await ready;
  const controller = new AbortController();
  const canceled = f.run(task('alice', 'queued', 'queued'), controller.signal);
  controller.abort();
  assert.match(JSON.stringify(await canceled), /runtime_canceled/);
  for (let i = 0; i < 100; i++) {
    const attempt = new AbortController();
    const work = f.run(task('alice', `attempt-${i}`, `attempt-${i}`), attempt.signal);
    attempt.abort();
    assert.match(JSON.stringify(await work), /runtime_capacity/);
  }
  assert.equal(f.contexts.length, 1);
  assert.equal(f.stops.length, 0);
  finish();
  await active;
  assert.equal((await f.run(task('alice', 'after', 'after'))).at(-1)?.type, 'task.complete');
});

test('same-name running replacement rebuilds worker and resets the conversation', async () => {
  const f = fixture();
  const acquire = f.pool.acquire.bind(f.pool);
  let generation = 'original-container-id';
  f.pool.acquire = async (...args) => ({ ...await acquire(...args), dockerId: generation });
  await f.run();
  generation = 'replacement-container-id';
  const frames = await f.run();
  assert.equal(frames.at(-1)?.type, 'task.complete');
  assert.match(JSON.stringify(frames), /conversationReset/);
  assert.equal(f.workers.length, 2);
  assert.doesNotMatch(JSON.stringify(await f.run()), /conversationReset/);
  assert.equal(f.workers.length, 2);
});

test('incomplete allocation quarantines only its caller', async () => {
  const f = fixture();
  const acquire = f.pool.acquire.bind(f.pool);
  f.pool.acquire = async (...args) => {
    if (args[0] === scopeDigest('agent', 'alice')) { args[3]?.(); throw new CallerAllocationIncompleteError(); }
    return acquire(...args);
  };
  assert.match(JSON.stringify(await f.run()), /runtime_allocation_incomplete/);
  assert.match(JSON.stringify(await f.run()), /runtime_quarantined/);
  assert.equal((await f.run(task('bob'))).at(-1)?.type, 'task.complete');
});

test('unconfirmed storage helper cleanup quarantines caller even if workload stop succeeds', async () => {
  const { CallerStorageHelperUnconfirmedError } = await import('./caller-storage.js');
  const f = fixture();
  let acquisitions = 0;
  f.pool.acquire = async (_id, _signal, _principal, onReserved, onMutation) => {
    acquisitions++;
    onReserved?.(); onMutation?.();
    throw new CallerStorageHelperUnconfirmedError();
  };
  assert.match(JSON.stringify(await f.run()), /runtime_quarantined/);
  assert.match(JSON.stringify(await f.run()), /runtime_quarantined/);
  assert.equal(acquisitions, 1);
  assert.equal(f.stops.length, 1);
  await f.backend.close();
});


test('pending setup reports an actionable error without creating a worker or quarantining the scope', async () => {
  const f = fixture();
  const acquire = f.pool.acquire.bind(f.pool);
  f.pool.acquire = async () => { throw new CallerEnvironmentPendingError(); };
  assert.match(JSON.stringify(await f.run()), /runtime_setup_pending/);
  assert.equal(f.workers.length, 0);
  assert.equal(f.stops.length, 0);
  f.pool.acquire = acquire;
  assert.equal((await f.run()).at(-1)?.type, 'task.complete');
  await f.backend.close();
});

function federatedTask(issuer = 'did:web:connector.example', subject = 'slack:T/U', method = 'urn:mentionable:auth:slack:workspace:v0.1') {
  const key = formatFederatedPrincipal({ issuer, subject, method })!;
  const input = task(key);
  input.caller = { principal: { id: subject }, actor: { id: issuer } };
  input.executionScope!.policy = 'federated-principal-v1';
  return input;
}
test('federated A/B/A reuses a user environment, separates issuers and methods, and never uses the actor workspace', async () => {
  const f = fixture();
  try {
    for (const input of [federatedTask(), federatedTask(undefined, 'slack:T/B'), federatedTask(), federatedTask('did:web:other.example'), federatedTask(undefined, undefined, 'another-method')]) {
      assert.ok((await f.run(input)).some(frame => frame.type === 'task.complete'));
    }
    assert.equal(f.workers.length, 4);
    assert.equal(new Set(f.workers).size, 4);
    assert.ok(!f.workers.includes(scopeDigest('agent', 'did:web:connector.example')));
  } finally { await f.backend.close(); }
});
test('federated caller mismatch or policy downgrade rejects before allocation', async () => {
  const f = fixture();
  try {
    for (const modify of [
      (t: TaskAssignFrame) => { t.caller = { principal: { id: 'slack:T/other' }, actor: { id: 'did:web:connector.example' } }; },
      (t: TaskAssignFrame) => { t.caller = { principal: { id: 'slack:T/U' }, actor: { id: 'did:web:other.example' } }; },
      (t: TaskAssignFrame) => { t.caller = { principal: { id: 'slack:T/U' } }; },
      (t: TaskAssignFrame) => { t.executionScope!.policy = 'direct-principal-v1'; },
    ]) {
      const input = federatedTask(); modify(input);
      assert.match(JSON.stringify(await f.run(input)), /caller_scope_required/);
    }
    assert.equal(f.allocations.length, 0);
  } finally { await f.backend.close(); }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

test('idle timeout defaults to disabled, accepts zero and rejects unsafe timer values', () => {
  assert.equal(options.idleTimeoutMs, 0);
  assert.equal(CallerRuntimeConfig.parse({ ...options, idleTimeoutMs: 0 }).idleTimeoutMs, 0);
  for (const idleTimeoutMs of [-1, 0.5, Infinity, 2147483648])
    assert.throws(() => CallerRuntimeConfig.parse({ ...options, idleTimeoutMs }));
});

test('disabled idle reclamation retains the live worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await f.run();
  t.mock.timers.tick(2147483647);
  await flush();
  await f.run();
  assert.equal(f.stops.length, 0);
  assert.equal(f.workers.length, 1);
  await f.backend.close();
});

test('idle stop releases the worker, resets conversation routing and retains scope capacity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { idleTimeoutMs: 100, maxScopes: 1 });
  for (let cycle = 0; cycle < 3; cycle++) {
    const frames = await f.run(task('alice', 'same-context', `task-${cycle}`));
    assert.equal(frames.at(-1)?.type, 'task.complete');
    assert.equal(JSON.stringify(frames).includes('conversationReset'), cycle > 0);
    assert.equal(f.workers.length, cycle + 1);
    let closed = 0, stopped = 0;
    const worker = f.workerInstances[cycle];
    // The production broker becomes unhealthy when intentionally closed.
    worker.healthy = () => closed === 0;
    worker.close = () => { closed++; };
    worker.backend.stop = () => { stopped++; };
    t.mock.timers.tick(99);
    await flush();
    assert.equal(f.stops.length, cycle);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(f.stops.length, cycle + 1);
    assert.equal(closed, 1);
    assert.equal(stopped, 1);
    assert.equal(f.lifecycle.at(-1)?.update.lastIdleStop?.outcome, 'stopped');
    assert.match(JSON.stringify(await f.run(task('bob'))), /runtime_capacity/);
  }
  assert.equal(new Set(f.contexts).size, 1);
  assert.equal(f.lifecycle.filter(e => e.update.lastResume?.outcome === 'conversation-reset').length, 2);
  await f.backend.close();
});

test('active approval waits, queued work, file settling and storage checks never become idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const approval = deferred(), entered = deferred(), files = deferred(), storage = deferred();
  const seen: string[] = [];
  const f = fixture(async (task, emit) => {
    seen.push(task.taskId);
    if (task.taskId === 'approval') { entered.resolve(); await approval.promise; }
    emit({ type: 'task.complete', taskId: task.taskId, status: { state: 'completed', timestamp: '' } });
  }, { idleTimeoutMs: 100 });
  const first = f.run(task('alice', 'a', 'approval'));
  await entered.promise;
  f.workerInstances[0].settle = () => files.promise;
  f.pool.checkStorage = () => storage.promise;
  const queued = f.run(task('alice', 'b', 'queued'));
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(f.stops.length, 0);
  assert.deepEqual(seen, ['approval']);
  approval.resolve();
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(f.stops.length, 0);
  files.resolve();
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(f.stops.length, 0);
  storage.resolve();
  await Promise.all([first, queued]);
  assert.deepEqual(seen, ['approval', 'queued']);
  t.mock.timers.tick(99);
  await flush();
  assert.equal(f.stops.length, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(f.stops.length, 1);
  await f.backend.close();
});

test('admission at the timer boundary invalidates a queued idle decision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { idleTimeoutMs: 100 });
  await f.run();
  t.mock.timers.tick(100); // Callback installed its barrier; cleanup has not started.
  const frames = await f.run();
  assert.equal(frames.at(-1)?.type, 'task.complete');
  assert.equal(f.stops.length, 0);
  assert.equal(f.workers.length, 1);
  t.mock.timers.tick(100);
  await flush();
  assert.equal(f.stops.length, 1);
  await f.backend.close();
});

test('request arriving during idle stop waits for confirmation; canceled waiters cannot overtake it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { idleTimeoutMs: 100 });
  await f.run();
  const entered = deferred(), confirmed = deferred();
  const stop = f.pool.stop.bind(f.pool);
  f.pool.stop = async id => { entered.resolve(); await confirmed.promise; await stop(id); };
  t.mock.timers.tick(100);
  await entered.promise;
  const controller = new AbortController();
  const canceled = f.run(task('alice', 'b', 'canceled'), controller.signal);
  const next = f.run(task('alice', 'c', 'next'));
  controller.abort();
  assert.match(JSON.stringify(await canceled), /runtime_canceled/);
  await flush();
  assert.equal(f.workers.length, 1);
  assert.equal(f.lifecycle.length, 0);
  confirmed.resolve();
  const frames = await next;
  assert.match(JSON.stringify(frames), /conversationReset/);
  assert.equal(frames.at(-1)?.type, 'task.complete');
  assert.equal(f.workers.length, 2);
  assert.equal(f.stops.length, 1);
  await f.backend.close();
});

for (const failure of ['stop', 'settle', 'close'] as const) {
  test(`idle ${failure} failure quarantines that caller and still attempts container stop`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(undefined, { idleTimeoutMs: 100 });
    await f.run();
    if (failure === 'stop') f.failStop();
    if (failure === 'settle') f.workerInstances[0].settle = async () => { throw Error('unconfirmed'); };
    if (failure === 'close') f.workerInstances[0].close = () => { throw Error('unconfirmed'); };
    t.mock.timers.tick(100);
    await flush();
    assert.equal(f.stops.length, 1);
    assert.equal(f.lifecycle.at(-1)?.update.lastIdleStop?.outcome, 'quarantined');
    assert.match(JSON.stringify(await f.run()), /runtime_quarantined/);
    assert.equal((await f.run(task('bob'))).at(-1)?.type, 'task.complete');
    assert.equal(f.workers.length, 2);
    await f.backend.close();
  });
}

test('shutdown invalidates timer callbacks before releasing pool ownership', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { idleTimeoutMs: 100 });
  await f.run();
  t.mock.timers.tick(100);
  await f.backend.close();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(f.stops.length, 0);
  assert.equal(f.lifecycle.length, 0);
});

test('shutdown waits for an idle stop already in progress before pool close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { idleTimeoutMs: 100 });
  await f.run();
  const entered = deferred(), confirmed = deferred();
  f.pool.stop = async () => { entered.resolve(); await confirmed.promise; };
  let poolClosed = false;
  f.pool.close = async () => { poolClosed = true; };
  t.mock.timers.tick(100);
  await entered.promise;
  const closing = f.backend.close();
  await flush();
  assert.equal(poolClosed, false);
  confirmed.resolve();
  await closing;
  assert.equal(poolClosed, true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(f.lifecycle.length, 1);
});

test('failed reacquisition reports a failed resume without inventing conversation restoration', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { idleTimeoutMs: 100 });
  await f.run();
  t.mock.timers.tick(100);
  await flush();
  f.pool.acquire = async () => { throw Error('boundary invalid'); };
  const frames = await f.run();
  assert.equal(frames.at(-1)?.type, 'task.fail');
  assert.doesNotMatch(JSON.stringify(frames), /conversationReset/);
  assert.equal(f.lifecycle.at(-1)?.update.lastResume?.outcome, 'failed');
  await f.backend.close();
});

test('idle cleanup timeout still stops the container and rejects a waiting request as quarantined', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { idleTimeoutMs: 100 });
  await f.run();
  f.workerInstances[0].settle = () => new Promise(() => {});
  t.mock.timers.tick(100);
  await flush();
  const waiting = f.run();
  t.mock.timers.tick(14999);
  await flush();
  assert.equal(f.stops.length, 0);
  assert.equal(f.workers.length, 1);
  t.mock.timers.tick(1);
  assert.match(JSON.stringify(await waiting), /runtime_quarantined/);
  assert.equal(f.stops.length, 1);
  assert.equal(f.lifecycle.at(-1)?.update.lastIdleStop?.outcome, 'quarantined');
  await f.backend.close();
});

test('network allocation logs a safe cause while preserving the public failure contract and another caller', async t => {
  const f = fixture();
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
  await f.backend.initialize();
  const acquire = f.pool.acquire.bind(f.pool);
  f.pool.acquire = async (id, signal, principal, reserved, mutated) => {
    if (principal !== 'alice') return acquire(id, signal, principal, reserved, mutated);
    reserved?.(); mutated?.();
    throw new CallerDockerError('network create', 75, {
      exitCode: 1, stdout: 'PRIVATE', stderr: 'all predefined address pools have been fully subnetted PRIVATE',
    });
  };
  const frames = await f.run();
  assert.equal((frames.at(-1) as any).error.code, 'runtime_failed');
  assert.ok(!JSON.stringify(frames).includes('docker_address_pool'));
  assert.ok(JSON.stringify(logs).includes('docker_address_pool_exhausted'));
  assert.ok(!JSON.stringify(logs).includes('PRIVATE'));
  assert.equal((await f.run(task('bob'))).at(-1)?.type, 'task.complete');
  await f.backend.close();
});

const connector = 'https://connector.example';
const signedPath = '/images/private-token?sig=private-signature';
const signed = connector + signedPath;
function imageTask(uri = signed) {
  const input = federatedTask();
  input.message.parts = [{ kind: 'file', file: { name: 'photo.png', mimeType: 'image/png', uri } }];
  return input;
}

// Exercise the production transport up to the socket, including DNS and the
// pinned lookup, without making external requests.
function imageTransport(t: TestContext) {
  const lookups: string[] = [], requests: string[] = [];
  t.mock.method(dns, 'lookup', async (host: string) => {
    lookups.push(host);
    return host === 'private.example' ? [{ address: '10.0.0.1' }] : [{ address: '93.184.216.34' }];
  });
  t.mock.method(https, 'request', (options: https.RequestOptions) => {
    const path = options.path!;
    options.lookup!(options.hostname!, { all: true }, (error, addresses) => {
      assert.ifError(error);
      assert.deepEqual(addresses, [{ address: '93.184.216.34', family: 4 }]);
    });
    requests.push('https://' + options.hostname + path);
    const req = new EventEmitter();
    return Object.assign(req, {
      end() {
        const headers: Record<string, string> = { 'content-type': 'image/png' };
        let statusCode = 200;
        if (path.startsWith('/redirect')) {
          statusCode = 302;
          headers.location = 'https://' + path.split('/')[2] + '/private-token';
        }
        if (path.startsWith('/expired')) statusCode = 403;
        if (path.startsWith('/empty')) statusCode = 204;
        if (path.startsWith('/large')) headers['content-length'] = String(5 * 1024 * 1024 + 1);
        if (path.startsWith('/wrong')) headers['content-type'] = 'image/jpeg';
        const response = Readable.from([Buffer.from('png')], { objectMode: false });
        req.emit('response', Object.assign(response, { headers, statusCode }));
      },
    });
  });
  return { lookups, requests };
}

test('image URL configuration accepts only exact HTTPS origins', () => {
  for (const origin of ['http://connector.example', 'https://*.example', 'https://user@connector.example',
    connector + '/files', connector + '?key', connector + '#fragment']) {
    assert.throws(() => CallerRuntimeConfig.parse({ ...options, imageUrlOrigins: [origin] }));
  }
  const origins = [connector, 'https://cdn.example:8443'];
  assert.deepEqual(CallerRuntimeConfig.parse({ ...options, imageUrlOrigins: origins }).imageUrlOrigins, origins);
});

for (const kind of ['codex', 'claude']) {
  for (const concurrent of [false, true]) {
    test(`${kind} ${concurrent ? 'context' : 'serial'}: fetch initial and image-only follow-up after admission, before allocation`, async t => {
      const { requests, lookups } = imageTransport(t);
      const gate = deferred();
      const seen: TaskAssignFrame[] = [];
      const f = fixture(async (input, emit) => {
        seen.push(input);
        if (seen.length === 1) await gate.promise;
        emit({ type: 'task.complete', taskId: input.taskId, status: { state: 'completed', timestamp: '' } });
      }, { imageUrlOrigins: [connector], concurrency: concurrent
        ? { perCaller: 2, global: 2, queuePerCaller: 2, queueTimeoutMs: 5000 } : undefined });
      Object.assign(f.pool, { kind });
      const fetchesAtAllocation: number[] = [];
      const acquire = f.pool.acquire;
      f.pool.acquire = async (...args) => {
        fetchesAtAllocation.push(requests.length);
        return acquire(...args);
      };
      f.pool.acquireContext = (id, context, signal, principal, retain) =>
        f.pool.acquire(id, signal, principal, retain);
      f.pool.stopContext = async () => {};
      const forged = imageTask();
      forged.executionScope!.id = 'a'.repeat(64);
      assert.match(JSON.stringify(await f.run(forged)), /caller_scope_required/);
      assert.deepEqual(lookups, []);

      const initial = imageTask();
      initial.message.parts.unshift({ kind: 'text', text: 'describe' });
      const first = f.run(initial);
      const reply = imageTask(signed + '2');
      reply.taskId = reply.executionId = reply.message.messageId = 'reply';
      const second = f.run(reply);
      await flush();
      assert.equal(requests.length, 1);
      gate.resolve();
      for (const frames of await Promise.all([first, second])) assert.equal(frames.at(-1)?.type, 'task.complete');
      assert.deepEqual(fetchesAtAllocation, [1, 2]);
      assert.deepEqual(requests, [signed, signed + '2']);
      const resolved = { kind: 'file', file: { name: 'photo.png', mimeType: 'image/png', bytes: 'cG5n' } };
      assert.deepEqual(seen.map(input => input.message.parts), [[initial.message.parts[0], resolved], [resolved]]);
      assert.equal(seen[0].contextId, seen[1].contextId);
      assert.doesNotMatch(JSON.stringify(seen), /private-token|private-signature/);
      assert.match(JSON.stringify(initial), /private-signature/);
      const bad = imageTask(connector + '/expired?private-signature');
      assert.match(JSON.stringify(await f.run(bad)), /invalid_attachment/);
      assert.deepEqual(fetchesAtAllocation, [1, 2]);
      assert.equal(f.stops.length, 0);
      await f.backend.close();
    });
  }
}

test('invalid images, origins and redirect targets fail without leaking signed URLs or allocating', async t => {
  const { requests, lookups } = imageTransport(t);
  const logs = t.mock.method(console, 'error', () => {});
  const f = fixture();
  const rejected = async (input: TaskAssignFrame) => {
    const frames = await f.run(input);
    assert.match(JSON.stringify(frames), /invalid_attachment/);
    assert.doesNotMatch(JSON.stringify(frames), /private-token|private-signature|connector\.example/);
  };
  await rejected(imageTask()); // Disabled by default.
  f.pool.options.imageUrlOrigins = [connector, 'https://private.example'];
  for (const uri of ['invalid', 'http://connector.example', 'https://user@connector.example',
    connector + ':8443', 'https://sub.connector.example', 'urn:vicoop:attachment:unclaimed']) {
    await rejected(imageTask(uri));
  }
  for (const file of [{ uri: signed, mimeType: 'application/pdf' }, { uri: signed, mimeType: 'image/png', bytes: 'YQ==' }]) {
    const input = imageTask();
    input.message.parts = [{ kind: 'file', file }];
    await rejected(input);
  }
  const excessive = imageTask();
  excessive.message.parts = Array(17).fill(excessive.message.parts[0]);
  await rejected(excessive);
  assert.deepEqual(lookups, []);
  await rejected(imageTask(connector + '/redirect/untrusted.example'));
  assert.deepEqual(lookups, ['connector.example']);
  await rejected(imageTask(connector + '/redirect/private.example'));
  assert.equal(lookups.at(-1), 'private.example');
  assert.equal(requests.length, 2);
  for (const path of ['expired', 'empty', 'large', 'wrong']) {
    await rejected(imageTask(connector + '/' + path + '/private-token?sig=private-signature'));
  }
  assert.doesNotMatch(JSON.stringify(logs.mock.calls), /private-token|private-signature/);
  assert.equal(f.allocations.length, 0);
  f.pool.options.imageUrlOrigins.push('https://cdn.example');
  const allowed = imageTask(connector + '/redirect/cdn.example');
  assert.equal((await f.run(allowed)).at(-1)?.type, 'task.complete');
  assert.equal(requests.at(-1), 'https://cdn.example/private-token');
  await f.backend.close();
});

test('only managed indices refresh through the bridge, with no fallback to external fetching', async t => {
  const { requests } = imageTransport(t);
  const input = imageTask();
  input.message.parts.push({ kind: 'file', file: { uri: signed + 'old', mimeType: 'image/png' } });
  input.managedInputIndices = [1];
  const seen: TaskAssignFrame[] = [];
  const f = fixture(async (task, emit) => {
    seen.push(task);
    emit({ type: 'task.complete', taskId: task.taskId, status: { state: 'completed', timestamp: '' } });
  }, { imageUrlOrigins: [connector] });
  const reads: number[] = [];
  const frames = await managedDelivery.run({ readInput: async index => {
    reads.push(index);
    return 'https://storage.example/fresh';
  } }, () => f.run(input));
  assert.equal(frames.at(-1)?.type, 'task.complete');
  assert.deepEqual(reads, [1]);
  assert.deepEqual(requests, [signed, 'https://storage.example/fresh']);
  assert.doesNotMatch(JSON.stringify(seen), /uri|private-token|fresh/);
  input.managedInputIndices = [0];
  assert.match(JSON.stringify(await f.run(input)), /invalid_attachment/);
  assert.equal(requests.length, 2);
  await f.backend.close();
});

test('cancellation during image resolution leaves the caller unallocated and releases the lease', async t => {
  const started = deferred();
  t.mock.method(dns, 'lookup', () => { started.resolve(); return new Promise(() => {}); });
  const f = fixture(undefined, { imageUrlOrigins: [connector], maxScopes: 1 });
  const controller = new AbortController();
  const pending = f.run(imageTask(), controller.signal);
  await started.promise;
  controller.abort();
  assert.match(JSON.stringify(await pending), /runtime_canceled/);
  assert.equal(f.allocations.length, 0);
  assert.equal((await f.run()).at(-1)?.type, 'task.complete');
  await f.backend.close();
});

async function retentionFixture(t: TestContext, config: object, handle?: Backend['handle']) {
  const dir = await mkdtemp(join(tmpdir(), 'caller-retention-'));
  const store = new CallerRuntimeStore(dir, 'agent');
  const f = fixture(handle, { ...CallerRuntimeConfig.parse({ ...options, maxScopes: 2, ...config }), stateDirectory: dir });
  const acquire = f.pool.acquire.bind(f.pool);
  Object.assign(f.pool, {
    store,
    async initialize() { await store.lock(); await store.enableRetentionTracking(); return store.scopes(); },
    async acquire(...args: Parameters<typeof acquire>) {
      const container = await acquire(...args);
      await store.reserve(args[0], 'claude', args[2]);
      await store.markAllocationComplete(args[0]);
      return container;
    },
    async describe(id: string) { return { lastUsedAt: new Date(store.lastUsed(id)!).toISOString() }; },
    async validateRetainedStorage() {},
    async remove(id: string) { await f.pool.stop(id); await store.forget(id); },
    async close() { await store.unlock(); },
  });
  await f.backend.initialize();
  t.after(async () => { await f.backend.close(); await rm(dir, { recursive: true, force: true }); });
  return { ...f, store, dir };
}

test('default retention keeps idle scopes, opt-in LRU chooses the oldest eligible request after minIdleMs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const disabled = await retentionFixture(t, { maxScopes: 1 });
  await disabled.run();
  t.mock.timers.tick(100_000);
  assert.match(JSON.stringify(await disabled.run(task('bob'))), /runtime_capacity/);
  assert.equal(disabled.stops.length, 0);
  const f = await retentionFixture(t, { retention: { evictWhenFull: true, minIdleMs: 100 } });
  await f.run(task('alice'));
  t.mock.timers.tick(20);
  await f.run(task('bob'));
  assert.match(JSON.stringify(await f.run(task('carol'))), /runtime_capacity/);
  t.mock.timers.tick(150);
  await f.run(task('alice'));
  assert.equal((await f.run(task('carol'))).at(-1)?.type, 'task.complete');
  assert.deepEqual(f.stops, [scopeDigest('agent', 'bob')]);
  assert.ok(await f.store.findPrincipal('alice'));
});

test('online removal rejects busy, queued and undelivered scopes; acquire racing committed removal uses a clean worker', async t => {
  let resume!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pendingApproval = new Promise<void>(resolve => { resume = resolve; });
  const f = await retentionFixture(t, { retention: { evictWhenFull: true, minIdleMs: 0 } }, async (task, emit) => {
    if (task.taskId === 'approval') { entered(); await pendingApproval; }
    emit({ type: 'task.complete', taskId: task.taskId, status: { state: 'completed' } });
  });
  await f.backend.startAdministration();
  const id = scopeDigest('agent', 'alice');
  const admin = (target?: string) => onlineCallerAdmin(f.dir, 'agent', 'claude', target);
  const active = f.run(task('alice', 'same', 'approval'));
  await started;
  const queued = f.run(task('alice', 'same', 'queued'));
  await assert.rejects(admin(id), /refused/);
  const list = await admin() as { retainedScopes: number; maxScopes: number; scopes: { lastUsedAt: string }[] };
  assert.deepEqual([list.retainedScopes, list.maxScopes], [1, 2]);
  assert.ok(Date.parse(list.scopes[0].lastUsedAt));
  resume();
  await Promise.all([active, queued]);
  const receipt = f.store.holdFileDelivery(id, 'pending');
  await assert.rejects(admin(id), /refused/);
  f.store.confirmStoredOutput(id, 'pending', receipt);
  let removed!: () => void, wait!: () => void;
  const removing = new Promise<void>(resolve => { removed = resolve; });
  const gate = new Promise<void>(resolve => { wait = resolve; });
  const original = f.pool.remove.bind(f.pool);
  f.pool.remove = async (...args) => { removed(); await gate; await original(...args); };
  const deletion = admin(id);
  await removing;
  const returning = f.run(task('alice'));
  assert.ok((await f.store.scopes()).includes(id));
  assert.equal(f.workers.length, 1);
  wait();
  await deletion;
  const frames = await returning;
  assert.match(JSON.stringify(frames), /"workspaceReset":true,"workspaceRestored":false/);
  assert.equal(frames.at(-1)?.type, 'task.complete');
  assert.equal(f.workers.length, 2);
  f.store.confirmStoredOutput(id, task('alice').executionId!, f.store.resetReceipt(id));
  assert.doesNotMatch(JSON.stringify(await f.run()), /workspaceReset/);
});

test('expiration removes only idle complete scopes; persisted setup and context intents hold capacity', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const f = await retentionFixture(t, { retention: { expireAfterMs: 100, minIdleMs: 0 } });
  const alice = scopeDigest('agent', 'alice'), bob = scopeDigest('agent', 'bob');
  await f.run();
  await f.run(task('bob'));
  await f.store.setPreparation(bob, 'v2', false);
  t.mock.timers.tick(101);
  // Queue behind this expiry pass through the same maintenance barrier.
  await assert.rejects(f.backend.removeIdle(bob), /busy or incomplete/);
  assert.deepEqual(await f.store.scopes(), [bob]);
  assert.equal(f.store.workspaceReset(alice), true);
  await f.store.setPreparation(bob, 'v2', true);
  await f.store.reserveContext(bob, 'a'.repeat(64), 1);
  await assert.rejects(f.backend.removeIdle(bob), /busy or incomplete/);
});

test('eviction skips unavailable storage and refuses pending setup before selecting a victim', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const f = await retentionFixture(t, { retention: { evictWhenFull: true, minIdleMs: 0 } });
  await f.run(task('alice'));
  t.mock.timers.tick(10);
  await f.run(task('bob'));
  const alice = scopeDigest('agent', 'alice'), bob = scopeDigest('agent', 'bob');
  await f.store.setPrincipalPreparation('carol', 'private');
  assert.match(JSON.stringify(await f.run(task('carol'))), /runtime_setup_pending/);
  assert.deepEqual(f.stops, []);
  f.pool.validateRetainedStorage = async id => { if (id === alice) throw new Error('foreign consumer'); };
  assert.equal((await f.run(task('dave'))).at(-1)?.type, 'task.complete');
  assert.deepEqual(f.stops, [bob]);
  assert.equal(f.store.removal(alice), undefined);
});

test('cancellation during removal preflight releases the waiter and preserves the victim', async t => {
  const f = await retentionFixture(t, { maxScopes: 1, retention: { evictWhenFull: true, minIdleMs: 0 } });
  await f.run();
  const controller = new AbortController();
  let checking!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { checking = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.pool.validateRetainedStorage = async () => { checking(); await blocked; };
  const waiter = f.run(task('bob'), controller.signal);
  await entered;
  controller.abort();
  assert.match(JSON.stringify(await waiter), /runtime_canceled/);
  release();
  await flush();
  assert.deepEqual(f.stops, []);
  assert.ok(await f.store.findPrincipal('alice'));
});

test('unreadable managed input leaves the LRU workspace intact', async t => {
  const f = await retentionFixture(t, { maxScopes: 1, retention: { evictWhenFull: true, minIdleMs: 0 } });
  await f.run();
  const bob = task('bob');
  const frames = await managedDelivery.run({ readInput: async () => { throw new Error('gone'); } }, () => f.run({
    ...bob, managedInputIndices: [0], message: { ...bob.message,
      parts: [{ kind: 'file', file: { name: 'request.png', mimeType: 'image/png', uri: 'https://fixture.invalid/input' } }] },
  }));
  assert.match(JSON.stringify(frames), /invalid_attachment/);
  assert.deepEqual(f.stops, []);
  assert.ok(await f.store.findPrincipal('alice'));
});

test('slow retention admission sends working heartbeats until the execution takes over', async t => {
  const f = await retentionFixture(t, { maxScopes: 1, retention: { evictWhenFull: true, minIdleMs: 0 } });
  await f.run();
  t.mock.timers.enable({ apis: ['setInterval'] });
  let entered!: () => void, release!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.pool.validateRetainedStorage = async () => { entered(); await blocked; };
  const frames: UpFrame[] = [];
  const work = f.backend.handle(task('bob'), frame => frames.push(frame), new AbortController().signal);
  try {
    await checking;
    for (let n = 0; n < 3; n++) t.mock.timers.tick(5000);
    assert.equal(frames.filter(frame => frame.type === 'task.status' &&
      (frame.metadata?.['vicoop.runtime'] as { phase?: string })?.phase === 'admission').length, 3);
  } finally { release(); await work; }
  const count = frames.length;
  t.mock.timers.tick(15000);
  assert.equal(frames.length, count);
});

test('empty requests cannot evict a charged caller', async t => {
  const f = await retentionFixture(t, { maxScopes: 1, retention: { evictWhenFull: true, minIdleMs: 0 } });
  await f.run();
  const bob = task('bob');
  for (const parts of [[], [{kind: 'text' as const, text: ''}]]) {
    const frames = await f.run({ ...bob, message: { ...bob.message, parts } });
    assert.match(JSON.stringify(frames.at(-1)), /empty_prompt/);
  }
  assert.deepEqual(f.stops, []);
  assert.deepEqual(await f.store.scopes(), [scopeDigest('agent', 'alice')]);
});
