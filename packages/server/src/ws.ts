import { MANAGED_FILES_CAPABILITY, MANAGED_FILE_PREFIX } from '@vicoop-bridge/protocol';
import { attachmentScope, type ManagedFiles } from './managed-files.js';
import { OUTBOUND_CAPABILITY } from '@vicoop-bridge/protocol';
import type { PublicationAuthority } from './outbound-signature.js';
import { operationGrantIsActive } from './operation-callers.js';
import { approvalStatus } from './tool-approvals.js';
import { APPROVAL_EXTENSION_URI, REMOTE_APPROVAL_CAPABILITY } from '@vicoop-bridge/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage, Server } from 'node:http';
import {
  encodeFrame,
  parseUpFrame,
  PROTOCOL_VERSION,
  OPENAI_COMPAT_EXTENSION_URI,
  OPERATION_APPROVAL_EXTENSION_URI,
  OPERATION_PROPOSAL_TYPE,
  TASK_REPLAY_CAPABILITY,
  EXECUTION_SCOPE_V1_CAPABILITY,
  FEDERATED_EXECUTION_SCOPE_V1_CAPABILITY,
  CALLER_RUNTIME_V1_CAPABILITY,
  CALLER_CONTEXT_V2_CAPABILITY,
  supportsExecutionScopeV1,
  type TaskStatus as WireTaskStatus,
  type Message as WireMessage,
  type DownFrame,
  type UpFrame,
} from '@vicoop-bridge/protocol';
import type { Message, TaskStatus } from '@a2x/sdk';
import { TaskState } from '@a2x/sdk';
import { partToA2X } from './parts.js';
import type { Registry, TaskBinding } from './registry.js';
import type { Sql } from './db.js';
import { hashToken } from './token.js';
import { logEvent, truncate } from './log.js';
import { isReservedAgentId } from './reserved-agent-ids.js';
import { resolveHelloAgentCard } from './card-resolver.js';
import { terminalErrorMessageFields } from './terminal-error.js';
import { resolveUsageResponse } from './usage-rpc.js';
import { parseX402Pricing } from './x402/pricing.js';
import { sharedResidentArtifactBudget, type ResidentArtifactBudget } from './artifact-resident-budget.js';
import { isPausedFor, pauseFor, resumeFor } from './ws-pause.js';
import { sharedIngressAssemblyBudget, type IngressAssemblyBudget } from './ingress-assembly-budget.js';

type TaskUpFrame = Extract<UpFrame, { taskId: string }>;
type TaskFrameAcceptance =
  | { kind: 'binding'; binding: TaskBinding }
  | { kind: 'handled' };

// Diagnostic (issue #414): is this `task.status` frame a tagged liveness
// heartbeat (non-terminal working status carrying
// `metadata[<URI>].heartbeat === true`)? Used to count beats forwarded per task.
function isHeartbeatStatusFrame(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return false;
  const ext = (metadata as Record<string, unknown>)[OPENAI_COMPAT_EXTENSION_URI];
  if (typeof ext !== 'object' || ext === null) return false;
  return (ext as Record<string, unknown>).heartbeat === true;
}

interface ClientRow {
  id: string;
  client_id: string;
  owner_principal: string;
  owner_email: string | null;
  owner_revision: string;
  publication_revision: string;
  can_publish: boolean;
  allowed_callers: string[];
  x402_pricing: unknown;
}

async function lookupByTokenHash(sql: Sql, hash: string): Promise<ClientRow | null> {
  // Agent registrations are hard-deleted by admin-api.deleteClientForOwner,
  // so token_hash lookup alone is sufficient: a stale token whose row was
  // deleted simply matches nothing and the daemon sees the 4005 "bad token"
  // path.
  const rows = await sql<ClientRow[]>`
    SELECT id, client_id, owner_principal, owner_email, allowed_callers, x402_pricing, owner_revision::text,
      publication_revision::text, token_hash IS DISTINCT FROM publication_blocked_token_hash AS can_publish
    FROM agents
    WHERE token_hash = ${hash}
  `;
  return rows[0] ?? null;
}

// Owner of a stored task, or undefined when no row exists. Reads the indexed
// column only; `task_json` can be many MiB and is never needed here.
async function lookupTaskOwner(sql: Sql, taskId: string): Promise<string | null | undefined> {
  const rows = await sql<{ owner_agent: string | null }[]>`
    SELECT owner_agent FROM infra.a2a_tasks WHERE task_id = ${taskId}
  `;
  const row = rows[0];
  return row && 'owner_agent' in row ? row.owner_agent : undefined;
}

// Bounds for answering frames that name an unknown execution (see
// cancelUnknownExecution in handleConnection).
const MAX_UNKNOWN_EXECUTIONS_PER_CONNECTION = 1024;
const MAX_LOOKUP_TASK_ID_LENGTH = 256;

export interface ServerWsOptions {
  attachments?: ManagedFiles;
  db: Sql;
  registry: Registry;
  outboundSigner?: PublicationAuthority['signRequest'];
  prepareOutboundRegistration?: PublicationAuthority['prepareRegistration'];
  helloTimeoutMs?: number;
  // Default to the process-wide singletons; injectable for tests.
  residentBudget?: ResidentArtifactBudget;
  ingressBudget?: IngressAssemblyBudget;
}

// Largest WebSocket message the bridge will assemble at all, authenticated or
// not. See the `maxPayload` note in attachWsServer.
const MAX_INGRESS_BYTES = 16 * 1024 * 1024;

export function attachWsServer(server: Server, opts: ServerWsOptions): void {
  const wss = new WebSocketServer({
    noServer: true,
    // Ingress cap, enforced by `ws` while it assembles the frame rather than by
    // us once it already exists. Without it the library's 100 MiB default is
    // what an unauthenticated peer can make each connection hold before our own
    // pre-auth budget is ever consulted — several connections would be enough
    // to exhaust the deployment. Set well above any legitimate frame (the
    // client refuses to buffer one this large), so it bounds abuse without
    // truncating real traffic. It is a per-connection limit only: what all
    // connections may hold in half-received messages at once, and what a
    // connection may send before it authenticates, is bounded separately by
    // the ingress assembly budget in handleConnection.
    maxPayload: MAX_INGRESS_BYTES,
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/connect') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleConnection(ws, req, opts);
    });
  });
}

type AuthResult =
  | {
      ok: true;
      clientId: string;
      registration: ClientRow;
      cardName: string;
      cardSource: 'inline' | 'canonical';
      ownerPrincipal: string;
      ownerEmail: string | null;
    }
  | { ok: false; code: number; reason: string };

async function authenticateAndRegister(
  ws: WebSocket,
  frame: import('@vicoop-bridge/protocol').HelloFrame,
  opts: ServerWsOptions,
): Promise<AuthResult> {
  // Reserved agent ids (e.g. "admin") are owned by the bridge itself —
  // exposed at @admin@<host> via Mentionable. The SQL trigger
  // clients_assert_no_reserved_agent_ids covers every mutation path on the
  // `clients` table (wrapper functions, PostGraphile auto-mutations, direct
  // SQL), but a manually-inserted row from psql before the trigger landed,
  // or any future schema regression, must still be refused at the wire.
  // Belt and suspenders — and cheaper to deny here than after the DB lookup.
  if (isReservedAgentId(frame.agentId)) {
    logEvent('client_rejected', { reason: 'agent id reserved', agentId: frame.agentId });
    return { ok: false, code: 4011, reason: 'agent id reserved by the bridge' };
  }
  const hash = hashToken(frame.token);
  const client = await lookupByTokenHash(opts.db, hash);
  if (!client) {
    logEvent('client_rejected', { reason: 'bad token', agentId: frame.agentId });
    return { ok: false, code: 4005, reason: 'bad token' };
  }
  if (client.id !== frame.agentId) {
    logEvent('client_rejected', {
      reason: 'agent not allowed',
      agentId: frame.agentId,
      clientId: client.client_id,
      allowed: [client.id],
    });
    return { ok: false, code: 4008, reason: 'agent id not authorized for this client' };
  }
  const clientId = client.client_id;
  const ownerPrincipal = client.owner_principal;

  const resolvedCard = resolveHelloAgentCard(frame);
  if (!resolvedCard.ok) {
    logEvent('client_rejected', {
      reason: resolvedCard.reason,
      agentId: frame.agentId,
      clientId,
      ...(resolvedCard.backendKind
        ? { backendKind: truncate(resolvedCard.backendKind, 128) }
        : {}),
    });
    return { ok: false, code: resolvedCard.code, reason: resolvedCard.reason };
  }

  // A malformed pricing row must not take the agent offline — it would turn
  // an operator typo into an outage. Log it and connect the agent as free;
  // the gate is then never installed, so nobody is charged against a config
  // the server could not read.
  let x402Pricing;
  try {
    x402Pricing = parseX402Pricing(client.x402_pricing);
  } catch (err) {
    logEvent('x402_pricing_invalid', {
      agentId: frame.agentId,
      clientId,
      error: String(err),
    });
  }

  const result = opts.registry.registerAgent({
    agentId: frame.agentId,
    clientId,
    ownerPrincipal,
    ownerEmail: client.owner_email,
    ownerRevision: Number(client.owner_revision),
    backendKind: frame.backendKind,
    protocolCapabilities: frame.protocolCapabilities,
    identityTrust: frame.identityTrust,
    agentCard: resolvedCard.agentCard,
    allowedCallers: client.allowed_callers,
    ...(x402Pricing !== undefined ? { x402Pricing } : {}),
    ws,
    connectedAt: Date.now(),
  });
  if (!result.ok) {
    logEvent('client_rejected', {
      reason: result.reason,
      agentId: frame.agentId,
      clientId,
    });
    return { ok: false, code: 4006, reason: result.reason };
  }

  return {
    ok: true,
    clientId,
    registration: client,
    cardName: resolvedCard.agentCard.name,
    cardSource: resolvedCard.source,
    ownerPrincipal,
    ownerEmail: client.owner_email,
  };
}

function wireMessageToA2X(
  m: WireMessage | undefined,
  taskId: string,
  contextId: string,
): Message | undefined {
  if (!m) return undefined;
  return {
    messageId: m.messageId,
    role: m.role,
    parts: m.parts.map(partToA2X),
    ...(m.metadata !== undefined ? { metadata: m.metadata } : {}),
    ...(m.extensions !== undefined ? { extensions: m.extensions } : {}),
    taskId,
    contextId,
  };
}

function wireStatusToA2X(
  status: WireTaskStatus,
  taskId: string,
  contextId: string,
): TaskStatus {
  return {
    state: status.state as unknown as TaskStatus['state'],
    timestamp: status.timestamp,
    message: wireMessageToA2X(status.message, taskId, contextId),
  };
}

function handleConnection(ws: WebSocket, req: IncomingMessage, opts: ServerWsOptions): void {
  let agentId: string | null = null;

  // Bytes `ws` holds while a message is still arriving are bounded here, not
  // by the resident-artifact budget (which only sees complete frames). An
  // evicted connection is terminated rather than closed gracefully: the point
  // is to drop its buffer now, and a peer that stalls mid-message would not
  // complete a close handshake either. The resulting abnormal close leaves an
  // authenticated agent's tasks eligible for the ordinary reconnect grace.
  const transport = req.socket;
  const ingress = (opts.ingressBudget ?? sharedIngressAssemblyBudget()).track(transport, (reason) => {
    logEvent('client_ingress_evicted', { reason, agentId: agentId ?? undefined });
    ws.terminate();
  }, {
    pause: () => pauseFor(ws, 'ingress'),
    resume: () => resumeFor(ws, 'ingress'),
    heldElsewhere: () => isPausedFor(ws, 'resident'),
  });
  // Registered after `ws` attached its own listener, so by the time this runs
  // any message completed by the same chunk has already been emitted.
  // Once the socket is closing — the library rejected a frame (e.g. 1009 for
  // one over `maxPayload`) or either side started a close — `ws` no longer
  // assembles anything from it, so what still arrives is not held and must not
  // be counted; counting it would turn the library's own close code into an
  // abrupt termination.
  const onTransportData = (): void => {
    if (ws.readyState !== ws.OPEN) { ingress.dispose(); return; }
    ingress.onData();
  };
  transport.on('data', onTransportData);
  // A client control frame is a 2-byte header, a 4-byte mask and a payload of
  // at most 125 bytes.
  const onControlFrame = (data: Buffer): void => ingress.onControlFrame(data.length + 6);
  ws.on('ping', onControlFrame);
  ws.on('pong', onControlFrame);
  let outboundTokenHash: string | undefined;
  let signing = false;
  let pendingAttachments = 0;
  let authed = false;
  let helloProcessing = false;
  // Authentication can finish after the close handler. Preserve the code even
  // before `agentId` is known so the late-auth reconciliation applies the same
  // grace policy as an ordinary authenticated disconnect.
  let observedCloseCode: number | undefined;

  // Resolve the binding a task frame targets, but only if this connection's
  // authenticated agent is the one that owns it. `getBinding` keys on taskId
  // alone, so without this check any authenticated client that learned another
  // agent's taskId could push status, artifacts, reported `usage`, or a forged
  // terminal into that agent's caller's stream.
  //
  // The reconnect grace hold (issue #474) is what makes the check load-bearing.
  // Before it, a binding vanished the instant its agent dropped; now it stays
  // resolvable for the whole grace window while its owner is offline and in no
  // position to contradict anything written in its name. Closing the gap here
  // rather than in the registry keeps `getBinding` a pure lookup and puts the
  // authorization next to the authenticated identity it is checked against.
  const ownedBinding = (taskId: string): TaskBinding | undefined => {
    const b = opts.registry.getBinding(taskId);
    if (!b) return undefined;
    if (b.agentId !== agentId) {
      // `taskId` comes straight off the frame, so a client can make this line
      // as long as it likes — and it can emit one per frame. Truncate like
      // every other client-controlled string we log.
      logEvent('binding_owner_mismatch', {
        agentId: agentId ?? undefined,
        taskId: truncate(taskId, 128),
        ownerAgentId: b.agentId,
        // Same event name as the executor's cancel guard and bindTask's
        // (issue #476), so all cross-agent attempts aggregate together;
        // `operation` is what tells an operator which door was tried.
        operation: 'frame',
      });
      return undefined;
    }
    return b;
  };

  const helloTimeout = setTimeout(() => {
    if (!authed) {
      // Authentication may still be awaiting the token lookup. Preserve this
      // server verdict so the post-auth reconciliation below cannot mistake
      // its code-less unregister for a graceable network disconnect.
      opts.registry.noteServerClose(ws);
      ws.close(4001, 'hello timeout');
    }
  }, opts.helloTimeoutMs ?? 10_000);

  ws.on('message', (raw) => {
    ingress.onMessage();
    let frame;
    try {
      frame = parseUpFrame(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      // A protocol violation is our verdict on this connection, so its
      // in-flight tasks must not earn a reconnect grace hold no matter what
      // close code we end up observing (see Registry.noteServerClose).
      opts.registry.noteServerClose(ws);
      ws.close(4002, 'invalid protocol frame');
      return;
    }

    if (!authed) {
      if (frame.type !== 'hello') {
        // Reliable clients wait for hello.ack before replaying, so accepting
        // task output while authentication is pending is unnecessary and would
        // reopen an unauthenticated buffering surface.
        opts.registry.noteServerClose(ws);
        ws.close(4003, 'expected hello before task frames');
        return;
      }
      if (frame.version !== PROTOCOL_VERSION) {
        ws.close(4004, 'protocol version mismatch');
        return;
      }
      if (helloProcessing) return;
      helloProcessing = true;

      authenticateAndRegister(ws, frame, opts).then((result) => {
        if (!result.ok) {
          ws.close(result.code, result.reason);
          return;
        }
        // The socket may have closed while authenticateAndRegister was
        // awaiting (token lookup, etc.). If so, the `close` handler already
        // ran with agentId still null and skipped cleanup — but registerAgent
        // has just put this now-dead ws into the registry. Reconcile here so we
        // don't leave a zombie agent that getAgent() reports as live and
        // sendToAgent() writes into a dead socket. unregisterAgent is idempotent
        // (no-ops unless the stored ws is this one), so racing a later close
        // event is safe. (#364)
        if (ws.readyState !== ws.OPEN) {
          if (observedCloseCode === undefined) {
            // `close()` has moved the socket to CLOSING, but its close event
            // has not supplied the policy-bearing code yet. Hand the identity
            // to that handler instead of converting "not observed yet" into
            // Registry's deliberately graceable "no code available" case.
            agentId = frame.agentId;
          } else {
            opts.registry.unregisterAgent(frame.agentId, ws, observedCloseCode);
          }
          return;
        }
        agentId = frame.agentId;
        authed = true;
        ingress.markAuthenticated();
        // A reconnect lands on a fresh, unpaused socket; if the resident budget
        // still has this agent paused, pause the new socket as well.
        (opts.residentBudget ?? sharedResidentArtifactBudget()).reapplyPause(frame.agentId);
        if (opts.outboundSigner && result.registration.can_publish && frame.protocolCapabilities?.includes(OUTBOUND_CAPABILITY)) {
          outboundTokenHash = hashToken(frame.token);
          void opts.prepareOutboundRegistration?.(result.registration, outboundTokenHash).catch(() => {
            logEvent('publication_key_preparation_failed', { agentId: frame.agentId });
          });
        }
        clearTimeout(helloTimeout);
        if (frame.protocolCapabilities?.includes(TASK_REPLAY_CAPABILITY)) {
          ws.send(
            encodeFrame({
              type: 'hello.ack',
              protocolCapabilities: [
                TASK_REPLAY_CAPABILITY,
                ...(opts.attachments && frame.protocolCapabilities?.includes(MANAGED_FILES_CAPABILITY) ? [MANAGED_FILES_CAPABILITY] : []),
                ...(outboundTokenHash ? [OUTBOUND_CAPABILITY] : []),
                ...(frame.protocolCapabilities?.includes(REMOTE_APPROVAL_CAPABILITY) ? [REMOTE_APPROVAL_CAPABILITY] : []),
                ...(frame.protocolCapabilities?.includes(CALLER_CONTEXT_V2_CAPABILITY) ? [CALLER_CONTEXT_V2_CAPABILITY] : []),
                ...(supportsExecutionScopeV1(frame.protocolCapabilities) ? [EXECUTION_SCOPE_V1_CAPABILITY,
                  ...(frame.protocolCapabilities?.includes(CALLER_RUNTIME_V1_CAPABILITY) ? [CALLER_RUNTIME_V1_CAPABILITY, ...(frame.protocolCapabilities.includes(FEDERATED_EXECUTION_SCOPE_V1_CAPABILITY) ? [FEDERATED_EXECUTION_SCOPE_V1_CAPABILITY] : [])] : [])] : []),
              ],
              disconnectGraceMs: opts.registry.getDisconnectGraceMs(),
              maxFrameBytes: MAX_INGRESS_BYTES,
            }),
          );
        }
        logEvent('client_connected', {
          agentId,
          clientId: result.clientId,
          email: result.ownerEmail ?? undefined,
          ownerPrincipal: result.ownerPrincipal,
          backend:
            result.cardSource === 'canonical'
              ? truncate(frame.backendKind ?? 'unknown', 64)
              : 'inline',
          name: result.cardName,
          cardSource: result.cardSource,
        });
      }).catch((err) => {
        console.error('[server] auth error:', err);
        ws.close(1011, 'internal error');
      });
      return;
    }

    processAuthedFrame(frame);
  });

  function processAuthedFrame(frame: UpFrame): void {
    switch (frame.type) {
      case 'attachment.request': {
        const files = opts.attachments;
        const conn = agentId && opts.registry.getAgent(agentId);
        const binding = ownedBinding(frame.task);
        const reply = (result: Extract<DownFrame, { type: 'attachment.result' }>['result']) => {
          if (ws.readyState === ws.OPEN) ws.send(encodeFrame({ type: 'attachment.result', requestId: frame.requestId, result }));
        };
        if (!files || !conn || conn.ws !== ws || !conn.protocolCapabilities?.includes(MANAGED_FILES_CAPABILITY)
          || !binding || binding.executionId !== frame.executionId || pendingAttachments >= 16) {
          reply(null);
          return;
        }
        const scope = attachmentScope(conn, binding);
        if (scope.registration !== binding.attachmentRegistration) { reply(null); return; }
        opts.registry.resumeBinding(binding.taskId, conn.agentId);
        pendingAttachments++;
        const op = frame.operation;
        const result = (async () => {
          if (op.kind === 'reserve') return files.reserve(scope, op, { task: frame.task, execution: frame.executionId });
          if (op.kind === 'readInput') {
            const id = binding.managedInputs?.get(op.index);
            const downloadUrl = id && await files.download(id, scope, frame.task);
            return id && downloadUrl ? { id, downloadUrl } : null;
          }
          await files.confirm(op.id, scope, frame.task, frame.executionId);
          return { id: op.id };
        })();
        void result.then(value => {
          if (opts.registry.getAgent(conn.agentId)?.ws !== ws || opts.registry.getBinding(frame.task) !== binding ||
              attachmentScope(conn, binding).registration !== binding.attachmentRegistration) return reply(null);
          if (op.kind === 'confirm' && value) (binding.confirmedAttachments ??= new Set()).add(MANAGED_FILE_PREFIX + op.id);
          reply(value);
        }).catch(() => reply(null)).finally(() => { pendingAttachments--; });
        break;
      }
      case 'outbound.sign': {
        const reply = (headers: import('@vicoop-bridge/protocol').OutboundHeaders | null) => {
          if (ws.readyState === ws.OPEN) ws.send(encodeFrame({ type: 'outbound.result', requestId: frame.requestId, headers }));
        };
        const signer = opts.outboundSigner;
        if (!outboundTokenHash || !signer || !agentId || signing || opts.registry.getAgent(agentId)?.ws !== ws) {
          reply(null);
          return;
        }
        signing = true;
        const tokenHash = outboundTokenHash;
        void lookupByTokenHash(opts.db, tokenHash).then(async row => {
          if (!row?.can_publish || row.id !== agentId || opts.registry.getAgent(row.id)?.ws !== ws) return reply(null);
          const headers = await signer(frame.request, row, tokenHash);
          reply(opts.registry.getAgent(row.id)?.ws === ws ? headers : null);
        }).catch(() => reply(null)).finally(() => { signing = false; });
        break;
      }
      case 'approval.request': {
        const accepted = acceptTaskFrame(frame);
        if (!accepted || accepted.kind === 'handled') return;
        const b = accepted.binding;
        try {
          if (!opts.registry.getAgent(b.agentId)?.protocolCapabilities?.includes(REMOTE_APPROVAL_CAPABILITY))
            throw new Error('Remote approval capability required');
          const a = opts.registry.approvals.request(b, frame.request);
          b.sink.pushStatus({ taskId: b.taskId, contextId: b.contextId, final: false,
            status: wireStatusToA2X(approvalStatus(a), b.taskId, b.contextId) });
          acknowledge(b);
        } catch {
          opts.registry.sendToAgent(b.agentId, { type: 'task.cancel', trigger: 'invalid_approval', taskId: b.taskId, executionId: b.executionId });
          opts.registry.failTaskBinding(b, 'invalid_approval_request', 'Invalid remote approval request');
        }
        break;
      }
      case 'approval.received': {
        const accepted = acceptTaskFrame(frame);
        if (!accepted || accepted.kind === 'handled') return;
        const b = accepted.binding;
        const received = opts.registry.approvals.received(b, frame.requestId, frame.decision);
        if (!received) { acknowledge(b); break; }
        b.sink.pushStatus({ taskId: b.taskId, contextId: b.contextId, final: false,
          status: wireStatusToA2X({ state: 'working', timestamp: new Date().toISOString(), message: {
            role: 'agent', messageId: `${frame.requestId}-decision`, parts: [{ kind: 'text', text: `Tool approval: ${frame.decision}` }],
            metadata: { [APPROVAL_EXTENSION_URI]: { requestId: frame.requestId, decision: frame.decision, decidedBy: received.decidedBy } },
          } }, b.taskId, b.contextId) });
        acknowledge(b);
        break;
      }
      case 'task.status': {
        const accepted = acceptTaskFrame(frame);
        if (!accepted || accepted.kind === 'handled') return;
        const { binding: b } = accepted;
        // Diagnostic (issue #414): count liveness-heartbeat beats forwarded for
        // this task (hop 2). A heartbeat is a non-terminal working status tagged
        // `metadata[<URI>].heartbeat === true`; other `task.status` frames don't
        // count. Surfaced on the terminal log below.
        if (isHeartbeatStatusFrame(frame.metadata)) {
          b.heartbeats = (b.heartbeats ?? 0) + 1;
        }
        const waiting = opts.registry.approvals.waiting(b);
        b.sink.pushStatus({
          taskId: frame.taskId,
          contextId: b.contextId,
          final: false,
          status: wireStatusToA2X(waiting ? approvalStatus(waiting) : frame.status, frame.taskId, b.contextId),
          // Pass the frame's metadata through verbatim onto the A2A
          // `TaskStatusUpdateEvent.metadata` (top-level — NOT
          // status.message.metadata). The oai2a2a codec reads the liveness
          // heartbeat marker off `event.metadata[<URI>].heartbeat` here
          // (planetarium/a2x-internal-router#95).
          ...(frame.metadata !== undefined ? { metadata: frame.metadata } : {}),
        }, waiting ? undefined : outputReceipt(frame));
        acknowledge(b);
        break;
      }
      case 'task.artifact': {
        const accepted = acceptTaskFrame(frame);
        if (!accepted || accepted.kind === 'handled') return;
        const { binding: b } = accepted;
        const taggedProposal = frame.artifact.extensions?.includes(OPERATION_APPROVAL_EXTENSION_URI);
        const proposalPart = frame.artifact.parts.some(part => part.kind === 'data' && part.data.type === OPERATION_PROPOSAL_TYPE);
        if (taggedProposal || proposalPart) {
          const grant = b.operationGrant;
          const conn = opts.registry.getAgent(b.agentId);
          const [part] = frame.artifact.parts;
          if (!taggedProposal || !grant || grant.ownerRevision !== conn?.ownerRevision ||
              !operationGrantIsActive(grant.grantKey, conn.allowedCallers) ||
              frame.append || !frame.lastChunk || frame.artifact.parts.length !== 1 ||
              part?.kind !== 'data' || part.data.type !== OPERATION_PROPOSAL_TYPE ||
              typeof part.data.operation !== 'string' || !grant.names.includes(part.data.operation)) {
            opts.registry.sendToAgent(b.agentId, { type: 'task.cancel', trigger: 'invalid_proposal', taskId: b.taskId, executionId: b.executionId });
            opts.registry.failTaskBinding(b, 'invalid_operation_proposal', 'Invalid operation proposal');
            return;
          }
        }
        b.sink.pushArtifact({
          taskId: frame.taskId,
          contextId: b.contextId,
          artifact: {
            artifactId: frame.artifact.artifactId,
            ...(frame.artifact.name !== undefined ? { name: frame.artifact.name } : {}),
            ...(frame.artifact.metadata !== undefined ? { metadata: frame.artifact.metadata } : {}),
            ...(frame.artifact.extensions !== undefined ? { extensions: frame.artifact.extensions } : {}),
            parts: frame.artifact.parts.map(partToA2X),
          },
          append: frame.append,
          lastChunk: frame.lastChunk,
        }, outputReceipt(frame));
        acknowledge(b);
        break;
      }
      case 'task.complete': {
        const accepted = acceptTaskFrame(frame);
        if (accepted?.kind === 'handled') return;
        const b = accepted?.binding;
        if (!b) {
          // No live binding for this taskId — the terminal frame cannot be
          // delivered and the corresponding stream (if any) will not close via
          // this frame. Surface it: a dropped terminal is the signature of a
          // wedged SSE stream, and this path is otherwise silent.
          logEvent('dropped_terminal_frame', {
            agentId: agentId ?? undefined,
            taskId: truncate(frame.taskId, 128),
            kind: 'task.complete',
            state: frame.status.state,
          });
          return;
        }
        // Stash the reported token usage before the terminal status reaches
        // the sink: the executor prices the task off the binding when it
        // consumes that event, and pushStatus only enqueues, so setting it
        // first makes the ordering unconditional.
        if (frame.usage !== undefined) b.usage = frame.usage;
        b.sink.pushStatus({
          taskId: frame.taskId,
          contextId: b.contextId,
          final: true,
          status: wireStatusToA2X(frame.status, frame.taskId, b.contextId),
        }, outputReceipt(frame));
        b.sink.finish();
        if (b.executionId !== undefined && b.nextClientSeq !== undefined) {
          opts.registry.rememberTerminalReceipt(b, b.nextClientSeq - 1);
        }
        opts.registry.unbindTask(frame.taskId, b);
        acknowledge(b);
        logEvent('task_completed', {
          agentId: b.agentId,
          backend: opts.registry.getAgent(b.agentId)?.backendKind ?? 'inline',
          taskId: frame.taskId,
          contextId: b.contextId,
          state: frame.status.state,
          heartbeatsForwarded: b.heartbeats ?? 0,
          ...(b.principalId !== undefined ? { principalId: b.principalId } : {}),
        });
        break;
      }
      case 'task.fail': {
        const accepted = acceptTaskFrame(frame);
        if (accepted?.kind === 'handled') return;
        const b = accepted?.binding;
        if (!b) {
          logEvent('dropped_terminal_frame', {
            agentId: agentId ?? undefined,
            taskId: truncate(frame.taskId, 128),
            kind: 'task.fail',
            errorCode: frame.error.code,
          });
          return;
        }
        b.sink.pushStatus({
          taskId: frame.taskId,
          contextId: b.contextId,
          final: true,
          status: {
            state: TaskState.FAILED,
            timestamp: new Date().toISOString(),
            message: {
              messageId: `${frame.taskId}-err`,
              role: 'agent',
              parts: [{ text: `${frame.error.code}: ${frame.error.message}` }],
              ...terminalErrorMessageFields(frame.error, b.requestedExtensions),
              taskId: frame.taskId,
              contextId: b.contextId,
            },
          },
        });
        b.sink.finish();
        if (b.executionId !== undefined && b.nextClientSeq !== undefined) {
          opts.registry.rememberTerminalReceipt(b, b.nextClientSeq - 1);
        }
        opts.registry.unbindTask(frame.taskId, b);
        acknowledge(b);
        logEvent('task_failed_by_client', {
          agentId: b.agentId,
          backend: opts.registry.getAgent(b.agentId)?.backendKind ?? 'inline',
          taskId: frame.taskId,
          contextId: b.contextId,
          errorCode: frame.error.code,
          errorMessage: truncate(frame.error.message, 256),
          heartbeatsForwarded: b.heartbeats ?? 0,
          ...(b.principalId !== undefined ? { principalId: b.principalId } : {}),
        });
        break;
      }
      case 'usage.response':
        // Only the agent the request was issued to may resolve it.
        if (agentId) resolveUsageResponse(agentId, frame);
        break;
      case 'pong':
        break;
      case 'hello':
        opts.registry.noteServerClose(ws);
        ws.close(4007, 'duplicate hello');
        break;
    }
  }

  function outputReceipt(frame: { callerOutputId?: string; seq?: number }) {
    return frame.callerOutputId && frame.seq !== undefined ? { id: frame.callerOutputId, seq: frame.seq } : undefined;
  }

  function acknowledge(binding: TaskBinding): void {
    if (binding.executionId === undefined || binding.nextClientSeq === undefined) return;
    if (ws.readyState !== ws.OPEN) return;
    ws.send(
      encodeFrame({
        type: 'task.ack',
        taskId: binding.taskId,
        executionId: binding.executionId,
        acceptedSeq: binding.nextClientSeq - 1,
      }),
    );
  }

  function acknowledgeReceipt(frame: TaskUpFrame): boolean {
    if (agentId === null || frame.executionId === undefined || frame.seq === undefined) return false;
    const receipt = opts.registry.getTerminalReceipt(frame.executionId, agentId, frame.taskId);
    if (!receipt || frame.seq > receipt.acceptedSeq) return false;
    if (ws.readyState === ws.OPEN) {
      ws.send(
        encodeFrame({
          type: 'task.ack',
          taskId: frame.taskId,
          executionId: frame.executionId,
          acceptedSeq: receipt.acceptedSeq,
        }),
      );
    }
    return true;
  }

  // A reliable frame for an execution this process has neither a binding nor a
  // terminal receipt for can never be accepted: executionIds are minted per
  // dispatch by the server, so the binding is not merely late — it is gone (a
  // server restart, issue #640; or an execution the server already ended). Left
  // unanswered, the client keeps the frames unacknowledged and keeps its backend
  // running until its pending-age limit expires, then drops the socket. Answer
  // with an execution-scoped `task.cancel` instead, which the client treats as
  // the fail-closed signal. A cancel naming the old executionId cannot touch a
  // newer run that reuses the taskId; the client only honors it for the
  // matching execution.
  //
  // Limit: the client honors an execution-scoped cancel only while that run is
  // still in its `inflight` map — it then aborts the backend and releases the
  // run's retained frames, so there is no 60 s expiry. For a run whose backend
  // already finished (its terminal is retained but unacknowledged) the cancel
  // is a no-op: those frames still expire after the client's 60 s pending-age
  // limit, and the client drops the socket once. Closing that needs a client
  // change (release retained frames on a cancel with no matching run).
  //
  // `taskId`/`executionId` are client-supplied, so the cancel is sent only when
  // the stored task is owned by this connection's agent. The lookup is a primary
  // key read of `owner_agent` alone (never `task_json`). Replays arrive in
  // bursts, so each (taskId, executionId) pair is looked up and answered at
  // most once per connection. The key is the pair, not the executionId alone,
  // so a first frame naming a foreign or missing task id cannot suppress a
  // later cancel for the same executionId on an owned task. The per-connection
  // set is capped so a client inventing ids cannot turn frames into unbounded
  // queries.
  const unknownExecutions = new Set<string>();
  const cancelUnknownExecution = (frame: TaskUpFrame): void => {
    const executionId = frame.executionId;
    if (agentId === null || executionId === undefined || frame.seq === undefined) return;
    // No real task id comes near this; refuse to query on (or remember) an absurd one.
    if (frame.taskId.length > MAX_LOOKUP_TASK_ID_LENGTH) return;
    // JSON keeps the pair injective whatever characters either id contains.
    const key = JSON.stringify([frame.taskId, executionId]);
    if (unknownExecutions.has(key) || unknownExecutions.size >= MAX_UNKNOWN_EXECUTIONS_PER_CONNECTION) return;
    const conn = opts.registry.getAgent(agentId);
    if (conn?.ws !== ws || !conn.protocolCapabilities?.includes(TASK_REPLAY_CAPABILITY)) return;
    unknownExecutions.add(key);
    const owner = agentId;
    const { taskId } = frame;
    const fields = {
      agentId: owner,
      taskId: truncate(taskId, 128),
      executionId: truncate(executionId, 128),
      kind: frame.type,
      seq: frame.seq,
    };
    void lookupTaskOwner(opts.db, taskId).then((ownerAgent) => {
      // The lookup awaited; a receipt can have appeared meanwhile. A binding
      // for this exact execution cannot (only this process mints executionIds,
      // and it never re-binds one), so the receipt is the only thing to recheck.
      if (opts.registry.getTerminalReceipt(executionId, owner, taskId)) return;
      if (ownerAgent !== owner) {
        logEvent('unknown_execution_frame', {
          ...fields,
          outcome: ownerAgent === undefined ? 'task_not_found' : 'not_owner',
        });
        return;
      }
      if (ws.readyState !== ws.OPEN) return;
      ws.send(encodeFrame({ type: 'task.cancel', trigger: 'unknown_execution', taskId, executionId }));
      logEvent('unknown_execution_frame', { ...fields, outcome: 'cancel_sent' });
    }).catch((err: unknown) => {
      // Not retried: the client's own pending-age expiry still bounds the run.
      logEvent('unknown_execution_frame', {
        ...fields,
        outcome: 'lookup_failed',
        error: truncate(String(err), 256),
      });
    });
  };

  function acceptTaskFrame(
    frame: TaskUpFrame,
  ): TaskFrameAcceptance | undefined {
    const current = opts.registry.getBinding(frame.taskId);
    if (!current) {
      if (acknowledgeReceipt(frame)) return { kind: 'handled' };
      cancelUnknownExecution(frame);
      return undefined;
    }
    const binding = ownedBinding(frame.taskId);
    // `current` proved the task exists, so undefined here means the ownership
    // guard already rejected and logged a foreign-agent frame. Treat that as
    // fully handled; terminal callers must not add a misleading
    // dropped_terminal_frame event for a binding that was never missing.
    if (!binding) return { kind: 'handled' };

    if (binding.executionId !== undefined) {
      if (frame.executionId === undefined) {
        logEvent('task_frame_execution_id_missing', {
          agentId: binding.agentId,
          taskId: truncate(binding.taskId, 128),
          ownerExecutionId: binding.executionId,
        });
        opts.registry.failTaskBinding(
          binding,
          'client_frame_execution_id_missing',
          'client frame execution id is required for a replay-capable execution',
        );
        opts.registry.sendToAgent(binding.agentId, {
          type: 'task.cancel', trigger: 'invalid_frame',
          taskId: binding.taskId,
          executionId: binding.executionId,
        });
        return { kind: 'handled' };
      }
      if (frame.executionId !== binding.executionId) {
        // A stale generation must never affect the current turn.
        if (!acknowledgeReceipt(frame)) {
          logEvent('execution_id_mismatch', {
            agentId: agentId ?? undefined,
            taskId: truncate(frame.taskId, 128),
            executionId: frame.executionId ? truncate(frame.executionId, 128) : undefined,
            ownerExecutionId: binding.executionId,
          });
        }
        return { kind: 'handled' };
      }
      if (frame.seq === undefined) {
        logEvent('task_frame_sequence_missing', {
          agentId: binding.agentId,
          taskId: truncate(binding.taskId, 128),
          executionId: binding.executionId,
        });
        opts.registry.failTaskBinding(
          binding,
          'client_frame_sequence_missing',
          'client frame sequence is required for a replay-capable execution',
        );
        opts.registry.sendToAgent(binding.agentId, {
          type: 'task.cancel', trigger: 'invalid_frame',
          taskId: binding.taskId,
          executionId: binding.executionId,
        });
        return { kind: 'handled' };
      }
      const expected = binding.nextClientSeq ?? 0;
      if (frame.seq < expected) {
        acknowledge(binding);
        // A duplicate is the normal replay shape when the server accepted a
        // frame but its ack was lost with the old socket. It proves this exact
        // execution is alive just as strongly as a new frame does, so cancel
        // the disconnect hold before its original deadline can fire.
        opts.registry.resumeBinding(frame.taskId, binding.agentId);
        return { kind: 'handled' };
      }
      if (frame.seq > expected) {
        logEvent('task_frame_gap', {
          agentId: binding.agentId,
          taskId: truncate(binding.taskId, 128),
          executionId: binding.executionId,
          expectedSeq: expected,
          receivedSeq: frame.seq,
        });
        opts.registry.failTaskBinding(
          binding,
          'client_frame_gap',
          `client frame sequence gap: expected ${expected}, received ${frame.seq}`,
        );
        opts.registry.sendToAgent(binding.agentId, {
          type: 'task.cancel', trigger: 'invalid_frame',
          taskId: binding.taskId,
          executionId: binding.executionId,
        });
        return { kind: 'handled' };
      }
      binding.nextClientSeq = expected + 1;
    } else if (frame.executionId !== undefined || frame.seq !== undefined) {
      // A reliable frame cannot be attached to a legacy binding merely because
      // A2A reused the same taskId.
      return acknowledgeReceipt(frame) ? { kind: 'handled' } : undefined;
    }

    // Only an accepted, generation-correct, gap-free frame proves that this
    // exact binding survived the reconnect.
    if (agentId !== null) opts.registry.resumeBinding(frame.taskId, agentId);
    const parts = frame.type === 'task.artifact' ? frame.artifact.parts :
      frame.type === 'task.complete' || frame.type === 'task.status' ? frame.status.message?.parts : undefined;
    if (parts?.some(part => part.kind === 'file' && part.file.uri?.startsWith(MANAGED_FILE_PREFIX) &&
        !binding.confirmedAttachments?.has(part.file.uri))) {
      opts.registry.failTaskBinding(binding, 'invalid_attachment', 'Attachment was not confirmed for this execution');
      opts.registry.sendToAgent(binding.agentId, { type: 'task.cancel', trigger: 'invalid_frame',
        taskId: binding.taskId, executionId: binding.executionId });
      return { kind: 'handled' };
    }
    return { kind: 'binding', binding };
  }

  ws.on('close', (code: number, reason: Buffer) => {
    ingress.dispose();
    transport.off('data', onTransportData);
    clearTimeout(helloTimeout);
    observedCloseCode = code;
    if (agentId) {
      // Look up the live connection BEFORE unregistering so the disconnect log
      // carries the same identifying detail as client_connected.
      const conn = opts.registry.getAgent(agentId);
      logEvent('client_disconnected', {
        agentId,
        // The close code decides whether in-flight tasks get a reconnect grace
        // hold (issue #474), so it belongs in the log the operator reads when
        // asking why a task did or didn't survive a drop. It was previously
        // discarded outright, which is why the 2026-08-20 incident left no
        // record of what the SERVER's socket saw — the 1012 in that report is
        // what the CLIENT observed, and the two ends need not agree.
        // `reason` is remote-supplied, so truncate it like every other
        // client-controlled string we log.
        closeCode: code,
        ...(reason.length > 0 ? { closeReason: truncate(reason.toString('utf8'), 128) } : {}),
        ...(conn
          ? {
              clientId: conn.clientId,
              email: conn.ownerEmail ?? undefined,
              ownerPrincipal: conn.ownerPrincipal,
              backend: conn.backendKind ?? 'inline',
              connectedMs: Date.now() - conn.connectedAt,
            }
          : {}),
      });
      opts.registry.unregisterAgent(agentId, ws, code);
    }
  });

  ws.on('error', (err) => {
    // `ws` rejects an oversized message before our message handler runs. Mark
    // that transport-level protocol verdict explicitly so the subsequent
    // abnormal close cannot accidentally earn a reconnect grace hold.
    if ((err as NodeJS.ErrnoException).code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
      opts.registry.noteServerClose(ws);
    }
    console.error('[server] ws error:', err);
  });
}
