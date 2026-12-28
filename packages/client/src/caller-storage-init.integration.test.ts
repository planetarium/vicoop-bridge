import { formatFederatedPrincipal, type UpFrame } from '@vicoop-bridge/protocol';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCallerRuntime } from './caller-runtime.js';
import { runCallerContainerInit } from './caller-container-init.js';
import { DockerCallerRuntimePool } from './caller-runtime-docker.js';
import { CallerScopedBackend } from './caller-scoped-backend.js';
import { CallerRuntimeConfig, type CallerRuntimeOptions } from './caller-runtime-config.js';
import { scopeDigest } from './caller-runtime-store.js';
import { runDockerCommand } from './docker-command.js';
import { createLogger } from './logger.js';

// Actual Docker builds/probes and retained files; fixtures make no provider calls.
for (const principal of [
  'alice',
  formatFederatedPrincipal({ issuer: 'did:web:connector.example', method: 'urn:mentionable:auth:slack:workspace:v0.1', subject: 'slack:T/U' })!,
]) test(`init and offline preparation (${principal === 'alice' ? 'direct' : 'federated'}) preserve caller data and support daemon reuse`, {
  skip: process.env.VICOOP_FIXED_STORAGE_TEST !== '1', timeout: 600_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'storage-init-integration-'));
  const storagePool = `vb-init-test-${randomUUID()}`;
  const tag = `${storagePool}:fixture`;
  const legacyPool = `${storagePool}-unlabeled`;
  const command = async (args: string[]) => {
    const result = await runDockerCommand(args, { timeoutMs: 300_000 });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  // This deliberately includes only the initialization/runtime contract.
  await writeFile(join(dir, 'backend.cjs'), await readFile(new URL('../scripts/fixtures/caller-backends/backend.cjs', import.meta.url)));
  await writeFile(join(dir, 'Dockerfile'), `FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends tini iptables util-linux iproute2 procps && rm -rf /var/lib/apt/lists/* \\
 && mkdir -p /workspace /data/sessions/claude/config /data/sessions/codex/config \\
 && chown -R node:node /workspace /data/sessions \\
 && printf '#!/bin/sh\\nexec node /usr/local/lib/backend.cjs claude "$@"\\n' > /usr/local/bin/claude \\
 && printf '#!/bin/sh\\nexec node /usr/local/lib/backend.cjs codex "$@"\\n' > /usr/local/bin/codex \\
 && chmod +x /usr/local/bin/claude /usr/local/bin/codex
COPY backend.cjs /usr/local/lib/backend.cjs
USER node
`);
  const paths = [join(dir, 'claude.json'), join(dir, 'codex.json')];
  let pool: DockerCallerRuntimePool | undefined;
  let complete = false;
  try {
    const available = await runDockerCommand(['info'], { timeoutMs: 10_000 });
    assert.equal(available.exitCode, 0, available.stderr);
    await command(['build', '-t', tag, dir]);
    const image = await command(['image', 'inspect', '--format', '{{.Id}}', tag]);
    await Promise.all(paths.map((path, i) => writeFile(path, JSON.stringify({ agent_id: `init-agent-${i}`, server_token: 'fixture', preserved: true }))));
    const options = { image, storagePool, storageMiB: 64, storageCapacityMiB: 128, storageReserveMiB: 64,
      validateCredentials: async () => {}, logger: createLogger('silent') };
    await Promise.all([
      runCallerContainerInit({ ...options, kind: 'claude', configPath: paths[0] }),
      runCallerContainerInit({ ...options, kind: 'codex', configPath: paths[1] }),
    ]);
    const config = JSON.parse(await readFile(paths[0], 'utf8'));
    const other = JSON.parse(await readFile(paths[1], 'utf8'));
    const runtime = config.backends.claude.caller_runtime;
    assert.equal(config.preserved, true);
    // Separate builds may have different image metadata/attestations. The shared
    // pool contract is its policy; each config pins its own validated helper.
    const { image: firstHelper, ...firstPolicy } = runtime.fixedImageStorage;
    const { image: secondHelper, ...secondPolicy } = other.backends.codex.caller_runtime.fixedImageStorage;
    assert.deepEqual(firstPolicy, secondPolicy);
    for (const helper of [firstHelper, secondHelper]) {
      assert.match(helper, /^sha256:[a-f0-9]{64}$/);
      assert.equal(await command(['image', 'inspect', '--format', '{{.Id}}', helper]), helper);
    }
    const recoveryId = scopeDigest(config.agent_id, 'network-recovery');
    let denyNetwork = true;
    const recoveryRun: typeof runDockerCommand = async (args, opts) =>
      denyNetwork && args[0] === 'network' && args[1] === 'create'
        ? { exitCode: 1, stdout: '', stderr: 'all predefined address pools have been fully subnetted' }
        : runDockerCommand(args, opts);
    pool = new DockerCallerRuntimePool('claude', runtime, config.agent_id, recoveryRun);
    await pool.initialize();
    await assert.rejects(pool.acquire(recoveryId, undefined, 'network-recovery'), /docker_address_pool_exhausted/);
    const recoveryIdentity = await pool.store.fixedStorage(recoveryId);
    const recoveryVolume = `${pool.name(recoveryId)}-storage`;
    await command(['run', '--rm', '--network', 'none', '--user', '1000:1000',
      '--entrypoint', 'node', '--mount', `type=volume,src=${recoveryVolume},dst=/storage,volume-nocopy`,
      image, '-e', "require('fs').writeFileSync('/storage/workspace/recovery-file','retained-before-recovery')"]);
    const fileHash = async () => command(['run', '--rm', '--network', 'none', '--user', '1000:1000',
      '--entrypoint', 'node', '--mount', `type=volume,src=${recoveryVolume},dst=/storage,volume-nocopy,readonly`,
      image, '-e', "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync('/storage/workspace/recovery-file')).digest('hex'))"]);
    const beforeRecoveryHash = await fileHash();
    await pool.close();
    denyNetwork = false;
    pool = new DockerCallerRuntimePool('claude', runtime, config.agent_id, recoveryRun);
    await pool.initialize(false, true);
    await pool.recover(recoveryId);
    assert.equal(await pool.store.fixedStorage(recoveryId), recoveryIdentity);
    assert.equal(await fileHash(), beforeRecoveryHash);
    assert.equal(await pool.store.allocationComplete(recoveryId), true);
    assert.equal((await pool.describe(recoveryId)).state, 'stopped');
    await pool.remove(recoveryId, true); // Only this disposable test scope.
    await pool.close();
    pool = new DockerCallerRuntimePool('claude', runtime, config.agent_id);
    await pool.initialize(false, true);
    const id = scopeDigest(config.agent_id, principal);
    const prepared = await pool.prepare(principal);
    assert.equal(prepared.id, id);
    assert.equal((await pool.store.findPrincipal(principal))?.id, id);
    assert.equal(await pool.store.allocationComplete(id), true);
    const identity = await pool.store.fixedStorage(id);
    await command(['exec', '--user', '1000:1000', pool.name(id), 'node', '-e',
      "const fs=require('fs');fs.writeFileSync('/workspace/retained','workspace');fs.writeFileSync('/data/sessions/claude/config/retained','session')"]);
    await pool.close(); pool = undefined;
    // Preparing an existing principal must retain its identity and both files.
    pool = new DockerCallerRuntimePool('claude', runtime, config.agent_id);
    await pool.initialize(false, true);
    assert.equal((await pool.describe(id)).state, 'stopped');
    await pool.prepare(principal);
    assert.equal(await pool.store.fixedStorage(id), identity);
    assert.equal(await command(['exec', '--user', '1000:1000', pool.name(id), 'node', '-e',
      "const fs=require('fs');console.log(fs.readFileSync('/workspace/retained','utf8')+':'+fs.readFileSync('/data/sessions/claude/config/retained','utf8'))"]), 'workspace:session');
    await pool.close(); pool = undefined;
    await runCallerContainerInit({ ...options, kind: 'claude', configPath: paths[0] });
    assert.deepEqual(JSON.parse(await readFile(paths[0], 'utf8')), config);
    await assert.rejects(runCallerContainerInit({ ...options, kind: 'claude', configPath: paths[0], storageMiB: 128 }), /configuration changed/);
    await assert.rejects(runCallerContainerInit({ ...options, kind: 'claude', configPath: paths[0], storageCapacityMiB: 256 }), /immutable/);
    pool = new DockerCallerRuntimePool('claude', runtime, config.agent_id);
    await pool.initialize(); await pool.acquire(id);
    assert.equal(await pool.store.fixedStorage(id), identity);
    assert.equal(await command(['exec', pool.name(id), 'node', '-e',
      "const fs=require('fs');console.log(fs.readFileSync('/workspace/retained','utf8')+':'+fs.readFileSync('/data/sessions/claude/config/retained','utf8'))"]), 'workspace:session');
    // Interrupt after the fixed-storage helper confirmed catalog/image deletion,
    // before committing the scope record. Startup must safely repeat that boundary.
    pool.store.forget = async () => { throw new Error('injected before final commit'); };
    await assert.rejects(pool.remove(id, true), /injected before final commit/);
    assert.deepEqual(await pool.store.scopes(), [id]);
    await pool.close();
    pool = new DockerCallerRuntimePool('claude', runtime, config.agent_id);
    assert.deepEqual(await pool.initialize(), []);
    assert.equal(pool.store.workspaceReset(id), true);
    await pool.close(); pool = undefined;
    // Probe space is returned; a subsequent initializer can still allocate it.
    if (principal === 'alice') {
      await exerciseArchive(runtime, join(dir, 'archive-state'), command);
      const saved = [process.env.ANTHROPIC_API_KEY, process.env.OPENAI_API_KEY];
      process.env.ANTHROPIC_API_KEY = process.env.OPENAI_API_KEY = 'fixture-no-provider-call';
      try {
        for (const kind of ['claude', 'codex'] as const)
          await exerciseConversation(kind, runtime, join(dir, kind + '-conversation'), false);
      } finally {
        for (const [i, key] of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].entries()) {
          if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
        }
      }
    }
    await runCallerContainerInit({ ...options, kind: 'codex', configPath: paths[1] });
    // Rejected new policy must not publish an unusable immutable pool.
    const legacyPath = join(dir, 'legacy-pool.json');
    const original = JSON.stringify({ agent_id: 'legacy-pool-agent', server_token: 'fixture' });
    await writeFile(legacyPath, original);
    const legacyOptions = { ...options, kind: 'claude' as const, configPath: legacyPath, storagePool: legacyPool };
    await assert.rejects(runCallerContainerInit({ ...legacyOptions, storageMiB: 1024, storageCapacityMiB: 64 }), /smaller than a scope/);
    const missing = await runDockerCommand(['volume', 'inspect', legacyPool]);
    assert.notEqual(missing.exitCode, 0);
    assert.match(missing.stderr, /No such volume/i);
    // A #509-style pool has an existing catalog but no policy labels. Seed it
    // with a real disposable helper probe, then try incorrect/default policy.
    await command(['volume', 'create', '--label', 'vicoop.component=caller-storage-pool', legacyPool]);
    await command(['run', '--rm', '--name', `${legacyPool}-seed`, '--privileged', '--network', 'none', '--read-only',
      '--tmpfs', '/mnt:rw,nosuid,nodev', '--tmpfs', '/tmp:rw,nosuid,nodev',
      '--mount', 'type=bind,src=/dev,dst=/dev', '--mount', `type=volume,src=${legacyPool},dst=/pool`,
      runtime.fixedImageStorage.image, 'probe', 'f'.repeat(64), randomUUID(),
      String(64 * 1048576), String(128 * 1048576), String(64 * 1048576)]);
    await assert.rejects(runCallerContainerInit({ ...legacyOptions,
      storageMiB: undefined, storageCapacityMiB: undefined, storageReserveMiB: undefined }), /pool policy differs/);
    assert.equal(await readFile(legacyPath, 'utf8'), original);
    await runCallerContainerInit(legacyOptions);
    const recovered = JSON.parse(await readFile(legacyPath, 'utf8')).backends.claude.caller_runtime;
    assert.equal(recovered.fixedImageStorage.capacityMiB, 128);
    assert.equal(recovered.fixedImageStorage.reserveMiB, 64);
    complete = true;
  } catch (error) {
    console.error('Initialization/lifecycle failure before cleanup:', error);
    throw error;
  } finally {
    if (pool) {
      for (const id of await pool.store.scopes()) await pool.remove(id, true);
      await pool.close();
    }
    // On uncertainty preserve the durable recovery journal and dedicated test pool.
    if (complete) {
      await command(['volume', 'rm', storagePool, legacyPool]);
      await command(['image', 'rm', tag]);
      await rm(dir, { recursive: true, force: true });
    } else console.error(`Initialization test recovery state retained: ${dir}; pools: ${storagePool}, ${legacyPool}`);
  }
});

// Drive the authenticated request/admission path with real private ext4
// storage and a fixture worker that reads/writes as the unprivileged caller.
async function exerciseArchive(runtime: CallerRuntimeOptions, stateDirectory: string,
  command: (args: string[]) => Promise<string>) {
  const options = CallerRuntimeConfig.parse({ ...runtime, stateDirectory, maxScopes: 1, maxContexts: 2, concurrency: { perCaller: 2 },
    retention: { evictWhenFull: true, minIdleMs: 0, archive: { enabled: true, maxStorageMiB: 128 } } });
  const agent = 'archive-integration';
  let pool = new DockerCallerRuntimePool('claude', options, agent);
  await pool.initialize(false, true);
  const prepared = await pool.prepare('alice');
  await command(['exec', prepared.name, 'node', '-e', "require('fs').writeFileSync('/workspace/legacy','original')"]);
  await pool.close();
  pool = new DockerCallerRuntimePool('claude', options, agent);
  const makeBackend = () => new CallerScopedBackend(agent, pool, async initial => {
    let container = initial;
    return { healthy: () => true, settle: async () => {}, close() {}, bindContainer(c) { container = c; },
      backend: { name: 'fixture', async handle(task, emit) {
        const expected = task.executionScope!.principalId + '/' + task.contextId;
        const result = await command(['exec', '--user', '1000:1000', container.name, 'node', '-e',
          `const fs=require('fs'), assert=require('assert/strict');
           if (process.argv[2].startsWith('alice/')) assert.equal(fs.readFileSync('/caller-workspace/legacy','utf8'),'original');
           else assert.equal(fs.existsSync('/caller-workspace/legacy'),false);
           for (const path of ['/workspace/marker', '/data/sessions/claude/config/marker']) {
             if (process.argv[1] === 'write') fs.writeFileSync(path, process.argv[2], {flag:'wx'});
             assert.equal(fs.readFileSync(path,'utf8'),process.argv[2]);
           }
           console.log('ok')`, task.taskId.startsWith('write') ? 'write' : 'read', expected]);
        assert.equal(result, 'ok');
        emit({ type: 'task.complete', taskId: task.taskId, status: { state: 'completed' } });
      } } };
  });
  let backend = makeBackend();
  const request = async (principalId: string, contextId: string, operation: string) => {
    const frames: UpFrame[] = [];
    await backend.handle({ type: 'task.assign', taskId: operation + randomUUID(), contextId, executionId: randomUUID(),
      caller: { principal: { id: principalId }, attestations: [] },
      executionScope: { policy: 'direct-principal-v1', agentId: agent, principalId, id: scopeDigest(agent, principalId) },
      message: { messageId: randomUUID(), role: 'user', parts: [{ kind: 'text', text: 'test' }] } },
    frame => frames.push(frame), new AbortController().signal);
    return frames;
  };
  await backend.initialize();
  const alice = scopeDigest(agent, 'alice'), bob = scopeDigest(agent, 'bob');
  try {
    for (const context of ['one', 'two']) assert.equal((await request('alice', context, 'write')).at(-1)?.type, 'task.complete');
    options.retention!.archive!.maxStorageMiB = 1;
    assert.equal((await request('bob', 'one', 'write')).at(-1)?.type, 'task.fail');
    const continued = await request('alice', 'two', 'read');
    assert.equal(continued.at(-1)?.type, 'task.complete');
    assert.doesNotMatch(JSON.stringify(continued), /"conversationReset":true/);
    options.retention!.archive!.maxStorageMiB = 128;
    const commit = pool.store.commitArchive.bind(pool.store);
    pool.store.commitArchive = async () => { throw new Error('injected catalog disk full after snapshot'); };
    assert.equal((await request('bob', 'one', 'write')).at(-1)?.type, 'task.fail');
    assert.deepEqual(await pool.store.scopes(), [alice]);
    assert.equal(pool.store.archive(alice), undefined);
    assert.equal((await request('alice', 'two', 'read')).at(-1)?.type, 'task.complete');
    pool.store.commitArchive = commit;
    assert.equal((await request('bob', 'one', 'write')).at(-1)?.type, 'task.complete');
    const saved = pool.store.archive(alice)!;
    assert.deepEqual(await pool.store.scopes(), [bob]);
    assert.equal(saved.contexts.length, 2);
    await backend.close();
    pool = new DockerCallerRuntimePool('claude', options, agent, (args, runOptions) => {
      if (args[0] === 'volume' && args[1] === 'create' && args.at(-1) === pool.name(alice) + '-storage')
        return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'injected restore interruption' });
      return runDockerCommand(args, runOptions);
    });
    backend = makeBackend();
    await backend.initialize();
    const excess = await request('alice', 'three', 'write');
    assert.match(JSON.stringify(excess.at(-1)), /runtime_capacity/);
    assert.deepEqual(await pool.store.scopes(), [bob]);
    // A zero-length substitution must fail before evicting the healthy B.
    const path = join(stateDirectory, 'archives', saved.generation + '.img');
    const bytes = await readFile(path);
    await writeFile(path, '');
    assert.equal((await request('alice', 'one', 'read')).at(-1)?.type, 'task.fail');
    assert.deepEqual(await pool.store.scopes(), [bob]);
    await writeFile(path, bytes);
    assert.equal((await request('alice', 'one', 'read')).at(-1)?.type, 'task.fail');
    assert.deepEqual(await pool.store.scopes(), [alice]);
    assert.equal(pool.store.archive(alice)?.generation, saved.generation);
    await backend.close();
    pool = new DockerCallerRuntimePool('claude', options, agent);
    backend = makeBackend();
    await backend.initialize();
    const returns = await Promise.all(['one', 'two'].map(context => request('alice', context, 'read')));
    for (const frames of returns) assert.equal(frames.at(-1)?.type, 'task.complete', JSON.stringify(frames));
    assert.match(JSON.stringify(returns), /"archiveRestored":true,"workspaceRestored":true,"conversationReset":true/);
    assert.equal(pool.store.archive(alice), undefined);
    await assert.rejects(stat(path), { code: 'ENOENT' });
    options.maxContexts = 3;
    for (const [operation, reset] of [['write', true], ['read', false]] as const) {
      const frames = await request('alice', 'new-after-restore', operation);
      assert.equal(frames.at(-1)?.type, 'task.complete');
      const notice = frames.find(f => f.type === 'task.status' && f.callerOutputId);
      assert.deepEqual(notice?.type === 'task.status' && notice.metadata?.['vicoop.runtime'],
        { archiveRestored: true, workspaceRestored: false, conversationReset: reset });
    }
    // Model an interrupted backup that left a tracked staging generation.
    const staged = randomUUID(), partial = join(stateDirectory, 'archives', staged + '.img');
    await writeFile(partial, 'previous caller data', { mode: 0o600 });
    await pool.store.trackArchiveFile(staged, alice);
    await backend.removeIdle(alice);
    await assert.rejects(stat(partial), { code: 'ENOENT' });
    await backend.removeIdle(bob);
    assert.equal(pool.store.archive(bob), undefined);
    let oldReceipt: string | undefined;
    for (const [operation, reset] of [['write', true], ['read', false]] as const) {
      const frames = await request('bob', 'one', operation);
      assert.equal(frames.at(-1)?.type, 'task.complete');
      const notice = frames.find(f => f.type === 'task.status' && f.callerOutputId);
      assert.ok(notice?.type === 'task.status' && notice.callerOutputId);
      oldReceipt = notice.callerOutputId;
      assert.deepEqual(notice.metadata?.['vicoop.runtime'], { workspaceReset: true, workspaceRestored: false, conversationReset: reset });
    }
    assert.equal((await request('carol', 'one', 'write')).at(-1)?.type, 'task.complete');
    const returned = await request('bob', 'one', 'read');
    assert.equal(returned.at(-1)?.type, 'task.complete');
    const combined = returned.find(f => f.type === 'task.status' && f.callerOutputId);
    assert.ok(combined?.type === 'task.status' && combined.callerOutputId);
    assert.deepEqual(combined.metadata?.['vicoop.runtime'],
      { archiveRestored: true, workspaceRestored: true, conversationReset: true, workspaceReset: true });
    pool.store.confirmStoredOutput(bob, 'previous', oldReceipt!);
    assert.equal(pool.store.workspaceReset(bob), true);
    pool.store.confirmStoredOutput(bob, 'return', combined.callerOutputId);
    assert.equal(pool.store.workspaceReset(bob), false);
    assert.equal(pool.store.restoreReceipt(bob), undefined);
  } finally {
    await backend.close();
    const cleanup = new DockerCallerRuntimePool('claude', options, agent);
    for (const id of await cleanup.initialize(false)) await cleanup.remove(id, true);
    await cleanup.close();
  }
}


// Exercise the production request, worker, CLI/broker, SQLite and ext4 paths.
// CI uses protocol fixtures. Opt-in runs use the installed CLIs and real models.
async function exerciseConversation(kind: 'claude' | 'codex', runtime: CallerRuntimeOptions, stateDirectory: string, live: boolean) {
  const agentId = 'archive-conversation-' + randomUUID();
  const config = CallerRuntimeConfig.parse({ ...runtime, stateDirectory, maxScopes: 1,
    ...(kind === 'codex' ? { concurrency: { perCaller: 2 } } : {}),
    retention: { evictWhenFull: true, minIdleMs: 0, ...(!live && kind === 'claude' ? { expireAfterMs: 4_000 } : {}),
      archive: { enabled: true, maxStorageMiB: 256 } } });
  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;
  const start = () => createCallerRuntime({ kind, agentId, config, codex: { now },
    claude: { now, model: 'haiku', settings: { sandbox: { failIfUnavailable: false } } } });
  let backend = await start();
  const request = async (principalId: string, contextId: string, text: string, expectFailure = false, duringHandshake?: () => void) => {
    const id = scopeDigest(agentId, principalId);
    const frames: UpFrame[] = [];
    const executionId = randomUUID();
    await backend.handle({ type: 'task.assign', taskId: randomUUID(), contextId, executionId,
      executionScope: { policy: 'direct-principal-v1', principalId, id, agentId },
      caller: { principal: { id: principalId }, attestations: [] }, message: {
        role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text }] } },
    f => {
      frames.push(f);
      if (duringHandshake && f.type === 'task.status' && !f.callerOutputId && f.status.state === 'working') {
        duringHandshake();
        duringHandshake = undefined;
      }
    }, AbortSignal.timeout(120_000));
    assert.equal(frames.at(-1)?.type, expectFailure ? 'task.fail' : 'task.complete', JSON.stringify(frames.at(-1)));
    const notice = frames.find(f => f.type === 'task.status' && f.callerOutputId);
    const answer = frames.flatMap(f => f.type === 'task.artifact' && !f.artifact.name?.includes('reasoning')
      ? f.artifact.parts.flatMap(p => p.kind === 'text' ? [p.text] : []) : []).join('');
    return { answer, notice: notice?.type === 'task.status' ? notice : undefined, id, executionId };
  };
  const alice = 'CODE-' + randomUUID(), bob = 'CODE-' + randomUUID(), sibling = 'CODE-' + randomUUID();
  const remember = (label: string) => 'Please memorize ' + label + ' in this conversation. Use no tools or files. Reply SAVED.';
  const recall = 'Please recall the earlier code from this conversation. Use no tools or files. Reply with the code only, or EMPTY if unknown.';
  try {
    await request('alice', 'same', remember(alice));
    if (!live) await request('alice', 'sibling', remember(sibling));
    if (config.retention!.expireAfterMs) {
      const id = scopeDigest(agentId, 'alice');
      const deadline = Date.now() + 30_000;
      while (!backend.pool.store.archive(id) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(backend.pool.store.archive(id), 'idle expiry archived the original caller before Bob arrived');
      delete config.retention!.expireAfterMs;
    }
    await request('bob', 'same', remember(bob));
    assert.ok(backend.pool.store.archive(scopeDigest(agentId, 'alice')));
    await backend.close();
    backend = await start();
    if (!live) {
      const failed = await request('alice', 'same', 'simulate transient model failure', true);
      assert.deepEqual(failed.notice?.metadata?.['vicoop.runtime'],
        { archiveRestored: true, workspaceRestored: true, conversationReset: false });
      backend.confirmStoredOutput(failed.id, failed.executionId, failed.notice!.callerOutputId!);
      await backend.close();
      backend = await start();
    }
    const restored = await request('alice', 'same', recall);
    assert.ok(restored.answer.includes(alice) && !restored.answer.includes(bob), 'restored follow-up must recall only Alice’s code');
    assert.deepEqual(restored.notice?.metadata?.['vicoop.runtime'],
      { archiveRestored: true, workspaceRestored: true, conversationReset: false });
    backend.confirmStoredOutput(restored.id, restored.executionId, restored.notice!.callerOutputId!);
    if (!live) {
      const [other, next] = await Promise.all([request('alice', 'sibling', recall), request('alice', 'same', recall)]);
      assert.equal(other.answer, sibling);
      assert.ok(other.notice?.callerOutputId, 'a sibling has its own durable restore receipt');
      assert.equal(next.notice, undefined);
      assert.equal(next.answer, alice);
      const otherCaller = await request('bob', 'same', recall);
      assert.equal(otherCaller.answer, bob);
      const loss = await request('alice', 'same', 'simulate transient model failure and lose transcript', true);
      assert.ok(loss.notice?.callerOutputId);
      let delivered = false;
      const fresh = await request('alice', 'same', recall, false, () => {
        delivered = true;
        backend.confirmStoredOutput(loss.id, loss.executionId, loss.notice!.callerOutputId!);
      });
      assert.ok(delivered, 'late ACK arrived during the next execution');
      assert.notEqual(fresh.notice?.callerOutputId, loss.notice.callerOutputId);
      assert.equal(fresh.answer, 'EMPTY');
      assert.deepEqual(fresh.notice?.metadata?.['vicoop.runtime'],
        { archiveRestored: true, workspaceRestored: true, conversationReset: true });
      backend.confirmStoredOutput(fresh.id, restored.executionId, restored.notice!.callerOutputId!);
      assert.ok(backend.pool.store.restoreReceipt(fresh.id), 'stale receipt cannot consume the next generation');
      await backend.removeIdle(fresh.id);
      if (kind === 'claude') {
        const silent = await request('alice', 'same', 'simulate silent startup', true);
        assert.deepEqual(silent.notice?.metadata?.['vicoop.runtime'],
          { workspaceReset: true, workspaceRestored: false, conversationPending: true });
        backend.confirmStoredOutput(silent.id, silent.executionId, silent.notice!.callerOutputId!);
        assert.ok(backend.pool.store.workspaceReset(silent.id), 'pending status cannot acknowledge a fresh conversation');
      }
      const reset = await request('alice', 'same', remember(sibling));
      assert.deepEqual(reset.notice?.metadata?.['vicoop.runtime'],
        { workspaceReset: true, workspaceRestored: false, conversationReset: true });
      // The receipt is undelivered. Advance only the native session clock,
      // leaving the same warm caller worker in place for the repeat notice.
      clockOffset += 2 * 60 * 60 * 1000;
      const expired = await request('alice', 'same', recall);
      assert.equal(expired.answer, 'EMPTY');
      assert.deepEqual(expired.notice?.metadata?.['vicoop.runtime'],
        { workspaceReset: true, workspaceRestored: false, conversationReset: true });
    }
  } finally {
    for (const principal of ['alice', 'bob']) {
      const id = scopeDigest(agentId, principal);
      if ((await backend.pool.store.scopes()).includes(id) || backend.pool.store.hasArchiveData(id)) await backend.removeIdle(id);
    }
    await backend.close();
  }
}

for (const kind of ['claude', 'codex'] as const) {
  test('live model recalls its conversation after eviction and restart: ' + kind, {
    skip: process.env.VICOOP_ARCHIVE_LIVE_KIND !== kind, timeout: 600_000,
  }, async () => {
    const image = process.env.VICOOP_ARCHIVE_LIVE_IMAGE;
    assert.ok(image, 'Set VICOOP_ARCHIVE_LIVE_IMAGE to a caller image with the native CLIs');
    const dir = await mkdtemp(join(tmpdir(), 'live-conversation-'));
    const pool = 'vb-live-archive-' + randomUUID();
    try {
      const configPath = join(dir, 'config.json');
      await writeFile(configPath, JSON.stringify({ agent_id: 'live-fixture-' + randomUUID(), server_token: 'fixture' }));
      await runCallerContainerInit({ kind, image, configPath, storagePool: pool, storageMiB: 64,
        storageCapacityMiB: 128, storageReserveMiB: 64, logger: createLogger('silent') });
      const cfg = JSON.parse(await readFile(configPath, 'utf8'));
      await exerciseConversation(kind, cfg.backends[kind].caller_runtime, join(dir, 'state'), true);
    } finally {
      await runDockerCommand(['volume', 'rm', pool]);
      await rm(dir, { recursive: true, force: true });
    }
  });
}
