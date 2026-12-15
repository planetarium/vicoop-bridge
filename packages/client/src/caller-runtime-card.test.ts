import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentCard, OPERATION_APPROVAL_EXTENSION_URI, OPENAI_COMPAT_EXTENSION_URI, TRACEABILITY_EXTENSION_URI } from '@vicoop-bridge/protocol';
import { resolveBundledCard } from './bundled-cards.js';
import { callerRuntimeCard } from './caller-runtime-card.js';

test('container cards advertise supported inline inputs without changing host cards', () => {
  for (const kind of ['claude', 'codex']) {
    const host = AgentCard.parse(resolveBundledCard(kind));
    const before = JSON.stringify(host);
    const isolated = callerRuntimeCard(host, kind);
    assert.doesNotMatch(isolated.description!, /HTTPS/);
    const withImages = callerRuntimeCard(host, kind, { imageUrls: true });
    assert.match(withImages.description!, /HTTPS file.uri/);
    assert.match(withImages.skills![0].description!, /operator-approved origins/);
    assert.equal(JSON.stringify(host), before);
    if (kind === 'codex') assert.ok(host.defaultInputModes?.includes('application/json'));
    assert.ok(!isolated.defaultInputModes?.includes('application/json'));
    assert.equal(isolated.defaultInputModes?.includes('application/pdf'), kind === 'claude');
    assert.ok(isolated.defaultInputModes?.includes('text/plain'));
    assert.deepEqual(isolated.defaultOutputModes, ['text/plain']);
    assert.equal(isolated.capabilities?.extensions?.some(e => e.uri === OPENAI_COMPAT_EXTENSION_URI || e.uri === TRACEABILITY_EXTENSION_URI), false);
    assert.doesNotMatch(isolated.description!, /persistent stdio|JSON data/);
    for (const skill of isolated.skills!) assert.doesNotMatch(skill.description!, /data.*parts|serialized/);
    assert.doesNotThrow(() => AgentCard.parse(isolated));
  }
});

test('custom cards retain service descriptions but cannot advertise only unsupported input modes', () => {
  const custom = AgentCard.parse({ name: 'service', version: '1', description: 'Weather service', defaultInputModes: ['text/plain', 'application/json'], defaultOutputModes: ['image/png'], skills: [{ id: 'files', name: 'files', description: 'service', tags: [], outputModes: ['application/pdf'] }] });
  const card = callerRuntimeCard(custom, 'codex', { custom: true });
  assert.match(card.description!, /Weather service/);
  assert.match(card.description!, /JSON data parts and arbitrary URI files are unsupported/);
  assert.deepEqual(card.defaultInputModes, ['text/plain']);
  assert.deepEqual(card.defaultOutputModes, ['text/plain']);
  assert.throws(() => callerRuntimeCard({ ...custom, defaultInputModes: ['application/json'] }, 'codex', { custom: true }), /must advertise supported/);
});

test('custom caller cards remove traceability without changing the original extension list', () => {
  const host = AgentCard.parse({ name: 'custom', version: '1',
    capabilities: { extensions: [{ uri: TRACEABILITY_EXTENSION_URI }] },
  });
  assert.deepEqual(callerRuntimeCard(host, 'claude', { custom: true }).capabilities?.extensions, []);
  assert.equal(host.capabilities?.extensions?.length, 1);
});

test('file delivery is advertised only for explicitly enabled Claude and Codex callers', () => {
  for (const kind of ['claude', 'codex']) {
    const card = AgentCard.parse(resolveBundledCard(kind));
    const enabled = callerRuntimeCard(card, kind, { fileDelivery: true });
    assert.deepEqual(enabled.defaultOutputModes, ['text/plain', '*/*']);
    assert.match(enabled.description!, /A2A FileParts/);
    assert.deepEqual(callerRuntimeCard(card, kind).defaultOutputModes, ['text/plain']);
  }
  assert.throws(() => callerRuntimeCard(AgentCard.parse(resolveBundledCard('claude')), 'openclaw', { fileDelivery: true }), /Claude and Codex only/);
});

test('operations-only caller agents advertise structured proposal output', () => {
  const host = AgentCard.parse(resolveBundledCard('codex'));
  const card = callerRuntimeCard(host, 'codex', { operations: ['merge-pr'] });
  assert.deepEqual(card.defaultOutputModes, ['text/plain','application/json']);
  assert.match(card.description ?? '', /operation proposals/);
});

test('file delivery and operation approval remain discoverable together', () => {
  const host = AgentCard.parse(resolveBundledCard('claude'));
  const card = callerRuntimeCard(host, 'claude', { fileDelivery: true, operations: ['merge-pr'] });
  assert.ok(card.defaultOutputModes?.includes('application/json'));
  assert.match(card.description!, /FileParts/);
  assert.match(card.description!, /operation proposals/);
  assert.deepEqual(card.capabilities?.extensions?.find(e => e.uri === OPERATION_APPROVAL_EXTENSION_URI)?.params,
    { operations: ['merge-pr'] });
});
