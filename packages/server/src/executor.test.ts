import { test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createDb } from './db.js';
import { PostgresTaskStore } from './postgres-task-store.js';
import { executionWriter } from './execution-marker.js';
import assert from 'node:assert/strict';
import type { WebSocket } from 'ws';
import {
  InMemoryTaskStore,
  A2XServer,
  DefaultRequestHandler,
  TaskNotCancelableError,
  TaskState,
  type Artifact,
  type Message,
  type Task,
  type TaskStatusUpdateEvent,
  type TaskStore,
} from '@a2x/sdk';
import {
  CALLER_CONTEXT_CAPABILITY,
  formatFederatedPrincipal,
  EXECUTION_SCOPE_V1_CAPABILITY,
  CALLER_CONTEXT_V2_CAPABILITY,
  OPENAI_COMPAT_EXTENSION_URI,
  OPERATION_APPROVAL_EXTENSION_URI,
  parseDownFrame,
  TASK_REPLAY_CAPABILITY,
  type AgentCard,
} from '@vicoop-bridge/protocol';
import { Registry, type ClientConnection } from './registry.js';
import {
  WSForwardingExecutor,
  appendHistoryMessage,
  partsToWire,
  stripInternalMetadata,
} from './executor.js';
import { IDENTITY_VC_PRESENTED_METADATA_KEY } from './identity-vc/types.js';
import { ArtifactResidencyGate } from './artifact-ingest-gate.js';
import { ResidentArtifactBudget } from './artifact-resident-budget.js';
import type { TaskArtifactCapsConfig } from './artifact-task-caps.js';
import type { Sql } from './db.js';

// Issue #128 (B): the /agents/:id route stashes the verified caller's
// principalId on `message.metadata._principalId`. The executor must (1)
// thread that into the task binding so accept-path logs in ws.ts include
// it, and (2) strip the `_`-prefixed keys before the WS frame leaves the
// bridge. Only a capability-negotiated, transport-owned `caller` field may
// carry that verified principal to an upgraded client.

function makeAgentCard(): AgentCard {
  return {
    name: 't',
    version: '0',
    protocolVersion: '0.3.0',
  };
}

function noopTaskStore(): TaskStore {
  // The strip/binding behavior under test runs before any taskStore call,
  // and the test pushes a terminal status so the executor's persistence
  // path (taskStore.updateTask) only fires after assertions land — stubs
  // are sufficient.
  return {
    save: async () => {},
    load: async () => undefined,
    updateTask: async () => {},
  } as unknown as TaskStore;
}

function captureTaskStore(): TaskStore & { updates: unknown[] } {
  const updates: unknown[] = [];
  return {
    updates,
    save: async () => {},
    load: async () => undefined,
    updateTask: async (_taskId: string, update: unknown) => {
      updates.push(update);
    },
  } as unknown as TaskStore & { updates: unknown[] };
}

function makeWsCapture(): { ws: WebSocket; sent: string[] } {
  const sent: string[] = [];
  const ws = {
    close: () => undefined,
    send: (data: string | Buffer) =>
      sent.push(typeof data === 'string' ? data : data.toString('utf-8')),
  } as unknown as WebSocket;
  return { ws, sent };
}

test('stripInternalMetadata drops underscore-prefixed keys', () => {
  assert.deepEqual(stripInternalMetadata({ _principalId: 'eth:0xabc', foo: 'bar' }), {
    foo: 'bar',
  });
});

test('stripInternalMetadata returns undefined when only `_*` keys present', () => {
  // Important: undefined (not {}) so the executor can spread it conditionally
  // and keep the WS frame's `metadata` field absent — matching the wire shape
  // for messages that had no metadata in the first place.
  assert.equal(stripInternalMetadata({ _principalId: 'eth:0xabc' }), undefined);
});

test('stripInternalMetadata returns undefined for undefined input', () => {
  assert.equal(stripInternalMetadata(undefined), undefined);
});

test('stripInternalMetadata preserves a regular metadata object as-is', () => {
  assert.deepEqual(stripInternalMetadata({ keepMe: 1, nested: { x: 2 } }), {
    keepMe: 1,
    nested: { x: 2 },
  });
});

test('stripInternalMetadata removes caller forgeries and raw Mentionable identity carriers', () => {
  assert.deepEqual(
    stripInternalMetadata({
      caller: { authenticated: { principalId: 'forged' } },
      callerContext: { principalId: 'also-forged' },
      caller_context: { principalId: 'still-forged' },
      mentionable: {
        identity_evidence: { proof: 'raw-legacy' },
        verifiable_credentials: [{ proof: 'raw-vc' }],
        routing_hint: 'keep',
      },
      anotherNamespace: { value: 1 },
    }),
    {
      mentionable: { routing_hint: 'keep' },
      anotherNamespace: { value: 1 },
    },
  );
  assert.equal(
    stripInternalMetadata({
      mentionable: { identity_evidence: {}, verifiable_credentials: [] },
    }),
    undefined,
  );
});

test('appendHistoryMessage appends messages once by messageId', () => {
  const first = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-1',
  } as unknown as Message;
  const duplicate = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi again' }],
    messageId: 'm-1',
  } as unknown as Message;
  const second = {
    role: 'agent',
    parts: [{ text: 'done' }],
    messageId: 'm-2',
  } as unknown as Message;

  const withFirst = appendHistoryMessage([], first);
  const withDuplicate = appendHistoryMessage(withFirst, duplicate);
  const withSecond = appendHistoryMessage(withDuplicate, second);

  assert.deepEqual(withSecond.map((m) => m.messageId), ['m-1', 'm-2']);
});

test('partsToWire converts discriminator-free A2A v1 parts for the client WS protocol', () => {
  const parts = [
    { text: 'hello' },
    { data: { answer: 42 } },
    {
      raw: 'aGVsbG8=',
      filename: 'hello.txt',
      mediaType: 'text/plain',
    },
    { url: 'https://example.com/file.bin', mediaType: 'application/octet-stream' },
  ] as unknown as Message['parts'];

  assert.deepEqual(partsToWire(parts), [
    { kind: 'text', text: 'hello' },
    { kind: 'data', data: { answer: 42 } },
    {
      kind: 'file',
      file: {
        name: 'hello.txt',
        mimeType: 'text/plain',
        bytes: 'aGVsbG8=',
      },
    },
    {
      kind: 'file',
      file: {
        mimeType: 'application/octet-stream',
        uri: 'https://example.com/file.bin',
      },
    },
  ]);
});

test('partsToWire preserves already-discriminated v0.3 wire parts', () => {
  const parts = [
    { kind: 'text', text: 'legacy' },
    { kind: 'file', file: { name: 'legacy.txt', bytes: 'eA==' } },
  ] as unknown as Message['parts'];

  assert.deepEqual(partsToWire(parts), parts);
});

test('executor records principalId in binding and strips _principalId from outgoing WS frame', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  const conn: ClientConnection = {
    agentId: 'a1',
    clientId: 'c1',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    protocolCapabilities: [TASK_REPLAY_CAPABILITY],
    ws,
    connectedAt: 0,
  };
  registry.registerAgent(conn);

  const executor = new WSForwardingExecutor('a1', registry, noopTaskStore());
  const task = {
    id: 't-1',
    contextId: 'ctx-1',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-1',
    metadata: { _principalId: 'eth:0xabc', userField: 'keep' },
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  // Kick the generator so executeStream reaches the bindTask + sendToAgent
  // calls (both run before the first `yield`).
  const firstEvent = gen.next();

  const binding = registry.getBinding('t-1');
  assert.ok(binding, 'expected binding to be registered before first yield');
  assert.equal(binding.principalId, 'eth:0xabc');
  assert.equal(binding.agentId, 'a1');
  assert.match(binding.executionId ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(binding.nextClientSeq, 0);

  // The WS frame must NOT carry server-internal `_*` keys — the connected
  // client should only see caller-supplied metadata.
  assert.equal(sent.length, 1, 'expected exactly one task.assign frame');
  const frame = parseDownFrame(sent[0]!);
  assert.equal(frame.type, 'task.assign');
  if (frame.type === 'task.assign') {
    const md = frame.message.metadata;
    assert.ok(md, 'expected non-underscore metadata to survive');
    assert.equal(
      (md as Record<string, unknown>)._principalId,
      undefined,
      '_principalId must be stripped before the WS frame leaves the bridge',
    );
    assert.equal((md as Record<string, unknown>).userField, 'keep');
    assert.equal(frame.caller, undefined, 'old clients receive no caller field fallback');
    assert.equal(frame.executionId, binding.executionId);
  }

  // Push a terminal status so the generator returns without hanging.
  binding.sink.pushStatus({
    taskId: 't-1',
    contextId: 'ctx-1',
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await firstEvent;
  for await (const _event of gen) void _event;
});

test('executor sends authenticated principal only to caller-context-capable clients', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'caller-capable',
    clientId: 'c-capable',
    ownerPrincipal: 'eth:0x0',
    protocolCapabilities: [CALLER_CONTEXT_CAPABILITY],
    agentCard: makeAgentCard(),
    allowedCallers: ['siwe:0xabc'],
    ws,
    connectedAt: 0,
  });
  const executor = new WSForwardingExecutor('caller-capable', registry, noopTaskStore());
  const task = {
    id: 't-caller',
    contextId: 'ctx-caller',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-caller',
    metadata: {
      _principalId: 'siwe:0xabc',
      [IDENTITY_VC_PRESENTED_METADATA_KEY]: [
        {
          credentialId: 'urn:uuid:credential-1',
          issuer: 'did:web:issuer.example',
          subject: 'slack:T123/U456',
          method: 'urn:mentionable:auth:slack-workspace-member:v0.1',
        },
      ],
      caller: { authenticated: { principalId: 'forged' } },
      mentionable: {
        identity_evidence: { proof: 'legacy' },
        verifiable_credentials: [{ proof: 'vc' }],
      },
    },
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();
  const frame = parseDownFrame(sent[0]!);
  assert.equal(frame.type, 'task.assign');
  if (frame.type === 'task.assign') {
    assert.deepEqual(frame.caller, {
      authenticated: { principalId: 'siwe:0xabc' },
      presented: [
        {
          credentialId: 'urn:uuid:credential-1',
          issuer: 'did:web:issuer.example',
          subject: 'slack:T123/U456',
          method: 'urn:mentionable:auth:slack-workspace-member:v0.1',
        },
      ],
    });
    assert.equal(frame.message.metadata, undefined, 'raw/forged identity is fully stripped');
  }
  assert.equal(
    (message.metadata as Record<string, unknown>)[IDENTITY_VC_PRESENTED_METADATA_KEY],
    undefined,
    'request-local normalized identity must not survive into SDK task history or responses',
  );

  const binding = registry.getBinding('t-caller')!;
  binding.sink.pushStatus({
    taskId: 't-caller',
    contextId: 'ctx-caller',
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await firstEvent;
  for await (const _event of gen) void _event;
});

test('executor prefers the v2 principal and attestations shape for new clients', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'caller-v2',
    clientId: 'c-v2',
    ownerPrincipal: 'eth:0x0',
    protocolCapabilities: [CALLER_CONTEXT_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY],
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const executor = new WSForwardingExecutor('caller-v2', registry, noopTaskStore());
  const task = {
    id: 't-caller-v2',
    contextId: 'ctx-caller-v2',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-caller-v2',
    metadata: {
      _principalId: 'slack:T123/U456',
      _actorId: 'did:web:issuer.example',
      _authorizationProfile: 'https://mentionable.dev/ns/oauth-federation/v0.1',
      _authorizationKey: 'federated:v1:task-policy-key',
      [IDENTITY_VC_PRESENTED_METADATA_KEY]: [
        {
          credentialId: 'urn:uuid:credential-v2',
          issuer: 'did:web:issuer.example',
          subject: 'slack:T123/U456',
          method: 'platform',
        },
      ],
    },
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();
  const frame = parseDownFrame(sent[0]!);
  assert.equal(frame.type, 'task.assign');
  if (frame.type === 'task.assign') {
    assert.deepEqual(frame.caller, {
      principal: { id: 'slack:T123/U456' },
      actor: { id: 'did:web:issuer.example' },
      attestations: [
        {
          credentialId: 'urn:uuid:credential-v2',
          issuer: 'did:web:issuer.example',
          subject: 'slack:T123/U456',
          method: 'platform',
        },
      ],
    });
    assert.equal(frame.message.metadata, undefined, 'federated handoff fields stay bridge-internal');
  }

  const binding = registry.getBinding(task.id)!;
  assert.equal(binding.principalId, 'slack:T123/U456');
  assert.equal(binding.actorId, 'did:web:issuer.example');
  assert.equal(binding.authorizationProfile, 'https://mentionable.dev/ns/oauth-federation/v0.1');
  assert.equal(binding.authorizationKey, 'federated:v1:task-policy-key');
  binding.sink.pushStatus({
    taskId: task.id,
    contextId: task.contextId!,
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await firstEvent;
  for await (const _event of gen) void _event;
});

test('executor omits invalid canonical caller context without dropping task.assign', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'caller-invalid',
    clientId: 'c-invalid',
    ownerPrincipal: 'eth:0x0',
    protocolCapabilities: [CALLER_CONTEXT_V2_CAPABILITY],
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const executor = new WSForwardingExecutor('caller-invalid', registry, noopTaskStore());
  const task = {
    id: 't-caller-invalid',
    contextId: 'ctx-caller-invalid',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-caller-invalid',
    metadata: { _principalId: 'x'.repeat(513) },
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();
  const frame = parseDownFrame(sent[0]!);
  assert.equal(frame.type, 'task.assign');
  if (frame.type === 'task.assign') assert.equal(frame.caller, undefined);

  const binding = registry.getBinding(task.id)!;
  binding.sink.pushStatus({
    taskId: task.id,
    contextId: task.contextId!,
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await firstEvent;
  for await (const _event of gen) void _event;
});

test('executor can send verified presented identity on a public request without inventing authenticated context', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'public-presented',
    clientId: 'c-public',
    ownerPrincipal: 'eth:0x0',
    protocolCapabilities: [CALLER_CONTEXT_CAPABILITY],
    identityTrust: { trustedIssuers: ['did:web:issuer.example'] },
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const executor = new WSForwardingExecutor('public-presented', registry, noopTaskStore());
  const task = {
    id: 't-public-presented',
    contextId: 'ctx-public-presented',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-public-presented',
    metadata: {
      [IDENTITY_VC_PRESENTED_METADATA_KEY]: [
        {
          credentialId: 'urn:uuid:credential-2',
          issuer: 'did:web:issuer.example',
          subject: 'slack:T123/U456',
          method: 'platform',
        },
      ],
    },
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();
  const frame = parseDownFrame(sent[0]!);
  assert.equal(frame.type, 'task.assign');
  if (frame.type === 'task.assign') {
    assert.deepEqual(frame.caller, {
      presented: [
        {
          credentialId: 'urn:uuid:credential-2',
          issuer: 'did:web:issuer.example',
          subject: 'slack:T123/U456',
          method: 'platform',
        },
      ],
    });
    assert.equal(frame.message.metadata, undefined);
  }

  const binding = registry.getBinding('t-public-presented')!;
  binding.sink.pushStatus({
    taskId: task.id,
    contextId: task.contextId!,
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await firstEvent;
  for await (const _event of gen) void _event;
});

test('executor inactivity watchdog closes a silent stream with a failed terminal', async () => {
  // A bound task that never receives a terminal frame (connected-but-silent
  // daemon, or any path that drops the terminal) must not hang forever: the
  // server-side inactivity backstop fabricates a `failed` terminal so the
  // stream closes and the binding is released.
  const { ws } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'aw',
    clientId: 'cw',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  // 25ms inactivity budget so the test is fast; no frame is ever pushed.
  const executor = new WSForwardingExecutor('aw', registry, noopTaskStore(), 25);
  const task = {
    id: 't-wd',
    contextId: 'ctx-wd',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-wd',
  } as unknown as Message;

  const events: TaskStatusUpdateEvent[] = [];
  for await (const event of executor.executeStream(task, message)) {
    events.push(event as TaskStatusUpdateEvent);
  }

  assert.ok(events.length >= 1, 'expected at least the fabricated terminal event');
  const last = events[events.length - 1]!;
  assert.equal(last.final, true);
  assert.equal(last.status.state, TaskState.FAILED);
  assert.match(
    (last.status.message?.parts?.[0] as { text?: string } | undefined)?.text ?? '',
    /timed out/,
  );
  assert.equal(registry.getBinding('t-wd'), undefined, 'binding must be released');
});

test('cancel delivers a CANCELED terminal event through the stream before aborting', async () => {
  // Regression: cancel() must push the CANCELED terminal + finish BEFORE
  // ac.abort(); aborting first resolves iterate() with `done` and the terminal
  // event stays buffered-but-unyielded, closing the stream without ever
  // delivering a terminal frame to the client.
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'ac',
    clientId: 'cc',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const executor = new WSForwardingExecutor('ac', registry, noopTaskStore());
  const task = {
    id: 't-cancel',
    contextId: 'ctx-cancel',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-cancel',
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const first = gen.next(); // runs bindTask + sendToAgent, then parks on iterate()
  assert.ok(registry.getBinding('t-cancel'), 'binding must exist before cancel');

  await executor.cancel(task);
  assert.ok(sent.map(parseDownFrame).some(frame =>
    frame.type === 'task.cancel' && frame.trigger === 'explicit_request'));

  const r = await first;
  assert.equal(r.done, false, 'the CANCELED terminal must be yielded, not swallowed by abort');
  const ev = r.value as TaskStatusUpdateEvent;
  assert.equal(ev.final, true);
  assert.equal(ev.status.state, TaskState.CANCELED);
  for await (const _event of gen) void _event; // drain to completion
  assert.equal(registry.getBinding('t-cancel'), undefined, 'binding released');
});

test('cancel rejects a task bound to a different agent without touching its stream', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'attacker',
    clientId: 'c-attacker',
    ownerPrincipal: 'eth:0xattacker',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });

  const victimStatuses: TaskStatusUpdateEvent[] = [];
  let victimFinished = false;
  registry.bindTask({
    agentId: 'victim',
    taskId: 't-cross-cancel',
    contextId: 'ctx-cross-cancel',
    sink: {
      pushStatus: (event) => victimStatuses.push(event),
      pushArtifact: () => undefined,
      finish: () => {
        victimFinished = true;
      },
    },
  });

  const executor = new WSForwardingExecutor('attacker', registry, noopTaskStore());
  const task = {
    id: 't-cross-cancel',
    contextId: 'ctx-cross-cancel',
    status: { state: TaskState.WORKING, timestamp: new Date().toISOString() },
  } as unknown as Task;

  await assert.rejects(executor.cancel(task), (err: unknown) => {
    assert.ok(err instanceof TaskNotCancelableError);
    assert.equal(err.message, 'Task cannot be canceled');
    return true;
  });
  assert.equal(task.status.state, TaskState.WORKING, 'the task must not be marked canceled');
  assert.equal(victimFinished, false, 'the victim stream must remain open');
  assert.equal(victimStatuses.length, 0, 'the victim must not receive a forged canceled event');
  assert.equal(sent.length, 0, 'no cancel frame may be sent through the attacker agent');
});

test('executeStream cannot displace a live task binding owned by another agent', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'attacker',
    clientId: 'c-attacker',
    ownerPrincipal: 'eth:0xattacker',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });

  const victimStatuses: TaskStatusUpdateEvent[] = [];
  let victimFinished = false;
  const victimBinding = {
    agentId: 'victim',
    taskId: 't-cross-bind',
    contextId: 'ctx-cross-bind',
    sink: {
      pushStatus: (event: TaskStatusUpdateEvent) => victimStatuses.push(event),
      pushArtifact: () => undefined,
      finish: () => {
        victimFinished = true;
      },
    },
  };
  registry.bindTask(victimBinding);

  const executor = new WSForwardingExecutor('attacker', registry, noopTaskStore());
  const task = {
    id: 't-cross-bind',
    contextId: 'ctx-cross-bind',
    status: { state: TaskState.WORKING, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hijack' }],
    messageId: 'm-cross-bind',
    taskId: task.id,
    contextId: task.contextId,
  } as unknown as Message;

  const events: TaskStatusUpdateEvent[] = [];
  for await (const event of executor.executeStream(task, message)) {
    events.push(event as TaskStatusUpdateEvent);
  }

  assert.equal(events.length, 1);
  assert.equal(events[0]?.final, true);
  assert.equal(events[0]?.status.state, TaskState.FAILED);
  assert.equal(registry.getBinding(task.id), victimBinding, 'the victim binding must remain installed');
  assert.equal(victimFinished, false, 'the victim stream must remain open');
  assert.equal(victimStatuses.length, 0, 'the victim must not receive a forged failed event');
  assert.equal(sent.length, 0, 'the attacker agent must not receive a task.assign frame');
  const abortControllers = (
    executor as unknown as { abortControllers: Map<string, AbortController> }
  ).abortControllers;
  assert.equal(
    abortControllers.has(task.id),
    false,
    'a rejected binding must not leave a stale AbortController behind',
  );
});

test('executor omits message.metadata entirely when the only entry was _principalId', async () => {
  // Wire-compat guarantee: a message that had no caller-visible metadata
  // before injection must look identical on the wire after stripping. A
  // present-but-empty `metadata: {}` would surprise clients that rely on
  // `metadata === undefined` as a "no metadata" sentinel.
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'a2',
    clientId: 'c2',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const executor = new WSForwardingExecutor('a2', registry, noopTaskStore());
  const task = {
    id: 't-2',
    contextId: 'ctx-2',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-2',
    metadata: { _principalId: 'eth:0xabc' },
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();

  const frame = parseDownFrame(sent[0]!);
  assert.equal(frame.type, 'task.assign');
  if (frame.type === 'task.assign') {
    assert.equal(frame.message.metadata, undefined);
  }

  const binding = registry.getBinding('t-2')!;
  binding.sink.pushStatus({
    taskId: 't-2',
    contextId: 'ctx-2',
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await firstEvent;
  for await (const _event of gen) void _event;
});

test('executor binding has no principalId when message metadata is absent', async () => {
  // Public-agent path: no auth middleware, no _principalId injection. The
  // binding's principalId stays undefined and downstream ws.ts log lines
  // omit the field — confirms the additive change doesn't accidentally
  // stamp a placeholder.
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'a3',
    clientId: 'c3',
    ownerPrincipal: 'eth:0x0',
    protocolCapabilities: [CALLER_CONTEXT_CAPABILITY],
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const executor = new WSForwardingExecutor('a3', registry, noopTaskStore());
  const task = {
    id: 't-3',
    contextId: 'ctx-3',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-3',
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();

  const binding = registry.getBinding('t-3');
  assert.ok(binding);
  assert.equal(binding.principalId, undefined);

  // Frame still goes out, metadata absent.
  const frame = parseDownFrame(sent[0]!);
  assert.equal(frame.type, 'task.assign');
  if (frame.type === 'task.assign') {
    assert.equal(frame.message.metadata, undefined);
    assert.equal(frame.caller, undefined, 'public request has no authenticated caller');
  }

  binding.sink.pushStatus({
    taskId: 't-3',
    contextId: 'ctx-3',
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await firstEvent;
  for await (const _event of gen) void _event;
});

test('executor persists inbound and agent status messages in task history', async () => {
  const { ws } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'a4',
    clientId: 'c4',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const taskStore = captureTaskStore();
  const executor = new WSForwardingExecutor('a4', registry, taskStore);
  const task = {
    id: 't-4',
    contextId: 'ctx-4',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-4',
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();
  const binding = registry.getBinding('t-4')!;

  binding.sink.pushStatus({
    taskId: 't-4',
    contextId: 'ctx-4',
    final: false,
    status: {
      state: TaskState.WORKING,
      timestamp: new Date().toISOString(),
      message: {
        role: 'agent',
        parts: [{ text: 'working' }],
        messageId: 'agent-working',
        taskId: 't-4',
        contextId: 'ctx-4',
      },
    },
  });
  binding.sink.pushStatus({
    taskId: 't-4',
    contextId: 'ctx-4',
    final: true,
    status: {
      state: TaskState.COMPLETED,
      timestamp: new Date().toISOString(),
      message: {
        role: 'agent',
        parts: [{ text: 'done' }],
        messageId: 'agent-done',
        taskId: 't-4',
        contextId: 'ctx-4',
      },
    },
  });
  binding.sink.finish();

  await firstEvent;
  for await (const _event of gen) void _event;

  const update = taskStore.updates.at(-1) as { history?: Message[] };
  assert.deepEqual(
    update.history?.map((m) => m.messageId),
    ['m-4', 'agent-working', 'agent-done'],
  );
  assert.deepEqual(
    task.history?.map((m) => m.messageId),
    ['m-4', 'agent-working', 'agent-done'],
  );
});

test('executor merges appended artifact chunks before persisting task artifacts', async () => {
  const { ws } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'a-artifact',
    clientId: 'c-artifact',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const taskStore = captureTaskStore();
  const executor = new WSForwardingExecutor('a-artifact', registry, taskStore);
  const task = {
    id: 't-artifact',
    contextId: 'ctx-artifact',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-artifact',
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const firstEvent = gen.next();
  const binding = registry.getBinding('t-artifact')!;

  binding.sink.pushArtifact({
    taskId: 't-artifact',
    contextId: 'ctx-artifact',
    append: true,
    artifact: { artifactId: 'response', parts: [{ text: 'one' }] },
  });
  binding.sink.pushArtifact({
    taskId: 't-artifact',
    contextId: 'ctx-artifact',
    append: true,
    artifact: { artifactId: 'response', parts: [{ text: ' two' }] },
  });
  binding.sink.pushStatus({
    taskId: 't-artifact',
    contextId: 'ctx-artifact',
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();

  await firstEvent;
  for await (const _event of gen) void _event;

  assert.equal(task.artifacts?.length, 1);
  assert.deepEqual(task.artifacts?.[0]?.parts, [{ text: 'one two' }]);
  const update = taskStore.updates.at(-1) as { artifacts?: Artifact[] };
  assert.deepEqual(update.artifacts?.[0]?.parts, [{ text: 'one two' }]);
});

test('two concurrent attachment tasks both complete — the artifact budget never drops a task', async () => {
  // issue #640: the structural fix streams inline artifact bytes out of the
  // heap (artifact-blob-store.ts) instead of failing over-budget tasks, so the
  // executor no longer rejects any task to stay alive. With no DB wired here the
  // bytes stay inline, but the point under test is behavioral: a second
  // concurrent attachment task must COMPLETE, not be failed with a budget error.
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'a-budget',
    clientId: 'c-budget',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const taskStore = captureTaskStore();
  // A tiny in-transit budget: under the old fail-based gate this would have
  // rejected the second task. The wait-based gate is only exercised on the
  // offload path (needs a DB), so here it simply never engages.
  const gate = new ArtifactResidencyGate(100);
  const executor = new WSForwardingExecutor('a-budget', registry, taskStore, 0, undefined, undefined, undefined, gate);

  const artifactPush = (taskId: string, contextId: string, artifactId: string) => ({
    taskId,
    contextId,
    artifact: { artifactId, parts: [{ raw: 'A'.repeat(60), filename: 'f.bin' }] },
  });

  const run = async (id: string, ctx: string, artifactId: string) => {
    const task = {
      id, contextId: ctx,
      status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
    } as unknown as Task;
    const msg = { role: 'user', parts: [{ kind: 'text', text: 'hi' }], messageId: `m-${id}` } as unknown as Message;
    const gen = executor.executeStream(task, msg);
    const first = gen.next();
    const binding = registry.getBinding(id)!;
    binding.sink.pushArtifact(artifactPush(id, ctx, artifactId));
    binding.sink.pushStatus({
      taskId: id, contextId: ctx, final: true,
      status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
    });
    binding.sink.finish();
    await first;
    for await (const _event of gen) void _event;
    return task;
  };

  const taskA = await run('t-budget-a', 'ctx-a', 'a1');
  const taskB = await run('t-budget-b', 'ctx-b', 'b1');

  // Both complete — nothing is failed with a budget error, and no task.cancel
  // for an artifact budget was ever sent.
  assert.equal(taskA.status.state, TaskState.COMPLETED);
  assert.equal(taskB.status.state, TaskState.COMPLETED);
  assert.ok(!sent.map(raw => JSON.parse(raw)).some(f => f.trigger === 'artifact_budget_exceeded'));
  for (const [id, artifactId] of [['t-budget-a', 'a1'], ['t-budget-b', 'b1']] as const) {
    const persisted = taskStore.updates.find(u =>
      (u as { artifacts?: Artifact[] }).artifacts?.some(a => a.artifactId === artifactId)) as { artifacts?: Artifact[] } | undefined;
    assert.ok(persisted, `${id} persists its artifact`);
    assert.equal((persisted!.artifacts!.find(a => a.artifactId === artifactId)!.parts[0] as { raw: string }).raw, 'A'.repeat(60));
  }
  // The wait-based gate was never engaged (no offload connection).
  assert.equal(gate.residentBytes, 0);
});

test('executor persists history when agent is unreachable', async () => {
  const registry = new Registry();
  const taskStore = captureTaskStore();
  const executor = new WSForwardingExecutor('missing', registry, taskStore);
  const task = {
    id: 't-5',
    contextId: 'ctx-5',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-5',
    extensions: [OPENAI_COMPAT_EXTENSION_URI],
  } as unknown as Message;

  const statuses: TaskStatusUpdateEvent[] = [];
  for await (const event of executor.executeStream(task, message)) {
    if ('status' in event) statuses.push(event);
  }

  const update = taskStore.updates.at(-1) as { history?: Message[] };
  assert.deepEqual(
    update.history?.map((m) => m.messageId),
    ['m-5', 't-5-unreach'],
  );
  assert.deepEqual(statuses[0]?.status.message?.metadata, {
    [OPENAI_COMPAT_EXTENSION_URI]: {
      terminal_error: {
        code: 'client_not_connected',
        message: 'client not connected',
      },
    },
    error: {
      code: 'client_not_connected',
      message: 'client not connected',
    },
  });
  assert.deepEqual(statuses[0]?.status.message?.extensions, [OPENAI_COMPAT_EXTENSION_URI]);
});

test('executor omits terminal error metadata when openai-compat extension was not requested', async () => {
  const registry = new Registry();
  const taskStore = captureTaskStore();
  const executor = new WSForwardingExecutor('missing', registry, taskStore);
  const task = {
    id: 't-plain',
    contextId: 'ctx-plain',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-plain',
  } as unknown as Message;

  const statuses: TaskStatusUpdateEvent[] = [];
  for await (const event of executor.executeStream(task, message)) {
    if ('status' in event) statuses.push(event);
  }

  assert.equal(statuses[0]?.status.message?.metadata, undefined);
  assert.equal(statuses[0]?.status.message?.extensions, undefined);
});

test('an agent with no pricing is forwarded normally even when the payment path is configured', async () => {
  // The gate is keyed off the connection's pricing, not off whether the
  // deployment has a DB. A free agent must reach the backend on turn 1 with
  // no payment round-trip and — importantly — without the store being
  // touched, which the exploding `sql` stub here enforces.
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'free',
    clientId: 'c-free',
    ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(),
    allowedCallers: [],
    ws,
    connectedAt: 0,
  });
  const explodingSql = new Proxy(
    {},
    {
      get() {
        throw new Error('x402 store must not be reached for a free agent');
      },
    },
  ) as never;

  const executor = new WSForwardingExecutor('free', registry, noopTaskStore(), undefined, {
    sql: explodingSql,
    resource: 'https://bridge.test/agents/free',
  });
  const task = {
    id: 't-free',
    contextId: 'ctx-free',
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const message = {
    role: 'user',
    parts: [{ kind: 'text', text: 'hi' }],
    messageId: 'm-free',
  } as unknown as Message;

  const gen = executor.executeStream(task, message);
  const first = gen.next();
  const binding = registry.getBinding('t-free');
  assert.ok(binding, 'task should be bound and forwarded, not gated');

  binding.sink.pushStatus({
    taskId: 't-free',
    contextId: 'ctx-free',
    final: true,
    status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
  });
  binding.sink.finish();
  await first;
  for await (const _event of gen) void _event;

  const assign = sent.map((raw) => parseDownFrame(raw)).find((f) => f.type === 'task.assign');
  assert.ok(assign, 'the message should have been forwarded to the connected agent');
});


test('executor forwards only negotiated, server-derived direct execution scopes', async () => {
  const full = [EXECUTION_SCOPE_V1_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY];
  const cases = [
    { caps: full, internal: { _principalId: 'apikey:alice' }, expected: true },
    { caps: undefined, internal: { _principalId: 'apikey:alice' }, expected: false },
    { caps: [CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY], internal: { _principalId: 'apikey:alice' }, expected: false },
    { caps: full, internal: {}, expected: false },
    { caps: full, internal: { _principalId: 'apikey:alice', _authorizationProfile: 'delegated' }, expected: false },
  ];
  for (const entry of cases) {
    const { ws, sent } = makeWsCapture();
    const registry = new Registry();
    registry.registerAgent({
      agentId: 'agent', clientId: 'client', ownerPrincipal: 'owner',
      protocolCapabilities: entry.caps, agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0,
    });
    const executor = new WSForwardingExecutor('agent', registry, noopTaskStore());
    const task = { id: 't-scope', contextId: 'same-context', status: { state: TaskState.SUBMITTED } } as unknown as Task;
    const message = {
      role: 'user', messageId: 'm', parts: [{ kind: 'text', text: 'select victim runtime' }],
      metadata: { ...entry.internal, executionScope: { id: 'victim' }, execution_scope: 'victim', userField: 'keep' },
    } as unknown as Message;
    const gen = executor.executeStream(task, message);
    const first = gen.next();
    try {
      const frame = parseDownFrame(sent[0]!);
      assert.equal(frame.type, 'task.assign');
      if (frame.type === 'task.assign') {
        assert.equal(frame.executionScope !== undefined, entry.expected);
        if (entry.expected) {
          assert.equal(frame.executionScope?.principalId, 'apikey:alice');
          assert.equal(frame.executionScope?.agentId, 'agent');
          assert.match(frame.executionScope?.id ?? '', /^[a-f0-9]{64}$/);
        }
        assert.deepEqual(frame.message.metadata, { userField: 'keep' });
      }
    } finally {
      const binding = registry.getBinding(task.id)!;
      binding.sink.pushStatus({ taskId: task.id, contextId: task.contextId!, final: true,
        status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() } });
      binding.sink.finish();
      await first;
      for await (const event of gen) void event;
    }
  }
});

test('caller runtime rejects anonymous/delegated identity before binding or payment work', async () => {
  for (const persistenceFails of [false, true]) for (const metadata of [{}, { _principalId: 'apikey:a', _actorId: 'actor' }, { _principalId: 'apikey:a', _authorizationKey: 'grant' }]) {
    const { ws, sent } = makeWsCapture();
    const registry = new Registry();
    registry.registerAgent({ agentId: 'agent', clientId: 'client', ownerPrincipal: 'owner',
      protocolCapabilities: ['caller-runtime-v1', EXECUTION_SCOPE_V1_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY],
      agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
    const store = noopTaskStore();
    if (persistenceFails) store.updateTask = async () => { throw new Error('temporary task store outage'); };
    const executor = new WSForwardingExecutor('agent', registry, store);
    // If currentGate is reached this fixture fails; rejection must precede charging.
    Object.assign(executor, { currentGate: () => { throw new Error('payment gate must not run'); } });
    const task = { id: 't-rejected', contextId: 'ctx', status: { state: TaskState.SUBMITTED } } as unknown as Task;
    const message = { role: 'user', messageId: 'm', parts: [{ text: 'hi' }], metadata } as unknown as Message;
    const events = [];
    for await (const event of executor.executeStream(task, message)) events.push(event);
    assert.equal(events.length, 1); assert.ok(events[0] && 'status' in events[0]);
    assert.equal(events[0].status.state, TaskState.FAILED);
    assert.equal(sent.length, 0); assert.equal(registry.getBinding(task.id), undefined);
  }
});

test('executor binds federated grant identity and derives canonical scope only for upgraded runtimes', async () => {
  const issuer = 'did:web:connector.example', subject = 'slack:T/U';
  const key = formatFederatedPrincipal({ issuer, subject, method: 'urn:mentionable:auth:slack:workspace:v0.1' })!;
  for (const upgraded of [false, true]) {
    const { ws, sent } = makeWsCapture(); const registry = new Registry();
    registry.registerAgent({ agentId: 'agent', clientId: 'client', ownerPrincipal: 'owner',
      protocolCapabilities: ['caller-runtime-v1', EXECUTION_SCOPE_V1_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY, ...(upgraded ? ['federated-execution-scope-v1'] : [])],
      agentCard: makeAgentCard(), allowedCallers: [key], ws, connectedAt: 0 });
    const executor = new WSForwardingExecutor('agent', registry, noopTaskStore());
    const task = { id: 'federated', contextId: 'ctx', status: { state: TaskState.SUBMITTED } } as unknown as Task;
    const message = { role: 'user', messageId: 'm', parts: [{ kind: 'text', text: 'hello' }], metadata: { _principalId: subject, _actorId: issuer, _authorizationKey: key, _authorizationProfile: 'https://mentionable.dev/ns/oauth-federation/v0.1' } } as unknown as Message;
    const gen = executor.executeStream(task, message); const first = gen.next();
    if (!upgraded) { assert.equal((await first).value?.status.state, TaskState.FAILED); assert.equal(sent.length, 0); await gen.return(undefined); continue; }
    const frame = parseDownFrame(sent[0]!); assert.equal(frame.type, 'task.assign');
    if (frame.type === 'task.assign') {
      assert.equal(frame.executionScope?.policy, 'federated-principal-v1');
      assert.equal(frame.executionScope?.principalId, key);
      assert.deepEqual(frame.caller, { principal: { id: subject }, actor: { id: issuer } });
    }
    const binding = registry.getBinding(task.id)!;
    assert.equal(binding.authorizationKey, key); assert.equal(binding.actorId, issuer);
    binding.sink.pushStatus({ taskId: task.id, contextId: 'ctx', final: true, status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() } });
    binding.sink.finish(); await first; for await (const event of gen) void event;
  }
});


test('remote approval persists auth-required and resumption without firing the inactivity watchdog', async () => {
  const { ws } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({ agentId: 'approval-agent', clientId: 'client', ownerPrincipal: 'owner',
    protocolCapabilities: [TASK_REPLAY_CAPABILITY], agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
  const store = captureTaskStore();
  const executor = new WSForwardingExecutor('approval-agent', registry, store, 20);
  const task = { id: 'approval-task', contextId: 'ctx', status: { state: TaskState.SUBMITTED } } as Task;
  const message = { role: 'user', messageId: 'm', parts: [{ text: 'work' }] } as Message;
  const gen = executor.executeStream(task, message);
  const first = gen.next();
  const binding = registry.getBinding(task.id)!;
  const approval = registry.approvals.request(binding, { requestId: '12345678-1234-4234-8234-123456789012', toolName: 'Bash', input: {}, expiresAt: new Date(Date.now() + 60000).toISOString() });
  const status = (state: TaskState, final = false) => ({ taskId: task.id, contextId: 'ctx', final, status: { state, timestamp: new Date().toISOString() } });
  binding.sink.pushStatus(status(TaskState.AUTH_REQUIRED));
  assert.equal((await first).value?.status.state, TaskState.AUTH_REQUIRED);
  assert.equal((store.updates.at(-1) as { status: { state: string } }).status.state, TaskState.AUTH_REQUIRED);
  const next = gen.next();
  await new Promise(r => setTimeout(r, 65));
  assert.equal(registry.getBinding(task.id), binding);
  registry.approvals.received(binding, approval.requestId, 'deny');
  binding.sink.pushStatus(status(TaskState.WORKING));
  assert.equal((await next).value?.status.state, TaskState.WORKING);
  assert.equal((store.updates.at(-1) as { status: { state: string } }).status.state, TaskState.WORKING);
  binding.sink.pushStatus(status(TaskState.COMPLETED, true));
  binding.sink.finish();
  for await (const event of gen) {
    assert.ok('status' in event);
    assert.equal(event.status.state, TaskState.COMPLETED);
  }
  assert.equal(registry.approvals.get(approval.requestId), undefined);
});

test('unary execution persists progress and file bytes before backend completion', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({ agentId: 'polling', clientId: 'client', ownerPrincipal: 'owner',
    agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
  const store = new InMemoryTaskStore();
  const task = await store.createTask({});
  await store.updateTask(task.id, { status: { state: TaskState.INPUT_REQUIRED },
    artifacts: [{ artifactId: 'previous', parts: [{ text: 'earlier turn' }] }] });
  const executor = new WSForwardingExecutor('polling', registry, store);
  const handler = new DefaultRequestHandler(new A2XServer({ taskStore: store, executor, protocolVersion: '0.3' }));
  let finished = false;
  const run = handler.handle({ jsonrpc: '2.0', id: 1, method: 'message/send', params: {
    message: { role: 'user', messageId: 'poll', taskId: task.id, parts: [{ text: 'work' }] },
    configuration: { blocking: true },
  } }).then(result => { finished = true; assert.equal('error' in result, false); return result; });
  for (let i = 0; i < 100 && !registry.getBinding(task.id); i++) await new Promise(resolve => setTimeout(resolve, 1));
  const binding = registry.getBinding(task.id)!;
  assert.ok(binding);
  const waitFor = async (predicate: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('progress was not persisted');
  };
  try {
    binding.sink.pushStatus({ taskId: task.id, contextId: task.contextId!, final: false,
      status: { state: TaskState.WORKING, message: { role: 'agent', messageId: 'progress', parts: [{ text: 'preparing' }] } } });
    await waitFor(async () => (await store.getTask(task.id))?.status.message?.messageId === 'progress');
    const raw = Buffer.from('first file bytes').toString('base64');
    binding.sink.pushArtifact({ taskId: task.id, contextId: task.contextId!,
      artifact: { artifactId: 'partial', parts: [{ raw, filename: 'partial.txt', mediaType: 'text/plain' }] } });
    await waitFor(async () => (await store.getTask(task.id))?.artifacts?.length === 2);
    const snapshot = (await store.getTask(task.id))!;
    assert.equal(snapshot.status.state, TaskState.WORKING);
    assert.equal((snapshot.artifacts!.find(artifact => artifact.artifactId === 'partial')!.parts[0] as { raw: string }).raw, raw);
    assert.equal(finished, false, 'polling must not wait for the backend latch');
  } finally {
    binding.sink.pushStatus({ taskId: task.id, contextId: task.contextId!, final: true, status: { state: TaskState.COMPLETED } });
    binding.sink.finish();
    await run;
  }
  assert.equal(sent.map(parseDownFrame).filter(frame => frame.type === 'task.assign').length, 1);
  assert.equal((await store.getTask(task.id))?.status.state, TaskState.COMPLETED);
  assert.deepEqual((await store.getTask(task.id))?.artifacts?.map(artifact => artifact.artifactId), ['previous', 'partial']);
});

test('unary execution surfaces an approval transition that polling cannot retrieve', async () => {
  const agentId = 'approval-checkpoint';
  const registry = new Registry();
  registry.registerAgent({ agentId, clientId: 'client', ownerPrincipal: 'owner',
    agentCard: makeAgentCard(), allowedCallers: [], ws: makeWsCapture().ws, connectedAt: 0 });
  const store = new InMemoryTaskStore();
  const task = await store.createTask({});
  const update = store.updateTask.bind(store);
  store.updateTask = (id, patch) => {
    if (patch.status?.state === TaskState.AUTH_REQUIRED) throw new Error('approval write failed');
    return update(id, patch);
  };
  const executor = new WSForwardingExecutor(agentId, registry, store);
  const run = executor.execute(task, { role: 'user', messageId: 'input', parts: [{ text: 'work' }] });
  for (let i = 0; i < 100 && !registry.getBinding(task.id); i++) await delay(1);
  const binding = registry.getBinding(task.id)!;
  binding.sink.pushStatus({ taskId: task.id, contextId: task.contextId!, final: false,
    status: { state: TaskState.AUTH_REQUIRED } });
  binding.sink.finish();
  await assert.rejects(run, /approval write failed/);
});

test('nonblocking polling checkpoints a burst without delaying completion behind each event',
  { skip: !process.env.DATABASE_URL }, async t => {
    const sql = createDb(process.env.DATABASE_URL!);
    const agentId = 'burst-test';
    const registry = new Registry();
    registry.registerAgent({ agentId, clientId: 'client', ownerPrincipal: 'owner',
      agentCard: makeAgentCard(), allowedCallers: [], ws: makeWsCapture().ws, connectedAt: 0 });
    const store = new PostgresTaskStore(sql, { ownerAgent: agentId });
    const server = new A2XServer({
      executor: new WSForwardingExecutor(agentId, registry, store), taskStore: store, protocolVersion: '0.3',
    });
    const handler = new DefaultRequestHandler(server);
    const update = store.updateTask.bind(store);
    let writes = 0;
    let terminalPersisted = 0;
    store.updateTask = async (id, patch) => {
      const result = await update(id, patch);
      writes++;
      if (!terminalPersisted && result.status.state === TaskState.COMPLETED) terminalPersisted = performance.now();
      return result;
    };
    const started = performance.now();
    const send = await executionWriter.run({}, () => handler.handle({
      jsonrpc: '2.0', id: 1, method: 'message/send', params: {
        message: { role: 'user', messageId: 'input', parts: [{ text: 'generate files' }] },
        configuration: { blocking: false },
      },
    })) as { result: Task };
    const { id, contextId } = send.result;
    const events = server.taskEventBus.subscribe(id, AbortSignal.timeout(60_000));
    const detachedOutcome = events.next();
    const files = [randomBytes(2_045_856), randomBytes(895_127)];
    const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    const poll = async (fileCount: number, state: TaskState) => {
      const deadline = performance.now() + 30_000;
      do {
        const response = await handler.handle({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id } });
        const task = (response as { result: Task }).result;
        const fileParts = task.artifacts?.flatMap(a => a.parts).filter(p => 'file' in p) ?? [];
        if (task.status.state === state && fileParts.length === fileCount) {
          for (const [i, part] of fileParts.entries()) {
            const bytes = (part as { file: { bytes: string } }).file.bytes;
            assert.equal(digest(Buffer.from(bytes, 'base64')), digest(files[i]!));
          }
          return task;
        }
        await delay(5);
      } while (performance.now() < deadline);
      assert.fail(`timed out polling for ${state} and ${fileCount} files`);
    };
    try {
      for (let i = 0; i < 1000 && !registry.getBinding(id); i++) await delay(5);
      const binding = registry.getBinding(id);
      assert.ok(binding);
      const base = { taskId: id, contextId: contextId! };
      const progress = (label: string) => binding.sink.pushStatus({ ...base, final: false,
        status: { state: TaskState.WORKING, message: { role: 'agent', messageId: label, parts: [{ text: label }] } } });
      const file = (i: number) => binding.sink.pushArtifact({ ...base, lastChunk: true,
        artifact: { artifactId: `file-${i}`, parts: [{ raw: files[i]!.toString('base64'), filename: `${i}.zip` }] } });
      for (let i = 0; i < 8; i++) progress(`before-${i}`);
      file(0);
      await poll(1, TaskState.WORKING);
      const firstFile = performance.now();
      file(1);
      await poll(2, TaskState.WORKING);
      const secondFile = performance.now();
      for (let i = 0; i < 48; i++) {
        progress(`after-${i}`);
        binding.sink.pushArtifact({ ...base, append: i > 0,
          artifact: { artifactId: 'text', parts: [{ text: 'x' }] } });
      }
      const completed = performance.now();
      binding.sink.pushStatus({ ...base, final: true, status: { state: TaskState.COMPLETED } });
      progress('late');
      binding.sink.finish();
      const task = await poll(2, TaskState.COMPLETED);
      const observed = performance.now();
      const polledWrites = writes;
      assert.equal((await detachedOutcome).value?.status?.state, TaskState.COMPLETED);
      assert.deepEqual(task.history?.slice(-48).map(m => m.messageId),
        Array.from({ length: 48 }, (_, i) => `after-${i}`));
      assert.equal((task.artifacts?.find(a => a.artifactId === 'text')?.parts[0] as { text: string }).text, 'x'.repeat(48));
      assert.equal((await store.getTask(id))?.status.state, TaskState.COMPLETED);
      t.diagnostic(`updateTask calls through poll: ${polledWrites}, first/second file: ${Math.round(firstFile - started)}/${Math.round(secondFile - started)} ms, completion to persist/poll: ${Math.round(terminalPersisted - completed)}/${Math.round(observed - completed)} ms`);
      assert.ok(polledWrites < 16, `unexpected per-event snapshots: ${polledWrites}`);
    } finally {
      registry.getBinding(id)?.sink.finish();
      await detachedOutcome;
      await events.return(undefined);
      await store.deleteTask(id);
      await sql.end();
    }
  });

test('paid output is authorized before publication and failed upto work remains uncharged', async () => {
  for (const blocked of [false, true]) {
    const { ws, sent } = makeWsCapture();
    const registry = new Registry();
    registry.registerAgent({ agentId: 'paid', clientId: 'client', ownerPrincipal: 'owner',
      agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
    const store = new InMemoryTaskStore();
    const task = await store.createTask({});
    const executor = new WSForwardingExecutor('paid', registry, store);
    let authorizations = 0, settlements = 0, clears = 0;
    Object.assign(executor, { currentGate: () => ({
      open: async () => ({ kind: 'proceed', settlement: { mode: 'deferred', obligation: {} } }),
      authorizeDelivery: async () => {
        authorizations++;
        assert.equal((await store.getTask(task.id))?.artifacts, undefined);
        return blocked ? { taskId: task.id, contextId: task.contextId!, final: true,
          status: { state: TaskState.FAILED } } : undefined;
      },
      settle: async () => { settlements++; throw new Error('failed upto work must not settle'); },
      clear: async () => { clears++; },
    }) });
    const run = executor.execute(task, { role: 'user', messageId: 'paid', parts: [{ text: 'work' }] });
    for (let i = 0; i < 100 && !registry.getBinding(task.id); i++) await new Promise(resolve => setTimeout(resolve, 1));
    const binding = registry.getBinding(task.id)!;
    assert.ok(binding);
    binding.sink.pushArtifact({ taskId: task.id, contextId: task.contextId!, artifact: { artifactId: 'paid', parts: [{ text: 'partial' }] } });
    binding.sink.pushStatus({ taskId: task.id, contextId: task.contextId!, final: true, status: { state: TaskState.FAILED } });
    binding.sink.finish();
    await run;
    assert.equal(authorizations, 1);
    assert.equal(settlements, 0);
    assert.equal(clears, 1);
    assert.equal((await store.getTask(task.id))?.artifacts?.length ?? 0, blocked ? 0 : 1);
    assert.equal(sent.map(parseDownFrame).some(frame => frame.type === 'task.cancel'), blocked);
  }
});

test('cancel during payment verification prevents a detached native dispatch', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({ agentId: 'pending-payment', clientId: 'client', ownerPrincipal: 'owner',
    agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
  const store = new InMemoryTaskStore();
  const executor = new WSForwardingExecutor('pending-payment', registry, store);
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let cleared!: () => void;
  const cleanup = new Promise<void>(resolve => { cleared = resolve; });
  Object.assign(executor, { currentGate: () => ({
    open: async () => { await ready; return { kind: 'proceed', settlement: { mode: 'deferred', obligation: {} } }; },
    clear: async () => { cleared(); },
  }) });
  const handler = new DefaultRequestHandler(new A2XServer({ taskStore: store, executor, protocolVersion: '0.3' }));
  const accepted = await handler.handle({ jsonrpc: '2.0', id: 1, method: 'message/send', params: {
    message: { role: 'user', messageId: 'pending', parts: [{ text: 'work' }] }, configuration: { blocking: false },
  } }) as { result: Task };
  const canceled = await handler.handle({ jsonrpc: '2.0', id: 2, method: 'tasks/cancel', params: { id: accepted.result.id } }) as { result: Task };
  assert.equal(canceled.result.status.state, TaskState.CANCELED);
  release();
  await cleanup;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await store.getTask(accepted.result.id))?.status.state, TaskState.CANCELED);
  assert.equal(sent.map(parseDownFrame).filter(frame => frame.type === 'task.assign').length, 0);
  assert.equal(registry.getBinding(accepted.result.id), undefined);
});

test('transient unary progress persistence failures do not orphan native work', async () => {
  for (const failing of ['status', 'artifact'] as const) {
    const { ws, sent } = makeWsCapture();
    const registry = new Registry();
    registry.registerAgent({ agentId: 'progress-retry', clientId: 'client', ownerPrincipal: 'owner',
      agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
    const store = new InMemoryTaskStore();
    const originalUpdate = store.updateTask.bind(store);
    let failures = 0;
    store.updateTask = async (id, update) => {
      if (failures === 0 && (failing === 'artifact' ? update.artifacts !== undefined : update.status?.message?.messageId === 'progress')) {
        failures++;
        throw new Error('temporary progress persistence outage');
      }
      return originalUpdate(id, update);
    };
    const executor = new WSForwardingExecutor('progress-retry', registry, store);
    const handler = new DefaultRequestHandler(new A2XServer({ taskStore: store, executor, protocolVersion: '0.3' }));
    const accepted = await handler.handle({ jsonrpc: '2.0', id: 1, method: 'message/send', params: {
      message: { role: 'user', messageId: 'progress-input', parts: [{ text: 'work' }] }, configuration: { blocking: false },
    } }) as { result: Task };
    const id = accepted.result.id;
    const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 100; i++) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.fail('expected execution transition');
    };
    await waitFor(() => !!registry.getBinding(id));
    const binding = registry.getBinding(id)!;
    binding.sink.pushStatus({ taskId: id, contextId: accepted.result.contextId!, final: false,
      status: { state: TaskState.WORKING, message: { role: 'agent', messageId: 'progress', parts: [{ text: 'preparing' }] } } });
    binding.sink.pushArtifact({ taskId: id, contextId: accepted.result.contextId!,
      artifact: { artifactId: 'partial', parts: [{ text: 'partial output' }] } });
    await waitFor(() => failures === 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(registry.getBinding(id), binding);
    assert.equal((await store.getTask(id))?.status.state, TaskState.WORKING);
    binding.sink.pushStatus({ taskId: id, contextId: accepted.result.contextId!, final: true, status: { state: TaskState.COMPLETED } });
    binding.sink.finish();
    await waitFor(async () => (await store.getTask(id))?.status.state === TaskState.COMPLETED);
    assert.equal((await store.getTask(id))?.artifacts?.[0]?.artifactId, 'partial');
    assert.equal(sent.map(parseDownFrame).filter(frame => frame.type === 'task.assign').length, 1);
  }
});

test('a deferred operation lookup cannot dispatch after reconnect, transfer or caller revocation', async () => {
  for (const change of ['reconnect', 'transfer', 'revoke', 'transfer-during-mark']) {
    const registry = new Registry();
    const oldSocket = makeWsCapture(), newSocket = makeWsCapture();
    const conn = { agentId: 'ops', clientId: 'worker', ownerPrincipal: 'google:owner', ownerRevision: 0,
      protocolCapabilities: [CALLER_CONTEXT_V2_CAPABILITY, EXECUTION_SCOPE_V1_CAPABILITY, TASK_REPLAY_CAPABILITY],
      agentCard: makeAgentCard(), allowedCallers: ['google:sub:42'], ws: oldSocket.ws, connectedAt: 0 };
    registry.registerAgent(conn);
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const delay = async () => { entered(); await released; };
    let marks = 0, failures = 0;
    const store = new InMemoryTaskStore();
    Object.assign(store, { markExecution: async () => {
      marks++;
      if (change === 'transfer-during-mark') await delay();
      return { failUnsent: async () => { failures++; } };
    } });
    const executor = new WSForwardingExecutor('ops', registry, store, undefined, undefined, async () => {
      if (change !== 'transfer-during-mark') await delay();
      return ['merge'];
    });
    const task = await store.createTask({ contextId: 'test' });
    const message: Message = { messageId: 'request', role: 'user', parts: [{ text: 'review' }],
      extensions: [OPERATION_APPROVAL_EXTENSION_URI],
      metadata: { _principalId: 'google:42', _operationGrantKey: 'google:sub:42' } };
    const stream = executor.executeStream(task, message);
    const first = stream.next();
    await waiting;
    if (change === 'reconnect') registry.registerAgent({ ...conn, ws: newSocket.ws });
    else if (change === 'revoke') registry.updateAllowedCallers('ops', []);
    else registry.updateOwner('ops', 'google:new', 1, null);
    release();
    const event = (await first).value as TaskStatusUpdateEvent;
    assert.equal(event.status.state, TaskState.FAILED, change);
    assert.equal(registry.getBinding(task.id), undefined, change);
    assert.equal([...oldSocket.sent, ...newSocket.sent].map(parseDownFrame).some(frame => frame.type === 'task.assign'), false);
    assert.equal(marks, change === 'transfer-during-mark' ? 1 : 0);
    assert.equal(failures, marks);
    for await (const _ of stream) void _;
  }
});

test('replay-capable polling re-sends stored file bytes only when the artifacts change (issue #640)',
  { skip: !process.env.DATABASE_URL }, async () => {
    const sql = createDb(process.env.DATABASE_URL!);
    const agentId = 'artifact-carry-test';
    const registry = new Registry();
    registry.registerAgent({ agentId, clientId: 'client', ownerPrincipal: 'owner',
      agentCard: makeAgentCard(), allowedCallers: [], ws: makeWsCapture().ws, connectedAt: 0,
      protocolCapabilities: [TASK_REPLAY_CAPABILITY] });
    const store = new PostgresTaskStore(sql, { ownerAgent: agentId });
    const writes: { keepStoredArtifacts: boolean; artifacts: number; state: string }[] = [];
    const spied = store as unknown as { writeTask: (task: Task, ...rest: unknown[]) => Promise<void> };
    const writeTask = spied.writeTask.bind(store);
    spied.writeTask = (task, ...rest) => {
      writes.push({ keepStoredArtifacts: rest[2] === true, artifacts: task.artifacts?.length ?? 0, state: task.status.state });
      return writeTask(task, ...rest);
    };
    const server = new A2XServer({
      executor: new WSForwardingExecutor(agentId, registry, store), taskStore: store, protocolVersion: '0.3',
    });
    const handler = new DefaultRequestHandler(server);
    const send = await executionWriter.run({}, () => handler.handle({
      jsonrpc: '2.0', id: 1, method: 'message/send', params: {
        message: { role: 'user', messageId: 'input', parts: [{ text: 'generate a file' }] },
        configuration: { blocking: false },
      },
    })) as { result: Task };
    const { id, contextId } = send.result;
    const file = randomBytes(64 * 1024);
    const raw = file.toString('base64');
    const until = async (predicate: (task: Task | null) => boolean) => {
      for (let i = 0; i < 2000; i++) {
        const task = await store.getTask(id);
        if (predicate(task)) return task!;
        await delay(5);
      }
      assert.fail('timed out waiting for the task store');
    };
    try {
      for (let i = 0; i < 1000 && !registry.getBinding(id); i++) await delay(5);
      const binding = registry.getBinding(id);
      assert.ok(binding?.executionId, 'replay-capable dispatch');
      const base = { taskId: id, contextId: contextId! };
      binding.sink.pushArtifact({ ...base, lastChunk: true,
        artifact: { artifactId: 'file', parts: [{ raw, filename: 'f.bin' }] } });
      await until(task => task?.artifacts?.length === 1);
      const beforeProgress = writes.length;
      for (let i = 0; i < 5; i++) {
        binding.sink.pushStatus({ ...base, final: false, status: { state: TaskState.WORKING,
          message: { role: 'agent', messageId: `progress-${i}`, parts: [{ text: `step ${i}` }] } } });
        await until(task => task?.status.message?.messageId === `progress-${i}`);
      }
      const progressWrites = writes.slice(beforeProgress);
      assert.ok(progressWrites.length >= 5, `progress writes: ${progressWrites.length}`);
      assert.ok(progressWrites.every(w => w.keepStoredArtifacts),
        `status-only writes must not re-send the stored file: ${JSON.stringify(progressWrites)}`);
      const polled = await store.getTask(id);
      assert.equal((polled?.artifacts?.[0]?.parts[0] as { raw: string }).raw, raw);

      binding.sink.pushArtifact({ ...base, lastChunk: true,
        artifact: { artifactId: 'second', parts: [{ text: 'more output' }] } });
      await until(task => task?.artifacts?.length === 2);
      binding.sink.pushStatus({ ...base, final: true, status: { state: TaskState.COMPLETED } });
      binding.sink.finish();
      const done = await until(task => task?.status.state === TaskState.COMPLETED);
      assert.deepEqual(done.artifacts?.map(a => a.artifactId), ['file', 'second']);
      assert.equal((done.artifacts?.[0]?.parts[0] as { raw: string }).raw, raw);
      assert.ok(writes.some(w => !w.keepStoredArtifacts && w.artifacts === 2), 'the second artifact was sent');
    } finally {
      registry.getBinding(id)?.sink.finish();
      await delay(20);
      await store.deleteTask(id);
      await sql.end();
    }
  });

// ---------------------------------------------------------------------------
// issue #640 — resident backpressure, per-task caps, offload-failure handling.
// ---------------------------------------------------------------------------

// A fake offload connection: a tagged-template that records/﻿ignores the INSERT
// (or throws, to exercise the offload-failure path), plus the `begin`/`unsafe`
// surface offloadArtifactFrame uses when a statement_timeout is configured.
function fakeOffloadSql(opts: { fail?: boolean } = {}): Sql {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tag: any = async () => {
    if (opts.fail) throw new Error('offload db down');
    return [];
  };
  tag.unsafe = async () => [];
  tag.begin = (fn: (tx: unknown) => unknown) => fn(tag);
  return tag as unknown as Sql;
}

function makeWsPauseCapture(): { ws: WebSocket; sent: string[]; paused: number; resumed: number } {
  const sent: string[] = [];
  const counters = { paused: 0, resumed: 0 };
  const ws = {
    close: () => undefined,
    send: (data: string | Buffer) => sent.push(typeof data === 'string' ? data : data.toString('utf-8')),
    pause: () => { counters.paused++; },
    resume: () => { counters.resumed++; },
  } as unknown as WebSocket;
  return { ws, sent, get paused() { return counters.paused; }, get resumed() { return counters.resumed; } };
}

function runToFailure(executor: WSForwardingExecutor, registry: Registry, id: string, frames: (binding: ReturnType<Registry['getBinding']> & object) => void) {
  const task = {
    id, contextId: id,
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  } as unknown as Task;
  const msg = { role: 'user', parts: [{ kind: 'text', text: 'hi' }], messageId: `m-${id}` } as unknown as Message;
  const gen = executor.executeStream(task, msg);
  const first = gen.next();
  const binding = registry.getBinding(id)!;
  frames(binding);
  return { task, gen, first, binding };
}

const bigCaps = (over: Partial<TaskArtifactCapsConfig> = {}): TaskArtifactCapsConfig => ({
  maxFileBytes: 1_000_000_000, maxInlineBytes: 1_000_000_000, maxParts: 1_000_000, ...over,
});

test('per-task file-byte cap fails the task with artifact_cap_exceeded', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'cap', clientId: 'c', ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0,
  });
  const taskStore = captureTaskStore();
  const budget = new ResidentArtifactBudget({ processCapBytes: 0, perAgentCapBytes: 0, resumeFraction: 0.5, pauseDeadlineMs: 0 });
  const executor = new WSForwardingExecutor(
    'cap', registry, taskStore, 0, undefined, undefined, undefined, undefined,
    fakeOffloadSql(), budget, bigCaps({ maxFileBytes: 150 }),
  );

  const { task, gen, first } = runToFailure(executor, registry, 't-cap', (binding) => {
    for (const aid of ['a', 'b']) {
      binding.sink.pushArtifact({
        taskId: 't-cap', contextId: 't-cap',
        artifact: { artifactId: aid, parts: [{ raw: 'A'.repeat(100), filename: 'f.bin' }] },
      });
    }
  });
  await first;
  for await (const _e of gen) void _e;

  assert.equal(task.status.state, TaskState.FAILED);
  const cancels = sent.map((r) => JSON.parse(r)).filter((f) => f.type === 'task.cancel');
  assert.ok(cancels.some((f) => f.trigger === 'artifact_cap_exceeded'), 'task.cancel(artifact_cap_exceeded) sent');
  assert.equal(budget.residentBytes, 0, 'all resident charges released after failure');
});

test('offload failure fails the task and never retains bytes inline', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'off', clientId: 'c', ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0,
  });
  const taskStore = captureTaskStore();
  const budget = new ResidentArtifactBudget({ processCapBytes: 0, perAgentCapBytes: 0, resumeFraction: 0.5, pauseDeadlineMs: 0 });
  const executor = new WSForwardingExecutor(
    'off', registry, taskStore, 0, undefined, undefined, undefined, undefined,
    fakeOffloadSql({ fail: true }), budget, bigCaps(),
  );

  const { task, gen, first } = runToFailure(executor, registry, 't-off', (binding) => {
    binding.sink.pushArtifact({
      taskId: 't-off', contextId: 't-off',
      artifact: { artifactId: 'a', parts: [{ raw: 'A'.repeat(100), filename: 'f.bin' }] },
    });
  });
  await first;
  for await (const _e of gen) void _e;

  assert.equal(task.status.state, TaskState.FAILED);
  const cancels = sent.map((r) => JSON.parse(r)).filter((f) => f.type === 'task.cancel');
  assert.ok(cancels.some((f) => f.trigger === 'artifact_offload_failed'), 'task.cancel(artifact_offload_failed) sent');
  // No artifact carrying inline file bytes was ever persisted.
  const persistedInline = taskStore.updates.some((u) =>
    (u as { artifacts?: Artifact[] }).artifacts?.some((a) =>
      a.parts.some((p) => typeof (p as { raw?: unknown }).raw === 'string')));
  assert.equal(persistedInline, false, 'offload failure never falls back to inline bytes');
  assert.equal(budget.residentBytes, 0);
});

test('queued status messages are charged to the resident budget and released as they are consumed', async () => {
  const cap = makeWsPauseCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'chatty', clientId: 'c', ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(), allowedCallers: [], ws: cap.ws, connectedAt: 0,
  });
  const taskStore = captureTaskStore();
  const budget = new ResidentArtifactBudget({ processCapBytes: 100_000, perAgentCapBytes: 1_000, resumeFraction: 0.5, pauseDeadlineMs: 0 });
  const executor = new WSForwardingExecutor(
    'chatty', registry, taskStore, 0, undefined, undefined, undefined, undefined,
    fakeOffloadSql(), budget, bigCaps(),
  );

  const { gen, first } = runToFailure(executor, registry, 't-chatty', (binding) => {
    for (let i = 0; i < 4; i++) {
      binding.sink.pushStatus({
        taskId: 't-chatty', contextId: 't-chatty', final: false,
        status: {
          state: TaskState.WORKING, timestamp: new Date().toISOString(),
          message: { messageId: `m${i}`, role: 'agent', parts: [{ text: 'x'.repeat(500) }] },
        },
      } as never);
    }
    binding.sink.pushStatus({
      taskId: 't-chatty', contextId: 't-chatty', final: true,
      status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
    });
    binding.sink.finish();
  });
  assert.ok(cap.paused >= 1, 'a backlog of status messages pauses the socket like artifacts do');
  await first;
  for await (const _e of gen) void _e;
  assert.ok(cap.resumed >= 1);
  assert.equal(budget.residentBytes, 0, 'every status charge was released');
});

test('a flooding producer is paused and resumes once the queue drains (backpressure)', async () => {
  const cap = makeWsPauseCapture();
  const registry = new Registry();
  registry.registerAgent({
    agentId: 'flood', clientId: 'c', ownerPrincipal: 'eth:0x0',
    agentCard: makeAgentCard(), allowedCallers: [], ws: cap.ws, connectedAt: 0,
  });
  const taskStore = captureTaskStore();
  // Tiny per-agent cap so a short synchronous burst crosses it.
  const budget = new ResidentArtifactBudget({ processCapBytes: 10_000, perAgentCapBytes: 150, resumeFraction: 0.5, pauseDeadlineMs: 0 });
  const executor = new WSForwardingExecutor(
    'flood', registry, taskStore, 0, undefined, undefined, undefined, undefined,
    fakeOffloadSql(), budget, bigCaps(),
  );

  const { gen, first } = runToFailure(executor, registry, 't-flood', (binding) => {
    // Three 100-byte frames charged synchronously before the consume loop drains.
    for (const aid of ['a', 'b', 'c']) {
      binding.sink.pushArtifact({
        taskId: 't-flood', contextId: 't-flood',
        artifact: { artifactId: aid, parts: [{ raw: 'A'.repeat(100), filename: 'f.bin' }] },
      });
    }
    binding.sink.pushStatus({
      taskId: 't-flood', contextId: 't-flood', final: true,
      status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
    });
    binding.sink.finish();
  });
  assert.ok(cap.paused >= 1, 'the flooding socket is paused once the per-agent cap is crossed');
  await first;
  for await (const _e of gen) void _e;
  assert.ok(cap.resumed >= 1, 'the socket resumes once the backlog drains');
  assert.equal(budget.residentBytes, 0);
});

test('a transfer during task marker persistence cannot receive a signed input URL', async () => {
  const registry = new Registry();
  const socket = makeWsCapture();
  const conn = { agentId: 'files', clientId: 'worker', ownerPrincipal: 'owner', ownerRevision: 1,
    protocolCapabilities: ['managed-files-v1', TASK_REPLAY_CAPABILITY], agentCard: makeAgentCard(),
    allowedCallers: ['google:sub:42'], ws: socket.ws, connectedAt: 0 };
  registry.registerAgent(conn);
  const store = new InMemoryTaskStore();
  let unsent = 0;
  Object.assign(store, { markExecution: async () => {
    registry.updateOwner('files', 'new-owner', 2, null);
    return { failUnsent: async () => { unsent++; } };
  } });
  const id = 'af188524-bcc4-4c93-bfea-e80de0e2cbcd';
  const attachments = { claimInputs: async () => new Map([[id, 'https://storage.example/private']]) };
  const executor = new WSForwardingExecutor('files', registry, store, undefined, undefined, undefined,
    attachments as unknown as import('./managed-files.js').ManagedFiles);
  const task = await store.createTask({ contextId: 'files' });
  const stream = executor.executeStream(task, { messageId: 'input', role: 'user', metadata: { _principalId: 'google:42' },
    parts: [{ url: 'urn:vicoop:attachment:' + id }] });
  for await (const _ of stream) void _;
  assert.equal(unsent, 1);
  assert.equal(registry.getBinding(task.id), undefined);
  assert.equal(socket.sent.some(raw => parseDownFrame(raw).type === 'task.assign'), false);
});

test('Orca Bot assignments attest only a sole matching direct grant', async () => {
  for (const allowedCallers of [[], ['apikey:bob'], ['apikey:alice', 'apikey:bob'], ['apikey:alice']]) {
    const { ws, sent } = makeWsCapture();
    const registry = new Registry();
    registry.registerAgent({
      agentId: 'orca', clientId: 'client', ownerPrincipal: 'eth:0x0', agentCard: makeAgentCard(),
      backendKind: 'orca-bot', allowedCallers, ws, connectedAt: 0,
      protocolCapabilities: [CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY],
    });
    const executor = new WSForwardingExecutor('orca', registry, noopTaskStore());
    const stream = executor.executeStream({
      id: 't', contextId: 'ctx', status: { state: TaskState.SUBMITTED },
    } as Task, {
      role: 'user', parts: [{ kind: 'text', text: 'hi' }], messageId: 'm',
      metadata: { _principalId: 'apikey:alice', singleCaller: true },
    } as unknown as Message);
    const first = stream.next();
    const frame = parseDownFrame(sent[0]!);
    assert.ok(frame.type === 'task.assign');
    assert.equal(frame.singleCaller, allowedCallers.length === 1 && allowedCallers[0] === 'apikey:alice' ? true : undefined);
    assert.deepEqual(frame.caller, { principal: { id: 'apikey:alice' } });
    const binding = registry.getBinding('t')!;
    binding.sink.pushStatus({
      taskId: 't', contextId: 'ctx', final: true,
      status: { state: TaskState.COMPLETED, timestamp: new Date().toISOString() },
    });
    binding.sink.finish();
    await first;
    for await (const event of stream) void event;
  }
});

for (const runtime of [
  { workspaceReset: true, workspaceRestored: false, conversationReset: true },
  { archiveRestored: true, workspaceRestored: true, conversationReset: true },
  { archiveRestored: true, workspaceRestored: true, conversationReset: false },
  { archiveRestored: true, workspaceRestored: true, conversationPending: true },
  { archiveRestored: true, workspaceRestored: false, conversationReset: false },
  { workspaceReset: true, workspaceRestored: false, conversationReset: false },
  { workspaceReset: true, workspaceRestored: false, conversationPending: true },
  { workspaceReset: true, archiveRestored: true, workspaceRestored: true, conversationReset: true },
]) test(`blocking send retains workspace notice ${Object.keys(runtime)[0]} and confirms successful storage`, async () => {
  for (const fails of [false, true]) {
    const { ws, sent } = makeWsCapture();
    const registry = new Registry();
    registry.registerAgent({ agentId: 'agent', clientId: 'client', ownerPrincipal: 'owner',
      protocolCapabilities: ['caller-runtime-v1', EXECUTION_SCOPE_V1_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY],
      agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
    const store = noopTaskStore();
    let committed = false;
    Object.assign(store, { updateTask: async (_id: string, _update: unknown, options?: { requireCommit?: boolean }) => {
      if (options?.requireCommit) {
        assert.equal(sent.some(frame => parseDownFrame(frame).type === 'task.ack'), false);
        if (fails) throw new Error('lost task store');
        committed = true;
      }
    } });
    const executor = new WSForwardingExecutor('agent', registry, store);
    const task = { id: 'runtime-reset', contextId: 'context', status: { state: TaskState.SUBMITTED } } as Task;
    const result = executor.execute(task, { role: 'user', messageId: 'm', parts: [{ text: 'hello' }],
      metadata: { _principalId: 'apikey:alice' } });
    const binding = registry.getBinding(task.id)!;
    const id = randomUUID();
    binding.nextClientSeq = 3;
    binding.sink.pushStatus({ taskId: task.id, contextId: 'context', status: { state: TaskState.WORKING },
      final: false, metadata: { 'vicoop.runtime': runtime } }, { id, seq: 0 });
    binding.sink.pushStatus({ taskId: task.id, contextId: 'context', status: { state: TaskState.COMPLETED }, final: true });
    binding.sink.finish();
    assert.deepEqual((await result).metadata?.['vicoop.runtime'], runtime);
    const receipt = sent.map(frame => parseDownFrame(frame)).find(frame => frame.type === 'task.ack');
    assert.equal(!!receipt, committed);
    assert.equal(committed, !fails);
    if (receipt) {
      assert.match(receipt.storedOutput!.scope, /^[a-f0-9]{64}$/);
      assert.equal(receipt.storedOutput!.id, id);
    }
  }
});

test('stored file receipts survive later task failure; a continued task clears a previous workspace reset', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({ agentId: 'agent', clientId: 'client', ownerPrincipal: 'owner',
    protocolCapabilities: ['caller-runtime-v1', EXECUTION_SCOPE_V1_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY],
    agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
  const store = captureTaskStore();
  const executor = new WSForwardingExecutor('agent', registry, store);
  const task = { id: 'continued', contextId: 'ctx', status: { state: TaskState.INPUT_REQUIRED },
    metadata: { 'vicoop.runtime': { workspaceReset: true } } } as Task;
  const run = executor.execute(task, { messageId: 'next', role: 'user', parts: [{ text: 'continue' }],
    metadata: { _principalId: 'apikey:alice' } });
  const binding = registry.getBinding(task.id)!;
  const id = randomUUID();
  binding.sink.pushArtifact({ taskId: task.id, contextId: 'ctx', lastChunk: true,
    artifact: { artifactId: 'file', parts: [{ raw: 'YQ==', mediaType: 'text/plain' }] } }, { id, seq: 0 });
  binding.sink.pushStatus({ taskId: task.id, contextId: 'ctx', final: true, status: { state: TaskState.FAILED } });
  binding.sink.finish();
  const result = await run;
  assert.equal(result.status.state, TaskState.FAILED);
  assert.equal(result.metadata?.['vicoop.runtime'], undefined);
  assert.equal(result.artifacts?.[0].artifactId, 'file');
  assert.ok(sent.map(frame => parseDownFrame(frame)).some(frame => frame.type === 'task.ack' && frame.storedOutput?.id === id));
});

test('settled payment receipts preserve the stored-output confirmation for terminal files', async () => {
  const { ws, sent } = makeWsCapture();
  const registry = new Registry();
  registry.registerAgent({ agentId: 'agent', clientId: 'client', ownerPrincipal: 'owner',
    protocolCapabilities: ['caller-runtime-v1', EXECUTION_SCOPE_V1_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY],
    agentCard: makeAgentCard(), allowedCallers: [], ws, connectedAt: 0 });
  const executor = new WSForwardingExecutor('agent', registry, noopTaskStore());
  Object.assign(executor, { currentGate: () => ({
    open: async () => ({ kind: 'proceed', settlement: { mode: 'settled', metadata: { payment: 'paid' } } }),
    authorizeDelivery: async () => undefined, clear: async () => {},
  }) });
  const task = { id: 'paid-file', contextId: 'ctx', status: { state: TaskState.SUBMITTED } } as Task;
  const run = executor.execute(task, { messageId: 'in', role: 'user', parts: [{ text: 'work' }],
    metadata: { _principalId: 'apikey:alice' } });
  for (let i = 0; !registry.getBinding(task.id) && i < 100; i++) await delay(1);
  const binding = registry.getBinding(task.id)!;
  const id = randomUUID();
  binding.sink.pushStatus({ taskId: task.id, contextId: 'ctx', final: true, status: {
    state: TaskState.COMPLETED, message: { messageId: 'file', role: 'agent', parts: [{ raw: 'YQ==' }] },
  } }, { seq: 0, id });
  binding.sink.finish();
  assert.equal((await run).status.message?.metadata?.payment, 'paid');
  assert.ok(sent.map(frame => parseDownFrame(frame)).some(frame => frame.type === 'task.ack' && frame.storedOutput?.id === id));
});
