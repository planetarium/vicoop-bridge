// Fly runs this in a one-off release Machine with the deployed image and secrets.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AttachmentStore } from '../src/attachment-store.js';

const store = AttachmentStore.configured(process.env);
if (!store) {
  console.log('Managed attachments disabled');
} else {
  const id = randomUUID();
  const bytes = randomBytes(32);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const grant = store.upload(id, { size: bytes.length, sha256, mediaType: 'application/octet-stream' }, 120);
  const options = () => ({ redirect: 'error' as const, signal: AbortSignal.timeout(10_000) });
  const put = async (body: Buffer, headers = grant.headers) => {
    const response = await fetch(grant.uploadUrl, { ...options(), method: 'PUT', headers, body: new Uint8Array(body) });
    await response.body?.cancel();
    return response.status;
  };
  try {
    const bad = await put(randomBytes(bytes.length));
    assert.ok(bad >= 400 && bad < 500, 'Storage accepted a mismatched SHA-256');
    const written = await put(bytes);
    assert.ok(written >= 200 && written < 300, 'Signed upload failed with HTTP ' + written);
    assert.equal(await store.matches(id, bytes.length, sha256), true, 'Stored checksum or length differs');
    assert.equal(await put(bytes), 412, 'Storage must reject overwrite');
    const download = new URL(store.download(id, 120));
    const result = await fetch(download, options());
    assert.equal(result.status, 200, 'Signed download failed');
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    download.search = '';
    const anonymous = await fetch(download, options());
    await anonymous.body?.cancel();
    assert.ok([401, 403, 404].includes(anonymous.status), 'Bucket must deny anonymous reads');
  } finally {
    await store.remove(id);
  }
  console.log('Private attachment upload, checksum, create-only write, signed read and deletion verified');
}
