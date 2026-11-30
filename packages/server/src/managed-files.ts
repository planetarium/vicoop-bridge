import { randomUUID } from 'node:crypto';
import { AttachmentStore } from './attachment-store.js';
import { MANAGED_FILE_PREFIX, type UploadDescriptor } from '@vicoop-bridge/protocol';
import type { Sql, SqlExecutor } from './db.js';
import type { TaskBinding, ClientConnection } from './registry.js';

export const attachmentLifetime = { upload: 300, download: 300, unclaimed: 3600, retained: 30 * 86400 };
export const attachmentQuota = { files: 256, bytes: 256 * 1024 * 1024 };

export interface AttachmentScope {
  agent: string;
  registration: string;
  caller: string;
}

export function attachmentScope(conn: ClientConnection, identity: Pick<TaskBinding,
  'principalId' | 'actorId' | 'authorizationKey' | 'authorizationProfile'>): AttachmentScope {
  return {
    agent: conn.agentId,
    registration: JSON.stringify([conn.clientId, conn.ownerRevision]),
    caller: JSON.stringify([identity.principalId, identity.actorId, identity.authorizationKey, identity.authorizationProfile]),
  };
}

export function attachmentId(uri: string): string | undefined {
  if (!uri.startsWith(MANAGED_FILE_PREFIX)) return undefined;
  const id = uri.slice(MANAGED_FILE_PREFIX.length);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new AttachmentError();
  return id;
}

export class AttachmentError extends Error {
  constructor(message = 'Attachment is unavailable in this scope') { super(message); }
}

export class ManagedFiles {
  constructor(private db: Sql, private store: AttachmentStore) {}

  async reserve(scope: AttachmentScope, file: UploadDescriptor, output?: { task: string; execution: string }) {
    const id = randomUUID();
    await this.db.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([scope.agent, scope.caller])}, 0))`;
      const [usage] = await tx`SELECT count(*) AS files, coalesce(sum(size_bytes), 0) AS bytes
        FROM bridge_private.attachments WHERE agent=${scope.agent} AND caller_scope=${scope.caller}`;
      if (Number(usage!.files) >= attachmentQuota.files || Number(usage!.bytes) + file.size > attachmentQuota.bytes)
        throw new AttachmentError('Attachment quota exceeded');
      await tx`INSERT INTO bridge_private.attachments
        (id,agent,registration,caller_scope,task_id,execution_id,size_bytes,media_type,sha256,expires_at)
        VALUES (${id},${scope.agent},${scope.registration},${scope.caller},${output?.task ?? null},
          ${output?.execution ?? null},${file.size},${file.mediaType},${file.sha256},
          now() + ${attachmentLifetime.unclaimed} * interval '1 second')`;
    });
    return { id, ...this.store.upload(id, file, attachmentLifetime.upload) };
  }

  // A confirmed input can be retried within its original task. Serialize its
  // first claim so concurrent sends cannot both acquire the same reservation.
  async claimInputs(ids: string[], scope: AttachmentScope, task: string) {
    return this.db.begin(async tx => {
      const urls = new Map<string, string>();
      // The same caller may submit overlapping sets concurrently. Acquire row
      // locks in stable order and commit all input claims together.
      for (const id of [...new Set(ids)].sort()) {
        await this.confirm(id, scope, task, undefined, tx);
        urls.set(id, this.signDownload(id));
      }
      return urls;
    });
  }

  async confirm(id: string, scope: AttachmentScope, task: string, execution?: string, db: SqlExecutor = this.db) {
    const match = db`id=${id} AND agent=${scope.agent} AND registration=${scope.registration}
      AND caller_scope=${scope.caller} AND (task_id IS NULL OR task_id=${task})
      AND execution_id IS NOT DISTINCT FROM ${execution ?? null} AND expires_at > clock_timestamp()`;
    const [row] = await db`SELECT size_bytes, sha256, confirmed FROM bridge_private.attachments WHERE ${match}`;
    if (!row) throw new AttachmentError();
    if (row.confirmed) return;
    const matches = await this.store.matches(id, Number(row.size_bytes), row.sha256).catch(() => false);
    if (!matches) throw new AttachmentError();
    const updated = await db`UPDATE bridge_private.attachments SET confirmed=true, task_id=${task},
      expires_at=now() + ${attachmentLifetime.retained} * interval '1 second' WHERE ${match} RETURNING id`;
    if (!updated.length) throw new AttachmentError();
  }

  async download(id: string, scope: AttachmentScope, task: string) {
    const [row] = await this.db`SELECT 1 FROM bridge_private.attachments WHERE id=${id}
      AND agent=${scope.agent} AND registration=${scope.registration} AND caller_scope=${scope.caller}
      AND task_id=${task} AND confirmed AND expires_at > now()`;
    if (!row) return undefined;
    return this.signDownload(id);
  }

  private signDownload(id: string) {
    return this.store.download(id, attachmentLifetime.download);
  }

  async sweep() {
    // Leave the row charged to its owner until object deletion succeeds.
    let after: string | null = null;
    let failures = 0;
    for (;;) {
      const expired: { id: string }[] = await this.db`SELECT id FROM bridge_private.attachments
        WHERE expires_at <= now() AND (${after}::uuid IS NULL OR id > ${after}::uuid) ORDER BY id LIMIT 256`;
      for (const row of expired) {
        try {
          await this.db.begin(async tx => {
            const [locked] = await tx`SELECT id FROM bridge_private.attachments WHERE id=${row.id}
              AND expires_at <= now() FOR UPDATE SKIP LOCKED`;
            if (!locked) return;
            await this.store.remove(row.id);
            await tx`DELETE FROM bridge_private.attachments WHERE id=${row.id}`;
          });
        } catch { failures++; }
      }
      if (expired.length < 256) break;
      after = expired[expired.length - 1]!.id;
    }
    if (failures) throw new Error(`Failed to remove ${failures} expired attachments`);
  }
}

export function configuredManagedFiles(db: Sql, env = process.env) {
  const store = AttachmentStore.configured(env);
  return store && new ManagedFiles(db, store);
}
