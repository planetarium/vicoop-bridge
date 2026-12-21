import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { UpFrame } from '@vicoop-bridge/protocol';
import type { TaskAssign } from '../backend.js';
import { readConfig } from '../config.js';
import { createOrcaBotBackend } from './orca-bot.js';

async function fixture(t: TestContext, mode = 'normal', timeout = 10000) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, 'fake');
  const config = {
    executable,
    environment: randomUUID(),
    bot: 'Test',
    chat: randomUUID(),
    caller: 'apikey:alice',
    task_timeout_ms: timeout,
  };
  const setMode = (value: string) => writeFileSync(join(dir, 'mode'), value);
  setMode(mode);
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const fs=require('node:fs');
process.chdir(__dirname);
const mode=fs.readFileSync('mode','utf8');
const [area,op,id,text,...flags]=process.argv.slice(2);
const chat='${config.chat}', requestId='${randomUUID()}';
if (!flags.includes('${config.environment}') || !flags.includes('--json')) process.exit(10);
fs.appendFileSync('log',op+'\\n');
function reply(result){console.log(JSON.stringify({ok:true,result}));}
if(op==='chats') reply({bot:mode==='missing'?'Other':text,chats:[{id:mode==='wrong'? 'other':chat,closed:false,home:mode==='home'}]});
if(op==='send'){
 if(id!=='orca_session_id:'+chat) process.exit(3);
 fs.writeFileSync('prompt',text);
 if(mode==='lost')process.exit(1);
 if(mode==='unknown'){
   console.log(JSON.stringify({ok:false,error:{code:'operation_unknown',data:{orchestrationRequestId:requestId}}}));
   process.exitCode=1;
   return;
 }
 reply({status:'accepted',receipt:{orcaSessionId:chat,requestId}});
}
if(op==='wait'){
 if(id!==requestId || mode==='disconnect')process.exit(1);
 if(mode==='late')setTimeout(()=>{},10000);
 reply({requestId,orcaSessionId:chat,status:mode==='clear'?'fenced':'done',turn:mode==='shared'?'shared':'own',outcome:'success'});
}
if(op==='read'){
 if(mode==='race')fs.writeFileSync('mode','clear');
 const prompt=fs.readFileSync('prompt','utf8');
 const marker=prompt.match(/\\[bridge-[^\\]]+\\]/)[0];
 const entries=[{kind:'message',role:'user',text:prompt}];
 if(mode==='intervene')entries.push({kind:'message',role:'user',text:'other'});
 entries.push({kind:'message',role:'assistant',text:mode==='other'?'unrelated':marker+'\\nanswer\\n'+marker});
 reply({orcaSessionId:chat,kind:'chat',state:'done',entries});
}
`,
    { mode: 0o700 }
  );
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ backend: 'orca-bot', backends: { 'orca-bot': config } }));
  const settings = readConfig(path);
  assert.equal(settings?.backend, 'orca-bot');
  const open = () => createOrcaBotBackend(settings.backends?.['orca-bot'], dir, 10);
  const backend = await open();
  t.after(() => backend.stop?.());
  const task: TaskAssign = {
    type: 'task.assign',
    taskId: 't',
    executionId: 'e',
    contextId: 'c',
    singleCaller: true,
    caller: { principal: { id: config.caller } },
    message: { role: 'user', messageId: 'm', parts: [{ kind: 'text', text: 'hello' }] },
  };
  const frames: UpFrame[] = [];
  const controller = new AbortController();
  const run = (patch: Partial<TaskAssign> = {}, target = backend, signal = controller.signal) =>
    target.handle({ ...task, ...patch }, (f) => frames.push(f), signal);
  const log = () =>
    existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') : [];
  return { run, frames, controller, log, setMode, backend, open };
}

test('only configured principal on a private registration can send text', async (t) => {
  const { run, log } = await fixture(t);
  for (const patch of [
    { singleCaller: undefined },
    { caller: undefined },
    { caller: { principal: { id: 'apikey:bob' } } },
    { caller: { principal: { id: 'apikey:alice' }, actor: { id: 'apikey:bob' } } },
    { executionId: undefined },
  ])
    await assert.rejects(run(patch));
  await assert.rejects(
    run({ message: { messageId: 'm', role: 'user', parts: [{ kind: 'data', data: {} }] } })
  );
  assert.deepEqual(log(), []);
});

for (const mode of [
  'missing',
  'home',
  'wrong',
  'lost',
  'shared',
  'intervene',
  'other',
  'clear',
  'race',
]) {
  test('fails closed on ' + mode, async (t) => {
    const { run, frames, log, setMode } = await fixture(t, mode);
    await assert.rejects(run());
    if (['missing', 'home', 'wrong'].includes(mode)) assert.deepEqual(log(), ['chats']);
    else {
      setMode('normal');
      await assert.rejects(run({ taskId: 'next' }));
      assert.equal(log().filter((x) => x === 'send').length, 1);
    }
    assert.ok(frames.every((f) => f.type === 'task.status'));
  });
}

test('resume a receipt across restart without a second send, then permit follow-up', async (t) => {
  const { run, frames, log, setMode, backend, open } = await fixture(t, 'disconnect');
  await assert.rejects(run());
  backend.stop?.();
  setMode('normal');
  const next = await open();
  t.after(() => next.stop?.());
  await run({}, next);
  const terminal = frames.at(-1);
  assert.ok(terminal?.type === 'task.complete');
  assert.deepEqual(terminal.status.message?.parts, [{ kind: 'text', text: 'answer' }]);
  await assert.rejects(run({ executionId: 'e2' }, next));
  assert.equal(log().filter((x) => x === 'send').length, 1);
  await run({ taskId: 'follow-up', executionId: 'e3' }, next);
  assert.equal(log().filter((x) => x === 'send').length, 2);
});

for (const mode of ['abort', 'shutdown', 'timeout']) {
  test(mode + ' stops wait and heartbeats, blocks competing and late work', async (t) => {
    const { run, frames, log, controller, backend, open } = await fixture(
      t,
      'late',
      mode === 'timeout' ? 2000 : 10000
    );
    const pending = run();
    const result = mode === 'timeout' ? assert.rejects(pending, /timed out/) : pending;
    for (let i = 0; i < 150 && !log().includes('wait'); i++) await delay(10);
    assert.ok(log().includes('wait'));
    await assert.rejects(run({ taskId: 'other' }), /busy/);
    if (mode === 'abort') controller.abort();
    if (mode === 'shutdown') backend.stop?.();
    await result;
    assert.ok(frames.some((f) => f.type === 'task.status' && f.metadata));
    assert.ok(
      frames.every(
        (f) =>
          f.type === 'task.status' || (f.type === 'task.complete' && f.status.state === 'canceled')
      )
    );
    const length = frames.length;
    await delay(30);
    assert.equal(frames.length, length);
    const other = await open();
    t.after(() => other.stop?.());
    await assert.rejects(run({ taskId: 'other' }, other, new AbortController().signal));
    assert.equal(log().filter((x) => x === 'send').length, 1);
  });
}

test('unknown delivery with a request ID recovers by waiting without resending', async (t) => {
  const { run, frames, log } = await fixture(t, 'unknown');
  await run();
  assert.deepEqual(log(), ['chats', 'send', 'wait', 'read', 'wait']);
  assert.equal(frames.at(-1)?.type, 'task.complete');
});

test('oversized UTF-8 input leaves the chat available', async (t) => {
  const { run, log } = await fixture(t);
  await assert.rejects(
    run({
      message: { role: 'user', messageId: 'm', parts: [{ kind: 'text', text: '한'.repeat(5000) }] },
    }),
    /12 KiB/
  );
  assert.deepEqual(log(), []);
  await run();
  assert.equal(log().filter((x) => x === 'send').length, 1);
});
