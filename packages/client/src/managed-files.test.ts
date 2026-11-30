import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UpFrame } from '@vicoop-bridge/protocol';
import { AttachmentDelivery } from './managed-files.js';
import { mapPartsToCodexInput } from './backends/codex.js';

test('a queued artifact and its terminal stay behind storage confirmation', async () => {
  const artifact = { type: 'task.artifact' as const, taskId: 'task', artifact: {
    artifactId: 'stable', parts: [{ kind: 'file' as const, file: { bytes: 'YQ==' } }],
  } };
  const terminal = { type: 'task.complete' as const, taskId: 'task', status: { state: 'completed' as const } };
  for (const fail of [false, true]) {
    const frames: UpFrame[] = [];
    let finish!: (url: string) => void, reject!: (err: Error) => void;
    const uploaded = new Promise<string>((resolve, r) => { finish = resolve; reject = r; });
    const delivery = new AttachmentDelivery('task', async bytes => {
      assert.equal(bytes.toString(), 'a');
      return uploaded;
    }, frame => frames.push(frame), new AbortController().signal);
    delivery.send(artifact);
    delivery.send(terminal);
    assert.equal(frames.length, 0);
    if (fail) reject(new Error('rejected'));
    else finish('urn:vicoop:attachment:confirmed');
    await delivery.settle();
    assert.deepEqual(frames.map(f => f.type), fail ? ['task.fail'] : ['task.artifact', 'task.complete']);
    if (frames[0]?.type === 'task.artifact') {
      assert.equal(frames[0].artifact.artifactId, 'stable');
      assert.deepEqual(frames[0].artifact.parts, [{ kind: 'file', file: { uri: 'urn:vicoop:attachment:confirmed' } }]);
    }
  }
});

test('Codex maps an HTTPS image with the existing pinned fetcher and honors the container policy', async () => {
  const written: Buffer[] = [];
  const io = { mkdtemp: async () => '/tmp/mock-image', rm: async () => {},
    writeFile: async (_: string, bytes: Buffer) => { written.push(bytes); } };
  const parts = [{ kind: 'file' as const, file: { uri: 'https://files.example/art', mimeType: 'image/png' } }];
  const enabled = await mapPartsToCodexInput(parts, io, undefined, {
    resolveHost: async () => ['8.8.8.8'], fetchImplForTest: async () => new Response('data', { headers: { 'content-type': 'image/png' } }),
  });
  assert.equal(enabled.ok, true);
  assert.deepEqual(written, [Buffer.from('data')]);
  const disabled = await mapPartsToCodexInput(parts, io, undefined, { enabled: false });
  assert.equal(disabled.ok, false);
});
