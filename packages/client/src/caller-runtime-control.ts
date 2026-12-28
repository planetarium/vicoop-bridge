import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';

// Keep sockaddr_un short even for deeply nested state directories on macOS.
// Only the host user may connect or replace a socket in this directory.
async function socketPath(directory: string, agent: string, backend: string, create: boolean) {
  const uid = process.getuid!();
  const parent = `/tmp/vicoop-admin-${uid}`;
  if (create) await mkdir(parent, { mode: 0o700, recursive: true });
  const info = await lstat(parent);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077))
    throw new Error('caller administration socket directory must be private');
  const key = createHash('sha256').update(JSON.stringify([await realpath(directory), agent, backend])).digest('hex');
  return join(parent, key + '.sock');
}

const digest = /^[a-f0-9]{64}$/;
export async function listenCallerAdmin(directory: string, agent: string, backend: string,
  list: () => Promise<unknown>, remove: (id: string) => Promise<void>) {
  const path = await socketPath(directory, agent, backend, true);
  // Called only while holding the exclusive caller runtime owner lock.
  await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  const server = createServer(async (req, res) => {
    try {
      const id = req.url?.slice('/scopes/'.length) ?? '';
      if (req.method === 'DELETE' && req.url === '/scopes/' + id && digest.test(id)) {
        await remove(id);
        res.end(JSON.stringify({ removed: id }));
      } else if (req.method === 'GET' && req.url === '/scopes') {
        res.end(JSON.stringify(await list()));
      } else {
        res.writeHead(404).end();
      }
    } catch {
      res.writeHead(409).end('Scope busy, incomplete, or cleanup could not be confirmed');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  return () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

export async function onlineCallerAdmin(directory: string, agent: string, backend: string, id?: string): Promise<unknown> {
  try {
    const path = await socketPath(directory, agent, backend, false);
    return await new Promise((resolve, reject) => {
      const req = request({ socketPath: path, method: id ? 'DELETE' : 'GET', path: id ? '/scopes/' + id : '/scopes' }, res => {
        let data = '';
        res.setEncoding('utf8').on('data', chunk => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error('Caller administration refused: ' + data));
          try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end();
    });
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}
