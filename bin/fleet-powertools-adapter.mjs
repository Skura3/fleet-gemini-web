#!/usr/bin/env -S node --no-warnings
/**
 * Fleet Powertools Companion adapter (protocol v1).
 *
 * Host-facing CLI / NDJSON bridge:
 *   probe      print the probe JSON contract
 *   install    materialize a companion into <target>/.fleet/companions/<slug>
 *   uninstall  remove that companion directory
 *   list       list installed companions
 *   run        run one turn, streaming NDJSON events (init -> phase -> delta -> done)
 *   serve      long-running NDJSON request loop on stdin/stdout
 */
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import {
  COMPANION_TURN_METHOD,
  POWERTOOLS_PROTOCOL,
  POWERTOOLS_PROTOCOL_VERSION,
  collectPowertoolsProbe,
  formatCompanionEvent,
  installCompanion,
  listInstalledCompanions,
  probeCompanions,
  runCompanionTurn,
  slugifyCompanionId,
  uninstallCompanion
} from '../lib/powertools-companion.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { loadSettings } from '../lib/settings.mjs';

const USAGE = `Fleet Powertools Companion adapter 鈥?protocol ${POWERTOOLS_PROTOCOL} v${POWERTOOLS_PROTOCOL_VERSION}

Usage:
  fleet-powertools-adapter probe [--target <dir>] [--companion <id>]
  fleet-powertools-adapter install --companion <id> [--target <dir>]
  fleet-powertools-adapter install --all [--target <dir>]
  fleet-powertools-adapter uninstall --companion <id> [--target <dir>]
  fleet-powertools-adapter list [--target <dir>]
  fleet-powertools-adapter run --companion <id> --prompt <text> [--cwd <dir>]
                               [--model <id>] [--effort <level>] [--session <id>]
                               [--permission <mode>] [--timeout <ms>]
  fleet-powertools-adapter serve [--target <dir>]

Aliases: --id for --companion, --dir for --target, --text for --prompt.
`;

function parseFlags(args) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function loadContext() {
  let paths = null;
  let settings = {};
  try {
    paths = resolveFleetPaths(process.env);
    settings = loadSettings(paths);
  } catch {
    settings = {};
  }
  return { paths, settings };
}

function targetDirOf(flags) {
  const raw = flags.target || flags.dir;
  return resolve(typeof raw === 'string' ? raw : process.cwd());
}

let positionalsRef = [];

function pickCompanion(flags) {
  const raw = flags.companion || flags.id || positionalsRef[0];
  return typeof raw === 'string' ? raw : '';
}

async function resolveCatalog(settings, { targetDir = '', companions = null } = {}) {
  const probe = companions
    ? probeCompanions({ companions, settings, targetDir })
    : await collectPowertoolsProbe({ settings, targetDir });
  return { catalog: probe.companions, probe };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function commandProbe(flags) {
  const { settings } = loadContext();
  const targetDir = targetDirOf(flags);
  const only = pickCompanion(flags);

  const probe = await collectPowertoolsProbe({ settings, targetDir });
  const payload = only
    ? {
        ...probe,
        companions: probe.companions.filter((row) => row.id === slugifyCompanionId(only)),
        summary: { ...probe.summary, filteredBy: slugifyCompanionId(only) }
      }
    : probe;

  printJson(payload);
}

async function commandInstall(flags) {
  const { settings } = loadContext();
  const targetDir = targetDirOf(flags);
  const installAll = Boolean(flags.all);
  const requested = pickCompanion(flags);

  if (!installAll && !requested) {
    process.stderr.write('install requires --companion <id> or --all\n');
    process.exitCode = 2;
    return;
  }

  const { catalog } = await resolveCatalog(settings, { targetDir });
  const wanted = installAll
    ? catalog
    : catalog.filter((row) => row.id === slugifyCompanionId(requested));

  if (wanted.length === 0) {
    process.stderr.write(`unknown companion: ${requested}\n`);
    process.exitCode = 2;
    return;
  }

  const results = wanted.map((row) => installCompanion({ targetDir, companion: row }));
  printJson({ ok: results.every((r) => r.ok), targetDir, installed: results.map((r) => ({
    id: r.id,
    dir: r.dir,
    manifestPath: r.manifestPath,
    launcherPath: r.launcherPath,
    created: r.created,
    updated: r.updated
  })) });
}

async function commandUninstall(flags) {
  const targetDir = targetDirOf(flags);
  const requested = pickCompanion(flags);
  if (!requested) {
    process.stderr.write('uninstall requires --companion <id>\n');
    process.exitCode = 2;
    return;
  }

  const result = uninstallCompanion({ targetDir, companionId: requested });
  printJson(result);
  if (!result.ok) process.exitCode = 1;
}

function commandList(flags) {
  const targetDir = targetDirOf(flags);
  const installed = listInstalledCompanions(targetDir);
  printJson({ ok: true, targetDir, protocol: POWERTOOLS_PROTOCOL, version: POWERTOOLS_PROTOCOL_VERSION, installed });
}

async function commandRun(flags) {
  const { settings } = loadContext();
  const companionId = pickCompanion(flags);
  const prompt = typeof flags.prompt === 'string' ? flags.prompt : typeof flags.text === 'string' ? flags.text : '';

  if (!companionId || !prompt) {
    process.stderr.write('run requires --companion <id> and --prompt <text>\n');
    process.exitCode = 2;
    return;
  }

  const { catalog } = await resolveCatalog(settings, {});
  const descriptor = catalog.find((row) => row.id === slugifyCompanionId(companionId));
  if (!descriptor) {
    process.stderr.write(`unknown companion: ${companionId}\n`);
    process.exitCode = 2;
    return;
  }

  const result = await runCompanionTurn({
    companion: descriptor,
    prompt,
    cwd: resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd()),
    model: typeof flags.model === 'string' ? flags.model : '',
    effort: typeof flags.effort === 'string' ? flags.effort : '',
    sessionId: typeof flags.session === 'string' ? flags.session : '',
    permission: typeof flags.permission === 'string' ? flags.permission : 'workspace-write',
    timeoutMs: Number(flags.timeout) > 0 ? Number(flags.timeout) : undefined,
    write: (line) => process.stdout.write(line)
  });

  // The event stream already went to stdout; keep the human summary off it.
  process.stderr.write(`companion ${result.provider}: ${result.ok ? 'ok' : 'failed'} in ${result.durationMs}ms\n`);
  if (!result.ok) process.exitCode = 1;
}

async function commandServe(flags) {
  const { settings } = loadContext();
  const targetDir = targetDirOf(flags);
  const { catalog } = await resolveCatalog(settings, { targetDir });

  const reply = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      reply({ type: 'error', code: 'INVALID_JSON', raw: line });
      continue;
    }

    const requestId = request.id === undefined ? null : request.id;
    const method = String(request.method || '');

    if (method === 'initialize' || method === 'probe') {
      const probe = probeCompanions({ companions: catalog, settings, targetDir });
      reply({ type: 'result', requestId, method, result: probe });
      continue;
    }

    if (method === 'shutdown') {
      reply({ type: 'result', requestId, method, result: { ok: true } });
      break;
    }

    if (method === COMPANION_TURN_METHOD || method === 'turn' || method === 'session/prompt') {
      const params = request.params || {};
      const wantedId = slugifyCompanionId(params.companion || request.companion || '');
      const descriptor = catalog.find((row) => row.id === wantedId);
      if (!descriptor) {
        reply({ type: 'error', requestId, code: 'UNKNOWN_COMPANION', companion: params.companion || '' });
        continue;
      }
      await runCompanionTurn({
        companion: descriptor,
        prompt: String(params.prompt ?? ''),
        cwd: resolve(String(params.cwd || process.cwd())),
        model: String(params.model || ''),
        effort: String(params.effort || ''),
        sessionId: String(params.sessionId || ''),
        permission: String(params.permission || 'workspace-write'),
        onEvent: (event) => process.stdout.write(formatCompanionEvent({ ...event, requestId }))
      });
      continue;
    }

    reply({ type: 'error', requestId, code: 'UNKNOWN_METHOD', method });
  }
}

async function main() {
  const [command = 'probe', ...rest] = process.argv.slice(2);
  const { flags, positionals } = parseFlags(rest);
  positionalsRef = positionals;

  if (flags.version) {
    printJson({ protocol: POWERTOOLS_PROTOCOL, version: POWERTOOLS_PROTOCOL_VERSION });
    return;
  }

  switch (command) {
    case 'probe':
      await commandProbe(flags);
      return;
    case 'install':
      await commandInstall(flags);
      return;
    case 'uninstall':
      await commandUninstall(flags);
      return;
    case 'list':
    case 'ls':
      commandList(flags);
      return;
    case 'run':
      await commandRun(flags);
      return;
    case 'serve':
      await commandServe(flags);
      return;
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(USAGE);
      return;
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
      process.exitCode = 2;
      if (positionals.length > 0) process.stderr.write(`unexpected: ${positionals.join(' ')}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exit(1);
});
