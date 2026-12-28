import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { CallerRuntimeStore, CallerArchive } from './caller-runtime-store.js';
import type { CallerStorage } from './caller-storage.js';
import type { CallerRuntimeOptions } from './caller-runtime-config.js';

export class CallerArchiveUnavailableError extends Error {
  constructor(cause?: unknown) { super('Caller archive unavailable. Check local archive integrity, configuration and free space before retrying.', { cause }); }
}
export class CallerArchiveBackupError extends Error {}

// The daemon owns the SQLite catalog and the directory. Only one pre-created
// file is exposed to the trusted storage helper. Workload containers never
// receive the directory, an archive, or the pool volume.
export class CallerArchives {
  constructor(private store: CallerRuntimeStore, private storage: CallerStorage,
    private options: CallerRuntimeOptions) {}
  private get directory() { return join(this.store.directory, 'archives'); }
  private file(generation: string) { return join(this.directory, generation + '.img'); }

  async initialize() {
    if (/[,\x00-\x1f"\\]/.test(this.directory)) throw new Error('archive path contains Docker mount delimiters');
    await mkdir(this.directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid!())
      throw new Error('caller archives require a private daemon-owned directory');
    await this.syncDirectory(this.store.directory);
  }
  private async syncDirectory(path: string) {
    const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await dir.sync(); } finally { await dir.close(); }
  }
  // Run under the owner lock and serialized maintenance, after reconciling
  // helpers on restart. Never collect unknown files based on their name.
  async collect() {
    for (const id of this.store.dormantPurges()) await this.finishPurge(id);
    for (const a of this.store.archives()) this.store.expireArchive(a.id, Date.now());
    const keep = new Set(this.store.archives().map(a => a.generation));
    for (const generation of this.store.archiveFiles()) {
      if (keep.has(generation)) continue;
      await this.unlink(generation);
    }
  }
  async unlink(generation: string) {
    await unlink(this.file(generation)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await this.syncDirectory(this.directory);
    this.store.forgetArchiveFile(generation);
  }
  async purgeFiles(id: string) {
    // Retired and partially staged generations still belong to this caller.
    // A crash after completeRestore can leave them until the next collection.
    for (const generation of this.store.archiveFiles(id)) await this.unlink(generation);
  }
  async finishPurge(id: string) {
    await this.purgeFiles(id);
    console.warn('Caller scope removal:', JSON.stringify({ scope: id, reason: 'operator', resources: 'absent', archived: true }));
    this.store.finishDormantPurge(id);
  }
  async verify(a: CallerArchive, signal?: AbortSignal) {
    const fd = await open(this.file(a.generation), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.size !== a.bytes || st.nlink !== 1 || st.uid !== process.getuid!() || (st.mode & 0o077))
        throw new Error('archive file identity, permissions or size mismatch');
      await fd.sync();
      const hash = createHash('sha256');
      for await (const chunk of fd.createReadStream({ autoClose: false })) {
        signal?.throwIfAborted();
        hash.update(chunk);
      }
      if (hash.digest('hex') !== a.digest) throw new Error('archive checksum mismatch');
    } finally { await fd.close(); }
  }
  async prepareSave(id: string) {
    const policy = this.options.retention!.archive!;
    await this.collect();
    const scope = (await this.store.records()).find(row => row.id === id);
    if (!scope?.principalId) throw new Error('cannot archive a scope without authenticated identity');
    const record = await this.storage.record(id);
    let used = 0;
    for (const name of await readdir(this.directory)) {
      const st = await lstat(join(this.directory, name));
      if (!st.isFile()) throw new Error('unexpected archive directory entry');
      used += st.size;
    }
    if (used + record.size > policy.maxStorageMiB * 1048576) throw new CallerArchiveBackupError('caller archive quota exhausted');
    const space = await statfs(this.directory);
    if (space.bavail * space.bsize < record.size) throw new CallerArchiveBackupError('caller archive disk full');
    const generation = randomUUID();
    const path = this.file(generation);
    // Under the exclusive state lock, journal a new name before creating any
    // disk entry. An interrupted or rejected journal write leaves no payload.
    const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (existing) throw new Error('archive generation collision');
    await this.store.trackArchiveFile(generation, id);
    const fd = await open(path, 'wx', 0o600).catch(error => {
      if (error.code === 'EEXIST') this.store.forgetArchiveFile(generation);
      throw error;
    });
    await fd.close();
    return { id, scope, principalId: scope.principalId, record, generation, path };
  }
  async save(prepared: Awaited<ReturnType<CallerArchives['prepareSave']>>, reason: 'expired' | 'capacity', signal?: AbortSignal) {
    const { id, scope, principalId, record, generation, path } = prepared;
    const digest = await this.storage.manage('backup', id, signal, { path });
    if (!digest) throw new Error('storage helper did not verify archive');
    const archive = { id, kind: scope.kind, principalId, namespace: scope.namespace,
      uuid: record.uuid, bytes: record.size, pool: record.pool, generation, digest,
      contexts: await this.store.contexts(id), preparation: (await this.store.preparation(id))?.version,
      expires: Date.now() + this.options.retention!.archive!.expireAfterMs };
    await this.verify(archive, signal);
    await this.syncDirectory(this.directory);
    signal?.throwIfAborted();
    await this.store.commitArchive(archive, reason, signal);
  }
  async restore(a: CallerArchive, signal?: AbortSignal) {
    const record = await this.storage.record(a.id);
    if (record.uuid !== a.uuid || record.size !== a.bytes || record.pool !== a.pool)
      throw new Error('archive fixed storage identity changed');
    await this.storage.manage('restore', a.id, signal, { path: this.file(a.generation), digest: a.digest });
  }
}
