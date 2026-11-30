import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import type { TaskArtifactUpdateEvent, TaskStatusUpdateEvent } from '@a2x/sdk';
import {
  CALLER_CONTEXT_CAPABILITY,
  CALLER_CONTEXT_V2_CAPABILITY,
  EXECUTION_SCOPE_V1_CAPABILITY,
  encodeFrame,
  OPENAI_COMPAT_EXTENSION_URI,
  OPERATION_APPROVAL_EXTENSION_URI,
  OPERATION_PROPOSAL_TYPE,
  parseDownFrame,
  PROTOCOL_VERSION,
  TASK_REPLAY_CAPABILITY,
} from '@vicoop-bridge/protocol';
import { Registry, type TaskSink } from './registry.js';
import { hashToken } from './token.js';
import { attachWsServer } from './ws.js';
import type { Sql } from './db.js';
import { IngressAssemblyBudget } from './ingress-assembly-budget.js';
import { ResidentArtifactBudget } from './artifact-resident-budget.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function mockSql(): Sql {
  const fn = async () => [
    {
      id: 'agent-1',
      client_id: 'client-1',
      owner_principal: 'eth:0x0',
      allowed_callers: [],
    },
  ];
  return fn as unknown as Sql;
}

// Like mockSql, but the token lookup blocks on `gate` so a test can close the
// socket while authenticateAndRegister is mid-await (#364).
function gatedSql(gate: Promise<void>): Sql {
  const fn = async () => {
    await gate;
    return [
      {
        id: 'agent-1',
        client_id: 'client-1',
        owner_principal: 'eth:0x0',
        owner_email: null,
        allowed_callers: [],
      },
    ];
  };
  return fn as unknown as Sql;
}

function makeSink(): TaskSink & {
  statuses: TaskStatusUpdateEvent[];
  artifacts: TaskArtifactUpdateEvent[];
  finished: Promise<void>;
} {
  const statuses: TaskStatusUpdateEvent[] = [];
  const artifacts: TaskArtifactUpdateEvent[] = [];
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  return {
    statuses,
    artifacts,
    finished,
    pushStatus: (event) => statuses.push(event),
    pushArtifact: (event) => artifacts.push(event),
    finish: () => resolveFinished(),
  };
}

// `await sink.finished` on its own turns any regression that stops producing a
// terminal into an infinite hang: the runner reports nothing, and CI only goes
// red on job timeout. Bound every such wait.
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForAgent(registry: Registry, agentId: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!registry.getAgent(agentId)) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${agentId} registration`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('task.fail preserves backend error code and message on status message metadata', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);

  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      protocolCapabilities: [CALLER_CONTEXT_CAPABILITY],
      identityTrust: { trustedIssuers: ['did:web:issuer.example'] },
      agentCard: {
        name: 'agent',
        version: '0.0.0',
        protocolVersion: '0.3.0',
      },
    }));
    await waitForAgent(registry, 'agent-1');
    assert.deepEqual(registry.getAgent('agent-1')?.protocolCapabilities, [
      CALLER_CONTEXT_CAPABILITY,
    ]);
    assert.deepEqual(registry.getAgent('agent-1')?.identityTrust, {
      trustedIssuers: ['did:web:issuer.example'],
    });

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'task-1',
      contextId: 'ctx-1',
      sink,
      requestedExtensions: [OPENAI_COMPAT_EXTENSION_URI],
    });

    ws.send(encodeFrame({
      type: 'task.fail',
      taskId: 'task-1',
      error: {
        code: 'rate_limited',
        message: 'slow down',
      },
    }));

    await withTimeout(sink.finished, 5_000, 'the task terminal');

    assert.equal(sink.statuses.length, 1);
    const event = sink.statuses[0]!;
    assert.equal(event.final, true);
    assert.equal(event.taskId, 'task-1');
    assert.equal(event.contextId, 'ctx-1');
    assert.equal(event.status.state, 'failed');
    assert.deepEqual(event.status.message?.parts, [{ text: 'rate_limited: slow down' }]);
    assert.deepEqual(event.status.message?.metadata, {
      [OPENAI_COMPAT_EXTENSION_URI]: {
        terminal_error: {
          code: 'rate_limited',
          message: 'slow down',
        },
      },
      error: {
        code: 'rate_limited',
        message: 'slow down',
      },
    });
    assert.deepEqual(event.status.message?.extensions, [OPENAI_COMPAT_EXTENSION_URI]);
    assert.equal(registry.getBinding('task-1'), undefined);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('a clean close during async auth leaves no zombie registration or replay grace', async () => {
  const server = createServer();
  const registry = new Registry(60_000);
  let releaseAuth!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  attachWsServer(server, { db: gatedSql(gate), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  const sink = makeSink();

  try {
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'clean-close-task',
      contextId: 'clean-close-context',
      sink,
      executionId: 'clean-close-execution',
      nextClientSeq: 0,
    });
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: {
        name: 'agent',
        version: '0.0.0',
        protocolVersion: '0.3.0',
      },
    }));

    // Let the server enter authenticateAndRegister and block on the gated
    // token lookup, then close the socket while auth is still in flight.
    await new Promise((resolve) => setTimeout(resolve, 20));
    ws.close(1000, 'client shutdown');
    await once(ws, 'close');

    // Wait for the *server-side* close handler to run — it fires shortly after
    // the client close and, with agentId still null, skips its own cleanup.
    // This ordering (close handler before auth resolves) is exactly what makes
    // the registration a zombie: nothing else will tear it down. Releasing auth
    // before this point would let the close handler observe a set agentId and
    // clean up normally, masking the bug.
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Release auth: registerAgent now runs against the already-dead socket.
    // The post-auth reconciliation must tear that entry back out and retain
    // the observed clean-close policy rather than treating a missing code as a
    // graceable network failure.
    releaseAuth();
    await withTimeout(sink.finished, 1_000, 'the clean-close task terminal');

    assert.equal(registry.getAgent('agent-1'), undefined);
    assert.equal(registry.getBinding('clean-close-task'), undefined);
    assert.equal(sink.statuses.at(-1)?.status.state, 'failed');
  } finally {
    releaseAuth();
    await closeServer(server);
  }
});

test('hello timeout remains a server verdict when async auth completes after close', async () => {
  const server = createServer();
  const registry = new Registry(60_000);
  let releaseAuth!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  attachWsServer(server, { db: gatedSql(gate), registry, helloTimeoutMs: 20 });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  const sink = makeSink();

  try {
    // Bind before the deliberately delayed registration so the late-auth
    // reconciliation has a replay-capable task whose fate exposes whether the
    // server's timeout intent survived the close event.
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'late-auth-task',
      contextId: 'late-auth-context',
      sink,
      executionId: 'late-auth-execution',
      nextClientSeq: 0,
    });

    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: {
        name: 'agent',
        version: '0.0.0',
        protocolVersion: '0.3.0',
      },
    }));

    const [code, reason] = (await once(ws, 'close')) as [number, Buffer];
    assert.equal(code, 4001);
    assert.equal(reason.toString('utf8'), 'hello timeout');

    // registerAgent now briefly installs this already-closed socket, then the
    // post-auth reconciliation unregisters it without a close code. That must
    // retain the timeout verdict and fail the task rather than granting the
    // replay grace period.
    releaseAuth();
    await withTimeout(sink.finished, 1_000, 'the late-auth task terminal');

    assert.equal(registry.getAgent('agent-1'), undefined);
    assert.equal(registry.getBinding('late-auth-task'), undefined);
    assert.equal(sink.statuses.at(-1)?.status.state, 'failed');
    assert.deepEqual(sink.statuses.at(-1)?.status.message?.parts, [
      { text: 'client disconnected mid-task' },
    ]);
  } finally {
    releaseAuth();
    ws.close();
    await closeServer(server);
  }
});

test('task.status propagates frame metadata onto the top-level TaskStatusUpdateEvent.metadata (liveness heartbeat marker)', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);

  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      agentCard: {
        name: 'agent',
        version: '0.0.0',
        protocolVersion: '0.3.0',
      },
    }));
    await waitForAgent(registry, 'agent-1');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'task-hb',
      contextId: 'ctx-hb',
      sink,
    });

    ws.send(encodeFrame({
      type: 'task.status',
      taskId: 'task-hb',
      status: { state: 'working', timestamp: '2026-06-18T00:00:00.000Z' },
      metadata: { [OPENAI_COMPAT_EXTENSION_URI]: { heartbeat: true } },
    }));

    // The status frame is non-terminal, so the sink never finishes — poll for
    // the pushed event instead.
    const deadline = Date.now() + 1_000;
    while (sink.statuses.length === 0) {
      assert.ok(Date.now() < deadline, 'timed out waiting for heartbeat status');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const event = sink.statuses[0]!;
    assert.equal(event.final, false);
    assert.equal(event.taskId, 'task-hb');
    assert.equal(event.contextId, 'ctx-hb');
    assert.equal(event.status.state, 'working');
    // Marker lands on the EVENT's top-level metadata (the surface the
    // oai2a2a codec reads), not on status.message.metadata.
    assert.deepEqual(event.metadata, {
      [OPENAI_COMPAT_EXTENSION_URI]: { heartbeat: true },
    });
    assert.equal(event.status.message, undefined);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('task.complete log carries the forwarded heartbeat count, ignoring plain working statuses (issue #414 hop-2 instrumentation)', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  const events: Array<Record<string, unknown>> = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] !== 'string') return;
    try {
      const o = JSON.parse(args[0]) as Record<string, unknown>;
      if (o && typeof o === 'object' && 'event' in o) events.push(o);
    } catch {
      // non-JSON console output — ignore
    }
  };

  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');

    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'task-hbc',
      contextId: 'ctx-hbc',
      sink: makeSink(),
    });

    const ts = '2026-06-18T00:00:00.000Z';
    const hbMeta = { [OPENAI_COMPAT_EXTENSION_URI]: { heartbeat: true } };
    // Two tagged heartbeats...
    ws.send(encodeFrame({ type: 'task.status', taskId: 'task-hbc', status: { state: 'working', timestamp: ts }, metadata: hbMeta }));
    ws.send(encodeFrame({ type: 'task.status', taskId: 'task-hbc', status: { state: 'working', timestamp: ts }, metadata: hbMeta }));
    // ...and a plain working status that must NOT be counted as a beat.
    ws.send(encodeFrame({ type: 'task.status', taskId: 'task-hbc', status: { state: 'working', timestamp: ts } }));
    ws.send(encodeFrame({ type: 'task.complete', taskId: 'task-hbc', status: { state: 'completed', timestamp: ts } }));

    const deadline = Date.now() + 1_000;
    let ev: Record<string, unknown> | undefined;
    while (!(ev = events.find((e) => e.event === 'task_completed' && e.taskId === 'task-hbc'))) {
      assert.ok(Date.now() < deadline, 'timed out waiting for task_completed');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(ev.heartbeatsForwarded, 2);
  } finally {
    console.log = origLog;
    ws.close();
    await closeServer(server);
  }
});

test('task.complete usage lands on the binding before the terminal status is delivered', async () => {
  // This is the billing input for the x402 `upto` scheme. The executor reads
  // it off the binding when it consumes the terminal event, so it has to be
  // set by the time that event is pushed — asserting it from inside the sink
  // is what pins that ordering.
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);

  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');

    let usageAtTerminal: unknown;
    const binding = {
      agentId: 'agent-1',
      taskId: 'task-usage',
      contextId: 'ctx-usage',
      sink: {
        pushStatus: () => {
          usageAtTerminal = binding.usage;
        },
        pushArtifact: () => {},
        finish: () => {},
      },
    } as Parameters<Registry['bindTask']>[0];
    registry.bindTask(binding);

    ws.send(encodeFrame({
      type: 'task.complete',
      taskId: 'task-usage',
      status: { state: 'completed', timestamp: '2026-06-18T00:00:00.000Z' },
      usage: {
        promptTokens: 1000,
        completionTokens: 200,
        cachedInputTokens: 900,
        model: 'claude-sonnet-4',
      },
    }));

    const deadline = Date.now() + 1_000;
    while (usageAtTerminal === undefined) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the terminal status');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(usageAtTerminal, {
      promptTokens: 1000,
      completionTokens: 200,
      cachedInputTokens: 900,
      model: 'claude-sonnet-4',
    });
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('a task.complete without usage leaves the binding unpriced rather than zeroed', async () => {
  // Absent must not be normalized into a zero anywhere along the path: the
  // two mean different things to the meter, and only one of them is free.
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);

  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');

    let delivered = false;
    const binding = {
      agentId: 'agent-1',
      taskId: 'task-nousage',
      contextId: 'ctx-nousage',
      sink: {
        pushStatus: () => {
          delivered = true;
        },
        pushArtifact: () => {},
        finish: () => {},
      },
    } as Parameters<Registry['bindTask']>[0];
    registry.bindTask(binding);

    ws.send(encodeFrame({
      type: 'task.complete',
      taskId: 'task-nousage',
      status: { state: 'completed', timestamp: '2026-06-18T00:00:00.000Z' },
    }));

    const deadline = Date.now() + 1_000;
    while (!delivered) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the terminal status');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(binding.usage, undefined);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('task.status without metadata leaves TaskStatusUpdateEvent.metadata unset', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);

  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'task-plain-status',
      contextId: 'ctx-plain-status',
      sink,
    });

    ws.send(encodeFrame({
      type: 'task.status',
      taskId: 'task-plain-status',
      status: { state: 'working' },
    }));

    const deadline = Date.now() + 1_000;
    while (sink.statuses.length === 0) {
      assert.ok(Date.now() < deadline, 'timed out waiting for status');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(sink.statuses[0]!.metadata, undefined);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('task.fail omits terminal error metadata when openai-compat extension was not requested', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello',
      version: PROTOCOL_VERSION,
      agentId: 'agent-1',
      token: 'token',
      agentCard: {
        name: 'agent',
        version: '0.0.0',
        protocolVersion: '0.3.0',
      },
    }));
    await waitForAgent(registry, 'agent-1');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'task-plain',
      contextId: 'ctx-plain',
      sink,
    });

    ws.send(encodeFrame({
      type: 'task.fail',
      taskId: 'task-plain',
      error: {
        code: 'rate_limited',
        message: 'slow down',
      },
    }));

    await withTimeout(sink.finished, 5_000, 'the task terminal');

    const event = sink.statuses[0]!;
    assert.equal(event.status.state, 'failed');
    assert.deepEqual(event.status.message?.parts, [{ text: 'rate_limited: slow down' }]);
    assert.equal(event.status.message?.metadata, undefined);
    assert.equal(event.status.message?.extensions, undefined);
  } finally {
    ws.close();
    await closeServer(server);
  }
});
async function waitForAgentGone(registry: Registry, agentId: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (registry.getAgent(agentId)) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${agentId} to unregister`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function helloFrame(): string {
  return encodeFrame({
    type: 'hello',
    version: PROTOCOL_VERSION,
    agentId: 'agent-1',
    token: 'token',
    protocolCapabilities: [TASK_REPLAY_CAPABILITY],
    agentCard: {
      name: 'agent',
      version: '0.0.0',
      protocolVersion: '0.3.0',
    },
  });
}

test('a task survives a proxy-style disconnect and completes on the reconnected socket', async () => {
  const server = createServer();
  const registry = new Registry(10_000);
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const first = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  let second: WebSocket | undefined;

  try {
    await once(first, 'open');
    first.send(helloFrame());
    await waitForAgent(registry, 'agent-1');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'task-1',
      contextId: 'ctx-1',
      sink,
      executionId: 'execution-1',
      nextClientSeq: 0,
    });

    registry.getAgent('agent-1')!.ws.close(1012, 'restarting');
    await waitForAgentGone(registry, 'agent-1');

    assert.ok(registry.getBinding('task-1'), 'task must be held across the disconnect');
    assert.equal(sink.statuses.length, 0, 'no premature failure may be emitted');

    second = new WebSocket(`ws://127.0.0.1:${port}/connect`);
    await once(second, 'open');
    second.send(helloFrame());
    await waitForAgent(registry, 'agent-1');

    second.send(encodeFrame({
      type: 'task.status',
      taskId: 'task-1',
      executionId: 'execution-1',
      seq: 0,
      status: { state: 'working', timestamp: new Date().toISOString() },
      metadata: { [OPENAI_COMPAT_EXTENSION_URI]: { heartbeat: true } },
    }));

    second.send(encodeFrame({
      type: 'task.complete',
      taskId: 'task-1',
      executionId: 'execution-1',
      seq: 1,
      status: {
        state: 'completed',
        timestamp: new Date().toISOString(),
        message: {
          role: 'agent',
          messageId: 'm-1',
          parts: [{ kind: 'text', text: 'the answer' }],
        },
      },
    }));

    await withTimeout(sink.finished, 5_000, 'the task terminal');

    const terminal = sink.statuses.at(-1)!;
    assert.equal(terminal.final, true);
    assert.equal(terminal.status.state, 'completed');
    assert.deepEqual(terminal.status.message?.parts, [{ text: 'the answer' }]);
    assert.ok(
      !sink.statuses.some((s) => s.status.state === 'failed'),
      'the task must never have been marked failed',
    );
    assert.equal(registry.getBinding('task-1'), undefined, 'the completed task is unbound');
  } finally {
    first.close();
    second?.close();
    await closeServer(server);
  }
});

test('an app-level close code fails in-flight tasks immediately, with no grace hold', async () => {
  const server = createServer();
  // An hour, deliberately: the point of this test is that the close code
  // reaches unregisterAgent at all. With a short grace the assertions below
  // pass either way — a severed code argument just means the hold expires into
  // a byte-identical terminal a few seconds later, and the only trace is the
  // test's own duration. Nothing here may be rescued by expiry.
  const registry = new Registry(60 * 60_000);
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);

  try {
    await once(ws, 'open');
    ws.send(helloFrame());
    await waitForAgent(registry, 'agent-1');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1',
      taskId: 'task-2',
      contextId: 'ctx-2',
      sink,
    });

    registry.getAgent('agent-1')!.ws.close(4014, 'client deleted');

    await withTimeout(sink.finished, 5_000, 'the immediate app-level-close terminal');

    const terminal = sink.statuses.at(-1)!;
    assert.equal(terminal.final, true);
    assert.equal(terminal.status.state, 'failed');
    assert.deepEqual(terminal.status.message?.parts, [{ text: 'client disconnected mid-task' }]);
    assert.equal(registry.getBinding('task-2'), undefined);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

const wsSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Two distinct agents, each with its own token — needed to prove that one
// agent cannot act on another's task.
function twoAgentSql(): Sql {
  const rows: Record<string, unknown> = {
    [hashToken('token-1')]: {
      id: 'agent-1',
      client_id: 'client-1',
      owner_principal: 'eth:0x1',
      owner_email: null,
      allowed_callers: [],
    },
    [hashToken('token-2')]: {
      id: 'agent-2',
      client_id: 'client-2',
      owner_principal: 'eth:0x2',
      owner_email: null,
      allowed_callers: [],
    },
  };
  const fn = async (_strings: TemplateStringsArray, hash: string) => {
    const row = rows[hash];
    return row ? [row] : [];
  };
  return fn as unknown as Sql;
}

function helloFrameFor(agentId: string, token: string): string {
  return encodeFrame({
    type: 'hello',
    version: PROTOCOL_VERSION,
    agentId,
    token,
    protocolCapabilities: [TASK_REPLAY_CAPABILITY],
    agentCard: { name: agentId, version: '0.0.0', protocolVersion: '0.3.0' },
  });
}

test('a duplicate replay on the reconnected socket keeps a task alive past grace', async () => {
  // The reason resume exists at all. Without it the hold would expire on its
  // original deadline no matter how obviously alive the client is, which would
  // cap every task at the grace window rather than merely deciding how long to
  // wait for a client that may be dead. An ack can be lost after the server
  // accepts a frame, so the first replay on the new socket may be a duplicate;
  // that still proves the execution recovered and must cancel the hold.
  const server = createServer();
  const registry = new Registry(60);
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const first = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  let second: WebSocket | undefined;

  try {
    await once(first, 'open');
    first.send(helloFrame());
    await waitForAgent(registry, 'agent-1');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-3', contextId: 'ctx-3', sink,
      // Model seq=0 as already accepted on the lost socket, with only its ack
      // lost. The reconnect therefore replays seq=0 while the server expects 1.
      executionId: 'execution-3', nextClientSeq: 1,
    });

    registry.getAgent('agent-1')!.ws.close(1012, 'restarting');
    await waitForAgentGone(registry, 'agent-1');

    second = new WebSocket(`ws://127.0.0.1:${port}/connect`);
    await once(second, 'open');
    second.send(helloFrame());
    await waitForAgent(registry, 'agent-1');

    // Duplicate seq=0, well inside the window — this must still cancel the hold.
    second.send(encodeFrame({
      type: 'task.status',
      taskId: 'task-3',
      executionId: 'execution-3',
      seq: 0,
      status: { state: 'working', timestamp: new Date().toISOString() },
      metadata: { [OPENAI_COMPAT_EXTENSION_URI]: { heartbeat: true } },
    }));

    // Now work well past the original deadline before answering.
    await wsSleep(150);
    assert.ok(registry.getBinding('task-3'), 'the resumed task expired anyway');

    second.send(encodeFrame({
      type: 'task.complete',
      taskId: 'task-3',
      executionId: 'execution-3',
      seq: 1,
      status: {
        state: 'completed',
        timestamp: new Date().toISOString(),
        message: { role: 'agent', messageId: 'm-3', parts: [{ kind: 'text', text: 'late answer' }] },
      },
    }));

    await withTimeout(sink.finished, 5_000, 'the task terminal');

    const terminal = sink.statuses.at(-1)!;
    assert.equal(terminal.status.state, 'completed');
    assert.deepEqual(terminal.status.message?.parts, [{ text: 'late answer' }]);
  } finally {
    first.close();
    second?.close();
    await closeServer(server);
  }
});

test('an agent cannot push frames into another agent\'s task', async () => {
  // `getBinding` keys on taskId alone, so the handlers must check ownership
  // themselves. The grace hold makes this load-bearing: a held binding stays
  // resolvable for the whole window while its owner is offline and cannot
  // contradict a forged terminal written in its name.
  const server = createServer();
  const registry = new Registry(10_000);
  attachWsServer(server, { db: twoAgentSql(), registry });
  const port = await listen(server);
  const victim = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  // Connect one at a time. Opening both up front and awaiting them in sequence
  // deadlocks: the second socket fires 'open' while we are awaiting the first,
  // and `once()` then waits forever for a second 'open' that never comes.
  let attacker: WebSocket | undefined;
  const eventNames: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] !== 'string') return;
    try {
      const event = (JSON.parse(args[0]) as { event?: unknown }).event;
      if (typeof event === 'string') eventNames.push(event);
    } catch {
      // Ignore non-JSON console output.
    }
  };

  try {
    await once(victim, 'open');
    victim.send(helloFrameFor('agent-1', 'token-1'));
    await waitForAgent(registry, 'agent-1');

    attacker = new WebSocket(`ws://127.0.0.1:${port}/connect`);
    await once(attacker, 'open');
    attacker.send(helloFrameFor('agent-2', 'token-2'));
    await waitForAgent(registry, 'agent-2');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'victim-task', contextId: 'ctx-v', sink,
      executionId: 'execution-victim', nextClientSeq: 0,
    });

    // The victim drops mid-task; its binding is now held and still resolvable.
    registry.getAgent('agent-1')!.ws.close(1012, 'restarting');
    await waitForAgentGone(registry, 'agent-1');

    // agent-2 forges a terminal — and reported usage — for agent-1's task.
    attacker.send(encodeFrame({
      type: 'task.complete',
      taskId: 'victim-task',
      executionId: 'execution-victim',
      seq: 0,
      usage: { promptTokens: 999_999, completionTokens: 999_999 },
      status: {
        state: 'completed',
        timestamp: new Date().toISOString(),
        message: { role: 'agent', messageId: 'm-x', parts: [{ kind: 'text', text: 'forged' }] },
      },
    }));
    attacker.send(encodeFrame({
      type: 'task.fail',
      taskId: 'victim-task',
      executionId: 'execution-victim',
      seq: 0,
      error: { code: 'forged', message: 'forged' },
    }));

    // Give both frames time to be processed and rejected.
    await wsSleep(60);

    assert.deepEqual(sink.statuses, [], 'a foreign agent wrote into the victim task');
    assert.deepEqual(sink.artifacts, []);
    assert.ok(registry.getBinding('victim-task'), 'the victim task must still be held');
    assert.equal(eventNames.filter((name) => name === 'binding_owner_mismatch').length, 2);
    assert.equal(eventNames.filter((name) => name === 'dropped_terminal_frame').length, 0);

    // The rightful owner comes back and completes it normally.
    const recovered = new WebSocket(`ws://127.0.0.1:${port}/connect`);
    try {
      await once(recovered, 'open');
      recovered.send(helloFrameFor('agent-1', 'token-1'));
      await waitForAgent(registry, 'agent-1');
      recovered.send(encodeFrame({
        type: 'task.complete',
        taskId: 'victim-task',
        executionId: 'execution-victim',
        seq: 0,
        status: {
          state: 'completed',
          timestamp: new Date().toISOString(),
          message: { role: 'agent', messageId: 'm-ok', parts: [{ kind: 'text', text: 'real answer' }] },
        },
      }));
      await withTimeout(sink.finished, 5_000, 'the task terminal');
      // Re-read through the typed alias: the `deepEqual(…, [])` above narrows
      // `sink.statuses` to never[] for the rest of this block.
      const delivered: TaskStatusUpdateEvent[] = sink.statuses;
      const terminal = delivered.at(-1)!;
      assert.equal(terminal.status.state, 'completed');
      assert.deepEqual(terminal.status.message?.parts, [{ text: 'real answer' }]);
    } finally {
      recovered.close();
    }
  } finally {
    console.log = origLog;
    victim.close();
    attacker?.close();
    await closeServer(server);
  }
});

test('a live duplicate-token collision is held against real sockets, then expires as superseded', async () => {
  // Deliberately real WebSockets rather than the registry stub. The collision
  // branch used to read `readyState` around its own `close()` call, and `ws`
  // mutates readyState synchronously inside close() — a hand-rolled stub can
  // model that wrongly and certify a branch production never takes, which is
  // exactly what happened once already.
  //
  // The contract now: a same-token reconnect is HELD even when the displaced
  // socket is unmistakably live, because "looks live" cannot distinguish a
  // rival daemon from the very client that is reconnecting. An unreclaimed hold
  // then expires into this path's own `superseded` terminal.
  const server = createServer();
  const registry = new Registry(60);
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const first = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  // Connect one at a time; see the note in the ownership test above.
  let second: WebSocket | undefined;

  try {
    await once(first, 'open');
    first.send(helloFrame());
    await waitForAgent(registry, 'agent-1');
    const firstConn = registry.getAgent('agent-1');
    assert.equal(firstConn!.ws.readyState, firstConn!.ws.OPEN, 'precondition: displaced socket live');

    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-4', contextId: 'ctx-4', sink,
      executionId: 'execution-4', nextClientSeq: 0,
    });

    second = new WebSocket(`ws://127.0.0.1:${port}/connect`);
    await once(second, 'open');
    second.send(helloFrameFor('agent-1', 'token'));
    const deadline = Date.now() + 1_000;
    while (registry.getAgent('agent-1') === firstConn) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the collision swap');
      await wsSleep(5);
    }

    // Not killed on the spot — this is the whole point.
    assert.ok(registry.getBinding('task-4'), 'a live-looking collision must still be held');
    assert.deepEqual(sink.statuses, [], 'no premature terminal');

    await withTimeout(sink.finished, 5_000, 'the collision hold to expire');

    const terminal: TaskStatusUpdateEvent[] = sink.statuses;
    const last = terminal.at(-1)!;
    assert.equal(last.final, true);
    assert.equal(last.status.state, 'failed');
    assert.deepEqual(last.status.message?.parts, [
      { text: 'superseded by a reconnect from the same client token' },
    ]);
    assert.equal(registry.getBinding('task-4'), undefined);
  } finally {
    first.close();
    second?.close();
    await closeServer(server);
  }
});

test('a pre-auth task frame is rejected with an actionable hello-first reason', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);

  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'task.fail', taskId: 'pre-auth-task',
      error: { code: 'too_early', message: 'too early' },
    }));
    const [code, reason] = (await once(ws, 'close')) as [number, Buffer];
    assert.equal(code, 4003);
    assert.equal(reason.toString('utf8'), 'expected hello before task frames');
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('a message past the ingress cap is refused by the transport, never assembled', async () => {
  // The pre-auth byte budget can only be charged once `ws` has already built
  // the message, so without an ingress cap the library's 100 MiB default is
  // what an unauthenticated peer can make each connection hold before we ever
  // look. This asserts the transport itself refuses it: close 1009, the
  // WebSocket "message too big" code, rather than our own 4002.
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`, { maxPayload: 0 });

  try {
    await once(ws, 'open');
    ws.send('{"pad":"' + 'z'.repeat(17 * 1024 * 1024) + '"}');
    const [code] = (await once(ws, 'close')) as [number, Buffer];
    assert.equal(code, 1009, 'the transport must reject an over-cap payload');
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('task-replay-v1 is acknowledged only after authentication', async () => {
  const server = createServer();
  const registry = new Registry(12_345);
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    const ack = once(ws, 'message');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    const [raw] = (await ack) as [Buffer];
    const frame = parseDownFrame(raw.toString('utf8'));
    assert.equal(frame.type, 'hello.ack');
    if (frame.type === 'hello.ack') {
      assert.deepEqual(frame.protocolCapabilities, [TASK_REPLAY_CAPABILITY]);
      assert.equal(frame.disconnectGraceMs, 12_345);
    }
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('sequenced task frames are acknowledged, deduplicated, and completed once', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  const down: ReturnType<typeof parseDownFrame>[] = [];
  ws.on('message', (raw) => down.push(parseDownFrame(raw.toString('utf8'))));
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');
    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-seq', contextId: 'ctx', sink,
      executionId: 'execution-seq', nextClientSeq: 0,
    });
    const artifact = encodeFrame({
      type: 'task.artifact', taskId: 'task-seq', executionId: 'execution-seq', seq: 0,
      artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'once' }] },
    });
    ws.send(artifact);
    ws.send(artifact);
    ws.send(encodeFrame({
      type: 'task.complete', taskId: 'task-seq', executionId: 'execution-seq', seq: 1,
      status: { state: 'completed' },
    }));
    await withTimeout(sink.finished, 5_000, 'sequenced terminal');
    assert.equal(sink.artifacts.length, 1);
    assert.equal(sink.statuses.filter((status) => status.final).length, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      down.filter((frame) => frame.type === 'task.ack').map((frame) =>
        frame.type === 'task.ack' ? frame.acceptedSeq : -1),
      [0, 0, 1],
    );
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('operation artifacts require the active execution grant before forwarding', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({ type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY], agentCard: { name: 'agent', version: '1', protocolVersion: '0.3.0' } }));
    await waitForAgent(registry, 'agent-1');
    const conn = registry.getAgent('agent-1')!;
    conn.ownerRevision = 4;
    for (const scenario of ['allowed', 'untagged', 'unnegotiated', 'other-operation', 'old-owner', 'removed-grant', 'chunk',
      'direct-grant', 'public', 'public-removed', 'direct-removed']) {
      const grantKey = scenario.startsWith('public') ? 'public' : scenario.startsWith('direct') ? 'google:domain:example.com' : 'requester';
      conn.allowedCallers = scenario === 'public' ? [] : ['removed-grant', 'direct-removed', 'public-removed'].includes(scenario) ? ['other'] : [grantKey];
      const accepts = ['allowed', 'direct-grant', 'public'].includes(scenario);
      const sink = makeSink();
      registry.bindTask({ agentId: conn.agentId, taskId: scenario, contextId: 'ctx', sink,
        executionId: scenario, nextClientSeq: 0,
        operationGrant: scenario === 'unnegotiated' ? undefined :
          { names: ['merge-pr'], ownerRevision: scenario === 'old-owner' ? 3 : 4, grantKey } });
      ws.send(encodeFrame({ type: 'task.artifact', taskId: scenario, executionId: scenario, seq: 0,
        lastChunk: scenario !== 'chunk', artifact: { artifactId: 'proposal', extensions: scenario === 'untagged' ? [] : [OPERATION_APPROVAL_EXTENSION_URI],
          parts: [{ kind: 'data', data: { type: OPERATION_PROPOSAL_TYPE,
            operation: scenario === 'other-operation' ? 'sync' : 'merge-pr', arguments: {} } }] } }));
      if (accepts) ws.send(encodeFrame({ type: 'task.complete', taskId: scenario, executionId: scenario,
        seq: 1, status: { state: 'completed' } }));
      await withTimeout(sink.finished, 5000, scenario);
      assert.equal(sink.artifacts.length, accepts ? 1 : 0);
    }
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('a sequence gap fails closed without forwarding the suffix', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');
    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-gap', contextId: 'ctx', sink,
      executionId: 'execution-gap', nextClientSeq: 0,
    });
    ws.send(encodeFrame({
      type: 'task.artifact', taskId: 'task-gap', executionId: 'execution-gap', seq: 1,
      artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'suffix' }] },
    }));
    await withTimeout(sink.finished, 5_000, 'gap failure');
    assert.equal(sink.artifacts.length, 0);
    assert.equal(sink.statuses.at(-1)?.status.state, 'failed');
    assert.deepEqual(sink.statuses.at(-1)?.status.message?.parts, [
      { text: 'client frame sequence gap: expected 0, received 1' },
    ]);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('a replay-capable frame without a sequence fails closed with a distinct error', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');
    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-no-seq', contextId: 'ctx', sink,
      executionId: 'execution-no-seq', nextClientSeq: 0,
    });
    ws.send(encodeFrame({
      type: 'task.artifact', taskId: 'task-no-seq', executionId: 'execution-no-seq',
      artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'unsequenced' }] },
    }));
    await withTimeout(sink.finished, 5_000, 'missing sequence failure');
    assert.equal(sink.artifacts.length, 0);
    assert.equal(sink.statuses.at(-1)?.status.state, 'failed');
    assert.deepEqual(sink.statuses.at(-1)?.status.message?.parts, [
      { text: 'client frame sequence is required for a replay-capable execution' },
    ]);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('a replay-capable frame without an execution ID fails closed', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');
    const sink = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-no-execution', contextId: 'ctx', sink,
      executionId: 'execution-required', nextClientSeq: 0,
    });
    ws.send(encodeFrame({
      type: 'task.artifact', taskId: 'task-no-execution',
      artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'unscoped' }] },
    }));
    await withTimeout(sink.finished, 5_000, 'missing execution ID failure');
    assert.equal(sink.artifacts.length, 0);
    assert.equal(sink.statuses.at(-1)?.status.state, 'failed');
    assert.deepEqual(sink.statuses.at(-1)?.status.message?.parts, [
      { text: 'client frame execution id is required for a replay-capable execution' },
    ]);
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('a terminal replay from an old execution cannot complete a reused taskId', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    const helloAck = once(ws, 'message');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY],
      agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await withTimeout(helloAck, 5_000, 'hello acknowledgement');
    await waitForAgent(registry, 'agent-1');
    const first = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-reuse', contextId: 'ctx-1', sink: first,
      executionId: 'execution-old', nextClientSeq: 0,
    });
    const firstTerminalAck = once(ws, 'message');
    ws.send(encodeFrame({
      type: 'task.complete', taskId: 'task-reuse', executionId: 'execution-old', seq: 0,
      status: { state: 'completed' },
    }));
    await withTimeout(first.finished, 5_000, 'first terminal');
    const [firstAckRaw] = await withTimeout(
      firstTerminalAck,
      5_000,
      'first terminal acknowledgement',
    ) as [Buffer];
    assert.deepEqual(parseDownFrame(firstAckRaw.toString('utf8')), {
      type: 'task.ack', taskId: 'task-reuse', executionId: 'execution-old', acceptedSeq: 0,
    });

    const second = makeSink();
    registry.bindTask({
      agentId: 'agent-1', taskId: 'task-reuse', contextId: 'ctx-2', sink: second,
      executionId: 'execution-new', nextClientSeq: 0,
    });
    const replayAck = once(ws, 'message');
    ws.send(encodeFrame({
      type: 'task.complete', taskId: 'task-reuse', executionId: 'execution-old', seq: 0,
      status: { state: 'completed' },
    }));
    const [replayAckRaw] = await withTimeout(
      replayAck,
      5_000,
      'terminal receipt acknowledgement',
    ) as [Buffer];
    assert.deepEqual(parseDownFrame(replayAckRaw.toString('utf8')), {
      type: 'task.ack', taskId: 'task-reuse', executionId: 'execution-old', acceptedSeq: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(second.statuses.length, 0, 'old terminal must not touch the new binding');
    ws.send(encodeFrame({
      type: 'task.complete', taskId: 'task-reuse', executionId: 'execution-new', seq: 0,
      status: { state: 'completed' },
    }));
    await withTimeout(second.finished, 5_000, 'new terminal');
    assert.equal(second.statuses.at(-1)?.status.state, 'completed');
  } finally {
    ws.close();
    await closeServer(server);
  }
});


test('execution scope acknowledgement requires the full capability set', async () => {
  for (const callerV2 of [false, true]) for (const federated of [false, true]) {
    const server = createServer();
    const registry = new Registry();
    attachWsServer(server, { db: mockSql(), registry });
    const port = await listen(server);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
    try {
      await once(ws, 'open');
      const ack = once(ws, 'message');
      ws.send(encodeFrame({
        type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
        protocolCapabilities: [TASK_REPLAY_CAPABILITY, EXECUTION_SCOPE_V1_CAPABILITY, 'caller-runtime-v1',
          ...(callerV2 ? [CALLER_CONTEXT_V2_CAPABILITY] : []),
          ...(federated ? ['federated-execution-scope-v1'] : [])],
        agentCard: { name: 'agent', version: '0.0.0', protocolVersion: '0.3.0' },
      }));
      const [raw] = await withTimeout(ack, 5_000, 'scope acknowledgement');
      const frame = parseDownFrame(raw.toString());
      assert.equal(frame.type, 'hello.ack');
      if (frame.type === 'hello.ack') {
        assert.equal(frame.protocolCapabilities.includes(EXECUTION_SCOPE_V1_CAPABILITY), callerV2);
        assert.equal(frame.protocolCapabilities.includes('caller-runtime-v1'), callerV2);
        assert.equal(frame.protocolCapabilities.includes('federated-execution-scope-v1'), callerV2 && federated);
        assert.equal(frame.protocolCapabilities.includes(CALLER_CONTEXT_V2_CAPABILITY), callerV2);
      }
    } finally {
      ws.close();
      await closeServer(server);
    }
  }
});


test('legacy hello without protocol capabilities registers and processes task frames', async () => {
  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({ type: 'hello', version: PROTOCOL_VERSION,
      agentId: 'agent-1', token: 'token',
      agentCard: { name: 'legacy', version: '0.0.0', protocolVersion: '0.3.0' },
    }));
    await waitForAgent(registry, 'agent-1');
    assert.equal(ws.readyState, WebSocket.OPEN);
    const sink = makeSink();
    registry.bindTask({ agentId: 'agent-1', taskId: 'legacy-task', contextId: 'legacy-context', sink });
    ws.send(encodeFrame({ type: 'task.fail', taskId: 'legacy-task',
      error: { code: 'test', message: 'legacy transport works' },
    }));
    await withTimeout(sink.finished, 5000, 'legacy task terminal');
    assert.equal(sink.statuses[0]?.status.state, 'failed');
  } finally {
    ws.close();
    await closeServer(server);
  }
});

test('remote approval frames negotiate, preserve auth-required through heartbeats, and acknowledge consumption', async () => {
  const { REMOTE_APPROVAL_CAPABILITY, APPROVAL_EXTENSION_URI } = await import('@vicoop-bridge/protocol');
  const { randomUUID } = await import('node:crypto');
  const server = createServer(); const registry = new Registry();
  attachWsServer(server, { db: mockSql(), registry });
  const port = await listen(server); const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  const received: ReturnType<typeof parseDownFrame>[] = [];
  ws.on('message', raw => received.push(parseDownFrame(raw.toString())));
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 100 && !f(); i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(f());
  };
  const sink = makeSink();
  const b = { agentId: 'agent-1', taskId: 'approval-task', executionId: 'approval-execution', nextClientSeq: 0, contextId: 'ctx', sink };
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({ type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      protocolCapabilities: [TASK_REPLAY_CAPABILITY, REMOTE_APPROVAL_CAPABILITY],
      agentCard: { name: 'agent', version: '1', protocolVersion: '0.3.0' } }));
    await until(() => received.some(f => f.type === 'hello.ack'));
    assert.ok(received.some(f => f.type === 'hello.ack' && f.protocolCapabilities.includes(REMOTE_APPROVAL_CAPABILITY)));
    registry.bindTask(b);
    const requestId = randomUUID();
    ws.send(encodeFrame({ type: 'approval.request', taskId: b.taskId, executionId: b.executionId, seq: 0,
      request: { requestId, toolName: 'Bash', input: { command: 'echo hi' }, expiresAt: new Date(Date.now() + 60_000).toISOString() } }));
    await until(() => sink.statuses.length === 1);
    assert.equal(sink.statuses[0].status.state, 'auth-required');
    assert.ok(sink.statuses[0].status.message?.metadata?.[APPROVAL_EXTENSION_URI]);
    ws.send(encodeFrame({ type: 'task.status', taskId: b.taskId, executionId: b.executionId, seq: 1,
      status: { state: 'working' }, metadata: { [OPENAI_COMPAT_EXTENSION_URI]: { heartbeat: true } } }));
    await until(() => sink.statuses.length === 2);
    assert.equal(sink.statuses[1].status.state, 'auth-required');
    registry.approvals.decide(requestId, 'allow_once', 'eth:0x0');
    await until(() => received.some(f => f.type === 'approval.resolve'));
    ws.send(encodeFrame({ type: 'approval.received', taskId: b.taskId, executionId: b.executionId, seq: 2, requestId, decision: 'allow_once' }));
    await until(() => sink.statuses.length === 3);
    assert.equal(sink.statuses[2].status.state, 'working');
    assert.equal(registry.approvals.list().length, 0);
  } finally { registry.unbindTask(b.taskId, b); ws.close(); await once(ws, 'close'); await closeServer(server); }
});

test('outbound signing uses the live token registration without a Task and stops after revocation', async () => {
  const registry = new Registry();
  const server = createServer();
  const registration = { id: 'agent-1', client_id: 'client-1', owner_revision: '3', publication_revision: '5', can_publish: true, allowed_callers: [],
    owner_principal: 'owner' };
  let valid = true;
  const db = (async (_: unknown, hash: string) => valid && hash === hashToken('token') ? [registration] : []) as unknown as Sql;
  let issued = 0;
  let prepared = 0;
  attachWsServer(server, { registry, db, async prepareOutboundRegistration(row, tokenHash) {
    assert.equal(row.publication_revision, '5');
    assert.equal(tokenHash, hashToken('token'));
    prepared++;
  }, outboundSigner(request, row, tokenHash) {
    assert.equal(row.id, 'agent-1');
    assert.equal(tokenHash, hashToken('token'));
    issued++;
    return { 'content-type': 'application/json', 'content-digest': request.digest,
      'signature-agent': 'sig1="https://agents.example/' + row.id + '"', 'signature-input': 'test', signature: 'test' };
  } });
  const ws = new WebSocket('ws://127.0.0.1:' + await listen(server) + '/connect');
  async function exchange(frame: unknown) {
    const received = withTimeout(once(ws, 'message'), 2000, 'response');
    ws.send(JSON.stringify(frame));
    return JSON.parse((await received)[0].toString());
  }
  try {
    await once(ws, 'open');
    const hello = JSON.parse(helloFrame());
    hello.protocolCapabilities.push('publication-web-bot-auth-draft-01');
    assert.ok((await exchange(hello)).protocolCapabilities.includes('publication-web-bot-auth-draft-01'));
    const frame = { type: 'outbound.sign', requestId: crypto.randomUUID(), request: {
      target: 'https://receiver.example/a2a', digest: Buffer.alloc(32).toString('base64'),
    } };
    assert.equal((await exchange(frame)).headers['signature-agent'], 'sig1="https://agents.example/agent-1"');
    assert.equal(prepared, 1);
    registration.can_publish = false;
    assert.equal((await exchange(frame)).headers, null);
    valid = false;
    assert.equal((await exchange(frame)).headers, null);
    assert.equal(issued, 1);
    const closed = once(ws, 'close');
    ws.send(JSON.stringify({ ...frame, request: { ...frame.request, agentId: 'another' } }));
    const [code, reason] = await withTimeout(closed, 2000, 'protocol error');
    assert.equal(code, 4002);
    assert.equal(reason.toString(), 'invalid protocol frame');
  } finally {
    ws.terminate();
    await closeServer(server);
  }
});

// Issue #640: after a server restart the client replays frames for executions
// this process never bound. Answer each such execution once with an
// execution-scoped cancel — but only for the agent that owns the stored task.
test('a replayed frame for an unknown execution gets one task.cancel, only for the owning agent', async (t) => {
  const events: Record<string, unknown>[] = [];
  t.mock.method(console, 'log', (line: unknown) => {
    try {
      const parsed = JSON.parse(String(line)) as Record<string, unknown>;
      if (typeof parsed.event === 'string') events.push(parsed);
    } catch { /* not a structured event */ }
  });
  const agents: Record<string, unknown> = {
    [hashToken('token-1')]: { id: 'agent-1', client_id: 'client-1', owner_principal: 'eth:0x1', owner_email: null, allowed_callers: [] },
    [hashToken('token-2')]: { id: 'agent-2', client_id: 'client-2', owner_principal: 'eth:0x2', owner_email: null, allowed_callers: [] },
  };
  const owners: Record<string, string | null> = { 'orphan-1': 'agent-1', 'legacy-1': null };
  const ownerLookups: string[] = [];
  const sql = (async (strings: TemplateStringsArray, value: string) => {
    if (strings.join('?').includes('infra.a2a_tasks')) {
      ownerLookups.push(value);
      return value in owners ? [{ owner_agent: owners[value] }] : [];
    }
    const row = agents[value];
    return row ? [row] : [];
  }) as unknown as Sql;

  const server = createServer();
  const registry = new Registry();
  attachWsServer(server, { db: sql, registry });
  const port = await listen(server);
  const connect = async (agentId: string, token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
    const received: ReturnType<typeof parseDownFrame>[] = [];
    ws.on('message', (raw) => received.push(parseDownFrame(raw.toString())));
    await once(ws, 'open');
    ws.send(helloFrameFor(agentId, token));
    await waitForAgent(registry, agentId);
    await wsSleep(20); // let hello.ack land
    return { ws, received };
  };
  const owner = await connect('agent-1', 'token-1');
  const foreign = await connect('agent-2', 'token-2');
  const cancels = (received: ReturnType<typeof parseDownFrame>[]) =>
    received.filter((frame) => frame.type === 'task.cancel');
  const unknownEvents = () => events.filter((e) => e.event === 'unknown_execution_frame');
  const now = () => new Date().toISOString();

  try {
    // A replay burst: progress, output and the terminal of one dead execution.
    owner.ws.send(encodeFrame({ type: 'task.status', taskId: 'orphan-1', executionId: 'exec-dead', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    owner.ws.send(encodeFrame({ type: 'task.artifact', taskId: 'orphan-1', executionId: 'exec-dead', seq: 1,
      artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'x' }] } }));
    owner.ws.send(encodeFrame({ type: 'task.complete', taskId: 'orphan-1', executionId: 'exec-dead', seq: 2,
      status: { state: 'completed', timestamp: now() } }));
    await wsSleep(100);
    assert.deepEqual(cancels(owner.received), [
      { type: 'task.cancel', trigger: 'unknown_execution', taskId: 'orphan-1', executionId: 'exec-dead' },
    ]);
    assert.deepEqual(ownerLookups, ['orphan-1'], 'one lookup per execution, not per frame');
    assert.deepEqual(unknownEvents().map((e) => [e.outcome, e.taskId, e.executionId, e.kind]), [
      ['cancel_sent', 'orphan-1', 'exec-dead', 'task.status'],
    ]);
    // The existing terminal-drop diagnostic is unchanged.
    assert.ok(events.some((e) => e.event === 'dropped_terminal_frame' && e.taskId === 'orphan-1'));

    // A live binding keeps the normal path, and a stale generation of a live
    // task keeps the execution_id_mismatch path. Neither gets a cancel.
    const live = makeSink();
    registry.bindTask({ agentId: 'agent-1', taskId: 'live-1', contextId: 'ctx', sink: live,
      executionId: 'exec-live', nextClientSeq: 0 });
    owner.ws.send(encodeFrame({ type: 'task.status', taskId: 'live-1', executionId: 'exec-live', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    owner.ws.send(encodeFrame({ type: 'task.status', taskId: 'live-1', executionId: 'exec-stale', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    await wsSleep(100);
    assert.equal(live.statuses.length, 1);
    assert.ok(owner.received.some((frame) => frame.type === 'task.ack' && frame.executionId === 'exec-live'));
    assert.ok(events.some((e) => e.event === 'execution_id_mismatch' && e.executionId === 'exec-stale'));
    assert.equal(cancels(owner.received).length, 1);

    // Another agent naming the owner's task (or a task nobody owns) gets nothing.
    foreign.ws.send(encodeFrame({ type: 'task.status', taskId: 'orphan-1', executionId: 'exec-foreign', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    foreign.ws.send(encodeFrame({ type: 'task.status', taskId: 'legacy-1', executionId: 'exec-legacy', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    foreign.ws.send(encodeFrame({ type: 'task.status', taskId: 'missing-1', executionId: 'exec-missing', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    await wsSleep(100);
    assert.deepEqual(cancels(foreign.received), []);
    assert.deepEqual(cancels(owner.received).length, 1);
    assert.deepEqual(unknownEvents().slice(1).map((e) => [e.agentId, e.taskId, e.outcome]), [
      ['agent-2', 'orphan-1', 'not_owner'],
      ['agent-2', 'legacy-1', 'not_owner'],
      ['agent-2', 'missing-1', 'task_not_found'],
    ]);

    // Dedupe is per (taskId, executionId): a first frame naming a missing task
    // must not suppress the cancel for the same executionId on an owned task.
    owner.ws.send(encodeFrame({ type: 'task.status', taskId: 'missing-2', executionId: 'exec-shared', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    await wsSleep(50);
    owner.ws.send(encodeFrame({ type: 'task.status', taskId: 'orphan-1', executionId: 'exec-shared', seq: 0,
      status: { state: 'working', timestamp: now() } }));
    owner.ws.send(encodeFrame({ type: 'task.status', taskId: 'orphan-1', executionId: 'exec-shared', seq: 1,
      status: { state: 'working', timestamp: now() } }));
    await wsSleep(100);
    assert.deepEqual(cancels(owner.received).slice(1), [
      { type: 'task.cancel', trigger: 'unknown_execution', taskId: 'orphan-1', executionId: 'exec-shared' },
    ]);
  } finally {
    owner.ws.close();
    foreign.ws.close();
    await closeServer(server);
  }
});

test('a hello larger than the pre-auth ingress cap is cut off before it is assembled', async () => {
  const registry = new Registry();
  const server = createServer();
  const ingressBudget = new IngressAssemblyBudget({ processCapBytes: 64 * 1024 * 1024, preAuthCapBytes: 16 * 1024 });
  attachWsServer(server, { db: mockSql(), registry, ingressBudget });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    const closed = once(ws, 'close');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      agentCard: { name: 'x'.repeat(2 * 1024 * 1024), version: '1' },
    } as never));
    const [code] = await withTimeout(closed, 2_000, 'the oversized hello to be cut off');
    assert.equal(code, 1006, 'terminated, not answered');
    assert.equal(registry.getAgent('agent-1'), undefined);
    assert.equal(ingressBudget.stats().evictions, 1);
    assert.equal(ingressBudget.stats().connections, 0);
  } finally {
    ws.terminate();
    await closeServer(server);
  }
});

test('an authenticated connection is released from ingress tracking on close and may send large frames', async () => {
  const registry = new Registry();
  const server = createServer();
  const ingressBudget = new IngressAssemblyBudget({ processCapBytes: 64 * 1024 * 1024, preAuthCapBytes: 16 * 1024 });
  attachWsServer(server, { db: mockSql(), registry, ingressBudget });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      agentCard: { name: 'agent', version: '1' },
    } as never));
    await waitForAgent(registry, 'agent-1');
    const sink = makeSink();
    registry.bindTask({ taskId: 'big-1', contextId: 'ctx', agentId: 'agent-1', sink } as never);
    ws.send(encodeFrame({
      type: 'task.artifact', taskId: 'big-1',
      artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'y'.repeat(1024 * 1024) }] },
    } as never));
    const deadline = Date.now() + 2_000;
    while (sink.artifacts.length === 0) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the artifact');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(ingressBudget.stats().evictions, 0);
    assert.equal(ingressBudget.pendingBytes, 0, 'nothing pending once the message completed');
    const closed = once(ws, 'close');
    ws.close();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ingressBudget.stats().connections, 0);
  } finally {
    ws.terminate();
    await closeServer(server);
  }
});

test('a reconnecting agent that the resident budget still has paused gets its new socket paused', async () => {
  const registry = new Registry();
  const server = createServer();
  const residentBudget = new ResidentArtifactBudget({
    processCapBytes: 1000, perAgentCapBytes: 400, resumeFraction: 0.5, pauseDeadlineMs: 0,
  });
  let pauses = 0;
  const residency = residentBudget.registerTask({
    agentId: 'agent-1', taskId: 't1', onShed: () => {},
    intake: { pause: () => { pauses++; }, resume: () => {} },
  });
  residency.charge(500);
  assert.equal(pauses, 1);
  attachWsServer(server, { db: mockSql(), registry, residentBudget });
  const port = await listen(server);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  try {
    await once(ws, 'open');
    ws.send(encodeFrame({
      type: 'hello', version: PROTOCOL_VERSION, agentId: 'agent-1', token: 'token',
      agentCard: { name: 'agent', version: '1' },
    } as never));
    await waitForAgent(registry, 'agent-1');
    assert.equal(pauses, 2, 'the pause was re-applied for the new socket');
  } finally {
    ws.terminate();
    await closeServer(server);
  }
});
