// Out-of-heap storage for inline file-artifact bytes (issue #640 / #641 —
// bridge OOM under concurrent attachments).
//
// Inline file artifacts travel as Base64 and, kept in the in-memory task object
// and in the `task_json` JSONB column for a task's whole lifetime, N concurrent
// attachment-bearing tasks pin N full copies on the V8 heap at once — enough of
// them abort the process. This module moves the *bytes* out of both places: the
// executor streams each file part's bytes into `infra.a2a_task_artifacts` as the
// frame arrives and keeps only a lightweight REFERENCE (id + name + media type,
// no Base64) in memory and in `task_json`. Reads rehydrate the bytes back,
// per task, so the external A2A wire contract is unchanged (callers still get
// inline bytes). Process memory then holds only the bytes in transit (the
// current frame), not every in-flight task's full artifact set.
//
// Text and data parts stay inline — only file-part bytes are offloaded.

import { logEvent } from './log.js';
import type { Artifact, Task } from '@a2x/sdk';
import type { SqlExecutor } from './db.js';

// Marks a file part whose bytes live in infra.a2a_task_artifacts instead of
// inline. The value is the part's blob index within its artifact (unique per
// (task_id, artifact_id), assigned at offload time and stable across appends).
// A `_`-prefixed key so stripInternalMetadata-style scrubbers and the existing
// part mappers leave it opaque; it never crosses the wire — reads replace it
// with the real `raw` bytes before any response mapper sees the part.
export const ARTIFACT_BLOB_REF_KEY = '_offloadedBlobIndex';

// Carries a file part's bytes as an OFF-HEAP Buffer instead of a V8-heap Base64
// string. The executor converts each inbound frame's file bytes to this the
// instant they are enqueued (bufferizeArtifactFrame, below), so a burst of
// attachment frames waiting to be offloaded sits in external memory rather than
// piling Base64 strings into the old-space the heap limit governs. The bytes
// move to the blob table and out of memory altogether once persisted.
export const ARTIFACT_RAW_BUFFER_KEY = '_rawBuffer';

type AnyPart = Record<string, unknown>;

// A flat A2X file part's inline bytes, as a Base64 string (`raw`) or an off-heap
// Buffer (`_rawBuffer`). Returns the Base64 for persistence either way.
function inlineFileBytesBase64(part: AnyPart): string | undefined {
  if (typeof part.raw === 'string') return part.raw;
  const buf = part[ARTIFACT_RAW_BUFFER_KEY];
  if (Buffer.isBuffer(buf)) return buf.toString('base64');
  return undefined;
}

// Move an artifact frame's inline file bytes off the V8 heap: each file part's
// Base64 `raw` string is decoded into an external Buffer under _rawBuffer and
// the string dropped. Synchronous and called at enqueue time so the Base64 the
// producer handed us becomes garbage immediately instead of accumulating in a
// queue. Text/data parts are untouched.
export function bufferizeArtifactFrame(artifact: Artifact): Artifact {
  const parts = artifact.parts as unknown as AnyPart[];
  let changed = false;
  const out = parts.map((part) => {
    if (typeof part.raw !== 'string') return part;
    changed = true;
    const { raw, ...rest } = part;
    return { ...rest, [ARTIFACT_RAW_BUFFER_KEY]: Buffer.from(raw, 'base64') };
  });
  return changed ? { ...artifact, parts: out as unknown as Artifact['parts'] } : artifact;
}

// Reverse of bufferizeArtifactFrame: re-materialize inline Base64 `raw` from any
// _rawBuffer parts, for the streaming yield (the SSE consumer needs the bytes on
// the wire) and for the inline fallback when an offload write fails. Per-frame
// and transient — never held for the task's lifetime.
export function inlineArtifactFrame(artifact: Artifact): Artifact {
  const parts = artifact.parts as unknown as AnyPart[];
  let changed = false;
  const out = parts.map((part) => {
    const buf = part[ARTIFACT_RAW_BUFFER_KEY];
    if (!Buffer.isBuffer(buf)) return part;
    changed = true;
    const { [ARTIFACT_RAW_BUFFER_KEY]: _b, ...rest } = part;
    void _b;
    return { ...rest, raw: buf.toString('base64') };
  });
  return changed ? { ...artifact, parts: out as unknown as Artifact['parts'] } : artifact;
}

function blobRefIndex(part: AnyPart): number | undefined {
  const v = part[ARTIFACT_BLOB_REF_KEY];
  return typeof v === 'number' ? v : undefined;
}

// Approximate heap cost of offloading one frame: the Base64 length of each
// inline file part (its `raw` string, or ~4/3 of its off-heap Buffer once
// re-encoded for the write). This is what the in-transit gate charges, since the
// Buffer bytes themselves live off-heap and the transient re-encode is the heap
// pressure a concurrent write burst creates.
export function offloadFrameBytes(artifact: Artifact): number {
  let total = 0;
  for (const part of artifact.parts as unknown as AnyPart[]) {
    if (typeof part.raw === 'string') total += part.raw.length;
    else {
      const buf = part[ARTIFACT_RAW_BUFFER_KEY];
      if (Buffer.isBuffer(buf)) total += Math.ceil((buf.length * 4) / 3);
    }
  }
  return total;
}

// Does this artifact set hold any offloaded-blob references? Cheap pre-check so
// the common no-file read path never touches the blob table.
// Ids of the artifacts that have at least one offloaded part.
export function blobRefArtifactIds(artifacts: Artifact[] | undefined): string[] {
  const ids = new Set<string>();
  for (const artifact of artifacts ?? []) {
    if ((artifact.parts as unknown as AnyPart[]).some((part) => blobRefIndex(part) !== undefined)) {
      ids.add(artifact.artifactId);
    }
  }
  return [...ids];
}

export function hasBlobRefs(artifacts: Artifact[] | undefined): boolean {
  if (!artifacts) return false;
  for (const artifact of artifacts) {
    for (const part of artifact.parts as unknown as AnyPart[]) {
      if (blobRefIndex(part) !== undefined) return true;
    }
  }
  return false;
}

export interface OffloadResult {
  // The artifact with its inline file bytes replaced by references.
  artifact: Artifact;
  // The next free blob index for this artifact id (monotonic across appends).
  nextIndex: number;
  // Total Base64 bytes moved out of the heap by this call.
  movedBytes: number;
}

// Persist every inline file part's bytes of one artifact frame into the blob
// table and return the artifact with those parts turned into references.
// `startIndex` is the next free blob index for this (taskId, artifactId); the
// caller keeps a per-artifact counter so appended frames never collide. The
// Base64 the frame already carries is stored verbatim in the TEXT `payload`
// column (see the table definition) — not decoded to BYTEA, which the
// postgres.js text protocol would hex-double on the heap per write.
//
// `statementTimeoutMs` (when > 0) runs the frame's inserts inside a transaction
// with `SET LOCAL statement_timeout`, so a stuck/stalled Postgres surfaces as a
// query error instead of pinning the caller's gate indefinitely — the caller
// turns that error into a task failure rather than retaining bytes inline
// (issue #640).
export async function offloadArtifactFrame(
  sql: SqlExecutor,
  taskId: string,
  artifact: Artifact,
  startIndex: number,
  statementTimeoutMs = 0,
): Promise<OffloadResult> {
  const parts = artifact.parts as unknown as AnyPart[];
  const fileParts = parts.filter((part) => inlineFileBytesBase64(part) !== undefined);
  if (fileParts.length === 0) {
    return { artifact, nextIndex: startIndex, movedBytes: 0 };
  }

  const runInserts = async (exec: SqlExecutor): Promise<{ outParts: AnyPart[]; nextIndex: number; movedBytes: number }> => {
    let index = startIndex;
    let movedBytes = 0;
    const outParts: AnyPart[] = [];
    for (const part of parts) {
      const raw = inlineFileBytesBase64(part);
      if (raw === undefined) {
        outParts.push(part);
        continue;
      }
      const partIndex = index++;
      // Store the Base64 (TEXT), not BYTEA: a BYTEA parameter is hex-encoded
      // into a doubled string on the heap per write, which is the pressure we
      // are removing. The re-encode from the off-heap Buffer is transient and
      // bounded by the in-transit gate the caller holds around this write.
      movedBytes += raw.length;
      const filename = typeof part.filename === 'string' ? part.filename : null;
      const mediaType = typeof part.mediaType === 'string' ? part.mediaType : null;
      await exec`
        INSERT INTO infra.a2a_task_artifacts
          (task_id, artifact_id, part_index, payload, media_type, filename)
        VALUES (${taskId}, ${artifact.artifactId}, ${partIndex}, ${raw}, ${mediaType}, ${filename})
        ON CONFLICT (task_id, artifact_id, part_index) DO UPDATE
          SET payload = EXCLUDED.payload, media_type = EXCLUDED.media_type, filename = EXCLUDED.filename
      `;
      // Reference form: keep the descriptive fields (small) inline, drop the
      // bytes (string or Buffer), and record the blob index so reads find them.
      const { raw: _raw, [ARTIFACT_RAW_BUFFER_KEY]: _buf, ...rest } = part;
      void _raw; void _buf;
      outParts.push({ ...rest, [ARTIFACT_BLOB_REF_KEY]: partIndex });
    }
    return { outParts, nextIndex: index, movedBytes };
  };

  const { outParts, nextIndex, movedBytes } = statementTimeoutMs > 0
    ? await (sql as import('postgres').Sql).begin(async (tx) => {
        // Number-coerced, so no injection surface; a GUC can't be bound.
        await tx.unsafe(`SET LOCAL statement_timeout = ${Math.floor(statementTimeoutMs)}`);
        return runInserts(tx as unknown as SqlExecutor);
      }) as { outParts: AnyPart[]; nextIndex: number; movedBytes: number }
    : await runInserts(sql);

  return {
    artifact: { ...artifact, parts: outParts as unknown as Artifact['parts'] },
    nextIndex,
    movedBytes,
  };
}

// Rehydrate a task read from the store: replace every offloaded-blob reference
// in its artifacts with the inline `raw` bytes from the blob table, so callers
// receive the file exactly as it was sent. A no-op (no query) for tasks with no
// references — legacy inline-byte rows and file-less tasks are untouched.
export async function rehydrateTaskArtifacts(sql: SqlExecutor, task: Task): Promise<Task> {
  if (!hasBlobRefs(task.artifacts)) return task;
  // Only the artifacts the task still references: rows left behind by an
  // earlier or abandoned execution of the same task id must not be loaded.
  const rows = await sql<{ artifact_id: string; part_index: number; payload: string }[]>`
    SELECT artifact_id, part_index, payload
    FROM infra.a2a_task_artifacts
    WHERE task_id = ${task.id} AND artifact_id = ANY(${blobRefArtifactIds(task.artifacts)})
  `;
  const byKey = new Map<string, string>();
  for (const row of rows) byKey.set(`${row.artifact_id}:${row.part_index}`, row.payload);
  const artifacts = task.artifacts!.map((artifact) => ({
    ...artifact,
    parts: (artifact.parts as unknown as AnyPart[]).map((part) => {
      const idx = blobRefIndex(part);
      if (idx === undefined) return part;
      const { [ARTIFACT_BLOB_REF_KEY]: _ref, ...rest } = part;
      void _ref;
      // payload is already Base64, so it maps straight back to `raw`. A missing
      // row means the blob was pruned (its task is gone) or never committed:
      // emit an empty file rather than a dangling marker so the part still maps
      // to the wire cleanly.
      const payload = byKey.get(`${artifact.artifactId}:${idx}`);
      if (payload === undefined) {
        // The part is still returned (empty) so the response stays well formed,
        // but the loss must not be silent.
        logEvent('artifact_blob_missing', { taskId: task.id, artifactId: artifact.artifactId, partIndex: idx });
      }
      return { ...rest, raw: payload ?? '' };
    }) as unknown as Artifact['parts'],
  }));
  return { ...task, artifacts };
}

// Remove every blob row for a task. Task deletion/retention already cascades
// through the FK, so this is for callers that drop a task's bytes without
// deleting its row (e.g. re-persisting a smaller artifact set).
export async function deleteTaskArtifactBlobs(sql: SqlExecutor, taskId: string): Promise<void> {
  await sql`DELETE FROM infra.a2a_task_artifacts WHERE task_id = ${taskId}`;
}
