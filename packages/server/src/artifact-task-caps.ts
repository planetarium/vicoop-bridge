// Per-task cumulative artifact caps (issue #640, advisory option 3).
//
// Backpressure (artifact-resident-budget.ts) bounds how many bytes are RESIDENT
// at once, but it cannot stop an ENDLESS `append` flood aimed at a single task:
// each frame is promptly offloaded and its resident charge released, so the
// resident total never climbs — yet the task's cumulative bytes on disk (and
// its artifact part count in `task_json`) grow without bound, and the task
// never ends so backpressure never engages. These caps are the deterministic
// stop: once a task's cumulative file bytes, inline (text/data) bytes, or part
// count crosses its ceiling, the task is failed with a policy error. They are
// cumulative and monotonic — never decremented — unlike the resident budget.

import { estimateSerializedBytes } from './artifact-write-gate.js';
import type { Artifact } from '@a2x/sdk';
import { ARTIFACT_RAW_BUFFER_KEY } from './artifact-blob-store.js';

const MiB = 1024 * 1024;

export interface TaskArtifactCapsConfig {
  // Cumulative Base64 file bytes a single task may accrue across all its frames.
  maxFileBytes: number;
  // Cumulative serialized text/data bytes a single task may accrue.
  maxInlineBytes: number;
  // Cumulative artifact-part count a single task may accrue.
  maxParts: number;
}

type AnyPart = Record<string, unknown>;

// Base64 length of one file part's inline bytes (`raw` string or off-heap
// Buffer re-encoded), or 0 for a non-file part.
function filePartBytes(part: AnyPart): number {
  if (typeof part.raw === 'string') return part.raw.length;
  const buf = part[ARTIFACT_RAW_BUFFER_KEY];
  if (Buffer.isBuffer(buf)) return Math.ceil((buf.length * 4) / 3);
  return 0;
}

function isFilePart(part: AnyPart): boolean {
  return typeof part.raw === 'string' || Buffer.isBuffer(part[ARTIFACT_RAW_BUFFER_KEY]);
}

export interface FrameWeights {
  fileBytes: number;
  inlineBytes: number;
  parts: number;
}

// Split one artifact frame into the three quantities the caps track.
//
// Everything in the frame is weighed, not only its parts' payloads: the
// envelope (`metadata`, `name`, `extensions`, ...) and a file part's own fields
// are agent-controlled too, and a frame that is all metadata must not pass as
// weightless.
//
// `folds` says the frame's part is merged into an existing part rather than
// added (a streamed text delta; the executor decides, see `foldsIntoExisting`).
// Such a frame adds no part, so it is not counted toward the part cap —
// counting it would fail a long text stream that holds only a few parts. Its
// bytes still count toward the inline cap.
export function frameWeights(artifact: Artifact, options: { folds?: boolean } = {}): FrameWeights {
  const parts = artifact.parts as unknown as AnyPart[];
  let fileBytes = 0;
  const { parts: _parts, ...envelope } = artifact as unknown as Record<string, unknown>;
  void _parts;
  let inlineBytes = estimateSerializedBytes(envelope);
  for (const part of parts) {
    if (isFilePart(part)) {
      fileBytes += filePartBytes(part);
      const { raw: _raw, [ARTIFACT_RAW_BUFFER_KEY]: _buf, ...rest } = part;
      void _raw; void _buf;
      inlineBytes += estimateSerializedBytes(rest);
    } else {
      inlineBytes += estimateSerializedBytes(part);
    }
  }
  return { fileBytes, inlineBytes, parts: options.folds === true ? 0 : parts.length };
}

// Total resident heap weight of one frame for the resident budget: file bytes
// (which dominate) plus the serialized size of everything else in the frame.
export function residentFrameWeight(artifact: Artifact): number {
  const { fileBytes, inlineBytes } = frameWeights(artifact);
  return fileBytes + inlineBytes;
}

// Running per-task totals, compared against the caps after each frame.
export class TaskArtifactTotals {
  fileBytes = 0;
  inlineBytes = 0;
  parts = 0;

  constructor(private readonly caps: TaskArtifactCapsConfig) {}

  // Add one frame's weights and return the first cap it breaches, or undefined.
  add(w: FrameWeights): { field: 'fileBytes' | 'inlineBytes' | 'parts'; limit: number; value: number } | undefined {
    this.fileBytes += w.fileBytes;
    this.inlineBytes += w.inlineBytes;
    this.parts += w.parts;
    if (this.caps.maxFileBytes > 0 && this.fileBytes > this.caps.maxFileBytes) {
      return { field: 'fileBytes', limit: this.caps.maxFileBytes, value: this.fileBytes };
    }
    if (this.caps.maxInlineBytes > 0 && this.inlineBytes > this.caps.maxInlineBytes) {
      return { field: 'inlineBytes', limit: this.caps.maxInlineBytes, value: this.inlineBytes };
    }
    if (this.caps.maxParts > 0 && this.parts > this.caps.maxParts) {
      return { field: 'parts', limit: this.caps.maxParts, value: this.parts };
    }
    return undefined;
  }
}

function parseBytes(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function taskArtifactCapsFromEnv(env: NodeJS.ProcessEnv = process.env): TaskArtifactCapsConfig {
  return {
    // Sized to what the process can hand back, not only to what it can take
    // in: a read (`tasks/get`, a blocking response) puts a task's whole
    // attachment set in memory, several times over while it is serialized, so
    // the cap has to leave room for that. File bytes
    // are counted as Base64 (48 MiB is 36 MiB of raw file data). Inline bytes
    // (text and data parts, envelopes) live in the task object itself. 0 on
    // any field disables that one cap. Env-overridable like the other gates.
    maxFileBytes: parseBytes(env.VICOOP_TASK_MAX_FILE_BYTES, 48 * MiB),
    maxInlineBytes: parseBytes(env.VICOOP_TASK_MAX_INLINE_BYTES, 16 * MiB),
    maxParts: parseBytes(env.VICOOP_TASK_MAX_ARTIFACT_PARTS, 100_000),
  };
}

let sharedCaps: TaskArtifactCapsConfig | undefined;

export function sharedTaskArtifactCaps(): TaskArtifactCapsConfig {
  sharedCaps ??= taskArtifactCapsFromEnv();
  return sharedCaps;
}
