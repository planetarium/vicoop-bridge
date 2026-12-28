import { OperationNames } from './operation-proposals.js';
import { CallerFileDeliveryConfig, callerFilePendingBytes } from './caller-file-delivery.js';
import { z } from 'zod';
import { isAbsolute, posix } from 'node:path';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { CredentialProxyConfig, HttpsOrigin } from './credential-proxy-config.js';

const MAX_INSTRUCTION_BYTES = 64 * 1024;
const OperatorInstructions = z.string().refine(value => value.trim().length > 0 &&
  !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= MAX_INSTRUCTION_BYTES,
  'operator instructions must be nonblank, NUL-free and at most 64 KiB');

type OperatorInstructionOptions = {
  operatorInstructions?: string;
  operatorInstructionsFile?: string;
  systemPrompt?: string;
};

/** Load once for the active backend, before constructing any caller workers. */
export function callerOperatorInstructions(config: OperatorInstructionOptions): string | undefined {
  const path = config.operatorInstructionsFile;
  if (path === undefined) return config.operatorInstructions ?? config.systemPrompt;
  try {
    if (!isAbsolute(path)) throw new Error('resolve the file relative to its config directory first');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error('expected a regular file');
      // Bound the read even when a file grows during startup.
      const bytes = Buffer.alloc(MAX_INSTRUCTION_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const n = readSync(fd, bytes, size, bytes.length - size, null);
        if (!n) break;
        size += n;
      }
      if (size > MAX_INSTRUCTION_BYTES) throw new Error('operator instructions must be at most 64 KiB');
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
      } catch {
        throw new Error('operator instructions must be valid UTF-8');
      }
      return OperatorInstructions.parse(text);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const reason = error instanceof z.ZodError ? error.issues[0].message : (error as Error).message;
    throw new Error(`caller_runtime.operatorInstructionsFile ${path}: ${reason}`);
  }
}

export const CallerRuntimeConfig = z
  .object({
    image: z
      .string()
      .regex(
        /^(?:sha256:[a-f0-9]{64}|\S+@sha256:[a-f0-9]{64})$/,
        'caller image must be pinned by digest',
      ),
    stateDirectory: z.string().min(1).refine(isAbsolute, 'stateDirectory must be an absolute path; for existing state, use its original absolute location'),
    // Only operators choose sources; destinations cannot overlap private storage.
    sharedBinds: z.array(z.object({
      name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
      source: z.string().refine(source =>
        source.startsWith('/') && source !== '/' && posix.normalize(source) === source &&
        !source.endsWith('/') && !/[,"\\\x00-\x1f\x7f]/.test(source),
      'shared bind source must be a normalized absolute directory path without mount-option delimiters'),
    }).strict()).max(16).default([])
      .refine(entries => new Set(entries.map(entry => entry.name)).size === entries.length, 'shared bind names must be unique')
      .refine(entries => new Set(entries.map(entry => entry.source)).size === entries.length, 'shared bind sources must be unique'),
    operatorInstructions: OperatorInstructions.optional(),
    operatorInstructionsFile: z.string().refine(path => path.trim().length > 0 && !path.includes('\0'),
      'operatorInstructionsFile must be a nonblank, NUL-free path').optional(),
    systemPrompt: OperatorInstructions.optional(),
    // Operator-owned plain Docker volumes, shared by all callers of this agent.
    sharedVolumes: z.array(z.object({
      name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
      volume: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
        .refine(name => !name.startsWith('vb-') && !name.startsWith('vicoop-'), 'bridge-managed volumes cannot be shared'),
    }).strict()).max(16).default([])
      .refine(entries => new Set(entries.map(entry => entry.name)).size === entries.length, 'shared volume names must be unique')
      .refine(entries => new Set(entries.map(entry => entry.volume)).size === entries.length, 'shared volumes must be unique'),
    imageUrlOrigins: z.array(HttpsOrigin.refine(origin => !origin.includes('*'),
      'image URL origins cannot contain wildcards')).max(16).optional(),
    fileDelivery: CallerFileDeliveryConfig.optional(),
    operations: OperationNames.optional(),
    credentialProxy: CredentialProxyConfig.optional(),
    concurrency: z.object({
      perCaller: z.number().int().min(1).max(8).default(2),
      global: z.number().int().min(1).max(32).default(8),
      queuePerCaller: z.number().int().min(0).max(128).default(16),
      queueTimeoutMs: z.number().int().min(1000).max(3600000).default(600000),
    }).strict().optional(),
    maxScopes: z.number().int().min(1).max(32).default(8),
    retention: z.object({
      expireAfterMs: z.number().int().positive().safe().optional(),
      archive: z.object({
        enabled: z.boolean().default(false),
        expireAfterMs: z.number().int().min(1).max(3650 * 86_400_000).default(30 * 86_400_000),
        maxStorageMiB: z.number().int().min(1).max(16777216).default(10240),
      }).strict().optional(),
      evictWhenFull: z.boolean().default(false),
      minIdleMs: z.number().int().nonnegative().safe().default(86_400_000),
    }).strict().optional(),
    queueLimit: z.number().int().min(0).max(128).default(16),
    maxContexts: z.number().int().min(1).max(4096).default(256),
    taskTimeoutMs: z.number().int().min(1000).max(3600000).default(600000),
    // Zero explicitly disables reclamation; cap at Node's maximum timer delay.
    idleTimeoutMs: z.number().int().min(0).max(2147483647).default(0),
    memoryMiB: z.number().int().min(512).max(16384).default(2048),
    cpus: z.number().min(0.25).max(16).default(1),
    pids: z.number().int().min(64).max(1024).default(256),
    // container init enables filesystem enforcement. Reservation is within the Docker daemon's
    // backing filesystem; a thin VM disk does not reserve outer host capacity.
    fixedImageStorage: z.object({
      image: z.string().regex(/^sha256:[a-f0-9]{64}$/, 'storage manager image must be pinned by local image ID'),
      poolVolume: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
      capacityMiB: z.number().int().min(64).max(16777216),
      reserveMiB: z.number().int().min(64).max(16777216),
      reservationBoundary: z.literal('docker-filesystem'),
    }).strict().optional(),
    storageMiB: z.number().int().min(64).max(65536).default(1024),
  })
  .strict()
  .superRefine((config, context) => {
    if (config.operatorInstructionsFile !== undefined &&
        (config.operatorInstructions !== undefined || config.systemPrompt !== undefined))
      context.addIssue({ code: 'custom', path: ['operatorInstructionsFile'],
        message: 'operatorInstructionsFile cannot be combined with operatorInstructions or systemPrompt' });
    if (config.operatorInstructions !== undefined && config.systemPrompt !== undefined &&
        config.operatorInstructions !== config.systemPrompt)
      context.addIssue({ code: 'custom', path: ['operatorInstructions'],
        message: 'operatorInstructions and systemPrompt must match when both are set' });
    if (config.retention?.archive?.enabled && !config.fixedImageStorage)
      context.addIssue({ code: 'custom', path: ['retention', 'archive'], message: 'archives require fixedImageStorage' });
    if (config.concurrency && !config.fixedImageStorage)
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['concurrency'],
        message: 'concurrency requires fixedImageStorage for a shared enforced caller storage budget' });
    try { callerFilePendingBytes(config.fileDelivery, config.concurrency?.global ?? config.maxScopes); }
    catch (error) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['fileDelivery'],
        message: error instanceof Error ? error.message : String(error) });
    }
  })
  .refine(config => new Set([...config.sharedVolumes, ...config.sharedBinds].map(entry => entry.name)).size ===
    config.sharedVolumes.length + config.sharedBinds.length, 'shared mount targets must be unique across volumes and binds');
export type CallerRuntimeOptions = z.infer<typeof CallerRuntimeConfig>;

export function assertCallerRuntimeBackend(kind: string, config: OperatorInstructionOptions): void {
  if (kind !== 'claude' && kind !== 'codex' &&
      (config.operatorInstructionsFile ?? config.operatorInstructions ?? config.systemPrompt) !== undefined)
    throw new Error('caller_runtime operator instructions are supported only for Claude and Codex');
}
