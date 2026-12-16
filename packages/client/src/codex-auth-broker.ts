import { isIPv4 } from 'node:net';
import semver from 'semver';
import { parseCodexCallerSettings, type CodexCallerSettings } from './codex-caller-settings.js';
import { BACKENDS_MANIFEST } from './backends-manifest.js';
import { readFileSync, existsSync } from 'node:fs';
import { validateHeaderName } from 'node:http';
import { responsesHeaderReferences } from './provider-environment.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createExecutionAuthBroker,
  BrokerRejection,
} from './execution-auth-broker.js';

export const CODEX_BROKER_VERSION_RANGE =
  BACKENDS_MANIFEST.codex.externalRuntimeSupportedRange!;
export function isSupportedCodexBrokerVersion(version: string): boolean {
  return semver.satisfies(version, CODEX_BROKER_VERSION_RANGE);
}

class InvalidCodexLogin extends Error {}

type ResponsesProvider = { endpoint: string; model: string };

export type CodexCredential = (
  | { kind: 'api-key' | 'oauth'; secret: string }
  | { kind: 'none'; secret?: never; responsesProvider: ResponsesProvider; responsesHeaders?: never }
) & {
  responsesHeaders?: Readonly<Record<string, string>>;
  accountId?: string;
  responsesProvider?: ResponsesProvider;
  azureEndpoint?: string;
  azureModel?: string;
  azureDeployment?: string;
};
export type CodexCredentialReader = () =>
  | CodexCredential
  | Promise<CodexCredential>;

// Explicit host-only Azure adapter. Caller input cannot select an upstream.
export function validateCodexAzureEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid Codex Azure endpoint'); }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash ||
      !/^[a-z0-9][a-z0-9-]*\.(?:openai\.azure\.com|services\.ai\.azure\.com)$/.test(url.hostname) ||
      !['/openai/v1', '/openai/v1/'].includes(url.pathname))
    throw new Error('Invalid Codex Azure endpoint; use https://RESOURCE.openai.azure.com/openai/v1');
  return url.origin + '/openai/v1';
}

function validateAzureModels(model: string | undefined, deployment: string | undefined): void {
  if (!model || !/^(?:gpt-[a-zA-Z0-9._-]+|o[134](?:-[a-zA-Z0-9._-]+)?)$/.test(model) || model.length > 128 ||
      !deployment || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(deployment))
    throw new Error('Azure Codex requires a supported logical model and a valid deployment name');
}

function privateHttpEndpoint(endpoint: string): string {
  // Validate the literal before URL can normalize shorthand, hex or octal IPv4.
  const match = /^http:\/\/(\[::1\]|[\d.]+):([1-9]\d{0,4})(\/[^@?#\\]*)?$/.exec(endpoint);
  const host = match?.[1];
  if (!match || !host || Number(match[2]) > 65535 || /[\x00-\x20\x7f]/.test(endpoint) ||
      !(host === '[::1]' || (isIPv4(host) && /^(?:127|10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(host))))
    throw new Error('Codex HTTP requires a loopback or RFC 1918 IP and explicit port');
  const path = match[3] ?? '/';
  if (new URL(endpoint).pathname !== path)
    throw new Error('Invalid Codex HTTP base path');
  // Retain explicit :80 for the broker's second validation.
  return endpoint.replace(/\/+$/, '');
}

function responsesProvider(endpoint?: string, model?: string, http = false): ResponsesProvider {
  if (!model || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(model))
    throw new Error('Codex Responses provider requires an explicit model ID');
  if (http) return { endpoint: privateHttpEndpoint(endpoint ?? ''), model };
  // Accept an HTTPS base URL with an optional path prefix. Append only the
  // broker's own routes. Keep credentials and query parameters out of the URL.
  if (!endpoint || !/^https:\/\/[^\s@?#\\]+$/i.test(endpoint))
    throw new Error('Codex Responses provider requires an HTTPS base URL');
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error('Invalid Codex Responses base URL'); }
  return { endpoint: url.href.replace(/\/+$/, ''), model };
}

// The broker owns routing, framing, authentication and its caller metadata.
const callerHeaders = ['user-agent', 'session_id', 'conversation_id', 'version'];
const reservedHeaders = new Set([
  ...callerHeaders, 'host', 'authorization', 'api-key', 'x-api-key', 'cookie', 'set-cookie',
  'connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect', 'content-length', 'content-type',
  'content-encoding', 'accept-encoding', 'chatgpt-account-id', 'openai-beta', 'originator',
]);

function readResponsesHeaders(env: NodeJS.ProcessEnv) {
  const refs = responsesHeaderReferences(env.VICOOP_CODEX_RESPONSES_EXTRA_HEADERS);
  const headers: Record<string, string> = Object.create(null);
  for (const [name, source] of Object.entries(refs)) {
    try { validateHeaderName(name); } catch { throw new Error('Invalid Codex Responses header name'); }
    const lower = name.toLowerCase();
    if (reservedHeaders.has(lower) || Object.hasOwn(headers, lower))
      throw new Error(`Reserved or duplicate Codex Responses header: ${name}`);
    const value = env[source];
    if (typeof value !== 'string' || !value.trim() || /[^\x20-\x7e]/.test(value))
      throw new Error(`Missing or invalid value for Codex Responses header: ${name}`);
    headers[lower] = value;
  }
  return { headers: Object.freeze(headers), sources: Object.values(refs) };
}

export function codexProviderAppServerArgs(credential?: CodexCredential): string[] | undefined {
  const model = credential?.responsesProvider?.model ?? credential?.azureModel;
  if (!model) return undefined;
  const args = ['app-server', '-c', `model=${JSON.stringify(model)}`];
  if (credential?.responsesProvider)
    args.push('-c', 'features.multi_agent=false', '-c', 'web_search="disabled"');
  return args;
}

// Apply the operator's restrictions on every app-server launch, including
// resumes. Only fixed CLI overrides can cross this boundary.
export function codexCallerAppServerArgs(
  credential?: CodexCredential,
  defaults: readonly string[] = ['app-server'],
  settings?: CodexCallerSettings,
): string[] {
  const selected = parseCodexCallerSettings(settings);
  const args = codexProviderAppServerArgs(credential) ?? [...defaults];
  if (selected?.features?.image_generation === false)
    args.push('-c', 'features.image_generation=false');
  if (selected?.skills?.bundled.enabled === false)
    args.push('-c', 'skills.bundled.enabled=false');
  return args;
}

// Select once, reread only that source, and never copy/refresh a login in Docker.
export function createCodexCredentialReader(
  env: NodeJS.ProcessEnv = process.env,
): CodexCredentialReader {
  const azureKeys = ['VICOOP_CODEX_AZURE_ENDPOINT', 'VICOOP_CODEX_AZURE_MODEL',
    'VICOOP_CODEX_AZURE_DEPLOYMENT', 'VICOOP_CODEX_AZURE_API_VERSION', 'AZURE_OPENAI_API_KEY',
    'AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_AUTH_TOKEN', 'AZURE_OPENAI_AD_TOKEN', 'AZURE_OPENAI_API_VERSION'];
  const responsesKeys = ['VICOOP_CODEX_RESPONSES_BASE_URL', 'VICOOP_CODEX_RESPONSES_MODEL', 'VICOOP_CODEX_RESPONSES_API_KEY',
    'VICOOP_CODEX_RESPONSES_EXTRA_HEADERS', 'VICOOP_CODEX_RESPONSES_AUTH', 'VICOOP_CODEX_RESPONSES_ALLOW_HTTP'];
  if (responsesKeys.some(key => env[key] !== undefined)) {
    const conflicts = [...azureKeys, 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_API_VERSION'];
    if (conflicts.some(key => env[key] !== undefined))
      throw new Error('Conflicting Codex Responses provider settings');
    const auth = env.VICOOP_CODEX_RESPONSES_AUTH;
    const allowHttp = env.VICOOP_CODEX_RESPONSES_ALLOW_HTTP;
    const http = auth === 'none' && allowHttp === 'true';
    if (!http && (auth !== undefined || allowHttp !== undefined))
      throw new Error('Codex HTTP requires both AUTH=none and ALLOW_HTTP=true');
    const provider = responsesProvider(env.VICOOP_CODEX_RESPONSES_BASE_URL, env.VICOOP_CODEX_RESPONSES_MODEL, http);
    const secret = env.VICOOP_CODEX_RESPONSES_API_KEY;
    if (http && (secret !== undefined || env.VICOOP_CODEX_RESPONSES_EXTRA_HEADERS !== undefined || env.CODEX_API_KEY !== undefined))
      throw new Error('Codex HTTP forbids API keys and extra headers');
    if (!http && (!secret || !/^[!-~]+$/.test(secret)))
      throw new Error('Host Codex Responses API key is unavailable');
    const { headers, sources } = readResponsesHeaders(env);
    if (http) conflicts.push('CODEX_API_KEY');
    const settings = [...responsesKeys, ...conflicts, ...sources].map(key => [key, env[key]] as const);
    return () => {
      if (settings.some(([key, value]) => env[key] !== value))
        throw new Error('Host Codex Responses configuration changed; restart the bridge');
      if (secret === undefined) return { kind: 'none', responsesProvider: { ...provider } };
      return { kind: 'api-key', secret, responsesProvider: { ...provider }, responsesHeaders: headers };
    };
  }
  if (azureKeys.some(key => env[key] !== undefined)) {
    if (!env.VICOOP_CODEX_AZURE_ENDPOINT || !env.AZURE_OPENAI_API_KEY ||
        !env.VICOOP_CODEX_AZURE_MODEL || !env.VICOOP_CODEX_AZURE_DEPLOYMENT ||
        env.OPENAI_API_KEY || env.OPENAI_BASE_URL || env.AZURE_OPENAI_ENDPOINT ||
        env.AZURE_OPENAI_AUTH_TOKEN || env.AZURE_OPENAI_AD_TOKEN || env.OPENAI_API_VERSION ||
        env.AZURE_OPENAI_API_VERSION ||
        (env.VICOOP_CODEX_AZURE_API_VERSION !== undefined && env.VICOOP_CODEX_AZURE_API_VERSION !== 'v1'))
      throw new Error('Azure Codex requires explicit bridge endpoint, model, deployment and API key; conflicting provider settings and non-v1 API versions are unsupported');
    const endpoint = validateCodexAzureEndpoint(env.VICOOP_CODEX_AZURE_ENDPOINT);
    const model = env.VICOOP_CODEX_AZURE_MODEL;
    const deployment = env.VICOOP_CODEX_AZURE_DEPLOYMENT;
    validateAzureModels(model, deployment);
    const initialKey = env.AZURE_OPENAI_API_KEY;
    if (/\s/.test(initialKey)) throw new Error('Host Azure OpenAI API key is unavailable');
    const pinnedKeys = [...azureKeys, 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'AZURE_OPENAI_ENDPOINT',
      'AZURE_OPENAI_AUTH_TOKEN', 'AZURE_OPENAI_AD_TOKEN', 'OPENAI_API_VERSION', 'AZURE_OPENAI_API_VERSION'];
    const initial = pinnedKeys.map(key => env[key]);
    return () => {
      if (pinnedKeys.some((key, index) => env[key] !== initial[index]))
        throw new Error('Host Azure Codex configuration changed; restart the bridge');
      return {kind: 'api-key', secret: initialKey, azureEndpoint: endpoint, azureModel: model, azureDeployment: deployment};
    };
  }
  if (env.OPENAI_BASE_URL)
    throw new Error(
      'Codex container authentication requires the direct OpenAI service',
    );
  if (env.OPENAI_API_KEY) {
    const initialKey = env.OPENAI_API_KEY;
    if (/\s/.test(initialKey))
      throw new Error('Host OpenAI API key is unavailable');
    return () => {
      const secret = env.OPENAI_API_KEY;
      if (!secret || /\s/.test(secret))
        throw new Error('Host OpenAI API key is unavailable');
      if (secret !== initialKey)
        throw new Error('Host OpenAI API key changed; restart the bridge');
      return { kind: 'api-key', secret };
    };
  }
  const config = join(
    env.CODEX_HOME || join(homedir(), '.codex'),
    'config.toml',
  );
  if (existsSync(config)) {
    for (const raw of readFileSync(config, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith('[')) break;
      if (
        /^profile\s*=/.test(line) ||
        (/^model_provider\s*=/.test(line) &&
          !/^model_provider\s*=\s*["']openai["']\s*(?:#.*)?$/.test(line))
      ) {
        throw new Error(
          'Codex container authentication supports only the default OpenAI provider, without a host config profile',
        );
      }
    }
  }
  const file = join(env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
  const read = (): CodexCredential => {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data.OPENAI_API_KEY && data.tokens?.access_token)
        throw new InvalidCodexLogin(
          'Host Codex login has conflicting API-key and OAuth credentials; select one login type',
        );
      if (data.OPENAI_API_KEY) {
        if (
          typeof data.OPENAI_API_KEY !== 'string' ||
          /\s/.test(data.OPENAI_API_KEY)
        )
          throw Error();
        return { kind: 'api-key', secret: data.OPENAI_API_KEY };
      }
      if (data.auth_mode !== 'chatgpt')
        throw new InvalidCodexLogin(
          'Host Codex login mode is unsupported; use an API key or a chatgpt login',
        );
      const secret = data.tokens?.access_token,
        accountId = data.tokens?.account_id;
      if (
        typeof secret !== 'string' ||
        !secret ||
        /\s/.test(secret) ||
        typeof accountId !== 'string' ||
        !accountId ||
        /\s/.test(accountId)
      )
        throw Error();
      const payload = JSON.parse(
        Buffer.from(secret.split('.')[1], 'base64url').toString(),
      );
      if (
        typeof payload.exp !== 'number' ||
        payload.exp * 1000 <= Date.now() + 30000
      )
        throw Error();
      return { kind: 'oauth', secret, accountId };
    } catch (error) {
      if (error instanceof InvalidCodexLogin) throw error;
      throw new Error(
        'Host Codex login is missing or expired; log in on the host and retry. The bridge does not refresh OAuth.',
      );
    }
  };
  const initial = read();
  return () => {
    const next = read();
    if (
      next.kind !== initial.kind ||
      next.accountId !== initial.accountId ||
      (initial.kind === 'api-key' && next.secret !== initial.secret)
    )
      throw new Error('Host Codex account changed; restart the bridge');
    return next;
  };
}

export function createCodexAuthBroker(opts: {
  credential: CodexCredentialReader;
  authentication: CodexCredential['kind'];
  upstream?: string;
  responsesProvider?: ResponsesProvider;
  azureEndpoint?: string;
  azureModel?: string;
  azureDeployment?: string;
  ttlMs?: number;
  timeoutMs?: number;
  maxRequests?: number;
  maxConcurrent?: number;
}) {
  const oauth = opts.authentication === 'oauth';
  const azure = opts.azureEndpoint ? new URL(validateCodexAzureEndpoint(opts.azureEndpoint)) : undefined;
  if (azure && oauth) throw new Error('Azure Codex requires API-key authentication');
  if (azure) validateAzureModels(opts.azureModel, opts.azureDeployment);
  else if (opts.azureModel || opts.azureDeployment) throw new Error('Azure Codex requires an endpoint');
  const custom = opts.responsesProvider && { ...opts.responsesProvider };
  const http = opts.authentication === 'none';
  if (http && !custom) throw new Error('Codex HTTP requires a dedicated Responses provider');
  if (custom && (azure || oauth || opts.upstream))
    throw new Error('Codex Responses provider requires a dedicated upstream');
  const customUrl = custom ? new URL(responsesProvider(custom.endpoint, custom.model, http).endpoint) : undefined;
  const origin = customUrl?.origin ?? azure?.origin ?? (oauth ? 'https://chatgpt.com' : 'https://api.openai.com');
  return createExecutionAuthBroker({
    ...opts,
    upstream: opts.upstream ?? origin,
    origins: [origin],
    pathPrefix: customUrl ? customUrl.pathname.replace(/\/$/, '') : azure ? azure.pathname : opts.upstream ? '' : oauth ? '/backend-api/codex' : '/v1',
    transformBody: azure ? data => ({ ...data, model: opts.azureDeployment }) :
      // Reserialize validated JSON so duplicate model keys cannot reach the provider.
      http ? data => data : undefined,
    allow(req) {
      // Built-in OpenAI tries WebSockets first. 426 selects its HTTP fallback
      // immediately; 403 causes repeated handshakes before falling back.
      if (
        req.method === 'GET' &&
        req.url === '/responses' &&
        req.headers.upgrade?.toLowerCase() === 'websocket'
      )
        return 426;
      return (
        req.method === 'POST' &&
        ['/responses', '/responses/compact'].includes(req.url ?? '') &&
        !req.headers['content-encoding']
      );
    },
    async prepare(req, data) {
      if (
        !data ||
        typeof data !== 'object' ||
        typeof data.model !== 'string' ||
        (custom ? data.model !== custom.model : !/^(gpt-|o[134](?:-|$))[a-zA-Z0-9._-]*$/.test(data.model)) ||
        (azure && data.model !== opts.azureModel) ||
        data.background === true
      )
        throw new BrokerRejection(403);
      if (
        data.max_output_tokens !== undefined &&
        (!Number.isInteger(data.max_output_tokens) ||
          data.max_output_tokens < 1 ||
          data.max_output_tokens > 128000)
      )
        throw new BrokerRejection(403);
      const credential = await opts.credential();
      if (
        credential.kind !== opts.authentication ||
        credential.responsesProvider?.endpoint !== custom?.endpoint ||
        credential.responsesProvider?.model !== custom?.model ||
        credential.azureEndpoint !== azure?.href.replace(/\/$/, '') ||
        credential.azureModel !== opts.azureModel ||
        credential.azureDeployment !== opts.azureDeployment
      )
        throw new BrokerRejection(503);
      if (http) {
        // Older Bun versions can honor HTTP_PROXY even with agent: false.
        if (credential.secret !== undefined || credential.responsesHeaders !== undefined ||
            (process.versions.bun && (process.env.HTTP_PROXY || process.env.http_proxy) &&
              !semver.satisfies(process.versions.bun, '>=1.4.2')))
          throw new BrokerRejection(503);
        return { 'content-type': 'application/json' };
      }
      if (!credential.secret || /\s/.test(credential.secret)) throw new BrokerRejection(503);
      const headers: Record<string, string> = {
        ...(custom ? credential.responsesHeaders : undefined),
        'content-type': 'application/json',
        ...(azure ? {'api-key': credential.secret} : {authorization: `Bearer ${credential.secret}`}),
      };
      if (oauth) {
        if (!credential.accountId || /\s/.test(credential.accountId))
          throw new BrokerRejection(503);
        headers['chatgpt-account-id'] = credential.accountId;
        headers['openai-beta'] = 'responses=experimental';
        headers.originator = 'codex_cli_rs';
      }
      for (const name of callerHeaders) {
        if (typeof req.headers[name] === 'string')
          headers[name] = req.headers[name];
      }
      return headers;
    },
  });
}

// ChatGPT's authenticated catalog is different from the embedded API catalog.
// Only non-secret model metadata crosses into the runtime, staged per execution.
export async function loadCodexModelCatalog(
  credential: CodexCredentialReader,
  version: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const auth = await credential();
  signal?.throwIfAborted();
  if (auth.kind !== 'oauth') return undefined;
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version))
    throw new Error('Invalid Codex version');
  const response = await fetchImpl(
    `https://chatgpt.com/backend-api/codex/models?client_version=${encodeURIComponent(
      version,
    )}`,
    {
      headers: {
        authorization: `Bearer ${auth.secret}`,
        'chatgpt-account-id': auth.accountId!,
        originator: 'codex_cli_rs',
      },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    },
  );
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Host Codex model catalog is unavailable');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body as any) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024)
      throw new Error('Codex model catalog exceeds limit');
    chunks.push(chunk);
  }
  signal?.throwIfAborted();
  const text = Buffer.concat(chunks).toString();
  if (text.includes(auth.secret))
    throw new Error('Invalid Codex model catalog');
  const parsed = JSON.parse(text);
  if (
    !Array.isArray(parsed.models) ||
    !parsed.models.length ||
    parsed.models.some((m: any) => typeof m.slug !== 'string')
  )
    throw new Error('Invalid Codex model catalog');
  return JSON.stringify({
    models: parsed.models.map((model: any) => ({
      ...model,
      supported_in_api: true,
      prefer_websockets: false,
      use_responses_lite: false,
    })),
  });
}
