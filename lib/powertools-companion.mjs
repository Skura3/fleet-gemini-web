/**
 * Powertools Companion Protocol v1 — bridge library.
 *
 * A "companion" is a local agent CLI (dsh / qoder / qwen / kimi / codebuddy /
 * gemini / cursor-agent / copilot / opencode ...) exposed to a host process
 * through one uniform contract:
 *
 *   host  --NDJSON over stdin-->  bin/fleet-powertools-adapter.mjs  -->  agent CLI
 *   host  <--NDJSON over stdout-- bin/fleet-powertools-adapter.mjs  <--  agent CLI
 *
 * Everything here is pure Node built-ins so the bridge can run inside the
 * Fleet plugin without extra dependencies.
 *
 * Protocol v1 surface:
 *   probe    -> { protocol, version, ok, generatedAt, host, companions[], summary }
 *   install  -> <targetDir>/.fleet/companions/<slug>/{companion.json, run.cmd|run.sh}
 *   turn     -> NDJSON events, strictly ordered: init -> phase -> delta -> done
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBinary } from './binary-resolver.mjs';

export const POWERTOOLS_PROTOCOL = 'powertools-companion';
export const POWERTOOLS_PROTOCOL_VERSION = 1;
export const COMPANION_TRANSPORT = 'stdio-ndjson';
export const COMPANION_MANIFEST_FILE = 'companion.json';
export const COMPANION_EVENT_TYPES = ['init', 'phase', 'delta', 'done'];
export const COMPANION_CAPABILITIES = ['prompt', 'stream', 'session', 'model-select'];
export const COMPANION_TURN_METHOD = 'session/turn';

const ADAPTER_BIN_PATH = fileURLToPath(new URL('../bin/fleet-powertools-adapter.mjs', import.meta.url));
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/* ------------------------------------------------------------------ *
 * Slugs: companion ids become directory names and protocol identifiers,
 * so they must never keep `::` (provider::model) or `·` (label separators).
 * ------------------------------------------------------------------ */

export function slugifyCompanionId(value, { fallback = 'companion', maxLength = 48 } = {}) {
  const normalized = String(value ?? '')
    .normalize('NFKD')
    .replace(/::/g, '-')
    .replace(/[·•・|｜/\\+:：]+/g, '-')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/_{2,}/g, '_')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .toLowerCase();

  const clipped = normalized.slice(0, Math.max(1, maxLength)).replace(/[-_]+$/g, '');
  if (!clipped) return fallback;
  return SLUG_PATTERN.test(clipped) ? clipped : fallback;
}

export function isCompanionSlug(value) {
  return SLUG_PATTERN.test(String(value ?? ''));
}

/* ------------------------------------------------------------------ *
 * Catalog
 * ------------------------------------------------------------------ */

function toArray(value) {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter((item) => item !== '');
  if (value === undefined || value === null || value === '') return [];
  return [String(value)];
}

/** Normalize any preset / settings / hand-written descriptor. */
export function toCompanionDescriptor(input = {}) {
  const rawId = input.id || input.name || input.command || 'companion';
  const id = slugifyCompanionId(rawId);
  return {
    id,
    name: String(input.name || rawId),
    label: String(input.label || input.name || rawId),
    // `protocol` is the upstream agent protocol (acp / cli); the companion
    // transport is always NDJSON stdio in v1.
    protocol: String(input.protocol || 'cli'),
    transport: String(input.transport || COMPANION_TRANSPORT),
    command: String(input.command || id),
    fallbackCommands: toArray(input.fallbackCommands),
    args: toArray(input.args),
    model: String(input.model || ''),
    effort: String(input.effort || ''),
    enabled: input.enabled !== false,
    capabilities: toArray(input.capabilities).length > 0 ? toArray(input.capabilities) : [...COMPANION_CAPABILITIES],
    permission: String(input.permission || ''),
    timeoutMs: Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : 0
  };
}

/**
 * Build the catalog from explicit descriptors, then settings.powertools.companions,
 * then settings.externalAgents. Later entries never override earlier ids.
 */
export function resolveCompanionCatalog(settings = {}, { presets = [] } = {}) {
  const sources = [
    Array.isArray(presets) ? presets : [],
    Array.isArray(settings?.powertools?.companions) ? settings.powertools.companions : [],
    Array.isArray(settings?.externalAgents) ? settings.externalAgents : []
  ];

  const byId = new Map();
  for (const source of sources) {
    for (const entry of source) {
      if (!entry || typeof entry !== 'object') continue;
      const descriptor = toCompanionDescriptor(entry);
      if (!byId.has(descriptor.id)) byId.set(descriptor.id, descriptor);
    }
  }
  return [...byId.values()];
}

/** Best-effort bridge to the ACP adapter presets (item 1) without a hard dependency. */
export async function loadCompanionPresets() {
  try {
    const mod = await import('./adapters/acp-cli-adapter.mjs');
    return Array.isArray(mod.EXTERNAL_AGENT_PRESETS) ? mod.EXTERNAL_AGENT_PRESETS : [];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * Install layout
 * ------------------------------------------------------------------ */

export function companionRoot(targetDir) {
  return join(resolvePath(String(targetDir || '.')), '.fleet', 'companions');
}

export function companionInstallDir(targetDir, companionId) {
  return join(companionRoot(targetDir), slugifyCompanionId(companionId));
}

export function buildCompanionManifest(descriptor, { now = Date.now(), adapterPath = ADAPTER_BIN_PATH } = {}) {
  const desc = toCompanionDescriptor(descriptor);
  const stamp = new Date(now).toISOString();
  return {
    protocol: POWERTOOLS_PROTOCOL,
    version: POWERTOOLS_PROTOCOL_VERSION,
    id: desc.id,
    name: desc.name,
    label: desc.label,
    protocolKind: desc.protocol,
    transport: desc.transport,
    command: desc.command,
    args: desc.args,
    fallbackCommands: desc.fallbackCommands,
    model: desc.model,
    effort: desc.effort,
    capabilities: desc.capabilities,
    entry: {
      command: process.execPath,
      args: [adapterPath, 'run', '--companion', desc.id]
    },
    method: COMPANION_TURN_METHOD,
    installedAt: stamp,
    updatedAt: stamp
  };
}

function writeCompanionLauncher(dir, manifest) {
  const isWindows = process.platform === 'win32';
  const launcherPath = join(dir, isWindows ? 'run.cmd' : 'run.sh');
  const argv = [manifest.entry.command, ...manifest.entry.args].map((part) => `"${part}"`).join(' ');
  const body = isWindows
    ? `@echo off\r\nrem Powertools Companion Protocol v1 launcher\r\n${argv} %*\r\n`
    : `#!/usr/bin/env sh\n# Powertools Companion Protocol v1 launcher\nexec ${argv} "$@"\n`;
  writeFileSync(launcherPath, body, 'utf8');
  if (!isWindows) {
    try {
      chmodSync(launcherPath, 0o755);
    } catch {
      // best effort on filesystems without POSIX modes
    }
  }
  return launcherPath;
}

/** Install (or refresh) one companion directory. Idempotent. */
export function installCompanion({ targetDir, companion, now = Date.now(), adapterPath = ADAPTER_BIN_PATH } = {}) {
  if (!targetDir) throw new Error('installCompanion requires targetDir');
  if (!companion) throw new Error('installCompanion requires companion');

  const manifest = buildCompanionManifest(companion, { now, adapterPath });
  const dir = companionInstallDir(targetDir, manifest.id);
  const manifestPath = join(dir, COMPANION_MANIFEST_FILE);
  const existed = existsSync(manifestPath);

  // Keep the original install timestamp across refreshes.
  if (existed) {
    try {
      const previous = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (previous?.installedAt) manifest.installedAt = String(previous.installedAt);
    } catch {
      // corrupt previous manifest: overwrite it
    }
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const launcherPath = writeCompanionLauncher(dir, manifest);

  return {
    ok: true,
    id: manifest.id,
    dir,
    manifestPath,
    launcherPath,
    created: !existed,
    updated: existed,
    manifest
  };
}

/** Remove one companion directory. Safe on missing directories. */
export function uninstallCompanion({ targetDir, companionId } = {}) {
  if (!targetDir) throw new Error('uninstallCompanion requires targetDir');
  if (!companionId) throw new Error('uninstallCompanion requires companionId');

  const id = slugifyCompanionId(companionId);
  const dir = companionInstallDir(targetDir, id);
  if (!existsSync(dir)) return { ok: false, removed: false, id, dir, reason: 'not-installed' };

  rmSync(dir, { recursive: true, force: true });
  return { ok: true, removed: true, id, dir };
}

export function readCompanionManifest(targetDir, companionId) {
  const dir = companionInstallDir(targetDir, companionId);
  const manifestPath = join(dir, COMPANION_MANIFEST_FILE);
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return { ...parsed, dir, manifestPath };
  } catch {
    return null;
  }
}

export function listInstalledCompanions(targetDir) {
  const root = companionRoot(targetDir);
  if (!existsSync(root)) return [];

  const installed = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(root, entry.name, COMPANION_MANIFEST_FILE);
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      installed.push({
        id: String(manifest.id || entry.name),
        name: String(manifest.name || entry.name),
        protocol: String(manifest.protocolKind || manifest.protocol || 'cli'),
        transport: String(manifest.transport || COMPANION_TRANSPORT),
        command: String(manifest.command || ''),
        args: Array.isArray(manifest.args) ? manifest.args : [],
        dir: join(root, entry.name),
        manifestPath,
        installedAt: String(manifest.installedAt || ''),
        updatedAt: String(manifest.updatedAt || '')
      });
    } catch {
      // skip corrupt manifests instead of failing the whole listing
    }
  }
  return installed.sort((a, b) => a.id.localeCompare(b.id));
}

/* ------------------------------------------------------------------ *
 * Probe (the JSON contract hosts parse)
 * ------------------------------------------------------------------ */

export function probeCompanions({
  companions,
  settings = {},
  env = process.env,
  targetDir = '',
  resolveBinaryImpl = resolveBinary,
  now = Date.now()
} = {}) {
  const catalog = Array.isArray(companions)
    ? companions.map((entry) => toCompanionDescriptor(entry))
    : resolveCompanionCatalog(settings);

  const installedIds = new Set(targetDir ? listInstalledCompanions(targetDir).map((c) => c.id) : []);

  const rows = catalog.map((desc) => {
    const candidates = [desc.command, ...desc.fallbackCommands].filter(Boolean);
    let binaryPath = '';
    let matchedCommand = '';
    for (const candidate of candidates) {
      let found = null;
      try {
        found = resolveBinaryImpl(candidate, settings, env);
      } catch {
        found = null;
      }
      if (found) {
        binaryPath = String(found);
        matchedCommand = candidate;
        break;
      }
    }

    return {
      id: desc.id,
      name: desc.name,
      protocol: desc.protocol,
      transport: desc.transport,
      enabled: desc.enabled,
      installed: Boolean(binaryPath),
      binaryPath,
      command: matchedCommand || desc.command,
      args: desc.args,
      capabilities: desc.capabilities,
      installState: targetDir ? (installedIds.has(desc.id) ? 'installed' : 'absent') : 'unknown',
      installDir: targetDir ? companionInstallDir(targetDir, desc.id) : ''
    };
  });

  const installed = rows.filter((row) => row.installed);
  return {
    protocol: POWERTOOLS_PROTOCOL,
    version: POWERTOOLS_PROTOCOL_VERSION,
    ok: true,
    generatedAt: new Date(now).toISOString(),
    host: {
      platform: process.platform,
      node: process.version,
      cwd: process.cwd()
    },
    companions: rows,
    summary: {
      total: rows.length,
      installed: installed.length,
      enabled: rows.filter((row) => row.enabled).length,
      ready: installed.filter((row) => row.enabled).length,
      installState: targetDir ? 'tracked' : 'unknown'
    }
  };
}

/** Probe with the ACP presets bridged in when that module is available. */
export async function collectPowertoolsProbe({ settings = {}, env = process.env, targetDir = '', now = Date.now() } = {}) {
  const presets = await loadCompanionPresets();
  const catalog = resolveCompanionCatalog(settings, { presets });
  return probeCompanions({ companions: catalog, settings, env, targetDir, now });
}

/* ------------------------------------------------------------------ *
 * NDJSON event stream (init -> phase -> delta -> done)
 * ------------------------------------------------------------------ */

/** One NDJSON line for a host pipe. */
export function formatCompanionEvent(event) {
  return `${JSON.stringify(event)}\n`;
}

export function parseCompanionEvents(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { type: 'invalid', raw: line };
      }
    });
}

/**
 * Ordered event emitter. Enforces the v1 lifecycle:
 *   init (once, first) -> phase* / delta* -> done (once, last).
 * Any out-of-order emit throws, so a host never sees a malformed stream.
 */
export class CompanionEventStream {
  #events = [];
  #state = 'idle';
  #seq = 0;
  #now;
  #write;
  #onEvent;
  #companion;
  #sessionId = '';
  #text = '';
  #startedAt = 0;

  constructor({ companion = '', write = null, onEvent = null, now = () => Date.now() } = {}) {
    this.#companion = companion ? slugifyCompanionId(companion) : '';
    this.#write = typeof write === 'function' || (write && typeof write.write === 'function') ? write : null;
    this.#onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.#now = typeof now === 'function' ? now : () => Date.now();
  }

  get state() {
    return this.#state;
  }

  get seq() {
    return this.#seq;
  }

  get text() {
    return this.#text;
  }

  get events() {
    return this.#events.map((event) => ({ ...event }));
  }

  #assertTransition(type) {
    if (type === 'init') {
      if (this.#state !== 'idle') throw new Error(`companion stream: init already emitted (state=${this.#state})`);
      return;
    }
    if (this.#state === 'idle') throw new Error(`companion stream: ${type} emitted before init`);
    if (this.#state === 'done') throw new Error(`companion stream: ${type} emitted after done`);
  }

  emit(type, payload = {}) {
    if (!COMPANION_EVENT_TYPES.includes(type)) {
      throw new Error(`companion stream: unknown event type "${type}"`);
    }
    this.#assertTransition(type);

    const { type: _ignoredType, seq: _ignoredSeq, ts: _ignoredTs, ...rest } = payload || {};
    const event = {
      seq: (this.#seq += 1),
      ts: this.#now(),
      type,
      ...(this.#companion ? { companion: this.#companion } : {}),
      ...rest
    };

    if (type === 'init') {
      this.#state = 'running';
      this.#startedAt = event.ts;
      this.#sessionId = String(rest.sessionId || '');
    } else if (type === 'done') {
      this.#state = 'done';
      if (event.durationMs === undefined) event.durationMs = Math.max(0, event.ts - this.#startedAt);
      if (!event.sessionId && this.#sessionId) event.sessionId = this.#sessionId;
      if (!event.text && this.#text) event.text = this.#text;
    }

    this.#events.push(event);
    if (this.#onEvent) this.#onEvent(event);
    if (this.#write) {
      const line = formatCompanionEvent(event);
      if (typeof this.#write === 'function') this.#write(line);
      else this.#write.write(line);
    }
    return event;
  }

  init({ sessionId = '', model = '', cwd = '', permission = '', protocol = POWERTOOLS_PROTOCOL, version = POWERTOOLS_PROTOCOL_VERSION } = {}) {
    return this.emit('init', { protocol, version, sessionId, model, cwd, permission });
  }

  phase(phase, extra = {}) {
    return this.emit('phase', { phase: String(phase), ...extra });
  }

  delta(text, { channel = 'text', ...extra } = {}) {
    const chunk = String(text ?? '');
    if (!chunk) return null;
    // emit() validates ordering, so only accepted deltas reach the accumulator
    const event = this.emit('delta', { channel, text: chunk, ...extra });
    if (channel === 'text') this.#text += chunk;
    return event;
  }

  done({ ok = true, text = '', error = '', sessionId = '', modelId = '', touchedFiles = [], durationMs } = {}) {
    return this.emit('done', {
      ok: Boolean(ok),
      text: String(text ?? ''),
      error: String(error || ''),
      sessionId: String(sessionId || ''),
      modelId: String(modelId || ''),
      touchedFiles: Array.isArray(touchedFiles) ? [...touchedFiles] : [],
      ...(durationMs === undefined ? {} : { durationMs })
    });
  }

  toNdjson() {
    return this.#events.map((event) => formatCompanionEvent(event)).join('');
  }
}

/* ------------------------------------------------------------------ *
 * Turn execution
 * ------------------------------------------------------------------ */

/**
 * Generic CLI executor: spawns the companion binary, streams stdout as deltas,
 * feeds the prompt on stdin. Hosts can inject their own executor for tests or
 * for protocol-aware agents.
 */
export function createProcessExecutor({ companion, spawnImpl = spawn, env = process.env, timeoutMs = 0, extraArgs = [] } = {}) {
  const desc = toCompanionDescriptor(companion || {});
  return async ({ prompt, cwd, stream }) => {
    const args = [...desc.args, ...extraArgs];
    const child = spawnImpl(desc.command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const result = await new Promise((resolve) => {
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        resolve(payload);
      };

      const timer = timeoutMs > 0
        ? setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            finish({ ok: false, text: stdout, error: `TIMEOUT after ${timeoutMs}ms`, timedOut: true });
          }, timeoutMs)
        : null;
      if (timer && typeof timer.unref === 'function') timer.unref();

      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');

      child.stdout?.on('data', (chunk) => {
        stdout += chunk;
        if (stream) stream.delta(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        finish({ ok: false, text: stdout, error: err?.message || String(err) });
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        finish({
          ok: code === 0,
          text: stdout,
          error: code === 0 ? '' : stderr.trim() || `exit code ${code}`
        });
      });

      try {
        child.stdin?.end(String(prompt ?? ''));
      } catch {
        // ignore stdin errors; the close handler reports the real outcome
      }
    });

    return {
      ok: result.ok,
      text: result.text,
      error: result.error,
      modelId: desc.model,
      touchedFiles: []
    };
  };
}

/**
 * ACP-backed executor: delegates to the ACP stdio adapter (item 1) and maps its
 * text/thought events onto the companion stream. Returns null when the adapter
 * is unavailable so callers can fall back to the plain CLI executor.
 */
export async function createAcpExecutor({ companion, onPermissionRequest = null } = {}) {
  let mod;
  try {
    mod = await import('./adapters/acp-cli-adapter.mjs');
  } catch {
    return null;
  }
  if (typeof mod.runAcpSessionTurn !== 'function') return null;

  const desc = toCompanionDescriptor(companion || {});
  const agentSpec = {
    id: desc.id,
    name: desc.name,
    protocol: desc.protocol,
    command: desc.command,
    args: desc.args,
    fallbackCommands: desc.fallbackCommands,
    model: desc.model
  };

  return async ({ prompt, cwd, model, effort, sessionId, permission, stream, timeoutMs }) => {
    const result = await mod.runAcpSessionTurn({
      agentSpec,
      prompt,
      cwd,
      model,
      effort,
      sessionId,
      permission,
      timeoutMs,
      onPermissionRequest,
      onEvent: (event) => {
        if (!event) return;
        if (event.type === 'text' && event.text) stream.delta(event.text);
        else if (event.type === 'thought' && event.text) stream.delta(event.text, { channel: 'thought' });
      }
    });

    return {
      ok: result?.ok !== false,
      text: String(result?.text || ''),
      error: String(result?.error || ''),
      sessionId: String(result?.sessionId || ''),
      modelId: String(result?.modelId || ''),
      touchedFiles: Array.isArray(result?.touchedFiles) ? result.touchedFiles : []
    };
  };
}

/** Pick the richest available executor for a descriptor. */
export async function resolveCompanionExecutor({ companion, onPermissionRequest = null, timeoutMs = 0, env = process.env, spawnImpl = spawn } = {}) {
  const desc = toCompanionDescriptor(companion || {});
  if (desc.protocol === 'acp') {
    const acp = await createAcpExecutor({ companion: desc, onPermissionRequest });
    if (acp) return acp;
  }
  return createProcessExecutor({ companion: desc, timeoutMs, env, spawnImpl });
}

/**
 * Run one companion turn and emit the v1 event stream.
 *
 * Returns the stable turn result the ACP adapter consumes:
 *   { ok, protocol, version, provider, modelId, sessionId, text, touchedFiles, durationMs, error, events }
 */
export async function runCompanionTurn({
  companion,
  prompt = '',
  cwd = process.cwd(),
  model = '',
  effort = '',
  sessionId = '',
  permission = 'workspace-write',
  timeoutMs = 180_000,
  executor = null,
  onPermissionRequest = null,
  onEvent = null,
  write = null,
  now = Date.now
} = {}) {
  const desc = toCompanionDescriptor(companion || {});
  const stream = new CompanionEventStream({ companion: desc.id, write, onEvent, now });
  const startedAt = now();
  const effectiveModel = model || desc.model;

  stream.init({ sessionId, model: effectiveModel, cwd: String(cwd), permission });

  if (!String(prompt).trim()) {
    stream.done({ ok: false, error: 'EMPTY_PROMPT' });
    return buildTurnResult({ stream, desc, modelId: effectiveModel, sessionId, error: 'EMPTY_PROMPT', startedAt, now });
  }

  stream.phase('prepare', { companion: desc.id, protocol: desc.protocol });

  const run = executor || (await resolveCompanionExecutor({ companion: desc, onPermissionRequest, timeoutMs }));

  let outcome;
  try {
    outcome = await run({
      companion: desc,
      prompt: String(prompt),
      cwd: String(cwd),
      model: effectiveModel,
      effort: String(effort || desc.effort || ''),
      sessionId,
      permission,
      stream,
      timeoutMs
    });
  } catch (err) {
    outcome = { ok: false, error: err?.message || String(err), text: '' };
  }

  const ok = outcome?.ok !== false;
  const text = String(outcome?.text ?? '') || stream.text;
  const error = ok ? '' : String(outcome?.error || 'COMPANION_TURN_FAILED');

  stream.done({
    ok,
    text,
    error,
    sessionId: outcome?.sessionId || sessionId,
    modelId: outcome?.modelId || effectiveModel,
    touchedFiles: outcome?.touchedFiles || []
  });

  return buildTurnResult({
    stream,
    desc,
    modelId: outcome?.modelId || effectiveModel,
    sessionId: outcome?.sessionId || sessionId,
    error,
    startedAt,
    now
  });
}

function buildTurnResult({ stream, desc, modelId, sessionId, error, startedAt, now }) {
  const done = [...stream.events].reverse().find((event) => event.type === 'done') || {};
  return {
    ok: done.ok === true,
    protocol: POWERTOOLS_PROTOCOL,
    version: POWERTOOLS_PROTOCOL_VERSION,
    provider: desc.id,
    modelId: String(modelId || ''),
    sessionId: String(done.sessionId || sessionId || ''),
    text: String(done.text || ''),
    touchedFiles: Array.isArray(done.touchedFiles) ? done.touchedFiles : [],
    durationMs: Number(done.durationMs) || Math.max(0, now() - startedAt),
    error: String(error || done.error || ''),
    events: stream.events
  };
}

/* ------------------------------------------------------------------ *
 * Agy Powertools Companion Plugin Bridge (`agy-powertools-mods-fleet`)
 * ------------------------------------------------------------------ */

export function resolveAgyPowertoolsModDir(homeDir = '') {
  const baseHome = homeDir || process.env.HOME || process.env.USERPROFILE || '.';
  return join(resolvePath(baseHome), '.gemini', 'config', 'plugins', 'agy-powertools-mods-fleet');
}

export function getAgyPowertoolsModStatus({ homeDir = '' } = {}) {
  const modDir = resolveAgyPowertoolsModDir(homeDir);
  const adapterJsonPath = join(modDir, 'subagent-adapter.json');
  const installed = existsSync(join(modDir, 'plugin.json')) && existsSync(adapterJsonPath);
  return {
    installed,
    modDir,
    adapterJsonPath
  };
}

/**
 * Materialize `~/.gemini/config/plugins/agy-powertools-mods-fleet` implementing
 * Agy Powertools Companion Subagent Adapter Protocol v1 (exposing Doubao 19 models,
 * custom providers, and external ACP agents to Powertools Subagents & MCP).
 */
export function installAgyPowertoolsMod({ fleetRoot = '', homeDir = '' } = {}) {
  const resolvedFleetRoot = fleetRoot
    ? resolvePath(fleetRoot)
    : resolvePath(fileURLToPath(new URL('..', import.meta.url)));
  const modDir = resolveAgyPowertoolsModDir(homeDir);
  const distDir = join(modDir, 'dist');
  mkdirSync(distDir, { recursive: true });

  const pluginJson = {
    name: 'agy-powertools-mods-fleet',
    displayName: 'Fleet Multi-Agent Bridge (Doubao & ACP)',
    version: '1.1.0',
    description:
      'Bridge Fleet Doubao CLI (19 models), CC-Switch API providers, and local ACP coding agents into Agy Powertools Subagents & official MCP.'
  };

  const subagentAdapterJson = {
    schemaVersion: 1,
    id: 'fleet',
    displayName: 'Fleet (Doubao 19 Models & ACP)',
    runtime: 'node',
    entry: 'dist/adapter.mjs',
    defaultModel: 'doubao/12263429378',
    description: {
      'zh-CN': '将 Fleet 舰队的豆包 CLI 19 个飞书模型、已接入的第三方 API 与外部 ACP 编码 Agent 桥接进 Powertools 子智能体与官方 MCP。',
      en: 'Bridge Fleet Doubao CLI (19 models), custom API providers, and local ACP coding agents into Powertools Subagents & official MCP.'
    },
    capabilities: {
      streaming: true,
      resume: true,
      images: false,
      efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      permissions: ['read-only', 'workspace-write', 'workspace-exec', 'full-access']
    }
  };

  const fleetRootLiteral = JSON.stringify(resolvedFleetRoot);
  const adapterScript = `#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const FLEET_ROOT = ${fleetRootLiteral};

function cleanLabel(str) {
  return String(str || '').replace(/[\\u0000-\\u001f\\u007f-\\u009f]/g, ' ').replace(/\\s*[\\u00b7\\u2022\\u2027\\u30fb]\\s*/g, ' - ').trim();
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  const cliAction = String(process.argv[2] || '').trim().toLowerCase();
  const raw = await readStdin();
  const req = raw ? JSON.parse(raw) : {};
  const action = cliAction || String(req.action || 'probe').trim().toLowerCase();

  const { resolveFleetPaths } = await import(pathToFileURL(join(FLEET_ROOT, 'lib', 'paths.mjs')).href);
  const { loadSettings } = await import(pathToFileURL(join(FLEET_ROOT, 'lib', 'settings.mjs')).href);
  const { collectFleetInventory } = await import(pathToFileURL(join(FLEET_ROOT, 'lib', 'adapters', 'index.mjs')).href);
  const { Cerebellum } = await import(pathToFileURL(join(FLEET_ROOT, 'lib', 'cerebellum.mjs')).href);

  const paths = resolveFleetPaths(process.env);
  const settings = loadSettings(paths);

  if (action === 'warmup' || action === 'probe') {
    const inv = await collectFleetInventory({ settings });
    const models = [];
    for (const m of inv.catalogs?.doubao || []) {
      models.push({
        model: 'doubao/' + m.id,
        displayName: cleanLabel('Doubao - ' + m.name),
        supportedEfforts: m.efforts || ['low', 'medium', 'high'],
        defaultEffort: m.default_effort || 'high'
      });
    }
    for (const cp of inv.customProviders || []) {
      if (!cp.enabled) continue;
      for (const m of cp.models || []) {
        models.push({
          model: cp.id + '/' + String(m).replace(/::/g, '/'),
          displayName: cleanLabel(cp.name + ' - ' + m),
          supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: cp.defaultEffort && cp.defaultEffort !== 'default' ? cp.defaultEffort : 'high'
        });
      }
    }
    for (const ext of inv.externalAgents || []) {
      if (!ext.installed || ext.enabled === false) continue;
      models.push({
        model: ext.id + '/default',
        displayName: cleanLabel('ACP - ' + ext.name),
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'high'
      });
    }
    emit({
      available: models.length > 0,
      version: '1.1.0',
      defaultModel: models[0]?.model || 'doubao/12263429378',
      defaultEffort: 'high',
      models: models.slice(0, 128)
    });
    return;
  }

  if (action === 'run') {
    const slug = String(req.model || 'doubao/12263429378').trim();
    const slash = slug.indexOf('/');
    const target = slash > 0 ? slug.slice(0, slash) + '::' + slug.slice(slash + 1) : 'doubao::12263429378';
    const cerebellum = new Cerebellum(paths);
    try {
      emit({ type: 'init', model: slug, sessionId: req.sessionId || '' });
      emit({ type: 'phase', phase: 'starting' });
      const res = await cerebellum.dispatchTask({
        role: 'backend',
        target,
        prompt: String(req.prompt || ''),
        cwd: req.cwd || process.cwd(),
        permission: req.permission || 'workspace-write',
        effort: req.reasoningEffort || '',
        sessionId: req.sessionId || '',
        sessionMode: req.ephemeral ? 'fresh' : 'auto'
      });
      if (!res.ok) {
        emit({ type: 'error', code: 'execution_failed', message: res.error || 'Fleet worker failed' });
        process.exitCode = 1;
        return;
      }
      if (res.text) {
        emit({ type: 'phase', phase: 'answering' });
        emit({ type: 'delta', text: res.text });
      }
      emit({ type: 'phase', phase: 'finishing' });
      emit({ type: 'done', text: res.text || '', sessionId: res.sessionId || '', model: slug });
    } finally {
      cerebellum.close();
    }
    return;
  }

  emit({ type: 'error', code: 'unknown_action', message: 'Unsupported action: ' + action });
  process.exitCode = 1;
}

main().catch((err) => {
  emit({ type: 'error', code: 'fatal', message: err?.message || String(err) });
  process.exitCode = 1;
});
`;

  writeFileSync(join(modDir, 'plugin.json'), `${JSON.stringify(pluginJson, null, 2)}\n`, 'utf8');
  writeFileSync(join(modDir, 'subagent-adapter.json'), `${JSON.stringify(subagentAdapterJson, null, 2)}\n`, 'utf8');
  writeFileSync(join(distDir, 'adapter.mjs'), adapterScript, 'utf8');
  if (process.platform !== 'win32') {
    try { chmodSync(join(distDir, 'adapter.mjs'), 0o755); } catch {}
  }

  return {
    ok: true,
    installed: true,
    modDir,
    entryPath: join(distDir, 'adapter.mjs')
  };
}

export function uninstallAgyPowertoolsMod({ homeDir = '' } = {}) {
  const modDir = resolveAgyPowertoolsModDir(homeDir);
  if (!existsSync(modDir)) {
    return { ok: true, removed: false, modDir };
  }
  rmSync(modDir, { recursive: true, force: true });
  return { ok: true, removed: true, modDir };
}
