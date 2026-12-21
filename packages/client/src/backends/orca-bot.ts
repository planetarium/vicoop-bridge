import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Backend, TaskAssign } from '../backend.js';
import { openCallerDatabase } from '../caller-runtime-sqlite.js';
import { OrcaBotConfig, resolveConfigDir } from '../config.js';
import { orcaInputs, orcaWorkspace, validateOrcaParts } from './orca-files.js';
import { startLivenessHeartbeat } from './heartbeat.js';

type Config = z.infer<typeof OrcaBotConfig>;

const uncertainSend = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.enum(['runtime_timeout', 'runtime_unavailable', 'operation_unknown']),
    data: z.object({ orchestrationRequestId: z.string().uuid() }),
  }),
});

class UnknownDelivery {
  constructor(readonly requestId: string) {}
}

function command(config: Config, signal: AbortSignal, ...args: string[]): Promise<unknown> {
  signal.throwIfAborted();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_'))
  );
  return new Promise((resolve, reject) => {
    // Never propagate execFile's error: it includes the prompt and potentially private stderr.
    const fail = () => reject(new Error(`Orca ${args[0]} ${args[1]} failed`));
    try {
      execFile(
        config.executable,
        [...args, '--environment', config.environment, '--json'],
        { signal, env, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' },
        (error, stdout) => {
          try {
            const response = JSON.parse(stdout);
            if (args[1] === 'send' && response.ok === false) {
              const lost = uncertainSend.safeParse(response);
              if (lost.success)
                return resolve(new UnknownDelivery(lost.data.error.data.orchestrationRequestId));
            }
            if (
              error &&
              !(args[1] === 'wait' && error.code === 2 && response.result?.status === 'timed_out')
            )
              return fail();
            if (response.ok !== true) return fail();
            resolve(response.result);
          } catch {
            fail();
          }
        }
      );
    } catch {
      fail();
    }
  });
}

function validate<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error('Unexpected Orca response');
  return parsed.data;
}

async function verifyChat(c: Config, signal: AbortSignal) {
  const { chats } = validate(
    z.object({
      bot: z.literal(c.bot),
      chats: z.array(z.object({ id: z.string(), home: z.boolean(), closed: z.boolean() })),
    }),
    await command(c, signal, 'bot', 'chats', '--bot', c.bot)
  );
  if (!chats.some((row) => row.id === c.chat && !row.closed && !row.home))
    throw new Error('Dedicated Orca Bot chat unavailable');
}

async function answer(
  c: Config,
  signal: AbortSignal,
  requestId: string,
  prompt: string,
  marker: string
) {
  async function waitForOwnTurn() {
    for (;;) {
      const wait = validate(
        z.object({
          requestId: z.literal(requestId),
          orcaSessionId: z.literal(c.chat),
          status: z.enum(['done', 'timed_out']),
          turn: z.string().optional(),
          outcome: z.string().optional(),
        }),
        await command(c, signal, 'agent', 'wait', requestId, '--timeout', '60')
      );
      if (wait.status === 'timed_out') continue;
      if (wait.turn !== 'own' || wait.outcome !== 'success') throw new Error('Unproven Orca turn');
      break;
    }
  }
  await waitForOwnTurn();
  // read has no turn IDs. Require both the exact submission and a job-specific
  // reply envelope, and reject intervening messages or truncated history.
  const { entries } = validate(
    z.object({
      orcaSessionId: z.literal(c.chat),
      kind: z.literal('chat'),
      state: z.literal('done'),
      entries: z.array(
        z.object({ kind: z.string(), role: z.string().optional(), text: z.string().optional() })
      ),
    }),
    await command(c, signal, 'agent', 'read', 'orca_session_id:' + c.chat, '--limit', '100')
  );
  const start = entries.findIndex(
    (e) => e.kind === 'message' && e.role === 'user' && e.text === prompt
  );
  const tail = entries.slice(start + 1);
  const last = tail.pop();
  const prefix = marker + '\n';
  const suffix = '\n' + marker;
  if (
    start < 0 ||
    tail.some(
      (e) =>
        e.kind !== 'tool' &&
        !(e.kind === 'message' && e.role === 'assistant' && !e.text?.includes(marker))
    ) ||
    last?.kind !== 'message' ||
    last.role !== 'assistant' ||
    !last.text?.startsWith(prefix) ||
    !last.text.endsWith(suffix)
  )
    throw new Error('Ambiguous Orca reply');
  const text = last.text.slice(prefix.length, -suffix.length);
  if (!text.trim() || text.includes(marker)) throw new Error('Invalid Orca reply envelope');
  // Recheck the conversation epoch in case /clear raced the history read.
  await waitForOwnTurn();
  return text;
}

function input(task: TaskAssign, c: Config) {
  const caller = task.caller;
  if (
    !task.singleCaller ||
    !caller ||
    !('principal' in caller) ||
    caller.actor ||
    caller.principal?.id !== c.caller ||
    !task.executionId
  )
    throw new Error('Orca Bot requires a single authorized direct caller and task replay');
  if (task.message.role !== 'user') throw new Error('Orca Bot requires a user message');
  const files = validateOrcaParts(task, c.local_files === true);
  const text = task.message.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
  if ((!files && !text.trim()) || text.includes('\0')) throw new Error('Invalid Orca input');
  // The CLI takes the prompt as one argv element. Leave room for the
  // envelope and Windows quoting before reserving the chat.
  if (Buffer.byteLength(text) > 12 * 1024) throw new Error('Orca input exceeds 12 KiB');
  return text;
}

export async function createOrcaBotBackend(
  settings: Config | undefined,
  directory = resolveConfigDir(),
  intervalMs?: number
): Promise<Backend & { closed: Promise<void> }> {
  const c = OrcaBotConfig.parse(settings);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = await openCallerDatabase(join(directory, 'orca-bot.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      task TEXT, message TEXT, execution TEXT, chat TEXT, binding TEXT,
      digest TEXT, marker TEXT, request TEXT, state TEXT,
      PRIMARY KEY(task, message), UNIQUE(task, execution)
    );
    CREATE TABLE IF NOT EXISTS orca_files (marker TEXT PRIMARY KEY, identity TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS busy_chat ON jobs(chat) WHERE state != 'done';
  `);
  const binding = JSON.stringify([c.environment, c.bot, c.chat, c.caller]);
  const shutdown = new AbortController();
  let running = false;
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  function close() {
    db.close();
    finish();
  }
  return {
    name: 'orca-bot',
    closed,
    managedFiles: c.local_files === true,
    stop() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      if (!running) close();
    },
    async handle(task, emit, cancel) {
      const text = input(task, c);
      if (running) throw new Error('Orca chat busy');
      const timeout = AbortSignal.timeout(c.task_timeout_ms);
      const signal = AbortSignal.any([cancel, shutdown.signal, timeout]);
      signal.throwIfAborted();
      const {
        taskId,
        message: { messageId },
      } = task;
      const execution = task.executionId!;
      let workspace: ReturnType<typeof orcaWorkspace> | undefined;
      let retainFiles = false;
      running = true;
      let activity = Date.now();
      const heartbeat = startLivenessHeartbeat({
        taskId,
        intervalMs,
        now: Date.now,
        lastActivityAt: () => activity,
        isAborted: () => signal.aborted,
        isSettled: () => !running,
        emit: (frame) => {
          activity = Date.now();
          emit(frame);
        },
      });
      try {
        emit({
          type: 'task.status',
          taskId,
          status: { state: 'working', timestamp: new Date().toISOString() },
        });
        await verifyChat(c, signal);
        signal.throwIfAborted();
        const { inputs, digest } = c.local_files
          ? await orcaInputs(task, text, signal)
          : { inputs: [], digest: createHash('sha256').update(text).digest('hex') };
        signal.throwIfAborted();
        // Persist intent before spawning send. A crash in the admission window
        // leaves the chat quarantined, even across processes and restarts.
        const inserted = db
          .prepare(
            `INSERT OR IGNORE INTO jobs
               SELECT ?,?,?,?,?,?,?,NULL,'sending'
               WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE chat=? AND binding!=?)
               RETURNING marker`
          )
          .get(
            taskId,
            messageId,
            execution,
            c.chat,
            binding,
            digest,
            '[bridge-' + randomUUID() + ']',
            c.chat,
            binding
          ) as { marker: string } | undefined;
        const job: { marker: string; request?: string } | undefined =
          inserted ??
          (db
            .prepare(
              `SELECT marker,request FROM jobs WHERE task=? AND message=? AND execution=? AND binding=? AND digest=? AND state='waiting'`
            )
            .get(taskId, messageId, execution, binding, digest) as
            | { marker: string; request: string }
            | undefined);
        if (!job) throw new Error('Orca chat busy or duplicate submission');
        const { marker } = job;
        let instructions = '';
        if (c.local_files) {
          try {
            workspace = orcaWorkspace(db, directory, marker, inputs, !!job.request);
            instructions = workspace.stage();
          } catch {
            // No mutation was attempted for a fresh job. A waiting job must stay reserved.
            if (inserted)
              db.prepare("DELETE FROM jobs WHERE marker=? AND state='sending'").run(marker);
            throw new Error('Unable to prepare Orca files');
          }
        }
        // agent read trims message text. File-only tasks otherwise end with the separator.
        const prompt = `For this request put the exact marker ${marker} alone on both the first and last lines of your final answer. Do not include it elsewhere.\n\n${instructions}${text}`.trimEnd();
        let requestId: string;
        if (job.request) requestId = job.request;
        else {
          const result = await command(
            c,
            signal,
            'agent',
            'send',
            'orca_session_id:' + c.chat,
            prompt
          );
          // An uncertain send can still name a receipt. Persist it and wait
          // on that exact ID, without performing another mutation.
          requestId =
            result instanceof UnknownDelivery
              ? result.requestId
              : validate(
                  z.object({
                    status: z.literal('accepted'),
                    receipt: z.object({
                      orcaSessionId: z.literal(c.chat),
                      requestId: z.string().uuid(),
                    }),
                  }),
                  result
                ).receipt.requestId;
          db.prepare("UPDATE jobs SET request=?,state='waiting' WHERE task=? AND message=?").run(
            requestId,
            taskId,
            messageId
          );
        }
        retainFiles = true;
        const reply = await answer(c, signal, requestId, prompt, marker);
        signal.throwIfAborted();
        retainFiles = false;
        let files;
        try {
          files = await workspace?.collect(signal);
        } catch {
          if (!signal.aborted)
            db.prepare("UPDATE jobs SET state='done' WHERE marker=? AND state='waiting'").run(
              marker
            );
          throw new Error('Orca output file validation failed');
        }
        signal.throwIfAborted();
        if (
          !db
            .prepare(
              "UPDATE jobs SET state='done' WHERE task=? AND message=? AND state='waiting' RETURNING task"
            )
            .get(taskId, messageId)
        )
          throw new Error('Orca receipt already settled');
        for (const part of files ?? []) {
          emit({
            type: 'task.artifact',
            taskId,
            artifact: { artifactId: randomUUID(), name: 'orca-file', parts: [part] },
            lastChunk: true,
          });
        }
        emit({
          type: 'task.complete',
          taskId,
          status: {
            state: 'completed',
            timestamp: new Date().toISOString(),
            message: {
              role: 'agent',
              messageId: randomUUID(),
              parts: [{ kind: 'text', text: reply }],
            },
          },
        });
      } catch (error) {
        if (!signal.aborted) throw error;
        db.prepare(
          "UPDATE jobs SET state='blocked' WHERE task=? AND message=? AND execution=? AND state!='done'"
        ).run(taskId, messageId, execution);
        if (timeout.aborted) throw new Error('Orca Bot timed out');
        emit({
          type: 'task.complete',
          taskId,
          status: { state: 'canceled', timestamp: new Date().toISOString() },
        });
      } finally {
        heartbeat.stop();
        if (workspace && (!retainFiles || signal.aborted)) {
          try {
            workspace.cleanup();
          } catch {
            console.warn('Orca task directory cleanup failed. Inspect the client home.');
          }
        }
        running = false;
        if (shutdown.signal.aborted) close();
      }
    },
  };
}
