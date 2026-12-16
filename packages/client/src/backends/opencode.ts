import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Backend, Emit } from '../backend.js';
import { createLogger, diagnosticTaskId, type Logger } from '../logger.js';
import { spawnErrorCategory } from '../process-termination.js';
import { startLivenessHeartbeat } from './heartbeat.js';
import { parseOpenAICompatEnvelope } from './openai-compat.js';
import {
  buildOpenAICompatUsage, sumOpenAICompatUsage, toProtocolTaskUsage, type OpenAICompatUsage,
} from './openai-compat-usage.js';

// After exit, inherited stdio can remain open in a tool. Give buffered
// output a chance to drain without tying the task lifetime to that tool.
const CLOSE_GRACE_MS = 1000;
const STDERR_TAIL_BYTES = 8192;

function errorCategory(name: unknown, detail: string, status?: number): string {
  if (name === 'ProviderAuthError' || status === 401 || status === 403 ||
      /API key is missing|missing API key|invalid API key|authentication (?:failed|is missing)/i.test(detail)) return 'provider-auth';
  if (name === 'ProviderModelNotFoundError' || /model not found|ProviderModelNotFoundError/i.test(detail)) return 'model-not-found';
  if (name === 'ProviderInitError' || /failed to initialize provider/i.test(detail)) return 'provider-init';
  if (name === 'ConfigInvalidError' || name === 'ConfigJsonError' ||
      /configuration is invalid|not valid JSON\(C\)/i.test(detail)) return 'invalid-config';
  if (name === 'APIError' || status !== undefined) return 'provider-api';
  return 'unknown';
}

// OpenCode starts shell tools in their own process groups. Terminate the
// descendants while the CLI still owns them. This also runs during synchronous
// daemon shutdown, immediately before process.exit().
function stopOpenCode(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (child.exitCode !== null || child.signalCode !== null) {
    // A group can still hold our pipes after its leader exits. During the
    // bounded drain window, signal it only if the PID hasn't been reassigned.
    if (process.platform !== 'win32') {
      try { process.kill(pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
        }
      }
    }
    return;
  }
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    if (spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 2000 }).status !== 0) {
      child.kill('SIGKILL');
    }
    return;
  }

  const signal = (target: number, value: NodeJS.Signals) => {
    try { process.kill(target, value); }
    catch { /* A tool may have already exited or changed user. Continue cleaning up its siblings. */ }
  };
  signal(-pid, 'SIGSTOP');
  try {
    const snapshot = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid='], {
      encoding: 'utf8', timeout: 2000, maxBuffer: 8 * 1024 * 1024,
    });
    const children = new Map<number, number[]>();
    const groups = new Set<number>();
    for (const row of (snapshot.stdout ?? '').trim().split('\n')) {
      const [id, parent, group] = row.trim().split(/\s+/).map(Number);
      if (!id || !parent) continue;
      if (group === id) groups.add(id);
      const siblings = children.get(parent);
      if (siblings) siblings.push(id);
      else children.set(parent, [id]);
    }
    const descendants = [...(children.get(pid) ?? [])];
    for (const id of descendants) {
      descendants.push(...(children.get(id) ?? []));
    }
    for (const id of descendants.reverse()) {
      signal(groups.has(id) ? -id : id, 'SIGKILL');
    }
  } finally {
    signal(-pid, 'SIGKILL');
  }
}

export function createOpenCodeBackend(options: { cwd?: string; command?: string; logger?: Pick<Logger, 'warn'> } = {}): Backend {
  const logger = options.logger ?? createLogger();
  return {
    name: 'opencode',
    async handle({ taskId, message }, send, signal) {
      // processTask maps a thrown error to task.fail (or canceled after abort).
      signal.throwIfAborted();
      if (parseOpenAICompatEnvelope(message.metadata)) {
        throw new Error('OpenCode supports native A2A text tasks only');
      }
      const prompt = message.parts.map(part => {
        if (part.kind !== 'text') throw new Error('OpenCode requires text input');
        return part.text;
      }).join('\n');
      if (!prompt.trim()) throw new Error('OpenCode requires a nonempty prompt');

      let lastActivity = Date.now();
      const emit: Emit = frame => {
        lastActivity = Date.now();
        send(frame);
      };
      emit({ type: 'task.status', taskId, status: { state: 'working', timestamp: new Date().toISOString() } });
      signal.throwIfAborted();
      const cwd = resolve(options.cwd ?? '.');
      const child = spawn(options.command ?? 'opencode', ['run', '--format', 'json'], {
        // OpenCode 1.x consults PWD before process.cwd() to select the project.
        cwd, env: { ...process.env, PWD: cwd }, detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
      let stderrTail = Buffer.alloc(0);
      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = Buffer.concat([stderrTail, chunk.subarray(-STDERR_TAIL_BYTES)]).subarray(-STDERR_TAIL_BYTES);
      });
      const warnFailure = (error?: { name?: unknown; data?: { statusCode?: unknown; message?: unknown } }) => {
        const rawStatus = error?.data?.statusCode;
        const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
          ? rawStatus : undefined;
        const detail = typeof error?.data?.message === 'string' ? error.data.message.slice(0, STDERR_TAIL_BYTES) : '';
        const category = errorCategory(error?.name, detail + '\n' + stderrTail.toString('utf8'), status);
        // Both the event and stderr can contain prompts, credentials or response bodies.
        logger.warn(`OpenCode taskId=${diagnosticTaskId(taskId)} category=${category}` +
          (status === undefined ? '' : ` httpStatus=${status}`));
      };

      let spawnError: Error | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let ended = false;
      let stopping = false;
      let finish!: (code: number | null) => void;
      const closed = new Promise<number | null>(resolve => { finish = resolve; });
      child.once('close', code => { ended = true; finish(code); });
      const closePipes = () => {
        output.close();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const boundClose = () => {
        deadline ??= setTimeout(() => {
          ended = true;
          closePipes();
          finish(child.exitCode);
        }, CLOSE_GRACE_MS);
      };
      child.once('exit', boundClose);
      const stop = () => {
        if (stopping || ended) return;
        stopping = true;
        stopOpenCode(child);
        closePipes();
        boundClose();
      };
      const heartbeat = startLivenessHeartbeat({
        taskId, emit, now: Date.now, lastActivityAt: () => lastActivity,
        isSettled: () => false, isAborted: () => signal.aborted,
      });
      signal.addEventListener('abort', stop, { once: true });
      // Bun closes stdout without an end event when spawn fails.
      child.on('error', error => {
        spawnError = error;
        closePipes();
        boundClose();
      });
      let inputError: Error | undefined;
      child.stdin.on('error', error => { inputError = error; });
      const blocks: string[] = [];
      let usage: OpenAICompatUsage | null = null;
      try {
        child.stdin.end(prompt);
        for await (const line of output) {
          signal.throwIfAborted();
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); }
          catch { throw new Error('OpenCode returned invalid JSON output'); }
          if (event?.type === 'error') {
            warnFailure(event.error);
            throw new Error('OpenCode reported a session error');
          }
          if (event?.type === 'step_finish') {
            const tokens = event.part?.tokens;
            if (tokens && typeof tokens.input === 'number' && typeof tokens.output === 'number') {
              usage = sumOpenAICompatUsage(usage, buildOpenAICompatUsage({
                prompt_tokens: tokens.input + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0),
                completion_tokens: tokens.output + (tokens.reasoning ?? 0),
                cached_tokens: tokens.cache?.read,
              }));
            }
          }
          if (event?.type !== 'text') continue;
          const text = event.part?.text;
          if (typeof text !== 'string') throw new Error('OpenCode returned an invalid text block');
          if (!text) continue;
          blocks.push(text);
          emit({ type: 'task.artifact', taskId, lastChunk: true,
            artifact: { artifactId: randomUUID(), name: 'opencode-message', parts: [{ kind: 'text', text }] } });
        }
        const code = await closed;
        signal.throwIfAborted();
        if (spawnError) throw new Error(`Failed to start OpenCode (${spawnErrorCategory(spawnError)})`);
        if (code !== 0) {
          warnFailure();
          throw new Error(`OpenCode exited with ${code === null ? 'a signal' : 'code ' + code}`);
        }
        if (inputError) throw new Error('Failed to deliver the prompt to OpenCode');
        if (!blocks.length) throw new Error('OpenCode exited without a text response');
        emit({ type: 'task.complete', taskId, usage: toProtocolTaskUsage(usage), status: {
          state: 'completed', timestamp: new Date().toISOString(),
          message: { role: 'agent', messageId: randomUUID(), parts: [{ kind: 'text', text: blocks.join('\n') }] },
        } });
      } finally {
        heartbeat.stop();
        signal.removeEventListener('abort', stop);
        stop();
        await closed;
        clearTimeout(deadline);
      }
    },
  };
}
