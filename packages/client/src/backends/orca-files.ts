import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { MANAGED_FILES_EXTENSION, type AgentCard, type Part } from '@vicoop-bridge/protocol';
import type { TaskAssign } from '../backend.js';
import type { CallerDatabase } from '../caller-runtime-sqlite.js';
import { managedDelivery } from '../managed-files.js';
import { decodedBase64Size, fetchUriToBytes, INPUT_FILE_MAX_BYTES } from './fetch-uri-file.js';
import { inferMimeFromPath, readBoundedFileWithinRoots } from './file-attach.js';

const MAX_FILES = 4;
const MAX_TOTAL = INPUT_FILE_MAX_BYTES;

export function orcaFileCard(card: AgentCard): AgentCard {
  return {
    ...card,
    description:
      'Dedicated local Orca Bot chat. Text and files (up to four files totaling 5 MiB each way). Use inline bytes or bridge-managed attachments when advertised.',
    defaultInputModes: ['text/plain', '*/*'],
    defaultOutputModes: ['text/plain', '*/*'],
  };
}

export function validateOrcaParts(task: TaskAssign, enabled: boolean) {
  const extensions = [...(task.requestedExtensions ?? []), ...(task.message.extensions ?? [])];
  if (extensions.some((uri) => !enabled || uri !== MANAGED_FILES_EXTENSION))
    throw new Error('Unsupported Orca extension');
  const managed = new Set(task.managedInputIndices);
  if (managed.size !== (task.managedInputIndices?.length ?? 0))
    throw new Error('Invalid managed input');
  let count = 0,
    total = 0;
  for (const [index, part] of task.message.parts.entries()) {
    if (part.kind === 'text') continue;
    if (!enabled || part.kind !== 'file' || ++count > MAX_FILES)
      throw new Error('Unsupported Orca input');
    const { bytes, uri } = part.file;
    if (managed.delete(index)) {
      if (!uri || bytes !== undefined || !managedDelivery.getStore()?.readInput)
        throw new Error('Invalid managed input');
    } else {
      if (
        uri !== undefined ||
        !bytes ||
        (total += decodedBase64Size(bytes)) > MAX_TOTAL ||
        Buffer.from(bytes, 'base64').toString('base64') !== bytes
      )
        throw new Error('Invalid Orca file input');
    }
  }
  if (managed.size) throw new Error('Invalid managed input');
  return count;
}

type Input = { name: string; data: Buffer };

export async function orcaInputs(task: TaskAssign, text: string, signal: AbortSignal) {
  const inputs: Input[] = [];
  let total = 0;
  const hash = createHash('sha256').update(JSON.stringify(['local_files', text]));
  for (const [index, part] of task.message.parts.entries()) {
    if (part.kind !== 'file') continue;
    const { file } = part;
    // Never pass a caller path, signed URL or arbitrary filename to the bot.
    const ext = file.name?.match(/\.[a-zA-Z0-9]{1,12}$/)?.[0] ?? '.bin';
    const name = 'input-' + (inputs.length + 1) + ext;
    let bytes = file.bytes;
    if (bytes === undefined) {
      try {
        const url = await managedDelivery.getStore()!.readInput!(index, signal);
        bytes = (
          await fetchUriToBytes(url, file.mimeType, { opaqueFile: true, maxRedirects: 0 }, signal)
        ).bytes;
      } catch {
        throw new Error('Could not read managed Orca input');
      }
    }
    const data = Buffer.from(bytes, 'base64');
    total += data.length;
    if (total > MAX_TOTAL) throw new Error('Orca inputs exceed 5 MiB');
    hash.update(JSON.stringify([index, name, data.length])).update(data);
    inputs.push({ name, data });
  }
  return { inputs, digest: hash.digest('hex') };
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Invalid Orca file directory');
  return String(stat.dev) + '/' + String(stat.ino);
}

// Only direct children are eligible. Never interpret paths in the reply text.
export function orcaWorkspace(
  db: CallerDatabase,
  directory: string,
  marker: string,
  inputs: Input[],
  resume: boolean
) {
  const root = join(realpathSync(directory), 'orca-files-' + marker.slice(8, -1));
  if (!resume) {
    mkdirSync(root, { mode: 0o700 });
    db.prepare('INSERT INTO orca_files VALUES (?,?)').run(marker, identity(root));
  }
  const saved = db.prepare('SELECT identity FROM orca_files WHERE marker=?').get(marker) as
    | { identity: string }
    | undefined;
  const check = () => {
    if (!saved || identity(root) !== saved.identity) throw new Error('Orca file directory changed');
  };
  check();
  const cleanup = () => {
    check();
    rmSync(root, { recursive: true });
    db.prepare('DELETE FROM orca_files WHERE marker=?').run(marker);
  };
  return {
    cleanup,
    stage() {
      if (!resume)
        for (const { name, data } of inputs)
          writeFileSync(join(root, name), data, { flag: 'wx', mode: 0o600 });
      return (
        [
          'Task directory: ' + root,
          'Input files in order: ' + (inputs.map((i) => i.name).join(', ') || 'none'),
          'To return files, write only intended deliverables directly in this directory as return-<filename> (up to 4 regular files, 5 MiB total). Do not use links. The bridge removes the return- prefix. Keep the required reply markers and do not print local paths.',
        ].join('\n') + '\n\n'
      );
    },
    async collect(signal: AbortSignal) {
      check();
      const parts: Part[] = [];
      let remaining = MAX_TOTAL;
      for await (const entry of await opendir(root)) {
        signal.throwIfAborted();
        if (!entry.name.startsWith('return-')) continue;
        const name = entry.name.slice(7);
        if (
          parts.length >= MAX_FILES ||
          !entry.isFile() ||
          !/^[\p{L}\p{N}_-][\p{L}\p{N}._ -]{0,119}$/u.test(name) ||
          Buffer.byteLength(name) > 200 ||
          remaining <= 0
        )
          throw new Error('Invalid Orca output file');
        const filePath = join(root, entry.name);
        const { buffer, realPath } = await readBoundedFileWithinRoots({
          filePath,
          allowedRoots: [root],
          maxBytes: remaining,
        });
        check();
        if (realPath !== filePath || !buffer.length) throw new Error('Invalid Orca output file');
        remaining -= buffer.length;
        parts.push({
          kind: 'file',
          file: { name, mimeType: inferMimeFromPath(name), bytes: buffer.toString('base64') },
        });
      }
      check();
      return parts;
    },
  };
}
