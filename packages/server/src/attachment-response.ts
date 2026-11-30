// Hydrate only Part URLs on the SDK's authorized response carriers. IDs and
// objects inside caller-controlled metadata, data parts and JSON-RPC ids are opaque.
import { MANAGED_FILE_PREFIX } from '@vicoop-bridge/protocol';
import { attachmentId, type AttachmentScope, type ManagedFiles } from './managed-files.js';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export async function attachmentResponse(value: unknown, files: ManagedFiles, scope: AttachmentScope): Promise<unknown> {
  if (!record(value)) return value;
  if ('jsonrpc' in value && 'result' in value)
    return { ...value, result: await attachmentResponse(value.result, files, scope) };
  if (Array.isArray(value.tasks))
    return { ...value, tasks: await Promise.all(value.tasks.map(task => attachmentResponse(task, files, scope))) };
  for (const key of ['task', 'artifactUpdate', 'statusUpdate'] as const) {
    if (record(value[key])) return { ...value, [key]: await attachmentResponse(value[key], files, scope) };
  }
  const task = typeof value.id === 'string' ? value.id : value.taskId;
  if (typeof task !== 'string') return value;
  const taskId = task;
  async function parts(carrier: unknown) {
    if (!record(carrier) || !Array.isArray(carrier.parts)) return carrier;
    const output = [];
    for (const part of carrier.parts) {
      const file = record(part) && record(part.file) ? part.file : undefined;
      const ref = file ? file.uri : record(part) ? part.url : undefined;
      if (typeof ref !== 'string' || !ref.startsWith(MANAGED_FILE_PREFIX)) {
        output.push(part);
        continue;
      }
      // A forged, unavailable or expired reference confers no read authority.
      let id: string | undefined;
      try { id = attachmentId(ref); } catch { /* malformed reference */ }
      const url = id && await files.download(id, scope, taskId);
      output.push(url ? (file ? { ...part, file: { ...file, uri: url } } : { ...part, url }) : part);
    }
    return { ...carrier, parts: output };
  }
  const result = { ...value };
  if (value.artifact) result.artifact = await parts(value.artifact);
  if (Array.isArray(value.artifacts)) result.artifacts = await Promise.all(value.artifacts.map(parts));
  if (Array.isArray(value.history)) result.history = await Promise.all(value.history.map(parts));
  if (record(value.status) && value.status.message)
    result.status = { ...value.status, message: await parts(value.status.message) };
  return result;
}

export async function renderAttachments(value: unknown, files: ManagedFiles, scope: AttachmentScope) {
  if (record(value) && Symbol.asyncIterator in value) {
    const events = value as unknown as AsyncIterable<unknown>;
    return (async function* () {
      for await (const event of events) yield await attachmentResponse(event, files, scope);
    })();
  }
  return attachmentResponse(value, files, scope);
}
