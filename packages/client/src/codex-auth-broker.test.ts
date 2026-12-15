import test from 'node:test';
import assert from 'node:assert/strict';
import http, {createServer} from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import {createServer as tcpServer,connect} from 'node:net';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {codexCallerAppServerArgs,createCodexAuthBroker,createCodexCredentialReader,loadCodexModelCatalog,isSupportedCodexBrokerVersion} from './codex-auth-broker.js';

test('Codex caller overrides preserve provider arguments and disable only the selected features', () => {
  const defaults = Object.freeze(['app-server', '-c', 'model="host-model"']);
  const image = { features: { image_generation: false } } as const;
  const skills = { skills: { bundled: { enabled: false } } } as const;
  const imageArgs = ['-c', 'features.image_generation=false'];
  const skillsArgs = ['-c', 'skills.bundled.enabled=false'];
  const key = { kind: 'api-key', secret: 'fixture' } as const;
  assert.deepEqual(codexCallerAppServerArgs(key, defaults), defaults);
  assert.deepEqual(codexCallerAppServerArgs(key, undefined, image), ['app-server', ...imageArgs]);
  assert.deepEqual(codexCallerAppServerArgs({ ...key, kind: 'oauth' }, defaults, skills),
    [...defaults, ...skillsArgs]);
  const both = { ...image, ...skills };
  assert.deepEqual(codexCallerAppServerArgs({ ...key, azureModel: 'gpt-test' }, defaults, both),
    ['app-server', '-c', 'model="gpt-test"', ...imageArgs, ...skillsArgs]);
  const responsesProvider = { endpoint: 'https://example.test', model: 'custom' };
  assert.deepEqual(codexCallerAppServerArgs({ ...key, responsesProvider }, defaults, both),
    ['app-server', '-c', 'model="custom"', '-c', 'features.multi_agent=false', '-c', 'web_search="disabled"',
      ...imageArgs, ...skillsArgs]);
});

test('OAuth catalog uses host authentication and disables unsupported transports',async()=>{
 const credential=()=>({kind:'oauth' as const,secret:'host-secret',accountId:'account'});
 let calls=0;
 const fetchCatalog:typeof fetch=async(url,options)=>{
  calls++;
  assert.equal(String(url),'https://chatgpt.com/backend-api/codex/models?client_version=0.153.4');
  assert.equal(new Headers(options?.headers).get('authorization'),'Bearer host-secret');
  assert.equal(new Headers(options?.headers).get('chatgpt-account-id'),'account');
  assert.equal(options?.redirect,'error');
  return Response.json({models:[{slug:'gpt-test',supported_in_api:false,prefer_websockets:true,use_responses_lite:true}]});
 };
 const catalog=JSON.parse((await loadCodexModelCatalog(credential,'0.153.4',fetchCatalog))!);
 assert.deepEqual(catalog.models,[{slug:'gpt-test',supported_in_api:true,prefer_websockets:false,use_responses_lite:false}]);
 assert.equal(await loadCodexModelCatalog(()=>({kind:'api-key',secret:'api'}),'0.153.4',fetchCatalog),undefined);
 assert.equal(calls,1);
 await assert.rejects(loadCodexModelCatalog(credential,'0.153.4',async()=>Response.json({models:[{slug:'host-secret'}]})),/Invalid/);
 await assert.rejects(loadCodexModelCatalog(credential,'0.153.4',async()=>new Response('x'.repeat(2*1024*1024+1))),/limit/);
});

test('Codex broker substitutes API key/OAuth, restricts routes and sanitizes errors',async()=>{
 for(const kind of ['oauth','api-key'] as const) {
  let status=200;const received:any[]=[];
  const upstream=createServer(async(req,res)=>{for await(const _ of req){}received.push({url:req.url,headers:req.headers});res.writeHead(status,{'x-secret':'host-secret'});res.end(status===200?'data: {"type":"response.completed"}\n\n':'host-secret');});
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const broker=createCodexAuthBroker({authentication:kind,credential:()=>({kind,secret:'host-secret',accountId:'host-account'}),upstream:`http://127.0.0.1:${(upstream.address() as any).port}`});
  const tcp=tcpServer(socket=>broker.attach(socket));tcp.listen(0,'127.0.0.1');await once(tcp,'listening');
  const request=(path='/responses',token=broker.token)=>fetch(`http://127.0.0.1:${(tcp.address() as any).port}${path}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'chatgpt-account-id':'forged',cookie:'cookie'},body:JSON.stringify({model:'gpt-5.4',input:[],stream:true})});
  const upgrade=(token:string)=>new Promise<number>((resolve,reject)=>{
   const socket=connect((tcp.address() as any).port,'127.0.0.1');let response='';
   socket.on('connect',()=>socket.write(`GET /responses HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
   socket.on('data',chunk=>{response+=chunk.toString();if(response.includes('\r\n')){socket.destroy();resolve(Number(response.split(' ')[1]));}});
   socket.on('error',reject);socket.setTimeout(3000,()=>socket.destroy(new Error('upgrade response timed out')));
  });
  try {
   assert.equal(await upgrade('forged'),401);
   assert.equal(await upgrade(broker.token),426,'built-in provider needs immediate HTTP fallback');
   assert.equal((await request('/responses','forged')).status,401);
   assert.equal((await request('/files')).status,403);
   assert.equal((await request('/responses?upstream=other')).status,403);
   assert.equal(received.length,0);
   const r=await request();assert.equal(r.status,200);assert.equal(r.headers.get('x-secret'),null);assert.match(await r.text(),/response.completed/);
   assert.equal(received[0].headers.authorization,'Bearer host-secret');
   assert.equal(received[0].headers['chatgpt-account-id'],kind==='oauth'?'host-account':undefined);
   assert.equal(received[0].headers.cookie,undefined);
   assert.equal((await request('/responses/compact')).status,200);
   status=401;const failure=await request();assert.equal(failure.status,401);assert.ok(!(await failure.text()).includes('host-secret'));
   broker.revoke();await assert.rejects(request());
  } finally {broker.revoke();upstream.closeAllConnections();await Promise.all([new Promise<void>(r=>upstream.close(()=>r())),new Promise<void>(r=>tcp.close(()=>r()))]);}
 }
});

test('Codex credentials pin file account/type, reread rotation, and fail closed on expiry/removal',()=>{
 const dir=mkdtempSync(join(tmpdir(),'codex-auth-test-'));
 const write=(account:string,exp:number,marker:string)=>writeFileSync(join(dir,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:`${marker}.${Buffer.from(JSON.stringify({exp})).toString('base64url')}.signature`,account_id:account,refresh_token:'never-used'}}));
 try {
  write('a',Date.now()/1000+3600,'initial');const reader=createCodexCredentialReader({CODEX_HOME:dir});assert.match((reader() as any).secret,/^initial/);
  write('a',Date.now()/1000+3600,'rotated');assert.match((reader() as any).secret,/^rotated/);
  write('b',Date.now()/1000+3600,'other');assert.throws(reader,/account changed/);
  write('a',Date.now()/1000-1,'expired');assert.throws(reader,/expired/);
  rmSync(join(dir,'auth.json'));assert.throws(reader,/missing/);
  const env={OPENAI_API_KEY:'api'};const api=createCodexCredentialReader(env);assert.equal((api() as any).kind,'api-key');env.OPENAI_API_KEY='';assert.throws(api,/unavailable/);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('Codex runtime rejects credential mounts and provider environment before use',async()=>{
 const {assertBrokerContainer}=await import('./execution-runtime-boundary.js');
 const fresh=()=>({Config:{User:'node',Labels:{'vicoop.kind':'codex','vicoop.codex-auth':'stdio-v1','vicoop.name':'work'},Env:['CODEX_HOME=/data/sessions/codex/config']},HostConfig:{NetworkMode:'default',CapAdd:['NET_ADMIN','NET_RAW'],SecurityOpt:['no-new-privileges']},Mounts:[{Type:'volume',Name:'vicoop-agents-'+('work'),Destination:'/data/agents/codex'},{Type:'volume',Name:'vicoop-sessions-'+('work'),Destination:'/data/sessions/codex'},{Type:'tmpfs',Destination:'/data/creds/codex'}] as any[]});
 assert.doesNotThrow(()=>assertBrokerContainer(JSON.stringify(fresh()),'codex','work'));
 for(const mutate of [(c:any)=>c.Config.Env.push('OPENAI_API_KEY=SECRET'),(c:any)=>c.Mounts.push({Type:'volume',Destination:'/data/creds/codex'}),(c:any)=>delete c.Config.Labels['vicoop.codex-auth']]) {
  const c=fresh();mutate(c);assert.throws(()=>assertBrokerContainer(JSON.stringify(c),'codex','work'),e=>e instanceof Error && /migration/.test(e.message) && !e.message.includes('SECRET'));
 }
});

test('Codex migration copies rollouts without credentials, settings or symlinks',async()=>{
 const {spawnSync}=await import('node:child_process');const {mkdirSync,existsSync,symlinkSync}=await import('node:fs');
 const {CODEX_SESSION_MIGRATION}=await import('./claude-session-migration.js');
 const dir=mkdtempSync(join(tmpdir(),'codex-migration-'));
 try {
  const legacy=join(dir,'legacy'),target=join(dir,'target');mkdirSync(legacy);mkdirSync(join(legacy,'sessions'));
  writeFileSync(join(legacy,'sessions','rollout.jsonl'),'conversation');writeFileSync(join(legacy,'auth.json'),'SECRET');writeFileSync(join(legacy,'config.toml'),'settings');
  symlinkSync(join(legacy,'auth.json'),join(legacy,'sessions','linked.jsonl'));
  const r=spawnSync('node',['-e',CODEX_SESSION_MIGRATION,legacy,target],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);
  assert.ok(existsSync(join(target,'sessions','rollout.jsonl')));
  for(const path of ['auth.json','config.toml','sessions/linked.jsonl']) assert.ok(!existsSync(join(target,path)));
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Codex rejects unsupported OAuth modes at selection and after rotation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-auth-mode-'));
  const write = (mode?: string) => writeFileSync(join(dir, 'auth.json'), JSON.stringify({
    auth_mode: mode,
    tokens: {access_token: `fixture.${Buffer.from(JSON.stringify({exp: Date.now()/1000+3600})).toString('base64url')}.signature`, account_id: 'account'},
  }));
  try {
    write('chatgpt');
    const reader = createCodexCredentialReader({CODEX_HOME: dir});
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({OPENAI_API_KEY: 'fixture-secret', tokens:{access_token:'fixture-secret'}}));
    assert.throws(reader, /conflicting API-key and OAuth/);
    for (const mode of [undefined, 'api_key', 'future-mode', 'chatgptAuthTokens']) {
      write(mode);
      assert.throws(() => createCodexCredentialReader({CODEX_HOME: dir}), /Host Codex login/);
      assert.throws(reader, /mode is unsupported/);
    }
  } finally {rmSync(dir, {recursive: true, force: true});}
});

test('Codex init and launch share a stable-release compatibility policy', () => {
  for(const version of ['0.153.4','0.153.5','0.154.0']) assert.ok(isSupportedCodexBrokerVersion(version));
  for(const version of ['0.153.3','0.153.5-alpha','0.154.0-beta.1','invalid']) assert.ok(!isSupportedCodexBrokerVersion(version));
});

test('explicit API key wins over host profiles and is pinned for the reader lifetime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-key-pin-'));
  try {
    writeFileSync(join(dir, 'config.toml'), 'profile = "custom"\nmodel_provider = "custom"\n');
    const env = {CODEX_HOME: dir, OPENAI_API_KEY: 'original-key'};
    const reader = createCodexCredentialReader(env);
    assert.deepEqual(reader(), {kind: 'api-key', secret: 'original-key'});
    env.OPENAI_API_KEY = 'replacement-key';
    assert.throws(reader, /key changed; restart/);
    assert.throws(() => createCodexCredentialReader({CODEX_HOME: dir}), /default OpenAI provider/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('auth.json API key rotation fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-file-key-pin-'));
  try {
    const file = join(dir, 'auth.json');
    writeFileSync(file, JSON.stringify({OPENAI_API_KEY: 'original-key'}));
    const reader = createCodexCredentialReader({CODEX_HOME: dir});
    assert.deepEqual(reader(), {kind: 'api-key', secret: 'original-key'});
    writeFileSync(file, JSON.stringify({OPENAI_API_KEY: 'replacement-key'}));
    assert.throws(reader, /changed; restart/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});


test('catalog initialization forwards caller cancellation to the provider request', async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const request = loadCodexModelCatalog(() => ({ kind: 'oauth', secret: 'fixture', accountId: 'account' }), '0.153.4',
    (async (_url, options) => {
      const signal = options!.signal!;
      entered();
      return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }) as typeof fetch, controller.signal);
  await ready;
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
});

const azureEnv = () => ({
  VICOOP_CODEX_AZURE_ENDPOINT: 'https://fixture.openai.azure.com/openai/v1',
  VICOOP_CODEX_AZURE_MODEL: 'gpt-5.4', VICOOP_CODEX_AZURE_DEPLOYMENT: 'production-codex',
  AZURE_OPENAI_API_KEY: 'azure-fixture',
});
test('Azure selection validates complete provider configuration and pins all settings', () => {
  for (const model of ['o1', 'o3', 'o4', 'o3-mini', 'gpt-5.4'])
    assert.doesNotThrow(() => createCodexCredentialReader({...azureEnv(), VICOOP_CODEX_AZURE_MODEL:model}));
  assert.throws(() => createCodexCredentialReader({...azureEnv(), VICOOP_CODEX_AZURE_MODEL:'gpt-'}));
  const env: NodeJS.ProcessEnv = azureEnv();
  const reader = createCodexCredentialReader(env);
  assert.deepEqual(reader(), {kind:'api-key',secret:'azure-fixture',azureEndpoint:env.VICOOP_CODEX_AZURE_ENDPOINT,azureModel:'gpt-5.4',azureDeployment:'production-codex'});
  for (const key of Object.keys(azureEnv())) {
    const missing = {...azureEnv()}; delete (missing as any)[key];
    assert.throws(() => createCodexCredentialReader(missing));
    const original = env[key]; env[key] = 'changed'; assert.throws(reader, /changed/); env[key] = original;
  }
  for (const invalid of ['http://fixture.openai.azure.com/openai/v1','https://127.0.0.1/openai/v1',
    'https://fixture.openai.azure.com.evil.test/openai/v1','https://fixture.openai.azure.com/openai/v1?x=y',
    'https://user@fixture.openai.azure.com/openai/v1','https://fixture.openai.azure.com:444/openai/v1',
    'https://fixture.openai.azure.com/other', 'https://fixture.openai.azure.com/openai/v1#fragment'])
    assert.throws(() => createCodexCredentialReader({...azureEnv(),VICOOP_CODEX_AZURE_ENDPOINT:invalid}), /Invalid/);
  for (const extra of [{OPENAI_API_KEY:'conflict'},{OPENAI_BASE_URL:'https://api.openai.com'},
    {AZURE_OPENAI_AUTH_TOKEN:'conflict'}, {AZURE_OPENAI_ENDPOINT:'conflict'},
    {VICOOP_CODEX_AZURE_API_VERSION:'2025-04-01-preview'}, {AZURE_OPENAI_API_VERSION:'v1'},
    {VICOOP_CODEX_AZURE_MODEL:'unknown'}, {VICOOP_CODEX_AZURE_DEPLOYMENT:'../other'},
    {AZURE_OPENAI_API_KEY:'secret\nvalue'}]) assert.throws(() => createCodexCredentialReader({...azureEnv(),...extra}));
  env.OPENAI_API_KEY = 'added'; assert.throws(reader, /changed/);
  assert.doesNotThrow(() => createCodexCredentialReader({...azureEnv(), VICOOP_CODEX_AZURE_API_VERSION:'v1'}));
});

test('Azure broker maps only the pinned model, constrains routes and sanitizes failures without fallback', async () => {
  let credential = await createCodexCredentialReader(azureEnv())();
  let status = 200; const received:any[] = [];
  const upstream = createServer(async(req,res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received.push({url:req.url,headers:req.headers,body:JSON.parse(Buffer.concat(chunks).toString())});
    res.writeHead(status, {location:'https://attacker.test', 'x-secret':'azure-fixture'});
    res.end(status === 200 ? '{}' : 'azure-fixture');
  });
  upstream.listen(0,'127.0.0.1'); await once(upstream,'listening');
  const broker = createCodexAuthBroker({authentication:'api-key',azureEndpoint:credential.azureEndpoint,
    azureModel:credential.azureModel,azureDeployment:credential.azureDeployment,credential:()=>credential,
    upstream:`http://127.0.0.1:${(upstream.address() as any).port}`});
  const tcp = tcpServer(socket=>broker.attach(socket)); tcp.listen(0,'127.0.0.1'); await once(tcp,'listening');
  const request = (path='/responses',body:object={model:'gpt-5.4',input:[]},token=broker.token) => fetch(`http://127.0.0.1:${(tcp.address() as any).port}${path}`,{
    method:'POST',headers:{authorization:`Bearer ${token}`,'api-key':'forged','chatgpt-account-id':'forged',cookie:'forged'},body:JSON.stringify(body)});
  try {
    for (const path of ['/responses','/responses/compact']) {
      const response = await request(path); assert.equal(response.status,200); await response.text();
      const last = received.at(-1); assert.equal(last.url,'/openai/v1'+path);
      assert.equal(last.body.model,'production-codex'); assert.equal(last.headers['api-key'],'azure-fixture');
      for(const header of ['authorization','chatgpt-account-id','cookie']) assert.equal(last.headers[header],undefined);
      assert.equal(response.headers.get('x-secret'),null);
    }
    for (const path of ['/responses?api-version=other','/models','/responses%2fcompact','/openai/v1/responses']) {
      assert.equal((await request(path)).status,403);
    }
    assert.equal((await request('/responses',{model:'gpt-other'})).status,403);
    assert.equal((await request('/responses',{model:'gpt-5.4',background:true})).status,403);
    assert.equal((await request('/responses',undefined,'another-execution')).status,401);
    assert.equal(received.length,2);
    for (const failure of [401,403,429,500,302]) {
      status=failure; const response=await request(); assert.equal(response.status,failure===302?502:failure);
      assert.ok(!(await response.text()).includes('azure-fixture'));
    }
    assert.equal(received.length,7);
    credential={...credential,azureDeployment:'other'}; assert.equal((await request()).status,503);
    assert.equal(received.length,7);
    broker.revoke(); await assert.rejects(request());
  } finally {broker.revoke();upstream.closeAllConnections();await Promise.all([new Promise<void>(r=>upstream.close(()=>r())),new Promise<void>(r=>tcp.close(()=>r()))]);}
});

test('host Responses provider pins its HTTPS endpoint, model and dedicated key', async () => {
  const env: NodeJS.ProcessEnv = {
    VICOOP_CODEX_RESPONSES_BASE_URL: 'https://model.example/openai/',
    VICOOP_CODEX_RESPONSES_MODEL: 'example/Model-1:latest',
    VICOOP_CODEX_RESPONSES_API_KEY: 'fixture',
  };
  const reader = createCodexCredentialReader(env);
  const selected = await reader();
  assert.deepEqual(selected.responsesProvider, { endpoint: 'https://model.example/openai', model: 'example/Model-1:latest' });
  for (const endpoint of ['http://model.example', 'https://name@model.example', 'https://model.example/?key=foo', 'https://model.example/#fragment'])
    assert.throws(() => createCodexCredentialReader({ ...env, VICOOP_CODEX_RESPONSES_BASE_URL: endpoint }));
  for (const key of Object.keys(env))
    assert.throws(() => createCodexCredentialReader({ ...env, [key]: undefined }));
  for (const extra of [azureEnv(), { OPENAI_API_KEY: 'other' }, { OPENAI_BASE_URL: 'https://other.example' }])
    assert.throws(() => createCodexCredentialReader({ ...env, ...extra }));
  const options = { credential: reader, responsesProvider: selected.responsesProvider };
  assert.throws(() => createCodexAuthBroker({ ...options, authentication: 'oauth' }));
  assert.throws(() => createCodexAuthBroker({ ...options, authentication: 'api-key', upstream: 'http://127.0.0.1' }));
  const broker = createCodexAuthBroker({ ...options, authentication: 'api-key' });
  const tcp = tcpServer(socket => broker.attach(socket));
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  try {
    const request = (model: string) => fetch(`http://127.0.0.1:${(tcp.address() as any).port}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${broker.token}` }, body: JSON.stringify({ model }),
    });
    assert.equal((await request('gpt-5.4')).status, 403);
    env.VICOOP_CODEX_RESPONSES_API_KEY = 'replaced';
    assert.throws(reader, /changed/);
    assert.equal((await request('example/Model-1:latest')).status, 503);
    assert.equal(broker.stats.forwarded, 0);
  } finally {
    broker.revoke();
    await new Promise<void>(resolve => tcp.close(() => resolve()));
  }
});

const customHeaderEnv = {
  VICOOP_CODEX_RESPONSES_BASE_URL: 'https://provider.example/llm',
  VICOOP_CODEX_RESPONSES_MODEL: 'test-model',
  VICOOP_CODEX_RESPONSES_API_KEY: 'model-fixture',
  VICOOP_CODEX_RESPONSES_EXTRA_HEADERS: '{"X-Service-Key":"SERVICE_KEY"}',
  SERVICE_KEY: 'service-fixture',
};

test('Responses header mappings reject invalid or reserved fields and pin secret sources', async () => {
  const env = { ...customHeaderEnv };
  const reader = createCodexCredentialReader(env);
  const selected = await reader();
  assert.equal(selected.responsesHeaders?.['x-service-key'], 'service-fixture');
  assert.deepEqual(Object.keys(selected.responsesProvider!).sort(), ['endpoint', 'model']);
  env.SERVICE_KEY = 'replacement';
  assert.throws(reader, /changed; restart/);
  const config = (mapping: string, value = 'service-fixture') =>
    createCodexCredentialReader({ ...env, VICOOP_CODEX_RESPONSES_EXTRA_HEADERS: mapping, SERVICE_KEY: value });
  for (const mapping of ['service-fixture', 'null', '[]', '{"Bad Name":"SERVICE_KEY"}',
    '{"X-A":"MISSING"}', '{"X-A":123}', '{"X-A":"not-an-env-name"}', '{"X-A":"SERVICE_KEY","x-a":"SERVICE_KEY"}']) {
    assert.throws(() => config(mapping), error => error instanceof Error && !error.message.includes('service-fixture'));
  }
  for (const name of ['Authorization', 'HOST', 'Cookie', 'Content-Length', 'Transfer-Encoding', 'User-Agent',
    'Connection', 'Upgrade', 'proxy-authorization', 'api-key', 'TE', 'content-type', 'session_id']) {
    assert.throws(() => config(JSON.stringify({ [name]: 'SERVICE_KEY' })), /Reserved/);
  }
  for (const value of ['  ', 'service-fixture\nsecond', 'service-fixture\r', 'service-fixture\0'])
    assert.throws(() => config(env.VICOOP_CODEX_RESPONSES_EXTRA_HEADERS, value), /invalid value.*X-Service-Key/);
  assert.throws(() => createCodexCredentialReader({ OPENAI_API_KEY: 'direct', VICOOP_CODEX_RESPONSES_EXTRA_HEADERS: '{}' }));
});

test('external Responses adds host header values only to the pinned routes', async t => {
  const seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
  const fixture = createServer((req, res) => {
    seen.push({ url: req.url!, headers: req.headers });
    res.writeHead(seen.length === 2 ? 307 : 200, { location: 'https://elsewhere.example/', 'x-service-key': 'service-fixture' });
    res.end(seen.length === 2 ? 'service-fixture' : '{}');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const local = 'http://127.0.0.1:' + (fixture.address() as AddressInfo).port;
  // Redirect only the test's socket to the fixture; verify the real upstream URL.
  const calls: string[] = [];
  const transport = t.mock.method(https, 'request', (url: string, options: http.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
    calls.push(url);
    return http.request(local + new URL(url).pathname, options, cb);
  });
  syncBuiltinESMExports();
  const credential = createCodexCredentialReader(customHeaderEnv);
  const broker = createCodexAuthBroker({ authentication: 'api-key', credential, responsesProvider: (await credential()).responsesProvider });
  const tcp = tcpServer(socket => broker.attach(socket));
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  const send = (path: string) => fetch('http://127.0.0.1:' + (tcp.address() as AddressInfo).port + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + broker.token, 'x-service-key': 'caller-value', 'x-other': 'caller-only' },
    body: JSON.stringify({ model: 'test-model', input: 'test' }),
  });
  try {
    assert.equal((await send('/models')).status, 403);
    const ok = await send('/responses');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('x-service-key'), null);
    const redirect = await send('/responses/compact');
    assert.equal(redirect.status, 502);
    assert.ok(!(await redirect.text()).includes('service-fixture'));
    assert.deepEqual(calls, ['https://provider.example/llm/responses', 'https://provider.example/llm/responses/compact']);
    for (const { headers } of seen) {
      assert.equal(headers.authorization, 'Bearer model-fixture');
      assert.equal(headers['x-service-key'], 'service-fixture');
      assert.equal(headers['x-other'], undefined);
    }
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
    broker.revoke();
    fixture.closeAllConnections();
    await Promise.all([new Promise<void>(r => fixture.close(() => r())), new Promise<void>(r => tcp.close(() => r()))]);
  }
});
