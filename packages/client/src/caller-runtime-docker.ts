import type { RemovalReason } from './caller-runtime-store.js';
import { CallerArchives, CallerArchiveUnavailableError } from './caller-archives.js';
import { CallerDockerError, dockerOperation } from './caller-runtime-diagnostics.js';
import { CallerStorage, CallerStorageHelperUnconfirmedError } from './caller-storage.js';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { CommandExecutionError, runDockerCommand, type AsyncDockerRun } from './docker-command.js';
import { CallerContextCapacityError, CallerRuntimeStore, scopeDigest, type CallerRuntimeLifecycle } from './caller-runtime-store.js';
import { brokerFirewallScript } from './execution-runtime-boundary.js';
import { providerEnvironmentCheck } from './provider-environment.js';
import { assertCallerRuntimeBackend, type CallerRuntimeOptions } from './caller-runtime-config.js';

export class CallerScopeCleanupUnconfirmedError extends Error {
  constructor(cause?: unknown) { super('shared caller allocation cleanup unconfirmed', { cause }); }
}
export class CallerEnvironmentPendingError extends Error {
  constructor() { super('caller environment setup is pending; ask the operator to complete container setup'); }
}
export class CallerOrphanedResourcesError extends Error {
  constructor() { super('unrecorded caller resources exist; stop the daemon and restore the original state database or inspect and remove the orphan Docker resources explicitly'); }
}
export class CallerReservationUnconfirmedError extends Error {
  constructor(cause?: unknown) {
    super('caller reservation rollback unconfirmed; stop the daemon and inspect/remove the scope before retrying', { cause });
  }
}
export class CallerAllocationIncompleteError extends Error {
  constructor() { super('caller initial allocation is incomplete; restore the original state/resources or explicitly remove the scope'); }
}
export class CallerStorageMissingError extends Error {
  constructor() { super('retained caller volume missing; restore its original volumes or explicitly remove the scope before starting over'); }
}
export class CallerStorageLimitError extends Error {
  constructor() { super('caller storage limit exceeded'); }
}
export const CALLER_TMPFS = {
  '/tmp': 'rw,nosuid,nodev,size=67108864,mode=1777',
  '/home/node': 'rw,nosuid,nodev,size=16777216,uid=1000,gid=1000,mode=0700',
};

export type CallerKind = 'claude' | 'codex';
export interface CallerContainer {
  id: string;
  name: string;
  recovered: boolean;
  restarted?: boolean;
  recreated?: boolean;
  dockerId?: string;
  context?: string;
  archiveRestored?: boolean;
}

// This pool owns containers, not executions. Callers hold a per-scope lease
// while acquiring, executing, checking storage, or stopping a container.
export class DockerCallerRuntimePool {
  readonly store: CallerRuntimeStore;
  private readonly containers = new Map<string, CallerContainer>();
  private readonly run: AsyncDockerRun;
  private readonly storage: CallerStorage;
  readonly archives: CallerArchives;
  private readonly isProviderEnvironment = providerEnvironmentCheck();
  private locked = false;
  private offline = false;
  private validateExecution = true;
  private readonly allocationTails = new Map<string, Promise<void>>();
  private readonly preparedScopes = new Set<string>();
  private readonly quarantinedScopes = new Set<string>();
  constructor(
    readonly kind: CallerKind,
    readonly options: CallerRuntimeOptions,
    agentId: string,
    run: AsyncDockerRun = runDockerCommand,
  ) {
    assertCallerRuntimeBackend(kind, options);
    this.store = new CallerRuntimeStore(options.stateDirectory, agentId);
    this.run = (args, options) => run(args, { timeoutMs: 10000, ...options });
    this.storage = new CallerStorage(options, this.store, this.run);
    this.archives = new CallerArchives(this.store, this.storage, options);
  }
  private async command(args: string[], signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const started = performance.now();
    let result;
    try { result = await this.run(args, { signal }); }
    catch (error) {
      throw new CallerDockerError(dockerOperation(args), Math.round(performance.now() - started), undefined,
        signal?.aborted ? new CommandExecutionError('aborted', 'command aborted') : error);
    }
    if (result.exitCode !== 0)
      throw new CallerDockerError(dockerOperation(args), Math.round(performance.now() - started), result);
    signal?.throwIfAborted();
    return result.stdout;
  }
  name(id: string, context?: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid scope ID');
    if (context !== undefined && !/^[a-f0-9]{64}$/.test(context)) throw new Error('invalid context key');
    return `vb-caller-${this.store.namespace.slice(0, 16)}-${id}${context ? `-ctx-${context}` : ''}`;
  }
  private labels(id: string, context?: string): Record<string, string> {
    return {
      'vicoop.component': 'caller-runtime',
      'vicoop.caller-namespace': this.store.namespace,
      'vicoop.scope': id,
      'vicoop.kind': this.kind,
      ...(context ? { 'vicoop.context': context } : {}),
    };
  }
  private labelArgs(id: string, context?: string): string[] {
    return Object.entries(this.labels(id, context)).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
  }
  async initialize(reconcile = true, validateOffline = false): Promise<string[]> {
    if (process.platform === 'win32')
      throw new Error('container requires Linux or macOS Docker');
    await this.store.lock();
    this.locked = true;
    this.offline = !reconcile;
    this.validateExecution = reconcile || validateOffline;
    try {
      if (this.validateExecution) {
        const inspected = await this.run(['image', 'inspect', this.options.image]);
        if (inspected.exitCode !== 0)
          throw new Error(`caller image is missing or cannot be inspected; run container init ${this.kind} --image IMAGE (or --rebuild) with the same --config before starting`);
        const [image] = JSON.parse(inspected.stdout);
        if (
          Object.keys(image.Config?.Volumes ?? {}).length ||
          image.Config?.Env?.some(this.isProviderEnvironment)
        )
          throw new Error('caller image must not declare volumes or provider environment');
      }
      if (this.validateExecution) {
        await this.validateSharedVolumes();
        await this.validateSharedBinds();
      }
      let ids = await this.store.scopes();
      for (const id of ids) await this.storage.reconcile(id);
      if (this.options.retention?.archive?.enabled || this.store.archiveFiles().length || this.store.archives().length || this.store.dormantPurges().length) {
        if (reconcile && this.store.archives().length && !this.options.retention?.archive?.enabled)
          throw new Error('existing caller archives require their original archive configuration');
        await this.archives.initialize();
        if (reconcile) await this.archives.collect();
      }
      if (this.options.fixedImageStorage) await this.storage.initialize();
      for (const id of ids) {
        const record = await this.store.fixedStorage(id);
        if (this.options.fixedImageStorage) {
          if (record || !(await this.store.reservationPending(id))) await this.storage.record(id);
        }
        else if (record) throw new Error('fixed-image caller storage requires its original fixedImageStorage configuration');
      }
      if (reconcile) {
        await this.store.enableRetentionTracking();
        for (const id of ids) {
          const reason = this.store.removal(id);
          if (reason) {
            await this.store.reserve(id, this.kind);
            try { await this.remove(id, true, reason); }
            catch (error) {
              if (error instanceof CallerStorageHelperUnconfirmedError) throw error;
              console.warn('Caller scope removal pending:', JSON.stringify({ scope: id, reason }));
            }
          }
        }
        ids = await this.store.scopes();
      }
      if (this.validateExecution && ids.length > this.options.maxScopes)
        throw new Error('retained scopes exceed maxScopes');
      const resources = await this.command([
        'ps',
        '-a',
        '--format',
        '{{.Names}}',
        '--filter',
        `label=vicoop.caller-namespace=${this.store.namespace}`,
      ]);
      const known = new Set(ids.map((id) => this.name(id)));
      for (const id of ids) {
        const contexts = await this.store.contexts(id);
        if (reconcile && contexts.length && !this.options.concurrency)
          throw new Error('Retained context workspaces require concurrency configuration; set perCaller: 1 to serialize without changing storage layout');
        if (reconcile && contexts.length > this.options.maxContexts)
          throw new Error('retained caller contexts exceed maxContexts');
        for (const context of contexts) known.add(this.name(id, context));
      }
      if (
        resources
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .some((name) => !known.has(name))
      )
        throw new Error(
          'unrecorded caller container requires offline inspection',
        );
      // Only a dead previous owner may be reconciled (store.lock enforces this).
      // Validate before stopping. Never delete or adopt mismatched resources.
      for (const id of ids) {
        if (reconcile && this.store.removal(id)) continue;
        for (const context of await this.store.contexts(id)) await this.stopContext(id, context);
        await this.store.reserve(id, this.kind);
        if (await this.store.reservationPending(id) &&
            (reconcile || (this.options.fixedImageStorage && !(await this.store.fixedStorage(id))))) {
          if (validateOffline) throw new CallerAllocationIncompleteError();
          continue;
        }
        const info = await this.inspect(this.name(id));
        if (info) {
          await this.validate(info, id);
          if (!reconcile && info.State.Running)
            throw new Error(
              'stop the daemon and managed containers before offline administration',
            );
          // An inspected container alone does not prove its initial setup finished.
          // A successful acquire establishes completion for older records.
          if (reconcile) await this.stop(id);
        }
        // Explicit offline validation checks retained data even after recreation.
        // Daemon startup leaves missing storage to per-caller quarantine on acquire.
        if (!reconcile && validateOffline) {
          for (const suffix of this.storageSuffixes())
            if (!(await this.volumeExists(id, suffix))) throw new CallerStorageMissingError();
          if (this.options.fixedImageStorage) await this.storage.manage('check', id);
        }
      }
      if (reconcile || validateOffline) console.warn('Caller network capacity planning:', JSON.stringify({
        retainedScopes: ids.length,
        maxScopes: this.options.maxScopes,
        callerNetworkBudget: this.options.maxScopes,
        additionalContextNetworkBudget: this.options.concurrency?.global ?? 0,
        note: 'Subnet demand only, not available capacity. Include all other pools and retained networks on this Docker daemon; see docs/caller-runtime.md#docker-network-address-capacity.',
      }));
      if (reconcile) await this.store.configureConversations(!!this.options.retention?.archive?.enabled,
        this.options.concurrency ? 'context' : 'shared');
      return ids;
    } catch (error) {
      if (error instanceof CallerStorageHelperUnconfirmedError) throw error;
      await this.store.unlock();
      this.locked = false;
      throw error;
    }
  }
  private async inspect(name: string, signal?: AbortSignal): Promise<any | undefined> {
    signal?.throwIfAborted();
    const result = await this.run(['container', 'inspect', name], { signal });
    signal?.throwIfAborted();
    if (result.exitCode === 0) return JSON.parse(result.stdout)[0];
    if (/No such (object|container)/i.test(result.stderr)) return undefined;
    throw new Error('cannot inspect caller container');
  }
  private async validate(c: any, id: string, signal?: AbortSignal, context?: string): Promise<void> {
    const fail = () => {
      throw new Error(
        'caller container ownership or isolation boundary mismatch',
      );
    };
    const h = c.HostConfig,
      config = c.Config;
    if (
      Object.entries(this.labels(id, context)).some(
        ([k, v]) => config?.Labels?.[k] !== v,
      ) ||
      (c.Image !== this.options.image.replace(/^.*@/, '') &&
        config?.Image !== this.options.image) ||
      config?.User !== '1000:1000' ||
      JSON.stringify(config.Entrypoint) !== JSON.stringify(['/usr/bin/tini']) ||
      JSON.stringify(config.Cmd) !==
        JSON.stringify(['--', '/bin/sleep', 'infinity']) ||
      !h?.ReadonlyRootfs ||
      h.Privileged ||
      (this.validateExecution && (
        h.NetworkMode !== `${this.name(id, context)}-net` ||
        Object.keys(c.NetworkSettings?.Networks ?? {}).length !== 1 ||
        !Object.hasOwn(c.NetworkSettings?.Networks ?? {}, `${this.name(id, context)}-net`))) ||
      h.PidMode ||
      h.UsernsMode ||
      !['', 'private', undefined].includes(h.IpcMode) ||
      h.Devices?.length ||
      h.DeviceRequests?.length ||
      h.VolumesFrom?.length ||
      Object.keys(h.PortBindings ?? {}).length ||
      h.PublishAllPorts ||
      h.RestartPolicy?.Name !== 'no' ||
      !h.SecurityOpt?.includes('no-new-privileges') ||
      h.SecurityOpt?.some((v: string) => /unconfined/.test(v)) ||
      h.CapAdd?.some(
        (v: string) => !['NET_ADMIN'].includes(v.replace(/^CAP_/, '')),
      ) ||
      !h.CapAdd?.some((v: string) => v.replace(/^CAP_/, '') === 'NET_ADMIN') ||
      // Offline recovery must allow replacement after operator limit changes.
      // Ownership, mounts and isolation remain mandatory in both modes.
      (this.validateExecution &&
        (h.Memory !== this.options.memoryMiB * 1048576 ||
          h.MemorySwap !== h.Memory ||
          h.PidsLimit !== this.options.pids ||
          h.NanoCpus !== this.options.cpus * 1e9)) ||
      config.Env?.some(this.isProviderEnvironment)
    )
      fail();
    const mounts = new Map<string, string>([
      ['/workspace', `${this.name(id)}-${this.options.fixedImageStorage ? 'storage' : 'workspace'}`],
      [`/data/sessions/${this.kind}`, `${this.name(id)}-${this.options.fixedImageStorage ? 'storage' : 'sessions'}`],
    ]);
    const shared = new Map(this.options.sharedVolumes.map(entry => [`/shared/${entry.name}`, entry.volume]));
    const binds = new Map(this.options.sharedBinds.map(entry => [`/shared/${entry.name}`, entry.source]));
    const declared = h.Mounts ?? [];
    if (context) {
      const legacy = declared.find((m: any) => m.Target === '/caller-workspace');
      if (!legacy || legacy.Type !== 'volume' || legacy.Source !== `${this.name(id)}-storage` ||
          legacy.ReadOnly !== true || legacy.VolumeOptions?.NoCopy !== true || legacy.VolumeOptions?.Subpath !== 'workspace') fail();
    }
    // Legacy private volumes can use Binds; shared host paths must always use
    // structured --mount declarations so non-recursion is inspectable.
    if (binds.size) {
      if (declared.length !== 2 + shared.size + binds.size + (context ? 1 : 0) || h.Binds?.length) fail();
      if (new Set(declared.map((m: any) => m.Target)).size !== declared.length) fail();
    }
    for (const [target, source] of binds) {
      const mount = declared.find((m: any) => m.Target === target);
      if (!mount || mount.Type !== 'bind' || mount.Source !== source ||
          mount.ReadOnly !== true || mount.BindOptions?.NonRecursive !== true ||
          mount.BindOptions?.Propagation !== 'rprivate' || mount.BindOptions?.CreateMountpoint ||
          mount.BindOptions?.ReadOnlyNonRecursive || mount.BindOptions?.ReadOnlyForceRecursive ||
          mount.VolumeOptions || mount.TmpfsOptions) fail();
    }
    for (const [target, volume] of shared) {
      const mount = declared.find((m: any) => m.Target === target);
      if (!mount || mount.Type !== 'volume' || mount.Source !== volume ||
          mount.ReadOnly !== true || mount.VolumeOptions?.NoCopy !== true ||
          mount.VolumeOptions?.Subpath) fail();
    }
    if (this.options.fixedImageStorage) {
      if (declared.length !== 2 + shared.size + binds.size + (context ? 1 : 0)) fail();
      for (const [target, subpath] of [['/workspace', 'workspace'], [`/data/sessions/${this.kind}`, 'sessions']]) {
        const mount = declared.find((m: any) => m.Target === target);
        if (!mount || mount.Type !== 'volume' || mount.Source !== `${this.name(id)}-storage` ||
            mount.ReadOnly || mount.VolumeOptions?.NoCopy !== true || mount.VolumeOptions?.Subpath !== (context ? `contexts/${context}/${subpath}` : subpath)) fail();
      }
    }
    let legacyMounts = 0;
    for (const m of c.Mounts ?? []) {
      if (context && m.Destination === '/caller-workspace') {
        if (m.Type !== 'volume' || m.Name !== `${this.name(id)}-storage` || m.RW !== false) fail();
        legacyMounts++;
        continue;
      }
      if (m.Type === 'tmpfs' && ['/tmp', '/home/node'].includes(m.Destination))
        continue;
      if (binds.has(m.Destination)) {
        if (m.Type !== 'bind' || binds.get(m.Destination) !== m.Source ||
            m.RW !== false || m.Propagation !== 'rprivate') fail();
        binds.delete(m.Destination);
        continue;
      }
      if (shared.has(m.Destination)) {
        if (m.Type !== 'volume' || shared.get(m.Destination) !== m.Name || m.RW !== false) fail();
        shared.delete(m.Destination);
        continue;
      }
      if (m.Type !== 'volume' || mounts.get(m.Destination) !== m.Name || !m.RW)
        fail();
      mounts.delete(m.Destination);
    }
    if (
      legacyMounts !== (context ? 1 : 0) || mounts.size || shared.size || binds.size ||
      Object.keys(h.Tmpfs ?? {}).length !== Object.keys(CALLER_TMPFS).length ||
      Object.entries(CALLER_TMPFS).some(([path, options]) =>
        typeof h.Tmpfs?.[path] !== 'string' ||
        h.Tmpfs[path].split(',').sort().join(',') !== options.split(',').sort().join(','),
      )
    )
      fail();
    if (
      !config.Env?.includes(
        `${this.kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'}=/data/sessions/${this.kind}/config`,
      )
    )
      fail();
    if (this.validateExecution && !(await this.networkExists(id, c, signal, context)))
      throw new Error('caller network missing');
  }
  private async networkExists(id: string, container?: any, signal?: AbortSignal, context?: string): Promise<boolean> {
    const name = `${this.name(id, context)}-net`;
    signal?.throwIfAborted();
    const found = await this.run(['network', 'inspect', name], { signal });
    signal?.throwIfAborted();
    if (found.exitCode !== 0) {
      if (/No such network|not found/i.test(found.stderr)) return false;
      throw new Error('cannot inspect caller network');
    }
    const [network] = JSON.parse(found.stdout);
    const endpoint = container?.NetworkSettings?.Networks?.[name];
    if (
      network.Name !== name || !network.Id ||
      (this.validateExecution && (
        network.Driver !== 'bridge' || network.Scope !== 'local' ||
        network.Internal || network.Ingress || network.Attachable || network.EnableIPv6 ||
        Object.entries(network.Options ?? {}).some(([key, value]) =>
          !((key === 'com.docker.network.enable_ipv4' && value === 'true') ||
            (key === 'com.docker.network.enable_ipv6' && value === 'false'))))) ||
      Object.entries(this.labels(id, context)).some(([k, v]) => network.Labels?.[k] !== v) ||
      Object.entries(network.Containers ?? {}).some(([key, value]: [string, any]) =>
        !container || key !== container.Id || value.Name !== this.name(id, context),
      ) ||
      (container && ((this.validateExecution && !endpoint) ||
        (endpoint?.NetworkID && endpoint.NetworkID !== network.Id) ||
        (container.State.Running && endpoint?.NetworkID !== network.Id)))
    ) throw new Error('caller network ownership or isolation boundary mismatch');
    return true;
  }
  private storageSuffixes(): string[] {
    return this.options.fixedImageStorage ? ['storage'] : ['workspace', 'sessions'];
  }
  private overlapsArchiveDirectory(source: string) {
    const archives = this.store.directory + '/archives';
    return source === '/' || source === archives || source.startsWith(archives + '/') || archives.startsWith(source + '/');
  }
  private async validateSharedVolumes(signal?: AbortSignal): Promise<void> {
    for (const { volume } of this.options.sharedVolumes) {
      const result = await this.command(['volume', 'inspect', volume], signal);
      const [info] = JSON.parse(result);
      if (this.options.retention?.archive?.enabled && (typeof info?.Mountpoint !== 'string' || !info.Mountpoint.startsWith('/')))
        throw new Error('shared volume mountpoint is required to isolate caller archives');
      if (info?.Name !== volume || info.Driver !== 'local' ||
          Object.keys(info.Options ?? {}).length ||
          Object.keys(info.Labels ?? {}).some(key => key.startsWith('vicoop.')) ||
          volume === this.options.fixedImageStorage?.poolVolume ||
          (typeof info.Mountpoint === 'string' && this.overlapsArchiveDirectory(info.Mountpoint)))
        throw new Error('shared volume must be an existing operator-owned plain local volume');
      // A local Docker data root can itself be a symlink. VM mountpoints
      // usually do not exist on the client host, so also check Docker's path above.
      if (info.Mountpoint && this.options.retention?.archive?.enabled) {
        const canonical = await realpath(info.Mountpoint).catch(error => {
          if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
        });
        if (canonical && this.overlapsArchiveDirectory(canonical))
          throw new Error('shared volume overlaps private caller archives');
      }
    }
  }
  private async validateSharedBinds(signal?: AbortSignal): Promise<void> {
    if (!this.options.sharedBinds.length && !this.options.retention?.archive?.enabled) return;
    // A remote daemon's filesystem cannot be canonicalized on this host.
    // When a context is selected, let Docker resolve the effective endpoint;
    // environment-variable precedence can differ between CLI versions.
    const endpoint = !process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST
      ? process.env.DOCKER_HOST
      : JSON.parse(await this.command(['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'], signal));
    if (typeof endpoint !== 'string' || !endpoint.startsWith('unix://'))
      throw new Error('sharedBinds requires a local Docker Unix socket; run the client on the Docker host instead of using a remote daemon');
    if ((await this.command(['info', '--format', '{{.OSType}}'], signal)).trim() !== 'linux')
      throw new Error('sharedBinds requires a Linux Docker daemon');
    for (const { source } of this.options.sharedBinds) {
      signal?.throwIfAborted();
      try {
        if (await realpath(source) !== source || !(await stat(source)).isDirectory())
          throw new Error('noncanonical source');
        if (this.overlapsArchiveDirectory(source))
          throw new Error('shared bind overlaps private caller archives');
      } catch (cause) {
        throw new Error(`shared bind source must be an existing canonical directory (no symlink components): ${source}`, { cause });
      }
    }
    signal?.throwIfAborted();
  }
  private async volumeExists(id: string, suffix: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const found = await this.run([
      'volume',
      'inspect',
      `${this.name(id)}-${suffix}`,
    ], { signal });
    signal?.throwIfAborted();
    if (found.exitCode !== 0) {
      if (/no such volume/i.test(found.stderr)) return false;
      throw new Error('cannot inspect caller volume');
    }
    const [volume] = JSON.parse(found.stdout);
    if (
      Object.entries(this.labels(id)).some(
        ([k, v]) => volume.Labels?.[k] !== v,
      ) ||
      volume.Driver !== 'local' ||
      (this.options.fixedImageStorage && suffix === 'storage'
        ? Object.keys(volume.Options ?? {}).length !== 3 || volume.Options.type !== 'ext4' ||
          volume.Options.device !== await this.storage.device(id) || volume.Options.o !== 'rw,nodev,nosuid,nodiscard'
        : Object.keys(volume.Options ?? {}).length !== 0)
    )
      throw new Error('caller volume ownership or storage boundary mismatch');
    return true;
  }
  private async validateVolumeConsumers(volume: string, owner?: string, signal?: AbortSignal) {
    const consumers = (await this.command(['ps', '--all', '--no-trunc',
      '--filter', `volume=${volume}`, '--format', '{{.ID}}'], signal)).trim().split(/\s+/).filter(Boolean);
    if (consumers.some(consumer => consumer !== owner))
      throw new Error('caller volume is mounted by another container; detach it before removal');
  }
  async validateRetainedStorage(id: string, signal?: AbortSignal): Promise<void> {
    const name = this.name(id);
    const container = await this.inspect(name, signal);
    if (container) await this.validate(container, id, signal);
    await this.networkExists(id, container, signal);
    for (const context of await this.store.contexts(id)) {
      if (await this.inspect(this.name(id, context), signal) || await this.networkExists(id, undefined, signal, context))
        throw new Error('context cleanup incomplete');
    }
    for (const suffix of this.storageSuffixes()) {
      if (!(await this.volumeExists(id, suffix, signal))) throw new CallerStorageMissingError();
      await this.validateVolumeConsumers(`${name}-${suffix}`, container?.Id, signal);
    }
    if (this.options.fixedImageStorage) await this.storage.manage('check', id, signal);
  }
  async describe(id: string) {
    if (!this.locked) throw new Error('caller pool is not initialized');
    if (!(await this.store.scopes()).includes(id)) throw new Error('unknown caller scope');
    const name = this.name(id);
    const lastUsed = this.store.lastUsed(id);
    const info = await this.inspect(name);
    if (info) await this.validate(info, id);
    return {
      lastUsedAt: lastUsed === null ? null : new Date(lastUsed).toISOString(),
      unconfirmedFiles: this.store.hasUndeliveredFiles(id),
      removalPending: this.store.removal(id),
      reservationPending: await this.store.reservationPending(id),
      allocationComplete: await this.store.allocationComplete(id),
      contexts: await this.store.contexts(id),
      container: name,
      state: info ? (info.State.Running ? 'running' : 'stopped') : 'absent',
      lifecycle: await this.store.lifecycle(id),
      workspace: { volume: `${name}-${this.options.fixedImageStorage ? 'storage' : 'workspace'}`, path: '/workspace', ...(this.options.fixedImageStorage ? { subpath: 'workspace' } : {}) },
      sessions: { volume: `${name}-${this.options.fixedImageStorage ? 'storage' : 'sessions'}`, path: `/data/sessions/${this.kind}`, ...(this.options.fixedImageStorage ? { subpath: 'sessions' } : {}) },
    };
  }
  async recordLifecycle(id: string, update: CallerRuntimeLifecycle): Promise<void> {
    await this.store.recordLifecycle(id, update);
    // Only the opaque scope digest and fixed outcome vocabulary are logged.
    console.info('Caller runtime lifecycle:', JSON.stringify({ scope: id, ...update }));
  }
  /** Prepare a caller under the same exclusive owner lock as the daemon.
   * initialize(false, true) first validates that retained containers are stopped.
   * One preparation per pool instance; close() must be called even after failure
   * to stop any started resources.
   */
  async prepare(principalId: string, signal?: AbortSignal): Promise<CallerContainer> {
    if (!principalId.trim() || principalId.length > 512) throw new Error('principal ID must contain 1 to 512 characters');
    if (!this.locked || !this.offline || !this.validateExecution)
      throw new Error('preparation requires validated offline initialization');
    const id = scopeDigest(this.store.agentId, principalId);
    const ids = await this.store.scopes();
    if (!ids.includes(id) && ids.length >= this.options.maxScopes)
      throw new Error('caller scopes exceed maxScopes');
    // From here cleanup owns newly started containers, including failed starts.
    this.offline = false;
    return this.acquireContainer(id, signal, principalId);
  }
  /** Explicit offline recovery never creates replacement storage or adopts orphans. */
  async recover(id: string, signal?: AbortSignal): Promise<CallerContainer> {
    if (!this.locked || !this.offline || !this.validateExecution)
      throw new Error('recovery requires validated offline initialization');
    if (!(await this.store.scopes()).includes(id)) throw new Error('unknown caller scope');
    if (await this.store.reservationPending(id)) throw new CallerReservationUnconfirmedError();
    if (await this.store.allocationComplete(id) || await this.inspect(this.name(id), signal))
      throw new Error('recovery requires an incomplete allocation without a container; use container recreate for completed allocations');
    await this.networkExists(id, undefined, signal);
    for (const suffix of this.storageSuffixes()) {
      if (!(await this.volumeExists(id, suffix, signal))) throw new CallerStorageMissingError();
      const consumers = await this.command(['ps', '--all', '--quiet', '--filter',
        `volume=${this.name(id)}-${suffix}`], signal);
      if (consumers.trim()) throw new Error('caller volume is mounted by another container');
    }
    if (this.options.fixedImageStorage) await this.storage.manage('check', id, signal);
    // The caller must close this pool even on failure, as with prepare().
    this.offline = false;
    const container = await this.acquireContainer(id, signal, undefined, undefined, undefined, true);
    await this.stop(id);
    return container;
  }
  async acquire(
    id: string,
    signal?: AbortSignal,
    principalId?: string,
    onReserved?: () => void,
    onMutation?: () => void,
    context?: string,
  ): Promise<CallerContainer> {
    if ((await this.store.preparation(id))?.ready === false)
      throw new CallerEnvironmentPendingError();
    return this.acquireContainer(id, signal, principalId, onReserved, onMutation, false, context);
  }
  async preflightArchive(id: string, principalId?: string, signal?: AbortSignal, context?: string) {
    if (this.store.purgePending(id)) throw new CallerArchiveUnavailableError();
    this.store.expireArchive(id, Date.now());
    const a = this.store.archive(id);
    if (!a) return;
    if (!this.options.retention?.archive?.enabled || a.principalId !== principalId || a.kind !== this.kind ||
        a.pool !== this.options.fixedImageStorage?.poolVolume || a.bytes !== this.options.storageMiB * 1048576 ||
        (a.contexts.length && !this.options.concurrency) || a.contexts.length > this.options.maxContexts)
      throw new CallerArchiveUnavailableError();
    const retained = this.options.concurrency ? a.contexts :
      (a.conversations ?? []).filter(c => c.layout === 'shared').map(c => c.context);
    if (context && retained.length >= this.options.maxContexts && !retained.includes(context))
      throw new CallerContextCapacityError();
    try { await this.archives.verify(a, signal); }
    catch (error) { signal?.throwIfAborted(); throw new CallerArchiveUnavailableError(error); }
    return a;
  }
  private async acquireContainer(
    id: string,
    signal?: AbortSignal,
    principalId?: string,
    onReserved?: () => void,
    onMutation?: () => void,
    recoverIncomplete = false,
    context?: string,
  ): Promise<CallerContainer> {
    if (!this.locked) throw new Error('caller pool is not initialized');
    if (this.offline) throw new Error('offline administration cannot acquire callers');
    signal?.throwIfAborted();
    const command = (args: string[]) => {
      signal?.throwIfAborted();
      onMutation?.();
      return this.command(args, signal);
    };
    await this.validateSharedVolumes(signal);
    await this.validateSharedBinds(signal);
    const name = this.name(id);
    if (this.store.removal(id)) throw new Error('caller removal must finish first');
    const expectedArchive = await this.preflightArchive(id, principalId, signal, context);
    const fresh = await this.store.reserve(id, this.kind, principalId, true); // reserve before the first Docker mutation
    const archive = this.store.archive(id);
    if (archive?.generation !== expectedArchive?.generation) {
      if (fresh) await this.store.forget(id, true);
      throw new Error('caller archive generation changed during admission');
    }
    const pending = !fresh && await this.store.reservationPending(id);
    if (pending && !archive)
      throw new CallerReservationUnconfirmedError();
    let info;
    if (fresh || pending) {
      // Inspect every resource before the first mutation. A rejected reservation
      // must not turn orphan resources into a valid retained scope on restart.
      try {
        info = await this.inspect(name, signal);
        if (info || await this.volumeExists(id, 'workspace', signal) ||
            await this.volumeExists(id, 'sessions', signal) ||
            (this.options.fixedImageStorage && await this.volumeExists(id, 'storage', signal)) ||
            await this.networkExists(id, undefined, signal))
          throw new CallerOrphanedResourcesError();
        if (archive) for (const context of archive.contexts) {
          if (await this.inspect(this.name(id, context), signal) || await this.networkExists(id, undefined, signal, context))
            throw new CallerOrphanedResourcesError();
        }
        if (this.options.fixedImageStorage && !(await this.store.fixedStorage(id))) await this.storage.reserve(id, archive?.uuid);
        await this.store.confirmReservation(id);
      } catch (error) {
        try { if (fresh) await this.store.forget(id, true); }
        catch { throw new CallerReservationUnconfirmedError(error); }
        throw error;
      }
      onReserved?.();
    } else {
      onReserved?.();
      info = await this.inspect(name, signal);
    }
    const recovered = !!info;
    const restarted = !!info && !info.State.Running;
    const recreated = !fresh && !info;
    if (this.options.fixedImageStorage) {
      if (info) await this.validate(info, id, signal);
      onMutation?.();
      if (archive) {
        if (info) throw new Error('unexpected container during archive restore');
        try { await this.archives.restore(archive, signal); }
        catch (error) {
          if (error instanceof CallerStorageHelperUnconfirmedError) throw error;
          signal?.throwIfAborted();
          throw new CallerArchiveUnavailableError(error);
        }
      } else await this.storage.manage(fresh ? 'create' : 'attach', id, signal);
    }
    if (!info) {
      for (const suffix of this.storageSuffixes()) {
        const volume = `${name}-${suffix}`;
        if (!(await this.volumeExists(id, suffix, signal))) {
          if (!fresh && !archive) throw new CallerStorageMissingError();
          await command(['volume', 'create', ...this.labelArgs(id),
            ...(this.options.fixedImageStorage ? ['--opt', 'type=ext4', '--opt', `device=${await this.storage.device(id)}`, '--opt', 'o=rw,nodev,nosuid,nodiscard'] : []), volume]);
        }
      }
      if (archive) {
        if (!(await this.volumeExists(id, 'storage', signal))) throw new CallerStorageMissingError();
        await this.validateVolumeConsumers(`${name}-storage`, undefined, signal);
        this.store.completeRestore(archive, this.options.concurrency ? 'context' : 'shared');
        await this.archives.unlink(archive.generation);
      }
      if (!fresh && !recoverIncomplete && !(await this.store.allocationComplete(id)))
        throw new CallerAllocationIncompleteError();
      if (!(await this.networkExists(id, undefined, signal))) {
        await command([
          'network',
          'create',
          ...this.labelArgs(id),
          `${name}-net`,
        ]);
      }
      await command(this.createArgs(id));
      info = await this.inspect(name, signal);
    }
    signal?.throwIfAborted();
    await this.validate(info, id, signal);
    for (const suffix of this.storageSuffixes())
      if (!(await this.volumeExists(id, suffix, signal)))
        throw new CallerStorageMissingError();
    if (!info.State.Running) await command(['start', name]);
    info = await this.inspect(name, signal);
    await this.validate(info, id, signal);
    await command([
      'exec',
      '--user',
      '0',
      name,
      '/bin/sh',
      '-c',
      brokerFirewallScript(),
    ]);
    await this.checkStorage(id, signal);
    signal?.throwIfAborted();
    await this.store.markAllocationComplete(id);
    const container = { id, name, recovered, restarted, recreated, dockerId: info.Id, archiveRestored: !!archive };
    this.containers.set(id, container);
    return container;
  }
  private createArgs(id: string, context?: string): string[] {
    const name = this.name(id, context);
    return [
      'create',
      '--name',
      name,
      ...this.labelArgs(id, context),
      '--network',
      `${name}-net`,
      '--restart',
      'no',
      '--read-only',
      '--user',
      '1000:1000',
      '--security-opt',
      'no-new-privileges',
      '--cap-add',
      'NET_ADMIN',
      '--memory',
      String(this.options.memoryMiB * 1048576),
      '--memory-swap',
      String(this.options.memoryMiB * 1048576),
      '--cpus',
      String(this.options.cpus),
      '--pids-limit',
      String(this.options.pids),
      '--log-driver',
      'none',
      '--mount',
      this.options.fixedImageStorage ? `type=volume,source=${this.name(id)}-storage,target=/workspace,volume-subpath=${context ? `contexts/${context}/workspace` : 'workspace'},volume-nocopy` : `type=volume,source=${name}-workspace,target=/workspace`,
      '--mount',
      this.options.fixedImageStorage ? `type=volume,source=${this.name(id)}-storage,target=/data/sessions/${this.kind},volume-subpath=${context ? `contexts/${context}/sessions` : 'sessions'},volume-nocopy` : `type=volume,source=${name}-sessions,target=/data/sessions/${this.kind}`,
      ...(context ? ['--mount', `type=volume,source=${this.name(id)}-storage,target=/caller-workspace,readonly,volume-subpath=workspace,volume-nocopy`] : []),
      ...this.options.sharedVolumes.flatMap(({ name: sharedName, volume }) => [
        '--mount', `type=volume,source=${volume},target=/shared/${sharedName},readonly,volume-nocopy`,
      ]),
      ...this.options.sharedBinds.flatMap(({ name: sharedName, source }) => [
        '--mount', `type=bind,source=${source},target=/shared/${sharedName},readonly,bind-recursive=disabled,bind-propagation=rprivate`,
      ]),
      '--tmpfs',
      `/tmp:${CALLER_TMPFS['/tmp']}`,
      '--tmpfs',
      `/home/node:${CALLER_TMPFS['/home/node']}`,
      '--env',
      `${this.kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'}=/data/sessions/${this.kind}/config`,
      '--env',
      'HOME=/home/node',
      '--env',
      'DISABLE_AUTOUPDATER=1',
      '--workdir',
      '/workspace',
      '--entrypoint',
      '/usr/bin/tini',
      this.options.image,
      '--',
      '/bin/sleep',
      'infinity',
    ];
  }

  /** Scope allocation is serialized, but independent context execution is not. */
  async acquireContext(id: string, context: string, signal: AbortSignal, principalId: string,
    onReserved: () => void): Promise<CallerContainer> {
    const previous = this.allocationTails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const lease = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => lease);
    this.allocationTails.set(id, tail);
    await previous;
    let recovered = false;
    let archiveRestored = false;
    try {
      signal.throwIfAborted();
      if (this.quarantinedScopes.has(id)) throw new CallerScopeCleanupUnconfirmedError();
      if (!this.options.concurrency || !this.options.fixedImageStorage) throw new Error('context runtime is disabled');
      if (!this.preparedScopes.has(id)) {
        let mutated = false;
        try {
          const scope = await this.acquire(id, signal, principalId, onReserved, () => { mutated = true; }, context);
          archiveRestored = !!scope.archiveRestored;
          await this.stop(id);
          this.preparedScopes.add(id);
        } catch (error) {
          // Do not stop unrecorded resources or a read-only rejected acquisition.
          // Once a mutation starts, Docker cleanup is mandatory even on abort.
          try { if (mutated) await this.stop(id); }
          catch (cause) { this.quarantinedScopes.add(id); throw new CallerScopeCleanupUnconfirmedError(cause); }
          if (error instanceof CallerOrphanedResourcesError || error instanceof CallerReservationUnconfirmedError ||
              error instanceof CallerAllocationIncompleteError || error instanceof CallerStorageMissingError)
            this.quarantinedScopes.add(id);
          throw error;
        }
      } else onReserved();
      if ((await this.store.preparation(id))?.ready === false) throw new CallerEnvironmentPendingError();
      await this.validateSharedVolumes(signal);
      await this.validateSharedBinds(signal);
      if (!(await this.volumeExists(id, 'storage', signal))) throw new CallerStorageMissingError();
      const contexts = await this.store.contexts(id);
      if (!contexts.includes(context)) {
        if (await this.inspect(this.name(id, context), signal) || await this.networkExists(id, undefined, signal, context))
          throw new CallerOrphanedResourcesError();
        await this.store.reserveContext(id, context, this.options.maxContexts);
      }
      recovered = await this.store.contextReady(id, context);
      try {
        await this.storage.prepareContext(id, context, `${this.name(id)}-storage`, recovered, signal);
        await this.store.markContextReady(id, context);
      } catch (error) {
        if (error instanceof CallerStorageHelperUnconfirmedError) this.quarantinedScopes.add(id);
        throw error;
      }
    } finally {
      release();
      if (this.allocationTails.get(id) === tail) this.allocationTails.delete(id);
    }
    signal.throwIfAborted();
    const name = this.name(id, context);
    let info = await this.inspect(name, signal);
    if (!info) {
      if (!(await this.networkExists(id, undefined, signal, context)))
        await this.command(['network', 'create', ...this.labelArgs(id, context), `${name}-net`], signal);
      await this.command(this.createArgs(id, context), signal);
      info = await this.inspect(name, signal);
    }
    await this.validate(info, id, signal, context);
    // Start by immutable ID so a delayed Docker start cannot target a later execution.
    if (!info.State.Running) await this.command(['start', info.Id], signal);
    info = await this.inspect(name, signal);
    await this.validate(info, id, signal, context);
    await this.command(['exec', '--user', '0', name, '/bin/sh', '-c', brokerFirewallScript()], signal);
    return { id, context, name, dockerId: info.Id, recovered, archiveRestored };
  }

  /** Called only after this context's backend/helper work has settled. */
  async stopContext(id: string, context: string, removeOffline = false): Promise<void> {
    if (!(await this.store.contexts(id)).includes(context)) return;
    const name = this.name(id, context);
    const info = await this.inspect(name);
    if (info) {
      await this.validate(info, id, undefined, context);
      if (this.offline && info.State.Running) throw new Error('stop the daemon and managed containers before offline administration');
      if (this.offline && !removeOffline) return;
      // Remove the immutable container, not just its processes. No stale start
      // can revive it after the execution slot has been released.
      await this.command(['rm', '-f', info.Id]);
      if (await this.inspect(info.Id)) throw new Error('context container removal unconfirmed');
    }
    if (this.offline && !removeOffline) return;
    if (await this.networkExists(id, undefined, undefined, context)) {
      await this.command(['network', 'rm', `${name}-net`]);
      if (await this.networkExists(id, undefined, undefined, context)) throw new Error('context network removal unconfirmed');
    }
  }
  async checkStorage(id: string, signal?: AbortSignal): Promise<void> {
    // ext4 enforces both block and inode exhaustion synchronously. A full
    // filesystem must remain accessible so callers can delete files to recover.
    if (this.options.fixedImageStorage) { signal?.throwIfAborted(); return; }
    const output = await this.command([
      'exec',
      '--user',
      '0',
      this.name(id),
      '/usr/bin/du',
      '-skx',
      '/workspace',
      `/data/sessions/${this.kind}`,
    ], signal);
    const sizes = output
      .trim()
      .split('\n')
      .map((line) => Number(line.split(/\s+/)[0]));
    if (
      sizes.length !== 2 ||
      sizes.some((n) => !Number.isFinite(n) || n < 0)
    ) throw new Error('cannot read caller storage usage');
    if (sizes.reduce((a, b) => a + b, 0) > this.options.storageMiB * 1024)
      throw new CallerStorageLimitError();
  }
  async stop(id: string): Promise<void> {
    let helperFailure: unknown;
    try { await this.storage.reconcile(id); } catch (error) { helperFailure = error; }
    try { await this.stopContainer(id); }
    finally { if (helperFailure) throw helperFailure; }
  }
  async stopForBackup(id: string) {
    await this.stop(id);
    // The backup helper detaches this loop even if its subsequent copy or
    // commit fails. The next context needs ordinary scope attachment again.
    this.preparedScopes.delete(id);
  }
  private async stopContainer(id: string): Promise<void> {
    // Unconfirmed reservations may refer to orphan resources; normal cleanup
    // must not touch them. Explicit offline removal still validates ownership.
    if (!this.offline && await this.store.reservationPending(id)) return;
    const name = this.name(id),
      info = await this.inspect(name);
    if (!info) {
      this.containers.delete(id);
      return;
    }
    await this.validate(info, id);
    if (this.offline) {
      if (info.State.Running)
        throw new Error('stop managed containers before offline administration');
      this.containers.delete(id);
      return;
    }
    await this.command(['stop', '-t', '0', name]);
    const stopped = await this.inspect(name);
    if (stopped?.State.Running)
      throw new Error('caller termination unconfirmed');
    this.containers.delete(id);
  }
  async close(): Promise<void> {
    const errors: unknown[] = [];
    await Promise.all(
      (await this.store.scopes()).map(async (id) => {
        try {
          for (const context of await this.store.contexts(id)) await this.stopContext(id, context);
          await this.stop(id);
        } catch (e) {
          errors.push(e);
        }
      }),
    );
    if (errors.length)
      throw new AggregateError(
        errors,
        'caller shutdown unconfirmed; ownership retained',
      );
    if (this.locked) {
      await this.store.unlock();
      this.locked = false;
    }
  }
  // Both administration paths hold the same exclusive state owner lock.
  async purgeDormantArchive(id: string) {
    // Retire restore authority and preparation together. A crash during
    // physical purge leaves only journaled files for startup collection.
    this.store.retireDormantArchive(id);
    await this.archives.finishPurge(id);
  }
  async remove(id: string, deleteData: boolean, reason: RemovalReason = 'operator'): Promise<void> {
    if (!this.locked) throw new Error('caller pool is not initialized');
    if (deleteData && this.store.hasUndeliveredFiles(id)) throw new Error('Scope has unconfirmed file delivery');
    if (this.store.removal(id) && !deleteData) throw new Error('caller removal must finish first');
    const archive = this.store.archive(id);
    if (archive && reason !== 'operator') await this.archives.verify(archive);
    if (archive && !deleteData) throw new Error('caller archive recovery must finish before recreation');
    if (archive && reason === 'operator') await this.store.beginOperatorPurge(id);
    const contexts = await this.store.contexts(id);
    if (deleteData && contexts.length) await this.store.beginRemoval(id, reason);
    for (const context of contexts) await this.stopContext(id, context, true);
    await this.stop(id);
    const name = this.name(id);
    // A process can die between scope reservation and image identity creation.
    // No helper can have started then. Forget only after proving there are no
    // Docker resources to adopt or delete under the incomplete identity.
    if (this.options.fixedImageStorage && !(await this.store.fixedStorage(id)) &&
        await this.store.reservationPending(id)) {
      if (!deleteData) throw new CallerAllocationIncompleteError();
      if (await this.inspect(name) || await this.networkExists(id)) throw new CallerOrphanedResourcesError();
      for (const suffix of ['workspace', 'sessions', 'storage']) {
        const found = await this.run(['volume', 'inspect', `${name}-${suffix}`]);
        if (found.exitCode === 0) throw new CallerOrphanedResourcesError();
        if (!/no such volume/i.test(found.stderr)) throw new Error('cannot inspect caller volume');
      }
      await this.store.beginRemoval(id, reason);
      await this.finishRemoval(id);
      return;
    }
    const container = await this.inspect(name);
    if (container) {
      await this.validate(container, id);
      if (container.State.Running) throw new Error('stop managed containers before offline administration');
    }
    // Validate every retained resource before dismantling any of them. Missing
    // resources are recoverable, but foreign ownership must leave the rest intact.
    if (container && Object.keys(container.NetworkSettings?.Networks ?? {}).some(
      network => network !== `${name}-net`,
    )) throw new Error('caller container network membership boundary mismatch');
    const network = await this.networkExists(id, container);
    const volumes: string[] = [];
    for (const suffix of this.storageSuffixes())
      if (await this.volumeExists(id, suffix)) volumes.push(`${name}-${suffix}`);
    for (const volume of volumes) await this.validateVolumeConsumers(volume, container?.Id);
    // A validated existing container proves this is deliberate recreation,
    // including records created before allocation markers were introduced.
    if (!deleteData) {
      this.store.resetConversations(id);
      if (container) await this.store.markAllocationComplete(id);
    }
    if (deleteData) await this.store.beginRemoval(id, reason);
    if (container) await this.command(['rm', deleteData ? container.Id : name]);
    if (network) await this.command(['network', 'rm', `${name}-net`]);
    if (deleteData) {
      for (const volume of volumes) await this.command(['volume', 'rm', volume]);
      if (await this.inspect(name) || await this.networkExists(id))
        throw new Error('caller container or network removal unconfirmed');
      for (const suffix of this.storageSuffixes())
        if (await this.volumeExists(id, suffix)) throw new Error('caller volume removal unconfirmed');
      if (this.options.fixedImageStorage) await this.storage.manage('delete', id);
      await this.finishRemoval(id);
    }
  }

  private async finishRemoval(id: string): Promise<void> {
    const reason = this.store.removal(id);
    const archive = this.store.archive(id);
    if (reason === 'operator') {
      await this.archives.purgeFiles(id);
      if (archive) this.store.discardArchive(id);
    }
    // Log before the final commit so even a crash at the commit boundary is auditable.
    console.warn('Caller scope removal:', JSON.stringify({ scope: id, reason, resources: 'absent' }));
    await this.store.forget(id);
    this.preparedScopes.delete(id);
    this.quarantinedScopes.delete(id);
  }

  private inputTarget(id: string, context?: string, dockerId?: string): string {
    if (dockerId === undefined) return this.name(id, context);
    if (!/^[a-f0-9]{64}$/.test(dockerId)) throw new Error('invalid caller container identity');
    return dockerId;
  }
  async inputDirectory(id: string, signal?: AbortSignal, context?: string, dockerId?: string): Promise<string> {
    const path = `/tmp/vicoop-input-${randomUUID()}`;
    await this.command([
      'exec',
      '--user',
      '1000:1000',
      this.inputTarget(id, context, dockerId),
      '/bin/mkdir',
      '-m',
      '700',
      path,
    ], signal);
    return path;
  }
  async inputWrite(id: string, path: string, data: Buffer, signal?: AbortSignal, context?: string, dockerId?: string): Promise<void> {
    if (
      !/^\/tmp\/vicoop-input-[a-f0-9-]+\/image-\d+\.[a-z]+$/.test(path) ||
      data.length > 20 * 1048576
    )
      throw new Error('invalid caller input');
    signal?.throwIfAborted();
    const result = await this.run([
      'exec', '-i', '--user', '1000:1000', this.inputTarget(id, context, dockerId), '/usr/local/bin/node', '-e',
      'const fs=require("fs");const s=fs.createWriteStream(process.argv[1],{flags:"wx",mode:384});s.on("error",()=>process.exit(1));process.stdin.pipe(s);',
      path,
    ], { input: data, signal, timeoutMs: 30000 });
    signal?.throwIfAborted();
    if (result.exitCode !== 0) throw new Error('input transfer failed');
  }

  async inputRemove(id: string, path: string, context?: string, dockerId?: string): Promise<void> {
    if (!/^\/tmp\/vicoop-input-[a-f0-9-]+$/.test(path))
      throw new Error('invalid caller input directory');
    await this.command([
      'exec',
      '--user',
      '1000:1000',
      this.inputTarget(id, context, dockerId),
      '/bin/rm',
      '-rf',
      '--',
      path,
    ]);
  }
}
