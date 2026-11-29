import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import {
  ByteBudgetGate,
  artifactBytes,
  estimateSerializedBytes,
  parseArtifactWriteBudget,
} from './artifact-write-gate.js';

test('gate bounds in-flight bytes and admits waiters FIFO', async () => {
  const gate = new ByteBudgetGate(100);
  const order: string[] = [];
  const a = await gate.acquire(60);
  const pending = {
    b: gate.acquire(60).then(release => { order.push('b'); return release; }),
    c: gate.acquire(10).then(release => { order.push('c'); return release; }),
  };
  await tick();
  // `c` would fit, but must not overtake `b`.
  assert.deepEqual(order, []);
  assert.equal(gate.inFlightBytes, 60);
  assert.equal(gate.waiting, 2);
  a();
  const b = await pending.b;
  const c = await pending.c;
  assert.deepEqual(order, ['b', 'c']);
  assert.equal(gate.inFlightBytes, 70);
  b();
  b(); // idempotent
  c();
  assert.equal(gate.inFlightBytes, 0);
});

test('a write larger than the budget runs alone and never deadlocks', async () => {
  const gate = new ByteBudgetGate(100);
  const big = await gate.acquire(10_000);
  assert.equal(gate.inFlightBytes, 100);
  let admitted = false;
  const waiting = gate.acquire(1).then(release => { admitted = true; return release; });
  await tick();
  assert.equal(admitted, false, 'nothing overlaps an over-budget write');
  big();
  const small = await waiting;
  const second = gate.acquire(10_000);
  await tick();
  assert.equal(gate.waiting, 1);
  small();
  (await second)();
  assert.equal(gate.inFlightBytes, 0);
});

test('zero-byte writes never wait, and a disabled gate never waits', async () => {
  const gate = new ByteBudgetGate(10);
  const full = await gate.acquire(10);
  const release = await gate.acquire(0);
  release();
  assert.equal(gate.inFlightBytes, 10);
  full();
  const disabled = new ByteBudgetGate(0);
  const releases = await Promise.all([disabled.acquire(1e9), disabled.acquire(1e9)]);
  assert.equal(disabled.inFlightBytes, 0);
  releases.forEach(r => r());
});

test('charge accounts without waiting and holds back later waiters', async () => {
  const gate = new ByteBudgetGate(100);
  const held = await gate.acquire(80);
  const charged = gate.charge(80);
  assert.equal(gate.inFlightBytes, 160);
  let admitted = false;
  const waiting = gate.acquire(30).then(r => { admitted = true; return r; });
  held();
  await tick();
  assert.equal(admitted, false);
  charged();
  (await waiting)();
  assert.equal(gate.inFlightBytes, 0);
});

test('budget env parsing and size estimation', () => {
  assert.equal(parseArtifactWriteBudget(undefined), 16 * 1024 * 1024);
  assert.equal(parseArtifactWriteBudget(''), 16 * 1024 * 1024);
  assert.equal(parseArtifactWriteBudget('garbage'), 16 * 1024 * 1024);
  assert.equal(parseArtifactWriteBudget('-1'), 16 * 1024 * 1024);
  assert.equal(parseArtifactWriteBudget('0'), 0);
  assert.equal(parseArtifactWriteBudget('1048576'), 1048576);
  const raw = 'A'.repeat(4096);
  const artifacts = [{ artifactId: 'a', parts: [{ raw, filename: 'f.bin' }, { data: { n: 1 } }] }];
  const estimate = estimateSerializedBytes(artifacts);
  const actual = JSON.stringify(artifacts).length;
  assert.ok(estimate >= raw.length && Math.abs(estimate - actual) < 64, `${estimate} vs ${actual}`);
  assert.equal(artifactBytes(undefined), 0);
  assert.equal(artifactBytes([]), 0);
  assert.equal(artifactBytes(artifacts), estimate);
});
