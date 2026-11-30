import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ArtifactResidencyGate,
  artifactResidentBytes,
  parseArtifactIngestBudget,
} from './artifact-ingest-gate.js';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('acquisitions within budget increment residentBytes; release decrements; release is idempotent', async () => {
  const gate = new ArtifactResidencyGate(1000);
  assert.equal(gate.residentBytes, 0);
  const a = await gate.acquire(400);
  assert.equal(gate.residentBytes, 400);
  const b = await gate.acquire(400);
  assert.equal(gate.residentBytes, 800);
  a();
  assert.equal(gate.residentBytes, 400);
  a(); // idempotent: double-call must not double-decrement
  assert.equal(gate.residentBytes, 400);
  b();
  assert.equal(gate.residentBytes, 0);
});

test('an over-budget acquire WAITS without charging, then is admitted FIFO once room opens', async () => {
  const gate = new ArtifactResidencyGate(1000);
  const a = await gate.acquire(400);
  const b = await gate.acquire(400);
  assert.equal(gate.residentBytes, 800);
  // 800 + 400 > 1000 -> the third waits rather than failing.
  let admitted = false;
  const pending = gate.acquire(400).then((release) => { admitted = true; return release; });
  await tick();
  assert.equal(admitted, false, 'over-budget acquire must park, not resolve');
  assert.equal(gate.waiting, 1);
  assert.equal(gate.residentBytes, 800);
  // Free one earlier reservation; the waiter now fits and is granted.
  a();
  const release = await pending;
  assert.equal(admitted, true);
  assert.equal(gate.residentBytes, 800);
  b();
  release();
  assert.equal(gate.residentBytes, 0);
});

test('a budget of 0 disables the gate: every acquire resolves immediately and residency stays 0', async () => {
  const gate = new ArtifactResidencyGate(0);
  const r1 = await gate.acquire(1e9);
  const r2 = await gate.acquire(1e9);
  assert.equal(gate.residentBytes, 0);
  r1();
  r2();
  assert.equal(gate.residentBytes, 0);
});

test('a single artifact larger than the whole budget runs alone, blocking the next until it drains', async () => {
  const gate = new ArtifactResidencyGate(1000);
  // Clamped to the whole budget so it still runs — but only while nothing else
  // is resident.
  const big = await gate.acquire(5000);
  assert.equal(gate.residentBytes, 1000);
  let nextAdmitted = false;
  const next = gate.acquire(1).then((release) => { nextAdmitted = true; return release; });
  await tick();
  assert.equal(nextAdmitted, false, 'nothing overlaps an artifact that filled the budget');
  assert.equal(gate.residentBytes, 1000);
  big();
  const release = await next;
  assert.equal(nextAdmitted, true);
  release();
  assert.equal(gate.residentBytes, 0);
});

test('zero-byte acquisitions never charge the budget and never wait', async () => {
  const gate = new ArtifactResidencyGate(1000);
  const full = await gate.acquire(1000);
  assert.equal(gate.residentBytes, 1000);
  const zero = await gate.acquire(0); // resolves although the budget is full
  assert.equal(gate.residentBytes, 1000);
  zero();
  assert.equal(gate.residentBytes, 1000);
  full();
  assert.equal(gate.residentBytes, 0);
});

test('budget env parsing: default on unset/empty/invalid, 0 disables, valid floors', () => {
  const DEFAULT = 128 * 1024 * 1024;
  assert.equal(parseArtifactIngestBudget(undefined), DEFAULT);
  assert.equal(parseArtifactIngestBudget(''), DEFAULT);
  assert.equal(parseArtifactIngestBudget('   '), DEFAULT);
  assert.equal(parseArtifactIngestBudget('garbage'), DEFAULT);
  assert.equal(parseArtifactIngestBudget('-1'), DEFAULT);
  assert.equal(parseArtifactIngestBudget('0'), 0);
  assert.equal(parseArtifactIngestBudget('1048576'), 1048576);
  assert.equal(parseArtifactIngestBudget('1048576.9'), 1048576);
});

test('artifactResidentBytes counts the inline bytes that dominate an artifact', () => {
  const raw = 'A'.repeat(4096);
  const artifact = { artifactId: 'a', parts: [{ raw, filename: 'f.bin' }] };
  const estimate = artifactResidentBytes(artifact);
  assert.ok(estimate >= raw.length, `${estimate} should cover the inline payload`);
});
