import { listenCallerAdmin } from './caller-runtime-control.js';
import { CallerArchiveBackupError, CallerArchiveUnavailableError } from './caller-archives.js';
import type { CallerRuntimeStore, RemovalReason } from './caller-runtime-store.js';
import { managedDelivery } from './managed-files.js';
import { cancelRuntime, cancellationSource, observeCancellation } from './runtime-cancellation.js';
import { callerFailureDiagnostic } from './caller-runtime-diagnostics.js';
import { CallerExecutionScheduler, CallerQueueFullError } from './caller-execution-scheduler.js';
import { CallerStorageHelperUnconfirmedError } from './caller-storage.js';
import { INPUT_FILE_MAX_BYTES, INPUT_IMAGE_MIME, decodedBase64Size, fetchUriToBytes } from './backends/fetch-uri-file.js';
import {
  ExecutionScopeV1,
  parseFederatedPrincipal,
  executionScopePolicy,
  OPENAI_COMPAT_EXTENSION_URI,
  TRACEABILITY_EXTENSION_URI,
  type TaskAssignFrame,
  type UpFrame,
} from '@vicoop-bridge/protocol';
import type { Backend, CallerConversation, Emit } from './backend.js';
import type {
  DockerCallerRuntimePool,
  CallerContainer,
} from './caller-runtime-docker.js';
import { CallerScopeCleanupUnconfirmedError, CallerEnvironmentPendingError, CallerReservationUnconfirmedError, CallerAllocationIncompleteError, CallerOrphanedResourcesError, CallerStorageLimitError, CallerStorageMissingError } from './caller-runtime-docker.js';
import { scopeDigest, CallerContextCapacityError } from './caller-runtime-store.js';
import { createHash, randomUUID } from 'node:crypto';
export interface CallerWorker {
  backend: Backend;
  settle(): Promise<void>;
  close(): void;
  healthy(): boolean;
  bindContainer?(container: CallerContainer): void;
}
interface Entry {
  users: number;
  retained: boolean;
  tail: Promise<void>;
  worker?: CallerWorker;
  dockerId?: string;
  contexts: Set<string>;
  recovered: boolean;
  quarantined: boolean;
  idleTimer?: NodeJS.Timeout;
  idleGeneration: number;
  contextWorkers: Map<string, CallerWorker>;
  failedContexts: Set<string>;
}
export class CallerScopedBackend implements Backend {
  remoteApprovals?: boolean;
  readonly requiresCallerScope = true;
  readonly name: string;
  private entries = new Map<string, Entry>();
  private active = new Set<Promise<void>>();
  private controllers = new Set<AbortController>();
  private pending = 0;
  private waitingAdmission = 0;
  private maintenance = Promise.resolve();
  private removing = new Set<string>();
  private expiry?: NodeJS.Timeout;
  private closeAdmin?: () => Promise<void>;
  private capacityLevel = '';
  private stopped = false;
  private shutdown = new AbortController();
  private readonly scheduler?: CallerExecutionScheduler;
  constructor(
    private agentId: string,
    readonly pool: DockerCallerRuntimePool,
    private factory: (container: CallerContainer, signal: AbortSignal) => Promise<CallerWorker>,
  ) {
    this.name = pool.kind;
    if (pool.options.concurrency) this.scheduler = new CallerExecutionScheduler({
      ...pool.options.concurrency, queueLimit: pool.options.queueLimit,
    });
  }
  async initialize(): Promise<void> {
    for (const id of await this.pool.initialize()) {
      const entry = this.entry(true);
      entry.quarantined = !!this.pool.store.removal(id);
      this.entries.set(id, entry);
    }
    this.warnCapacity();
    this.scheduleExpiry();
  }
  async startAdministration(): Promise<void> {
    this.closeAdmin = await listenCallerAdmin(this.pool.store.directory, this.agentId, this.pool.kind,
      () => this.list(), id => this.removeIdle(id));
  }
  async list() {
    const records = await this.pool.store.records();
    return { namespace: this.pool.store.namespace, retainedScopes: records.length, maxScopes: this.pool.options.maxScopes,
      archives: this.pool.store.archives().map(({ id, bytes, expires }) => ({ id, bytes, expiresAt: new Date(expires).toISOString() })),
      preparations: await this.pool.store.preparations(),
      scopes: await Promise.all(records.map(async record => ({
        ...record, ...await this.pool.describe(record.id), preparation: await this.pool.store.preparation(record.id),
      }))) };
  }
  private warnCapacity() {
    const retained = [...this.entries.values()].filter(entry => entry.retained).length;
    const max = this.pool.options.maxScopes;
    const level = retained >= max ? 'full' : retained >= Math.ceil(max * 0.8) ? 'near' : '';
    if (level && level !== this.capacityLevel)
      console.warn('Caller scope capacity:', JSON.stringify({ level, retainedScopes: retained, maxScopes: max }));
    this.capacityLevel = level;
  }
  private markRetained(entry: Entry) {
    if (entry.retained) return;
    entry.retained = true;
    this.warnCapacity();
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.maintenance.then(operation);
    this.maintenance = work.then(() => {}, () => {});
    return work;
  }
  private eligible(id: string, entry: Entry) {
    return !this.stopped && entry.retained && !entry.users && !entry.quarantined &&
      !entry.failedContexts.size && this.pool.store.removable(id);
  }
  private candidates(minIdleMs: number) {
    const cutoff = Date.now() - minIdleMs;
    return [...this.entries].filter(([id, entry]) => this.eligible(id, entry))
      .map(([id]) => ({ id, used: this.pool.store.lastUsed(id) }))
      .filter((row): row is { id: string; used: number } => row.used !== null && row.used <= cutoff)
      .sort((a, b) => a.used - b.used || a.id.localeCompare(b.id));
  }
  async removeIdle(id: string): Promise<void> {
    return this.serialize(async () => {
      if (!this.entries.has(id) && this.pool.store.hasArchiveData(id)) {
        this.removing.add(id);
        try { await this.pool.purgeDormantArchive(id); } finally { this.removing.delete(id); }
      } else await this.removeEligible(id, 'operator');
    });
  }
  private async removeEligible(id: string, reason: RemovalReason, signal?: AbortSignal): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || !this.eligible(id, entry)) throw new Error('Scope busy or incomplete');
    // Install the barrier before awaiting any I/O. Later requests wait for a fresh admission.
    this.removing.add(id);
    this.cancelIdle(entry);
    let dismantling = false;
    let copying = false;
    try {
      await entry.tail;
      if (!this.eligible(id, entry)) throw new Error('Scope busy or incomplete');
      await this.pool.validateRetainedStorage(id, signal);
      const prepared = reason !== 'operator' && this.pool.options.retention?.archive?.enabled
        ? await this.pool.archives.prepareSave(id) : undefined;
      signal?.throwIfAborted();
      if (this.stopped) throw new Error('Runtime stopped');
      dismantling = true;
      for (const worker of [...entry.contextWorkers.values(), ...(entry.worker ? [entry.worker] : [])]) {
        if (!worker.healthy()) throw new Error('Caller cleanup uncertain');
        worker.backend.stop?.();
        worker.close();
        await within(worker.settle(), 15000);
      }
      if (reason !== 'operator' && prepared) {
        await this.pool.stopForBackup(id);
        entry.contextWorkers.clear();
        entry.worker = undefined;
        entry.dockerId = undefined;
        entry.contexts.clear();
        entry.recovered = true;
        // Original storage remains authoritative until the archive and removal
        // journal commit in one transaction.
        dismantling = false;
        copying = true;
        await this.pool.archives.save(prepared, reason, signal ?? this.shutdown.signal);
        copying = false;
        dismantling = true;
      } else await this.pool.store.beginRemoval(id, reason);
      await this.pool.remove(id, true, reason);
      this.entries.delete(id);
      this.warnCapacity();
    } catch (error) {
      if (dismantling || error instanceof CallerStorageHelperUnconfirmedError || this.pool.store.removal(id))
        entry.quarantined = true;
      console.warn('Caller scope removal unconfirmed:', JSON.stringify({ scope: id, reason }));
      if (copying) throw new CallerArchiveBackupError('caller archive backup failed', { cause: error });
      throw error;
    } finally {
      this.removing.delete(id);
      if (!dismantling) this.armIdle(id, entry);
    }
  }
  private scheduleExpiry() {
    const timeout = this.pool.options.retention?.expireAfterMs;
    const archive = this.pool.options.retention?.archive;
    if ((!timeout && !archive?.enabled) || this.stopped) return;
    this.expiry = setTimeout(() => {
      void this.serialize(async () => {
        if (archive?.enabled) await this.pool.archives.collect();
        if (!timeout) return;
        for (const { id } of this.candidates(timeout)) {
          const entry = this.entries.get(id);
          const used = this.pool.store.lastUsed(id);
          if (entry && used !== null && Date.now() - used >= timeout && this.eligible(id, entry)) {
            try { await this.removeEligible(id, 'expired'); }
            catch (error) { if (error instanceof CallerArchiveBackupError) break; }
          }
        }
      }).finally(() => this.scheduleExpiry()).catch(() => console.warn('Caller archive maintenance failed'));
    }, Math.min(timeout ?? 60_000, archive?.enabled ? archive.expireAfterMs : 60_000, 60_000));
    this.expiry.unref();
  }
  private entry(recovered = false): Entry {
    return {
      users: 0,
      retained: recovered,
      tail: Promise.resolve(),
      contexts: new Set(),
      recovered,
      quarantined: false,
      idleGeneration: 0,
      contextWorkers: new Map(),
      failedContexts: new Set(),
    };
  }
  private cancelIdle(entry: Entry): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    entry.idleGeneration++;
  }
  private armIdle(id: string, entry: Entry): void {
    this.cancelIdle(entry);
    // Context containers are removed before their execution leases are released.
    // The legacy scope timer must never stop independent context executions.
    if (this.scheduler) return;
    const timeout = this.pool.options.idleTimeoutMs;
    if (!timeout || this.stopped || entry.users || entry.quarantined || !entry.worker) return;
    const generation = entry.idleGeneration;
    const eligible = () => !this.stopped && entry.idleGeneration === generation &&
      this.entries.get(id) === entry && entry.users === 0 && !entry.quarantined && !!entry.worker;
    entry.idleTimer = setTimeout(() => {
      if (!eligible()) return;
      entry.idleTimer = undefined;
      // Install the barrier synchronously. Admission either invalidates this
      // decision before cleanup starts, or waits for its confirmed completion.
      const work = entry.tail.then(async () => {
        if (!eligible()) return;
        await this.reclaimIdle(id, entry);
      });
      entry.tail = work;
      this.active.add(work);
      void work.finally(() => this.active.delete(work)).catch(() => {});
    }, timeout);
    entry.idleTimer.unref();
  }
  private async reclaimIdle(id: string, entry: Entry): Promise<void> {
    const worker = entry.worker!;
    let failed = false;
    // Attempt every cleanup step, even if a worker/helper fails to close.
    try { if (!worker.healthy()) failed = true; } catch { failed = true; }
    try { worker.backend.stop?.(); } catch { failed = true; }
    try { worker.close(); } catch { failed = true; }
    try {
      await within(worker.settle(), 15000);
    } catch { failed = true; }
    try { await this.pool.stop(id); } catch { failed = true; }
    entry.worker = undefined;
    entry.dockerId = undefined;
    entry.contexts.clear();
    entry.recovered = true;
    entry.quarantined = failed;
    try {
      await this.pool.recordLifecycle(id, { lastIdleStop: {
        at: new Date().toISOString(), reason: 'idle-timeout',
        outcome: failed ? 'quarantined' : 'stopped',
      } });
    } catch {
      entry.quarantined = true;
      console.error('Caller runtime idle lifecycle recording failed; scope quarantined');
    }
  }
  async resolveCapabilities() {
    return { streaming: true };
  }
  handle(
    task: TaskAssignFrame,
    emit: Emit,
    signal: AbortSignal,
  ): Promise<void> {
    const work = this.execute(task, emit, signal);
    this.active.add(work);
    void work.finally(() => this.active.delete(work)).catch(() => {});
    return work;
  }
  private validateScope(task: TaskAssignFrame): string {
    const scope = ExecutionScopeV1.parse(task.executionScope),
      caller = task.caller;
    const tuple = parseFederatedPrincipal(scope.principalId);
    const identityMatches = caller && 'principal' in caller && (
      tuple
        ? caller.actor?.id === tuple.issuer && caller.principal?.id === tuple.subject
        : !caller.actor && caller.principal?.id === scope.principalId
    );
    if (
      !task.executionId ||
      !identityMatches ||
      scope.policy !== executionScopePolicy(scope.principalId) ||
      scope.agentId !== this.agentId ||
      scope.id !== scopeDigest(this.agentId, scope.principalId)
    )
      throw new Error(
        'scope does not match authenticated caller, agent and execution',
      );
    return scope.id;
  }
  private validAttachments(task: TaskAssignFrame): boolean {
    const managed = new Set(task.managedInputIndices);
    if (managed.size !== (task.managedInputIndices?.length ?? 0)) return false;
    for (const index of managed) {
      const part = task.message.parts[index];
      if (part?.kind !== 'file' || !part.file.uri) return false;
    }
    let downloads = 0;
    for (const [index, part] of task.message.parts.entries()) {
      if (part.kind !== 'file') continue;
      const { bytes, uri, mimeType } = part.file;
      const external = uri !== undefined && !managed.has(index);
      const allowedPdf = this.pool.kind === 'claude' && !external && mimeType === 'application/pdf';
      if (!allowedPdf && !INPUT_IMAGE_MIME.has(mimeType ?? '')) return false;
      if (uri !== undefined) {
        if (!uri || bytes !== undefined || ++downloads > 16) return false;
      } else if (!bytes || decodedBase64Size(bytes) > INPUT_FILE_MAX_BYTES) return false;
    }
    return true;
  }
  // Resolve only after admission. A bridge-marked input always needs a fresh
  // reservation URL, even when the original URL matches an external origin.
  private async resolveInputs(task: TaskAssignFrame, emit: Emit, signal: AbortSignal) {
    const { managedInputIndices, ...assignment } = task;
    const parts = task.message.parts.slice();
    const readInput = managedDelivery.getStore()?.readInput;
    for (const [index, part] of parts.entries()) {
      if (part.kind !== 'file' || !part.file.uri) continue;
      const managed = managedInputIndices?.includes(index);
      try {
        signal.throwIfAborted();
        const uri = managed ? await readInput?.(index, signal) : part.file.uri;
        if (!uri) throw new Error('Missing managed input URL');
        const policy = managed ? undefined : { allowedOrigins: this.pool.options.imageUrlOrigins ?? [] };
        const file = await fetchUriToBytes(uri, part.file.mimeType, policy, signal);
        parts[index] = { kind: 'file', file: { ...file, name: part.file.name } };
      } catch {
        // Neither transport errors nor connector responses are safe to log.
        signal.throwIfAborted();
        this.fail(task, emit, 'invalid_attachment', managed
          ? 'Could not read managed input' : 'Could not read image from an allowed HTTPS origin');
        return undefined;
      }
    }
    return { ...assignment, message: { ...task.message, parts } };
  }
  private fail(
    task: TaskAssignFrame,
    emit: Emit,
    code: string,
    message: string,
  ) {
    emit({ type: 'task.fail', taskId: task.taskId, error: { code, message } });
  }
  private async execute(
    task: TaskAssignFrame,
    emit: Emit,
    signal: AbortSignal,
  ): Promise<void> {
    let id: string;
    try {
      id = this.validateScope(task);
    } catch {
      this.fail(
        task,
        emit,
        'caller_scope_required',
        'Invalid caller or execution scope',
      );
      return;
    }
    if (
      task.requestedExtensions?.includes(OPENAI_COMPAT_EXTENSION_URI) ||
      task.message.extensions?.includes(OPENAI_COMPAT_EXTENSION_URI) ||
      task.message.metadata?.[OPENAI_COMPAT_EXTENSION_URI] !== undefined ||
      task.requestedExtensions?.includes(TRACEABILITY_EXTENSION_URI) ||
      task.message.extensions?.includes(TRACEABILITY_EXTENSION_URI) ||
      task.message.parts.some(part => part.kind === 'data')
    ) {
      this.fail(task, emit, 'invalid_input', 'Unsupported container input or extension');
      return;
    }
    if (!task.message.parts.some(part => part.kind === 'file' || (part.kind === 'text' && part.text.length > 0))) {
      this.fail(task, emit, 'empty_prompt', 'No content in message');
      return;
    }
    if (!this.validAttachments(task)) {
      this.fail(task, emit, 'invalid_attachment', 'Invalid or unsupported container attachment');
      return;
    }
    if (this.stopped || signal.aborted) {
      this.fail(task, emit, 'runtime_stopped', 'Caller runtime stopped');
      return;
    }
    const opts = this.pool.options;
    if (this.removing.has(id) || (!this.entries.has(id) && this.entries.size >= opts.maxScopes && opts.retention?.evictWhenFull)) {
      if (this.waitingAdmission >= opts.queueLimit + 1) {
        this.fail(task, emit, 'runtime_capacity', 'Caller admission queue full');
        return;
      }
      return this.waitForAdmission(id, task, emit, signal);
    }
    return this.runAdmitted(id, task, emit, signal);
  }
  private async waitForAdmission(id: string, task: TaskAssignFrame, emit: Emit, signal: AbortSignal) {
    const opts = this.pool.options;
    const deadline = Date.now() + (opts.concurrency?.queueTimeoutMs ?? opts.taskTimeoutMs);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), Math.max(0, deadline - Date.now()));
    const waiting = AbortSignal.any([signal, timeout.signal, this.shutdown.signal]);
    const heartbeat = setInterval(() => {
      if (!waiting.aborted) emit({ type: 'task.status', taskId: task.taskId,
        status: { state: 'working', timestamp: new Date().toISOString() },
        metadata: { 'vicoop.runtime': { phase: 'admission' } } });
    }, 5000);
    this.waitingAdmission++;
    const admission = this.serialize(async () => {
      let release: (() => void) | undefined;
      let legacySlot = false;
      try {
        waiting.throwIfAborted();
        if (!this.entries.has(id) && this.entries.size >= opts.maxScopes && opts.retention?.evictWhenFull) {
          if ((await this.pool.store.preparation(id))?.ready === false) {
            this.fail(task, emit, 'runtime_setup_pending', 'Your environment is awaiting setup');
            return;
          }
          if (!this.candidates(opts.retention.minIdleMs).length) {
            this.fail(task, emit, 'runtime_capacity', 'Retained caller capacity reached');
            return;
          }
          if (this.scheduler) {
            // Obtain actual scheduler capacity before committing to data deletion.
            release = await this.scheduler.acquire(id, this.contextKey(id, task.contextId), waiting);
          } else if (this.pending >= opts.maxScopes + opts.queueLimit) {
            throw new CallerQueueFullError();
          } else {
            this.pending++;
            legacySlot = true;
          }
          const resolved = await this.resolveInputs(task, emit, waiting);
          if (!resolved) return;
          task = resolved;
          if (opts.retention.archive?.enabled) {
            try {
              await this.pool.preflightArchive(id, task.executionScope!.principalId, waiting,
                this.contextKey(id, task.contextId));
            } catch (error) {
              waiting.throwIfAborted();
              if (error instanceof CallerContextCapacityError) this.fail(task, emit, 'runtime_capacity', error.message);
              else this.fail(task, emit, 'runtime_archive_unavailable', new CallerArchiveUnavailableError().message);
              return;
            }
          }
          for (const candidate of this.candidates(opts.retention.minIdleMs)) {
            waiting.throwIfAborted();
            if (this.entries.has(id) || this.entries.size < opts.maxScopes) break;
            const used = this.pool.store.lastUsed(candidate.id);
            if (used === null || Date.now() - used < opts.retention.minIdleMs) continue;
            try {
              await this.removeEligible(candidate.id, 'capacity', waiting);
              break;
            } catch (error) {
              // An unavailable/mounted candidate may be skipped. A committed
              // deletion still owns its slot and must be recovered first.
              if (this.pool.store.removal(candidate.id) || error instanceof CallerArchiveBackupError) break;
            }
          }
        }
        waiting.throwIfAborted();
        if (legacySlot) { this.pending--; legacySlot = false; }
        const work = this.runAdmitted(id, task, emit, signal, release, deadline);
        release = undefined;
        return { work };
      } finally {
        if (legacySlot) this.pending--;
        release?.();
        this.waitingAdmission--;
      }
    });
    try {
      const admitted = await abortable(admission, waiting);
      clearTimeout(timer);
      return admitted?.work;
    } catch (error) {
      const expired = timeout.signal.aborted;
      this.fail(task, emit, error instanceof CallerQueueFullError ? 'runtime_capacity' :
        expired ? (this.scheduler ? 'runtime_queue_timeout' : 'runtime_timeout') : 'runtime_canceled',
        expired ? 'Caller admission timed out' : 'Caller admission canceled or queue full');
    } finally { clearTimeout(timer); clearInterval(heartbeat); }
  }
  private contextKey(id: string, contextId: string) {
    return createHash('sha256').update(JSON.stringify([id, contextId])).digest('hex');
  }
  private async runAdmitted(id: string, task: TaskAssignFrame, emit: Emit, signal: AbortSignal, schedulerLease?: () => void, deadline?: number): Promise<void> {
    if (this.stopped || signal.aborted) {
      schedulerLease?.();
      this.fail(task, emit, 'runtime_stopped', 'Caller runtime stopped');
      return;
    }
    this.pool.store.touch(id);
    if (this.scheduler) return this.executeConcurrent(id, task, emit, signal, schedulerLease, deadline);
    const opts = this.pool.options;
    if (this.pending >= opts.maxScopes + opts.queueLimit) {
      this.fail(task, emit, 'runtime_capacity', 'Caller queue full');
      return;
    }
    let entry = this.entries.get(id);
    if (!entry) {
      if (this.entries.size >= opts.maxScopes) {
        this.fail(
          task,
          emit,
          'runtime_capacity',
          'Retained caller capacity reached',
        );
        return;
      }
      entry = this.entry();
      this.entries.set(id, entry);
    }
    if (entry.quarantined) {
      this.fail(
        task,
        emit,
        'runtime_quarantined',
        'Caller runtime requires offline recovery',
      );
      return;
    }
    // Scope+context is never a filesystem path or a caller-controlled backend identifier.
    const context = this.contextKey(id, task.contextId);
    const controller = new AbortController();
    this.controllers.add(controller);
    this.pending++;
    entry.users++;
    this.cancelIdle(entry);
    let phase = 'queue';
    const deadlineMs = deadline === undefined ? opts.taskTimeoutMs : Math.max(1, deadline - Date.now());
    const abort = () => cancelRuntime(controller, cancellationSource(signal));
    const stopObserving = observeCancellation(controller.signal, task.taskId, () => ({ phase, deadlineMs }));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => cancelRuntime(controller, 'task_deadline'), deadlineMs);
    const previous = entry.tail;
    let release!: () => void;
    const lease = new Promise<void>((r) => {
      release = r;
    });
    entry.tail = previous.then(() => lease);
    let acquired = false,
      forwarding = true;
    let monitor: NodeJS.Timeout | undefined;
    let storageCheck: Promise<void> | undefined;
    let storageFailure = false;
    let storageCheckFailed = false;
    let resuming = false;
    const heartbeat = setInterval(() => {
      if (!controller.signal.aborted)
        emit({
          type: 'task.status',
          taskId: task.taskId,
          status: { state: 'working', timestamp: new Date().toISOString() },
        });
    }, 5000);
    try {
      await abortable(previous, controller.signal);
      if (this.stopped || entry.quarantined)
        throw new Error('scope unavailable');
      if (
        !entry.contexts.has(context) &&
        entry.contexts.size >= opts.maxContexts
      ) {
        this.fail(
          task,
          emit,
          'runtime_capacity',
          'Caller conversation capacity reached',
        );
        return;
      }
      phase = 'input';
      const resolved = await this.resolveInputs(task, emit, controller.signal);
      if (!resolved) return;
      controller.signal.throwIfAborted();
      task = resolved;
      phase = 'allocation';
      resuming = entry.recovered && !entry.worker;
      const container = await this.pool.acquire(
        id,
        controller.signal,
        task.executionScope!.principalId,
        () => this.markRetained(entry), // Only a committed reservation consumes retained capacity.
        () => { acquired = true; }, // Mutations require cleanup even if acquisition fails.
        context,
      );
      acquired = true;
      if (opts.retention?.archive?.enabled) {
        const retained = this.pool.store.conversationContexts(id);
        if (!retained.includes(context) && retained.length >= opts.maxContexts) {
          this.fail(task, emit, 'runtime_capacity', 'Caller conversation capacity reached');
          return;
        }
      }
      if (container.archiveRestored) entry.recovered = true;
      controller.signal.throwIfAborted();
      phase = 'backend-initialization';
      if ((container.restarted || container.recreated || container.dockerId !== entry.dockerId) && entry.worker) {
        entry.worker.backend.stop?.();
        entry.worker.close();
        await within(entry.worker.settle(), 15000);
        entry.worker = undefined;
        entry.contexts.clear();
        entry.recovered = true;
        resuming = true;
      }
      if (!entry.worker) {
        entry.worker = await this.factory(container, controller.signal);
        entry.dockerId = container.dockerId;
      }
      controller.signal.throwIfAborted();
      const conversation = this.conversation(entry.worker.backend, id, context, task, emit, controller.signal);
      const deferred = conversation?.noticePending;
      if (deferred) resuming = false;
      if (resuming) {
        await this.pool.recordLifecycle(id, { lastResume: {
          at: new Date().toISOString(), outcome: 'conversation-reset',
        } });
        resuming = false;
      }
      if (!deferred && !this.notifyWorkspace(id, task, emit, !entry.contexts.has(context)) && entry.recovered && !entry.contexts.has(context)) {
        emit({
          type: 'task.status',
          taskId: task.taskId,
          status: { state: 'working', timestamp: new Date().toISOString() },
          metadata: {
            'vicoop.runtime': {
              workspaceRestored: true,
              conversationReset: true,
            },
          },
        });
      }
      entry.contexts.add(context);
      let terminal: UpFrame | undefined;
      monitor = setInterval(() => {
        if (storageCheck) return;
        storageCheck = this.pool
          .checkStorage(id, controller.signal)
          .catch((error) => {
            if (controller.signal.aborted) return;
            storageCheckFailed = true;
            storageFailure = error instanceof CallerStorageLimitError;
            cancelRuntime(controller, 'storage_check');
          })
          .finally(() => {
            storageCheck = undefined;
          });
      }, 1000);
      phase = 'execution';
      const worker = entry.worker;
      const work = worker.backend.handle(
        { ...task, contextId: context },
        (frame) => {
          if (!forwarding || controller.signal.aborted) return;
          if (frame.type === 'task.complete' || frame.type === 'task.fail')
            terminal = frame;
          else emit(frame);
        },
        controller.signal, conversation,
      );
      // handle() may ignore cancellation; execution cleanup remains the authority.
      void work.catch(() => {});
      await abortable(work, controller.signal);
      conversation?.finish();
      forwarding = false;
      phase = 'cleanup';
      await within(worker.settle(), 15000);
      if (!worker.healthy()) throw new Error('execution cleanup uncertain');
      clearInterval(monitor);
      await storageCheck;
      await this.pool.checkStorage(id, controller.signal);
      controller.signal.throwIfAborted();
      if (!terminal) throw new Error('backend missing terminal');
      emit(terminal);
    } catch (error) {
      // Cleanup still needs cancellation, but a later abort cannot explain
      // the failure that already brought this execution into recovery.
      stopObserving();
      const abortedAtFailure = controller.signal.aborted;
      forwarding = false;
      clearInterval(monitor);
      if (resuming) {
        try {
          await this.pool.recordLifecycle(id, { lastResume: {
            at: new Date().toISOString(), outcome: 'failed',
          } });
        } catch { entry.quarantined = true; }
      }
      if (error instanceof CallerStorageLimitError)
        storageFailure = true;
      console.error(
        'Caller runtime failure phase:',
        phase,
        JSON.stringify({ scope: id, ...callerFailureDiagnostic(error) }),
      );
      if (acquired) {
        entry.worker?.backend.stop?.();
        entry.worker?.close();
        try {
          await within(entry.worker?.settle() ?? Promise.resolve(), 15000);
        } catch {
          /* Independent container stop remains mandatory. */
        }
        try {
          // Confirm the entire affected container is stopped before emitting a
          // terminal failure, even when backend/supervisor cleanup is uncertain.
          await storageCheck;
          await this.pool.stop(id);
        } catch {
          entry.quarantined = true;
        }
        entry.worker = undefined;
        entry.contexts.clear();
        entry.recovered = true;
      }
      if (error instanceof CallerEnvironmentPendingError) {
        this.fail(task, emit, 'runtime_setup_pending', 'Your environment is awaiting setup. Ask the operator to complete container setup before retrying.');
        return;
      }
      if (!entry.quarantined && error instanceof CallerContextCapacityError) {
        this.fail(task, emit, 'runtime_capacity', error.message);
        return;
      }
      if (!entry.quarantined && error instanceof CallerArchiveUnavailableError) {
        this.fail(task, emit, 'runtime_archive_unavailable', error.message);
        return;
      }
      if (error instanceof CallerStorageHelperUnconfirmedError) {
        entry.quarantined = true;
        this.fail(task, emit, 'runtime_quarantined',
          'Storage helper cleanup could not be confirmed; scope quarantined until Docker reconciliation succeeds.');
        return;
      }
      if (error instanceof CallerOrphanedResourcesError) {
        entry.quarantined = true;
        this.fail(task, emit, 'runtime_orphaned_resources',
          'Unrecorded caller resources were not adopted. Stop the daemon and inspect the orphan Docker resources or restore their original state database.');
        return;
      }
      if (error instanceof CallerReservationUnconfirmedError) {
        entry.quarantined = true;
        this.fail(task, emit, 'runtime_reservation_unconfirmed',
          'Caller reservation rollback could not be confirmed; stop the daemon and inspect/remove the scope before retrying.');
        return;
      }
      if (error instanceof CallerAllocationIncompleteError) {
        entry.quarantined = true;
        this.fail(task, emit, 'runtime_allocation_incomplete',
          'Initial caller allocation was interrupted; restore the original state/resources or explicitly remove the scope before retrying.');
        return;
      }
      if (error instanceof CallerStorageMissingError) {
        entry.quarantined = true;
        this.fail(task, emit, 'runtime_storage_missing',
          'Retained caller storage is missing; no replacement was created. Stop the daemon and restore the original volumes, or explicitly remove the scope to start over.');
        return;
      }
      this.fail(
        task,
        emit,
        entry.quarantined
          ? 'runtime_quarantined'
          : storageFailure
            ? 'runtime_storage_limit'
            : storageCheckFailed
              ? 'runtime_failed'
              : abortedAtFailure
                ? 'runtime_canceled'
                : 'runtime_failed',
        entry.quarantined
          ? 'Caller cleanup could not be confirmed; scope quarantined'
          : acquired
            ? 'Caller execution ended; persistent files, including partial writes, are retained. Conversation will reset after recovery.'
            : 'Queued caller request canceled or rejected; running work and existing conversations are unchanged.',
      );
    } finally {
      stopObserving();
      forwarding = false;
      clearInterval(monitor);
      clearInterval(heartbeat);
      clearTimeout(timer);
      await storageCheck;
      // Canceled tasks return promptly, but their chained barriers still consume
      // queue capacity until the predecessor settles. This bounds retained closures.
      const releaseSlot = () => {
        release();
        this.pending--;
        entry.users--;
        if (!entry.retained && !entry.quarantined && entry.users === 0) this.entries.delete(id);
        else if (entry.users === 0) this.armIdle(id, entry);
      };
      void previous.then(releaseSlot, releaseSlot);
      signal.removeEventListener('abort', abort);
      this.controllers.delete(controller);
    }
  }
  private async executeConcurrent(id: string, task: TaskAssignFrame, emit: Emit, signal: AbortSignal, lease?: () => void, deadline?: number): Promise<void> {
    const opts = this.pool.options;
    let entry = this.entries.get(id);
    if (!entry) {
      if (this.entries.size >= opts.maxScopes) {
        lease?.();
        this.fail(task, emit, 'runtime_capacity', 'Retained caller capacity reached');
        return;
      }
      entry = this.entry();
      this.entries.set(id, entry);
    }
    const context = this.contextKey(id, task.contextId);
    if (entry.quarantined || entry.failedContexts.has(context)) {
      lease?.();
      this.fail(task, emit, 'runtime_quarantined', 'Caller context requires offline recovery');
      return;
    }
    entry.users++;
    const controller = new AbortController();
    this.controllers.add(controller);
    let phase = 'queue';
    let deadlineMs = deadline === undefined ? opts.concurrency!.queueTimeoutMs : Math.max(1, deadline - Date.now());
    const abort = () => cancelRuntime(controller, cancellationSource(signal));
    const stopObserving = observeCancellation(controller.signal, task.taskId, () => ({ phase, deadlineMs }));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let timer = setTimeout(() => cancelRuntime(controller, 'queue_deadline'), deadlineMs);
    let release: (() => void) | undefined;
    let acquired = false;
    let forwarding = true;
    let worker: CallerWorker | undefined;
    let terminal: UpFrame | undefined;
    const heartbeat = setInterval(() => {
      if (!controller.signal.aborted) emit({ type: 'task.status', taskId: task.taskId,
        status: { state: 'working', timestamp: new Date().toISOString() },
        metadata: { 'vicoop.runtime': { phase } } });
    }, 5000);
    try {
      release = lease ?? await this.scheduler!.acquire(id, context, controller.signal);
      clearTimeout(timer);
      deadlineMs = opts.taskTimeoutMs;
      timer = setTimeout(() => cancelRuntime(controller, 'task_deadline'), deadlineMs);
      controller.signal.throwIfAborted();
      if (entry.quarantined || entry.failedContexts.has(context)) throw new Error('context unavailable');
      if (!entry.contexts.has(context) && entry.contexts.size >= opts.maxContexts) {
        this.fail(task, emit, 'runtime_capacity', 'Caller conversation capacity reached');
        return;
      }
      phase = 'input';
      const resolved = await this.resolveInputs(task, emit, controller.signal);
      if (!resolved) return;
      controller.signal.throwIfAborted();
      task = resolved;
      phase = 'allocation';
      acquired = true; // Persisted context intent determines what cleanup may touch.
      const container = await this.pool.acquireContext(id, context, controller.signal,
        task.executionScope!.principalId, () => this.markRetained(entry));
      if (container.archiveRestored) entry.recovered = true;
      controller.signal.throwIfAborted();
      phase = 'backend-initialization';
      worker = entry.contextWorkers.get(context);
      const created = !worker;
      if (!worker) {
        worker = await this.factory(container, controller.signal);
        entry.contextWorkers.set(context, worker);
      }
      const conversation = this.conversation(worker.backend, id, context, task, emit, controller.signal);
      const deferred = conversation?.noticePending;
      // A sibling may have acknowledged the reset while the factory was waiting.
      if (!deferred && !this.notifyWorkspace(id, task, emit, created, context) && created) emit({ type: 'task.status', taskId: task.taskId,
        status: { state: 'working', timestamp: new Date().toISOString() },
        metadata: { 'vicoop.runtime': { workspaceMode: 'context', workspaceRestored: container.recovered,
          conversationReset: entry.recovered || entry.contexts.has(context), legacyWorkspace: '/caller-workspace' } } });
      worker.bindContainer?.(container);
      entry.contexts.add(context);
      phase = 'execution';
      const work = worker.backend.handle({ ...task, contextId: context }, frame => {
        if (!forwarding || controller.signal.aborted) return;
        if (frame.type === 'task.complete' || frame.type === 'task.fail') terminal = frame;
        else emit(frame);
      }, controller.signal, conversation);
      void work.catch(() => {});
      await abortable(work, controller.signal);
      conversation?.finish();
      forwarding = false;
      phase = 'cleanup';
      await within(worker.settle(), 15000);
      if (!worker.healthy()) throw new Error('execution cleanup uncertain');
      await this.pool.stopContext(id, context);
      acquired = false;
      controller.signal.throwIfAborted();
      if (!terminal) throw new Error('backend missing terminal');
      emit(terminal);
    } catch (error) {
      // Cleanup still needs cancellation, but a later abort cannot explain
      // the failure that already brought this execution into recovery.
      stopObserving();
      const abortedAtFailure = controller.signal.aborted;
      const source = cancellationSource(controller.signal);
      forwarding = false;
      console.error('Caller context runtime failure phase:', phase, JSON.stringify({ scope: id, context, ...callerFailureDiagnostic(error) }));
      // Only this context owns this worker/broker/container. A sibling's grant,
      // approval handler and output snapshots are never closed here.
      if (acquired || worker) {
        worker ??= entry.contextWorkers.get(context);
        worker?.backend.stop?.();
        worker?.close();
        try { await within(worker?.settle() ?? Promise.resolve(), 15000); } catch { /* Docker removal is authoritative. */ }
        try { if (acquired) await this.pool.stopContext(id, context); }
        catch { entry.failedContexts.add(context); }
        entry.contextWorkers.delete(context);
      }
      if (error instanceof CallerStorageHelperUnconfirmedError || error instanceof CallerScopeCleanupUnconfirmedError) {
        entry.quarantined = true;
        entry.failedContexts.add(context); // Unconfirmed shared work continues to consume capacity.
      }
      if (error instanceof CallerStorageHelperUnconfirmedError || error instanceof CallerScopeCleanupUnconfirmedError ||
          error instanceof CallerReservationUnconfirmedError || error instanceof CallerOrphanedResourcesError ||
          error instanceof CallerAllocationIncompleteError || error instanceof CallerStorageMissingError)
        entry.quarantined = true;
      const quarantined = entry.quarantined || entry.failedContexts.has(context);
      if (!quarantined && error instanceof CallerArchiveUnavailableError) {
        this.fail(task, emit, 'runtime_archive_unavailable', error.message);
        return;
      }
      this.fail(task, emit,
        quarantined ? 'runtime_quarantined' : (error instanceof CallerQueueFullError || error instanceof CallerContextCapacityError) ? 'runtime_capacity' :
          error instanceof CallerEnvironmentPendingError ? 'runtime_setup_pending' :
          source === 'queue_deadline' ? 'runtime_queue_timeout' :
          source === 'task_deadline' ? 'runtime_timeout' :
          abortedAtFailure ? 'runtime_canceled' : 'runtime_failed',
        quarantined ? 'Runtime cleanup or storage is uncertain; offline recovery required' :
          phase === 'queue' ? 'Caller request left the queue; running executions are unchanged' :
            'Caller context execution ended; persistent context files, including partial writes, are retained');
    } finally {
      stopObserving();
      forwarding = false;
      clearTimeout(timer);
      clearInterval(heartbeat);
      signal.removeEventListener('abort', abort);
      this.controllers.delete(controller);
      entry.users--;
      if (!entry.retained && !entry.quarantined && entry.users === 0) this.entries.delete(id);
      // A failed/unconfirmed container still consumes its slot until restart.
      // This prevents capacity from being exceeded by potentially live work.
      if (!entry.failedContexts.has(context)) release?.();
    }
  }
  holdFileDelivery(id: string, execution: string) { return this.pool.store.holdFileDelivery(id, execution); }
  confirmStoredOutput(id: string, execution: string, receipt: string) { this.pool.store.confirmStoredOutput(id, execution, receipt); }
  private conversation(backend: Backend, id: string, context: string, task: TaskAssignFrame, emit: Emit, signal: AbortSignal): (CallerConversation & { noticePending: boolean; finish(): void }) | undefined {
    if (!backend.nativeConversation) return;
    const persist = this.pool.options.retention?.archive?.enabled;
    const store = this.pool.store;
    const layout = this.scheduler ? 'context' : 'shared';
    const workspaceContext = this.scheduler ? context : undefined;
    const restored = persist ? store.restoredConversation(id, context, layout) : undefined;
    const notice = store.claimConversationNotice(id, context, !!this.scheduler, !!restored);
    if (!persist && !notice) return;
    let selected = false;
    // The admission lease serializes a context. Fence late callbacks after cancellation
    // so a stopped worker cannot modify a later allocation or deliver its notice.
    return {
      noticePending: !!notice,
      restored,
      clear() { signal.throwIfAborted(); if (persist) store.setConversation(id, context, layout); },
      save(binding) { signal.throwIfAborted(); if (persist) store.setConversation(id, context, layout, binding); },
      selected: resumed => {
        signal.throwIfAborted();
        selected = true;
        if (notice) this.notifyWorkspace(id, task, emit, !resumed, workspaceContext, notice);
      },
      finish: () => {
        if (!selected && notice) this.notifyWorkspace(id, task, emit, undefined, workspaceContext, notice);
      },
    };
  }
  private notifyWorkspace(id: string, task: TaskAssignFrame, emit: Emit, conversationReset: boolean | undefined, context?: string,
    snapshot?: ReturnType<CallerRuntimeStore['claimConversationNotice']>) {
    const notice = snapshot ? snapshot.archive : this.pool.store.restoreReceipt(id, context);
    const workspaceReset = snapshot?.workspaceReset ?? this.pool.store.workspaceReset(id);
    if (notice) {
      emit({ type: 'task.status', taskId: task.taskId, // A pending handshake can report file recovery. Its receipt must never
        // acknowledge the later, conclusive conversation outcome.
        callerOutputId: conversationReset === undefined ? randomUUID() : notice.receipt,
        status: { state: 'working', timestamp: new Date().toISOString(), message: {
          role: 'agent', messageId: `${task.executionId}-archive-restored`,
          parts: [{ kind: 'text', text: (workspaceReset ? 'An earlier workspace was permanently removed. ' : '') +
            'Your saved caller files were restored. ' + (conversationReset === undefined ? 'Conversation recovery is pending.' : conversationReset
              ? 'This request starts a new conversation.' : 'This request continues the existing conversation.') }],
        } }, metadata: { 'vicoop.runtime': { archiveRestored: true, workspaceRestored: notice.workspaceRestored,
          ...(conversationReset === undefined ? { conversationPending: true } : { conversationReset }), ...(workspaceReset ? { workspaceReset: true } : {}) } } });
      return true;
    }
    if (!workspaceReset) return false;
    emit({ type: 'task.status', taskId: task.taskId, callerOutputId: conversationReset === undefined ? randomUUID() : snapshot?.receipt ?? this.pool.store.resetReceipt(id),
      status: { state: 'working', timestamp: new Date().toISOString(), message: {
        role: 'agent', messageId: `${task.executionId}-workspace-reset`,
        parts: [{ kind: 'text', text: 'Your previous workspace was permanently removed. Files and conversation history from that workspace are unavailable.' }],
      } },
      metadata: { 'vicoop.runtime': { workspaceReset: true, workspaceRestored: false,
        ...(conversationReset === undefined ? { conversationPending: true } : { conversationReset }) } } });
    return true;
  }
  stop() {
    this.stopped = true;
    this.shutdown.abort();
    clearTimeout(this.expiry);
    for (const entry of this.entries.values()) this.cancelIdle(entry);
    for (const controller of this.controllers) cancelRuntime(controller, 'runtime_stop');
  }
  async close(): Promise<void> {
    this.stop();
    await this.closeAdmin?.();
    await this.maintenance;
    await Promise.allSettled([...this.active]);
    for (const entry of this.entries.values()) {
      for (const worker of entry.contextWorkers.values()) {
        worker.backend.stop?.();
        worker.close();
      }
      entry.worker?.backend.stop?.();
      entry.worker?.close();
    }
    await this.pool.close();
  }
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('execution aborted'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('execution cleanup timed out')),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
