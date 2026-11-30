import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Artifact } from '@a2x/sdk';
import {
  TaskArtifactTotals, frameWeights, residentFrameWeight, taskArtifactCapsFromEnv,
} from './artifact-task-caps.js';

const fileFrame = (len: number): Artifact =>
  ({ artifactId: 'a', parts: [{ raw: 'A'.repeat(len), filename: 'f.bin' }] }) as unknown as Artifact;

const textFrame = (text: string): Artifact =>
  ({ artifactId: 'a', parts: [{ text }] }) as unknown as Artifact;

test('frameWeights separates file bytes, inline bytes, and part count', () => {
  const w = frameWeights({
    artifactId: 'a',
    parts: [{ raw: 'A'.repeat(100), filename: 'f.bin' }, { text: 'hello' }],
  } as unknown as Artifact);
  assert.equal(w.fileBytes, 100);
  assert.ok(w.inlineBytes > 0 && w.inlineBytes < 100, 'inline counts the text part only');
  assert.equal(w.parts, 2);
});

test('residentFrameWeight sums file and inline bytes', () => {
  assert.ok(residentFrameWeight(fileFrame(100)) >= 100);
  assert.ok(residentFrameWeight(textFrame('x'.repeat(50))) >= 50);
});

test('cumulative file-byte cap trips after the crossing frame', () => {
  const totals = new TaskArtifactTotals({ maxFileBytes: 250, maxInlineBytes: 0, maxParts: 0 });
  assert.equal(totals.add(frameWeights(fileFrame(100))), undefined);
  assert.equal(totals.add(frameWeights(fileFrame(100))), undefined); // 200
  const breach = totals.add(frameWeights(fileFrame(100))); // 300 > 250
  assert.ok(breach && breach.field === 'fileBytes');
  assert.equal(breach!.limit, 250);
  assert.equal(breach!.value, 300);
});

test('cumulative part-count cap trips a flood of tiny frames', () => {
  const totals = new TaskArtifactTotals({ maxFileBytes: 0, maxInlineBytes: 0, maxParts: 3 });
  assert.equal(totals.add(frameWeights(fileFrame(1))), undefined);
  assert.equal(totals.add(frameWeights(fileFrame(1))), undefined);
  assert.equal(totals.add(frameWeights(fileFrame(1))), undefined);
  const breach = totals.add(frameWeights(fileFrame(1)));
  assert.ok(breach && breach.field === 'parts');
});

test('a long stream of text deltas does not trip the part-count cap', () => {
  const totals = new TaskArtifactTotals({ maxFileBytes: 0, maxInlineBytes: 0, maxParts: 3 });
  for (let i = 0; i < 1000; i++) assert.equal(totals.add(frameWeights(textFrame('delta'), { folds: true })), undefined);
});

test('text frames that do not fold still count toward the part cap', () => {
  const totals = new TaskArtifactTotals({ maxFileBytes: 0, maxInlineBytes: 0, maxParts: 3 });
  for (let i = 0; i < 3; i++) assert.equal(totals.add(frameWeights(textFrame('whole'))), undefined);
  assert.equal(totals.add(frameWeights(textFrame('whole')))?.field, 'parts');
  assert.equal(frameWeights(textFrame('whole'), { folds: false }).parts, 1);
});

test('deeply nested content is still weighed', () => {
  let nested: unknown = 'D'.repeat(1_000_000);
  for (let i = 0; i < 80; i++) nested = { n: nested };
  const deep = { artifactId: 'a', metadata: { nested }, parts: [{ text: '' }] } as unknown as Artifact;
  assert.ok(frameWeights(deep).inlineBytes >= 1_000_000);
  assert.ok(residentFrameWeight(deep) >= 1_000_000);
});

test('a frame that is all envelope is weighed', () => {
  const heavy = {
    artifactId: 'a', name: 'n', metadata: { blob: 'M'.repeat(1_000_000) }, parts: [{ text: '' }],
  } as unknown as Artifact;
  const w = frameWeights(heavy);
  assert.ok(w.inlineBytes >= 1_000_000, 'metadata counts toward the inline cap');
  assert.ok(residentFrameWeight(heavy) >= 1_000_000, 'and toward the resident budget');
  const filePartMeta = {
    artifactId: 'a', parts: [{ raw: 'AAAA', filename: 'F'.repeat(500_000) }],
  } as unknown as Artifact;
  assert.ok(frameWeights(filePartMeta).inlineBytes >= 500_000, "a file part's own fields count too");
  assert.equal(frameWeights(filePartMeta).fileBytes, 4);
});

test('a 0 cap disables that field', () => {
  const totals = new TaskArtifactTotals({ maxFileBytes: 0, maxInlineBytes: 0, maxParts: 0 });
  for (let i = 0; i < 100; i++) assert.equal(totals.add(frameWeights(fileFrame(1_000_000))), undefined);
});

test('env caps have sane defaults', () => {
  const c = taskArtifactCapsFromEnv({});
  assert.ok(c.maxFileBytes > 0 && c.maxInlineBytes > 0 && c.maxParts > 0);
});
