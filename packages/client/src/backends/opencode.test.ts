import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Part, UpFrame } from '@vicoop-bridge/protocol';
import { processTask } from '../client.js';
import { createLogger } from '../logger.js';
import { createOpenCodeBackend } from './opencode.js';

// Use a real pipe and child process so EOF, spawn errors and aborts exercise
// the same lifecycle as the daemon. Fixtures with an executable shebang are POSIX-only.
function fixture(t: TestContext, script: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'opencode-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const command = join(cwd, 'fixture');
  writeFileSync(command, '#!/usr/bin/env node\n' + script, { mode: 0o700 });
  return createOpenCodeBackend({ command, cwd });
}

async function run(backend: ReturnType<typeof createOpenCodeBackend>, options: {
  parts?: Part[]; controller?: AbortController; onFrame?: (frame: UpFrame) => void;
} = {}) {
  const sent: UpFrame[] = [];
  await processTask({
    type: 'task.assign', taskId: 'task', contextId: 'context',
    message: { role: 'user', messageId: 'input', parts: options.parts ?? [{ kind: 'text', text: 'hello' }] },
  }, (options.controller ?? new AbortController()).signal, {
    backend, logger: createLogger('silent'),
    send(frame) { sent.push(frame); options.onFrame?.(frame); },
  });
  return sent;
}

const posix = { skip: process.platform === 'win32', timeout: 10_000 };

test('streams completed OpenCode text blocks and combines them in the final message', posix, async t => {
  const backend = fixture(t, `
    const assert = require('node:assert/strict');
    assert.equal(require('node:fs').realpathSync(process.env.PWD), process.cwd());
    assert.deepEqual(process.argv.slice(2), ['run', '--format', 'json']);
    assert.equal(require('node:fs').readFileSync(0, 'utf8'), '--help\\n안녕');
    for (const event of [
      {type:'text', part:{text:'first'}},
      {type:'tool_use', part:{output:'internal result'}},
      {type:'step_finish', part:{tokens:{input:3,output:4,reasoning:1,cache:{read:2,write:1}}}},
      {type:'text', part:{text:'second'}},
    ]) console.log(JSON.stringify(event));
  `);
  const sent = await run(backend, { parts: [{ kind: 'text', text: '--help' }, { kind: 'text', text: '안녕' }] });
  assert.deepEqual(sent.map(f => f.type), ['task.status', 'task.artifact', 'task.artifact', 'task.complete']);
  assert.deepEqual(sent.filter(f => f.type === 'task.artifact').map(f => f.artifact.parts),
    [[{ kind: 'text', text: 'first' }], [{ kind: 'text', text: 'second' }]]);
  const done = sent.at(-1);
  assert.ok(done?.type === 'task.complete');
  assert.deepEqual(done.status.message?.parts, [{ kind: 'text', text: 'first\nsecond' }]);
  assert.deepEqual(done.usage, { promptTokens: 6, completionTokens: 5, cachedInputTokens: 2 });
});

for (const [name, script] of [
  ['session error with zero exit', 'console.log(JSON.stringify({type:"error"}))'],
  ['invalid JSON', 'console.log("{")'],
  ['nonzero exit after text', 'console.log(JSON.stringify({type:"text",part:{text:"partial"}})); process.exitCode=2'],
  ['no reply', ''],
]) {
  test(`OpenCode returns a single failed terminal for ${name}`, posix, async t => {
    const sent = await run(fixture(t, script));
    assert.deepEqual(sent.filter(f => f.type === 'task.fail' || f.type === 'task.complete').map(f => f.type),
      ['task.fail']);
  });
}

test('missing OpenCode executable fails and identifies the spawn error', async () => {
  const sent = await run(createOpenCodeBackend({ command: join(tmpdir(), 'absent-opencode', 'opencode') }));
  const failure = sent.at(-1);
  assert.ok(failure?.type === 'task.fail');
  assert.match(failure.error.message, /ENOENT/);
});

test('canceling a running OpenCode task stops its process and reports canceled', posix, async t => {
  const backend = fixture(t, `
    const tool = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      { detached: true, stdio: 'ignore' });
    console.log(JSON.stringify({type:'text', part:{text:String(tool.pid)}}));
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  let pid = 0;
  const sent = await run(backend, { controller, onFrame(frame) {
    if (frame.type !== 'task.artifact') return;
    const part = frame.artifact.parts[0];
    assert.ok(part.kind === 'text');
    pid = Number(part.text);
    controller.abort();
  } });
  const done = sent.at(-1);
  assert.ok(done?.type === 'task.complete');
  assert.equal(done.status.state, 'canceled');
  assert.ok(pid > 0);
  // PID 1 may reap the orphan asynchronously. A zombie has already exited.
  const tool = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  assert.ifError(tool.error);
  assert.match(tool.stdout.trim(), /^(Z.*)?$/);
});
