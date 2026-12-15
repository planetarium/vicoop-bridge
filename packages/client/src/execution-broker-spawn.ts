import { exitCode, exitSignal, spawnErrorCategory, type BrokerTermination } from './process-termination.js';
import { spawn as nodeSpawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { CALLER_FILE_MCP, FILE_DELIVERY_REJECTION, MAX_FILE_REQUESTS_PER_EXECUTION } from './caller-file-delivery.js';
import { EventEmitter } from 'node:events';
import { Duplex, PassThrough, Writable } from 'node:stream';
import type { createExecutionAuthBroker } from './execution-auth-broker.js';
import { EXECUTION_BROKER_RELAY } from './execution-broker-relay.js';
import { EXECUTION_BROKER_SUPERVISOR } from './execution-broker-supervisor.js';
import type { ChildHandle, SpawnFn } from './spawn-adapter.js';
import { createCredentialProxies, type ServiceProxy } from './credential-proxy.js';
import type { CredentialProxyOptions } from './credential-proxy-config.js';
import { CREDENTIAL_PROXY_FETCH } from './credential-proxy-fetch.js';

// The Docker channel itself binds a grant to this execution and runtime.
// A grant stolen by runtime B is useless on B's separate HTTP parser; there
// is no host TCP listener to address and A listens on container loopback only.
export function createExecutionBrokerSpawn(container: string | (() => string), opts: {
  backend: 'claude' | 'codex';
  createBroker: () => ReturnType<typeof createExecutionAuthBroker>;
  ttlMs?: number;
  authentication?: 'oauth' | 'api-key';
  codexCatalog?: string;
  spawnImpl?: typeof nodeSpawn;
  cleanupSpawnImpl?: typeof nodeSpawn;
  credentialProxy?: CredentialProxyOptions;
  createServiceProxies?: () => ServiceProxy[];
  fileDelivery?: { description: string; operations?: string[]; filesEnabled?: boolean; bind(): (input: unknown, signal: AbortSignal, tool?: string) => Promise<object> };
}) {
  const running = new Set<() => void>();
  let stopped = false;
  const spawn: SpawnFn = (command, args, options) => {
    if (stopped) throw new Error('Execution authentication transport is stopped');
    // A cached context worker may bind a new container between executions.
    // Capture once: delayed close/cleanup must never target its replacement.
    const executionContainer = typeof container === 'function' ? container() : container;
    const env = options.env ?? {};
    // Per-spawn backend knobs only. Never carry arbitrary host environment.
    for (const key of Object.keys(env)) {
      if (!['ENABLE_PROMPT_CACHING_1H', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'MAX_THINKING_TOKENS', 'CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING'].includes(key)) {
        throw new Error(`Unsupported broker container spawn environment: ${key}`);
      }
    }
    const promptFiles: Array<{argIndex:number; content:Buffer}> = [];
    let stagedBytes = 0;
    if(opts.backend==='codex' && opts.codexCatalog) {
      const content=Buffer.from(opts.codexCatalog);
      if(content.length>2*1024*1024)throw new Error('Codex model catalog exceeds staging limit');
      promptFiles.push({argIndex:-1,content});stagedBytes=content.length;
    }
    for (let i = 0; i < args.length; i++) {
      if (!['--append-system-prompt-file', '--system-prompt-file'].includes(args[i])) continue;
      const path = args[++i];
      if (!path || promptFiles.length >= 2) throw new Error('Invalid Claude prompt-file arguments');
      const stat = statSync(path);
      stagedBytes += stat.size;
      if (!stat.isFile() || stagedBytes > 16 * 1024 * 1024) throw new Error('Claude prompt files exceed the staging limit');
      promptFiles.push({argIndex:i,content:readFileSync(path)});
    }
    const delivery = opts.fileDelivery;
    const operations = delivery?.operations;
    const deliverFile = delivery && (delivery.filesEnabled !== false || operations?.length) ? delivery.bind() : undefined;
    const fileToken = deliverFile ? randomBytes(32).toString('hex') : undefined;
    const fileController = new AbortController();
    let fileRequests = 0;
    const broker = opts.createBroker();
    let serviceProxies: ServiceProxy[];
    try {
      serviceProxies = opts.createServiceProxies?.() ?? (opts.credentialProxy
        ? createCredentialProxies(opts.credentialProxy, opts.ttlMs ?? 60 * 60_000) : []);
    } catch (error) { broker.revoke(); throw error; }
    // Absolute trusted binaries; disable runtime injection into the privileged
    // supervisor. The last argument is opaque relay source, run only as node.
    let relay: ReturnType<typeof nodeSpawn>;
    try {
      relay = (opts.spawnImpl ?? nodeSpawn)('docker', ['exec', '-i', '--user', '0',
        '-e', 'NODE_OPTIONS=', '-e', 'NODE_PATH=', '-e', 'LD_PRELOAD=', '-e', 'LD_LIBRARY_PATH=',
        executionContainer, '/usr/bin/tini', '-s', '--', '/usr/local/bin/node', '-e',
        EXECUTION_BROKER_SUPERVISOR, String(opts.ttlMs ?? 60 * 60_000), EXECUTION_BROKER_RELAY], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      broker.revoke();
      for (const proxy of serviceProxies) proxy.revoke();
      fileController.abort();
      throw error;
    }
    const events = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const sockets = new Map<number, Duplex>();
    const serviceFlows = new Map<number, { received(data: Buffer): void; drained(): void }>();
    let pending = '';
    let ready = false;
    let ended = false;
    let terminating = false;
    let resultCode: number | undefined;
    const termination: BrokerTermination = {
      dockerExecCode: 'unknown', dockerExecSignal: 'unknown', dockerExecError: 'unknown',
      relayReportedAppCode: 'unknown', relayReportedAppSignal: 'unknown', relayReportedAppError: 'unknown',
    };
    let readyWrite: (() => void) | undefined;
    let readyEnd: (() => void) | undefined;
    let stdinDrained: (() => void) | undefined;
    const send = (frame: object) => {
      if (ended || !relay.stdin || relay.stdin.destroyed || relay.stdin.writableEnded) return;
      if (relay.stdin.writableLength > 8 * 1024 * 1024) { fail(); return; }
      relay.stdin.write(JSON.stringify(frame) + '\n');
    };
    const stop = () => {
      fileController.abort();
      broker.revoke();
      for (const proxy of serviceProxies) proxy.revoke();
      // Close the trusted supervisor input, discarding queued workload frames.
      // A stopped relay cannot process a kill frame or drain its input queue.
      relay.stdin?.destroy();
      stdinDrained?.();
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (ended) return;
      // Mark closed before destroying sockets: their callbacks may call send(),
      // including while a full transport queue is failing this execution.
      ended = true;
      stop();
      clearTimeout(startup);
      clearTimeout(lifetime);
      running.delete(stop);
      stdout.end(); stderr.end();
      events.emit('close', code, signal);
    };
    const fail = () => {
      if (ended || terminating) return;
      terminating = true;
      resultCode = 1;
      stop();
    };
    const startup = setTimeout(fail, 15_000);
    const lifetime = setTimeout(fail, opts.ttlMs ?? 60 * 60_000);
    running.add(stop);
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        // Claude sends a whole image envelope in one write. Base64 framing
        // can exceed the 8 MiB supervisor queue even for one 5 MiB image.
        // Wait for the workload pipe between chunks, keeping EOF available
        // on the independent supervisor input for cancellation.
        let offset = 0;
        const write = () => {
          stdinDrained = undefined;
          if (ended || terminating || relay.stdin?.destroyed) return callback();
          const data = chunk.subarray(offset, offset + 48 * 1024);
          offset += data.length;
          const more = offset < chunk.length;
          if (more) stdinDrained = write;
          send({ t: 'stdin', data: data.toString('base64'), more });
          if (!more) callback();
        };
        if (ready) write(); else readyWrite = write;
      },
      final(callback) {
        const end = () => { send({ t: 'end' }); callback(); };
        if (ready) end(); else readyEnd = end;
      },
    });
    relay.stdin?.on('error', fail);
    relay.on('error', error => { termination.dockerExecError = spawnErrorCategory(error); fail(); });
    relay.on('close', (code, signal) => {
      termination.dockerExecCode = exitCode(code);
      termination.dockerExecSignal = exitSignal(signal);
      // A successful supervisor exit proves descendant cleanup, irrespective
      // of the untrusted relay's claimed exit frame. Never finish on that frame.
      if (code === 0) { finish(resultCode ?? 1, null); return; }
      // Supervisor/Docker failure leaves cleanup uncertain. Fail closed for the
      // shared runtime through the independent Docker control plane.
      stopped = true;
      for (const stop of running) stop();
      const cleanup = (opts.cleanupSpawnImpl ?? nodeSpawn)('docker', ['stop', '-t', '0', executionContainer], {stdio:'ignore'});
      let cleanupReported = false;
      const cleanupFinished = (confirmed: boolean) => {
        if (cleanupReported) return;
        cleanupReported = true;
        if (!confirmed) console.error('Runtime cleanup could not be confirmed; new executions are disabled. Restore Docker access and stop the runtime before restarting.');
        finish(1, null);
      };
      cleanup.on('error', () => cleanupFinished(false));
      cleanup.on('close', (code) => cleanupFinished(code === 0));
    });
    // Docker diagnostics can include command lines; keep them off task output.
    relay.stderr?.resume();
    relay.stdout?.setEncoding('utf8');
    relay.stdout?.on('data', (chunk: string) => {
      if (ended) return;
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf('\n')) !== -1) {
        if (end > 256 * 1024) { fail(); return; }
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        try {
          const m = JSON.parse(line);
          if (m.t === 'ready') { ready = true; clearTimeout(startup); readyWrite?.(); readyWrite = undefined; readyEnd?.(); readyEnd = undefined; }
          else if (m.t === 'stdin-drain') stdinDrained?.();
          else if (m.t === 'exit') {
            fileController.abort();
            termination.relayReportedAppCode = exitCode(m.code);
            termination.relayReportedAppSignal = exitSignal(m.signal);
            resultCode ??= Number.isInteger(m.code) ? m.code : 1;
            return;
          }
          else if (m.t === 'error') { termination.relayReportedAppError = spawnErrorCategory(m); fail(); return; }
          else if (m.t === 'stdout' || m.t === 'stderr') {
            const stream = m.t === 'stdout' ? stdout : stderr;
            if (stream.readableLength > 8 * 1024 * 1024) { fail(); return; }
            stream.write(Buffer.from(m.data, 'base64'));
          } else if (m.t === 'send-file') {
            if (!deliverFile || fileController.signal.aborted || m.token !== fileToken ||
                !Number.isSafeInteger(m.id) || m.id < 1 || ++fileRequests > MAX_FILE_REQUESTS_PER_EXECUTION) { fail(); return; }
            void deliverFile(m.input, fileController.signal, m.tool).then(
              result => { if (!fileController.signal.aborted) send({t:'file-result',id:m.id,result}); },
              () => { if (!fileController.signal.aborted) send({t:'file-result',id:m.id,result:{error:m.tool === 'propose_operation' ? 'Proposal rejected' : FILE_DELIVERY_REJECTION}}); },
            );
          } else if (m.t === 'open') {
            if (!Number.isSafeInteger(m.id) || m.id < 1 || sockets.has(m.id) || sockets.size >= 16) { fail(); return; }
            const selected = m.service === undefined ? broker : serviceProxies.find(p => p.name === m.service);
            if (!selected) { fail(); return; }
            const isService = m.service !== undefined;
            let resumeNeeded = false;
            let writeNext: (() => void) | undefined;
            let finishWrite: ((error?: Error | null) => void) | undefined;
            const resume = () => {
              if (!resumeNeeded) return;
              resumeNeeded = false; send({t:'service-resume',id:m.id});
            };
            const socket = new Duplex({
              read() { if (isService) resume(); },
              write(data, _encoding, callback) {
                if (isService) {
                  let offset = 0;
                  finishWrite = callback;
                  writeNext = () => {
                    if (offset >= data.length) {
                      writeNext = undefined; finishWrite = undefined; callback(); return;
                    }
                    const chunk = data.subarray(offset,offset + 48 * 1024); offset += chunk.length;
                    send({t:'data',id:m.id,data:chunk.toString('base64')});
                  };
                  writeNext(); return;
                }
                for (let offset = 0; offset < data.length; offset += 48 * 1024) send({ t: 'data', id: m.id, data: data.subarray(offset, offset + 48 * 1024).toString('base64') });
                callback();
              },
              destroy(_err, callback) {
                send({ t: 'close', id: m.id }); sockets.delete(m.id); serviceFlows.delete(m.id);
                writeNext = undefined;
                const pendingWrite = finishWrite; finishWrite = undefined;
                pendingWrite?.(new Error('Service channel closed')); callback();
              },
            });
            if (isService) serviceFlows.set(m.id, {
              received(data) { resumeNeeded = true; if (socket.push(data)) resume(); },
              drained() { writeNext?.(); },
            });
            socket.on('error', () => socket.destroy());
            sockets.set(m.id, socket);
            selected.attach(socket);
          } else if (m.t === 'data') {
            const socket = sockets.get(m.id);
            if (socket) {
              if (socket.readableLength > 1024 * 1024) socket.destroy();
              else {
                const data = Buffer.from(m.data, 'base64');
                const flow = serviceFlows.get(m.id);
                if (flow) flow.received(data); else socket.push(data);
              }
            }
          } else if (m.t === 'service-drain') {
            // A write acknowledgement can race the channel's close frame.
            serviceFlows.get(m.id)?.drained();
          } else if (m.t === 'close') sockets.get(m.id)?.destroy();
          else { fail(); return; }
        } catch { fail(); return; }
      }
      if (pending.length > 256 * 1024) fail();
    });
    // Only host-generated CLI prompt-file arguments are read here. Workload
    // frames cannot request host files. Transfer in bounded chunks before ready.
    void (async () => {
      for (let id = 0; id < promptFiles.length; id++) {
        const content = promptFiles[id].content;
        for (let offset = 0; offset < content.length; offset += 48 * 1024) {
          if (ended || !relay.stdin || relay.stdin.destroyed) return;
          const frame = {t:'file',id,data:content.subarray(offset,offset + 48 * 1024).toString('base64')};
          await new Promise<void>((resolve,reject) => relay.stdin!.write(JSON.stringify(frame) + '\n', err => err ? reject(err) : resolve()));
        }
      }
      send({ t: 'start', backend: opts.backend, command, args, cwd: options.cwd, env, token: broker.token,
        services: serviceProxies.map(({name, token, origins}) => ({name, token, origins})),
        ...(serviceProxies.length ? { serviceFetchModule: CREDENTIAL_PROXY_FETCH } : {}),
        authentication: opts.authentication ?? 'oauth',
        ...(deliverFile ? {fileDelivery:{token:fileToken,helper:CALLER_FILE_MCP,operations,filesEnabled:opts.fileDelivery!.filesEnabled,description:opts.fileDelivery!.description}} : {}), files:promptFiles.map((file,id)=>({id,argIndex:file.argIndex})) });
    })().catch(fail);
    return Object.assign(events, {
      ...(opts.backend === 'codex' ? {executionToken: broker.token, brokerTermination: termination} : {}),
      stdin, stdout, stderr,
      kill(_signal: NodeJS.Signals = 'SIGTERM') {
        if (ended) return false;
        fail();
        return true;
      },
    }) as ChildHandle;
  };
  return { spawn, healthy: () => !stopped, close() { stopped = true; for (const stop of running) stop(); } };
}
