import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { saveOwnerSession } from './owner-session.js';
import { runAgentRegister, runSetup, type AgentRegisterArgs, type SetupArgs } from './setup.js';
import { readConfig } from './config.js';

// `runSetup` now takes the parser's discriminated-union output. Tests
// construct that shape directly via this helper, which fills in the
// usual defaults and allows partial overrides per case.
function setupArgs(
  p: { clientName: string; allowedAgentIds: readonly string[] }
    & Partial<Omit<SetupArgs, 'action' | 'clientName' | 'allowedAgentIds'>>,
): SetupArgs {
  const {
    clientName, allowedAgentIds,
    callers = [], envFile, envFileAlias, server, token, json = false,
  } = p;
  return {
    action: 'setup',
    clientName,
    allowedAgentIds: [...allowedAgentIds],
    callers,
    envFile,
    envFileAlias,
    server,
    token,
    json,
  };
}

test('setup registers client with saved owner-session and writes daemon env', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-home-'));
  const envFile = join(tmpHome, 'vicoop-client.env');
  const calls: Array<{ url: string; body: string; authorization?: string }> = [];
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: 'owner@example.com',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    calls.push({
      url: typeof input === 'string' ? input : input.toString(),
      body: typeof init?.body === 'string' ? init.body : '',
      authorization: headers?.Authorization,
    });
    return new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'client-token',
            ownerPrincipal: 'google:123',
            allowedAgentIds: ['agent-1'],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
    envFile,
  }));

  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://bridge.test/graphql');
  assert.equal(calls[0].authorization, 'Bearer vbc_owner_test');
  assert.match(calls[0].body, /registerClient/);
  const envBody = readFileSync(envFile, 'utf8');
  // `. vicoop-client.env` must propagate to the daemon (see #134) — `export`
  // — AND values are single-quoted so shell metacharacters in operator input
  // can't trigger expansion when sourced.
  assert.match(envBody, /^export SERVER_URL='wss:\/\/bridge\.test'$/m);
  assert.match(envBody, /^export SERVER_TOKEN='client-token'$/m);
  assert.match(envBody, /^export AGENT_ID='agent-1'$/m);
  assert.match(stderr, /client_id\s+client-1/);
  // Updated banner reflects "token is persisted, not displayed" — setup
  // writes it to config.json by default and only --json prints it.
  assert.match(stderr, /The CLIENT_TOKEN is one-time/);
  assert.match(stderr, /setup persists it to the canonical config/);
  assert.match(stderr, /WARNING: no callers configured/);
});

test('setup configures callers when requested', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-callers-'));
  const calls: Array<{ url: string; body: string; authorization?: string; method?: string }> = [];
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: 'owner@example.com',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({
      url,
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : '',
      authorization: headers?.Authorization,
    });
    if (url.endsWith('/graphql')) {
      return new Response(JSON.stringify({
        data: {
          registerClient: {
            clientWithToken: {
              id: 'client-1',
              token: 'client-token',
              ownerPrincipal: 'google:123',
              allowedAgentIds: ['agent-1'],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      agent_id: 'agent-1',
      principal: 'eth:0x1111111111111111111111111111111111111111',
      allowed_callers: ['eth:0x1111111111111111111111111111111111111111'],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
    callers: ['eth:0x1111111111111111111111111111111111111111'],
  }));

  assert.equal(code, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://bridge.test/graphql');
  assert.equal(calls[1].url, 'https://bridge.test/admin-api/agents/agent-1/callers');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].authorization, 'Bearer vbc_owner_test');
  assert.deepEqual(JSON.parse(calls[1].body), {
    principal: 'eth:0x1111111111111111111111111111111111111111',
  });
  assert.match(stderr, /Configured caller for agent-1/);
  assert.doesNotMatch(stderr, /WARNING: no callers configured/);
});

test('setup writes client token before caller configuration can fail', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-callers-fail-'));
  const envFile = join(tmpHome, 'vicoop-client.env');
  const calls: Array<{ url: string; method?: string }> = [];
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: 'owner@example.com',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({ url, method: init?.method });
    if (url.endsWith('/graphql')) {
      return new Response(JSON.stringify({
        data: {
          registerClient: {
            clientWithToken: {
              id: 'client-1',
              token: 'client-token',
              ownerPrincipal: 'google:123',
              allowedAgentIds: ['agent-1'],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'not allowed' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
    callers: ['eth:0x1111111111111111111111111111111111111111'],
    envFile,
  }));

  assert.equal(code, 1);
  assert.equal(calls.length, 2);
  assert.match(readFileSync(envFile, 'utf8'), /^export SERVER_TOKEN='client-token'$/m);
  assert.match(stderr, /Wrote env block/);
  assert.match(stderr, /add-caller failed for agent-1 \(403\): not allowed/);
});

test('setup requires explicit bridge and token to be passed together', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-explicit-pair-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: 'owner@example.com',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('fetch should not be called for incomplete explicit credentials');
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  assert.equal(await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
    server: 'https://other-bridge.test',
  })), 1);
  assert.match(stderr, /Pass --server and --token together/);

  stderr = '';
  assert.equal(await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
    token: 'vbc_owner_other',
  })), 1);
  assert.match(stderr, /Pass --server and --token together/);
});

test('setup prompts for login when no owner-session is available', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-no-auth-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  // Pin `resolveConfigDir()` to a known empty tmpdir via VICOOP_HOME so the
  // "no owner-session on disk" path is exercised even on CI hosts that have
  // an exported `XDG_CONFIG_HOME` (Linux runners). Without this, the resolver
  // would route loadOwnerSession() at a populated XDG dir and skip the
  // login-prompt branch we're asserting on; the test would then fall through
  // to a real device-flow `fetch`, fail the network call, and surface
  // "fetch failed" on stderr instead of the prompt.
  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousToken = process.env.VICOOP_OWNER_TOKEN;
  const previousBridge = process.env.VICOOP_BRIDGE;
  process.env.HOME = tmpHome;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.VICOOP_OWNER_TOKEN;
  delete process.env.VICOOP_BRIDGE;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    if (previousToken === undefined) delete process.env.VICOOP_OWNER_TOKEN;
    else process.env.VICOOP_OWNER_TOKEN = previousToken;
    if (previousBridge === undefined) delete process.env.VICOOP_BRIDGE;
    else process.env.VICOOP_BRIDGE = previousBridge;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const code = await runSetup(setupArgs({ clientName: 'test client', allowedAgentIds: ['agent-1'] }));

  assert.equal(code, 1);
  assert.match(stderr, /vicoop-client auth login --server/);
});

test('setup writes config.json by default and preserves operator-edited fields', async (t) => {
  // Verify the #137 consolidation: a vanilla `setup` (no --write-env-file)
  // persists server_url / server_token / agent_id into the canonical
  // config.json, AND merges into any pre-existing config the operator may
  // have edited (e.g. backends.claude.settings) instead of clobbering it.
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-config-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  // Pre-existing config with operator-edited backend settings — must survive
  // the setup re-run. writeConfig is used directly to seed state (we're
  // checking setup merges, not setup creates).
  const { writeConfig } = await import('./config.js');
  const configPath = join(process.env.VICOOP_HOME, 'config.json');
  writeConfig(configPath, {
    backend: 'claude',
    backends: {
      claude: { settings: { sandbox: { enabled: true } } },
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'fresh-token',
            ownerPrincipal: 'google:123',
            allowedAgentIds: ['agent-1'],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
  }));

  assert.equal(code, 0);
  const after = readConfig(configPath);
  assert.deepEqual(after, {
    server_url: 'wss://bridge.test',
    server_token: 'fresh-token',
    agent_id: 'agent-1',
    backend: 'claude',
    backends: {
      claude: { settings: { sandbox: { enabled: true } } },
    },
  });
  assert.match(stderr, new RegExp(`Wrote ${configPath.replace(/[/\\]/g, '[/\\\\]')}`));
});

test('setup --json suppresses config.json write for scripting', async (t) => {
  // The --json contract is "no disk side effects, raw response on stdout" so
  // scripts (CI, pipelines) can compose without leaking state.
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-json-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'json-token',
            ownerPrincipal: 'google:123',
            allowedAgentIds: ['agent-1'],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stdout = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  t.mock.method(process.stderr, 'write', () => true);

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
    json: true,
  }));

  assert.equal(code, 0);
  // No config.json on disk.
  assert.equal(readConfig(join(process.env.VICOOP_HOME, 'config.json')), null);
  // Token surfaced through stdout JSON.
  const parsed = JSON.parse(stdout) as { client_token?: string };
  assert.equal(parsed.client_token, 'json-token');
});

test('setup refuses to overwrite agent_id with empty when bridge returns no allowed_agent_ids', async (t) => {
  // Defense-in-depth: the server contract guarantees a non-empty allowed_agent_ids
  // (the operator passed --agent-ids and the mutation echoes them back), but if
  // a buggy/tampered response ever returns [], we'd otherwise wipe a populated
  // agent_id in config.json with "" and break the daemon on next start.
  // Fail loud + leave the prior config intact.
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-empty-agent-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  // Pre-existing config that must NOT be overwritten with an empty agent_id.
  const { writeConfig } = await import('./config.js');
  const configPath = join(process.env.VICOOP_HOME, 'config.json');
  writeConfig(configPath, {
    server_url: 'wss://old',
    server_token: 'old-token',
    agent_id: 'still-valid-agent',
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'fresh-token',
            ownerPrincipal: 'google:123',
            // Empty allowed_agent_ids — the misbehaviour we're guarding against.
            allowedAgentIds: [],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  // The empty allowed_agent_ids array passes the upstream `!response.allowedAgentIds`
  // truthy check, so it reaches `writeConfigForSetup`'s guard. That's the
  // defense-in-depth point — fail loud instead of writing an empty agent_id.
  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['still-valid-agent'],
  }));
  assert.equal(code, 1);
  assert.match(
    stderr,
    /registerClient returned no allowed_agent_ids/,
    'expected writeConfigForSetup guard message',
  );

  const after = await import('./config.js').then((m) => m.readConfig(configPath));
  assert.deepEqual(after, {
    server_url: 'wss://old',
    server_token: 'old-token',
    agent_id: 'still-valid-agent',
  });
});

test('setup preserves operator-added / future-version keys via raw round-trip', async (t) => {
  // normalizeConfig drops top-level keys it doesn't know about. If setup
  // round-tripped through that, an operator who added (say) a future
  // `telemetry` block in config.json would lose it on every setup re-run.
  // The merge path therefore uses `readConfigRaw` and writes the raw
  // object back; assert the unknown keys survive both top-level and
  // nested-under-backends.
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-preserve-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const configPath = join(process.env.VICOOP_HOME, 'config.json');
  mkdirSync(process.env.VICOOP_HOME, { recursive: true, mode: 0o700 });
  // Hand-edited config with two kinds of unknown keys: a future top-level
  // section (`experimental`) and an unknown subkey of a known backend
  // (`backends.claude.future_flag`). Both should survive the round trip.
  writeFileSync(configPath, JSON.stringify({
    server_url: 'wss://old',
    backend: 'claude',
    backends: {
      claude: {
        settings: { sandbox: { enabled: true } },
        future_flag: 'keep me',
      },
    },
    experimental: { otel_endpoint: 'http://otel:4317' },
  }));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'fresh-token',
            ownerPrincipal: 'google:123',
            allowedAgentIds: ['agent-1'],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  t.mock.method(process.stderr, 'write', () => true);

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
  }));
  assert.equal(code, 0);

  const after = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  assert.equal(after.server_url, 'wss://bridge.test');
  assert.equal(after.server_token, 'fresh-token');
  assert.equal(after.agent_id, 'agent-1');
  assert.equal(after.backend, 'claude');
  assert.deepEqual(after.experimental, { otel_endpoint: 'http://otel:4317' });
  assert.deepEqual(
    (after.backends as Record<string, unknown>).claude,
    { settings: { sandbox: { enabled: true } }, future_flag: 'keep me' },
  );
});

test('setup: env-file write failure does NOT trip the canonical-recovery block', async (t) => {
  // Two distinct failure surfaces deserve distinct UX:
  //   - canonical persistence failed → token was lost, dump it to stderr
  //   - env-file emission failed but canonical succeeded → token is safe in
  //     config.json, warn with manual-copy instructions instead of the
  //     "token not persisted" recovery block.
  // This test exercises the latter by pointing --write-env-file at an
  // existing directory, which makes openSync('wx') fail with EISDIR.
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-envfail-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  // Make the requested env-file path collide with a directory so the
  // atomic write trips EISDIR.
  const { mkdirSync } = await import('node:fs');
  const envFile = join(tmpHome, 'a-directory.env');
  mkdirSync(envFile);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'fresh-token',
            ownerPrincipal: 'google:123',
            allowedAgentIds: ['agent-1'],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
    envFile,
  }));
  assert.equal(code, 1);

  // Canonical persisted — assert the token is on disk under VICOOP_HOME.
  const after = readConfig(join(process.env.VICOOP_HOME, 'config.json'));
  assert.equal(after?.server_token, 'fresh-token');
  assert.equal(after?.agent_id, 'agent-1');

  // Warning explains config is safe + how to recover without rotating the
  // token. Crucially, the "[recovery] canonical persistence failed"
  // wording is NOT printed — that's the misleading message we removed.
  assert.match(stderr, /--write-env-file .* failed/);
  assert.match(stderr, /CLIENT_TOKEN was persisted/);
  assert.match(stderr, /would mint a NEW CLIENT_TOKEN/);
  assert.doesNotMatch(stderr, /\[recovery\] canonical persistence failed/);
});

test('agent register --enable-telemetry persists telemetry:on; a re-run without it leaves the opt-in intact', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-register-telemetry-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  // Mint succeeds; an API key is auto-minted (no --caller) — both go through
  // the same fetch mock, which just echoes a generic success for any POST.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const body = String(init?.body ?? '');
    if (body.includes('registerClient')) {
      return new Response(JSON.stringify({
        data: {
          registerClient: {
            clientWithToken: {
              id: 'client-1',
              token: 'fresh-token',
              ownerPrincipal: 'google:123',
              allowedAgentIds: ['agent-1'],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // apikey mint endpoint
    return new Response(JSON.stringify({
      agent_id: 'agent-1',
      key_id: 'k1',
      principal: 'apikey:k1',
      api_key: 'secret',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const configPath = join(process.env.VICOOP_HOME, 'config.json');

  // First run WITH the flag: telemetry persisted as 'on', disclosure printed.
  assert.equal(
    await runAgentRegister(agentRegisterArgs({ agentId: 'agent-1', enableTelemetry: true })),
    0,
  );
  assert.equal(readConfig(configPath)?.telemetry, 'on');
  assert.match(stderr, /Telemetry: ON/);

  // Second run WITHOUT the flag must NOT silently flip the prior opt-in off.
  stderr = '';
  assert.equal(
    await runAgentRegister(agentRegisterArgs({ agentId: 'agent-1', enableTelemetry: false })),
    0,
  );
  assert.equal(readConfig(configPath)?.telemetry, 'on');
  // The no-flag disclosure is phrased around what this command did, not the
  // resulting state — so it never falsely claims telemetry is off.
  assert.match(stderr, /Telemetry was not enabled by this command/);
});

test('setup refuses to overwrite an existing-but-malformed config.json', async (t) => {
  // The merge path leans on readConfig returning the prior file's parsed
  // shape. If the file exists but is malformed (operator hand-edited it into
  // broken JSON), readConfig returns null and the prior `?? {}` fallback
  // would silently start from empty — wiping any backend defaults the
  // operator had added before the typo. Refuse + tell them what to fix.
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-malformed-'));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  const previousVicoop = process.env.VICOOP_HOME;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = previousVicoop;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  // Pre-write a broken config.json (truncated JSON).
  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const configPath = join(process.env.VICOOP_HOME, 'config.json');
  mkdirSync(process.env.VICOOP_HOME, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, '{not json');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'fresh-token',
            ownerPrincipal: 'google:123',
            allowedAgentIds: ['agent-1'],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });

  const code = await runSetup(setupArgs({
    clientName: 'test client',
    allowedAgentIds: ['agent-1'],
  }));
  assert.equal(code, 1);
  // Preflight refuses to mint a token before registerClient runs, so the
  // operator doesn't end up with an unrecoverable bridge registration whose
  // token they never got to see.
  assert.match(stderr, /refusing to mint a token we cannot save/);
  // Broken file left untouched so the operator can inspect it.
  assert.equal(readFileSync(configPath, 'utf8'), '{not json');
});

test('setup quotes env values so shell metacharacters cannot trigger expansion', async (t) => {
  // The bridge echoes the requested agent id back in `allowed_agent_ids`. If an
  // operator (or some compromised path between them and `setup`) feeds an id
  // containing shell metacharacters, sourcing the generated env file must not
  // run them. Use a deliberately ugly id with `$()`, backticks, and a literal
  // single quote to exercise the close-escape-reopen path.
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-setup-quote-'));
  const envFile = join(tmpHome, 'vicoop-client.env');
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  const previousHome = process.env.HOME;
  process.env.HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const evilId = "a'b$(touch /tmp/pwned)`c";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      data: {
        registerClient: {
          clientWithToken: {
            id: 'client-1',
            token: 'tok',
            ownerPrincipal: 'google:123',
            allowedAgentIds: [evilId],
          },
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  t.mock.method(process.stderr, 'write', () => true);

  const code = await runSetup(setupArgs({
    clientName: 't',
    allowedAgentIds: [evilId],
    envFile,
  }));
  assert.equal(code, 0);

  const body = readFileSync(envFile, 'utf8');
  // Single-quoted literal with embedded `'` escaped as `'\''`. The expansion
  // forms `$()` and backticks survive verbatim inside the single quotes;
  // they only run if a future change drops the quoting.
  assert.match(body, /^export AGENT_ID='a'\\''b\$\(touch \/tmp\/pwned\)`c'$/m);
  // The AGENT_ID line must open with a single quote immediately after `=`.
  // Anything else (a bare letter, `$`, backtick) means the value escaped the
  // quoted literal and would be evaluated on `. vicoop-client.env`.
  assert.doesNotMatch(body, /^export AGENT_ID=[^']/m);
});

// ---- New `agent register` surface (#224) -----------------------------------

function agentRegisterArgs(
  p: { agentId: string }
    & Partial<Omit<AgentRegisterArgs, 'action' | 'agentId'>>,
): AgentRegisterArgs {
  const {
    agentId,
    callers = [], backend,
    cwd, runtime, runtimeName, claudeSettingsFile, codexSandbox,
    openclawGateway, openclawGatewayToken, openclawAgent,
    openclawOpenaiCompatAgent, openclawTaskTimeoutMs,
    envFile, envFileAlias, server, token, json = false,
    enableTelemetry = false,
  } = p;
  return {
    action: 'agent-register',
    agentId,
    callers,
    backend,
    cwd,
    runtime,
    runtimeName,
    claudeSettingsFile,
    codexSandbox,
    openclawGateway,
    openclawGatewayToken,
    openclawAgent,
    openclawOpenaiCompatAgent,
    openclawTaskTimeoutMs,
    enableTelemetry,
    envFile,
    envFileAlias,
    server,
    token,
    json,
  };
}

// The test-context fixture type is intentionally permissive — node:test's
// real TestContext.mock.method signature is heavily overloaded and not
// portable across versions, so the fixture just relies on the runtime
// shape it actually uses.
function installAgentRegisterFixture(t: TestContext): {
  tmpHome: string;
  envFile: string;
  calls: Array<{ url: string; method?: string; body: string }>;
  stderr: () => string;
} {
  const tmpHome = mkdtempSync(join(tmpdir(), 'vicoop-agent-register-'));
  const envFile = join(tmpHome, 'vicoop-client.env');
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));

  // Pin both `VICOOP_HOME` and `HOME` so `resolveConfigDir()` lands inside the
  // tmp dir on every host. Clearing `XDG_CONFIG_HOME` matters on CI runners
  // (Linux) where it is exported by default — otherwise the config write goes
  // to `$XDG_CONFIG_HOME/vicoop/config.json` while the assertion reads
  // `${tmpHome}/.vicoop/config.json` and sees `null`.
  const prevHome = process.env.HOME;
  const prevVicoop = process.env.VICOOP_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = tmpHome;
  process.env.VICOOP_HOME = join(tmpHome, '.vicoop');
  delete process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevVicoop === undefined) delete process.env.VICOOP_HOME;
    else process.env.VICOOP_HOME = prevVicoop;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
  });

  saveOwnerSession({
    bridge: 'https://bridge.test',
    token: 'vbc_owner_test',
    principal_id: 'google:123',
    email: 'owner@example.com',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    saved_at: new Date().toISOString(),
  });

  const calls: Array<{ url: string; method?: string; body: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({
      url,
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    if (url.endsWith('/graphql')) {
      return new Response(JSON.stringify({
        data: {
          registerClient: {
            clientWithToken: {
              id: 'reg-uuid-1',
              token: 'agent-token-1',
              ownerPrincipal: 'google:123',
              allowedAgentIds: ['codex-Mac'],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // auto-minted API key (no --caller path)
    if (url.endsWith('/apikeys')) {
      return new Response(JSON.stringify({
        agent_id: 'codex-Mac',
        key_id: 'AUTOKEY1',
        principal: 'apikey:AUTOKEY1',
        api_key: 'vbc_caller_AUTOSECRET1',
        label: 'auto (agent register)',
        expires_at: '2027-06-01T00:00:00.000Z',
        allowed_callers: ['apikey:AUTOKEY1'],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // caller add success
    return new Response(JSON.stringify({
      agent_id: 'codex-Mac', principal: 'eth:0xabc', allowed_callers: ['eth:0xabc'],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let stderr = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  return { tmpHome, envFile, calls, stderr: () => stderr };
}

test('agent register calls registerClient with a 1-element allowedAgentIds and writes config', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac', envFile: fix.envFile,
  }));

  assert.equal(code, 0);
  // graphql register, then the auto-minted API key (no --caller given).
  assert.equal(fix.calls.length, 2);
  assert.equal(fix.calls[0].url, 'https://bridge.test/graphql');
  assert.equal(fix.calls[1].url, 'https://bridge.test/admin-api/agents/codex-Mac/apikeys');
  assert.equal(fix.calls[1].method, 'POST');
  // Server-side 1:1 enforcement (#219) means the array must contain exactly
  // one id; the new flag is singular so this is the natural shape.
  // GraphQL mutation body is JSON-encoded, so inner double quotes appear
  // escaped as \" — accept either form.
  assert.match(fix.calls[0].body, /allowedAgentIds:\[\\"codex-Mac\\"\]/);
  // `--name` was removed; the daemon defaults `clientName` to the agent id
  // (server schema still requires a non-empty name). Asserts the fallback.
  assert.match(fix.calls[0].body, /clientName:\\"codex-Mac\\"/);

  const config = readConfig(join(fix.tmpHome, '.vicoop', 'config.json'));
  assert.deepEqual(config, {
    server_url: 'wss://bridge.test',
    server_token: 'agent-token-1',
    agent_id: 'codex-Mac',
  });
});

test('agent register stderr surfaces agent-first labels (agent_id, AGENT_TOKEN)', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac',
  }));

  assert.equal(code, 0);
  const out = fix.stderr();
  // Operator-supplied agent_id (not the server's registration UUID) is the
  // primary identifier in the success block.
  assert.match(out, /agent_id\s+codex-Mac/);
  // The `name` line was removed alongside `--name`; the field would have just
  // echoed the agent id back, so dropping it kills the redundancy.
  assert.doesNotMatch(out, /^\s*name\s/m);
  assert.match(out, /The AGENT_TOKEN is one-time/);
  assert.match(out, /agent register persists it to the canonical config/);
  // Recovery hint and "add caller" pointer also use the new vocabulary.
  assert.match(out, /vicoop-client agent callers add/);
  // The legacy CLIENT_TOKEN label should not appear on this surface.
  assert.doesNotMatch(out, /CLIENT_TOKEN/);
  assert.doesNotMatch(out, /client_id\b/);
  // No --caller was given, so instead of the old public-agent warning the
  // command auto-mints an API key and prints the one-time secret.
  assert.doesNotMatch(out, /no callers configured/);
  assert.match(out, /Minted an API key for codex-Mac/);
  assert.match(out, /vbc_caller_AUTOSECRET1/);
});

test('agent register --json keeps the registerClient fields and adds auto-minted api_keys', async (t) => {
  const fix = installAgentRegisterFixture(t);
  let stdout = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac', json: true,
  }));

  assert.equal(code, 0);
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  // Existing scripts depend on these field names; #224 explicitly keeps the
  // JSON shape stable across the rename. The new `api_keys` field is additive.
  assert.equal(parsed.intent, 'client_register');
  assert.equal(parsed.client_token, 'agent-token-1');
  assert.equal(parsed.client_id, 'reg-uuid-1');
  assert.deepEqual(parsed.allowed_agent_ids, ['codex-Mac']);
  // No --caller given → the one-time API key rides along in the same payload
  // so scripted callers can capture it without a second command.
  assert.deepEqual(parsed.api_keys, [
    {
      agent_id: 'codex-Mac',
      key_id: 'AUTOKEY1',
      principal: 'apikey:AUTOKEY1',
      api_key: 'vbc_caller_AUTOSECRET1',
      label: 'auto (agent register)',
      expires_at: '2027-06-01T00:00:00.000Z',
      allowed_callers: ['apikey:AUTOKEY1'],
    },
  ]);
});

test('agent register configures callers when --caller is passed', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac',
    callers: ['eth:0xabc'],
  }));

  assert.equal(code, 0);
  assert.equal(fix.calls.length, 2);
  assert.equal(fix.calls[1].method, 'POST');
  assert.equal(
    fix.calls[1].url,
    'https://bridge.test/admin-api/agents/codex-Mac/callers',
  );
});

test('agent register --backend persists the backend choice into config.json', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac', backend: 'codex',
  }));

  assert.equal(code, 0);
  const config = readConfig(join(fix.tmpHome, '.vicoop', 'config.json'));
  assert.deepEqual(config, {
    server_url: 'wss://bridge.test',
    server_token: 'agent-token-1',
    agent_id: 'codex-Mac',
    backend: 'codex',
  });
});

test('agent register without --backend leaves the existing backend field intact', async (t) => {
  const fix = installAgentRegisterFixture(t);

  // Pre-seed an operator-edited config.json with a backend choice already set,
  // then run register without --backend. The backend field must survive the
  // credential rewrite so re-running register to rotate a token doesn't wipe
  // the operator's prior setup.
  const configPath = join(fix.tmpHome, '.vicoop', 'config.json');
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ backend: 'claude' }, null, 2));

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac',
  }));

  assert.equal(code, 0);
  const config = readConfig(configPath);
  assert.equal(config?.backend, 'claude');
});

// ---- Per-backend defaults (#284 follow-up) --------------------------------

test('agent register --backend codex with --cwd/--codex-sandbox/--runtime writes backends.codex', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac',
    backend: 'codex',
    cwd: '/tmp/wks',
    codexSandbox: 'workspace-write',
    runtime: 'host',
  }));

  assert.equal(code, 0);
  const config = readConfig(join(fix.tmpHome, '.vicoop', 'config.json'));
  assert.equal(config?.backend, 'codex');
  assert.deepEqual(config?.backends?.codex, {
    cwd: '/tmp/wks',
    sandbox_mode: 'workspace-write',
    runtime: 'host',
  });
});

test('agent register --backend claude with --claude-settings-file embeds the parsed JSON', async (t) => {
  const fix = installAgentRegisterFixture(t);
  const settingsPath = join(fix.tmpHome, 'claude-settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] } }, null, 2),
  );

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'claude-Mac',
    backend: 'claude',
    claudeSettingsFile: settingsPath,
    cwd: '/work',
  }));

  assert.equal(code, 0);
  const config = readConfig(join(fix.tmpHome, '.vicoop', 'config.json'));
  assert.equal(config?.backend, 'claude');
  assert.deepEqual(config?.backends?.claude, {
    cwd: '/work',
    settings: { permissions: { allow: ['Bash(ls:*)'] } },
  });
});

test('agent register --backend openclaw writes the openclaw slot with gateway/token/agent', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'oc-1',
    backend: 'openclaw',
    openclawGateway: 'ws://127.0.0.1:18789',
    openclawGatewayToken: 'oc-tok',
    openclawAgent: 'main',
    openclawOpenaiCompatAgent: 'compat',
    openclawTaskTimeoutMs: 60_000,
  }));

  assert.equal(code, 0);
  const config = readConfig(join(fix.tmpHome, '.vicoop', 'config.json'));
  assert.deepEqual(config?.backends?.openclaw, {
    gateway_url: 'ws://127.0.0.1:18789',
    gateway_token: 'oc-tok',
    agent: 'main',
    openai_compat_agent: 'compat',
    task_timeout_ms: 60_000,
  });
});

test('agent register only touches the active backend slot, preserving others', async (t) => {
  const fix = installAgentRegisterFixture(t);

  // Pre-seed claude + openclaw slots; the codex register call must leave
  // them untouched while populating its own slot.
  const configPath = join(fix.tmpHome, '.vicoop', 'config.json');
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    backends: {
      claude: { cwd: '/old/claude' },
      openclaw: { gateway_url: 'ws://old' },
    },
  }, null, 2));

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac',
    backend: 'codex',
    cwd: '/new/codex',
  }));

  assert.equal(code, 0);
  const config = readConfig(configPath);
  assert.deepEqual(config?.backends?.claude, { cwd: '/old/claude' });
  assert.deepEqual(config?.backends?.openclaw, { gateway_url: 'ws://old' });
  assert.deepEqual(config?.backends?.codex, { cwd: '/new/codex' });
});

test('agent register merges into the existing active-backend slot instead of replacing it', async (t) => {
  const fix = installAgentRegisterFixture(t);

  // Operator already set sandbox_mode via the entrypoint wizard or by hand;
  // a follow-up register --backend codex --cwd /foo should keep sandbox_mode
  // while adding cwd — the slot is a shallow merge, not an all-or-nothing
  // replace.
  const configPath = join(fix.tmpHome, '.vicoop', 'config.json');
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    backends: { codex: { sandbox_mode: 'workspace-write' } },
  }, null, 2));

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac',
    backend: 'codex',
    cwd: '/foo',
  }));

  assert.equal(code, 0);
  const config = readConfig(configPath);
  assert.deepEqual(config?.backends?.codex, {
    cwd: '/foo',
    sandbox_mode: 'workspace-write',
  });
});

test('agent register rejects backend-specific flags when --backend is missing', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'codex-Mac',
    codexSandbox: 'workspace-write',
  }));

  assert.equal(code, 1);
  // Fail-fast guard: no GraphQL call should have happened.
  assert.equal(fix.calls.length, 0);
  assert.match(fix.stderr(), /--codex-sandbox requires --backend to be set/);
});

test('agent register rejects --codex-sandbox when --backend claude is set', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'claude-Mac',
    backend: 'claude',
    codexSandbox: 'workspace-write',
  }));

  assert.equal(code, 1);
  assert.equal(fix.calls.length, 0);
  assert.match(fix.stderr(), /--codex-sandbox is not supported by --backend claude/);
});

test('agent register rejects --cwd with --backend echo (echo has no spawn child)', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'echo-1',
    backend: 'echo',
    cwd: '/tmp',
  }));

  assert.equal(code, 1);
  assert.equal(fix.calls.length, 0);
  assert.match(fix.stderr(), /--cwd is not supported by --backend echo/);
});

test('agent register surfaces a clear error when --claude-settings-file points at invalid JSON', async (t) => {
  const fix = installAgentRegisterFixture(t);
  const badPath = join(fix.tmpHome, 'bad.json');
  writeFileSync(badPath, '{ this is not json');

  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'claude-Mac',
    backend: 'claude',
    claudeSettingsFile: badPath,
  }));

  assert.equal(code, 1);
  assert.equal(fix.calls.length, 0);
  assert.match(fix.stderr(), /--claude-settings-file.*invalid JSON/);
});

// ---- Legacy `setup` alias: deprecation warning -----------------------------

test('legacy setup prints a stderr deprecation warning pointing at agent register', async (t) => {
  const fix = installAgentRegisterFixture(t);

  const code = await runSetup(setupArgs({
    clientName: 'codex on Mac', allowedAgentIds: ['codex-Mac'],
  }));

  assert.equal(code, 0);
  assert.match(
    fix.stderr(),
    /vicoop-client setup.*deprecated.*vicoop-client agent register --agent-id ID/s,
  );
  // Old vocabulary stays present on the legacy surface (back-compat for scripts
  // that parse stderr) — only the new path uses agent-first labels.
  assert.match(fix.stderr(), /client_id\s+reg-uuid-1/);
  assert.match(fix.stderr(), /The CLIENT_TOKEN is one-time/);
});


test('agent register rejects shared-container cwd/name configuration', async (t) => {
  installAgentRegisterFixture(t);
  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'isolated', backend: 'codex', runtime: 'container', runtimeName: 'shared',
  }));
  assert.equal(code, 1);
});

test('agent register persists the OpenCode backend and its host workspace', async t => {
  const fix = installAgentRegisterFixture(t);
  const code = await runAgentRegister(agentRegisterArgs({
    agentId: 'my-opencode', backend: 'opencode', cwd: '/workspace',
  }));
  assert.equal(code, 0);
  const config = readConfig(join(fix.tmpHome, '.vicoop', 'config.json'));
  assert.equal(config?.backend, 'opencode');
  assert.deepEqual(config?.backends?.opencode, { cwd: '/workspace' });
});
