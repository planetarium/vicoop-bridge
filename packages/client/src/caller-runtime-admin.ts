import { onlineCallerAdmin } from './caller-runtime-control.js';
import { longestMatch, object } from '@optique/core/constructs';
import { optional } from '@optique/core/modifiers';
import { argument, command, constant, option } from '@optique/core/primitives';
import { choice, string } from '@optique/core/valueparser';
import { message } from '@optique/core/message';
import { defaultConfigPath, readConfig } from './config.js';
import { CallerRuntimeConfig } from './caller-runtime-config.js';
import { scopeDigest } from './caller-runtime-store.js';
import { setupCallerEnvironment } from './caller-environment-setup.js';
import { DockerCallerRuntimePool } from './caller-runtime-docker.js';

function commonOptions() {
  return {
    action: constant('caller-state' as const),
    config: optional(option('--config', string({ metavar: 'PATH' }), {
      description: message`Agent config; defaults to the canonical config.json.`,
    })),
    backend: optional(option('--backend', choice(['claude', 'codex'] as const), {
      description: message`Backend state to manage; defaults to the backend selected in config.`,
    })),
  };
}
const scope = () => argument(string({ metavar: 'SCOPE' }), {
  description: message`Scope digest from container list.`,
});
const principal = () => option('--principal', string({ metavar: 'ID' }), {
  description: message`Exact verified principal ID or full federated:v1: grant (not an email alias or bare federated subject).`,
});
export const callerContainerCommands = longestMatch(
  command('list', object(commonOptions()), {
    brief: message`List retained caller scopes and capacity as JSON.`,
  }),
  command('inspect', object({ ...commonOptions(), inspectPrincipal: principal() }), {
    brief: message`Look up a retained environment by exact principal ID (daemon must be stopped).`,
  }),
  command('prepare', object({ ...commonOptions(), preparePrincipal: principal() }), {
    brief: message`Create a user's environment before their first request, retaining existing files (daemon must be stopped).`,
  }),
  command('setup', object({
    ...commonOptions(), setupPrincipal: principal(),
    setupVersion: option('--version', string({ metavar: 'VERSION' })),
    setupFrom: optional(option('--from', string({ metavar: 'DIRECTORY' }))),
    setupReplace: option('--replace'),
    setupPending: option('--pending'),
  }), { brief: message`Prepare a user's persistent workspace; pending or failed setup blocks tasks (daemon must be stopped).` }),
  command('validate', object({ ...commonOptions(), validate: constant(true) }), {
    brief: message`Validate the configured image and retained container limits without starting workloads (daemon must be stopped).`,
  }),
  command('recover', object({ ...commonOptions(), recoverScope: scope() }), {
    brief: message`Resume an incomplete allocation using validated existing storage (daemon must be stopped).`,
  }),
  command('recreate', object({ ...commonOptions(), recreateScope: scope() }), {
    brief: message`Remove a stopped caller container/network; retain its files and recreate it on the next request.`,
  }),
  command('remove', object({ ...commonOptions(), deleteScope: scope() }), {
    brief: message`Permanently remove an idle caller and its workspace.`,
  }),
);

// Keep the old command as an explicit compatibility alias.
export const callerStateCmd = command(
  'caller-state',
  object({
    ...commonOptions(),
    deleteScope: optional(option('--delete-scope', string({ metavar: 'SCOPE' }), {
      description: message`Delete the caller and all its persistent files; equivalent to container remove SCOPE.`,
    })),
    recreateScope: optional(option('--recreate-scope', string({ metavar: 'SCOPE' }), {
      description: message`Retain files and remove the stopped container; equivalent to container recreate SCOPE.`,
    })),
  }),
  { brief: message`Compatibility alias for container list/recreate/remove.` },
);
export async function runCallerState(args: {
  config?: string;
  backend?: 'claude' | 'codex';
  validate?: boolean;
  inspectPrincipal?: string;
  preparePrincipal?: string;
  setupPrincipal?: string;
  setupVersion?: string;
  setupFrom?: string;
  setupReplace?: boolean;
  setupPending?: boolean;
  deleteScope?: string;
  recreateScope?: string;
  recoverScope?: string;
}) {
  for (const value of [args.inspectPrincipal, args.preparePrincipal, args.setupPrincipal])
    if (value !== undefined && (!value.trim() || value.length > 512)) throw new Error('principal ID must contain 1 to 512 characters');
  if ([args.inspectPrincipal, args.preparePrincipal, args.setupPrincipal, args.deleteScope, args.recreateScope, args.recoverScope].filter((v) => v !== undefined).length > 1)
    throw new Error('select either one principal operation, deletion, recreation or recovery');
  for (const value of [args.deleteScope, args.recreateScope, args.recoverScope])
    if (value !== undefined && !/^[a-f0-9]{64}$/.test(value))
      throw new Error('scope must be a non-empty 64-character lowercase hexadecimal digest');
  if (args.deleteScope !== undefined && args.recreateScope !== undefined)
    throw new Error('select either deletion or recreation');
  const configPath = args.config ?? defaultConfigPath();
  const config = readConfig(configPath),
    kind = args.backend ?? config?.backend;
  if (!config?.agent_id || (kind !== 'claude' && kind !== 'codex'))
    throw new Error('config must select agent_id and claude/codex backend');
  const options = CallerRuntimeConfig.parse(
    config.backends?.[kind]?.caller_runtime,
  );
  if (!args.validate && [args.inspectPrincipal, args.preparePrincipal, args.setupPrincipal, args.recreateScope, args.recoverScope].every(value => value === undefined)) {
    const live = await onlineCallerAdmin(options.stateDirectory, config.agent_id, kind, args.deleteScope);
    if (live !== undefined) {
      console.log(JSON.stringify({ config: configPath, backend: kind, ...live as object }, null, 2));
      return;
    }
  }
  const pool = new DockerCallerRuntimePool(kind, options, config.agent_id);
  const ids = await pool.initialize(false, (args.validate ?? false) || args.recoverScope !== undefined || args.preparePrincipal !== undefined || (args.setupPrincipal !== undefined && !args.setupPending));
  try {
    const setup = args.setupPrincipal === undefined ? undefined : await setupCallerEnvironment(pool, { principalId: args.setupPrincipal, version: args.setupVersion ?? '', from: args.setupFrom, replace: args.setupReplace, pending: args.setupPending });
    if (args.recoverScope !== undefined) await pool.recover(args.recoverScope);
    if (args.preparePrincipal !== undefined) await pool.prepare(args.preparePrincipal);
    const selected = args.inspectPrincipal === undefined ? undefined : await pool.store.findPrincipal(args.inspectPrincipal);
    const selectedPreparation = args.inspectPrincipal === undefined ? undefined : await pool.store.preparation(scopeDigest(config.agent_id, args.inspectPrincipal));
    if (args.inspectPrincipal !== undefined && !selected && !selectedPreparation && !pool.store.archive(scopeDigest(config.agent_id, args.inspectPrincipal))) throw new Error('unknown principal; legacy scopes without an observed identity cannot be looked up by principal');
    const target = args.deleteScope ?? args.recreateScope;
    if (target !== undefined) {
      if (!ids.includes(target) && args.deleteScope !== undefined && pool.store.hasArchiveData(target)) await pool.purgeDormantArchive(target);
      else if (!ids.includes(target) && args.deleteScope !== undefined) await pool.store.cancelUnallocatedPreparation(target);
      else {
        if (!ids.includes(target)) throw new Error('unknown caller scope');
        await pool.remove(target, args.deleteScope !== undefined);
      }
    }
    if (args.preparePrincipal !== undefined) await pool.stop((await pool.store.findPrincipal(args.preparePrincipal))!.id);
    console.log(
      JSON.stringify(
        {
          config: configPath,
          backend: kind,
          ...(args.validate ? { validated: true } : {}),
          retainedScopes: (await pool.store.scopes()).length,
          maxScopes: options.maxScopes,
          namespace: pool.store.namespace,
          archives: pool.store.archives().filter(a => args.inspectPrincipal === undefined || a.principalId === args.inspectPrincipal)
            .map(({ id, bytes, expires }) => ({ id, bytes, expiresAt: new Date(expires).toISOString() })),
          ...(setup ? { setup } : {}),
          preparations: args.inspectPrincipal === undefined ? await pool.store.preparations() : selectedPreparation ? [{ id: scopeDigest(config.agent_id, args.inspectPrincipal), ...selectedPreparation }] : [],
          scopes: await Promise.all((args.inspectPrincipal !== undefined ? selected ? [selected] : [] : await pool.store.records()).map(async (record) => ({
            ...record,
            preparation: await pool.store.preparation(record.id),
            ...await pool.describe(record.id),
          }))),
        },
        null,
        2,
      ),
    );
  } finally {
    await pool.close();
  }
}
