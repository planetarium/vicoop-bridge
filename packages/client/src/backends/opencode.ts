import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Backend, Emit } from '../backend.js';
import { spawnErrorCategory } from '../process-termination.js';
import { startLivenessHeartbeat } from './heartbeat.js';
import { parseOpenAICompatEnvelope } from './openai-compat.js';
import {
  buildOpenAICompatUsage, sumOpenAICompatUsage, toProtocolTaskUsage, type OpenAICompatUsage,
} from './openai-compat-usage.js';

export function createOpenCodeBackend(options: { cwd?: string; command?: string } = {}): Backend {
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
      const processGroup = process.platform !== 'win32';
      const child = spawn(options.command ?? 'opencode', ['run', '--format', 'json'], {
        cwd: options.cwd, detached: processGroup, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
      let spawnError: Error | undefined;
      child.on('error', error => { spawnError = error; });
      const closed = new Promise<number | null>(resolve => child.once('close', resolve));
      const kill = () => {
        if (!child.pid) return;
        if (processGroup) {
          // Tool subprocesses may inherit the CLI's pipes and outlive its parent.
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        } else {
          child.kill('SIGKILL');
        }
      };
      const heartbeat = startLivenessHeartbeat({
        taskId, emit, now: Date.now, lastActivityAt: () => lastActivity,
        isSettled: () => false, isAborted: () => signal.aborted,
      });
      signal.addEventListener('abort', kill, { once: true });
      const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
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
            // Provider error details can contain request bodies and credentials.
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
        if (code !== 0) throw new Error(`OpenCode exited with ${code === null ? 'a signal' : 'code ' + code}`);
        if (inputError) throw new Error('Failed to deliver the prompt to OpenCode');
        if (!blocks.length) throw new Error('OpenCode exited without a text response');
        emit({ type: 'task.complete', taskId, usage: toProtocolTaskUsage(usage), status: {
          state: 'completed', timestamp: new Date().toISOString(),
          message: { role: 'agent', messageId: randomUUID(), parts: [{ kind: 'text', text: blocks.join('\n') }] },
        } });
      } finally {
        heartbeat.stop();
        signal.removeEventListener('abort', kill);
        output.close();
        if (child.exitCode === null && child.signalCode === null) kill();
        await closed;
      }
    },
  };
}
