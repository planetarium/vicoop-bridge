// Cap on the kernel's per-socket TCP receive buffer (issue #640).
//
// Backpressure works by not reading from a socket. What the peer keeps sending
// then accumulates in the kernel's receive buffer, which autotunes up to
// `tcp_rmem`'s maximum (about 6 MiB by default) per connection and counts
// against the machine's memory like everything else. Node has no per-socket
// knob for TCP, so the only bound is the system-wide maximum.
//
// Opt-in via VICOOP_TCP_RMEM_MAX_BYTES, because it changes a setting for the
// whole machine and needs a writable /proc/sys (true on a Fly machine, not in
// an unprivileged container). Failure is logged and otherwise ignored.

import { readFileSync, writeFileSync } from 'node:fs';
import { logEvent } from './log.js';

const TCP_RMEM_PATH = '/proc/sys/net/ipv4/tcp_rmem';

interface ProcFs {
  read(path: string): string;
  write(path: string, value: string): void;
}

const realProcFs: ProcFs = {
  read: (path) => readFileSync(path, 'utf8'),
  write: (path, value) => writeFileSync(path, value),
};

export function applyTcpReceiveBufferCap(env: NodeJS.ProcessEnv = process.env, procFs: ProcFs = realProcFs): void {
  const raw = env.VICOOP_TCP_RMEM_MAX_BYTES;
  if (raw === undefined || raw.trim() === '') return;
  const cap = Number(raw);
  if (!Number.isInteger(cap) || cap <= 0) return;
  try {
    const [min, def, max] = procFs.read(TCP_RMEM_PATH).trim().split(/\s+/).map(Number);
    if (![min, def, max].every((n) => Number.isInteger(n) && n! > 0)) throw new Error('unexpected tcp_rmem format');
    if (max! <= cap) {
      logEvent('tcp_rmem_cap', { applied: false, reason: 'already_within_cap', max, cap });
      return;
    }
    const next = [Math.min(min!, cap), Math.min(def!, cap), cap];
    procFs.write(TCP_RMEM_PATH, next.join(' '));
    logEvent('tcp_rmem_cap', { applied: true, previousMax: max, max: cap });
  } catch (err) {
    logEvent('tcp_rmem_cap', { applied: false, reason: 'error', error: String(err), cap });
  }
}
