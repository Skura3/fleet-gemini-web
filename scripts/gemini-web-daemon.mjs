#!/usr/bin/env node
/**
 * Fleet Gemini Web bridge daemon.
 *
 * Standalone entry point so the bridge can live in its own detached process:
 *
 *   node scripts/gemini-web-daemon.mjs [--port 18766] [--data-dir <dir>]
 *                                      [--host 127.0.0.1] [--profile default]
 *
 * It resolves Fleet runtime paths (`resolveFleetPaths`) plus settings, starts the loopback
 * HTTP + WebSocket bridge, publishes `{ pid, port, host, startedAt, ... }` to
 * `<pluginDataDir>/gemini-web/bridge-state.json` and removes that file on a graceful exit.
 */

import { appendFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  BRIDGE_ENGINE,
  BRIDGE_VERSION,
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  createGeminiWebBridgeServer,
  resolveGeminiWebDirs
} from '../lib/gemini-web-bridge.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { atomicWriteJson, loadSettings } from '../lib/settings.mjs';

const USAGE = [
  'Fleet Gemini Web bridge daemon',
  '',
  'Usage: node scripts/gemini-web-daemon.mjs [options]',
  '',
  'Options:',
  '  --port <number>        Loopback port (default 18766, 0 picks a free port)',
  '  --data-dir <path>      Fleet plugin data directory override',
  '  --host <host>          Bind host (default 127.0.0.1)',
  '  --profile <id>         Isolated browser profile id (default "default")',
  '  --token <token>        Bridge token override (default: stored secrets.json)',
  '  --help                 Show this help'
].join('\n');

function parseArgs(argv) {
  const options = {
    port: DEFAULT_BRIDGE_PORT,
    host: DEFAULT_BRIDGE_HOST,
    dataDir: '',
    profileId: '',
    token: '',
    help: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index] || '');
    if (!raw.startsWith('--')) continue;

    const eq = raw.indexOf('=');
    const key = eq >= 0 ? raw.slice(2, eq) : raw.slice(2);
    const takeValue = () => {
      if (eq >= 0) return raw.slice(eq + 1);
      const next = argv[index + 1];
      if (next !== undefined && !String(next).startsWith('--')) {
        index += 1;
        return String(next);
      }
      return '';
    };

    switch (key) {
      case 'port': {
        const value = Number(takeValue());
        options.port = Number.isFinite(value) && value >= 0 ? value : DEFAULT_BRIDGE_PORT;
        break;
      }
      case 'host':
        options.host = takeValue() || DEFAULT_BRIDGE_HOST;
        break;
      case 'data-dir':
      case 'dataDir':
        options.dataDir = takeValue();
        break;
      case 'profile':
      case 'profile-id':
        options.profileId = takeValue();
        break;
      case 'token':
        options.token = takeValue();
        break;
      case 'help':
        options.help = true;
        break;
      default:
        break;
    }
  }

  return options;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const paths = resolveFleetPaths(process.env, args.dataDir ? { pluginDataDir: resolve(args.dataDir) } : {});
const settings = loadSettings(paths);

settings.providers = settings.providers || {};
settings.providers.gemini_web = {
  ...(settings.providers.gemini_web || {})
};
if (args.token) settings.providers.gemini_web.token = args.token;
if (args.profileId) settings.providers.gemini_web.profileId = args.profileId;

const dirs = resolveGeminiWebDirs(paths);
const startedAt = new Date().toISOString();
let bridge = null;
let shuttingDown = false;

function logCrash(label, error) {
  try {
    const text = `[${new Date().toISOString()}] ${label}: ${error?.stack || error?.message || String(error)}\n`;
    appendFileSync(resolve(dirs.root, 'daemon-error.log'), text, 'utf8');
  } catch {
    // logging must never throw
  }
}

function writeStateFile() {
  if (!bridge) return;
  const health = bridge.buildHealth();
  atomicWriteJson(dirs.statePath, {
    pid: process.pid,
    host: args.host,
    port: bridge.port,
    startedAt,
    engine: BRIDGE_ENGINE,
    version: BRIDGE_VERSION,
    profileId: bridge.profileId,
    browserPid: health.browser?.pid || 0,
    browserKind: health.browser?.kind || '',
    browserHidden: Boolean(health.browser?.hidden)
  });
}

async function shutdown(reason = 'signal') {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await bridge?.close();
  } catch (error) {
    logCrash('shutdown', error);
  }
  try {
    rmSync(dirs.statePath, { force: true });
  } catch {
    // ignore
  }
  if (reason !== 'exit') process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(signal, () => {
      shutdown(signal).catch(() => process.exit(1));
    });
  } catch {
    // signal not supported on this platform
  }
}

process.on('exit', () => {
  try {
    rmSync(dirs.statePath, { force: true });
  } catch {
    // ignore
  }
});

process.on('uncaughtException', (error) => {
  logCrash('uncaughtException', error);
  shutdown('uncaughtException').catch(() => process.exit(1));
});

process.on('unhandledRejection', (reason) => {
  logCrash('unhandledRejection', reason);
});

try {
  bridge = await createGeminiWebBridgeServer({
    paths,
    settings,
    host: args.host,
    port: args.port
  });
} catch (error) {
  logCrash('startup', error);
  console.error(`[fleet-gemini-web] failed to start: ${error.message}`);
  process.exit(1);
}

bridge.events.on('state', () => {
  try {
    writeStateFile();
  } catch (error) {
    logCrash('state', error);
  }
});

writeStateFile();

console.log(`[fleet-gemini-web] listening on http://${args.host}:${bridge.port} (pid ${process.pid})`);
console.log(`[fleet-gemini-web] extension ws: ${bridge.wsUrl}`);
console.log(`[fleet-gemini-web] runtime extension dir: ${dirs.runtimeExtDir}`);
console.log(`[fleet-gemini-web] profile dir: ${bridge.profileDir}`);
