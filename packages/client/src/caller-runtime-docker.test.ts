import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerCallerRuntimePool, CALLER_TMPFS, CallerReservationUnconfirmedError, CallerAllocationIncompleteError, CallerOrphanedResourcesError, CallerStorageMissingError, CallerStorageLimitError } from './caller-runtime-docker.js';
import { CallerRuntimeConfig } from './caller-runtime-config.js';
import { CallerRuntimeStore, scopeDigest } from './caller-runtime-store.js';
import type { AsyncDockerRun } from './docker-command.js';

test('offline recovery accepts changed limits but rejects running or unowned resources', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-offline-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory, memoryMiB: 1024, cpus: 0.5, pids: 128, maxScopes: 1 });
  const store = new CallerRuntimeStore(directory, 'agent');
  await store.lock();
  const id = scopeDigest('agent', 'alice');
  await store.reserve(id, 'claude', 'alice');
  await store.reserve(scopeDigest('agent', 'bob'), 'claude', 'bob');
  await store.unlock();
  const name = `vb-caller-${store.namespace.slice(0, 16)}-${id}`;
  const labels = { 'vicoop.component': 'caller-runtime', 'vicoop.caller-namespace': store.namespace, 'vicoop.scope': id, 'vicoop.kind': 'claude' };
  const info = {
    Id: 'caller-container-id',
    NetworkSettings: { Networks: { [`${name}-net`]: { NetworkID: 'caller-network-id' } } },
    Image: options.image, State: { Running: false },
    Config: { Labels: labels, User: '1000:1000', Entrypoint: ['/usr/bin/tini'], Cmd: ['--', '/bin/sleep', 'infinity'], Env: ['CLAUDE_CONFIG_DIR=/data/sessions/claude/config'] },
    HostConfig: { PublishAllPorts: false, Tmpfs: { ...CALLER_TMPFS }, ReadonlyRootfs: true, NetworkMode: `${name}-net`, RestartPolicy: { Name: 'no' }, SecurityOpt: ['no-new-privileges'], CapAdd: ['NET_ADMIN'], Memory: 512 * 1048576, MemorySwap: 512 * 1048576, PidsLimit: 256, NanoCpus: 1e9 },
    Mounts: [{ Type: 'volume', Destination: '/workspace', Name: `${name}-workspace`, RW: true }, { Type: 'volume', Destination: '/data/sessions/claude', Name: `${name}-sessions`, RW: true }],
  };
  const network = { Id: 'caller-network-id', Name: `${name}-net`, Driver: 'bridge', Scope: 'local', Labels: labels, Containers: {} as Record<string, { Name: string }>, Options: {} as Record<string, string> };
  const calls: string[][] = [];
  let removed = false, networkMissing = false, badSessionVolume = false;
  let foreignVolume: string | undefined;
  const run: AsyncDockerRun = async (args) => {
    calls.push([...args]);
    let value: unknown;
    if (args[0] === 'image') value = [{ Config: {} }];
    else if (args[0] === 'ps') {
      const volume = args.find(arg => arg.startsWith('volume='));
      return { exitCode: 0, stdout: volume
        ? [removed ? '' : info.Id, volume.endsWith(foreignVolume ?? '!') ? 'foreign-container-id' : ''].filter(Boolean).join('\n')
        : removed ? '' : name, stderr: '' };
    }
    else if (args[0] === 'container') {
      if (args[2] !== name || removed) return { exitCode: 1, stdout: '', stderr: 'No such container' };
      value = [info];
    } else if (args[0] === 'volume' && args[1] === 'inspect') value = [{ Driver: 'local', Options: {}, Labels: { ...labels, 'vicoop.scope': badSessionVolume && args[2].endsWith('-sessions') ? 'foreign' : args[2].includes(id) ? id : scopeDigest('agent', 'bob') } }];
    else if (args[0] === 'rm') removed = true;
    else if (args[0] === 'network' && args[1] === 'inspect') {
      if (networkMissing) return { exitCode: 1, stdout: '', stderr: 'No such network' };
      value = [network];
    }
    else if (args[0] !== 'network' || args[1] !== 'rm') throw Error(`Unexpected Docker command ${args[0]}`);
    return { exitCode: 0, stdout: JSON.stringify(value) ?? '', stderr: '' };
  };
  const pool = () => new DockerCallerRuntimePool('claude', options, 'agent', run);
  await assert.rejects(pool().initialize(), /exceed maxScopes/);
  const strict = new DockerCallerRuntimePool('claude', { ...options, maxScopes: 2 }, 'agent', run);
  await assert.rejects(strict.initialize(), /boundary mismatch/);
  await assert.rejects(strict.initialize(false, true), /boundary mismatch/);
  info.State.Running = true;
  await assert.rejects(pool().initialize(false), /stop the daemon/);
  info.State.Running = false;
  const oldMapping = process.env.VICOOP_CODEX_RESPONSES_EXTRA_HEADERS;
  process.env.VICOOP_CODEX_RESPONSES_EXTRA_HEADERS = '{"X-Gateway":"MODEL_GATEWAY_TOKEN"}';
  try {
    info.Config.Env.push('MODEL_GATEWAY_TOKEN=fixture');
    await assert.rejects(pool().initialize(false), /boundary mismatch/);
  } finally {
    info.Config.Env.pop();
    if (oldMapping === undefined) delete process.env.VICOOP_CODEX_RESPONSES_EXTRA_HEADERS;
    else process.env.VICOOP_CODEX_RESPONSES_EXTRA_HEADERS = oldMapping;
  }
  info.HostConfig.PublishAllPorts = true;
  await assert.rejects(pool().initialize(false), /boundary mismatch/);
  info.HostConfig.PublishAllPorts = false;
  info.Config.Labels['vicoop.scope'] = 'wrong';
  await assert.rejects(pool().initialize(false), /boundary mismatch/);
  info.Config.Labels['vicoop.scope'] = id;
  info.Mounts[0].Name = 'unowned-volume';
  await assert.rejects(pool().initialize(false), /boundary mismatch/);
  info.Mounts[0].Name = `${name}-workspace`;
  const boundary = () => new DockerCallerRuntimePool('claude', { ...options, maxScopes: 2, memoryMiB: 512, cpus: 1, pids: 256 }, 'agent', run);
  (info.NetworkSettings.Networks as any).foreign = { NetworkID: 'foreign' };
  await assert.rejects(boundary().initialize(false, true), /boundary mismatch/);
  delete (info.NetworkSettings.Networks as any).foreign;
  info.NetworkSettings.Networks[`${name}-net`].NetworkID = 'wrong-network-id';
  await assert.rejects(boundary().initialize(false, true), /network.*boundary mismatch/);
  info.NetworkSettings.Networks[`${name}-net`].NetworkID = network.Id;
  network.Containers.foreign = { Name: 'another-caller' };
  await assert.rejects(boundary().initialize(false, true), /network.*boundary mismatch/);
  delete network.Containers.foreign;
  network.Labels = { ...labels, 'vicoop.scope': 'foreign' };
  await assert.rejects(boundary().initialize(false, true), /network.*boundary mismatch/);
  network.Labels = labels;
  network.Driver = 'macvlan';
  await assert.rejects(boundary().initialize(false, true), /network.*boundary mismatch/);
  network.Driver = 'bridge';
  network.Options['com.docker.network.enable_ipv4'] = 'true';
  network.Options['com.docker.network.enable_ipv6'] = 'false';
  network.Options['com.docker.network.bridge.name'] = 'foreign-bridge';
  await assert.rejects(boundary().initialize(false, true), /network.*boundary mismatch/);
  delete network.Options['com.docker.network.bridge.name'];
  for (const tmp of ['rw,nosuid,nodev', CALLER_TMPFS['/tmp'].replace('nosuid,', ''), CALLER_TMPFS['/tmp'].replace('67108864', '134217728')]) {
    info.HostConfig.Tmpfs['/tmp'] = tmp;
    await assert.rejects(pool().initialize(false), /boundary mismatch/);
  }
  info.HostConfig.Tmpfs['/tmp'] = CALLER_TMPFS['/tmp'];
  networkMissing = true;
  const missing = pool();
  await missing.initialize(false);
  (info.NetworkSettings.Networks as any).foreign = { NetworkID: 'foreign' };
  await assert.rejects(missing.remove(id, false), /network membership boundary mismatch/);
  assert.equal(removed, false);
  delete (info.NetworkSettings.Networks as any).foreign;
  await missing.remove(id, false);
  assert.equal(removed, true);
  await missing.close();
  // A separate retained fixture with network drift remains safely removable.
  removed = false;
  networkMissing = false;
  network.Driver = 'macvlan';
  network.Options['com.docker.network.bridge.name'] = 'drifted';
  info.HostConfig.NetworkMode = 'foreign-network';
  const admin = pool();
  await admin.initialize(false);
  await assert.rejects(admin.acquire(id), /offline administration/);
  network.Containers.foreign = { Name: 'another-caller' };
  await assert.rejects(admin.remove(id, false), /network.*boundary mismatch/);
  assert.equal(removed, false, 'foreign network endpoints must not dismantle the container');
  assert.ok(!calls.some(args => args[0] === 'network' && args[1] === 'rm'));
  delete network.Containers.foreign;
  network.Labels = { ...labels, 'vicoop.scope': 'foreign' };
  await assert.rejects(admin.remove(id, false), /network.*boundary mismatch/);
  assert.equal(removed, false);
  network.Labels = labels;
  badSessionVolume = true;
  const before = calls.length;
  for (const deleteData of [false, true]) await assert.rejects(admin.remove(id, deleteData), /volume ownership/);
  assert.equal(removed, false);
  assert.ok(!calls.slice(before).some(args => args.includes('rm')));
  badSessionVolume = false;
  for (const suffix of ['workspace', 'sessions']) {
    foreignVolume = suffix;
    const beforeRemoval = calls.length;
    for (const deleteData of [false, true])
      await assert.rejects(admin.remove(id, deleteData), /mounted by another container/);
    assert.equal(removed, false);
    assert.ok(!calls.slice(beforeRemoval).some(args => args.includes('rm')));
    assert.ok((await admin.store.scopes()).includes(id));
  }
  foreignVolume = undefined;
  network.Containers[info.Id] = { Name: name }; // A stopped container's own endpoint is legitimate.
  await admin.remove(id, false);
  assert.deepEqual(await admin.store.scopes(), [id, scopeDigest('agent', 'bob')].sort());
  await admin.close();
  assert.ok(calls.some((args) => args[0] === 'rm' && args[1] === name));
  assert.ok(!calls.some((args) => ['start', 'stop', 'exec'].includes(args[0])));
});

test('offline data deletion works without the image while validation reports the missing image', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-missing-image-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
  const store = new CallerRuntimeStore(directory, 'agent');
  const id = scopeDigest('agent', 'alice');
  await store.lock();
  await store.reserve(id, 'claude', 'alice');
  await store.unlock();
  const calls: string[][] = [];
  const run: AsyncDockerRun = async (args) => {
    calls.push([...args]);
    if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
    const kind = args[0];
    assert.ok(['image', 'container', 'volume', 'network'].includes(kind));
    return { exitCode: 1, stdout: '', stderr: `No such ${kind}` };
  };
  const admin = new DockerCallerRuntimePool('claude', options, 'agent', run);
  assert.deepEqual(await admin.initialize(false), [id]);
  await admin.remove(id, true);
  assert.deepEqual(await admin.store.scopes(), []);
  await admin.close();
  assert.ok(!calls.some((args) => args[0] === 'image'));
  const validator = new DockerCallerRuntimePool('claude', options, 'agent', run);
  await assert.rejects(validator.initialize(false, true), /image is missing.*container init/);
  const daemon = new DockerCallerRuntimePool('claude', options, 'agent', run);
  await assert.rejects(daemon.initialize(), /image is missing.*container init/);
});


test('storage quota, malformed usage and Docker failures have distinct errors', async () => {
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: '/fixture', storageMiB: 64 });
  for (const [stdout, exitCode, expected] of [
    ['65537 /workspace\n0 /data/sessions/claude', 0, 'limit'],
    ['invalid', 0, 'usage'],
    ['', 1, 'Docker'],
  ] as const) {
    const pool = new DockerCallerRuntimePool('claude', options, 'agent', async () => ({ stdout, stderr: 'failure', exitCode }));
    await assert.rejects(pool.checkStorage('a'.repeat(64)), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof CallerStorageLimitError, expected === 'limit');
      assert.match(error.message, new RegExp(expected));
      return true;
    });
  }
});


test('retained scopes never recreate missing workspace or session volumes after restart', async (t) => {
  for (const missing of ['workspace', 'sessions']) {
    const directory = await mkdtemp(join(tmpdir(), 'caller-volume-loss-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
    const store = new CallerRuntimeStore(directory, 'agent');
    const id = scopeDigest('agent', 'alice');
    await store.lock();
    await store.reserve(id, 'claude', 'alice');
    await store.unlock();
    const calls: string[][] = [];
    const run: AsyncDockerRun = async (args) => {
      calls.push([...args]);
      if (args[0] === 'image') return { exitCode: 0, stdout: JSON.stringify([{ Config: {} }]), stderr: '' };
      if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
      if (args[0] === 'container') return { exitCode: 1, stdout: '', stderr: 'No such container' };
      assert.equal(args[0], 'volume');
      assert.equal(args[1], 'inspect');
      if (args[2].endsWith(`-${missing}`)) return { exitCode: 1, stdout: '', stderr: 'No such volume' };
      return { exitCode: 0, stdout: JSON.stringify([{ Driver: 'local', Options: {}, Labels: {
        'vicoop.component': 'caller-runtime', 'vicoop.caller-namespace': store.namespace,
        'vicoop.scope': id, 'vicoop.kind': 'claude',
      } }]), stderr: '' };
    };
    const validator = new DockerCallerRuntimePool('claude', options, 'agent', run);
    await assert.rejects(validator.initialize(false, true), CallerStorageMissingError);
    // Listing/removal and daemon startup remain possible for unaffected callers.
    await validator.initialize(false);
    await validator.close();
    const pool = new DockerCallerRuntimePool('claude', options, 'agent', run);
    const beforeStartup = calls.length;
    await pool.initialize();
    assert.ok(!calls.slice(beforeStartup).some(args => args[0] === 'volume'), 'startup defers retained-volume checks to each caller');
    try {
      await assert.rejects(pool.acquire(id, undefined, 'alice'), CallerStorageMissingError);
      assert.deepEqual(await pool.store.scopes(), [id]);
      assert.ok(!calls.some(args => args.includes('create')));
    } finally { await pool.close(); }
  }
});

test('allocation forwards cancellation to inspections and mutations, then stops issuing commands', async (t) => {
  for (const phase of ['container', 'volume', 'network', 'create']) {
    const directory = await mkdtemp(join(tmpdir(), 'caller-abort-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const config = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
    const controller = new AbortController();
    let allocating = false, reached!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; });
    const calls: string[][] = [];
    const pool = new DockerCallerRuntimePool('claude', config, 'agent', async (args, opts) => {
      calls.push([...args]);
      if (allocating) {
        assert.equal(opts?.signal, controller.signal);
        if (args[0] === phase) {
          reached();
          await new Promise<void>((_resolve, reject) => opts.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
        }
      }
      if (args[0] === 'image') return { exitCode: 0, stdout: JSON.stringify([{ Config: {} }]), stderr: '' };
      if (args[1] === 'inspect') return { exitCode: 1, stdout: '', stderr: `No such ${args[0]}` };
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    await pool.initialize();
    allocating = true;
    const acquisition = pool.acquire(scopeDigest('agent', 'alice'), controller.signal, 'alice');
    const rejected = assert.rejects(acquisition, /aborted/);
    await started;
    const before = calls.length;
    controller.abort();
    await rejected;
    assert.equal(calls.length, before);
    allocating = false; // Cleanup must use an independent, uncanceled operation.
    await pool.close();
  }
});


test('input staging forwards binary stdin and cancellation to Docker', async () => {
  const controller = new AbortController();
  const id = 'a'.repeat(64), path = '/tmp/vicoop-input-abcd/image-1.png';
  const data = Buffer.from('image');
  const config = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: '/fixture' });
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const pool = new DockerCallerRuntimePool('codex', config, 'agent', async (args, opts) => {
    assert.equal(opts?.signal, controller.signal);
    assert.equal(args.at(-1), path);
    assert.equal(opts.input, data);
    ready();
    await new Promise<void>((_resolve, reject) => opts.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    throw new Error('unreachable');
  });
  const writing = pool.inputWrite(id, path, data, controller.signal);
  const rejected = assert.rejects(writing, /aborted/);
  await started;
  controller.abort();
  await rejected;
});


test('fresh scopes reject orphan resources without mutations or restart adoption', async (t) => {
  for (const orphan of ['container', 'workspace', 'sessions', 'network']) {
    const directory = await mkdtemp(join(tmpdir(), 'caller-orphan-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
    const id = scopeDigest('agent', 'alice');
    const namespace = new CallerRuntimeStore(await realpath(directory), 'agent').namespace;
    const name = `vb-caller-${namespace.slice(0, 16)}-${id}`;
    const labels = { 'vicoop.component': 'caller-runtime', 'vicoop.caller-namespace': namespace, 'vicoop.scope': id, 'vicoop.kind': 'claude' };
    const calls: string[][] = [];
    const run: AsyncDockerRun = async (args) => {
      calls.push([...args]);
      if (args[0] === 'image') return { exitCode: 0, stdout: JSON.stringify([{ Config: {} }]), stderr: '' };
      if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
      assert.equal(args[1], 'inspect', 'orphan detection must not mutate Docker');
      let resource;
      if (args[0] === 'container' && orphan === 'container') resource = {};
      if (args[0] === 'volume' && args[2].endsWith(`-${orphan}`)) resource = { Driver: 'local', Labels: labels };
      if (args[0] === 'network' && orphan === 'network') resource = { Name: `${name}-net`, Id: 'network', Driver: 'bridge', Scope: 'local', Labels: labels };
      return resource ? { exitCode: 0, stdout: JSON.stringify([resource]), stderr: '' } : { exitCode: 1, stdout: '', stderr: `No such ${args[0]}` };
    };
    for (let restart = 0; restart < 2; restart++) {
      const pool = new DockerCallerRuntimePool('claude', options, 'agent', run);
      await pool.initialize();
      let reserved = false;
      await assert.rejects(pool.acquire(id, undefined, 'alice', () => { reserved = true; }), CallerOrphanedResourcesError);
      assert.equal(reserved, false);
      assert.deepEqual(await pool.store.scopes(), []);
      await pool.close();
    }
    assert.ok(!calls.some(args => ['create', 'start', 'stop', 'rm', 'exec'].some(command => args.includes(command))));
  }
});

test('interrupted initial allocation with both volumes cannot silently create a container', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-incomplete-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
  const id = scopeDigest('agent', 'alice');
  const calls: string[][] = [];
  const pool: DockerCallerRuntimePool = new DockerCallerRuntimePool('claude', config, 'agent', async args => {
    calls.push([...args]);
    if (args[0] === 'image') return { exitCode: 0, stdout: '[{"Config":{}}]', stderr: '' };
    if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
    if (args[0] === 'container') return { exitCode: 1, stdout: '', stderr: 'No such container' };
    assert.deepEqual(args.slice(0, 2), ['volume', 'inspect']);
    return { exitCode: 0, stderr: '', stdout: JSON.stringify([{ Driver: 'local', Options: {}, Labels: {
      'vicoop.component': 'caller-runtime', 'vicoop.caller-namespace': pool.store.namespace,
      'vicoop.scope': id, 'vicoop.kind': 'claude',
    } }]) };
  });
  await pool.initialize();
  await pool.store.reserve(id, 'claude', 'alice');
  await pool.close();
  await pool.initialize();
  try {
    await assert.rejects(pool.acquire(id, undefined, 'alice'), CallerAllocationIncompleteError);
    assert.ok(!calls.some(args => ['create', 'start', 'exec'].includes(args[0])));
    assert.equal(await pool.store.allocationComplete(id), false);
  } finally { await pool.close(); }
});

test('failed reservation rollback blocks retries and restart without touching orphan resources', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
  const id = scopeDigest('agent', 'alice');
  let inspections = 0;
  const run: AsyncDockerRun = async args => {
    if (args[0] === 'image') return { exitCode: 0, stdout: '[{"Config":{}}]', stderr: '' };
    if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
    assert.deepEqual(args.slice(0, 2), ['container', 'inspect']);
    inspections++;
    return { exitCode: 0, stdout: '[{}]', stderr: '' }; // Orphan; must never be adopted or stopped.
  };
  const pool = new DockerCallerRuntimePool('claude', config, 'agent', run);
  await pool.initialize();
  pool.store.forget = async () => { throw Error('SQLite rollback failed'); };
  await assert.rejects(pool.acquire(id, undefined, 'alice'), error => {
    assert.ok(error instanceof CallerReservationUnconfirmedError);
    assert.ok(error.cause instanceof CallerOrphanedResourcesError);
    return true;
  });
  assert.equal(await pool.store.reservationPending(id), true);
  await assert.rejects(pool.acquire(id, undefined, 'alice'), CallerReservationUnconfirmedError);
  await pool.close();
  const restarted = new DockerCallerRuntimePool('claude', config, 'agent', run);
  await restarted.initialize();
  try { await assert.rejects(restarted.acquire(id, undefined, 'alice'), CallerReservationUnconfirmedError); }
  finally { await restarted.close(); }
  assert.equal(inspections, 1);
});

test('reservation interrupted before image identity does not block startup or safe offline removal', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-storage-reservation-'));
  const image = `sha256:${'a'.repeat(64)}`;
  const options = CallerRuntimeConfig.parse({ image, stateDirectory: directory, storageMiB: 64,
    fixedImageStorage: { image, poolVolume: 'pool', capacityMiB: 128, reserveMiB: 64, reservationBoundary: 'docker-filesystem' } });
  const store = new CallerRuntimeStore(directory, 'agent');
  await store.lock();
  const id = scopeDigest('agent', 'alice');
  await store.reserve(id, 'claude', 'alice', true);
  await store.unlock();
  let orphan = false;
  const calls: string[][] = [];
  const run: AsyncDockerRun = async args => {
    calls.push([...args]);
    if (args[0] === 'image') return { exitCode: 0, stdout: '[{"Config":{}}]', stderr: '' };
    if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
    if (args[0] === 'volume' && args[2] === 'pool') return { exitCode: 0, stdout: JSON.stringify([{ Name: 'pool', Driver: 'local', Options: {}, Labels: { 'vicoop.component': 'caller-storage-pool' } }]), stderr: '' };
    if (args[0] === 'volume' && orphan) return { exitCode: 0, stdout: '[{}]', stderr: '' };
    if (args[0] === 'volume') return { exitCode: 1, stdout: '', stderr: 'No such volume' };
    if (args[0] === 'network') return { exitCode: 1, stdout: '', stderr: 'No such network' };
    if (args[0] === 'container') return { exitCode: 1, stdout: '', stderr: 'No such container' };
    throw new Error(`unexpected mutation: ${args}`);
  };
  const pool = new DockerCallerRuntimePool('claude', options, 'agent', run);
  t.after(async () => { await pool.close(); await rm(directory, { recursive: true, force: true }); });
  assert.deepEqual(await pool.initialize(), [id]);
  await assert.rejects(pool.acquire(id), CallerReservationUnconfirmedError);
  await pool.close();
  assert.deepEqual(await pool.initialize(false), [id]);
  orphan = true;
  await assert.rejects(pool.remove(id, true), CallerOrphanedResourcesError);
  assert.deepEqual(await pool.store.scopes(), [id]);
  orphan = false;
  await pool.remove(id, true);
  assert.deepEqual(await pool.store.scopes(), []);
  assert(!calls.some(args => args[0] === 'rm' || args[0] === 'create' || args[0] === 'start'));
});

test('unconfirmed helper on restart retains owner until close confirms daemon-side removal', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-helper-recovery-'));
  const image = `sha256:${'a'.repeat(64)}`, helperId = 'b'.repeat(64);
  const helperName = 'vb-storage-12345678-1234-1234-1234-123456789abc';
  const options = CallerRuntimeConfig.parse({ image, stateDirectory: directory, storageMiB: 64,
    fixedImageStorage: { image, poolVolume: 'pool', capacityMiB: 128, reserveMiB: 64, reservationBoundary: 'docker-filesystem' } });
  const store = new CallerRuntimeStore(directory, 'agent');
  const id = scopeDigest('agent', 'alice');
  await store.lock(); await store.reserve(id, 'claude', 'alice', true);
  await store.recordStorageHelper(id, JSON.stringify({ name: helperName, image }));
  await store.unlock();
  let failRemoval = true, present = true, closed = false;
  const helper = { Id: helperId, Name: '/' + helperName, Config: { Image: image, Labels: {
    'vicoop.component': 'caller-storage-helper', 'vicoop.caller-namespace': store.namespace,
    'vicoop.scope': id, 'vicoop.helper': helperName,
  } } };
  const run: AsyncDockerRun = async args => {
    if (args[0] === 'image') return { exitCode: 0, stdout: '[{"Config":{}}]', stderr: '' };
    if (args[0] === 'container') return present && [helperName, helperId].includes(args[2])
      ? { exitCode: 0, stdout: JSON.stringify([helper]), stderr: '' }
      : { exitCode: 1, stdout: '', stderr: 'No such container' };
    if (args[0] === 'rm') {
      assert.equal(args[2], helperId);
      if (failRemoval) return { exitCode: 1, stdout: '', stderr: 'Docker unavailable' };
      present = false;
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected command: ${args}`);
  };
  const pool = new DockerCallerRuntimePool('claude', options, 'agent', run);
  t.after(async () => { failRemoval = false; if (!closed) await pool.close(); await rm(directory, { recursive: true, force: true }); });
  await assert.rejects(pool.initialize(), /helper termination unconfirmed/);
  await assert.rejects(pool.close(), /ownership retained/);
  await assert.rejects(new CallerRuntimeStore(directory, 'agent').lock(), /live owner/);
  assert(await pool.store.storageHelper(id));
  failRemoval = false;
  await pool.close();
  closed = true;
  assert.equal(present, false);
  await store.lock();
  assert.equal(await store.storageHelper(id), undefined);
  await store.unlock();
});

test('preparation requires validated offline ownership and enforces maxScopes before reservation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-prepare-limits-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory, maxScopes: 1 });
  const run: AsyncDockerRun = async (args) => {
    if (args[0] === 'image') return { exitCode: 0, stdout: '[{"Config":{}}]', stderr: '' };
    if (args[0] === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
    return { exitCode: 1, stdout: '', stderr: `No such ${args[0]}` };
  };
  const pool = new DockerCallerRuntimePool('claude', options, 'agent', run);
  await assert.rejects(pool.prepare('alice'), /validated offline/);
  await pool.initialize(false);
  await assert.rejects(pool.prepare('alice'), /validated offline/);
  await pool.close();
  await pool.initialize(false, true);
  await pool.store.reserve(scopeDigest('agent', 'bob'), 'claude', 'bob');
  await assert.rejects(pool.prepare('alice'), /maxScopes/);
  assert.equal(await pool.store.findPrincipal('alice'), undefined);
  await pool.close();
});

test('pending setup blocks acquisition before first allocation and survives reservation rollback', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-pending-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
  let mutations = 0;
  const pool = new DockerCallerRuntimePool('claude', options, 'agent', async () => { mutations++; throw Error('Docker must not run'); });
  await pool.store.lock();
  const id = await pool.store.setPrincipalPreparation('alice', 'v1');
  assert.deepEqual(await pool.store.scopes(), []);
  await assert.rejects(pool.acquire(id, undefined, 'alice'), /setup is pending/);
  assert.equal(mutations, 0);
  await pool.store.reserve(id, 'claude', 'alice');
  await pool.store.forget(id, true);
  assert.deepEqual(await pool.store.preparation(id), { version: 'v1', ready: false });
  await pool.store.unlock();
});

test('parallel allocation does not stop orphan resources after read-only rejection', async () => {
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: '/fixture', concurrency: {},
    fixedImageStorage: { image: `sha256:${'b'.repeat(64)}`, poolVolume: 'pool', capacityMiB: 2048, reserveMiB: 64, reservationBoundary: 'docker-filesystem' } });
  const pool = new DockerCallerRuntimePool('claude', options, 'agent');
  pool.acquire = async () => { throw new CallerOrphanedResourcesError(); };
  let stops = 0;
  pool.stop = async () => { stops++; };
  await assert.rejects(pool.acquireContext(scopeDigest('agent', 'alice'), 'a'.repeat(64), new AbortController().signal, 'alice', () => {}), CallerOrphanedResourcesError);
  assert.equal(stops, 0);
  await assert.rejects(pool.acquireContext(scopeDigest('agent', 'alice'), 'b'.repeat(64), new AbortController().signal, 'alice', () => {}), /shared caller allocation cleanup unconfirmed/);
  assert.equal(stops, 0);
});

test('parallel allocation holds the scope closed when a mutated base runtime cannot be stopped', async () => {
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: '/fixture', concurrency: {},
    fixedImageStorage: { image: `sha256:${'b'.repeat(64)}`, poolVolume: 'pool', capacityMiB: 2048, reserveMiB: 64, reservationBoundary: 'docker-filesystem' } });
  const pool = new DockerCallerRuntimePool('codex', options, 'agent');
  pool.acquire = async (_id, _signal, _principal, _reserved, mutation) => { mutation?.(); throw Error('start interrupted'); };
  let stops = 0;
  pool.stop = async () => { stops++; throw Error('Docker unavailable'); };
  const acquire = () => pool.acquireContext(scopeDigest('agent', 'alice'), 'a'.repeat(64), new AbortController().signal, 'alice', () => {});
  await assert.rejects(acquire(), /shared caller allocation cleanup unconfirmed/);
  await assert.rejects(acquire(), /shared caller allocation cleanup unconfirmed/);
  assert.equal(stops, 1);
});

test('an interrupted volume removal stays charged until restart confirms every resource absent', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'caller-removal-journal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = CallerRuntimeConfig.parse({ image: `sha256:${'a'.repeat(64)}`, stateDirectory: directory });
  const store = new CallerRuntimeStore(directory, 'agent');
  const id = scopeDigest('agent', 'victim'), other = scopeDigest('agent', 'survivor');
  await store.lock();
  for (const key of [id, other]) await store.reserve(key, 'claude');
  await store.unlock();
  const volumes = new Set<string>();
  let block = true;
  const run: AsyncDockerRun = async ([command, action, name]) => {
    if (command === 'image') return { exitCode: 0, stdout: '[{"Config":{}}]', stderr: '' };
    if (command === 'ps') return { exitCode: 0, stdout: '', stderr: '' };
    if (command === 'volume' && volumes.has(name)) {
      assert.ok(name.includes(id), 'cleanup must never inspect or remove the other volume');
      if (action === 'inspect') return { exitCode: 0, stdout: JSON.stringify([{ Driver: 'local', Options: {},
        Labels: { 'vicoop.component': 'caller-runtime', 'vicoop.scope': id, 'vicoop.kind': 'claude', 'vicoop.caller-namespace': store.namespace } }]), stderr: '' };
      assert.equal(action, 'rm');
      // Simulate a reported success with a resource still present.
      if (!block || !name.endsWith('-sessions')) volumes.delete(name);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    assert.ok(['volume','network','container'].includes(command));
    return { exitCode: 1, stdout: '', stderr: 'No such ' + command };
  };
  const first = new DockerCallerRuntimePool('claude', options, 'agent', run);
  await first.initialize(false);
  for (const [key, suffix] of [[id, 'workspace'], [id, 'sessions'], [other, 'workspace']])
    volumes.add(first.name(key) + '-' + suffix);
  await assert.rejects(first.remove(id, true), /unconfirmed/);
  assert.equal(first.store.removal(id), 'operator');
  assert.equal((await first.store.scopes()).length, 2);
  await first.close();
  const stillBlocked = new DockerCallerRuntimePool('claude', options, 'agent', run);
  assert.deepEqual((await stillBlocked.initialize()).sort(), [id, other].sort());
  assert.equal(stillBlocked.store.removal(id), 'operator');
  await stillBlocked.close();
  block = false;
  const restarted = new DockerCallerRuntimePool('claude', options, 'agent', run);
  assert.deepEqual(await restarted.initialize(), [other]);
  assert.deepEqual([...volumes], [restarted.name(other) + '-workspace']);
  assert.equal(restarted.store.workspaceReset(id), true);
  await restarted.close();
});
