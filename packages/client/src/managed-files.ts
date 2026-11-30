import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { MANAGED_FILE_PREFIX, type DownFrame, type Part, type UpFrame } from '@vicoop-bridge/protocol';

type Request = Extract<UpFrame, { type: 'attachment.request' }>;
type Reply = Extract<DownFrame, { type: 'attachment.result' }>;
export type UploadFile = (bytes: Buffer, mediaType: string, signal?: AbortSignal) => Promise<string>;
export type ReadManagedInput = (index: number, signal: AbortSignal) => Promise<string>;
export const managedDelivery = new AsyncLocalStorage<{ readInput?: ReadManagedInput }>();

export class AttachmentRequests {
  private pending = new Map<string, (reply: Reply['result']) => void>();

  receive(frame: Reply) { this.pending.get(frame.requestId)?.(frame.result); }

  forExecution(task: string, executionId: string, signal: AbortSignal, send: (request: Request) => void) {
    const request = (operation: Request['operation'], deadline: AbortSignal) => {
      deadline.throwIfAborted();
      const requestId = randomUUID();
      return new Promise<NonNullable<Reply['result']>>((resolve, reject) => {
        const abort = () => finish(null);
        const finish = (result: Reply['result']) => {
          this.pending.delete(requestId);
          deadline.removeEventListener('abort', abort);
          if (result) resolve(result);
          else reject(new Error('Bridge attachment request failed'));
        };
        this.pending.set(requestId, finish);
        deadline.addEventListener('abort', abort, { once: true });
        try { send({ type: 'attachment.request', requestId, task, executionId, operation }); }
        catch { finish(null); }
      });
    };
    const readInput: ReadManagedInput = async (index, readSignal) => {
      const deadline = AbortSignal.any([signal, readSignal, AbortSignal.timeout(10_000)]);
      const { downloadUrl } = await request({ kind: 'readInput', index }, deadline);
      if (!downloadUrl) throw new Error('Missing attachment download target');
      return downloadUrl;
    };
    const upload: UploadFile = async (bytes, mediaType, fileSignal) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000), ...(fileSignal ? [fileSignal] : [])]);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const step = () => AbortSignal.any([deadline, AbortSignal.timeout(5_000)]);
      const { id, uploadUrl, headers } = await request({ kind: 'reserve', size: bytes.length, mediaType, sha256 }, step());
      if (!uploadUrl || !headers) throw new Error('Missing attachment upload target');
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(uploadUrl, { method: 'PUT', redirect: 'error', signal: deadline,
          headers, body: new Uint8Array(bytes) })
          .catch(() => undefined);
        await res?.body?.cancel();
        if (res?.ok || res?.status === 412) break;
        if (deadline.aborted || attempt === 1 || (res && res.status < 500)) throw new Error('Attachment upload rejected');
      }
      // Confirmation is idempotent. A lost reply retries the same object;
      // the replay journal publishes the original artifact only after success.
      for (let attempt = 0; ; attempt++) {
        try { await request({ kind: 'confirm', id }, step()); break; }
        catch {
          if (deadline.aborted || attempt === 2) throw new Error('Attachment confirmation failed');
          await delay(2000, undefined, { signal: deadline });
        }
      }
      return MANAGED_FILE_PREFIX + id;
    };
    return { readInput, upload };
  }
}

// Backends synchronously emit immutable Base64 strings after their bounded
// file read. Hold those local snapshots here until storage confirms each PUT.
// Only reference frames reach the replay journal. Keep artifact/chunk order.
export class AttachmentDelivery {
  private tail = Promise.resolve();
  private queuedBytes = 0;
  private queuedFrames = 0;
  private terminal = false;
  private failed = false;
  private uploads = new AbortController();

  constructor(private task: string, private upload: UploadFile, private forward: (frame: UpFrame) => void, private signal: AbortSignal) {}

  send(frame: UpFrame): void {
    if (this.terminal || this.failed) return;
    const parts = frame.type === 'task.artifact' ? frame.artifact.parts :
      frame.type === 'task.complete' || frame.type === 'task.status' ? frame.status.message?.parts : undefined;
    const needsUpload = parts?.some(p => p.kind === 'file' && p.file.bytes !== undefined);
    const terminal = frame.type === 'task.fail' || frame.type === 'task.complete';
    if (frame.type === 'task.fail' || (frame.type === 'task.complete' && frame.status.state === 'canceled')) {
      this.terminal = true;
      this.failed = true;
      this.uploads.abort();
      this.forward(frame);
      return;
    }
    if (!needsUpload && (!this.queuedFrames || (frame.type === 'task.status' && !frame.status.message))) {
      this.terminal = terminal;
      this.forward(frame);
      return;
    }
    const bytes = parts?.reduce((n, p) => n + (p.kind === 'file' ? p.file.bytes?.length ?? 0 : 0), 0) ?? 0;
    if (this.queuedFrames >= 128 || this.queuedBytes + bytes > 96 * 1024 * 1024) {
      this.fail();
      return;
    }
    this.terminal = terminal;
    this.queuedFrames++;
    this.queuedBytes += bytes;
    this.tail = this.tail.then(async () => {
      if (this.failed) return;
      if (!needsUpload || !parts) { this.forward(frame); return; }
      const refs: Part[] = [];
      for (const part of parts) {
        if (part.kind !== 'file' || part.file.bytes === undefined) { refs.push(part); continue; }
        const { bytes, ...file } = part.file;
        const uri = await this.upload(Buffer.from(bytes, 'base64'), file.mimeType ?? 'application/octet-stream', this.uploads.signal);
        refs.push({ kind: 'file', file: { ...file, uri } });
      }
      if (this.failed) return;
      if (frame.type === 'task.artifact') this.forward({ ...frame, artifact: { ...frame.artifact, parts: refs } });
      else if ((frame.type === 'task.complete' || frame.type === 'task.status') && frame.status.message) {
        this.forward({ ...frame, status: { ...frame.status, message: { ...frame.status.message, parts: refs } } });
      }
    }).catch(() => this.fail()).finally(() => {
      this.queuedBytes -= bytes;
      this.queuedFrames--;
    });
  }

  private fail() {
    if (this.failed) return;
    this.failed = true;
    this.uploads.abort();
    if (this.signal.aborted) {
      this.forward({ type: 'task.complete', taskId: this.task, status: { state: 'canceled' } });
      return;
    }
    this.forward({ type: 'task.fail', taskId: this.task,
      error: { code: 'attachment_delivery_failed', message: 'Could not deliver the queued attachment' } });
  }

  settle() { return this.tail; }
}
