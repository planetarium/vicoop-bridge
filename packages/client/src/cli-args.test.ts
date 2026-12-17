import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_BRIDGE_URL, mergeClientArgs, parseFlags } from './cli-args.js';
import type { ClientConfig } from './config.js';

// mergeClientArgs is the pure precedence layer: CLI flags > config. The sole
// compatibility env input is the receiver-local identity issuer list. The IO-heavy loader
// (parseClientArgs) resolves the config file path on disk and is covered
// indirectly by setup.test.ts + config.test.ts.

const CONFIG: ClientConfig = {
  server_url: 'wss://from-config',
  server_token: 'tok-config',
  agent_id: 'agent-config',
  backend: 'codex',
  card: '/cfg/card.json',
  backends: { codex: { sandbox_mode: 'read-only' } },
};

test('CLI flags beat config', () => {
  const r = mergeClientArgs(
    {
      server: 'wss://from-flag',
      token: 'tok-flag',
      agentId: 'agent-flag',
      backend: 'claude',
    },
    CONFIG,
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.server, 'wss://from-flag');
  assert.equal(r.args.token, 'tok-flag');
  assert.equal(r.args.agentId, 'agent-flag');
  assert.equal(r.args.backend, 'claude');
  // backends.* always comes from config (no flag has a place to put it).
  assert.deepEqual(r.args.backends, CONFIG.backends);
});

test('config fills in fields absent from CLI flags', () => {
  const r = mergeClientArgs({}, CONFIG);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.server, CONFIG.server_url);
  assert.equal(r.args.token, CONFIG.server_token);
  assert.equal(r.args.agentId, CONFIG.agent_id);
  assert.equal(r.args.backend, CONFIG.backend);
  assert.equal(r.args.card, CONFIG.card);
});

test('trusted identity issuers resolve from flag, config, then compatibility env', () => {
  const fromFlag = mergeClientArgs(
    {
      token: 't',
      agentId: 'a',
      trustedIdentityIssuers: ' did:web:one.example, did:web:two.example, did:web:one.example ',
    },
    { trusted_identity_issuers: ['did:web:config.example'] },
    'did:web:env.example',
  );
  assert.equal(fromFlag.ok, true);
  if (!fromFlag.ok) return;
  assert.deepEqual(fromFlag.args.trustedIdentityIssuers, [
    'did:web:one.example',
    'did:web:two.example',
  ]);

  const fromConfig = mergeClientArgs(
    { token: 't', agentId: 'a' },
    { trusted_identity_issuers: ['did:web:config.example'] },
    'did:web:env.example',
  );
  assert.equal(fromConfig.ok, true);
  if (!fromConfig.ok) return;
  assert.deepEqual(fromConfig.args.trustedIdentityIssuers, ['did:web:config.example']);

  const fromEnv = mergeClientArgs(
    { token: 't', agentId: 'a' },
    {},
    ' did:web:env.example, did:web:other.example ',
  );
  assert.equal(fromEnv.ok, true);
  if (!fromEnv.ok) return;
  assert.deepEqual(fromEnv.args.trustedIdentityIssuers, [
    'did:web:env.example',
    'did:web:other.example',
  ]);
});

test('an explicitly empty identity trust flag or config disables the env fallback', () => {
  const fromFlag = mergeClientArgs(
    { token: 't', agentId: 'a', trustedIdentityIssuers: '  ' },
    { trusted_identity_issuers: ['did:web:config.example'] },
    'did:web:env.example',
  );
  assert.equal(fromFlag.ok, true);
  if (fromFlag.ok) assert.deepEqual(fromFlag.args.trustedIdentityIssuers, []);

  const fromConfig = mergeClientArgs(
    { token: 't', agentId: 'a' },
    { trusted_identity_issuers: [] },
    'did:web:env.example',
  );
  assert.equal(fromConfig.ok, true);
  if (fromConfig.ok) assert.deepEqual(fromConfig.args.trustedIdentityIssuers, []);
});

test('default backend is echo when neither flag nor config sets it', () => {
  const r = mergeClientArgs(
    { server: 'wss://x', token: 't', agentId: 'a' },
    {},
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.backend, 'echo');
});

test('server falls back to DEFAULT_BRIDGE_URL when no flag/config sets it', () => {
  // Issue #189 §6: the public bridge URL is baked in so a fresh install
  // needs zero flags. `server` is therefore never in the missing list.
  const r = mergeClientArgs({ token: 't', agentId: 'a' }, {});
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.server, DEFAULT_BRIDGE_URL);
});

test('missing required args reported as a list', () => {
  const r = mergeClientArgs({}, {});
  assert.equal(r.ok, false);
  if (r.ok) return;
  // backend defaults to 'echo' and server defaults to DEFAULT_BRIDGE_URL,
  // so only the two credential fields can be missing.
  assert.deepEqual(r.missing, ['token', 'agentId']);
  assert.deepEqual(r.errors, []);
});

test('--runtime with a non-runtime-capable backend is a hard error', () => {
  // echo (and openclaw / vicoop-codex) don't have a runtime container
  // profile; passing --runtime with one of them is almost always an
  // operator typo, so surface it instead of silently ignoring.
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'echo', runtime: 'container' },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--runtime') && e.includes('echo')),
    `expected error mentioning --runtime and echo, got: ${r.errors.join(' | ')}`,
  );
});

test('--cwd with a non-process-spawning backend is a hard error', () => {
  // openclaw routes tasks over a gateway WS; there's no host-side child
  // process to give a working directory to.
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'openclaw', cwd: '/some/dir' },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--cwd') && e.includes('openclaw')),
    `expected error mentioning --cwd and openclaw, got: ${r.errors.join(' | ')}`,
  );
});

test('host runtime accepts a working directory', () => {
  // Positive control: the supported pairing must still parse cleanly.
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', runtime: 'host', cwd: '/repo' },
    {},
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.runtime, 'host');
  assert.equal(r.args.cwd, '/repo');
});

test('container runtime rejects legacy shared runtime names', () => {
  const r = mergeClientArgs(
    {
      token: 't',
      agentId: 'a',
      backend: 'codex',
      runtime: 'container',
      runtimeName: 'work',
    },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.errors.some((error) => error.includes('owns its workspace and runtime names')));
});

test('--runtime-name with a non-runtime-capable backend is a hard error', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'echo', runtimeName: 'work' },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--runtime-name') && e.includes('echo')),
    `expected error mentioning --runtime-name and echo, got: ${r.errors.join(' | ')}`,
  );
});

test('--claude-model resolves from the flag for the claude backend', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', claudeModel: 'claude-opus-4-8' },
    {},
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeModel, 'claude-opus-4-8');
});

test('--claude-model flag beats backends.claude.model from config', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', claudeModel: 'claude-opus-4-8' },
    { backends: { claude: { model: 'claude-sonnet-4-6' } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeModel, 'claude-opus-4-8');
});

test('backends.claude.model fills in when the flag is absent', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude' },
    { backends: { claude: { model: 'claude-sonnet-4-6' } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeModel, 'claude-sonnet-4-6');
});

test('--claude-model with a non-claude backend is a hard error', () => {
  // Only the claude backend takes an operator-selectable model id; codex
  // reads its model from config.toml and openclaw from the remote gateway,
  // so pairing the flag with either is almost always an operator mistake.
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'codex', claudeModel: 'claude-opus-4-8' },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--claude-model') && e.includes('codex')),
    `expected error mentioning --claude-model and codex, got: ${r.errors.join(' | ')}`,
  );
});

test('--claude-supported-models splits the comma-separated flag into a trimmed list', () => {
  const r = mergeClientArgs(
    {
      token: 't',
      agentId: 'a',
      backend: 'claude',
      claudeSupportedModels: ' claude-sonnet-4-6 , claude-haiku-4-5 ,',
    },
    {},
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.args.claudeSupportedModels, ['claude-sonnet-4-6', 'claude-haiku-4-5']);
});

test('--claude-supported-models flag beats backends.claude.supported_models from config', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', claudeSupportedModels: 'claude-haiku-4-5' },
    { backends: { claude: { supported_models: ['claude-sonnet-4-6'] } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.args.claudeSupportedModels, ['claude-haiku-4-5']);
});

test('backends.claude.supported_models fills in when the flag is absent', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude' },
    { backends: { claude: { supported_models: ['claude-sonnet-4-6', 'claude-haiku-4-5'] } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.args.claudeSupportedModels, ['claude-sonnet-4-6', 'claude-haiku-4-5']);
});

test('--claude-supported-models with a non-claude backend is a hard error', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'codex', claudeSupportedModels: 'claude-haiku-4-5' },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--claude-supported-models') && e.includes('codex')),
    `expected error mentioning --claude-supported-models and codex, got: ${r.errors.join(' | ')}`,
  );
});

test('claudeReasoning defaults ON when neither flag nor config sets it', () => {
  const r = mergeClientArgs({ token: 't', agentId: 'a', backend: 'claude' }, {});
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeReasoning, true);
});

test('--no-claude-reasoning flag turns the reasoning channel off', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', noClaudeReasoning: true },
    {},
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeReasoning, false);
});

test('backends.claude.reasoning:false turns the reasoning channel off', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude' },
    { backends: { claude: { reasoning: false } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeReasoning, false);
});

test('--no-claude-reasoning beats config reasoning:true', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', noClaudeReasoning: true },
    { backends: { claude: { reasoning: true } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeReasoning, false);
});

test('--no-claude-reasoning with a non-claude backend is a hard error', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'codex', noClaudeReasoning: true },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--no-claude-reasoning') && e.includes('codex')),
    `expected error mentioning --no-claude-reasoning and codex, got: ${r.errors.join(' | ')}`,
  );
});

test('claudeThinkingBudget is undefined when neither flag nor config sets it', () => {
  const r = mergeClientArgs({ token: 't', agentId: 'a', backend: 'claude' }, {});
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeThinkingBudget, undefined);
});

test('--claude-thinking-budget flag sets the budget', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', claudeThinkingBudget: 16000 },
    {},
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeThinkingBudget, 16000);
});

test('--claude-thinking-budget flag beats backends.claude.thinking_budget from config', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', claudeThinkingBudget: 16000 },
    { backends: { claude: { thinking_budget: 4000 } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeThinkingBudget, 16000);
});

test('backends.claude.thinking_budget fills in when the flag is absent', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude' },
    { backends: { claude: { thinking_budget: 4000 } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.claudeThinkingBudget, 4000);
});

test('--claude-thinking-budget with a non-claude backend is a hard error', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'codex', claudeThinkingBudget: 16000 },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--claude-thinking-budget') && e.includes('codex')),
    `expected error mentioning --claude-thinking-budget and codex, got: ${r.errors.join(' | ')}`,
  );
});

test('vicoopCodexReasoning defaults ON when neither flag nor config sets it', () => {
  const r = mergeClientArgs({ token: 't', agentId: 'a', backend: 'vicoop-codex' }, {});
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.vicoopCodexReasoning, true);
});

test('--no-vicoop-codex-reasoning flag turns the reasoning channel off', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'vicoop-codex', noVicoopCodexReasoning: true },
    {},
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.vicoopCodexReasoning, false);
});

test('backends.vicoop-codex.reasoning:false turns the reasoning channel off', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'vicoop-codex' },
    { backends: { 'vicoop-codex': { reasoning: false } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.vicoopCodexReasoning, false);
});

test('--no-vicoop-codex-reasoning beats config reasoning:true', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'vicoop-codex', noVicoopCodexReasoning: true },
    { backends: { 'vicoop-codex': { reasoning: true } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.vicoopCodexReasoning, false);
});

test('--codex-retry-stalled-tool-call resolves from flag, then config, and is codex-only (#207)', () => {
  assert.equal(parseFlags(['--codex-retry-stalled-tool-call']).ok, true);

  const off = mergeClientArgs({ token: 't', agentId: 'a', backend: 'codex' }, {});
  assert.equal(off.ok, true);
  if (off.ok) assert.equal(off.args.codexRetryStalledToolCall, undefined);

  const fromFlag = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'codex', codexRetryStalledToolCall: true },
    {},
  );
  assert.equal(fromFlag.ok, true);
  if (fromFlag.ok) assert.equal(fromFlag.args.codexRetryStalledToolCall, true);

  const fromConfig = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'codex' },
    { backends: { codex: { retry_stalled_tool_call: true } } },
  );
  assert.equal(fromConfig.ok, true);
  if (fromConfig.ok) assert.equal(fromConfig.args.codexRetryStalledToolCall, true);

  const wrongBackend = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', codexRetryStalledToolCall: true },
    {},
  );
  assert.equal(wrongBackend.ok, false);
  if (!wrongBackend.ok) {
    assert.ok(wrongBackend.errors.some((e) => e.includes('--codex-retry-stalled-tool-call')));
  }
});

test('--codex-retry-stalled-tool-call is rejected under the container runtime, from flag or config (#207)', () => {
  // Caller containers do not serve caller tools, so the retry could never
  // fire there. Accepting it would leave the operator with a silently inert
  // setting.
  const callerRuntime = { image: `sha256:${'a'.repeat(64)}`, stateDirectory: '/private/caller-state' };
  const containerConfig = { backends: { codex: { caller_runtime: callerRuntime } } };

  // The container setup itself is valid without the retry…
  assert.equal(
    mergeClientArgs({ token: 't', agentId: 'a', backend: 'codex', runtime: 'container' }, containerConfig).ok,
    true,
  );
  // …and rejected with it, whichever way it and the runtime were supplied.
  const cases = [
    mergeClientArgs(
      { token: 't', agentId: 'a', backend: 'codex', runtime: 'container', codexRetryStalledToolCall: true },
      containerConfig,
    ),
    mergeClientArgs(
      { token: 't', agentId: 'a', backend: 'codex', runtime: 'container' },
      { backends: { codex: { caller_runtime: callerRuntime, retry_stalled_tool_call: true } } },
    ),
    mergeClientArgs(
      { token: 't', agentId: 'a', backend: 'codex', codexRetryStalledToolCall: true },
      { backends: { codex: { runtime: 'container' as const, caller_runtime: callerRuntime } } },
    ),
  ];
  for (const r of cases) {
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.ok(
        r.errors.some(
          (e) => e.includes('--codex-retry-stalled-tool-call') && e.includes('requires the host runtime'),
        ),
        r.errors.join('\n'),
      );
    }
  }
  // An explicit `false` in config is not a request for the retry.
  assert.equal(
    mergeClientArgs(
      { token: 't', agentId: 'a', backend: 'codex', runtime: 'container' },
      { backends: { codex: { caller_runtime: callerRuntime, retry_stalled_tool_call: false } } },
    ).ok,
    true,
  );
});

test('--no-vicoop-codex-reasoning with a non-vicoop-codex backend is a hard error', () => {
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', noVicoopCodexReasoning: true },
    {},
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(
    r.errors.some((e) => e.includes('--no-vicoop-codex-reasoning') && e.includes('claude')),
    `expected error mentioning --no-vicoop-codex-reasoning and claude, got: ${r.errors.join(' | ')}`,
  );
});

test('parseFlags picks up --no-vicoop-codex-reasoning', () => {
  const r = parseFlags([
    '--token', 't',
    '--agentId', 'a',
    '--backend', 'vicoop-codex',
    '--no-vicoop-codex-reasoning',
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.flags.noVicoopCodexReasoning, true);
});

test('parseFlags picks up known flags', () => {
  const r = parseFlags([
    '--server', 'wss://x',
    '--token', 't',
    '--agentId', 'a',
    '--backend', 'claude',
    '--card', '/c.json',
    '--config', '/etc/vicoop/config.json',
    '--trusted-identity-issuers', 'did:web:issuer.example',
    '--runtime-name', 'work',
    '--claude-model', 'claude-opus-4-8',
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.flags.server, 'wss://x');
  assert.equal(r.flags.token, 't');
  assert.equal(r.flags.runtimeName, 'work');
  assert.equal(r.flags.claudeModel, 'claude-opus-4-8');
  assert.equal(r.flags.agentId, 'a');
  assert.equal(r.flags.backend, 'claude');
  assert.equal(r.flags.card, '/c.json');
  assert.equal(r.flags.config, '/etc/vicoop/config.json');
  assert.equal(r.flags.trustedIdentityIssuers, 'did:web:issuer.example');
});

test('parseFlags accepts --flag=value form (issue #189 §2)', () => {
  // Before optique the parser silently dropped `--backend=claude`, letting
  // it fall through to env then to `'echo'` — a confusing "wrong backend
  // ran" failure mode. Now it parses identically to the space-separated form.
  const r = parseFlags([
    '--server=wss://x',
    '--token=t',
    '--agentId=a',
    '--backend=claude',
    '--config=/etc/vicoop/config.json',
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.flags.server, 'wss://x');
  assert.equal(r.flags.backend, 'claude');
  assert.equal(r.flags.config, '/etc/vicoop/config.json');
});

test('parseFlags rejects unknown flags (no more silent drop)', () => {
  // Old hand-rolled parser silently ignored unknown flags — fine for some
  // CLIs but for this one it masked real typos because the daemon would
  // then fall through to `'echo'` with no error. Optique rejects unknown
  // input.
  const r = parseFlags(['--server', 'wss://x', '--unknown', 'value']);
  assert.equal(r.ok, false);
});

test('parseFlags promotes env-only knobs to first-class flags (issue #189 §1)', () => {
  // The new flags should parse and round-trip through DaemonFlags so the
  // backend factories receive them via DaemonArgs rather than reading
  // process.env directly.
  const r = parseFlags([
    '--cwd', '/workspaces/repo',
    '--codex-sandbox', 'workspace-write',
    '--openclaw-gateway', 'ws://gw:18789',
    '--openclaw-task-timeout-ms', '60000',
  ]);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.flags.cwd, '/workspaces/repo');
  assert.equal(r.flags.codexSandbox, 'workspace-write');
  assert.equal(r.flags.openclawGateway, 'ws://gw:18789');
  assert.equal(r.flags.openclawTaskTimeoutMs, 60000);
});

test('parseFlags fails when a known flag is missing its value', () => {
  // Trailing --config with no token after it should not silently set
  // config = undefined; report the missing value so the operator notices.
  const trailing = parseFlags(['--server', 'wss://x', '--config']);
  assert.equal(trailing.ok, false);
  if (trailing.ok) return;
  assert.match(trailing.error, /--config/);
});

test('parseFlags rejects invalid enum values (--codex-sandbox)', () => {
  // Type-safe enum checking happens at parse time; the old hand-rolled
  // parser punted this to `parseCodexSandboxMode` in cli.ts which exited
  // the process. Now it surfaces as a clean parse failure.
  const r = parseFlags(['--codex-sandbox', 'banana']);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.error, /codex-sandbox/);
});

test('mergeClientArgs trims and treats whitespace-only flag values as unset', () => {
  // Space-padded values from CLI should normalize to clean strings, and a
  // whitespace-only value should fall through to the next layer — matching
  // the same trim+drop semantics normalizeConfig applies to the config
  // layer.
  const r = mergeClientArgs(
    { server: '  wss://flag-padded  ', card: '   ' },
    { agent_id: 'agent-from-config', server_token: 't', backend: 'claude' },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.server, 'wss://flag-padded');
  assert.equal(r.args.token, 't');
  assert.equal(r.args.agentId, 'agent-from-config');
  // card was whitespace-only on flag, and config has none → resolves to
  // undefined (not empty string).
  assert.equal(r.args.card, undefined);
});

test('--cwd flag overrides the active backend\'s config cwd', () => {
  // Issue #189 §1: --cwd is a first-class flag. Config layer wins last.
  // After the per-backend → unified flag refactor the merge step scopes
  // the config fallback to whichever `--backend` is active.
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'claude', cwd: '/from-flag' },
    { backends: { claude: { cwd: '/from-config' } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.cwd, '/from-flag');
});

test('config backends.<active>.cwd is the only fallback (no env)', () => {
  // Issue #189 §5: env is out of the chain entirely. Setting CLAUDE_CWD
  // in process.env has no effect here.
  const previous = process.env.CLAUDE_CWD;
  process.env.CLAUDE_CWD = '/from-env';
  try {
    const r = mergeClientArgs(
      { token: 't', agentId: 'a', backend: 'claude' },
      { backends: { claude: { cwd: '/from-config' } } },
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.args.cwd, '/from-config');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CWD;
    else process.env.CLAUDE_CWD = previous;
  }
});

test('config backends.codex.cwd resolves when --backend codex is active', () => {
  // Mirror of the claude case: the unified flag resolution must pick the
  // correct per-backend config key based on the active backend selection.
  const r = mergeClientArgs(
    { token: 't', agentId: 'a', backend: 'codex' },
    { backends: { codex: { cwd: '/codex-from-config' }, claude: { cwd: '/claude-from-config' } } },
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.args.cwd, '/codex-from-config');
});

test('legacy daemon env vars remain ignored (identity trust is the sole compatibility exception)', () => {
  // The old chain consulted SERVER_URL / SERVER_TOKEN / AGENT_ID / BACKEND
  // / AGENT_CARD between flag and config. With env removed, these vars
  // must have no effect on the resolved daemon args.
  const env = {
    SERVER_URL: 'wss://from-env',
    SERVER_TOKEN: 'tok-env',
    AGENT_ID: 'agent-env',
    BACKEND: 'claude',
    AGENT_CARD: '/env/card.json',
  };
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    previous[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const r = mergeClientArgs({}, CONFIG);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    // Every field should reflect CONFIG, never the env value.
    assert.equal(r.args.server, CONFIG.server_url);
    assert.equal(r.args.token, CONFIG.server_token);
    assert.equal(r.args.agentId, CONFIG.agent_id);
    assert.equal(r.args.backend, CONFIG.backend);
    assert.equal(r.args.card, CONFIG.card);
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});


test('caller isolation without required configuration is rejected before backend startup', () => {
  for (const backend of ['claude', 'codex'] as const) {
    for (const source of ['flag', 'config']) {
      const result = mergeClientArgs(
        { token: 't', agentId: 'a', backend, ...(source === 'flag' ? { runtime: 'container' as const } : {}) },
        source === 'config' ? { backends: { [backend]: { runtime: 'container' } } } : {},
      );
      assert.equal(result.ok, false);
      if (!result.ok) assert.ok(result.errors.some((error) => error.includes('caller_runtime')));
    }
  }
});


test('Claude and Codex caller runtimes accept complete isolated configuration', () => {
  for (const backend of ['claude', 'codex'] as const) {
    const config = {backends:{[backend]:{runtime:'container' as const,caller_runtime:{image:`sha256:${'a'.repeat(64)}`,stateDirectory:'/private/caller-state'}}}};
    assert.equal(mergeClientArgs({token:'t',agentId:'a',backend},config).ok,true);
    assert.equal(mergeClientArgs({token:'t',agentId:'a',backend,cwd:'/host-workspace'},config).ok,false);
  }
});


test('CLI exposes only host and container, rejecting the retired caller-container name', () => {
  assert.equal(parseFlags(['--runtime', 'host']).ok, true);
  assert.equal(parseFlags(['--runtime', 'container']).ok, true);
  assert.equal(parseFlags(['--runtime', 'caller-container']).ok, false);
});


test('retired runtime-name CLI flag is rejected in host mode while stale config remains harmless', () => {
  const rejected = mergeClientArgs({ token: 't', agentId: 'a', backend: 'claude', runtime: 'host', runtimeName: 'old' }, {});
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.ok(rejected.errors.some(error => error.includes('--runtime-name is retired')));
  const host = mergeClientArgs({ token: 't', agentId: 'a', backend: 'claude', runtime: 'host' }, { backends: { claude: { runtime_name: 'old' } } });
  assert.equal(host.ok, true);
});

test('asset mounts and operator prompts require their supported effective runtime', () => {
  const base = {image:`sha256:${'a'.repeat(64)}`,stateDirectory:'/private/caller-state'};
  for (const extra of [{operatorInstructions:'Search assets.'}, {systemPrompt:'Search assets.'}, {operatorInstructionsFile:'instructions.md'}, {sharedBinds:[{name:'assets',source:'/srv/assets'}]}]) {
    const config = {backends:{claude:{caller_runtime:{...base,...extra}}}};
    assert.equal(mergeClientArgs({token:'t',agentId:'a',backend:'claude'},config).ok,false);
    assert.equal(mergeClientArgs({token:'t',agentId:'a',backend:'claude',runtime:'container'},config).ok,true);
  }
  for (const field of ['operatorInstructions','systemPrompt','operatorInstructionsFile']) {
    const config = {backends:{codex:{runtime:'container' as const,caller_runtime:{...base,[field]:'Search assets.'}}}};
    assert.equal(mergeClientArgs({token:'t',agentId:'a',backend:'codex'},config).ok,true);
    assert.equal(mergeClientArgs({token:'t',agentId:'a',backend:'codex',runtime:'host'},config).ok,false);
  }
});

test('saved OpenCode container runtime cannot fall back to host execution', () => {
  const result = mergeClientArgs({ token: 't', agentId: 'a' }, {
    backend: 'opencode', backends: { opencode: { runtime: 'container' } },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join(' '), /Container runtime is not supported by the opencode backend/);
});
