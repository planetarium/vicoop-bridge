// Run with pnpm exec tsx packages/client/scripts/codex-http-smoke.ts.
// Real Codex app-server, isolated home, synthetic Responses stream, no provider account.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as relay, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppServerRpcClient } from '../src/backends/codex-rpc.js';
import {
  codexCallerAppServerArgs,
  createCodexAuthBroker,
  createCodexCredentialReader,
} from '../src/codex-auth-broker.js';

const home = await mkdtemp(join(tmpdir(), 'codex-http-'));
const model = 'local-model';
const requests: string[] = [];
const upstream = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  assert.equal(req.url, '/v1/responses');
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers['x-api-key'], undefined);
  assert.equal(JSON.parse(body).model, model);
  requests.push(body);
  const n = requests.length;
  const output =
    n === 1
      ? {
          id: 'fc_test',
          type: 'function_call',
          call_id: 'call_test',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'printf "local-%s" result' }),
          status: 'completed',
        }
      : {
          id: 'msg_' + n,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'fixture reply ' + n, annotations: [] }],
        };
  const response = {
    id: 'resp_' + n,
    object: 'response',
    model,
    status: 'completed',
    output: [output],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: output },
    { type: 'response.completed', response },
  ])
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  res.end();
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const credential = createCodexCredentialReader({
  VICOOP_CODEX_RESPONSES_BASE_URL: 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port + '/v1',
  VICOOP_CODEX_RESPONSES_MODEL: model,
  VICOOP_CODEX_RESPONSES_AUTH: 'none',
  VICOOP_CODEX_RESPONSES_ALLOW_HTTP: 'true',
});
async function turn(resume?: string) {
  const auth = await credential();
  const broker = createCodexAuthBroker({
    credential,
    authentication: auth.kind,
    responsesProvider: auth.responsesProvider,
  });
  const tcp = relay((socket) => broker.attach(socket));
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  const base = 'http://127.0.0.1:' + (tcp.address() as AddressInfo).port;
  const rpc = new AppServerRpcClient({
    cwd: home,
    args: [
      ...codexCallerAppServerArgs(auth),
      '-c',
      'openai_base_url=' + JSON.stringify(base),
      '-c',
      'features.enable_request_compression=false',
      '-c',
      'cli_auth_credentials_store="ephemeral"',
    ],
    spawn: (cmd, args) =>
      Object.assign(
        spawn(cmd, args, { cwd: home, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home } }),
        { executionToken: broker.token }
      ),
  });
  const deadline = setTimeout(() => rpc.kill(), 45000);
  try {
    rpc.start();
    await rpc.request('initialize', {
      clientInfo: { name: 'http-smoke', version: '1' },
      capabilities: { experimentalApi: true },
    });
    rpc.notify('initialized');
    await rpc.authenticateExecution();
    const { thread } = await rpc.request<{ thread: { id: string } }>(
      resume ? 'thread/resume' : 'thread/start',
      {
        ...(resume ? { threadId: resume } : {}),
        cwd: home,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        model,
      }
    );
    const completed = new Promise<any>((resolve) =>
      rpc.onNotification((method, p) => {
        if (method === 'turn/completed') resolve(p);
      })
    );
    await rpc.request('turn/start', {
      threadId: thread.id,
      input: [{ type: 'text', text: resume ? 'continue fixture' : 'start fixture' }],
    });
    const result = await Promise.race([
      completed,
      rpc.waitForClose().then(() => {
        throw Error('Codex stopped');
      }),
    ]);
    assert.equal(result.turn.status, 'completed', JSON.stringify(result.turn.error));
    assert.ok(requests.every((body) => !body.includes(broker.token)));
    return thread.id;
  } finally {
    clearTimeout(deadline);
    rpc.kill();
    broker.revoke();
    tcp.close();
    await rpc.waitForClose();
  }
}
try {
  const id = await turn();
  assert.equal(requests.length, 2);
  assert.match(requests[1], /function_call_output/);
  assert.match(requests[1], /local-result/);
  assert.equal(await turn(id), id);
  assert.equal(requests.length, 3);
  assert.match(requests[2], /fixture reply 2/);
  assert.match(requests[2], /continue fixture/);
  console.log('Codex HTTP stream, shell tool and resume passed');
} finally {
  upstream.close();
  await rm(home, { recursive: true, force: true });
}
