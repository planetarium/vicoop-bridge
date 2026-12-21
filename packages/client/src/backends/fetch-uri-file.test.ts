import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INPUT_FILE_MAX_BYTES, fetchUriToBytes } from './fetch-uri-file.js';

const NEVER: AbortSignal = new AbortController().signal;
const PUBLIC_IP = ['93.184.216.34'];

test('fetchUriToBytes: fetches supported https content as base64', async () => {
  const body = Buffer.from('png-bytes');
  const result = await fetchUriToBytes(
    'https://example.com/x.png',
    'image/png',
    {
      fetchImplForTest: async () =>
        new Response(body, {
          headers: { 'content-type': 'image/png', 'content-length': String(body.length) },
        }),
      resolveHost: async () => PUBLIC_IP,
    },
    NEVER,
  );
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.bytes, body.toString('base64'));
});

test('fetchUriToBytes: blocks non-https schemes before fetch', async () => {
  let fetched = false;
  await assert.rejects(
    fetchUriToBytes(
      'file:///etc/passwd',
      'image/png',
      {
        fetchImplForTest: async () => {
          fetched = true;
          return new Response(Buffer.from('unused'), { headers: { 'content-type': 'image/png' } });
        },
        resolveHost: async () => PUBLIC_IP,
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_blocked_host' },
  );
  assert.equal(fetched, false);
});

test('fetchUriToBytes: blocks hosts resolving to private addresses', async () => {
  await assert.rejects(
    fetchUriToBytes(
      'https://example.com/x.png',
      'image/png',
      {
        fetchImplForTest: async () => new Response(Buffer.from('unused'), { headers: { 'content-type': 'image/png' } }),
        resolveHost: async () => ['169.254.169.254'],
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_blocked_host' },
  );
});

test('fetchUriToBytes: blocks direct IPv6 loopback hosts', async () => {
  await assert.rejects(
    fetchUriToBytes(
      'https://[::1]/x.png',
      'image/png',
      {
        fetchImplForTest: async () => new Response(Buffer.from('unused'), { headers: { 'content-type': 'image/png' } }),
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_blocked_host' },
  );
});

test('fetchUriToBytes: timeout bounds hostname resolution', async (t) => {
  // Drive the deadline with mock timers instead of a real sub-10ms timer.
  // A real short timer racing a never-resolving resolveHost is flaky under
  // CI load: the timeout timer is unref'd, so if it becomes the only live
  // handle the runner can begin to exit and cancel in-flight siblings
  // (`cancelledByParent`). Ticking deterministically keeps it instant and
  // off the wall clock. See issue #312.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = fetchUriToBytes(
    'https://example.com/x.png',
    'image/png',
    {
      timeoutMs: 5,
      fetchImplForTest: async () => new Response(Buffer.from('unused'), { headers: { 'content-type': 'image/png' } }),
      resolveHost: async () => new Promise<string[]>(() => undefined),
    },
    NEVER,
  );
  t.mock.timers.tick(5);
  await assert.rejects(pending, { name: 'FetchUriError', code: 'fetch_failed' });
});

test('fetchUriToBytes: revalidates redirect targets', async () => {
  await assert.rejects(
    fetchUriToBytes(
      'https://example.com/start',
      'image/png',
      {
        fetchImplForTest: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://private.example/x.png' },
          }),
        resolveHost: async (host) => (host === 'private.example' ? ['10.0.0.1'] : PUBLIC_IP),
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_blocked_host' },
  );
});

test('fetchUriToBytes: rejects Content-Length over the inbound cap', async () => {
  await assert.rejects(
    fetchUriToBytes(
      'https://example.com/x.png',
      'image/png',
      {
        fetchImplForTest: async () =>
          new Response(Buffer.from('unused'), {
            headers: { 'content-type': 'image/png', 'content-length': String(6 * 1024 * 1024) },
          }),
        resolveHost: async () => PUBLIC_IP,
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_too_large' },
  );
});

test('fetchUriToBytes: rejects responses that exceed the inbound cap while streaming', async () => {
  await assert.rejects(
    fetchUriToBytes(
      'https://example.com/x.png',
      'image/png',
      {
        fetchImplForTest: async () =>
          new Response(Buffer.alloc(INPUT_FILE_MAX_BYTES + 1), {
            headers: { 'content-type': 'image/png' },
          }),
        resolveHost: async () => PUBLIC_IP,
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_too_large' },
  );
});

test('fetchUriToBytes: rejects empty response bodies', async () => {
  await assert.rejects(
    fetchUriToBytes(
      'https://example.com/x.png',
      'image/png',
      {
        fetchImplForTest: async () =>
          new Response(null, {
            headers: { 'content-type': 'image/png' },
          }),
        resolveHost: async () => PUBLIC_IP,
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_failed' },
  );
});

test('fetchUriToBytes: rejects unsupported observed MIME', async () => {
  await assert.rejects(
    fetchUriToBytes(
      'https://example.com/archive.zip',
      'application/zip',
      {
        fetchImplForTest: async () =>
          new Response(Buffer.from('zip'), {
            headers: { 'content-type': 'application/zip', 'content-length': '3' },
          }),
        resolveHost: async () => PUBLIC_IP,
      },
      NEVER,
    ),
    { name: 'FetchUriError', code: 'fetch_mime_mismatch' },
  );
});

test('fetchUriToBytes: reject mixed DNS answers containing special-use addresses before connecting', async () => {
  for (const address of [
    '192.0.0.8', '192.0.2.5', '192.88.99.2', '198.18.0.10', '198.19.255.255',
    '198.51.100.1', '203.0.113.4', '::ffff:198.18.0.10', '64:ff9b::7f00:1',
    '100::1', '2001:2::1', '2001:db8::1', '2002::1', '3fff:fff::1', 'fec0::1',
  ]) {
    let requested = false;
    await assert.rejects(fetchUriToBytes('https://connector.example/image', 'image/png', {
      allowedOrigins: ['https://connector.example'],
      resolveHost: async () => [...PUBLIC_IP, address],
      fetchImplForTest: async () => {
        requested = true;
        return new Response('data', { headers: { 'content-type': 'image/png' } });
      },
    }, NEVER), { code: 'fetch_blocked_host' }, address);
    assert.equal(requested, false);
  }
});

test('fetchUriToBytes: allow public IPv6 and public IPv4 via the well-known NAT64 prefix', async () => {
  for (const address of ['2606:4700:4700::1111', '64:ff9b::808:808']) {
    const file = await fetchUriToBytes('https://connector.example/image', 'image/png', {
      allowedOrigins: ['https://connector.example'],
      resolveHost: async () => [address],
      fetchImplForTest: async () => new Response('data', { headers: { 'content-type': 'image/png' } }),
    }, NEVER);
    assert.equal(file.bytes, 'ZGF0YQ==');
  }
});

test('opaque managed downloads accept binary data without changing image defaults', async () => {
  const policy = {
    fetchImplForTest: async () => new Response(new Uint8Array([0, 255]), {
      headers: { 'content-type': 'application/octet-stream' },
    }),
    resolveHost: async () => PUBLIC_IP,
  };
  const url = 'https://example.com/result.bin';
  await assert.rejects(fetchUriToBytes(url, undefined, policy, NEVER), { code: 'fetch_mime_mismatch' });
  const file = await fetchUriToBytes(url, undefined, { ...policy, opaqueFile: true }, NEVER);
  assert.equal(file.bytes, 'AP8=');
});
