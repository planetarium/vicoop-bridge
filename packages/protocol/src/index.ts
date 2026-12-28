import { OutboundSignFrame, OutboundResultFrame } from './outbound.js';
export * from './outbound.js';
import { z } from 'zod';
export * from './federated-principal.js';

export const PROTOCOL_VERSION = '0.1';
// Additive capability layered onto protocol 0.1. Clients advertising this
// capability wait for `hello.ack`, tag every task frame with the server-issued
// execution ID and a per-execution sequence number, and retain frames until the
// server acknowledges them. Legacy clients and servers continue to use the
// original taskId-only frames.
export const MANAGED_FILES_CAPABILITY = 'managed-files-v1';
export const MANAGED_FILE_PREFIX = 'urn:vicoop:attachment:';
export const MANAGED_FILES_EXTENSION = 'https://vicoop.ai/extensions/managed-files/v1';
export const UploadDescriptor = z.object({
  size: z.number().int().min(0).max(64 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mediaType: z.string().max(127).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/),
});
export type UploadDescriptor = z.infer<typeof UploadDescriptor>;
export const TASK_REPLAY_CAPABILITY = 'task-replay-v1';
export const REMOTE_APPROVAL_CAPABILITY = 'remote-tool-approval-v1';
export const MAX_OPERATION_FIELDS = 32;
export const MAX_OPERATION_REGISTRATION_BYTES = 16 * 1024;
export const OPERATION_PROPOSAL_TYPE = 'vicoop.operation-proposal.v1';
export const OPERATION_APPROVAL_EXTENSION_URI = 'https://github.com/planetarium/vicoop-bridge/blob/main/docs/operation-approvals.md#v1';
export const APPROVAL_EXTENSION_URI = 'https://github.com/planetarium/vicoop-bridge/blob/main/docs/tool-approval-v1.md';
export const TRACEABILITY_EXTENSION_URI =
  'https://github.com/a2aproject/a2a-samples/extensions/traceability/v1';
export const SIWE_BEARER_AUTH_EXTENSION_URI =
  'https://github.com/planetarium/a2a-x402-wallet/tree/main/docs/siwe-bearer-auth/v0.1';
export const OPENAI_COMPAT_EXTENSION_URI =
  'https://github.com/planetarium/oai2a2a/extensions/openai-compat/v1';
export const CALLER_CONTEXT_V1_CAPABILITY = 'caller-context-v1';
export const CALLER_CONTEXT_V2_CAPABILITY = 'caller-context-v2';
// Declares support for caller-isolated execution. Valid only with negotiated
// caller-context-v2, execution-scope-v1 and task-replay-v1, so the client can
// validate caller identity and execution generation. R1-only clients must not
// advertise this capability. Federated admission additionally requires the
// separately negotiated FEDERATED_EXECUTION_SCOPE_V1_CAPABILITY.
export const CALLER_RUNTIME_V1_CAPABILITY = 'caller-runtime-v1';

export const EXECUTION_SCOPE_V1_CAPABILITY = 'execution-scope-v1';
export const FEDERATED_EXECUTION_SCOPE_V1_CAPABILITY = 'federated-execution-scope-v1';
export const ExecutionScopeV1 = z.object({
  policy: z.enum(['direct-principal-v1', 'federated-principal-v1']),
  id: z.string().regex(/^[a-f0-9]{64}$/),
  agentId: z.string().min(1).max(512),
  principalId: z.string().min(1).max(512),
}).strict();
export type ExecutionScopeV1 = z.infer<typeof ExecutionScopeV1>;

export function supportsExecutionScopeV1(capabilities: readonly string[] | undefined): boolean {
  return [EXECUTION_SCOPE_V1_CAPABILITY, CALLER_CONTEXT_V2_CAPABILITY, TASK_REPLAY_CAPABILITY]
    .every((capability) => capabilities?.includes(capability));
}
// Compatibility alias for callers compiled against the original v1 API.
export const CALLER_CONTEXT_CAPABILITY = CALLER_CONTEXT_V1_CAPABILITY;
export const MENTIONABLE_IDENTITY_VC_EXTENSION_URI =
  'https://mentionable.dev/ns/identity/v0.2';

// Receiver-local identity trust crosses the authenticated client WebSocket,
// never the public Agent Card. Exact identifiers only: no suffix/wildcard
// semantics are implied, and an empty list disables presented identity.
export const IdentityTrustV1 = z
  .object({
    trustedIssuers: z.array(z.string().min(1).max(512)).max(64),
  })
  .strict();
export type IdentityTrustV1 = z.infer<typeof IdentityTrustV1>;

// Caller context is transport-owned security context, so these schemas are
// intentionally strict rather than forward-passthrough. A client that does
// not understand a future shape must fail closed instead of accidentally
// rendering an unrecognised field as trusted attribution. Additive evolution
// therefore requires a new negotiated capability. Bounds keep the complete
// context small enough to render safely into a single model turn.
const CallerIdentifier = z.string().min(1).max(512);
const CallerSummaryField = z.string().min(1).max(256);

export const AuthenticatedCallerV1 = z
  .object({
    principalId: CallerIdentifier,
  })
  .strict();
export type AuthenticatedCallerV1 = z.infer<typeof AuthenticatedCallerV1>;

export const PresentedCallerIdentityV1 = z
  .object({
    credentialId: CallerIdentifier,
    issuer: CallerIdentifier,
    subject: CallerIdentifier,
    method: CallerSummaryField,
    assurance: CallerSummaryField.optional(),
    platform: z
      .object({
        provider: CallerSummaryField.optional(),
        workspaceId: CallerSummaryField.optional(),
      })
      .strict()
      .optional(),
    observedInvocation: z
      .object({
        target: CallerIdentifier.optional(),
      })
      .strict()
      .optional(),
    profile: z
      .object({
        displayName: CallerSummaryField.optional(),
        username: CallerSummaryField.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PresentedCallerIdentityV1 = z.infer<typeof PresentedCallerIdentityV1>;

export const CallerContextV1 = z
  .object({
    authenticated: AuthenticatedCallerV1.optional(),
    presented: z.array(PresentedCallerIdentityV1).max(8).optional(),
  })
  .strict();
export type CallerContextV1 = z.infer<typeof CallerContextV1>;

export const CallerPrincipalV2 = z
  .object({
    id: CallerIdentifier,
  })
  .strict();
export type CallerPrincipalV2 = z.infer<typeof CallerPrincipalV2>;

export const CallerActorV2 = z
  .object({
    id: CallerIdentifier,
  })
  .strict();
export type CallerActorV2 = z.infer<typeof CallerActorV2>;

export const CallerAttestationV2 = z
  .object({
    credentialId: CallerIdentifier,
    issuer: CallerIdentifier,
    subject: CallerIdentifier,
    method: CallerSummaryField,
    assurance: CallerSummaryField.optional(),
    platform: z
      .object({
        provider: CallerSummaryField.optional(),
        workspaceId: CallerSummaryField.optional(),
      })
      .strict()
      .optional(),
    observedInvocation: z
      .object({
        target: CallerIdentifier.optional(),
      })
      .strict()
      .optional(),
    profile: z
      .object({
        displayName: CallerSummaryField.optional(),
        username: CallerSummaryField.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CallerAttestationV2 = z.infer<typeof CallerAttestationV2>;

export const CallerContextV2 = z
  .object({
    principal: CallerPrincipalV2.optional(),
    actor: CallerActorV2.optional(),
    attestations: z.array(CallerAttestationV2).max(8).optional(),
  })
  .strict()
  .superRefine((context, refinement) => {
    if (context.actor !== undefined && context.principal === undefined) {
      refinement.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['actor'],
        message: 'actor requires a principal',
      });
    } else if (context.actor !== undefined && context.actor.id === context.principal?.id) {
      refinement.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['actor', 'id'],
        message: 'actor must be omitted when it is the principal',
      });
    }
  });
export type CallerContextV2 = z.infer<typeof CallerContextV2>;

// A task frame contains one complete caller-context version. Because both
// member schemas are strict, an object mixing v1 and v2 field names fails.
export const CallerContext = z.union([CallerContextV2, CallerContextV1]);
export type CallerContext = z.infer<typeof CallerContext>;

export const TextPart = z.object({
  kind: z.literal('text'),
  text: z.string(),
});

export const FilePart = z.object({
  kind: z.literal('file'),
  file: z.object({
    name: z.string().optional(),
    mimeType: z.string().optional(),
    bytes: z.string().optional(),
    uri: z.string().optional(),
  }),
});

export const DataPart = z.object({
  kind: z.literal('data'),
  data: z.record(z.string(), z.unknown()),
});

export const Part = z.discriminatedUnion('kind', [TextPart, FilePart, DataPart]);
export type Part = z.infer<typeof Part>;

export const Message = z.object({
  role: z.enum(['user', 'agent']),
  parts: z.array(Part),
  messageId: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  extensions: z.array(z.string()).optional(),
});
export type Message = z.infer<typeof Message>;

export const TaskStatusState = z.enum([
  'submitted',
  'working',
  'input-required',
  'auth-required',
  'completed',
  'canceled',
  'failed',
]);
export type TaskStatusState = z.infer<typeof TaskStatusState>;

export const TaskStatus = z.object({
  state: TaskStatusState,
  message: Message.optional(),
  timestamp: z.string().optional(),
});
export type TaskStatus = z.infer<typeof TaskStatus>;

export const Artifact = z.object({
  artifactId: z.string(),
  name: z.string().optional(),
  parts: z.array(Part),
  metadata: z.record(z.string(), z.unknown()).optional(),
  extensions: z.array(z.string()).optional(),
});
export type Artifact = z.infer<typeof Artifact>;

export const AgentSkill = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

export const AgentExtension = z.object({
  uri: z.string(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type AgentExtension = z.infer<typeof AgentExtension>;

// Per planetarium/oai2a2a#63: `openai-compat/v1` AgentExtension may carry an
// optional `params.models[]` advertise block. Each entry: `id` required;
// `reasoning` / `default` / `contextWindow` / `maxOutputTokens` optional. The
// shape is advisory and forward-compat — receivers MUST ignore unknown
// sub-fields.
//
// `contextWindow` / `maxOutputTokens` are the token-limit hints added in the
// spec's additive revision: `contextWindow` is the effective total window
// (prompt + completion) and `maxOutputTokens` the single-completion output
// ceiling. Both positive integers. NOTE: this is a strict `z.object` (no
// `.passthrough()`), so an entry field must be declared here or it is stripped
// before it can reach the wire — that is why these two are added explicitly
// rather than relying on the params-level passthrough below.
export const OpenAICompatModelAdvertise = z.object({
  id: z.string().min(1),
  reasoning: z.boolean().optional(),
  default: z.boolean().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
});
export type OpenAICompatModelAdvertise = z.infer<typeof OpenAICompatModelAdvertise>;

// `.passthrough()` so a future forward-compatible sub-field added in the same
// extension URI (the spec explicitly allows additive growth without a new
// URI) parses through ours instead of stripping the value.
export const OpenAICompatExtensionParams = z
  .object({
    models: z.array(OpenAICompatModelAdvertise).optional(),
  })
  .passthrough();
export type OpenAICompatExtensionParams = z.infer<typeof OpenAICompatExtensionParams>;

// Build the `params` value for the openai-compat/v1 AgentExtension entry.
// Returns `undefined` when `models` is empty so callers can omit `params`
// entirely rather than emit a `{ models: [] }` that advertises emptiness —
// per spec, absence of `params.models` MUST NOT be read as "no models
// supported."
//
// First-wins `default` normalisation: spec says "At most one entry SHOULD
// set default: true; if multiple do, receivers SHOULD treat the first as
// the default." We enforce on the producer side by stripping `default` from
// subsequent entries, so the wire we emit is always conformant.
export function buildOpenAICompatExtensionParams(
  models: readonly OpenAICompatModelAdvertise[],
): OpenAICompatExtensionParams | undefined {
  if (models.length === 0) return undefined;
  let sawDefault = false;
  const normalised = models.map((m) => {
    if (!m.default) return { ...m };
    if (sawDefault) {
      const { default: _drop, ...rest } = m;
      return { ...rest };
    }
    sawDefault = true;
    return { ...m };
  });
  return { models: normalised };
}

// Return a shallow copy of `card` with `params.models` set on the
// `openai-compat/v1` extension entry. No-op (returns the input as-is) when
// `models` is empty or when the card does not declare the extension — we
// never *add* the extension just to advertise models, because that would
// imply support the agent may not have.
export function withOpenAICompatModelsAdvertise(
  card: AgentCard,
  models: readonly OpenAICompatModelAdvertise[],
): AgentCard {
  const params = buildOpenAICompatExtensionParams(models);
  if (!params) return card;
  const exts = card.capabilities?.extensions;
  if (!exts) return card;
  const idx = exts.findIndex((e) => e.uri === OPENAI_COMPAT_EXTENSION_URI);
  if (idx < 0) return card;
  const target = exts[idx];
  const mergedParams = { ...(target.params ?? {}), ...params };
  const nextExts = exts.slice();
  nextExts[idx] = { ...target, params: mergedParams };
  return {
    ...card,
    capabilities: { ...card.capabilities, extensions: nextExts },
  };
}

export const SecurityScheme = z.object({
  type: z.string(),
  scheme: z.string().optional(),
  bearerFormat: z.string().optional(),
  description: z.string().optional(),
  in: z.enum(['header', 'query', 'cookie']).optional(),
  name: z.string().optional(),
}).passthrough();

export const AgentCard = z.object({
  name: z.string(),
  description: z.string().optional(),
  version: z.string(),
  protocolVersion: z.string().default('0.3.0'),
  url: z.string().optional(),
  capabilities: z
    .object({
      streaming: z.boolean().optional(),
      pushNotifications: z.boolean().optional(),
      extensions: z.array(AgentExtension).optional(),
    })
    .optional(),
  defaultInputModes: z.array(z.string()).optional(),
  defaultOutputModes: z.array(z.string()).optional(),
  skills: z.array(AgentSkill).optional(),
  securitySchemes: z.record(z.string(), SecurityScheme).optional(),
  security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
});
export type AgentCard = z.infer<typeof AgentCard>;

export const BackendKind = z.string().min(1);
export type BackendKind = z.infer<typeof BackendKind>;

export const HelloFrame = z.object({
  type: z.literal('hello'),
  agentId: z.string(),
  agentCard: AgentCard.optional(),
  backendKind: BackendKind.optional(),
  version: z.literal(PROTOCOL_VERSION),
  token: z.string(),
  protocolCapabilities: z.array(z.string().min(1).max(128)).max(32).optional(),
  identityTrust: IdentityTrustV1.optional(),
});

export const TaskStatusFrame = z.object({
  callerOutputId: z.string().uuid().optional(),
  type: z.literal('task.status'),
  taskId: z.string(),
  executionId: z.string().min(1).max(128).optional(),
  seq: z.number().int().nonnegative().optional(),
  status: TaskStatus,
  // Optional, passed through verbatim onto the A2A
  // `TaskStatusUpdateEvent.metadata` (top-level) by the server. Used by the
  // openai-compat/v1 liveness heartbeat: a non-terminal `working` status
  // tagged `metadata[OPENAI_COMPAT_EXTENSION_URI] = { heartbeat: true }` is
  // translated by the oai2a2a codec into a `: a2a-heartbeat` SSE comment so a
  // byte-silent-but-live backend re-arms the consumer's stall watchdog rather
  // than being false-failed-over (planetarium/a2x-internal-router#95).
  //
  // Intentionally FREEFORM (mirrors `Message.metadata` / `Artifact.metadata`
  // above, and the A2A SDK's own `TaskStatusUpdateEvent.metadata`). This is the
  // generic transport layer; it stays a namespaced-by-extension-URI passthrough
  // and deliberately does NOT schematize `heartbeat` (or any other marker).
  // Schematizing here would couple the transport to one extension's semantics
  // and force a protocol change for every future marker — defeating the A2A
  // extension model (additive, transport-agnostic, "receivers MUST ignore
  // unknown metadata"). The marker's schema lives at the edges that own the
  // semantics: the typed producer `buildHeartbeatStatusFrame()` (client) and
  // the oai2a2a codec + openai-compat/v1 spec (consumer). Go structured here
  // only if liveness ever becomes a first-class transport concept rather than
  // an extension marker.
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const TaskArtifactFrame = z.object({
  callerOutputId: z.string().uuid().optional(),
  type: z.literal('task.artifact'),
  taskId: z.string(),
  executionId: z.string().min(1).max(128).optional(),
  seq: z.number().int().nonnegative().optional(),
  artifact: Artifact,
  append: z.boolean().optional(),
  lastChunk: z.boolean().optional(),
});

// Token consumption for one completed task, reported by the backend that ran
// it. Backend-agnostic and deliberately minimal: this is a transport-level
// fact about the task, not a marker owned by any extension.
//
// It is a first-class frame field rather than a `metadata` entry because the
// bridge *bills* on it — the x402 `upto` scheme settles the metered charge
// from these counts. Reading billing input out of another extension's
// namespace (the counts also ride under the openai-compat URI, for that
// extension's own consumers) would make revenue depend on an unrelated
// extension's URI staying put: rename or version it and the numbers silently
// become "unreported", which bills the floor instead of the charge. So the
// protocol owns this one.
//
// Absent means "the runtime did not report", which is NOT the same as zero —
// several runtimes drop their accounting for a turn, and openclaw has none at
// all. Consumers must distinguish the two.
export const TaskUsage = z.object({
  // Total input tokens for the turn, INCLUDING any cached portion.
  promptTokens: z.number().int().nonnegative(),
  // Total output tokens, including any reasoning tokens.
  completionTokens: z.number().int().nonnegative(),
  // Portion of `promptTokens` served from cache. A breakdown, never additive.
  cachedInputTokens: z.number().int().nonnegative().optional(),
  // The model that answered, when the runtime names one. Advisory: on some
  // backends the counts are summed across internal sub-model calls while the
  // label names only the answering model.
  model: z.string().min(1).optional(),
});
export type TaskUsage = z.infer<typeof TaskUsage>;

export const TaskCompleteFrame = z.object({
  callerOutputId: z.string().uuid().optional(),
  type: z.literal('task.complete'),
  taskId: z.string(),
  executionId: z.string().min(1).max(128).optional(),
  seq: z.number().int().nonnegative().optional(),
  status: TaskStatus,
  usage: TaskUsage.optional(),
});

export const TaskFailFrame = z.object({
  type: z.literal('task.fail'),
  taskId: z.string(),
  executionId: z.string().min(1).max(128).optional(),
  seq: z.number().int().nonnegative().optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export const PongFrame = z.object({ type: z.literal('pong') });

// Response to a server-initiated `usage.request` (see DownFrame). Correlated by
// `requestId`. `usage` is the backend's usage payload — backends normalise their
// upstream into the canonical `BridgeUsage` shape below, but the wire field is
// kept `unknown` so a future/edge payload can still pass through verbatim
// without a protocol bump; the server forwards it unchanged.
export const UsageResponseFrame = z.object({
  type: z.literal('usage.response'),
  requestId: z.string(),
  ok: z.boolean(),
  usage: z.unknown().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .optional(),
});

// ── Canonical usage shape (backend-agnostic) ──────────────────────────────
// Both the claude and vicoop-codex backends normalise their upstream usage
// source into `BridgeUsage` so a single consumer can read any backend's
// remaining quota with one schema. Conventions are FIXED to avoid the
// used-vs-remaining / units / time-format muddle the raw upstreams have:
//   - usedPercent: number 0–100, percent USED (remaining = 100 − usedPercent)
//   - resetsAt:    ISO 8601 absolute timestamp, or null when unknown / none
//   - accounts:    always an array (codex is multi-account; claude has one)
// The verbatim upstream payload is preserved under `raw` so nothing is lost.

export const UsageSeverity = z.enum(['ok', 'warning', 'critical']);
export type UsageSeverity = z.infer<typeof UsageSeverity>;

// A single rolling quota window (e.g. a 5-hour or weekly limit).
export const UsageWindow = z.object({
  // Canonical id: 'session_5h' | 'weekly' | 'weekly_sonnet' | 'weekly_opus' |
  // … ; unknown upstream windows pass through with a stable source-derived id.
  id: z.string(),
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
  severity: UsageSeverity,
});
export type UsageWindow = z.infer<typeof UsageWindow>;

// A monetary spend budget (e.g. Claude extra-usage / overage). Kept separate
// from percent windows because it is denominated in money, not a rate window.
export const UsageSpend = z.object({
  usedMinor: z.number(),
  limitMinor: z.number(),
  currency: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});
export type UsageSpend = z.infer<typeof UsageSpend>;

export const UsageAccount = z.object({
  id: z.string(),
  label: z.string().optional(),
  plan: z.string().optional(),
  windows: z.array(UsageWindow),
  spend: UsageSpend.optional(),
  // Per-account issue (e.g. a codex account whose lookup failed while others
  // resolved); the account is still listed.
  note: z.string().optional(),
});
export type UsageAccount = z.infer<typeof UsageAccount>;

export const BridgeUsage = z.object({
  backend: z.string(),
  // Where the snapshot came from: 'oauth' | 'serve' | 'rate_limit_event' |
  // 'none'. Lets a consumer tell an authoritative read from a degraded one.
  source: z.string(),
  fetchedAt: z.string(),
  accounts: z.array(UsageAccount),
  // Why the data is partial/degraded (token missing/expired, endpoint refused…).
  note: z.string().optional(),
  // The verbatim upstream payload, for forward-compat / debugging.
  raw: z.unknown().optional(),
});
export type BridgeUsage = z.infer<typeof BridgeUsage>;

export type HelloFrame = z.infer<typeof HelloFrame>;
export type TaskStatusFrame = z.infer<typeof TaskStatusFrame>;
export type TaskArtifactFrame = z.infer<typeof TaskArtifactFrame>;
export type TaskCompleteFrame = z.infer<typeof TaskCompleteFrame>;
export type TaskFailFrame = z.infer<typeof TaskFailFrame>;
export type UsageResponseFrame = z.infer<typeof UsageResponseFrame>;

// Approval frames participate in task replay and are scoped to one execution.
export const ApprovalDecision = z.enum(['allow_once', 'deny']);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
export const ApprovalRequest = z.object({
  requestId: z.string().uuid(),
  toolName: z.string().min(1).max(256),
  input: z.record(z.string(), z.unknown()),
  expiresAt: z.string().datetime(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
export const ApprovalRequestFrame = z.object({
  type: z.literal('approval.request'), taskId: z.string(),
  executionId: z.string().min(1).max(128),
  seq: z.number().int().nonnegative().optional(), request: ApprovalRequest,
});
export const ApprovalReceivedFrame = z.object({
  type: z.literal('approval.received'), taskId: z.string(),
  executionId: z.string().min(1).max(128),
  seq: z.number().int().nonnegative().optional(), requestId: z.string().uuid(),
  decision: ApprovalDecision,
});
export const ApprovalResolveFrame = z.object({
  type: z.literal('approval.resolve'), taskId: z.string(),
  executionId: z.string().min(1).max(128), requestId: z.string().uuid(),
  decision: ApprovalDecision,
});

export const UpFrame = z.discriminatedUnion('type', [
  HelloFrame,
  z.object({
    type: z.literal('attachment.request'), requestId: z.string().uuid(),
    task: z.string().min(1).max(256), executionId: z.string().min(1).max(128),
    operation: z.discriminatedUnion('kind', [
      UploadDescriptor.extend({ kind: z.literal('reserve') }),
      z.object({ kind: z.literal('readInput'), index: z.number().int().nonnegative() }),
      z.object({ kind: z.literal('confirm'), id: z.string().uuid() }),
    ]),
  }),
  OutboundSignFrame,
  ApprovalRequestFrame,
  ApprovalReceivedFrame,
  TaskStatusFrame,
  TaskArtifactFrame,
  TaskCompleteFrame,
  TaskFailFrame,
  PongFrame,
  UsageResponseFrame,
]);
export type UpFrame = z.infer<typeof UpFrame>;

export const TaskAssignFrame = z.object({
  type: z.literal('task.assign'),
  taskId: z.string(),
  executionId: z.string().min(1).max(128).optional(),
  contextId: z.string(),
  message: Message,
  requestedExtensions: z.array(z.string()).optional(),
  managedInputIndices: z.array(z.number().int().nonnegative()).max(16).optional(),
  operationNames: z.array(z.string()).optional(),
  caller: CallerContext.optional(),
  // Set by the gateway only for a single direct grant matching the caller.
  singleCaller: z.literal(true).optional(),
  executionScope: ExecutionScopeV1.optional(),
});

const TaskCancelTrigger = z.enum([
  'explicit_request', 'approval_deadline', 'payment_refused', 'invalid_approval',
  'invalid_proposal', 'invalid_frame', 'artifact_budget_exceeded',
  // The bridge has no live binding or terminal receipt for the frame's
  // execution (for example after a server restart), so nothing it sends can
  // ever be accepted. Older clients parse it as no trigger and still cancel.
  'unknown_execution',
  // Resident off-heap artifact-byte backpressure (issue #640): the bridge shed
  // this task because its connection stayed paused past the deadline
  // (`bridge_overloaded`), the task crossed a per-task cumulative artifact cap
  // (`artifact_cap_exceeded`), or persisting an artifact frame failed
  // (`artifact_offload_failed`). Older clients parse these as no trigger and
  // still cancel.
  'bridge_overloaded', 'artifact_cap_exceeded', 'artifact_offload_failed',
]);
export const TaskCancelFrame = z.object({
  // Unknown future trigger labels must never prevent cancellation.
  trigger: TaskCancelTrigger.optional().catch(undefined),
  type: z.literal('task.cancel'),
  taskId: z.string(),
  executionId: z.string().min(1).max(128).optional(),
});

export const HelloAckFrame = z.object({
  type: z.literal('hello.ack'),
  protocolCapabilities: z.array(z.string().min(1).max(128)).max(32),
  disconnectGraceMs: z.number().int().nonnegative(),
  maxFrameBytes: z.number().int().positive(),
});

export const TaskAckFrame = z.object({
  type: z.literal('task.ack'),
  taskId: z.string(),
  executionId: z.string().min(1).max(128),
  acceptedSeq: z.number().int().nonnegative(),
  // Optional second receipt issued only after the successful output is persisted.
  storedOutput: z.object({ scope: z.string().regex(/^[a-f0-9]{64}$/), id: z.string().uuid() }).optional(),
});

export const PingFrame = z.object({ type: z.literal('ping') });

// Server→client request for the backend's current usage snapshot. The client
// replies with a `usage.response` UpFrame carrying the same `requestId`. Only
// backends that implement `usage()` can satisfy it; others reply with an error.
export const UsageRequestFrame = z.object({
  type: z.literal('usage.request'),
  requestId: z.string(),
});

export type TaskAssignFrame = z.infer<typeof TaskAssignFrame>;
export type TaskCancelFrame = z.infer<typeof TaskCancelFrame>;
export type HelloAckFrame = z.infer<typeof HelloAckFrame>;
export type TaskAckFrame = z.infer<typeof TaskAckFrame>;
export type UsageRequestFrame = z.infer<typeof UsageRequestFrame>;

export const DownFrame = z.discriminatedUnion('type', [
  HelloAckFrame,
  z.object({
    type: z.literal('attachment.result'), requestId: z.string().uuid(),
    result: z.object({ id: z.string().uuid(), uploadUrl: z.string().optional(), downloadUrl: z.string().optional(), headers: z.record(z.string()).optional() }).nullable(),
  }),
  OutboundResultFrame,
  ApprovalResolveFrame,
  TaskAckFrame,
  TaskAssignFrame,
  TaskCancelFrame,
  PingFrame,
  UsageRequestFrame,
]);
export type DownFrame = z.infer<typeof DownFrame>;

export function encodeFrame(frame: UpFrame | DownFrame): string {
  return JSON.stringify(frame);
}

export function parseUpFrame(raw: string): UpFrame {
  return UpFrame.parse(JSON.parse(raw));
}

export function parseDownFrame(raw: string): DownFrame {
  return DownFrame.parse(JSON.parse(raw));
}
