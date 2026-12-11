import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const PLUGIN_ROOT = resolve(__dirname, '..');

export function getDefaultMemoryNestDir(home = homedir(), _platform = process.platform) {
  return join(home, 'Agent_collaboration', 'memory-nest');
}

export const DEFAULT_MEMORY_NEST_DIR = getDefaultMemoryNestDir();

function sanitizeHostId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .split('.')[0]
    .replace(/[^a-z0-9_-]/g, '-');
  return cleaned || 'localhost';
}

export function resolveHostId(env = process.env, home = homedir()) {
  if (env.AGENT_NEST_HOST && env.AGENT_NEST_HOST.trim()) {
    return sanitizeHostId(env.AGENT_NEST_HOST);
  }
  const hostFile = join(home, '.agent_nest_host');
  if (existsSync(hostFile)) {
    try {
      const content = readFileSync(hostFile, 'utf8').trim();
      if (content) return sanitizeHostId(content);
    } catch {
      // ignore read errors
    }
  }
  return sanitizeHostId(hostname());
}

function isFleetPluginDataPath(rawPath) {
  const trimmed = String(rawPath || '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return false;
  return basename(trimmed).toLowerCase() === 'fleet';
}

/**
 * Resolve all runtime storage paths for Fleet across Linux, macOS, and Windows 11.
 * Respects PLUGIN_DATA / FLEET_DATA_DIR / FLEET_MEMORY_NEST_DIR for test & standalone isolation.
 */
export function resolveFleetPaths(env = process.env, overrides = {}) {
  if (
    env &&
    typeof env === 'object' &&
    typeof env.settingsPath === 'string' &&
    typeof env.sqlitePath === 'string' &&
    (!overrides || Object.keys(overrides).length === 0)
  ) {
    return env;
  }
  const home = overrides.home || env.HOME || env.USERPROFILE || homedir();
  const envPluginData = isFleetPluginDataPath(env.PLUGIN_DATA) ? env.PLUGIN_DATA.trim() : '';
  const pluginDataDir = resolve(
    overrides.pluginDataDir ||
      env.FLEET_DATA_DIR ||
      envPluginData ||
      join(home, '.gemini', 'antigravity', 'plugin_data', 'fleet')
  );

  const settingsPath = join(pluginDataDir, 'settings.json');
  let configuredNestDir = '';
  if (!overrides.memoryNestDir && !env.FLEET_MEMORY_NEST_DIR && existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      if (typeof parsed?.memory?.nestDir === 'string' && parsed.memory.nestDir.trim()) {
        configuredNestDir = parsed.memory.nestDir.trim();
      }
    } catch {
      // ignore invalid settings file during path resolution
    }
  }

  const memoryNestDir = resolve(
    overrides.memoryNestDir ||
      env.FLEET_MEMORY_NEST_DIR ||
      configuredNestDir ||
      getDefaultMemoryNestDir(home)
  );

  const memoryCacheDir = resolve(
    overrides.memoryCacheDir ||
      env.FLEET_MEMORY_CACHE_DIR ||
      join(pluginDataDir, 'memory-cache')
  );

  return {
    home,
    pluginRoot: PLUGIN_ROOT,
    pluginDataDir,
    settingsPath,
    sqlitePath: join(pluginDataDir, 'fleet.sqlite'),
    memoryNestDir,
    memoryCacheDir,
    hostId: overrides.hostId || resolveHostId(env, home),
    agentId: overrides.agentId || env.AGENT_NEST_AGENT_ID || 'fleet-coordinator'
  };
}
