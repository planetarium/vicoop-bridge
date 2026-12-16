import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { createServer as relay, type AddressInfo } from 'node:net';
import { createCodexAuthBroker, createCodexCredentialReader } from './codex-auth-broker.js';

const config = {
  VICOOP_CODEX_RESPONSES_BASE_URL: 'http://10.20.30.2:8888/v1',
  VICOOP_CODEX_RESPONSES_MODEL: 'local',
  VICOOP_CODEX_RESPONSES_AUTH: 'none',
  VICOOP_CODEX_RESPONSES_ALLOW_HTTP: 'true',
};

test('HTTP requires both opt-ins and a canonical local address without credentials', async () => {
  for (const host of ['127.0.0.1', '[::1]', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1']) {
    const credential = createCodexCredentialReader({
      ...config,
      VICOOP_CODEX_RESPONSES_BASE_URL: 'http://' + host + ':80/v1/',
    });
    const selected = await credential();
    assert.equal(selected.kind, 'none');
    assert.equal(selected.secret, undefined);
    const broker = createCodexAuthBroker({
      credential,
      authentication: selected.kind,
      responsesProvider: selected.responsesProvider,
    });
    await broker.ready;
    broker.revoke();
  }
  for (const address of [
    'localhost:80',
    'example.org:80',
    '8.8.8.8:80',
    '172.15.1.1:80',
    '172.32.1.1:80',
    '192.169.0.1:80',
    '169.254.169.254:80',
    '100.100.100.200:80',
    '[fd00::1]:80',
    '[::ffff:127.0.0.1]:80',
    '127.1:80',
    '2130706433:80',
    '0177.0.0.1:80',
    '0x7f000001:80',
    '10.0.0.1',
    '10.0.0.1:0',
    '10.0.0.1:65536',
    'user@10.0.0.1:80',
    '10.0.0.1:80/?',
    '10.0.0.1:80/#',
    '10.0.0.1:80/foo/../v1',
    '10.0.0.1:80/\\evil',
  ]) {
    assert.throws(
      () => createCodexCredentialReader({ ...config, VICOOP_CODEX_RESPONSES_BASE_URL: 'http://' + address }),
      address
    );
  }
  for (const change of [
    { VICOOP_CODEX_RESPONSES_AUTH: undefined },
    { VICOOP_CODEX_RESPONSES_ALLOW_HTTP: undefined },
    { VICOOP_CODEX_RESPONSES_AUTH: 'api-key' },
    { VICOOP_CODEX_RESPONSES_ALLOW_HTTP: 'false' },
    { VICOOP_CODEX_RESPONSES_BASE_URL: 'https://example.org/v1' },
    { VICOOP_CODEX_RESPONSES_EXTRA_HEADERS: '{}' },
    { VICOOP_CODEX_RESPONSES_API_KEY: 'secret' },
    { OPENAI_API_KEY: 'secret' },
    { AZURE_OPENAI_API_KEY: 'secret' },
    { CODEX_API_KEY: 'secret' },
  ])
    assert.throws(() => createCodexCredentialReader({ ...config, ...change }));
  assert.throws(() =>
    createCodexAuthBroker({ authentication: 'none', credential: createCodexCredentialReader(config) })
  );
});

test('HTTP pins the destination and model, strips caller headers and rejects redirects', async () => {
  const seen: Array<{ path: string; headers: IncomingHttpHeaders; body: string }> = [];
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url!, headers: req.headers, body });
    if (req.url?.endsWith('/compact')) res.writeHead(307, { location: '/wrong' });
    res.end('{}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const host = '127.0.0.1:' + (upstream.address() as AddressInfo).port;
  const env = { ...config, VICOOP_CODEX_RESPONSES_BASE_URL: 'http://' + host + '/v1/' };
  const credential = createCodexCredentialReader(env);
  const broker = createCodexAuthBroker({
    credential,
    authentication: 'none',
    responsesProvider: (await credential()).responsesProvider,
  });
  const tcp = relay((socket) => broker.attach(socket));
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  const send = (path: string, body = '{"model":"local"}', grant = broker.token) =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        'http://127.0.0.1:' + (tcp.address() as AddressInfo).port + path,
        {
          method: 'POST',
          agent: false,
          headers: {
            authorization: 'Bearer ' + grant,
            host: 'wrong.example',
            'x-api-key': 'bad',
            cookie: 'bad',
            session_id: grant,
            'proxy-authorization': 'bad',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        }
      );
      req.on('error', reject);
      req.end(body);
    });
  try {
    assert.equal(await send('/responses', undefined, 'bad'), 401);
    assert.equal(await send('/responses?route=elsewhere'), 403);
    assert.equal(await send('/responses', '{"model":"other"}'), 403);
    assert.equal(await send('/responses', '{"model":"other","model":"local"}'), 200);
    assert.equal(await send('/responses/compact'), 502);
    env.VICOOP_CODEX_RESPONSES_ALLOW_HTTP = 'false';
    assert.equal(await send('/responses'), 503);
    assert.deepEqual(
      seen.map((s) => s.path),
      ['/v1/responses', '/v1/responses/compact']
    );
    for (const { headers, body } of seen) {
      assert.equal(headers.host, host);
      assert.equal(body, '{"model":"local"}');
      assert.ok(!JSON.stringify(headers).includes(broker.token));
      for (const key of ['authorization', 'proxy-authorization', 'x-api-key', 'cookie', 'session_id'])
        assert.equal(headers[key], undefined);
    }
  } finally {
    broker.revoke();
    tcp.close();
    upstream.close();
  }
});
