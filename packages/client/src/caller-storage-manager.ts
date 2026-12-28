import {
  chownSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, writeFileSync, readlinkSync, statfsSync, statSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { openCallerDatabase } from './caller-runtime-sqlite.js';

export interface StorageRequest {
  action: 'create' | 'probe' | 'attach' | 'check' | 'delete' | 'backup' | 'restore';
  digest?: string;
  key: string;
  uuid: string;
  size: number;
  budget: number;
  reserve: number;
}
function requireState(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function parseStorageRequest(args: readonly string[]): StorageRequest {
  const [action, key, uuid, sizeText, budgetText, reserveText] = args;
  requireState(action === 'restore' ? args.length === 7 && /^[a-f0-9]{64}$/.test(args[6]) :
    args.length === 6 && ['create', 'probe', 'attach', 'check', 'delete', 'backup'].includes(action), 'invalid action');
  requireState(/^[a-f0-9]{64}$/.test(key), 'invalid storage key');
  requireState(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(uuid), 'invalid UUID');
  requireState([sizeText, budgetText, reserveText].every(v => /^[0-9]+$/.test(v)), 'invalid capacity');
  const [size, budget, reserve] = [sizeText, budgetText, reserveText].map(Number);
  requireState([size, budget, reserve].every(Number.isSafeInteger) && size >= 64 * 1048576 &&
    size <= 65536 * 1048576 && budget >= size && reserve >= 0, 'invalid capacity');
  return { action: action as StorageRequest['action'], key, uuid, size, budget, reserve,
    ...(action === 'restore' ? { digest: args[6] } : {}) };
}
function isSymlink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
/** udev can publish/remove UUID links independently of our pool flock.
 * Create first, then inspect EEXIST with readlink (no lstat/exists TOCTOU).
 * Keep an already-correct link, including udev's relative spelling.
 */
export async function ensureStorageAlias(alias: string, loop: string, fs: {
  symlinkSync(target: string, path: string): void;
  readlinkSync(path: string): string;
  unlinkSync(path: string): void;
} = {
  symlinkSync, readlinkSync, unlinkSync,
}): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { fs.symlinkSync(loop, alias); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    try {
      const target = fs.readlinkSync(alias);
      requireState(/^(?:\/dev\/|\.\.\/\.\.\/)loop[0-9]+$/.test(target), 'unexpected UUID alias target');
      if (target.replace('../../', '/dev/') === loop) return;
      // A stale link is not authority to detach a device. Only replace the link.
      fs.unlinkSync(alias);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await setTimeout(10);
  }
  throw new Error('UUID alias did not stabilize; retry attachment');
}
function syncPath(path: string, directory = false) {
  const fd = openSync(path, constants.O_RDONLY | (directory ? constants.O_DIRECTORY : 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function prepareStoragePool(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  requireState(!isSymlink(root), 'symlink pool directory');
}
const linux = (...args: string[]): string => execFileSync(args[0], args.slice(1), {
  encoding: 'utf8', timeout: 250_000, maxBuffer: 1024 * 1024,
}).trim();

/** Trusted daemon-side manager. The CLI holds util-linux flock across this call.
 * Tests substitute paths and Linux tools; SQLite/filesystem state remains real.
 */
export async function runStorageManager(request: StorageRequest, options: {
  root?: string;
  aliases?: string;
  mount?: string;
  archive?: string;
  run?: (...args: string[]) => string;
} = {}): Promise<{ uuid: string; bytes: number; digest?: string } | undefined> {
  const { action, key, uuid, size, budget, reserve } = request;
  const root = options.root ?? '/pool/managed';
  const aliases = options.aliases ?? '/dev/disk/by-uuid';
  const mount = options.mount ?? '/mnt/image';
  const run = options.run ?? linux;
  const archive = options.archive ?? '/archive.img';
  const digest = (path: string) => run('sha256sum', path).split(/\s/)[0];
  prepareStoragePool(root);
  const db = await openCallerDatabase(join(root, 'catalog.sqlite'));
  try {
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS policy (budget INTEGER, reserve INTEGER);
      CREATE TABLE IF NOT EXISTS images (key TEXT PRIMARY KEY, uuid TEXT UNIQUE, size INTEGER, state TEXT);`);
    const policy = db.prepare('SELECT budget,reserve FROM policy').get() as { budget: number; reserve: number } | undefined;
    let row = db.prepare('SELECT uuid,size,state FROM images WHERE key=?').get(key) as
      { uuid: string; size: number; state: string } | undefined;
    const image = join(root, `${key}.img`);
    requireState(!isSymlink(image), 'symlink image');
    // A rejected admission may have journaled client intent without ever creating
    // a catalog row or image. Confirm that absence before checking its rejected
    // policy, so cleanup cannot trap init on stale policy values. This is a no-op:
    // it neither establishes/changes pool policy nor detaches devices. Any retained
    // allocation or unrecorded file must still fail closed on a policy mismatch.
    if (action === 'delete' && !row) {
      requireState(!existsSync(image), 'unrecorded image; inspect pool');
      return;
    }
    if (!policy) db.prepare('INSERT INTO policy VALUES (?,?)').run(budget, reserve);
    else requireState(policy.budget === budget && policy.reserve === reserve, 'pool policy differs from existing catalog');
    syncPath(root, true);
    const newAllocation = !row && (action === 'create' || action === 'probe');
    if (row) {
      requireState(row.uuid === uuid && row.size === size, 'retained storage identity/capacity mismatch');
    } else if (action === 'create' || action === 'probe' || action === 'restore') {
      requireState(!existsSync(image), 'unrecorded image; inspect pool');
      const { used } = db.prepare('SELECT coalesce(sum(size),0) AS used FROM images').get() as { used: number };
      const space = statfsSync(root);
      requireState(used + size <= budget, 'pool capacity exhausted');
      requireState(space.bavail * space.bsize >= size + reserve, 'pool free-space reserve would be exhausted');
      db.prepare('INSERT INTO images VALUES (?,?,?,?)').run(key, uuid, size,
        action === 'restore' ? 'restoring' : 'allocating');
      row = { uuid, size, state: action === 'restore' ? 'restoring' : 'allocating' };
    } else {
      throw new Error('retained storage catalog entry missing');
    }
    if (newAllocation) {
      // Autocommit + synchronous FULL charges the intent before any allocation.
      // Interrupted formatting is never retried over potentially retained data.
      const fd = openSync(image, 'wx', 0o600);
      try { run('fallocate', '--length', String(size), image); fsyncSync(fd); }
      finally { closeSync(fd); }
      syncPath(root, true);
      run('mkfs.ext4', '-q', '-F', '-b', '4096', '-i', '16384', '-m', '0',
        '-U', uuid, '-E', 'nodiscard,lazy_itable_init=0,lazy_journal_init=0', image);
      mkdirSync(mount, { recursive: true, mode: 0o700 });
      const loop = run('losetup', '--find', '--show', '--nooverlap', image);
      try {
        run('mount', '-t', 'ext4', '-o', 'nodev,nosuid,nodiscard', loop, mount);
        try {
          for (const directory of ['workspace', 'sessions', 'sessions/config']) {
            const target = join(mount, directory);
            mkdirSync(target, { mode: 0o700 });
            chownSync(target, 1000, 1000);
          }
          if (action === 'probe') {
            const probe = join(mount, 'workspace', '.init-probe');
            writeFileSync(probe, 'vicoop-storage-probe', { flag: 'wx' });
            syncPath(probe);
            requireState(readFileSync(probe, 'utf8') === 'vicoop-storage-probe', 'storage probe readback failed');
            unlinkSync(probe);
          }
          run('sync', '-f', mount);
        } finally { run('umount', mount); }
      } finally { run('losetup', '-d', loop); }
      syncPath(image);
      requireState(statSync(image).blocks * 512 >= size, 'backing filesystem did not retain allocation');
      db.prepare("UPDATE images SET state='ready' WHERE key=?").run(key);
      row = { uuid, size, state: 'ready' };
    }

    if (action === 'restore') {
      requireState(statSync(archive).isFile() && statSync(archive).size === size &&
        digest(archive) === request.digest, 'archive verification failed');
      if (row.state === 'restoring') {
        requireState(!existsSync(image) || !run('losetup', '-j', image), 'partial restore is attached');
        // An interrupted attempt may have charged the catalog without
        // allocating any blocks. Recheck physical reserve on every retry.
        const allocated = existsSync(image) ? statSync(image).blocks * 512 : 0;
        const space = statfsSync(root);
        requireState(space.bavail * space.bsize >= Math.max(0, size - allocated) + reserve,
          'pool free-space reserve would be exhausted');
        const fd = openSync(image, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
        try {
          run('fallocate', '--length', String(size), image);
          run('dd', 'if=' + archive, 'of=' + image, 'bs=4M', 'conv=notrunc,fsync', 'status=none');
          fsyncSync(fd);
        } finally { closeSync(fd); }
        syncPath(root, true);
      }
      requireState((row.state === 'restoring' || row.state === 'ready') && digest(image) === request.digest,
        'restored image verification failed');
      db.prepare("UPDATE images SET state='ready' WHERE key=?").run(key);
      row.state = 'ready';
    }

    const alias = join(aliases, uuid);
    // Native Linux udev may replace our absolute link with ../../loopN.
    // Accept only these two loop-device spellings; identify detach targets by image inode.
    if (action === 'delete') {
      // The client first removes validated Docker consumers and their volume.
      if (existsSync(image)) {
        try {
          requireState(/^(?:\/dev\/|\.\.\/\.\.\/)loop[0-9]+$/.test(readlinkSync(alias)), 'unexpected UUID alias target');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const loops = run('losetup', '-j', image).split('\n').filter(Boolean);
        for (const line of loops) {
          const loop = line.split(':', 1)[0];
          run('losetup', '-d', loop);
          for (let attempt = 0; attempt < 50; attempt++) {
            if (!run('losetup', '-j', image)) break;
            await setTimeout(100);
          }
          requireState(!run('losetup', '-j', image), 'image still attached; deletion refused');
        }
        // A stale alias can point to a loop recycled by another scope. Remove
        // only our alias; detach only devices identified by this image's inode.
        try { unlinkSync(alias); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        unlinkSync(image);
        syncPath(root, true);
      }
      db.prepare('DELETE FROM images WHERE key=?').run(key);
      return;
    }

    requireState(row.state === 'ready', 'incomplete allocation; explicitly remove scope before retrying');
    requireState(existsSync(image), 'retained image missing, resized or no longer allocated');
    const stat = statSync(image);
    requireState(stat.isFile() && stat.size === size && stat.blocks * 512 >= size,
      'retained image missing, resized or no longer allocated');
    requireState(run('blkid', '-p', '-s', 'UUID', '-o', 'value', image) === uuid, 'filesystem UUID mismatch');
    requireState(run('blkid', '-p', '-s', 'TYPE', '-o', 'value', image) === 'ext4', 'filesystem type mismatch');
    if (action === 'backup') {
      // A stopped Docker consumer releases its ext4 mount. Lazy loop detach
      // remains visible while any other mount is live; refuse that snapshot.
      for (const line of run('losetup', '-j', image).split('\n').filter(Boolean))
        run('losetup', '-d', line.split(':', 1)[0]);
      requireState(!run('losetup', '-j', image), 'cannot archive mounted storage');
      run('e2fsck', '-fn', image);
      run('dd', 'if=' + image, 'of=' + archive, 'bs=4M', 'conv=fsync', 'status=none');
      const hash = digest(image);
      requireState(/^[a-f0-9]{64}$/.test(hash) && digest(archive) === hash, 'archive verification failed');
      return { uuid, bytes: size, digest: hash };
    }
    if (action === 'check') return;
    const loop = run('losetup', '--find', '--show', '--nooverlap', image);
    requireState(run('blkid', '-p', '-s', 'UUID', '-o', 'value', loop) === uuid, 'attached device UUID mismatch');
    mkdirSync(aliases, { recursive: true, mode: 0o700 });
    await ensureStorageAlias(alias, loop);
    return { uuid, bytes: size };
  } finally { db.close(); }
}
