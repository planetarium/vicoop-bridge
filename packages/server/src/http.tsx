import { iterateInArtifactReadScope, openArtifactReadScope } from './artifact-read-scope.js';
import { bodyLimit } from 'hono/body-limit';
import { UploadDescriptor, MANAGED_FILE_PREFIX, MANAGED_FILES_CAPABILITY } from '@vicoop-bridge/protocol';
import { AttachmentError, attachmentScope, type ManagedFiles } from './managed-files.js';
import { renderAttachments } from './attachment-response.js';
import { ApprovalDecision, OPERATION_APPROVAL_EXTENSION_URI } from '@vicoop-bridge/protocol';
import { transferAgent } from './agent-transfer.js';
import { authorizeRequesterApproval, RequesterDecisionBody, requesterApprovalResponse } from './requester-approvals.js';
import path from 'node:path';
import fs from 'node:fs';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { serveStatic } from '@hono/node-server/serve-static';
import { stream } from 'hono/streaming';
import { html } from 'hono/html';
import { cors } from 'hono/cors';
import { sentry } from '@sentry/hono/node';
import * as Sentry from '@sentry/hono/node';
import {
  A2XServer,
  createSSEStream,
  DefaultRequestHandler,
  HttpJsonRequestHandler,
  JSONParseError,
  InvalidRequestError,
  InvalidParamsError,
  MethodNotFoundError,
  TaskNotFoundError,
  toHttpJsonErrorResponse,
  type AgentCardV03,
  type AgentCardV10,
  type HttpJsonResponse,
  type RequestContext,
} from '@a2x/sdk';
import { PUBLIC_TASK_PROFILE, taskListAccess } from './task-access.js';
import { partToA2X } from './parts.js';
import { executionWriter, markMessageRequest } from './execution-marker.js';
import { detachableSseStream } from './detachable-stream.js';
import type { ClientConnection, Registry } from './registry.js';
import { createAdminA2XServer } from './admin.js';
import { getAdminWallets, isAdmin } from './admin-scope.js';
import { requestUsage, UsageRpcError } from './usage-rpc.js';
import {
  AdminApiError,
  addCaller,
  addFederatedCaller,
  clearX402Pricing,
  countNonTerminalTasks,
  deleteClientForOwner,
  getX402Pricing,
  getRequesterApprovalPolicy,
  setRequesterApprovalPolicy,
  issueAgentApiKey,
  listActiveAgents,
  listCallers,
  listClientsForOwner,
  removeCaller,
  removeFederatedCaller,
  setX402Pricing,
} from './admin-api.js';
import {
  AGENT_UNAVAILABLE_RETRY_AFTER_SECONDS,
  agentAuthMiddleware,
  classifyMissingAgent,
  getAgentConn,
  getCaller,
  newRejectionId,
  rejectAgentRequest,
} from './agent-auth.js';
import { CALLER_TOKEN_PREFIX, OWNER_SESSION_PREFIX, verifySessionToken } from './auth/caller-token.js';
import { mountOperationRegistry, operationPolicyRefs, type OperationPolicyRef } from './operation-registry.js';
import { matchingOperationNames, operationCallerScheme } from './operation-callers.js';
import { directOperationGrants, mountOperations, type OperationDefinition } from './operations.js';
import { mountDeviceFlow } from './auth/device-flow.js';
import { mountDeviceUi } from './auth/device-ui.js';
import { mountTokenRevocation } from './auth/revoke.js';
import { mountSiweExchange } from './auth/siwe-exchange.js';
import {
  A2A_EXTENSIONS_HEADER,
  A2A_EXTENSIONS_LEGACY_HEADER,
  parseA2AExtensionsHeader,
} from './a2a-extensions.js';
import type { GoogleConfig } from './auth/google-oauth.js';
import type { Sql } from './db.js';
import { Landing } from './landing.js';
import { logEvent } from './log.js';
import { buildAgentA2XServer, type AgentA2XOptions } from './agent-card.js';
import {
  PostgresIdentityReplayStore,
  SafeDidWebResolver,
  canonicalAgentMention,
  prepareIdentityVcAtBoundary,
  type DidDocumentResolver,
  type IdentityReplayStore,
} from './identity-vc/index.js';
import { IDENTITY_VC_PRESENTED_METADATA_KEY } from './identity-vc/types.js';
import {
  PostgresTaskStore,
  parsePersistRequestEnvelope,
} from './postgres-task-store.js';
import {
  buildLandingDirectory,
  mountWellKnown,
  type ConnectionPair,
  type WellKnownDeps,
} from './well-known.js';
import { mountTokenExchangeRoutes } from './oauth/token-exchange/routes.js';
import { createMentionableOAuthProfile } from './oauth/profiles/mentionable-v0.1.js';
import { createMentionableResourceProfile } from './oauth/profiles/mentionable-authorization.js';
import {
  authorizeTokenExchangeOperation,
  parseTokenExchangeHttpJsonOperation,
  parseTokenExchangeJsonRpcOperation,
  type TokenExchangeOperation,
} from './oauth/token-exchange/authorization.js';

export interface ServerHttpOptions {
  attachments?: ManagedFiles;
  publicationAuthority?: import('./outbound-signature.js').PublicationAuthority;
  operationPolicies?: OperationDefinition[];
  registry: Registry;
  publicUrl?: string;
  db: Sql;
  google?: GoogleConfig;     // absent = device flow endpoints disabled
  deviceFlowStateSecret?: string;
  // Test seams for deterministic identity VC verification. Production uses
  // the SSRF-safe did:web resolver and Postgres replay store below.
  identityVc?: {
    resolver?: DidDocumentResolver;
    replayStore?: IdentityReplayStore;
    now?: () => Date;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Drop caller-supplied `_`-prefixed keys from `message.metadata` in place at
 * the HTTP boundary. The `_*` convention marks bridge-internal context
 * (`_principalId`, `_bearerToken`, `_email`) that downstream code — the
 * executor's binding stamp, the admin executor's auth resolve — treats as
 * trusted. Without this strip, a caller could put `_principalId:
 * eth:victim` in their request body and it would (on public agents, where
 * the auth middleware doesn't inject one) flow through to the task binding
 * and downstream `task_*` logs as if it had been verified.
 *
 * Mutates `message.metadata` so the existing downstream code (which reads
 * `message.metadata` directly) sees the scrubbed object. Removes the
 * metadata field entirely when only `_*` keys were present, so the WS frame
 * keeps its pre-existing wire shape for messages that arrived bare.
 *
 * Exported for unit tests.
 */
export function stripCallerSuppliedInternalKeys(message: Record<string, unknown>): void {
  if (!isRecord(message.metadata)) return;
  for (const key of Object.keys(message.metadata)) {
    if (key.startsWith('_')) {
      delete (message.metadata as Record<string, unknown>)[key];
    }
  }
  if (Object.keys(message.metadata).length === 0) {
    delete message.metadata;
  }
}

export function createHttpApp(opts: ServerHttpOptions): Hono {
  const app = new Hono();
  const identityVcResolver = opts.identityVc?.resolver ?? new SafeDidWebResolver();
  const identityVcReplayStore =
    opts.identityVc?.replayStore ?? new PostgresIdentityReplayStore(opts.db);

  // Sentry request tracing + error capture. Sentry.init() runs in instrument.ts
  // (imported first in cli.ts); register this before any other middleware so it
  // wraps the entire request lifecycle and captures errors from app.onError.
  app.use(sentry(app));

  // The deployed admin UI lives at the same origin as the bridge (mounted
  // under /admin), but during local dev it runs on Vite. Reflect the
  // request Origin so cross-origin XHR from the dev UI works without
  // baking a wildcard into the response. `credentials: true` is needed
  // because A2XClient sends `Authorization: Bearer ...` headers.
  app.use(
    '*',
    cors({
      origin: (origin) => origin ?? '',
      allowHeaders: [
        'Authorization',
        'Content-Type',
        'A2A-Version',
        A2A_EXTENSIONS_HEADER,
        A2A_EXTENSIONS_LEGACY_HEADER,
      ],
      // PUT is here for /admin-api/agents/:id/x402. Without it a browser
      // client (the Vite dev UI) fails preflight even though the CLI's Node
      // fetch, which sends no preflight, gets through.
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      credentials: true,
      maxAge: 600,
    }),
  );


  // The built-in admin agent and every connected client agent get distinct
  // owner-scoped views of the same Postgres table. A handler can therefore
  // never resolve another agent's task by taskId.
  const { handler: adminHandler, a2xServer: adminA2X } = createAdminA2XServer({
    db: opts.db,
    registry: opts.registry,
    publicUrl: opts.publicUrl,
  });
  const adminCard = adminA2X.getAgentCard() as AgentCardV03;
  const persistRequestEnvelope = parsePersistRequestEnvelope(
    process.env.A2A_PERSIST_REQUEST_ENVELOPE,
  );

  // Per-agent A2XServer cache. Rebuilds on caller-/agent-change so the
  // card reflects the latest connection state.
  const agentCache = new Map<string, A2XServer>();
  const handlerCache = new Map<string, DefaultRequestHandler>();
  const agentV1Cache = new Map<string, A2XServer>();
  const handlerV1Cache = new Map<string, DefaultRequestHandler>();
  const httpJsonV1Cache = new Map<string, HttpJsonRequestHandler>();

  // Device flow endpoints (/oauth/device/code, /oauth/token) are only mounted
  // when Google OAuth is fully configured. Surface this to the agent card and
  // the agent-auth error hint so SIWE-only deployments don't point callers at
  // non-existent endpoints.
  const deviceFlowEnabled = Boolean(opts.google && opts.publicUrl);
  const tokenExchangeProfiles = [createMentionableOAuthProfile({ resolver: identityVcResolver })];
  const tokenExchangeResourceProfiles = [createMentionableResourceProfile()];
  const cardPolicies = new Map<string, readonly OperationPolicyRef[]>();
  async function loadPolicies(conn: ClientConnection) {
    if (opts.operationPolicies) return opts.operationPolicies;
    if (!conn.agentCard.capabilities?.extensions?.some(e => e.uri === OPERATION_APPROVAL_EXTENSION_URI)) return [];
    return operationPolicyRefs(opts.db, conn.agentId);
  }
  // Only the names and ownership epoch affect discovery. Reload on discovery
  // and negotiation, so separate replicas don't rely on cache notifications.
  async function refreshPolicies(conn: ClientConnection) {
    const { ownerPrincipal, ownerRevision, allowedCallers } = conn;
    const policies = await loadPolicies(conn);
    if (opts.registry.getAgent(conn.agentId) !== conn || conn.ownerPrincipal !== ownerPrincipal ||
        conn.ownerRevision !== ownerRevision || conn.allowedCallers !== allowedCallers) {
      throw new HTTPException(503, { message: 'Agent connection changed; retry the request' });
    }
    if (JSON.stringify(cardPolicies.get(conn.agentId) ?? []) !== JSON.stringify(policies)) {
      invalidateAgent(conn.agentId);
      cardPolicies.set(conn.agentId, policies);
    }
    return policies;
  }
  const agentCardOpts = (conn: ClientConnection): AgentA2XOptions => ({
    publicUrl: opts.publicUrl,
    attachments: opts.attachments,
    operationPolicies: cardPolicies.get(conn.agentId) ?? [],
    readOperationPolicies: loadPolicies,
    deviceFlowEnabled,
    db: opts.db,
  });

  function getAgentForConn(conn: ClientConnection): A2XServer {
    const cached = agentCache.get(conn.agentId);
    if (cached) return cached;
    const taskStore = new PostgresTaskStore(opts.db, {
      persistRequestEnvelope,
      ownerAgent: conn.agentId,
      listAccess: () => taskListAccess.getStore(),
    });
    const a2x = buildAgentA2XServer(conn, taskStore, opts.registry, agentCardOpts(conn));
    agentCache.set(conn.agentId, a2x);
    return a2x;
  }

  function getHandlerForConn(conn: ClientConnection): DefaultRequestHandler {
    const cached = handlerCache.get(conn.agentId);
    if (cached) return cached;
    const handler = new DefaultRequestHandler(getAgentForConn(conn));
    handlerCache.set(conn.agentId, handler);
    return handler;
  }

  function getAgentV1ForConn(conn: ClientConnection): A2XServer {
    const cached = agentV1Cache.get(conn.agentId);
    if (cached) return cached;
    const taskStore = new PostgresTaskStore(opts.db, {
      persistRequestEnvelope,
      ownerAgent: conn.agentId,
      listAccess: () => taskListAccess.getStore(),
    });
    const a2x = buildAgentA2XServer(conn, taskStore, opts.registry, {
      ...agentCardOpts(conn),
      protocolVersion: '1.0',
    });
    agentV1Cache.set(conn.agentId, a2x);
    return a2x;
  }

  function getHandlerV1ForConn(conn: ClientConnection): DefaultRequestHandler {
    const cached = handlerV1Cache.get(conn.agentId);
    if (cached) return cached;
    const handler = new DefaultRequestHandler(getAgentV1ForConn(conn));
    handlerV1Cache.set(conn.agentId, handler);
    return handler;
  }

  function getHttpJsonV1ForConn(conn: ClientConnection): HttpJsonRequestHandler {
    const cached = httpJsonV1Cache.get(conn.agentId);
    if (cached) return cached;
    const handler = new HttpJsonRequestHandler(getHandlerV1ForConn(conn), {
      basePath: `/agents/${conn.agentId}/v1`,
    });
    httpJsonV1Cache.set(conn.agentId, handler);
    return handler;
  }

  // Invalidate cached A2XServer + handler when allowedCallers changes so
  // the rendered card reflects the updated security fields.
  function invalidateAgent(agentId: string) {
    agentCache.delete(agentId);
    handlerCache.delete(agentId);
    agentV1Cache.delete(agentId);
    handlerV1Cache.delete(agentId);
    httpJsonV1Cache.delete(agentId);
    cardPolicies.delete(agentId);
  }
  opts.registry.onCallerChange(invalidateAgent);
  opts.registry.onAgentChange(invalidateAgent);

  // Log label for a message/stream response, which outlives its connection;
  // undefined for every other operation.
  function streamDetach(conn: ClientConnection, operation: TokenExchangeOperation | undefined,
    transport: string): Record<string, unknown> | undefined {
    return operation?.name === 'message.stream'
      ? { agentId: conn.agentId, transport, ...(operation.taskId !== undefined ? { taskId: operation.taskId } : {}) }
      : undefined;
  }

  const isEventStream = (value: unknown): value is AsyncGenerator<unknown> =>
    !!value && typeof value === 'object' && Symbol.asyncIterator in (value as object);

  // Run an agent request inside an artifact read scope (artifact-read-scope.ts):
  // reads of offloaded bytes stay reserved until the response has been built,
  // and a streaming request is marked so the store does not read bytes back on
  // the SDK's per-event writes. `streamOf`/`withStream` locate the event
  // stream when it is nested inside the handler's result.
  async function inArtifactReadScope<T, R>(
    handle: () => Promise<T>,
    respond: (result: T) => R | Promise<R>,
    streamOf: (result: T) => unknown = (result) => result,
    withStream: (result: T, stream: AsyncGenerator<unknown>) => T = (_result, stream) => stream as T,
  ): Promise<R> {
    const scope = openArtifactReadScope();
    try {
      let result: T = await scope.run(handle);
      const events = streamOf(result);
      if (isEventStream(events)) {
        scope.streaming = true;
        result = withStream(result, iterateInArtifactReadScope(scope, events));
      }
      return await scope.run(() => respond(result));
    } finally {
      scope.close();
    }
  }

  // `detach` (message/stream only): keep the execution running if the client
  // disconnects — see detachable-stream.ts. Other streams (resubscribe) keep
  // ending with their connection.
  async function handleHandlerResult(result: unknown, c: Context, detach?: Record<string, unknown>) {
    if (result && typeof result === 'object' && Symbol.asyncIterator in (result as object)) {
      const iter = result as AsyncGenerator<unknown>;
      c.header('Content-Type', 'text/event-stream');
      c.header('Cache-Control', 'no-cache');
      c.header('Connection', 'keep-alive');
      if (detach) return c.body(detachableSseStream(iter, { label: detach }));
      return stream(c, async (s) => {
        for await (const chunk of iter) {
          await s.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
      });
    }
    return c.json(result as Record<string, unknown>);
  }

  function handleHttpJsonResponse(response: HttpJsonResponse, detach?: Record<string, unknown>): Response {
    const headers = { ...response.headers, 'A2A-Version': '1.0' };
    if (
      response.body &&
      typeof response.body === 'object' &&
      Symbol.asyncIterator in response.body
    ) {
      const events = response.body as AsyncGenerator<unknown>;
      // Same error event shape as the SDK's createSSEStream.
      return new Response(detach
        ? detachableSseStream(events, { label: detach,
          errorEvent: (err) => ({ error: err instanceof Error ? err.message : 'Unknown error' }) })
        : createSSEStream(events), {
        status: response.status,
        headers,
      });
    }
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers,
    });
  }

  function getRequestContext(c: Context): RequestContext {
    const url = new URL(c.req.url);
    const headers = Object.fromEntries(c.req.raw.headers.entries());
    const queryVersion = url.searchParams.get('A2A-Version');
    if (queryVersion !== null && !('a2a-version' in headers)) {
      headers['a2a-version'] = queryVersion;
    }
    return {
      headers,
      query: Object.fromEntries(url.searchParams.entries()),
    };
  }

  async function readAgentJsonRpcBody(c: Context): Promise<Record<string, unknown> | Response> {
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: new JSONParseError().toJSONRPCError() });
    }
    // The SDK reparses strings. Only pass the object inspected by our
    // authorization and metadata preparation to the SDK, never another JSON text.
    if (!isRecord(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string'
      || !body.method || body.id === undefined) {
      return c.json({
        jsonrpc: '2.0', id: null,
        error: new InvalidRequestError('Invalid JSON-RPC 2.0 request').toJSONRPCError(),
      });
    }
    return body;
  }

  async function prepareAgentRequestBody(
    body: unknown,
    c: Context,
    caller: ReturnType<typeof getCaller>,
    conn: ClientConnection,
    transport: 'jsonrpc' | 'http-json',
  ): Promise<void> {
    if (!isRecord(body)) return;
    // Select the SDK's carrier by transport, never by caller-supplied fields.
    const request = transport === 'jsonrpc' ? body.params : body;
    if (!isRecord(request)) return;
    const message = isRecord(request.message) ? request.message : undefined;
    if (!message) return;

    // `@a2x/sdk` creates a task from the request-level metadata before the
    // executor sees the message. Scrub caller-owned internal lookalikes here,
    // then stamp the same verified binding on both carriers so the TaskStore
    // can persist it atomically in the initial INSERT.
    stripCallerSuppliedInternalKeys(request);

    const requestedExtensions = [
      ...parseA2AExtensionsHeader(c.req.header(A2A_EXTENSIONS_HEADER)),
      ...parseA2AExtensionsHeader(c.req.header(A2A_EXTENSIONS_LEGACY_HEADER)),
    ];
    if (requestedExtensions.length > 0) {
      const existing = Array.isArray(message.extensions)
        ? message.extensions.filter((value: unknown): value is string => typeof value === 'string')
        : [];
      message.extensions = [...new Set([...existing, ...requestedExtensions])];
    }

    const scheme = caller && operationCallerScheme(caller);
    const operationNames = scheme
      ? matchingOperationNames(conn, await refreshPolicies(conn), scheme) : [];
    const directGrants = caller && !caller.tokenExchange && operationNames.length
      ? directOperationGrants(conn.allowedCallers, caller) : [];
    let directGrantKey: string | undefined = directGrants[0];
    if (directGrantKey && caller && typeof message.taskId === 'string' &&
        requestedExtensions.includes(OPERATION_APPROVAL_EXTENSION_URI)) {
      // A continuation uses the original grant. A removed and re-added grant
      // cannot revive this task's proposal rights.
      const [origin] = await opts.db<{ operation_grant_key: string }[]>`
        SELECT t.operation_grant_key FROM infra.a2a_tasks t JOIN agents a ON a.id=t.owner_agent
        WHERE t.owner_agent=${conn.agentId} AND t.task_id=${message.taskId}
          AND t.owner_principal=${caller.principalId} AND t.operation_owner_revision=a.owner_revision
          AND t.operation_grant_key=ANY(${directGrants}::text[])
          AND infra.operation_grant_active(t.operation_grant_key, a.allowed_callers)`;
      directGrantKey = origin?.operation_grant_key;
    }
    if (Array.isArray(message.extensions) && message.extensions.includes(OPERATION_APPROVAL_EXTENSION_URI)) {
      const card = getAgentForConn(conn).getAgentCard() as AgentCardV03;
      // Message.extensions describes the content. Only the transport activation
      // header opts this turn into offering the proposal tool.
      if ((caller?.tokenExchange || directGrantKey) && operationNames.length &&
          requestedExtensions.includes(OPERATION_APPROVAL_EXTENSION_URI) &&
          card.capabilities.extensions?.some(ext => ext.uri === OPERATION_APPROVAL_EXTENSION_URI)) {
        c.header(A2A_EXTENSIONS_HEADER, OPERATION_APPROVAL_EXTENSION_URI, { append: true });
        c.header(A2A_EXTENSIONS_LEGACY_HEADER, OPERATION_APPROVAL_EXTENSION_URI, { append: true });
      } else {
        message.extensions = message.extensions.filter(uri => uri !== OPERATION_APPROVAL_EXTENSION_URI);
      }
    }

    stripCallerSuppliedInternalKeys(message);
    const identityResult = await prepareIdentityVcAtBoundary(message, {
      conn,
      expectedDomain: canonicalAgentMention(conn.agentId, opts.publicUrl),
      resolver: identityVcResolver,
      replayStore: identityVcReplayStore,
      ...(opts.identityVc?.now !== undefined ? { now: opts.identityVc.now } : {}),
    });
    for (const rejection of identityResult.rejections) {
      logEvent('identity_vc_rejected', {
        agentId: conn.agentId,
        code: rejection.code,
      });
    }
    if (identityResult.accepted > 0) {
      logEvent('identity_vc_verified', {
        agentId: conn.agentId,
        count: identityResult.accepted,
      });
    }
    // Normalize after identity verification, before the SDK can echo the input
    // in an immediate/initial response or persist it in task history. Preserve
    // malformed non-object values for the existing request-validation path.
    if (Array.isArray(message.parts)) {
      message.parts = message.parts.map((part) =>
        part !== null && typeof part === 'object' && !Array.isArray(part) ? partToA2X(part) : part);
    }
    if (caller === undefined) {
      // Public access is an explicit creation-time policy, never a fallback
      // for historical rows that happen to have no recorded principal.
      request.metadata = {
        ...(isRecord(request.metadata) ? request.metadata : {}),
        _authorizationProfile: PUBLIC_TASK_PROFILE,
      };
      message.metadata = {
        ...(isRecord(message.metadata) ? message.metadata : {}),
        _authorizationProfile: PUBLIC_TASK_PROFILE,
      };
    }
    if (caller !== undefined) {
      const authorizationMetadata = {
        _principalId: caller.principalId,
        ...(directGrantKey ? { _operationGrantKey: directGrantKey } : {}),
        ...(caller.actorId !== undefined ? { _actorId: caller.actorId } : {}),
        ...(caller.tokenExchange?.allowedCaller !== undefined
          ? { _authorizationKey: caller.tokenExchange.allowedCaller }
          : {}),
        ...(caller.tokenExchange?.profileId !== undefined
          ? { _authorizationProfile: caller.tokenExchange.profileId }
          : {}),
      };
      request.metadata = {
        ...(isRecord(request.metadata) ? request.metadata : {}),
        ...authorizationMetadata,
      };
      const existingAttestations =
        isRecord(message.metadata) &&
        Array.isArray(message.metadata[IDENTITY_VC_PRESENTED_METADATA_KEY])
          ? message.metadata[IDENTITY_VC_PRESENTED_METADATA_KEY]
          : [];
      message.metadata = {
        ...(isRecord(message.metadata) ? message.metadata : {}),
        ...authorizationMetadata,
        ...(caller.tokenExchange?.attestations !== undefined
          ? {
              [IDENTITY_VC_PRESENTED_METADATA_KEY]: [
                ...existingAttestations,
                ...caller.tokenExchange.attestations,
              ],
            }
          : {}),
      };
    }
  }

  async function enforceTaskOperation(
    c: Context,
    caller: ReturnType<typeof getCaller>,
    operation: TokenExchangeOperation | undefined,
    responseFormat: 'jsonrpc' | 'http-json',
    requestId: unknown = null,
  ): Promise<Response | undefined> {
    const result = await authorizeTokenExchangeOperation(
      opts.db,
      getAgentConn(c).agentId,
      caller,
      operation,
      tokenExchangeResourceProfiles,
    );
    if (result.ok) return undefined;
    const rejectionId = newRejectionId();
    logEvent(caller?.tokenExchange ? 'oauth_token_exchange_request_rejected' : 'task_operation_rejected', {
      agentId: getAgentConn(c).agentId,
      operation: operation?.name,
      reason: result.reason,
      rejectionId,
    });
    if (result.reason === 'task_not_accessible') {
      if (responseFormat === 'jsonrpc') {
        return c.json({ jsonrpc: '2.0', id: requestId,
          error: { code: -32001, message: 'Task not found', data: { rejectionId } } });
      }
      return handleHttpJsonResponse(toHttpJsonErrorResponse(
        new TaskNotFoundError('Task not found', { rejectionId }),
      ));
    }
    if (result.reason === 'anonymous_task_list_not_allowed') {
      return rejectAgentRequest(c, responseFormat, 403, -32001,
        'Anonymous task listing is not allowed', rejectionId);
    }
    if (!caller?.tokenExchange && (result.reason === 'unknown_operation' || result.reason === 'missing_task_id')) {
      const error = result.reason === 'unknown_operation'
        ? new MethodNotFoundError('Operation not supported')
        : new InvalidParamsError('Task method requires a task ID');
      if (responseFormat === 'jsonrpc') {
        return c.json({ jsonrpc: '2.0', id: requestId,
          error: { ...error.toJSONRPCError(), data: { rejectionId } } });
      }
      return handleHttpJsonResponse(toHttpJsonErrorResponse(error));
    }
    return rejectAgentRequest(
      c,
      responseFormat,
      403,
      -32001,
      'Federated token is not authorized for this operation',
      rejectionId,
    );
  }

  function recordAgentRequest(
    c: Context,
    conn: ClientConnection,
    caller: ReturnType<typeof getCaller>,
  ): void {
    logEvent('agent_request', {
      agentId: conn.agentId,
      backend: conn.backendKind ?? 'inline',
      ownerEmail: conn.ownerEmail ?? undefined,
      hasAuth: !!c.req.header('Authorization'),
      ...(caller !== undefined
        ? {
            principalId: caller.principalId,
            ...(caller.email ? { callerEmail: caller.email } : {}),
          }
        : {}),
    });
    Sentry.getActiveSpan()?.setAttributes({
      'bridge.agent': conn.agentId,
      'bridge.backend': conn.backendKind ?? 'inline',
      'bridge.caller': caller?.principalId ?? 'public',
    });
  }

  // Derive the public hostname once. Used both for SIWE domain verification
  // and for the Mentionable / WebFinger surface, which keys lookups on the
  // bridge's external hostname.
  let siweDomain: string | undefined;
  if (opts.publicUrl) {
    try {
      siweDomain = new URL(opts.publicUrl).hostname;
    } catch {
      throw new Error(
        `PUBLIC_URL "${opts.publicUrl}" is not a valid URL — cannot configure SIWE domain verification or well-known Mentionable routes`,
      );
    }
  }

  mountOperations(app, opts.db, opts.operationPolicies, siweDomain);
  mountOperationRegistry(app, opts.db, authOwnerSession);

  if (opts.publicUrl) {
    mountTokenExchangeRoutes(app, {
      sql: opts.db,
      publicUrl: opts.publicUrl,
      profiles: tokenExchangeProfiles,
      passThroughOtherGrants: deviceFlowEnabled,
      ...(deviceFlowEnabled
        ? {
            additionalGrantTypes: ['urn:ietf:params:oauth:grant-type:device_code'],
            additionalTokenEndpointAuthMethods: ['none'],
            deviceAuthorizationEndpoint: `${opts.publicUrl.replace(/\/$/, '')}/oauth/device/code`,
          }
        : {}),
      ...(opts.identityVc?.now !== undefined ? { now: opts.identityVc.now } : {}),
    });
  }

  app.get('/healthz', (c) => c.json({ ok: true }));

  // Root agent card — the server itself is an A2A agent
  app.get('/.well-known/agent-card.json', (c) => c.json(adminCard));

  // Mentionable v0.1 surface (WebFinger + agent-card + Agent Directory)
  // exposing every connected client as `@<agentId>@<bridge-host>`, plus
  // the bridge's own admin agent at `@admin@<bridge-host>`. The agentId
  // "admin" is reserved (see reserved-agent-ids.ts) so a connected client
  // cannot shadow the admin entry.
  const authority = opts.publicationAuthority;
  const wellKnownDeps: WellKnownDeps = {
    publicationIdentity: authority ? async (local, expectedId) => {
      const rows = await opts.db<{ id: string; client_id: string; publication_revision: string }[]>`
        SELECT id, client_id, publication_revision::text FROM agents WHERE lower(id) = lower(${local}) LIMIT 2
      `;
      if (rows.length !== 1) return;
      const identity = authority.identity(rows[0]);
      if (!identity || (expectedId !== undefined && identity.id !== expectedId)) return;
      const keys = await authority.keysFor(rows[0]);
      if (keys.length) return { ...identity, keys };
    } : undefined,
    listAgents: () => opts.registry.listAgents(),
    getAgentCard: async (conn) => {
      await refreshPolicies(conn);
      return getAgentForConn(conn).getAgentCard() as AgentCardV03;
    },
    adminCard,
    publicUrl: opts.publicUrl,
    domain: siweDomain,
    deviceFlowEnabled,
    organizationName: adminCard.name,
  };
  mountWellKnown(app, wellKnownDeps);

  // Server info — HTML landing for browsers, JSON for API clients
  app.get('/', async (c) => {
    // Single registry walk per request: the HTML landing's `clients` array
    // and the JSON-LD directory it embeds both derive from the same
    // (connection, AgentCardV03) snapshot. Reusing one snapshot means the
    // two views can never disagree mid-request — and getAgentCard, which
    // reads from a per-agent cache that's invalidated on caller-policy /
    // hello-frame changes, is called once per agent instead of twice.
    const pairs: ConnectionPair[] = await Promise.all(opts.registry.listAgents().map(async conn => ({
      conn, card: await wellKnownDeps.getAgentCard(conn),
    })));
    const clients = pairs.map(({ conn, card }) => ({
      id: conn.agentId,
      url: opts.publicUrl
        ? `${opts.publicUrl}/agents/${conn.agentId}`
        : `/agents/${conn.agentId}`,
      card,
    }));

    const accept = c.req.header('accept') ?? '';
    const wantsJson =
      accept.includes('application/json') && !accept.includes('text/html');
    if (wantsJson) {
      return c.json({
        name: 'vicoop-bridge',
        description: 'A2A server for outbound-connected local agents',
        version: '0.0.0',
        url: opts.publicUrl,
        card: adminCard,
        clients,
      });
    }
    const directory = await buildLandingDirectory(wellKnownDeps, pairs);
    return c.html(
      html`<!DOCTYPE html>${(
        <Landing
          adminCard={adminCard}
          clients={clients}
          adminWallets={getAdminWallets()}
          directory={directory}
        />
      )}`,
    );
  });

  // SIWE → opaque caller token exchange. Admin UI and any wallet-based client
  // signs a SIWE message once, then presents the returned vbc_caller_* token
  // on all subsequent requests.
  mountSiweExchange(app, { sql: opts.db, domain: siweDomain });

  // RFC 7009 token revocation. Mounted unconditionally — revocation is
  // independent of how the token was issued (SIWE exchange or device flow),
  // so SIWE-only deployments without Google OAuth still get /oauth/revoke.
  mountTokenRevocation(app, { sql: opts.db });

  // Single owner-session bearer check shared by POST '/' (admin agent A2A
  // endpoint) and the /admin-api/* routes. Returns structured success or
  // failure; each call site formats its own envelope (JSON-RPC for the A2A
  // route, plain `{error}` for /admin-api). Centralising this prevents the
  // two from drifting again — e.g. when the device-flow hint became
  // conditional on deviceFlowEnabled, only one path was updated last time.
  type OwnerSessionAuthResult =
    | {
        ok: true;
        principalId: string;
        email: string | undefined;
        bearerToken: string;
      }
    | { ok: false; kind: 'missing' | 'invalid'; message: string };

  async function authOwnerSession(c: Context): Promise<OwnerSessionAuthResult> {
    const authHeader = c.req.header('Authorization');
    const bearerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
    if (!bearerToken || !bearerToken.startsWith(OWNER_SESSION_PREFIX)) {
      // Device flow is optional (only mounted when Google OAuth is configured),
      // so don't point operators at /oauth/device/code on SIWE-only deployments.
      const acquireHints = deviceFlowEnabled
        ? '/auth/siwe/exchange (intent=owner_session) or /oauth/device/code (intent=owner_session)'
        : '/auth/siwe/exchange (intent=owner_session)';
      return {
        ok: false,
        kind: 'missing',
        message:
          `Authentication required (Bearer ${OWNER_SESSION_PREFIX}* token). ` +
          `Acquire via ${acquireHints}.`,
      };
    }
    try {
      const caller = await verifySessionToken(opts.db, bearerToken, {
        expectedAudience: 'owner_session',
      });
      return {
        ok: true,
        principalId: caller.principalId,
        email: caller.email,
        bearerToken,
      };
    } catch (err) {
      return {
        ok: false,
        kind: 'invalid',
        message: `Invalid session token: ${(err as Error).message}`,
      };
    }
  }

  // Root POST — admin agent A2A endpoint. Owner-session-audience only
  // (`vbc_owner_*`); caller-audience tokens (`vbc_caller_*`) are rejected
  // because admin chat is for the resource owner managing their own
  // clients/policies, not for third-party agent invocation. RLS scopes
  // what the operator can see; admin scope (`is_admin()`) stays
  // wallet-only by design (issue #79).
  app.post('/', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) {
      // The A2A endpoint adds an extra hint about caller-audience tokens
      // because operators commonly try the wrong bearer here when they
      // already have a /agents/:id one.
      const message =
        auth.kind === 'missing'
          ? `${auth.message} ${CALLER_TOKEN_PREFIX}* tokens are not accepted here — those are for /agents/:id calls.`
          : auth.message;
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message },
        },
        401,
      );
    }

    // Parse once and hand the SDK the same object we authorized (issue #519).
    const parsed = await readAgentJsonRpcBody(c);
    if (parsed instanceof Response) return parsed;

    // Every operator's admin chat shares the 'admin' task scope, so a task
    // ID alone must not reach another operator's task. Apply the same
    // owner_principal check #518 added for /agents/:id; inaccessible tasks
    // answer as not-found so their existence is not revealed.
    const rejection = await enforceAdminTaskOperation(c, auth.principalId, parsed);
    if (rejection) return rejection;

    const params = isRecord(parsed.params) ? parsed.params : undefined;
    const message = params && isRecord(params.message) ? params.message : undefined;
    if (params && message) {
      // The SDK creates the task from the request-level metadata, and the
      // TaskStore records owner_principal from it in the initial INSERT. Drop
      // every caller-supplied internal key on both carriers, then stamp the
      // verified principal on both — otherwise a caller could file a task
      // under another operator's principal, and a blocking message/send would
      // stay ownerless (unreachable even to its owner) until the turn ends.
      stripCallerSuppliedInternalKeys(params);
      stripCallerSuppliedInternalKeys(message);
      params.metadata = {
        ...(isRecord(params.metadata) ? params.metadata : {}),
        _principalId: auth.principalId,
      };
      message.metadata = {
        ...(isRecord(message.metadata) ? message.metadata : {}),
        _principalId: auth.principalId,
        _bearerToken: auth.bearerToken,
        ...(auth.email !== undefined ? { _email: auth.email } : {}),
      };
    }

    const result = await taskListAccess.run(
      { agentId: 'admin', principalId: auth.principalId },
      () => adminHandler.handle(parsed),
    );
    return handleHandlerResult(result, c);
  });

  async function enforceAdminTaskOperation(
    c: Context,
    principalId: string,
    body: Record<string, unknown>,
  ): Promise<Response | undefined> {
    const operation = parseTokenExchangeJsonRpcOperation(body);
    // Methods outside the A2A task/message surface carry no task ID; let the
    // SDK answer them (it returns method-not-found) exactly as before.
    if (!operation) return undefined;
    const result = await authorizeTokenExchangeOperation(
      opts.db, 'admin', { principalId }, operation, [],
    );
    if (result.ok) return undefined;
    const rejectionId = newRejectionId();
    logEvent('task_operation_rejected', {
      agentId: 'admin',
      operation: operation.name,
      reason: result.reason,
      rejectionId,
    });
    if (result.reason === 'missing_task_id') {
      return c.json({ jsonrpc: '2.0', id: body.id ?? null, error: {
        ...new InvalidParamsError('Task method requires a task ID').toJSONRPCError(),
        data: { rejectionId } } });
    }
    return c.json({ jsonrpc: '2.0', id: body.id ?? null,
      error: { code: -32001, message: 'Task not found', data: { rejectionId } } });
  }

  // Deterministic admin RPC at /admin-api/*. Same owner_session bearer
  // requirement as the admin agent at POST '/', but the request never
  // crosses the LLM — these are direct calls to the same shared functions
  // (admin-api.ts) the admin agent's tools use. Lets CLI / scripts manage
  // callers and inspect connected agents without per-call LLM cost.
  function adminApiUnauthorized(c: Context, auth: Extract<OwnerSessionAuthResult, { ok: false }>): Response {
    return c.json({ error: auth.message }, 401);
  }

  function adminApiErrorResponse(c: Context, err: unknown): Response {
    if (err instanceof AdminApiError) {
      // Cast to a Hono-acceptable status union. AdminApiError uses standard
      // HTTP codes that Hono accepts for c.json's second arg: 400 invalid
      // input, 401 auth (currently emitted only by adminApiUnauthorized,
      // not through this path, but kept in the union so a future
      // AdminApiError with status 401 still typechecks), 403 forbidden,
      // 404 not-found / RLS-hidden, 409 ambiguous-client-name from
      // deleteClientForOwner.
      return c.json({ error: err.message }, err.status as 400 | 401 | 403 | 404 | 409);
    }
    logEvent('admin_api_error', { error: String(err) });
    return c.json({ error: 'Internal error' }, 500);
  }

  // Decisions use owner-session authority, never agent-call tokens or a
  // principal supplied in the body. Recheck DB ownership on every request.
  app.get('/admin-api/approvals', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    const rows = isAdmin(auth.principalId)
      ? await opts.db`SELECT id FROM agents`
      : await opts.db`SELECT id FROM agents WHERE owner_principal = ${auth.principalId}`;
    const allowed = new Set(rows.map(r => r.id));
    return c.json({ approvals: opts.registry.approvals.list().filter(a => allowed.has(a.agentId)) });
  });
  app.post('/admin-api/agents/:id/approvals/:requestId', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    const agentId = c.req.param('id');
    const rows = await opts.db`SELECT owner_principal FROM agents WHERE id = ${agentId}`;
    if (!rows[0] || !(isAdmin(auth.principalId) || rows[0].owner_principal === auth.principalId))
      return c.json({ error: 'Not found' }, 404);
    const approval = opts.registry.approvals.get(c.req.param('requestId'));
    if (!approval || approval.agentId !== agentId) return c.json({ error: 'Not found' }, 404);
    const body = await c.req.json().catch(() => null);
    const decision = ApprovalDecision.safeParse(body?.decision);
    if (!decision.success) return c.json({ error: 'Expected allow_once or deny' }, 400);
    const result = opts.registry.approvals.decide(approval.requestId, decision.data, auth.principalId);
    if (!result) return c.json({ error: 'Approval expired, consumed, or execution no longer active' }, 409);
    return c.json({ approval: result });
  });

  app.get('/admin-api/agents/:id/non-terminal-task-count', async (c) => {
    c.header('Cache-Control', 'no-store');
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      return c.json(await countNonTerminalTasks(opts.db, auth.principalId, c.req.param('id')));
    } catch (err) { return adminApiErrorResponse(c, err); }
  });

  // Owner-controlled opt-in for requester decisions on the route below.
  app.get('/admin-api/agents/:id/requester-approval-policy', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      return c.json(await getRequesterApprovalPolicy(opts.db, auth.principalId, c.req.param('id')));
    } catch (err) { return adminApiErrorResponse(c, err); }
  });
  app.put('/admin-api/agents/:id/requester-approval-policy', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    const body = await c.req.json().catch(() => undefined);
    try {
      return c.json(await setRequesterApprovalPolicy(opts.db, auth.principalId, c.req.param('id'), body));
    } catch (err) { return adminApiErrorResponse(c, err); }
  });

  // Requester decisions: a federated task.read token for the exact grant that
  // originated the live execution, plus the owner's persisted opt-in. See
  // requester-approvals.ts. Never accepts owner-session or caller tokens, and
  // the body cannot name a principal.
  app.get('/agents/:id/approvals/:requestId', async (c) => {
    const auth = await authorizeRequesterApproval(opts.db, opts.registry, c.req.param('id'),
      c.req.param('requestId'), c.req.header('Authorization'));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    return c.json(requesterApprovalResponse(auth.approval));
  });
  app.post('/agents/:id/approvals/:requestId', async (c) => {
    const agentId = c.req.param('id');
    const requestId = c.req.param('requestId');
    const body = RequesterDecisionBody.safeParse(await c.req.json().catch(() => null));
    const auth = await authorizeRequesterApproval(opts.db, opts.registry, agentId, requestId,
      c.req.header('Authorization'));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!body.success) return c.json({ error: 'Body must be {"decision":"allow_once"|"deny"}' }, 400);
    const result = opts.registry.approvals.decide(requestId, body.data.decision, auth.token.principalId, 'requester');
    if (!result) {
      logEvent('requester_approval_rejected', { agentId, requestId, reason: 'decision_conflict', status: 409 });
      return c.json({ error: 'Approval expired, consumed, or already decided differently' }, 409);
    }
    return c.json(requesterApprovalResponse(result));
  });

  app.get('/admin-api/agents', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    return c.json({ agents: await listActiveAgents(opts.db, opts.registry, auth.principalId) });
  });

  app.post('/admin-api/agents/:id/transfer', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          (body.preview !== undefined && typeof body.preview !== 'boolean')) {
        throw new AdminApiError('Invalid transfer request', 400);
      }
      return c.json(await transferAgent(opts.db, opts.registry, auth.principalId, c.req.param('id'), body));
    } catch (err) { return adminApiErrorResponse(c, err); }
  });

  app.get('/admin-api/agents/:id/callers', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      const result = await listCallers(opts.db, auth.principalId, c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  // x402 pricing. The only write path for `agents.x402_pricing` — it is
  // DB-owned rather than declared by the connecting agent because `payTo`
  // names the wallet that gets paid. Unlike the agent's own token, these
  // routes take the owner-session bearer, so a stolen agent token cannot
  // reprice or redirect payments.
  app.get('/admin-api/agents/:id/x402', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      return c.json(await getX402Pricing(opts.db, auth.principalId, c.req.param('id')));
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  app.put('/admin-api/agents/:id/x402', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Body must be a JSON x402 pricing object.' }, 400);
    }
    try {
      const result = await setX402Pricing(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('id'),
        body,
      );
      return c.json(result);
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  app.delete('/admin-api/agents/:id/x402', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      const result = await clearX402Pricing(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('id'),
      );
      return c.json(result);
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  // Per-account backend usage for a connected agent. Restricted to the bridge
  // admin or the agent's owning user. Supported by the `vicoop-codex` and
  // `claude` backends; the data is pulled from the client over the WS
  // (usage-rpc) and the backend's usage() payload is returned verbatim.
  app.get('/admin-api/agents/:id/usage', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    const agentId = c.req.param('id');
    const conn = opts.registry.getAgent(agentId);
    // Collapse "not connected" and "not authorized" into one 404 so a
    // non-owner can't probe which agent ids exist / are online.
    const owners = await opts.db`SELECT owner_principal FROM agents WHERE id = ${agentId}`;
    if (!conn || !owners[0] || !(isAdmin(auth.principalId) || owners[0].owner_principal === auth.principalId)) {
      return c.json({ error: 'Agent not found, not connected, or not authorized.' }, 404);
    }
    const USAGE_SUPPORTED_BACKENDS = ['vicoop-codex', 'claude'];
    if (!USAGE_SUPPORTED_BACKENDS.includes(conn.backendKind ?? '')) {
      return c.json(
        {
          error: `Usage is not available for backend '${conn.backendKind ?? 'unknown'}' (supported: ${USAGE_SUPPORTED_BACKENDS.join(', ')}).`,
        },
        400,
      );
    }
    try {
      const usage = await requestUsage(opts.registry, agentId);
      return c.json(usage as Record<string, unknown>);
    } catch (err) {
      if (err instanceof UsageRpcError) {
        const status = err.code === 'offline' ? 503 : err.code === 'timeout' ? 504 : 502;
        return c.json({ error: err.message, code: err.code }, status);
      }
      logEvent('admin_api_error', { error: String(err) });
      return c.json({ error: 'Internal error' }, 500);
    }
  });

  app.post('/admin-api/agents/:id/callers', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Body must be JSON: { "principal": "<...>" }' }, 400);
    }
    const principal =
      isRecord(body) && typeof body.principal === 'string' ? body.principal : null;
    if (!principal) {
      return c.json({ error: 'Body must be JSON: { "principal": "<...>" }' }, 400);
    }
    try {
      const result = await addCaller(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('id'),
        principal,
      );
      return c.json(result);
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  async function federatedCallerBody(c: Context): Promise<
    | { ok: true; value: { issuer: string; method: string; subject?: string } }
    | { ok: false; response: Response }
  > {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return {
        ok: false,
        response: c.json({ error: 'Body must be JSON: { issuer, method, subject? }' }, 400),
      };
    }
    if (
      !isRecord(body) ||
      typeof body.issuer !== 'string' ||
      typeof body.method !== 'string' ||
      (Object.hasOwn(body, 'subject') && typeof body.subject !== 'string') ||
      Object.keys(body).some((key) => !['issuer', 'method', 'subject'].includes(key))
    ) {
      return {
        ok: false,
        response: c.json({ error: 'Body must be JSON: { issuer, method, subject? }' }, 400),
      };
    }
    return {
      ok: true,
      value: { issuer: body.issuer, method: body.method, ...(typeof body.subject === 'string' ? { subject: body.subject } : {}) },
    };
  }

  app.post('/admin-api/agents/:id/federated-callers', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    const parsed = await federatedCallerBody(c);
    if (!parsed.ok) return parsed.response;
    try {
      return c.json(await addFederatedCaller(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('id'),
        parsed.value,
      ));
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  app.delete('/admin-api/agents/:id/federated-callers', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    const parsed = await federatedCallerBody(c);
    if (!parsed.ok) return parsed.response;
    try {
      return c.json(await removeFederatedCaller(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('id'),
        parsed.value,
      ));
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  // List the owner's `clients` rows so operators can see persisted state
  // (including orphans from aborted setup / exited daemons) without
  // dropping to admin GraphQL or psql. RLS filters to the principal's own
  // rows. `connected` is the in-memory registry view so callers can spot
  // orphans at a glance — see issue #166.
  app.get('/admin-api/clients', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      const clients = await listClientsForOwner(opts.db, opts.registry, auth.principalId);
      return c.json({ clients });
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  // Delete a client by id or unique name. The target travels in the URL path
  // and may be a UUID `client_id` or a `client_name`; the server resolves
  // the ambiguity (404 if neither matches, 409 with the candidate ids if a
  // name matches multiple rows). On success, hard-deletes the agents +
  // clients rows and closes every live WS bound to the client with code
  // 4014 — see the close-code rationale in Registry.disconnectClient.
  app.delete('/admin-api/clients/:target', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    try {
      const result = await deleteClientForOwner(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('target'),
      );
      return c.json(result);
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  // Principal removal uses ?principal=<urlencoded> rather than a path
  // segment so colon-delimited principals (eth:0x…, google:email:…@…) and
  // any future principal kinds with unusual characters survive routing.
  app.delete('/admin-api/agents/:id/callers', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    const principal = c.req.query('principal');
    if (!principal) {
      return c.json({ error: 'Query parameter "principal" is required' }, 400);
    }
    try {
      const result = await removeCaller(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('id'),
        principal,
      );
      return c.json(result);
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  // Static API keys (issue #308). An API key is a server-minted caller token
  // (provider='apikey') whose `apikey:<key-id>` principal is auto-added to the
  // agent's allowed_callers, so non-interactive callers (CI, backend services)
  // can authenticate with a single Bearer instead of a Google/SIWE login flow.
  // Minting is the only apikey-specific route — listing and revoking fold into
  // the unified caller surface (GET/DELETE /admin-api/agents/:id/callers; the
  // DELETE revokes the underlying token when the principal is an apikey).
  app.post('/admin-api/agents/:id/apikeys', async (c) => {
    const auth = await authOwnerSession(c);
    if (!auth.ok) return adminApiUnauthorized(c, auth);
    // Body is optional: {} mints a key with the default TTL and no label.
    let body: unknown = {};
    const raw = await c.req.text();
    if (raw.trim().length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        return c.json({ error: 'Body must be JSON: { "label"?: string, "ttlDays"?: number }' }, 400);
      }
    }
    if (!isRecord(body)) {
      return c.json({ error: 'Body must be a JSON object.' }, 400);
    }
    const label = typeof body.label === 'string' ? body.label : undefined;
    if (body.ttlDays !== undefined && typeof body.ttlDays !== 'number') {
      return c.json({ error: '"ttlDays" must be a number (days).' }, 400);
    }
    const ttlDays = typeof body.ttlDays === 'number' ? body.ttlDays : undefined;
    try {
      const result = await issueAgentApiKey(
        opts.db,
        opts.registry,
        auth.principalId,
        c.req.param('id'),
        { label, ttlDays },
      );
      return c.json(result);
    } catch (err) {
      return adminApiErrorResponse(c, err);
    }
  });

  // Device flow endpoints (RFC-8628) — optional: only mounted when Google config is provided
  if (opts.google && opts.publicUrl) {
    if (!opts.deviceFlowStateSecret) {
      throw new Error('deviceFlowStateSecret is required when google OAuth is configured');
    }
    mountDeviceFlow(app, { sql: opts.db, publicUrl: opts.publicUrl });
    mountDeviceUi(app, {
      sql: opts.db,
      google: opts.google,
      stateSecret: opts.deviceFlowStateSecret,
      publicUrl: opts.publicUrl,
    });
  }

  // PostGraphile proxy — forward /graphql and /graphiql to internal PostGraphile server
  const postgraphileUrl = `http://localhost:${process.env.POSTGRAPHILE_PORT ?? 5433}`;

  app.all('/graphql', async (c) => {
    const res = await fetch(`${postgraphileUrl}/graphql`, {
      method: c.req.method,
      headers: Object.fromEntries(c.req.raw.headers),
      body: c.req.method === 'POST' ? await c.req.text() : undefined,
    });
    return new Response(res.body, {
      status: res.status,
      headers: Object.fromEntries(res.headers),
    });
  });

  app.get('/graphiql', async (c) => {
    const res = await fetch(`${postgraphileUrl}/graphiql`, {
      headers: Object.fromEntries(c.req.raw.headers),
    });
    return new Response(res.body, {
      status: res.status,
      headers: Object.fromEntries(res.headers),
    });
  });

  // Client agent cards
  app.get('/agents/:id/.well-known/agent-card.json', async (c) => {
    const id = c.req.param('id');
    const conn = opts.registry.getAgent(id);
    if (!conn) {
      // Issue #352 — the card itself only exists on a live connection, but a
      // registered-but-offline agent is still a transient 503, not a 404.
      if ((await classifyMissingAgent(opts.db, id)) === 'offline') {
        c.header('Retry-After', String(AGENT_UNAVAILABLE_RETRY_AFTER_SECONDS));
        return c.json({ error: 'agent temporarily unavailable' }, 503);
      }
      return c.json({ error: 'agent not connected' }, 404);
    }
    await refreshPolicies(conn);
    return c.json(getAgentForConn(conn).getAgentCard() as AgentCardV03);
  });

  // A2A v1 card. It deliberately lives below the versioned base URL so the
  // existing v0.3 discovery and JSON-RPC endpoint remain byte-for-byte
  // compatible for deployed clients.
  app.get('/agents/:id/v1/.well-known/agent-card.json', async (c) => {
    const id = c.req.param('id');
    const conn = opts.registry.getAgent(id);
    if (!conn) {
      if ((await classifyMissingAgent(opts.db, id)) === 'offline') {
        c.header('Retry-After', String(AGENT_UNAVAILABLE_RETRY_AFTER_SECONDS));
        return c.json({ error: 'agent temporarily unavailable' }, 503);
      }
      return c.json({ error: 'agent not connected' }, 404);
    }
    await refreshPolicies(conn);
    return c.json(getAgentV1ForConn(conn).getAgentCard() as AgentCardV10);
  });

  // Client agent A2A endpoints (auth middleware checks allowedCallers)
  const authMw = agentAuthMiddleware(opts.registry, {
    sql: opts.db,
    deviceFlowEnabled,
    siweDomain,
  });
  const httpJsonAuthMw = agentAuthMiddleware(opts.registry, {
    sql: opts.db,
    deviceFlowEnabled,
    siweDomain,
    responseFormat: 'http-json',
  });
  function fileScope(c: Context) {
    const caller = getCaller(c);
    return attachmentScope(getAgentConn(c), {
      principalId: caller?.principalId, actorId: caller?.actorId,
      authorizationKey: caller?.tokenExchange?.allowedCaller,
      authorizationProfile: caller ? caller.tokenExchange?.profileId : PUBLIC_TASK_PROFILE,
    });
  }
  const renderResult = (c: Context, result: unknown) => opts.attachments
    ? renderAttachments(result, opts.attachments, fileScope(c)) : result;

  app.post('/agents/:id/attachments', httpJsonAuthMw, bodyLimit({ maxSize: 2048 }), async c => {
    if (!opts.attachments || !getAgentConn(c).protocolCapabilities?.includes(MANAGED_FILES_CAPABILITY))
      return c.json({ error: 'Managed attachments unavailable' }, 404);
    const caller = getCaller(c);
    if (!caller) return c.json({ error: 'Authenticated caller required' }, 403);
    const denied = await enforceTaskOperation(c, caller, { kind: 'message', name: 'message.send' }, 'http-json');
    if (denied) return denied;
    const file = UploadDescriptor.strict().safeParse(await c.req.json().catch(() => null));
    if (!file.success) return c.json({ error: 'Expected size, mediaType and hex SHA-256' }, 400);
    try {
      const { id, uploadUrl, headers } = await opts.attachments.reserve(fileScope(c), file.data);
      c.header('Cache-Control', 'no-store');
      return c.json({ uri: MANAGED_FILE_PREFIX + id, uploadUrl, headers }, 201);
    } catch (error) {
      if (error instanceof AttachmentError) return c.json({ error: error.message }, 429);
      throw error;
    }
  });
  // Also opens this request's execution-writer scope (execution-marker.ts):
  // task-store writes are tied to the execution the request dispatches.
  const listAccessMw: MiddlewareHandler = async (c, next) => {
    const agentId = getAgentConn(c).agentId;
    const caller = getCaller(c);
    await executionWriter.run({}, () => taskListAccess.run({
      agentId,
      principalId: caller?.principalId,
      canReplay: async taskId => (await authorizeTokenExchangeOperation(
        opts.db, agentId, caller, { kind: 'task', name: 'task.read', taskId }, tokenExchangeResourceProfiles,
      )).ok,
    }, next));
  };
  app.post('/agents/:id', authMw, listAccessMw, async (c) => {
    const conn = getAgentConn(c);
    // caller is undefined for public agents (allowedCallers.length === 0) —
    // the middleware short-circuits before parsing the bearer in that case.
    // For restricted agents it's always populated; otherwise the middleware
    // would have returned 401/403 before reaching this handler.
    const caller = getCaller(c);
    recordAgentRequest(c, conn, caller);
    const parsed = await readAgentJsonRpcBody(c);
    if (parsed instanceof Response) return parsed;
    const operation = parseTokenExchangeJsonRpcOperation(parsed);
    // Before the SDK's own pre-execute save (see ExecutionWriter).
    if (operation?.kind === 'message') markMessageRequest();
    const taskRejection = await enforceTaskOperation(
      c,
      caller,
      operation,
      'jsonrpc',
      parsed.id,
    );
    if (taskRejection) return taskRejection;
    await prepareAgentRequestBody(parsed, c, caller, conn, 'jsonrpc');
    const handler = getHandlerForConn(conn);
    return inArtifactReadScope(
      () => handler.handle(parsed),
      async (result) => handleHandlerResult(await renderResult(c, result), c, streamDetach(conn, operation, 'jsonrpc-v0.3')),
    );
  });

  // A2A v1 JSON-RPC binding. v1 method names and wire shapes are handled by a
  // dedicated v1 A2XServer; sharing the Postgres owner scope keeps its tasks
  // visible through the sibling HTTP+JSON binding.
  app.post('/agents/:id/v1', authMw, listAccessMw, async (c) => {
    const conn = getAgentConn(c);
    const caller = getCaller(c);
    recordAgentRequest(c, conn, caller);
    c.header('A2A-Version', '1.0');
    const body = await readAgentJsonRpcBody(c);
    if (body instanceof Response) return body;
    const operation = parseTokenExchangeJsonRpcOperation(body, '1.0');
    if (operation?.kind === 'message') markMessageRequest();
    const taskRejection = await enforceTaskOperation(
      c,
      caller,
      operation,
      'jsonrpc',
      body.id,
    );
    if (taskRejection) return taskRejection;
    await prepareAgentRequestBody(body, c, caller, conn, 'jsonrpc');
    return inArtifactReadScope(
      () => getHandlerV1ForConn(conn).handle(body, getRequestContext(c)),
      async (result) => handleHandlerResult(await renderResult(c, result), c, streamDetach(conn, operation, 'jsonrpc-v1')),
    );
  });

  // A2A v1 HTTP+JSON binding. Operation paths are relative to the same base
  // URL advertised for JSON-RPC, e.g. POST message:send and GET tasks/{id}.
  app.all('/agents/:id/v1/*', httpJsonAuthMw, listAccessMw, async (c) => {
    const conn = getAgentConn(c);
    const caller = getCaller(c);
    recordAgentRequest(c, conn, caller);
    const context = getRequestContext(c);
    let body: unknown;
    if (c.req.method === 'POST') {
      const mediaType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
      // Let the SDK produce its canonical content-type error before attempting
      // to parse an unsupported payload format.
      if (mediaType === 'application/a2a+json' || mediaType === 'application/json') {
        const rawBody = await c.req.text();
        if (rawBody.length > 0) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            return handleHttpJsonResponse(
              toHttpJsonErrorResponse(new JSONParseError('Invalid JSON request body')),
            );
          }
        }
      }
    }
    const requestUrl = new URL(c.req.url);
    let operation: TokenExchangeOperation | undefined;
    try {
      operation = parseTokenExchangeHttpJsonOperation(
        c.req.method, requestUrl.pathname.slice(`/agents/${conn.agentId}/v1`.length), body,
      );
    } catch (error) {
      return handleHttpJsonResponse(toHttpJsonErrorResponse(error));
    }
    if (operation?.kind === 'message') markMessageRequest();
    const taskRejection = await enforceTaskOperation(c, caller, operation, 'http-json');
    if (taskRejection) return taskRejection;
    await prepareAgentRequestBody(body, c, caller, conn, 'http-json');
    // SDK 0.24 merges query fields after path IDs on some GET routes. Keep
    // authorization and execution on the same path-selected task.
    requestUrl.searchParams.delete('id');
    requestUrl.searchParams.delete('taskId');
    delete context.query?.id;
    delete context.query?.taskId;
    return inArtifactReadScope(
      async () => {
        const response: HttpJsonResponse = await getHttpJsonV1ForConn(conn).handle({
          method: c.req.method,
          url: requestUrl.toString(),
          body,
          context,
        });
        return response;
      },
      async (response) => handleHttpJsonResponse(
        { ...response, body: await renderResult(c, response.body) }, streamDetach(conn, operation, 'http-json-v1'),
      ),
      (response) => response.body,
      (response, body) => ({ ...response, body }),
    );
  });

  // Admin UI — serve static SPA from /admin
  const adminDistDir = path.resolve(import.meta.dirname, '../../admin-ui/dist');
  if (fs.existsSync(adminDistDir)) {
    app.use('/admin/*', serveStatic({ root: adminDistDir, rewriteRequestPath: (p) => p.replace(/^\/admin/, '') }));
    // SPA fallback — serve index.html for all non-file admin routes
    app.get('/admin/*', async (c) => {
      const filePath = path.join(adminDistDir, 'index.html');
      const html = await fs.promises.readFile(filePath, 'utf-8');
      return c.html(html);
    });
  }

  return app;
}
