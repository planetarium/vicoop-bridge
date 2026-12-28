import { executionScopePreimage, parseFederatedPrincipal } from '@vicoop-bridge/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hostname } from 'node:os';
import {
  chmod,
  mkdir,
  open,
  readFile,
  writeFile,
  unlink,
  readdir,
  stat,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  openCallerDatabase,
  type CallerDatabase,
} from './caller-runtime-sqlite.js';

const RemovalReason = z.enum(['expired', 'capacity', 'operator']);
export type RemovalReason = z.infer<typeof RemovalReason>;
const contextKey = z.string().regex(/^[a-f0-9]{64}$/);
const Binding = z.object({ nativeId: z.string().uuid(), identity: contextKey }).strict();
const ArchiveConversation = z.object({
  context: contextKey, layout: z.enum(['shared', 'context']), binding: Binding.nullable().catch(null),
}).strict();
const Archive = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/), principalId: z.string().min(1), kind: z.enum(['claude','codex']),
  namespace: z.string(), generation: z.string().uuid(), uuid: z.string().uuid(), pool: z.string(),
  bytes: z.number().int().positive().safe(), digest: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.number().int().positive().safe(), contexts: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(4096),
  conversations: z.array(ArchiveConversation).max(4096).optional(),
  preparation: z.string().min(1).max(128).optional(),
}).strict();
export type CallerArchive = z.infer<typeof Archive>;

export class CallerContextCapacityError extends Error {
  constructor() { super('Retained caller context capacity reached'); }
}

export const scopeDigest = (agentId: string, principalId: string): string =>
  createHash('sha256')
    .update(executionScopePreimage(agentId, principalId))
    .digest('hex');

const LegacyScopeRecord = z
  .object({
    id: z.string(),
    kind: z.enum(['claude', 'codex']),
    namespace: z.string(),
  })
  .strict();
const ScopeRecord = LegacyScopeRecord.extend({
  agentId: z.string().min(1),
  // null means identity has not yet been observed on a validated request.
  principalId: z.string().min(1).nullable(),
}).strict();
const JsonScopeRecord = ScopeRecord.extend({ version: z.literal(3) }).strict();

const RuntimeLifecycle = z.object({
  lastIdleStop: z.object({
    at: z.string().datetime(),
    reason: z.literal('idle-timeout'),
    outcome: z.enum(['stopped', 'quarantined']),
  }).strict().optional(),
  lastResume: z.object({
    at: z.string().datetime(),
    outcome: z.enum(['conversation-reset', 'failed']),
  }).strict().optional(),
}).strict();
export type CallerRuntimeLifecycle = z.infer<typeof RuntimeLifecycle>;

/** Exclusive host ownership record; workload storage lives only in Docker volumes. */
export class CallerRuntimeStore {
  directory: string;
  namespace: string;
  private readonly token = randomUUID();
  private locked = false;
  private manifestVersion = 4;
  private manifestWriteTail: Promise<void> = Promise.resolve();
  private database?: CallerDatabase;
  constructor(
    directory: string,
    readonly agentId: string,
  ) {
    this.directory = resolve(directory);
    this.namespace = createHash('sha256')
      .update(JSON.stringify([hostname(), this.directory, agentId]))
      .digest('hex');
  }
  async lock(): Promise<void> {
    if (this.locked)
      throw new Error('caller runtime state already has a live owner');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.directory = await realpath(this.directory);
    this.namespace = createHash('sha256')
      .update(JSON.stringify([hostname(), this.directory, this.agentId]))
      .digest('hex');
    const mode = await stat(this.directory);
    if (mode.mode & 0o077)
      throw new Error(
        'caller runtime state directory must be private (chmod 700)',
      );
    // Serialize *all* owner-file changes. A crash during this short critical
    // section fails closed; the operator must inspect/remove .guard manually.
    const guard = join(this.directory, '.guard');
    await mkdir(guard, { mode: 0o700 });
    try {
      let owner: { pid: number; host: string; agentId: string } | undefined;
      try {
        owner = JSON.parse(
          await readFile(join(this.directory, 'owner.json'), 'utf8'),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (owner) {
        if (
          owner.host !== hostname() ||
          owner.agentId !== this.agentId ||
          !Number.isSafeInteger(owner.pid) ||
          owner.pid <= 0
        ) {
          throw new Error(
            'caller runtime owner is incompatible; inspect state before recovery',
          );
        }
        try {
          process.kill(owner.pid, 0);
          throw new Error('caller runtime state already has a live owner');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await this.openStorage();
      const next = join(this.directory, `.owner-${this.token}`);
      await writeFile(
        next,
        JSON.stringify({
          pid: process.pid,
          host: hostname(),
          agentId: this.agentId,
          token: this.token,
        }),
        { mode: 0o600 },
      );
      await rename(next, join(this.directory, 'owner.json'));
      this.locked = true;
    } catch (error) {
      this.database?.close();
      this.database = undefined;
      throw error;
    } finally {
      await rm(guard, { recursive: true });
    }
  }
  async unlock(): Promise<void> {
    if (!this.locked) return;
    const guard = join(this.directory, '.guard');
    await mkdir(guard, { mode: 0o700 });
    try {
      const owner = JSON.parse(
        await readFile(join(this.directory, 'owner.json'), 'utf8'),
      );
      if (owner.token !== this.token)
        throw new Error('caller runtime owner changed');
      this.database?.close();
      this.database = undefined;
      await unlink(join(this.directory, 'owner.json'));
      this.locked = false;
    } finally {
      await rm(guard, { recursive: true });
    }
  }
  private db(): CallerDatabase {
    if (!this.locked || !this.database)
      throw new Error('caller state requires exclusive ownership');
    return this.database;
  }
  async scopes(): Promise<string[]> {
    return this.db()
      .prepare('SELECT id FROM scopes ORDER BY id')
      .all()
      .map(
        (row) =>
          z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }).parse(row).id,
      );
  }
  /** Identities are host-owned; legacy scopes retain an unknown principal. */
  async records() {
    return this.db().prepare('SELECT * FROM scopes ORDER BY id').all()
      .map((row) => this.validateRecord(row));
  }
  async findPrincipal(principalId: string) {
    if (!principalId.trim()) throw new Error('principal ID must not be empty');
    const row = this.db().prepare('SELECT * FROM scopes WHERE id = ?')
      .get(scopeDigest(this.agentId, principalId));
    // Do not guess or bind the principal of legacy records during a lookup.
    if (!row) return undefined;
    const record = this.validateRecord(row);
    return record.principalId === principalId ? record : undefined;
  }
  private validateRecord(value: unknown, id?: string) {
    const record = ScopeRecord.parse(value);
    if (
      !/^[a-f0-9]{64}$/.test(record.id) ||
      (id !== undefined && record.id !== id) ||
      record.agentId !== this.agentId ||
      record.namespace !== this.namespace ||
      (record.principalId !== null &&
        scopeDigest(this.agentId, record.principalId) !== record.id)
    )
      throw new Error('caller state identity mismatch');
    return record;
  }
  private async openStorage(): Promise<void> {
    const manifestPath = join(this.directory, 'manifest.json');
    const databasePath = join(this.directory, 'state.sqlite');
    const Manifest = z
      .object({
        version: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7), z.literal(8), z.literal(9), z.literal(10), z.literal(11)]),
        agentId: z.literal(this.agentId),
        host: z.literal(hostname()),
        migration: z.literal('json').optional(),
      })
      .strict();
    let manifest: z.infer<typeof Manifest> | undefined;
    try {
      const parsed = Manifest.safeParse(
        JSON.parse(await readFile(manifestPath, 'utf8')),
      );
      if (!parsed.success)
        throw new Error(
          'caller state manifest is incompatible with this agent/host/version',
        );
      manifest = parsed.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const migrating =
      !manifest || manifest.version < 4 || manifest.migration === 'json';
    const names = (await readdir(this.directory)).filter((name) =>
      /^[a-f0-9]{64}\.json$/.test(name),
    );
    const exists = await stat(databasePath).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );
    if (
      (!manifest && (exists || names.length)) ||
      (manifest && manifest.version >= 4 && !migrating && !exists) ||
      (manifest && manifest.version < 4 && exists)
    )
      throw new Error(
        'caller state storage is incomplete or incompatible; inspect before recovery',
      );
    const expected = { version: Math.max(4, manifest?.version ?? 4), agentId: this.agentId, host: hostname() };
    this.manifestVersion = expected.version;
    // Block JSON-only clients before any SQLite mutation. This marker survives
    // interruption; the committed DB version tells retries whether import finished.
    if (migrating)
      await this.atomicWrite(manifestPath, { ...expected, migration: 'json' });
    if (!exists) await writeFile(databasePath, '', { mode: 0o600, flag: 'wx' });
    await chmod(databasePath, 0o600);
    const db = (this.database = await openCallerDatabase(databasePath));
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;');
    const version = z
      .object({ user_version: z.number() })
      .parse(db.prepare('PRAGMA user_version').get()).user_version;
    if (version !== 4 && !(migrating && version === 0))
      throw new Error('caller SQLite schema is incompatible');
    if (version === 0) {
      // Validate every source before importing anything; never infer principals.
      const records = [];
      for (const name of names) {
        const value = JSON.parse(
          await readFile(join(this.directory, name), 'utf8'),
        );
        const legacy = LegacyScopeRecord.safeParse(value);
        let record;
        if (legacy.success) {
          record = { ...legacy.data, agentId: this.agentId, principalId: null };
        } else {
          const { version: _version, ...identity } =
            JsonScopeRecord.parse(value);
          record = identity;
        }
        records.push(this.validateRecord(record, name.slice(0, -5)));
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
          CREATE TABLE metadata (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            agentId TEXT NOT NULL, host TEXT NOT NULL, namespace TEXT NOT NULL);
          CREATE TABLE scopes (
            id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 64 AND id NOT GLOB '*[^a-f0-9]*'),
            kind TEXT NOT NULL CHECK (kind IN ('claude', 'codex')),
            namespace TEXT NOT NULL, agentId TEXT NOT NULL CHECK (length(agentId) > 0),
            principalId TEXT CHECK (principalId IS NULL OR length(principalId) > 0),
            UNIQUE (agentId, principalId, kind));
        `);
        db.prepare('INSERT INTO metadata VALUES (1, ?, ?, ?)').run(
          this.agentId,
          hostname(),
          this.namespace,
        );
        const insert = db.prepare(
          'INSERT INTO scopes (id, kind, namespace, agentId, principalId) VALUES (?, ?, ?, ?, ?)',
        );
        for (const r of records)
          insert.run(r.id, r.kind, r.namespace, r.agentId, r.principalId);
        db.exec('PRAGMA user_version = 4; COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    const metadata = z
      .object({
        agentId: z.literal(this.agentId),
        host: z.literal(hostname()),
        namespace: z.literal(this.namespace),
      })
      .strict();
    metadata.parse(
      db
        .prepare(
          'SELECT agentId, host, namespace FROM metadata WHERE singleton = 1',
        )
        .get(),
    );
    for (const row of db.prepare('SELECT * FROM scopes').all())
      this.validateRecord(row);
    // Additive v4 state: absence is deliberately not evidence of a completed
    // allocation. Older records can establish it from a validated container.
    db.exec('CREATE TABLE IF NOT EXISTS completed_allocations (id TEXT PRIMARY KEY NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS pending_reservations (id TEXT PRIMARY KEY NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS fixed_storage (id TEXT PRIMARY KEY NOT NULL, record TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS preparations (id TEXT PRIMARY KEY NOT NULL, version TEXT NOT NULL, ready INTEGER NOT NULL CHECK (ready IN (0,1)))');
    db.exec('CREATE TABLE IF NOT EXISTS storage_helpers (id TEXT PRIMARY KEY NOT NULL, record TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS runtime_lifecycle (id TEXT PRIMARY KEY NOT NULL, record TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS caller_contexts (scope TEXT NOT NULL, context TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0,1)), PRIMARY KEY (scope, context))');
    db.exec(`
      CREATE TABLE IF NOT EXISTS scope_activity (id TEXT PRIMARY KEY, used INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS scope_removals (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_resets (id TEXT PRIMARY KEY, receipt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scope_archives (id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_files (generation TEXT PRIMARY KEY, scope TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dormant_purges (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS workspace_restores (id TEXT PRIMARY KEY, receipt TEXT NOT NULL, contexts TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS caller_conversations (
        scope TEXT NOT NULL, context TEXT NOT NULL, layout TEXT NOT NULL, binding TEXT, restored INTEGER NOT NULL,
        PRIMARY KEY (scope, context));
      CREATE TABLE IF NOT EXISTS conversation_notices (
        scope TEXT NOT NULL, context TEXT NOT NULL, parent TEXT NOT NULL, receipt TEXT NOT NULL, workspace INTEGER NOT NULL,
        PRIMARY KEY (scope, context));
      CREATE TABLE IF NOT EXISTS file_deliveries (id TEXT NOT NULL, execution TEXT NOT NULL, receipt TEXT PRIMARY KEY);
    `);
    if (!db.prepare('PRAGMA table_info(workspace_restores)').all().some(column => (column as { name: string }).name === 'contexts'))
      db.exec("ALTER TABLE workspace_restores ADD COLUMN contexts TEXT NOT NULL DEFAULT '[]'");
    for (const row of db.prepare('SELECT scope, context FROM caller_contexts').all()) {
      const value = z.object({ scope: z.string().regex(/^[a-f0-9]{64}$/), context: z.string().regex(/^[a-f0-9]{64}$/) }).parse(row);
      this.validateRecord(db.prepare('SELECT * FROM scopes WHERE id = ?').get(value.scope), value.scope);
    }
    if (migrating) await this.atomicWrite(manifestPath, expected);
    // Legacy JSON files remain as an inert migration backup, never read again.
  }
  // Older daemons cannot honor a removal journal, delivery hold or activity clock.
  async enableRetentionTracking(): Promise<void> {
    if (this.manifestVersion < 9) {
      // An earlier binary could have used the scope without updating our clock.
      this.db().prepare('UPDATE scope_activity SET used = ?').run(Date.now());
      await this.advanceManifest(9);
    }
    this.db().prepare('INSERT OR IGNORE INTO scope_activity SELECT id, ? FROM scopes').run(Date.now());
  }
  lastUsed(id: string): number | null {
    const row = this.db().prepare('SELECT used FROM scope_activity WHERE id = ?').get(id);
    return row ? z.object({ used: z.number().int().nonnegative() }).parse(row).used : null;
  }
  touch(id: string): void {
    this.db().prepare('UPDATE scope_activity SET used = ? WHERE id = ?').run(Date.now(), id);
  }
  removable(id: string): boolean {
    return !!this.db().prepare(`SELECT id FROM completed_allocations WHERE id = ?
      AND id NOT IN (SELECT id FROM pending_reservations)
      AND id NOT IN (SELECT id FROM preparations WHERE ready = 0)
      AND id NOT IN (SELECT scope FROM caller_contexts WHERE ready = 0)
      AND id NOT IN (SELECT id FROM storage_helpers)
      AND id NOT IN (SELECT id FROM scope_removals)
      AND id NOT IN (SELECT id FROM file_deliveries)`).get(id);
  }
  hasUndeliveredFiles(id: string): boolean {
    return !!this.db().prepare('SELECT id FROM file_deliveries WHERE id = ? LIMIT 1').get(id);
  }
  archive(id: string): CallerArchive | undefined {
    const row = this.db().prepare('SELECT record FROM scope_archives WHERE id=?').get(id);
    if (!row) return;
    const a = Archive.parse(JSON.parse(z.object({ record: z.string() }).parse(row).record));
    if (a.id !== id || a.namespace !== this.namespace || scopeDigest(this.agentId, a.principalId) !== id)
      throw new Error('archive identity mismatch');
    return a;
  }
  archives(): CallerArchive[] {
    return this.db().prepare('SELECT id FROM scope_archives ORDER BY id').all()
      .map(row => this.archive(z.object({ id: z.string() }).parse(row).id)!);
  }
  async configureConversations(enabled: boolean, layout: 'shared' | 'context') {
    if (enabled) {
      await this.advanceManifest(11);
      this.db().prepare('DELETE FROM caller_conversations WHERE layout <> ?').run(layout);
    } else {
      this.db().exec('DELETE FROM caller_conversations');
    }
  }
  private bindings(id: string) {
    return this.db().prepare('SELECT context, layout, binding FROM caller_conversations WHERE scope=?').all(id)
      .map(row => {
        const value = z.object({ context: contextKey, layout: z.enum(['shared','context']), binding: z.string().nullable() }).parse(row);
        return { ...value, binding: value.binding === null ? null : Binding.nullable().catch(null).parse(JSON.parse(value.binding)) };
      });
  }
  restoredConversation(id: string, context: string, layout: string) {
    const row = this.db().prepare('SELECT binding FROM caller_conversations WHERE scope=? AND context=? AND layout=? AND restored=1')
      .get(id, context, layout) as { binding: string | null } | undefined;
    if (row?.binding) return Binding.nullable().catch(null).parse(JSON.parse(row.binding)) ?? undefined;
  }
  claimConversationNotice(id: string, context: string, separateWorkspace: boolean, restoredBinding: boolean) {
    const archive = this.restoreReceipt(id, separateWorkspace ? context : undefined, context);
    const workspaceReset = this.workspaceReset(id);
    if (!archive && !restoredBinding && !workspaceReset) return;
    // Take a snapshot for this execution before entering the native handshake.
    // An ACK for a preceding or sibling turn can retire the scope-wide notice,
    // but cannot consume this turn's as-yet unknown conversation outcome.
    const receipt = randomUUID();
    if (archive || restoredBinding) {
      const parent = this.restoreReceipt(id)?.receipt ?? randomUUID();
      const workspaceRestored = archive?.workspaceRestored ?? true;
      this.db().prepare('INSERT OR REPLACE INTO conversation_notices VALUES (?,?,?,?,?)')
        .run(id, context, parent, receipt, Number(workspaceRestored));
      return { archive: { receipt, workspaceRestored }, workspaceReset, receipt };
    }
    this.db().prepare('UPDATE workspace_resets SET receipt=? WHERE id=?').run(receipt, id);
    return { archive: undefined, workspaceReset, receipt };
  }
  setConversation(id: string, context: string, layout: string, binding?: z.infer<typeof Binding>) {
    this.db().prepare('INSERT OR REPLACE INTO caller_conversations VALUES (?,?,?,?,0)')
      .run(id, context, layout, binding ? JSON.stringify(Binding.parse(binding)) : null);
  }
  resetConversations(id: string) {
    // Preserve known contexts for their next reset notice while invalidating
    // both live checkpoints and restored bindings before explicit recreation.
    this.db().prepare('UPDATE caller_conversations SET binding=NULL, restored=0 WHERE scope=?').run(id);
  }
  conversationContexts(id: string): string[] {
    return this.db().prepare('SELECT context FROM caller_conversations WHERE scope=?').all(id)
      .map(row => z.object({ context: contextKey }).parse(row).context);
  }
  async trackArchiveFile(generation: string, scope: string) {
    await this.advanceManifest(10);
    this.db().prepare('INSERT INTO archive_files VALUES (?,?)').run(z.string().uuid().parse(generation), scope);
  }
  archiveFiles(id?: string): string[] {
    return this.db().prepare(`SELECT generation FROM archive_files WHERE scope NOT IN (SELECT id FROM storage_helpers)
      AND (? IS NULL OR scope=?)`).all(id ?? null, id ?? null)
      .map(row => z.object({ generation: z.string().uuid() }).parse(row).generation);
  }
  forgetArchiveFile(generation: string) {
    this.db().prepare('DELETE FROM archive_files WHERE generation=?').run(generation);
  }
  async commitArchive(archive: CallerArchive, reason: Exclude<RemovalReason, 'operator'>, signal?: AbortSignal) {
    await this.advanceManifest(11);
    signal?.throwIfAborted();
    const db = this.db();
    const scope = this.validateRecord(db.prepare('SELECT * FROM scopes WHERE id=?').get(archive.id), archive.id);
    if (!this.removable(scope.id) || archive.namespace !== scope.namespace ||
        archive.principalId !== scope.principalId || archive.kind !== scope.kind) throw new Error('scope changed during backup');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO scope_archives VALUES (?,?)').run(scope.id, JSON.stringify(Archive.parse({ ...archive, conversations: this.bindings(scope.id) })));
      db.prepare('INSERT INTO scope_removals VALUES (?,?)').run(scope.id, reason);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  discardArchive(id: string) {
    this.db().prepare('DELETE FROM scope_archives WHERE id=?').run(id);
  }
  dormantPurges(): string[] {
    return this.db().prepare('SELECT id FROM dormant_purges').all().map(row =>
      z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }).parse(row).id);
  }
  purgePending(id: string) { return !!this.db().prepare('SELECT id FROM dormant_purges WHERE id=?').get(id); }
  finishDormantPurge(id: string) { this.db().prepare('DELETE FROM dormant_purges WHERE id=?').run(id); }
  hasArchiveData(id: string) { return !!this.archive(id) || this.archiveFiles(id).length > 0 || this.purgePending(id); }
  retireDormantArchive(id: string) {
    const db = this.db();
    if (db.prepare('SELECT id FROM scopes WHERE id=?').get(id) || !this.hasArchiveData(id))
      throw new Error('no dormant archive to remove');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT OR IGNORE INTO dormant_purges VALUES (?)').run(id);
      db.prepare('INSERT OR REPLACE INTO workspace_resets VALUES (?,?)').run(id, randomUUID());
      this.discardArchive(id);
      db.prepare('DELETE FROM preparations WHERE id=?').run(id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  expireArchive(id: string, now: number) {
    const a = this.archive(id);
    if (a && a.expires <= now && !this.db().prepare('SELECT id FROM scopes WHERE id=?').get(id)) {
      // Admission can already be inside reserve's transaction.
      const db = this.db();
      db.exec('SAVEPOINT expire_archive');
      try {
        db.prepare('INSERT OR REPLACE INTO workspace_resets VALUES (?,?)').run(id, randomUUID());
        this.discardArchive(id);
        db.exec('RELEASE expire_archive');
      } catch (error) { db.exec('ROLLBACK TO expire_archive; RELEASE expire_archive'); throw error; }
    }
  }
  completeRestore(archive: CallerArchive, layout: 'shared' | 'context' = archive.contexts.length ? 'context' : 'shared') {
    const db = this.db();
    if (this.archive(archive.id)?.generation !== archive.generation) throw new Error('restore generation changed');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of archive.contexts)
        db.prepare('INSERT INTO caller_contexts VALUES (?,?,1)').run(archive.id, key);
      db.prepare('INSERT INTO completed_allocations VALUES (?)').run(archive.id);
      if (archive.preparation)
        db.prepare('INSERT OR IGNORE INTO preparations VALUES (?,?,1)').run(archive.id, archive.preparation);
      // A previous permanent deletion can still need delivery. One fresh
      // receipt acknowledges the combined notice; an old ACK cannot erase it.
      const receipt = randomUUID();
      db.prepare('UPDATE workspace_resets SET receipt=? WHERE id=?').run(receipt, archive.id);
      db.prepare('INSERT OR REPLACE INTO workspace_restores (id,receipt,contexts) VALUES (?,?,?)')
        .run(archive.id, receipt, JSON.stringify(archive.contexts));
      const conversations = (archive.conversations ?? []).filter(c => c.layout === layout);
      for (const {context, binding} of conversations) {
        db.prepare('INSERT INTO caller_conversations VALUES (?,?,?,?,1)')
          .run(archive.id, context, layout, binding ? JSON.stringify(binding) : null);
      }
      const workspaces = new Set(archive.contexts);
      const contexts = new Set([...workspaces, ...conversations.map(c => c.context)]);
      for (const context of contexts)
        db.prepare('INSERT INTO conversation_notices VALUES (?,?,?,?,?)')
          .run(archive.id, context, receipt, randomUUID(), Number(workspaces.has(context)));
      this.discardArchive(archive.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  holdFileDelivery(id: string, execution: string): string {
    const receipt = randomUUID();
    this.db().prepare('INSERT INTO file_deliveries VALUES (?, ?, ?)').run(id, execution, receipt);
    return receipt;
  }
  confirmStoredOutput(id: string, execution: string, receipt: string): void {
    const db = this.db();
    db.exec('BEGIN IMMEDIATE');
    try {
      const item = db.prepare('SELECT parent FROM conversation_notices WHERE scope=? AND receipt=?').get(id, receipt) as { parent: string } | undefined;
      db.prepare('DELETE FROM conversation_notices WHERE scope=? AND receipt=?').run(id, receipt);
      db.prepare('DELETE FROM workspace_restores WHERE id = ? AND receipt = ?').run(id, item?.parent ?? receipt);
      db.prepare('DELETE FROM file_deliveries WHERE id = ? AND execution = ? AND receipt = ?').run(id, execution, receipt);
      db.prepare('DELETE FROM workspace_resets WHERE id = ? AND receipt = ?').run(id, item?.parent ?? receipt);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  removal(id: string): RemovalReason | undefined {
    const row = this.db().prepare('SELECT reason FROM scope_removals WHERE id = ?').get(id);
    return row ? z.object({ reason: RemovalReason }).parse(row).reason : undefined;
  }
  async beginRemoval(id: string, reason: RemovalReason): Promise<void> {
    this.validateRecord(this.db().prepare('SELECT * FROM scopes WHERE id = ?').get(id), id);
    await this.enableRetentionTracking();
    this.db().prepare('INSERT OR IGNORE INTO scope_removals VALUES (?, ?)').run(id, reason);
  }
  async beginOperatorPurge(id: string) {
    await this.beginRemoval(id, 'operator');
    this.db().prepare("UPDATE scope_removals SET reason='operator' WHERE id=?").run(id);
  }
  workspaceReset(id: string): boolean {
    return !!this.db().prepare('SELECT id FROM workspace_resets WHERE id = ?').get(id);
  }
  restoreReceipt(id: string, context?: string, conversation?: string) {
    if (conversation) {
      const row = this.db().prepare('SELECT receipt,workspace FROM conversation_notices WHERE scope=? AND context=?').get(id, conversation);
      if (row) {
        const item = z.object({ receipt: z.string().uuid(), workspace: z.number() }).parse(row);
        return { receipt: item.receipt, workspaceRestored: context === undefined || item.workspace === 1 };
      }
    }
    const row = this.db().prepare('SELECT receipt,contexts FROM workspace_restores WHERE id=?').get(id);
    if (!row) return;
    const value = z.object({ receipt: z.string().uuid(), contexts: z.string() }).parse(row);
    const contexts = z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(4096).parse(JSON.parse(value.contexts));
    return { receipt: value.receipt, workspaceRestored: context === undefined || contexts.includes(context) };
  }
  resetReceipt(id: string): string {
    return z.object({ receipt: z.string().uuid() }).parse(
      this.db().prepare('SELECT receipt FROM workspace_resets WHERE id = ?').get(id)).receipt;
  }
  private async atomicWrite(path: string, value: unknown): Promise<void> {
    const next = join(this.directory, `.record-${randomUUID()}`);
    try {
      const fd = await open(next, 'wx', 0o600);
      try { await fd.writeFile(JSON.stringify(value)); await fd.sync(); } finally { await fd.close(); }
      await rename(next, path);
      const dir = await open(this.directory, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    } finally {
      await rm(next, { force: true });
    }
  }
  private advanceManifest(version: number): Promise<void> {
    this.manifestVersion = Math.max(version, this.manifestVersion);
    // Live allocations can overlap. Serialize markers so an older storage
    // write cannot finish after a federated marker and downgrade the file.
    const write = this.manifestWriteTail.then(() => this.atomicWrite(
      join(this.directory, 'manifest.json'),
      { version: this.manifestVersion, agentId: this.agentId, host: hostname() },
    ));
    this.manifestWriteTail = write.catch(() => {});
    return write;
  }
  private async markFederated(principalId?: string): Promise<void> {
    if (!principalId || !parseFederatedPrincipal(principalId)) return;
    this.db();
    // Always persist before mutation, including retry after a failed write.
    await this.advanceManifest(7);
  }
  async reserve(id: string, kind: string, principalId?: string, requirePreflight = false): Promise<boolean> {
    if (!this.locked)
      throw new Error('caller state requires exclusive ownership');
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid scope ID');
    if (this.purgePending(id)) throw new Error('caller archive purge must finish first');
    if (
      principalId !== undefined &&
      (!principalId || scopeDigest(this.agentId, principalId) !== id)
    )
      throw new Error('caller state identity mismatch');
    await this.markFederated(principalId);
    const db = this.db();
    const record = this.validateRecord({
      id,
      kind,
      namespace: this.namespace,
      agentId: this.agentId,
      principalId: principalId ?? null,
    });
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = db.prepare('SELECT * FROM scopes WHERE id = ?').get(id);
      if (previous) {
        const stored = this.validateRecord(previous, id);
        if (
          stored.kind !== kind ||
          (stored.principalId !== null &&
            principalId !== undefined &&
            stored.principalId !== principalId)
        )
          throw new Error('caller state identity mismatch');
        if (stored.principalId === null && principalId !== undefined)
          db.prepare('UPDATE scopes SET principalId = ? WHERE id = ?').run(
            principalId,
            id,
          );
      } else {
        this.expireArchive(id, Date.now());
        db.prepare(
          'INSERT INTO scopes (id, kind, namespace, agentId, principalId) VALUES (?, ?, ?, ?, ?)',
        ).run(
          record.id,
          record.kind,
          record.namespace,
          record.agentId,
          record.principalId,
        );
        db.prepare('INSERT OR REPLACE INTO scope_activity VALUES (?, ?)').run(id, Date.now());
        if (requirePreflight) db.prepare('INSERT INTO pending_reservations (id) VALUES (?)').run(id);
      }
      db.exec('COMMIT');
      return !previous;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  async reservationPending(id: string): Promise<boolean> {
    return !!this.db().prepare('SELECT id FROM pending_reservations WHERE id = ?').get(id);
  }
  async confirmReservation(id: string): Promise<void> {
    this.db().prepare('DELETE FROM pending_reservations WHERE id = ?').run(id);
  }
  async allocationComplete(id: string): Promise<boolean> {
    return !!this.db().prepare('SELECT id FROM completed_allocations WHERE id = ?').get(id);
  }
  async markAllocationComplete(id: string): Promise<void> {
    this.validateRecord(this.db().prepare('SELECT * FROM scopes WHERE id = ?').get(id), id);
    this.db().prepare('INSERT OR IGNORE INTO completed_allocations (id) VALUES (?)').run(id);
  }
  async fixedStorage(id: string): Promise<string | undefined> {
    const row = this.db().prepare('SELECT record FROM fixed_storage WHERE id = ?').get(id);
    return row ? z.object({ record: z.string() }).parse(row).record : undefined;
  }
  async recordFixedStorage(id: string, record: string): Promise<void> {
    this.validateRecord(this.db().prepare('SELECT * FROM scopes WHERE id = ?').get(id), id);
    // Block pre-image clients before persisting references they cannot clean up.
    await this.advanceManifest(5);
    this.db().prepare('INSERT INTO fixed_storage (id, record) VALUES (?, ?)').run(id, record);
  }
  async contexts(id: string): Promise<string[]> {
    return this.db().prepare('SELECT context FROM caller_contexts WHERE scope = ? ORDER BY context').all(id)
      .map(row => z.object({ context: z.string().regex(/^[a-f0-9]{64}$/) }).parse(row).context);
  }
  async contextReady(id: string, context: string): Promise<boolean> {
    const row = this.db().prepare('SELECT ready FROM caller_contexts WHERE scope = ? AND context = ?').get(id, context);
    return row ? z.object({ ready: z.union([z.literal(0), z.literal(1)]) }).parse(row).ready === 1 : false;
  }
  async markContextReady(id: string, context: string): Promise<void> {
    this.db().prepare('UPDATE caller_contexts SET ready = 1 WHERE scope = ? AND context = ?').run(id, context);
  }
  async reserveContext(id: string, context: string, limit: number): Promise<void> {
    this.validateRecord(this.db().prepare('SELECT * FROM scopes WHERE id = ?').get(id), id);
    z.string().regex(/^[a-f0-9]{64}$/).parse(context);
    // Old clients cannot safely administer these additional containers/mounts.
    await this.advanceManifest(8);
    const contexts = this.db().prepare('SELECT context FROM caller_contexts WHERE scope = ?').all(id) as { context: string }[];
    if (contexts.some(row => row.context === context)) return;
    if (contexts.length >= limit) throw new CallerContextCapacityError();
    this.db().prepare('INSERT INTO caller_contexts (scope, context) VALUES (?, ?)').run(id, context);
  }
  async storageHelper(id: string): Promise<string | undefined> {
    const row = this.db().prepare('SELECT record FROM storage_helpers WHERE id = ?').get(id);
    return row ? z.object({ record: z.string() }).parse(row).record : undefined;
  }
  async lifecycle(id: string): Promise<CallerRuntimeLifecycle> {
    const row = this.db().prepare('SELECT record FROM runtime_lifecycle WHERE id = ?').get(id);
    return row ? RuntimeLifecycle.parse(JSON.parse(z.object({ record: z.string() }).parse(row).record)) : {};
  }
  async recordLifecycle(id: string, update: CallerRuntimeLifecycle): Promise<void> {
    this.validateRecord(this.db().prepare('SELECT * FROM scopes WHERE id = ?').get(id), id);
    const record = RuntimeLifecycle.parse({ ...await this.lifecycle(id), ...update });
    this.db().prepare('INSERT INTO runtime_lifecycle (id, record) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record')
      .run(id, JSON.stringify(record));
  }
  async recordStorageHelper(id: string, record: string): Promise<void> {
    this.validateRecord(this.db().prepare('SELECT * FROM scopes WHERE id = ?').get(id), id);
    this.db().prepare('INSERT INTO storage_helpers (id, record) VALUES (?, ?)').run(id, record);
  }
  async clearStorageHelper(id: string): Promise<void> {
    this.db().prepare('DELETE FROM storage_helpers WHERE id = ?').run(id);
  }
  async preparations(): Promise<Array<{ id: string; version: string; ready: boolean }>> {
    const rows = this.db().prepare('SELECT id FROM preparations ORDER BY id').all();
    return Promise.all(rows.map(async row => {
      const { id } = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }).parse(row);
      return { id, ...(await this.preparation(id))! };
    }));
  }
  async cancelUnallocatedPreparation(id: string): Promise<void> {
    if (this.db().prepare('SELECT id FROM scopes WHERE id = ?').get(id)) throw new Error('allocated scope requires container remove');
    if (!(await this.preparation(id))) throw new Error('unknown caller preparation');
    this.db().prepare('DELETE FROM preparations WHERE id = ?').run(id);
  }
  async preparation(id: string): Promise<{ version: string; ready: boolean } | undefined> {
    const row = this.db().prepare('SELECT version, ready FROM preparations WHERE id = ?').get(id);
    if (!row) return undefined;
    const value = z.object({ version: z.string().min(1).max(128), ready: z.union([z.literal(0), z.literal(1)]) }).parse(row);
    return { version: value.version, ready: value.ready === 1 };
  }
  async setPrincipalPreparation(principalId: string, version: string): Promise<string> {
    if (!principalId.trim() || principalId.length > 512) throw new Error('invalid principal ID');
    await this.markFederated(principalId);
    const id = scopeDigest(this.agentId, principalId);
    await this.writePreparation(id, version, false);
    return id;
  }
  async setPreparation(id: string, version: string, ready: boolean): Promise<void> {
    this.validateRecord(this.db().prepare('SELECT * FROM scopes WHERE id = ?').get(id), id);
    await this.writePreparation(id, version, ready);
  }
  private async writePreparation(id: string, version: string, ready: boolean): Promise<void> {
    z.string().min(1).max(128).parse(version);
    this.db();
    // Older binaries must not bypass the readiness gate on restart.
    await this.advanceManifest(6);
    this.db().prepare('INSERT INTO preparations (id, version, ready) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version, ready = excluded.ready').run(id, version, ready ? 1 : 0);
  }
  async forget(id: string, preservePreparation = false): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid scope ID');
    if (await this.storageHelper(id)) throw new Error('storage helper termination must be confirmed before forgetting scope');
    // A crash before commit can retry unlink; after commit the slot is free.
    await rm(join(this.directory, `${id}.json`), { force: true });
    const db = this.db();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT OR REPLACE INTO workspace_resets SELECT id, ? FROM scope_removals
        WHERE id = ? AND id NOT IN (SELECT id FROM scope_archives)`).run(randomUUID(), id);
      db.prepare('DELETE FROM workspace_restores WHERE id=?').run(id);
      db.prepare('DELETE FROM caller_conversations WHERE scope=?').run(id);
      db.prepare('DELETE FROM conversation_notices WHERE scope=?').run(id);
      db.prepare('DELETE FROM scope_removals WHERE id = ?').run(id);
      db.prepare('DELETE FROM scope_activity WHERE id = ?').run(id);
      db.prepare('DELETE FROM file_deliveries WHERE id = ?').run(id);
      if (!preservePreparation) db.prepare('DELETE FROM preparations WHERE id = ?').run(id);
      db.prepare('DELETE FROM caller_contexts WHERE scope = ?').run(id);
      db.prepare('DELETE FROM fixed_storage WHERE id = ?').run(id);
      db.prepare('DELETE FROM completed_allocations WHERE id = ?').run(id);
      db.prepare('DELETE FROM pending_reservations WHERE id = ?').run(id);
      db.prepare('DELETE FROM runtime_lifecycle WHERE id = ?').run(id);
      db.prepare('DELETE FROM scopes WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
}
