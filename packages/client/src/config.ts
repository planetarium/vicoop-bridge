import { ClaudeSendFileConfig } from './send-file-config.js';
import { CallerRuntimeConfig, assertCallerRuntimeBackend } from './caller-runtime-config.js';
import { parseCodexCallerSettings, type CodexCallerSettings } from './codex-caller-settings.js';
import { z } from 'zod';
// Single source of truth for the `vicoop-client` daemon: a JSON config file
// living under the client's canonical home directory (see resolveConfigDir).
//
// History: prior to #137 the daemon had no on-disk config — operators stitched
// state together from `setup --write-env-file`'s output, `install.sh`'s env
// template, and a separate `owner-session.json`. config.json replaces the
// "env file you have to source" half of that, while owner-session.json keeps
// its existing shape and role.
//
// Resolution precedence for daemon args at startup (highest wins):
//   1. CLI flags (`--server`, `--token`, ...)
//   2. `--config <path>` (operator-specified)
//   3. config.json at the canonical path
//   4. built-in defaults
// VICOOP_TRUSTED_IDENTITY_ISSUERS is the sole runtime-env compatibility
// fallback and applies only when flag/config receiver trust is absent.

import { existsSync, mkdirSync, readFileSync, statSync, realpathSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFile } from './fs-util.js';

const CONFIG_FILENAME = 'config.json';
const OWNER_SESSION_FILENAME = 'owner-session.json';
const LEGACY_HOME_DIRNAME = '.vicoop';

// Order (each candidate is skipped if its filesystem entry exists and is
// not a directory — see `isUsableConfigDirPath`):
//   1. $VICOOP_HOME — explicit operator override, useful for tests and
//      multi-tenant hosts.
//   2. ~/.vicoop if it already exists as a directory — keep existing
//      installs (which already store owner-session.json there) on the
//      same path even when the operator later sets $XDG_CONFIG_HOME for
//      unrelated reasons.
//   3. $XDG_CONFIG_HOME/vicoop — fresh installs that opted in to XDG.
//   4. ~/.vicoop fallback for everything else, matching the old default.
export function resolveConfigDir(): string {
  // Each candidate is accepted only when its filesystem entry is either
  // missing (we'll create it via `mkdirSync(..., { recursive: true })`) or
  // already a directory. A regular file at any of these paths would later
  // crash `mkdirSync` / `atomicWriteFile` with confusing ENOTDIR. Warn
  // loudly and fall through so the daemon can still start under a sane
  // fallback instead of failing with a low-level errno trace.
  const explicit = process.env.VICOOP_HOME?.trim();
  if (explicit) {
    if (isUsableConfigDirPath(explicit)) return explicit;
    console.warn(
      `[client] $VICOOP_HOME (${explicit}) exists but is not a directory; ignoring.`,
    );
  }

  const legacy = join(homedir(), LEGACY_HOME_DIRNAME);
  if (isExistingDirectory(legacy)) return legacy;

  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    // For XDG, the canonical config dir is `$XDG_CONFIG_HOME/vicoop`. Both
    // the XDG parent and the joined subpath get the same usability rule:
    // either non-existent (we'll mkdir -p) or an existing directory.
    if (isUsableConfigDirPath(xdg)) {
      const xdgVicoop = join(xdg, 'vicoop');
      if (isUsableConfigDirPath(xdgVicoop)) return xdgVicoop;
      console.warn(
        `[client] $XDG_CONFIG_HOME/vicoop (${xdgVicoop}) exists but is not a directory; ignoring.`,
      );
    } else {
      console.warn(
        `[client] $XDG_CONFIG_HOME (${xdg}) exists but is not a directory; ignoring.`,
      );
    }
  }

  return legacy;
}

// "Usable" means either it doesn't exist yet (mkdir -p will create it) or
// it exists and is a directory. An existing regular file / symlink-to-file
// / other non-directory entry is rejected.
function isUsableConfigDirPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function defaultConfigPath(): string {
  return join(resolveConfigDir(), CONFIG_FILENAME);
}

export function defaultOwnerSessionPath(): string {
  return join(resolveConfigDir(), OWNER_SESSION_FILENAME);
}

// Where the agent CLI actually runs.
//   - 'host'      : node:child_process.spawn on the bridge-client host
//                   (today's behavior; default).
//   - 'container' : dedicated Docker container and volumes per authenticated caller.
export type BackendRuntime = 'host' | 'container';

export interface ClaudeBackendConfig {
  /** Opt-in native file delivery for host Claude execution. */
  send_file?: ClaudeSendFileConfig;
  remote_approvals?: boolean;
  cwd?: string;
  settings?: Record<string, unknown>;
  /**
   * Model id for the spawned `claude`, e.g. `claude-opus-4-8`. Folded into
   * the `--settings` JSON as its `model` field at launch (a per-request
   * openai-compat `model` still overrides it). Mirrors the `--claude-model`
   * flag.
   */
  model?: string;
  /**
   * Additional model ids this claude install can serve alongside `model` /
   * the probed default, e.g. `["claude-sonnet-4-6", "claude-haiku-4-5"]`.
   * Advertised on the openai-compat `params.models[]` block and accepted as
   * per-request openai-compat `model` overrides (forwarded to the spawn as
   * `--model <id>`). Not validated against the account — a model the
   * account cannot access fails at task time with claude's own
   * `model_not_found`. Mirrors the `--claude-supported-models` flag.
   */
  supported_models?: string[];
  /**
   * Forward Claude's extended-thinking on the openai-compat/v1 `reasoning`
   * channel (so the a2x-internal-router stops false-failing-over long silent
   * reasoning turns — planetarium/a2x-internal-router#95). ON by default; set
   * `false` to disable when the deployed oai2a2a codec predates 0.6.0 and can't
   * understand the channel marker yet. Mirrors the `--no-claude-reasoning`
   * flag.
   */
  reasoning?: boolean;
  /**
   * Thinking budget (in tokens) injected as `MAX_THINKING_TOKENS` on
   * openai-compat spawns when `reasoning` is on, so Claude Code emits thinking
   * on the wire. A positive integer; defaults to 8000. Takes precedence over an
   * operator's own `MAX_THINKING_TOKENS` env export. Mirrors the
   * `--claude-thinking-budget` flag.
   */
  thinking_budget?: number;
  /**
   * When a caller-tool turn ends having described a tool call in prose instead
   * of invoking it, resume the session once with a corrective instruction so
   * the call actually runs (planetarium/vicoop-bridge#441). OFF by default: it
   * costs an extra turn whenever it fires, and the detection is a heuristic
   * (the text naming a registered tool), so it can both miss and — in
   * principle — misfire. Mirrors the `--claude-retry-narrated-tool-call` flag.
   */
  retry_narrated_tool_call?: boolean;
  runtime?: BackendRuntime;
  /** Legacy shared-container selector, retained to report migration errors. */
  runtime_name?: string;
  caller_runtime?: z.input<typeof CallerRuntimeConfig>;
}

export interface CodexBackendConfig {
  settings?: CodexCallerSettings;
  cwd?: string;
  sandbox_mode?: string;
  /** What to answer when codex requests user approval. Default `decline`. */
  approval_decision?: 'accept' | 'acceptForSession' | 'decline' | 'remote';
  /**
   * When a caller-tool turn (openai-compat with `tools`) ends with no tool call
   * after a host-side tool the model reached for failed or was declined, or
   * after it ignored a forced `tool_choice`, run one corrective turn on the
   * same thread so the caller's tools actually get called
   * (planetarium/vicoop-bridge#207). OFF by default: it costs an extra turn
   * whenever it fires, and a streaming caller sees both attempts. Host runtime
   * only — rejected with `runtime: "container"`, which does not serve caller
   * tools. Mirrors the `--codex-retry-stalled-tool-call` flag.
   */
  retry_stalled_tool_call?: boolean;
  runtime?: BackendRuntime;
  /** Legacy shared-container selector, retained to report migration errors. */
  runtime_name?: string;
  caller_runtime?: z.input<typeof CallerRuntimeConfig>;
}

export interface OpenclawBackendConfig {
  gateway_url?: string;
  gateway_token?: string;
  agent?: string;
  /**
   * Optional secondary agent name dedicated to tasks carrying the
   * openai-compat extension metadata. See
   * `OpenclawBackendOptions.openaiCompatAgent` for the operator-side
   * pairing (OpenClaw `agents.list` entry with `tools.deny=["*"]`).
   * Leave unset to route every task through `agent`.
   */
  openai_compat_agent?: string;
  task_timeout_ms?: number;
}

export interface VicoopCodexBackendConfig {
  /**
   * Forward vicoop-codex's reasoning summary on the openai-compat/v1
   * `reasoning` channel (so the a2x-internal-router stops false-failing-over
   * long silent reasoning turns — planetarium/a2x-internal-router#95). ON by
   * default; set `false` to disable when the deployed oai2a2a codec predates
   * 0.6.0 and can't understand the channel marker yet. Mirrors the
   * `--no-vicoop-codex-reasoning` flag.
   */
  reasoning?: boolean;
}

export interface BackendConfigs {
  claude?: ClaudeBackendConfig;
  codex?: CodexBackendConfig;
  'orca-bot'?: z.infer<typeof OrcaBotConfig>;
  openclaw?: OpenclawBackendConfig;
  opencode?: { cwd?: string; runtime?: BackendRuntime };
  'vicoop-codex'?: VicoopCodexBackendConfig;
}

// Mirrors the daemon's CLI flag surface (--server / --token / --agentId /
// --card / --backend) plus a `backends` map for per-backend defaults. Keeping
// full parity with the flags means anything an operator can pass at launch
// also has a place to live in config.json — no "this knob is only configurable
// via env" surprises.
export interface ClientConfig {
  server_url?: string;
  server_token?: string;
  agent_id?: string;
  backend?: string;
  card?: string;
  /** Exact VC issuer identifiers trusted by this receiving agent. */
  trusted_identity_issuers?: string[];
  backends?: BackendConfigs;
  // Opt-in crash telemetry. Absent / 'off' => the daemon never loads or
  // initializes the Sentry SDK. 'on' => crash reports (stack traces only — no
  // prompts, code, agent output, or console logs) are sent to the project's
  // Sentry. Default OFF is deliberate: the client runs on operators' own
  // machines, so reporting must be an explicit choice, not a silent default.
  // Flip it on with `agent register --enable-telemetry` or by hand-editing
  // this field. See packages/client/src/instrument.ts for what is/isn't sent.
  telemetry?: 'on' | 'off';
}

// Trim hand-edited values and drop the result when it's whitespace-only.
// Matches the env / CLI layers (both already call `.trim()` on their inputs)
// so a config like `"server_url": " wss://bridge "` doesn't surface as a
// "looks set but doesn't connect" mystery.
function asString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  return v as Record<string, unknown>;
}

// Boolean fields: honour only an actual boolean; anything else (string,
// number, null) is dropped so a hand-edited typo reads as "unset" and the
// downstream default applies. Same permissive posture as the scalar pickers.
function asBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

// String-array fields: keep the string entries (trimmed, empties dropped),
// silently discard everything else — same permissive posture as the scalar
// pickers above. A non-array value or an array that yields no usable entry
// returns undefined so the field is omitted rather than set to [].
function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter((e): e is string => typeof e === 'string')
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  return out.length > 0 ? out : undefined;
}

export const OrcaBotConfig = z.object({
  executable: z.string().trim().min(1),
  environment: z.union([z.literal('local'), z.string().uuid()]),
  local_files: z.boolean().optional(),
  bot: z.string().trim().min(1).regex(/^[^-]/),
  chat: z.string().uuid(),
  caller: z.string().regex(/^(eth:0x[a-f0-9]{40}|apikey:[A-Za-z0-9_-]+)$/),
  task_timeout_ms: z.number().int().positive().max(2147483647),
}).strict().refine(c => !c.local_files || c.environment === 'local',
  'orca-bot local_files requires environment local');

// Enum surfaces validated at normalize time so a hand-edited typo doesn't
// reach a downstream parser that does `process.exit(1)`. Anything outside
// these sets is treated like any other malformed field — dropped, the rest
// of the file kept usable.
const KNOWN_BACKENDS = new Set([
  'echo',
  'orca-bot',
  'openclaw',
  'opencode',
  'claude',
  'codex',
  'vicoop-codex',
]);
const KNOWN_APPROVAL_DECISIONS = new Set([
  'remote',
  'accept',
  'acceptForSession',
  'decline',
]);
const KNOWN_CODEX_SANDBOX_MODES = new Set([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);
const KNOWN_BACKEND_RUNTIMES = new Set<BackendRuntime>(['host', 'container']);

function pickBackendRuntime(v: unknown): BackendRuntime | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string')
    throw new Error('runtime must be host or container');
  const trimmed = v.trim();
  if (trimmed === 'caller-container')
    throw new Error('runtime caller-container was renamed to container; update runtime and retain caller_runtime configuration');
  if (!KNOWN_BACKEND_RUNTIMES.has(trimmed as BackendRuntime))
    throw new Error('runtime must be host or container');
  return trimmed as BackendRuntime;
}

// Hand-edited config files reliably ship malformed entries (typos, wrong
// types, accidental nesting). Be permissive: drop bad fields silently and
// keep the rest of the file usable, rather than refusing to load and
// stranding the daemon with no config at all. Enum-like fields are
// validated against their known sets here so the daemon doesn't exit on
// an unknown `backend` / `sandbox_mode` later.
function normalizeConfig(raw: Record<string, unknown>): ClientConfig {
  const c: ClientConfig = {};
  const serverUrl = asString(raw.server_url);
  if (serverUrl) c.server_url = serverUrl;
  const serverToken = asString(raw.server_token);
  if (serverToken) c.server_token = serverToken;
  const agentId = asString(raw.agent_id);
  if (agentId) c.agent_id = agentId;
  const backend = asString(raw.backend);
  if (backend && KNOWN_BACKENDS.has(backend)) c.backend = backend;
  const card = asString(raw.card);
  if (card) c.card = card;
  const trustedIdentityIssuers = asStringArray(raw.trusted_identity_issuers);
  if (Array.isArray(raw.trusted_identity_issuers)) {
    const bounded = (trustedIdentityIssuers ?? []).filter((issuer) => issuer.length <= 512);
    c.trusted_identity_issuers = [...new Set(bounded)].slice(0, 64);
  }
  // Telemetry is a closed enum: only the two known string literals are
  // honoured. Anything else (typo, bool, number) is dropped — and a dropped
  // value reads as "off" downstream, which is the safe, privacy-preserving
  // default. So a malformed telemetry field can never accidentally *enable*
  // reporting.
  const telemetry = asString(raw.telemetry);
  if (telemetry === 'on' || telemetry === 'off') c.telemetry = telemetry;
  const backends = asRecord(raw.backends);
  if (backends) {
    const out: BackendConfigs = {};
    const claudeRaw = asRecord(backends.claude);
    if (claudeRaw) {
      const sendFile = claudeRaw.send_file === undefined ? undefined : ClaudeSendFileConfig.parse(claudeRaw.send_file);
      const cwd = asString(claudeRaw.cwd);
      const settings = asRecord(claudeRaw.settings);
      const model = asString(claudeRaw.model);
      const models = asStringArray(claudeRaw.supported_models);
      const runtime = pickBackendRuntime(claudeRaw.runtime);
      const callerRuntime = claudeRaw.caller_runtime === undefined ? undefined : CallerRuntimeConfig.parse(claudeRaw.caller_runtime);
      const runtimeName = asString(claudeRaw.runtime_name);
      if (sendFile || cwd || settings || model || models || runtime || runtimeName || callerRuntime || claudeRaw.remote_approvals === true) {
        out.claude = {};
        if (sendFile) out.claude.send_file = sendFile;
        if (claudeRaw.remote_approvals === true) out.claude.remote_approvals = true;
        if (cwd) out.claude.cwd = cwd;
        if (settings) out.claude.settings = settings;
        if (model) out.claude.model = model;
        if (models) out.claude.supported_models = models;
        if (runtime) out.claude.runtime = runtime;
        if (runtimeName) out.claude.runtime_name = runtimeName;
        if (callerRuntime) out.claude.caller_runtime = callerRuntime;
      }
    }
    const codexRaw = asRecord(backends.codex);
    if (codexRaw) {
      const cwd = asString(codexRaw.cwd);
      const settings = parseCodexCallerSettings(codexRaw.settings);
      const sandbox = asString(codexRaw.sandbox_mode);
      const validSandbox =
        sandbox && KNOWN_CODEX_SANDBOX_MODES.has(sandbox) ? sandbox : undefined;
      const approvalRaw = asString(codexRaw.approval_decision);
      const validApproval =
        approvalRaw && KNOWN_APPROVAL_DECISIONS.has(approvalRaw)
          ? (approvalRaw as 'accept' | 'acceptForSession' | 'decline' | 'remote')
          : undefined;
      const runtime = pickBackendRuntime(codexRaw.runtime);
      const callerRuntime = codexRaw.caller_runtime === undefined ? undefined : CallerRuntimeConfig.parse(codexRaw.caller_runtime);
      if (callerRuntime) assertCallerRuntimeBackend('codex', callerRuntime);
      const runtimeName = asString(codexRaw.runtime_name);
      const retryStalled = asBoolean(codexRaw.retry_stalled_tool_call);
      if (cwd || settings || validSandbox || validApproval || runtime || runtimeName || callerRuntime || retryStalled !== undefined) {
        out.codex = {};
        if (cwd) out.codex.cwd = cwd;
        if (settings) out.codex.settings = settings;
        if (validSandbox) out.codex.sandbox_mode = validSandbox;
        if (validApproval) out.codex.approval_decision = validApproval;
        if (retryStalled !== undefined) out.codex.retry_stalled_tool_call = retryStalled;
        if (runtime) out.codex.runtime = runtime;
        if (runtimeName) out.codex.runtime_name = runtimeName;
        if (callerRuntime) out.codex.caller_runtime = callerRuntime;
      }
    }
    const vcRaw = asRecord(backends['vicoop-codex']);
    if (vcRaw) {
      const reasoning = asBoolean(vcRaw.reasoning);
      if (reasoning !== undefined) {
        out['vicoop-codex'] = { reasoning };
      }
    }
    const opencodeRaw = asRecord(backends.opencode);
    if (opencodeRaw) {
      const cwd = asString(opencodeRaw.cwd);
      const runtime = pickBackendRuntime(opencodeRaw.runtime);
      if (cwd || runtime) out.opencode = { ...(cwd && { cwd }), ...(runtime && { runtime }) };
    }
    if (backends['orca-bot'] !== undefined) {
      out['orca-bot'] = OrcaBotConfig.parse(backends['orca-bot']);
    }
    const ocRaw = asRecord(backends.openclaw);
    if (ocRaw) {
      const url = asString(ocRaw.gateway_url);
      const tok = asString(ocRaw.gateway_token);
      const ag = asString(ocRaw.agent);
      const oai = asString(ocRaw.openai_compat_agent);
      const tto = asNumber(ocRaw.task_timeout_ms);
      if (url || tok || ag || oai || tto !== undefined) {
        out.openclaw = {};
        if (url) out.openclaw.gateway_url = url;
        if (tok) out.openclaw.gateway_token = tok;
        if (ag) out.openclaw.agent = ag;
        if (oai) out.openclaw.openai_compat_agent = oai;
        if (tto !== undefined) out.openclaw.task_timeout_ms = tto;
      }
    }
    if (Object.keys(out).length > 0) c.backends = out;
  }
  return c;
}

// Returns `null` when the path doesn't exist, is unreadable, or holds JSON
// that isn't an object. The daemon treats null as "no config", which means
// env vars / CLI flags carry the whole load (today's behavior).
export function readConfig(path: string = defaultConfigPath()): ClientConfig | null {
  const raw = readConfigRaw(path);
  if (!raw) return null;
  const config = normalizeConfig(raw);
  // Resolve paths before overlayConfig loses which file supplied a backend.
  // Only the selected caller runtime opens its file, once at startup.
  for (const backend of [config.backends?.claude, config.backends?.codex]) {
    const runtime = backend?.caller_runtime;
    if (runtime?.operatorInstructionsFile !== undefined)
      runtime.operatorInstructionsFile = resolve(dirname(path), runtime.operatorInstructionsFile);
  }
  return config;
}

// Same parse + shape check as `readConfig` but without normalization, so
// callers that need to round-trip the file (e.g. `setup` merging credentials
// into a pre-existing config.json) preserve operator-added or future-version
// keys that `normalizeConfig` would otherwise drop. Returns `null` for the
// same "missing / unreadable / not a JSON object" cases as `readConfig`,
// so callers don't have to do file existence + JSON checks themselves.
export function readConfigRaw(
  path: string = defaultConfigPath(),
): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

// Atomic write at mode 0o600 — config.json carries SERVER_TOKEN, treat it
// like owner-session.json. Directory created at 0o700 only when fresh; an
// existing dir keeps its permissions. Accepts either the typed
// `ClientConfig` shape or a raw `Record<string, unknown>` so callers
// merging into a pre-read raw object (preserving unknown / future-version
// keys) can write the result back without losing them through the typed
// surface.
export function writeConfig(
  path: string,
  config: ClientConfig | Record<string, unknown>,
  expectedContents?: string,
): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(realpathSync(dir), basename(path));
  const lock = `${target}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('config write is locked; retry after the other writer exits, or inspect the .lock directory after a crash');
    throw error;
  }
  try {
    if (expectedContents !== undefined && readFileSync(target, 'utf8') !== expectedContents)
      throw new Error('config changed during initialization; retry without overwriting the new settings');
    atomicWriteFile(target, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  } finally {
    rmdirSync(lock);
  }
}

// Per-field overlay used to layer an explicit `--config <path>` file on top
// of the canonical config so operators can keep, say,
// `backends.claude.settings` in the canonical file while overriding just
// `server_url` + `server_token` via `--config`. Missing top-level keys in
// `top` fall through from `base`; everything `top` does set wins.
//
// `backends` gets a per-slot merge (claude / codex / openclaw) so that a
// `--config` containing only `backends.codex` doesn't wipe canonical
// `backends.claude` and `backends.openclaw`. Within each backend slot the
// override is still all-or-nothing — supplying `backends.claude.cwd`
// without `backends.claude.settings` keeps `cwd` from top and discards
// canonical `settings`, matching the documented "supplying any value
// replaces the default" semantics for backend config.
export function overlayConfig(base: ClientConfig, top: ClientConfig): ClientConfig {
  const mergedBackends: BackendConfigs | undefined =
    base.backends || top.backends
      ? { ...(base.backends ?? {}), ...(top.backends ?? {}) }
      : undefined;
  return {
    server_url: top.server_url ?? base.server_url,
    server_token: top.server_token ?? base.server_token,
    agent_id: top.agent_id ?? base.agent_id,
    backend: top.backend ?? base.backend,
    card: top.card ?? base.card,
    trusted_identity_issuers:
      top.trusted_identity_issuers ?? base.trusted_identity_issuers,
    telemetry: top.telemetry ?? base.telemetry,
    backends: mergedBackends,
  };
}
