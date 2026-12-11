/**
 * Fleet Gemini Web bridge: a zero-dependency Node server that turns a signed-in Gemini Web
 * browser tab (driven by the Fleet MV3 extension) into a local API.
 *
 * Layers:
 *  - `createGeminiWebBridgeServer()` starts the loopback HTTP + WebSocket bridge used by the
 *    extension and by Fleet adapters.
 *  - `probeGeminiWebBridge()` / `ensureGeminiWebDaemon()` / `stopGeminiWebDaemon()` /
 *    `controlGeminiWebBridge()` are the cross-process client API for adapters, the console UI
 *    and the CLI.
 *  - `loopbackRequest()` always talks to 127.0.0.1 with `agent: false`, so a corporate
 *    HTTP_PROXY / HTTPS_PROXY can never hijack local traffic.
 *
 * Guardrail: Google sign-in and anti-bot challenges are never clicked, solved or bypassed.
 * When the extension reports `authRequired`, the bridge surfaces it verbatim.
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveBinary } from './binary-resolver.mjs';
import { attachWebSocketServer } from './gemini-web-ws.mjs';
import { launchDedicatedBrowser, setBrowserWindowVisibility, stopDedicatedBrowser } from './gemini-web-browser.mjs';
import { atomicWriteJson, loadSettings } from './settings.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT_FALLBACK = resolve(__dirname, '..');

export const BRIDGE_ENGINE = 'fleet-gemini-web';
export const BRIDGE_VERSION = '1.2.0';
export const DEFAULT_BRIDGE_PORT = 18766;
export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_EXTERNAL_BRIDGE_URL = 'http://127.0.0.1:18765';
export const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
export const WS_PATH = '/ws/extension';

const GEMINI_WEB_MODELS = [
  { id: 'gemini-web-pro', label: 'Gemini Web Pro', model: 'pro', effort: 'high' },
  { id: 'gemini-web-flash', label: 'Gemini Web Flash', model: 'flash', effort: 'low' },
  { id: 'gemini-web-task', label: 'Gemini Web Task', model: 'task', effort: 'high' },
  { id: 'gemini-web-search', label: 'Gemini Web Search', model: 'search', effort: 'high' }
];

function nowIso() {
  return new Date().toISOString();
}

function delay(ms) {
  // Keep the timer referenced: callers poll in top-level awaits and must not let the
  // event loop drain (which would abort the wait with ERR_UNSETTLED_TOP_LEVEL_AWAIT).
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function readJsonFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function sanitizeProfileId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'default';
}

function generateBridgeToken() {
  return `gwb_${randomBytes(24).toString('hex')}`;
}

/**
 * Resolve every runtime path the bridge owns under `<pluginDataDir>/gemini-web`.
 *
 * @param {{ pluginDataDir?: string }} paths
 */
export function resolveGeminiWebDirs(paths = {}) {
  const pluginDataDir = resolve(paths.pluginDataDir || join(process.cwd(), '.fleet-data'));
  const root = join(pluginDataDir, 'gemini-web');
  const profilesRoot = join(root, 'profiles');
  return {
    root,
    pluginDataDir,
    secretsPath: join(root, 'secrets.json'),
    statePath: join(root, 'bridge-state.json'),
    runtimeExtDir: join(root, 'extension'),
    profilesRoot,
    profileDir: join(profilesRoot, 'default'),
    /** Isolated Chromium user-data-dir for a given profile id. */
    profileDirFor(profileId = 'default') {
      return join(profilesRoot, sanitizeProfileId(profileId));
    }
  };
}

/** Read the persisted bridge token without ever creating one. */
export function readBridgeToken(dirs) {
  const secrets = readJsonFile(dirs?.secretsPath);
  const token = typeof secrets?.bridge_token === 'string' ? secrets.bridge_token.trim() : '';
  return token;
}

/** Read the persisted bridge token, generating and storing one on first use. */
export function ensureBridgeToken(dirs) {
  const existing = readBridgeToken(dirs);
  if (existing) return existing;
  const token = generateBridgeToken();
  mkdirSync(dirs.root, { recursive: true });
  atomicWriteJson(dirs.secretsPath, { bridge_token: token });
  try {
    // Best effort: keep the secret readable only by the current user (POSIX only).
    if (process.platform !== 'win32') chmodSync(dirs.secretsPath, 0o600);
  } catch {
    // ignore permission tweaks
  }
  return token;
}

function copyDirectory(sourceDir, targetDir) {
  let copied = 0;
  mkdirSync(targetDir, { recursive: true });
  const entries = readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copied += copyDirectory(sourcePath, targetPath);
    } else if (entry.isFile()) {
      copyFileSync(sourcePath, targetPath);
      copied += 1;
    }
  }
  return copied;
}

/**
 * Copy `<pluginRoot>/extension/gemini-web` into the runtime extension dir and regenerate the
 * `bootstrap.js` shim that hands the extension its ws/http URLs and token.
 */
export function syncRuntimeExtension(options = {}) {
  const {
    pluginRoot = '',
    paths = {},
    host = DEFAULT_BRIDGE_HOST,
    port = DEFAULT_BRIDGE_PORT,
    token = '',
    profileId = 'default'
  } = options;

  const dirs = resolveGeminiWebDirs(paths);
  const root = pluginRoot || paths.pluginRoot || PLUGIN_ROOT_FALLBACK;
  const sourceDir = join(root, 'extension', 'gemini-web');

  let copiedFiles = 0;
  let sourceFound = false;
  if (existsSync(sourceDir)) {
    sourceFound = true;
    try {
      copiedFiles = copyDirectory(sourceDir, dirs.runtimeExtDir);
    } catch {
      mkdirSync(dirs.runtimeExtDir, { recursive: true });
    }
  } else {
    mkdirSync(dirs.runtimeExtDir, { recursive: true });
  }

  const effectiveToken = String(token || '').trim() || ensureBridgeToken(dirs);
  const bootstrapPath = join(dirs.runtimeExtDir, 'bootstrap.js');
  const wsUrl = `ws://${host}:${port}${WS_PATH}`;
  const httpUrl = `http://${host}:${port}`;
  const bootstrap = [
    '(function (root) {',
    "  'use strict';",
    '  root.FLEET_GWEB_BOOTSTRAP = {',
    `    wsUrl: ${JSON.stringify(wsUrl)},`,
    `    httpUrl: ${JSON.stringify(httpUrl)},`,
    `    token: ${JSON.stringify(effectiveToken)},`,
    `    profileId: ${JSON.stringify(sanitizeProfileId(profileId))}`,
    '  };',
    "})(typeof globalThis !== 'undefined' ? globalThis : self);",
    ''
  ].join('\n');
  writeFileSync(bootstrapPath, bootstrap, 'utf8');

  return {
    runtimeExtDir: dirs.runtimeExtDir,
    bootstrapPath,
    sourceDir,
    sourceFound,
    copiedFiles,
    token: effectiveToken,
    wsUrl,
    httpUrl,
    profileId: sanitizeProfileId(profileId)
  };
}

/* -------------------------------------------------------------------------- */
/* request helpers                                                            */
/* -------------------------------------------------------------------------- */

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload ?? null);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

function startSse(res) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.write(': connected\n\n');
}

function sseSend(res, payload) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function readBody(req, maxBytes = MAX_REQUEST_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    let finished = false;
    req.on('data', (chunk) => {
      if (finished) return;
      size += chunk.length;
      if (size > maxBytes) {
        finished = true;
        const error = new Error('request body too large');
        error.statusCode = 413;
        rejectPromise(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      resolvePromise(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (finished) return;
      finished = true;
      rejectPromise(error);
    });
  });
}

async function readJsonBody(req) {
  const buffer = await readBody(req);
  if (buffer.length === 0) return {};
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    const error = new Error('invalid JSON body');
    error.statusCode = 400;
    throw error;
  }
}

function estimateTokens(charCount) {
  return Math.max(1, Math.ceil(Number(charCount) / 4));
}

function parseDataUri(value) {
  const text = String(value || '');
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(text);
  if (!match) return null;
  const mimeType = match[1] || 'image/png';
  const data = match[2] ? match[3] : Buffer.from(decodeURIComponent(match[3]), 'utf8').toString('base64');
  return { mimeType, data };
}

function normalizeImages(images) {
  if (!Array.isArray(images)) return [];
  const out = [];
  for (const item of images.slice(0, 8)) {
    if (!item) continue;
    if (typeof item === 'string') {
      const parsed = parseDataUri(item);
      if (parsed?.data) out.push(parsed);
      else if (item.trim()) out.push({ mimeType: 'image/png', data: item.trim() });
      continue;
    }
    if (typeof item === 'object') {
      const data = String(item.data || item.base64 || '').trim();
      if (!data) continue;
      const mimeType = String(item.mimeType || item.mime || item.contentType || 'image/png');
      if (data.startsWith('data:')) {
        const parsed = parseDataUri(data);
        if (parsed?.data) out.push(parsed);
      } else {
        out.push({ mimeType, data });
      }
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* prompt composition                                                         */
/* -------------------------------------------------------------------------- */

function extractOpenAiContent(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  const texts = [];
  const images = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (url) images.push(url);
    } else if (typeof part.text === 'string') texts.push(part.text);
  }
  return { text: texts.join('\n').trim(), images };
}

/**
 * Turn an OpenAI-style `messages` array into one prompt plus optional images, preserving
 * system instructions and the whole multi-turn history.
 */
export function composePromptFromMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { prompt: '', images: [] };

  const systemParts = [];
  const turns = [];
  let latestImages = [];

  for (const message of messages) {
    const role = String(message?.role || 'user').toLowerCase();
    const { text, images } = extractOpenAiContent(message?.content);
    if (role === 'system' || role === 'developer') {
      if (text) systemParts.push(text);
      continue;
    }
    if (images.length > 0) latestImages = images;
    if (!text) continue;
    const label = role === 'assistant' || role === 'model' ? 'Assistant' : role === 'user' ? 'User' : role;
    turns.push(`${label}: ${text}`);
  }

  const imagesOut = normalizeImages(latestImages);
  const singleUserTurn = turns.length === 1 && turns[0].startsWith('User: ');

  if (turns.length === 0 && systemParts.length === 0) return { prompt: '', images: imagesOut };
  if (singleUserTurn && systemParts.length === 0) {
    return { prompt: turns[0].slice('User: '.length), images: imagesOut };
  }

  const blocks = [];
  if (systemParts.length > 0) blocks.push(`[System instructions]\n${systemParts.join('\n\n')}`);
  if (turns.length === 1 && singleUserTurn) blocks.push(`[User request]\n${turns[0].slice('User: '.length)}`);
  else if (turns.length > 0) {
    blocks.push(
      `[Conversation so far]\n${turns.join('\n')}\n\n[Instruction]\nContinue this conversation as the Assistant. Answer the latest User message directly, without repeating the labels.`
    );
  }
  return { prompt: blocks.join('\n\n'), images: imagesOut };
}

function extractGeminiParts(parts) {
  const texts = [];
  const images = [];
  if (!Array.isArray(parts)) return { text: '', images };
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') texts.push(part.text);
    const inline = part.inlineData || part.inline_data;
    if (inline && typeof inline.data === 'string') {
      images.push({ mimeType: String(inline.mimeType || inline.mime_type || 'image/png'), data: inline.data });
    }
  }
  return { text: texts.join('\n').trim(), images };
}

/** Turn a Google `v1beta` request body into one prompt plus optional images. */
export function composePromptFromGeminiRequest(body = {}) {
  const system = extractGeminiParts(body?.systemInstruction?.parts ?? body?.system_instruction?.parts).text;
  const turns = [];
  let latestImages = [];

  for (const content of Array.isArray(body?.contents) ? body.contents : []) {
    const role = String(content?.role || 'user').toLowerCase() === 'model' ? 'Assistant' : 'User';
    const { text, images } = extractGeminiParts(content?.parts);
    if (images.length > 0) latestImages = images;
    if (text) turns.push(`${role}: ${text}`);
  }

  const imagesOut = latestImages.slice(0, 8);
  if (turns.length === 1 && !system && turns[0].startsWith('User: ')) {
    return { prompt: turns[0].slice('User: '.length), images: imagesOut };
  }

  const blocks = [];
  if (system) blocks.push(`[System instructions]\n${system}`);
  if (turns.length > 0) {
    blocks.push(
      `[Conversation so far]\n${turns.join('\n')}\n\n[Instruction]\nContinue this conversation as the Assistant. Answer the latest User message directly, without repeating the labels.`
    );
  }
  return { prompt: blocks.join('\n\n'), images: imagesOut };
}

function modelToWebModel(modelId) {
  const key = String(modelId || '').toLowerCase();
  const known = GEMINI_WEB_MODELS.find((entry) => entry.id === key);
  if (known) return known;
  if (key.includes('flash') || key.includes('lite')) return { id: modelId, model: 'flash', effort: 'low' };
  if (key.includes('search')) return { id: modelId, model: 'search', effort: 'high' };
  if (key.includes('task')) return { id: modelId, model: 'task', effort: 'high' };
  return { id: modelId || 'gemini-web-pro', model: 'pro', effort: 'high' };
}

/* -------------------------------------------------------------------------- */
/* bridge server                                                              */
/* -------------------------------------------------------------------------- */

function tokenEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length === 0 || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/**
 * Start the Gemini Web bridge HTTP + WebSocket server on 127.0.0.1.
 *
 * `port: 0` is supported so unit tests can run in parallel on an ephemeral port.
 *
 * @param {{ paths?: object, settings?: object, host?: string, port?: number }} [options]
 */
export async function createGeminiWebBridgeServer(options = {}) {
  const {
    paths = {},
    settings = {},
    host = DEFAULT_BRIDGE_HOST,
    port = DEFAULT_BRIDGE_PORT
  } = options;

  const dirs = resolveGeminiWebDirs(paths);
  const gwebSettings = settings?.providers?.gemini_web || {};
  const profileId = sanitizeProfileId(gwebSettings.profileId || 'default');
  const profileDir = dirs.profileDirFor(profileId);
  const token = String(gwebSettings.token || '').trim() || ensureBridgeToken(dirs);

  mkdirSync(dirs.root, { recursive: true });
  mkdirSync(dirs.runtimeExtDir, { recursive: true });
  mkdirSync(dirs.profilesRoot, { recursive: true });

  const events = new EventEmitter();
  const pendingTurns = new Map();
  const controlWaiters = new Map();
  let reqSeq = 0;
  let actualPort = Number(port) || 0;

  const state = {
    extensionConn: null,
    tabStatus: {
      tabId: null,
      url: '',
      editorReady: false,
      authState: 'unknown',
      activeModel: '',
      thinkingLevel: '',
      chatMode: 'chat',
      quotaBanner: '',
      lastSeen: 0
    },
    sessionMetrics: { turnCount: 0, estimatedChars: 0, startedAt: nowIso() },
    browser: {
      pid: 0,
      kind: '',
      executablePath: '',
      hidden: false,
      supportsLoadExtensionFlag: false,
      launchedAt: 0
    }
  };

  function nextReqId(prefix = 'turn') {
    reqSeq += 1;
    return `${prefix}_${Date.now().toString(36)}_${reqSeq}`;
  }

  function extensionConnected() {
    return Boolean(state.extensionConn && state.extensionConn.isOpen);
  }

  function browserSnapshot() {
    return {
      pid: state.browser.pid,
      kind: state.browser.kind,
      executablePath: state.browser.executablePath,
      hidden: state.browser.hidden,
      supportsLoadExtensionFlag: state.browser.supportsLoadExtensionFlag,
      launchedAt: state.browser.launchedAt
    };
  }

  function buildHealth() {
    const connected = extensionConnected();
    return {
      ok: true,
      engine: BRIDGE_ENGINE,
      version: BRIDGE_VERSION,
      pid: process.pid,
      host,
      port: actualPort,
      extensionConnected: connected,
      extension_connected: connected,
      editorReady: Boolean(state.tabStatus.editorReady),
      authState: state.tabStatus.authState || 'unknown',
      activeModel: state.tabStatus.activeModel || '',
      thinkingLevel: state.tabStatus.thinkingLevel || '',
      chatMode: state.tabStatus.chatMode || 'chat',
      quotaBanner: state.tabStatus.quotaBanner || '',
      sessionMetrics: { ...state.sessionMetrics },
      runtimeExtDir: dirs.runtimeExtDir,
      profileDir,
      profileId,
      browser: browserSnapshot()
    };
  }

  function emitState() {
    events.emit('state', buildHealth());
  }

  function abortError() {
    const error = new Error('request aborted by the client');
    error.code = 'ABORTED';
    return error;
  }

  /* ---------------------------- turn plumbing ---------------------------- */

  let turnChain = Promise.resolve();

  /** Serial mutex: only one prompt may drive the Gemini tab at a time. */
  function withTurnLock(task, signal) {
    if (signal?.aborted) return Promise.reject(abortError());
    let release;
    const gate = new Promise((resolveGate) => {
      release = resolveGate;
    });
    const previous = turnChain;
    turnChain = previous.then(() => gate, () => gate);
    return previous.then(
      async () => {
        if (signal?.aborted) {
          release();
          throw abortError();
        }
        try {
          return await task();
        } finally {
          release();
        }
      },
      (error) => {
        release();
        throw error;
      }
    );
  }

  function runTurn(params, hooks = {}) {
    const conn = state.extensionConn;
    if (!conn || !conn.isOpen) {
      const error = new Error('Gemini Web extension is not connected');
      error.code = 'EXTENSION_DISCONNECTED';
      return Promise.reject(error);
    }

    const reqId = nextReqId('turn');
    const timeoutMs = Math.max(5000, Math.min(Number(params.timeoutMs) || 300000, 3600000));
    const signal = hooks.signal || null;

    return new Promise((resolvePromise, rejectPromise) => {
      const pending = {
        reqId,
        kind: 'turn',
        conn,
        settled: false,
        streamedText: '',
        streamedThoughts: '',
        onDelta: hooks.onDelta || null,
        onThought: hooks.onThought || null,
        timer: null,
        abortHandler: null,
        abortSignal: signal,
        resolve: null,
        reject: null
      };

      const finish = (fn, value) => {
        if (pending.settled) return;
        pending.settled = true;
        if (pending.timer) clearTimeout(pending.timer);
        if (pending.abortHandler && pending.abortSignal) {
          pending.abortSignal.removeEventListener('abort', pending.abortHandler);
        }
        pendingTurns.delete(reqId);
        fn(value);
      };

      pending.resolve = (value) => finish(resolvePromise, value);
      pending.reject = (error) => finish(rejectPromise, error);

      pending.timer = setTimeout(() => {
        const error = new Error(`Gemini Web turn timed out after ${timeoutMs}ms`);
        error.code = 'TURN_TIMEOUT';
        pending.reject(error);
      }, timeoutMs);
      pending.timer.unref?.();

      if (signal) {
        const onAbort = () => pending.reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
        pending.abortHandler = onAbort;
      }

      pendingTurns.set(reqId, pending);

      const sent = conn.sendJson({
        type: 'SEND_PROMPT',
        reqId,
        prompt: String(params.prompt ?? ''),
        images: Array.isArray(params.images) ? params.images : [],
        model: params.model || 'pro',
        effort: params.effort || 'high',
        mode: params.mode || 'chat',
        newChat: Boolean(params.newChat),
        settleMs: Number(params.settleMs) >= 0 ? Number(params.settleMs) : 1200,
        timeoutMs
      });

      if (!sent) {
        const error = new Error('Gemini Web extension disconnected before the prompt was sent');
        error.code = 'EXTENSION_DISCONNECTED';
        pending.reject(error);
      }
    });
  }

  function sendControl(action, extra = {}, timeoutMs = 15000) {
    const conn = state.extensionConn;
    if (!conn || !conn.isOpen) {
      const error = new Error('Gemini Web extension is not connected');
      error.code = 'EXTENSION_DISCONNECTED';
      return Promise.reject(error);
    }
    const reqId = nextReqId('ctl');
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        controlWaiters.delete(reqId);
        const error = new Error(`control "${action}" timed out`);
        error.code = 'CONTROL_TIMEOUT';
        rejectPromise(error);
      }, timeoutMs);
      timer.unref?.();
      controlWaiters.set(reqId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        }
      });
      const sent = conn.sendJson({ type: 'CONTROL', reqId, action, ...extra });
      if (!sent) {
        const waiter = controlWaiters.get(reqId);
        controlWaiters.delete(reqId);
        clearTimeout(timer);
        const error = new Error('Gemini Web extension disconnected before the control was sent');
        error.code = 'EXTENSION_DISCONNECTED';
        waiter.reject(error);
      }
    });
  }

  function rejectPendingForConnection(conn, reason = 'extension disconnected') {
    for (const pending of [...pendingTurns.values()]) {
      if (pending.conn !== conn) continue;
      const error = new Error(`Gemini Web ${reason}`);
      error.code = 'EXTENSION_DISCONNECTED';
      pending.reject(error);
    }
    for (const [reqId, waiter] of [...controlWaiters.entries()]) {
      controlWaiters.delete(reqId);
      const error = new Error(`Gemini Web ${reason}`);
      error.code = 'EXTENSION_DISCONNECTED';
      waiter.reject(error);
    }
  }

  /**
   * Run one prompt end-to-end (inside the turn mutex) and apply session metrics.
   * @returns {Promise<object>} normalized turn result
   */
  async function executeTurn(params, hooks = {}) {
    if (!extensionConnected()) {
      const error = new Error('Gemini Web extension is not connected');
      error.code = 'EXTENSION_DISCONNECTED';
      throw error;
    }

    const startedAt = Date.now();
    const payload = await withTurnLock(() => runTurn(params, hooks), hooks.signal);
    const elapsedMs = Date.now() - startedAt;

    if (payload?.authRequired) {
      return {
        ok: false,
        authRequired: true,
        error: String(payload.error || 'Google sign-in is required in the Gemini Web browser window'),
        elapsedMs
      };
    }
    if (payload?.ok === false) {
      return {
        ok: false,
        error: String(payload.error || 'Gemini Web turn failed'),
        quotaLimited: Boolean(payload.quotaLimited),
        quotaBanner: String(payload.quotaBanner || ''),
        elapsedMs
      };
    }

    const answer = String(payload?.answer ?? '');
    const thoughts = String(payload?.thoughts ?? '');

    if (params.newChat) {
      state.sessionMetrics.turnCount = 0;
      state.sessionMetrics.estimatedChars = 0;
      state.sessionMetrics.startedAt = nowIso();
    }
    state.sessionMetrics.turnCount += 1;
    state.sessionMetrics.estimatedChars += String(params.prompt ?? '').length + answer.length;

    if (payload?.activeModel) state.tabStatus.activeModel = String(payload.activeModel);
    if (payload?.thinkingLevel) state.tabStatus.thinkingLevel = String(payload.thinkingLevel);
    if (typeof payload?.quotaBanner === 'string' && payload.quotaBanner) state.tabStatus.quotaBanner = payload.quotaBanner;
    state.tabStatus.lastSeen = Date.now();
    emitState();

    return {
      ok: true,
      answer,
      thoughts,
      model: String(payload?.activeModel || params.model || 'pro'),
      effort: String(payload?.thinkingLevel || params.effort || 'high'),
      mode: String(params.mode || 'chat'),
      activeModel: String(payload?.activeModel || ''),
      thinkingLevel: String(payload?.thinkingLevel || ''),
      quotaLimited: Boolean(payload?.quotaLimited),
      quotaBanner: String(payload?.quotaBanner || ''),
      sessionMetrics: { ...state.sessionMetrics },
      elapsedMs
    };
  }

  /* ------------------------- extension messages -------------------------- */

  function applyTabStatus(msg) {
    const tab = msg?.tab || msg?.data || msg;
    if (!tab || typeof tab !== 'object') return;
    if (tab.tabId !== undefined && tab.tabId !== null) state.tabStatus.tabId = tab.tabId;
    if (typeof tab.url === 'string' && tab.url) state.tabStatus.url = tab.url;
    if (typeof tab.editorReady === 'boolean') state.tabStatus.editorReady = tab.editorReady;
    if (typeof tab.authState === 'string' && tab.authState) state.tabStatus.authState = tab.authState;
    if (typeof tab.authRequired === 'boolean' && tab.authRequired) state.tabStatus.authState = 'required';
    if (typeof tab.activeModel === 'string' && tab.activeModel) state.tabStatus.activeModel = tab.activeModel;
    if (typeof tab.thinkingLevel === 'string' && tab.thinkingLevel) state.tabStatus.thinkingLevel = tab.thinkingLevel;
    if (typeof tab.chatMode === 'string' && tab.chatMode) state.tabStatus.chatMode = tab.chatMode;
    if (typeof tab.quotaBanner === 'string' && tab.quotaBanner) state.tabStatus.quotaBanner = tab.quotaBanner;
    if (tab.quotaLimited === true) state.tabStatus.quotaBanner = state.tabStatus.quotaBanner || 'quota limited';
    state.tabStatus.lastSeen = Date.now();
  }

  function handleExtensionMessage(conn, raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'HELLO':
        applyTabStatus(msg);
        state.tabStatus.lastSeen = Date.now();
        conn.sendJson({ type: 'HELLO_ACK', pid: process.pid, version: BRIDGE_VERSION, port: actualPort });
        emitState();
        break;

      case 'PING':
        conn.sendJson({ type: 'PONG', ts: Date.now() });
        state.tabStatus.lastSeen = Date.now();
        break;

      case 'PONG':
        state.tabStatus.lastSeen = Date.now();
        break;

      case 'TURN_ACK': {
        const pending = pendingTurns.get(msg.reqId);
        if (pending) {
          applyTabStatus(msg);
          pending.acked = true;
        }
        break;
      }

      case 'DELTA': {
        const pending = pendingTurns.get(msg.reqId);
        if (!pending) break;
        const fullText = String(msg.fullText ?? '');
        const delta = fullText.startsWith(pending.streamedText)
          ? fullText.slice(pending.streamedText.length)
          : fullText;
        pending.streamedText = fullText;
        if (delta && typeof pending.onDelta === 'function') {
          try {
            pending.onDelta(delta, fullText);
          } catch {
            // never let a consumer callback kill the socket
          }
        }
        break;
      }

      case 'THOUGHT_DELTA': {
        const pending = pendingTurns.get(msg.reqId);
        if (!pending) break;
        const fullThoughts = String(msg.fullThoughts ?? msg.fullText ?? '');
        const delta = fullThoughts.startsWith(pending.streamedThoughts)
          ? fullThoughts.slice(pending.streamedThoughts.length)
          : fullThoughts;
        pending.streamedThoughts = fullThoughts;
        if (delta && typeof pending.onThought === 'function') {
          try {
            pending.onThought(delta, fullThoughts);
          } catch {
            // ignore consumer errors
          }
        }
        break;
      }

      case 'TURN_DONE': {
        const pending = pendingTurns.get(msg.reqId);
        if (!pending) break;
        applyTabStatus(msg);
        pending.resolve(msg);
        break;
      }

      case 'CONTROL_ACK': {
        const waiter = controlWaiters.get(msg.reqId);
        if (!waiter) break;
        controlWaiters.delete(msg.reqId);
        waiter.resolve(msg);
        break;
      }

      case 'STATUS':
        applyTabStatus(msg);
        emitState();
        break;

      case 'WINDOW_MINIMIZED':
        // Convert manual Windows minimize into Fleet stealth off-screen park so taskbar icon hides
        // cleanly and Chromium never freezes the Gemini renderer tab.
        try {
          setBrowserWindowVisibility({ pid: state.browser.pid, profileDir, visible: false });
          state.browser.hidden = true;
          emitState();
        } catch {
          // best effort
        }
        break;

      default:
        break;
    }
  }

  /* --------------------------------- HTTP -------------------------------- */

  function isAuthorized(req, url) {
    if (!token) return true;
    const header = String(req.headers.authorization || '');
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const apiKey = String(req.headers['x-goog-api-key'] || '').trim();
    const queryKey = url.searchParams.get('key') || url.searchParams.get('token') || '';
    return [bearer, apiKey, queryKey].some((value) => value && tokenEquals(value, token));
  }

  async function handleChat(req, res) {
    const body = await readJsonBody(req);
    const modelInfo = GEMINI_WEB_MODELS.find((entry) => entry.id === String(body.model || '').toLowerCase());

    let prompt = typeof body.prompt === 'string' ? body.prompt : '';
    let images = normalizeImages(body.images);
    if (!prompt && Array.isArray(body.messages)) {
      const composed = composePromptFromMessages(body.messages);
      prompt = composed.prompt;
      images = composed.images;
    }
    if (!prompt.trim() && images.length === 0) {
      sendJson(res, 400, { ok: false, error: 'prompt (or messages / images) is required' });
      return;
    }

    const params = {
      prompt,
      images,
      model: String(body.model || modelInfo?.model || 'pro'),
      effort: String(body.effort || modelInfo?.effort || 'high'),
      mode: String(body.mode || 'chat'),
      newChat: Boolean(body.newChat),
      settleMs: Number.isFinite(Number(body.settleMs)) ? Number(body.settleMs) : 1200,
      timeoutMs: Number.isFinite(Number(body.timeoutMs)) ? Number(body.timeoutMs) : 300000
    };

    if (!extensionConnected()) {
      sendJson(res, 503, {
        ok: false,
        extensionDisconnected: true,
        error: 'Gemini Web extension is not connected. Open the dedicated browser window and sign in once.'
      });
      return;
    }

    if (body.stream === true) {
      startSse(res);
      const controller = new AbortController();
      const keepAlive = setInterval(() => {
        if (!res.writableEnded) {
          try {
            res.write(': ping\n\n');
          } catch {
            // ignore
          }
        }
      }, 15000);
      keepAlive.unref?.();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
        clearInterval(keepAlive);
      });

      try {
        const result = await executeTurn(params, {
          onDelta: (delta) => sseSend(res, { type: 'delta', text: delta }),
          onThought: (delta) => sseSend(res, { type: 'thought', text: delta }),
          signal: controller.signal
        });
        if (result.ok) sseSend(res, { type: 'done', ...result });
        else sseSend(res, { type: 'error', ...result });
      } catch (error) {
        sseSend(res, { type: 'error', ok: false, error: error.message, code: error.code || 'TURN_ERROR' });
      } finally {
        clearInterval(keepAlive);
        sseSend(res, '[DONE]');
        if (!res.writableEnded) res.end();
      }
      return;
    }

    try {
      const result = await executeTurn(params, {});
      if (!result.ok && result.authRequired) {
        sendJson(res, 200, { ok: false, authRequired: true, error: result.error });
        return;
      }
      if (!result.ok) {
        sendJson(res, 502, { ok: false, error: result.error, quotaLimited: result.quotaLimited });
        return;
      }
      sendJson(res, 200, result);
    } catch (error) {
      if (error.code === 'EXTENSION_DISCONNECTED') {
        sendJson(res, 503, { ok: false, extensionDisconnected: true, error: error.message });
        return;
      }
      const status = error.code === 'TURN_TIMEOUT' ? 504 : 500;
      sendJson(res, status, { ok: false, error: error.message, code: error.code || 'TURN_ERROR' });
    }
  }

  async function runControlAction(action, body = {}) {
    switch (action) {
      case 'get_status':
      case 'status':
        return { ok: true, ...buildHealth() };

      case 'inspect_dom': {
        const ack = await sendControl('inspect_dom', {});
        return { ok: ack.ok !== false, action: 'inspect_dom', data: ack.data ?? null, error: ack.error || '' };
      }

      case 'new_chat': {
        const ack = await sendControl('new_chat', {});
        state.sessionMetrics.turnCount = 0;
        state.sessionMetrics.estimatedChars = 0;
        state.sessionMetrics.startedAt = nowIso();
        emitState();
        return { ok: ack.ok !== false, action: 'new_chat', data: ack.data ?? null, error: ack.error || '' };
      }

      case 'stop_turn': {
        const ack = await sendControl('stop_turn', {});
        return { ok: ack.ok !== false, action: 'stop_turn', error: ack.error || '' };
      }

      case 'switch_model': {
        const ack = await sendControl('switch_model', {
          model: String(body.model || 'pro'),
          effort: String(body.effort || 'high'),
          mode: body.mode ? String(body.mode) : undefined
        });
        if (body.model) state.tabStatus.activeModel = String(body.model);
        if (body.effort) state.tabStatus.thinkingLevel = String(body.effort);
        emitState();
        return { ok: ack.ok !== false, action: 'switch_model', data: ack.data ?? null, error: ack.error || '' };
      }

      case 'reload_extension': {
        const synced = syncRuntimeExtension({
          pluginRoot: paths.pluginRoot || PLUGIN_ROOT_FALLBACK,
          paths,
          host,
          port: actualPort,
          token,
          profileId
        });
        let ack = null;
        let warning = '';
        try {
          ack = await sendControl('reload_extension', { runtimeExtDir: synced.runtimeExtDir });
        } catch (error) {
          warning = error.message;
        }
        emitState();
        return {
          ok: !warning,
          action: 'reload_extension',
          copiedFiles: synced.copiedFiles,
          runtimeExtDir: synced.runtimeExtDir,
          warning
        };
      }

      case 'launch_browser': {
        const hidden = body.hidden === undefined ? Boolean(state.browser.hidden) : Boolean(body.hidden);
        syncRuntimeExtension({
          pluginRoot: paths.pluginRoot || PLUGIN_ROOT_FALLBACK,
          paths,
          host,
          port: actualPort,
          token,
          profileId
        });
        const liveGweb = loadSettings(paths)?.providers?.gemini_web || {};
        const defaultWakeUrl = actualPort > 0 ? `http://${host}:${actualPort}/wakeup` : 'https://gemini.google.com/app';
        const launched = launchDedicatedBrowser({
          profileDir,
          extensionDir: dirs.runtimeExtDir,
          url: body.url ? String(body.url) : defaultWakeUrl,
          preferred: String(
            body.preferred ||
              body.browser ||
              liveGweb.browser ||
              liveGweb.browserKind ||
              gwebSettings.browser ||
              gwebSettings.browserKind ||
              'auto'
          ),
          hidden,
          forceRestart: Boolean(body.forceRestart) || !extensionConnected()
        });
        if (launched.ok) {
          state.browser = {
            pid: launched.pid,
            kind: launched.kind,
            executablePath: launched.executablePath,
            hidden,
            supportsLoadExtensionFlag: Boolean(launched.supportsLoadExtensionFlag),
            launchedAt: Date.now()
          };
          emitState();
        }
        return { ...launched, action: 'launch_browser', profileDir };
      }

      case 'show_browser':
      case 'hide_browser': {
        const visible = action === 'show_browser';
        const result = setBrowserWindowVisibility({ pid: state.browser.pid, profileDir, visible });
        state.browser.hidden = !visible;
        emitState();
        return { ...result, action, ok: result.ok !== false };
      }

      case 'stop_browser': {
        const result = stopDedicatedBrowser({ pid: state.browser.pid, profileDir });
        state.browser = {
          pid: 0,
          kind: '',
          executablePath: '',
          hidden: false,
          supportsLoadExtensionFlag: false,
          launchedAt: 0
        };
        emitState();
        return { ...result, action: 'stop_browser', ok: result.ok !== false };
      }

      case 'shutdown':
        return { ok: true, action: 'shutdown', pid: process.pid };

      default: {
        const error = new Error(`unknown control action: ${action}`);
        error.statusCode = 400;
        throw error;
      }
    }
  }

  async function handleControl(req, res) {
    const body = await readJsonBody(req);
    const action = String(body.action || 'get_status').trim();
    try {
      const result = await runControlAction(action, body);
      sendJson(res, 200, result);
      if (action === 'shutdown') {
        setTimeout(() => {
          shutdown().catch(() => {});
        }, 50).unref?.();
      }
    } catch (error) {
      const status = error.statusCode || (error.code === 'EXTENSION_DISCONNECTED' ? 503 : 500);
      sendJson(res, status, {
        ok: false,
        action,
        error: error.message,
        extensionDisconnected: error.code === 'EXTENSION_DISCONNECTED'
      });
    }
  }

  /* ----------------------------- OpenAI API ------------------------------ */

  function openAiModelList() {
    return {
      object: 'list',
      data: GEMINI_WEB_MODELS.map((entry) => ({
        id: entry.id,
        object: 'model',
        created: 1735689600,
        owned_by: 'fleet-gemini-web'
      }))
    };
  }

  async function handleOpenAiChat(req, res) {
    const body = await readJsonBody(req);
    const composed = composePromptFromMessages(body.messages);
    if (!composed.prompt.trim() && composed.images.length === 0) {
      sendJson(res, 400, { error: { message: 'messages must contain at least one user message', type: 'invalid_request_error' } });
      return;
    }

    const modelInfo = modelToWebModel(body.model);
    const params = {
      prompt: composed.prompt,
      images: composed.images,
      model: modelInfo.model,
      effort: modelInfo.effort,
      mode: 'chat',
      newChat: false,
      settleMs: 1200,
      timeoutMs: 300000
    };

    const completionId = `chatcmpl-${randomBytes(8).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    const modelName = String(body.model || modelInfo.id);

    if (!extensionConnected()) {
      sendJson(res, 503, {
        error: {
          message: 'Gemini Web extension is not connected',
          type: 'service_unavailable',
          code: 'extension_disconnected'
        }
      });
      return;
    }

    if (body.stream === true) {
      startSse(res);
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const chunkBase = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: modelName
      };
      sseSend(res, { ...chunkBase, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
      try {
        const result = await executeTurn(params, {
          onDelta: (delta) => sseSend(res, { ...chunkBase, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] }),
          onThought: (delta) =>
            sseSend(res, { ...chunkBase, choices: [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }] }),
          signal: controller.signal
        });
        if (result.ok) {
          sseSend(res, { ...chunkBase, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else {
          sseSend(res, { error: { message: result.error, type: result.authRequired ? 'auth_required' : 'upstream_error' } });
        }
      } catch (error) {
        sseSend(res, { error: { message: error.message, type: 'upstream_error' } });
      } finally {
        sseSend(res, '[DONE]');
        if (!res.writableEnded) res.end();
      }
      return;
    }

    try {
      const result = await executeTurn(params, {});
      if (!result.ok) {
        sendJson(res, result.authRequired ? 401 : 502, {
          error: {
            message: result.error,
            type: result.authRequired ? 'auth_required' : 'upstream_error'
          }
        });
        return;
      }
      const promptTokens = estimateTokens(composed.prompt.length);
      const completionTokens = estimateTokens(result.answer.length);
      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model: modelName,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: result.answer, reasoning_content: result.thoughts || '' },
            finish_reason: 'stop',
            logprobs: null
          }
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens
        }
      });
    } catch (error) {
      sendJson(res, error.code === 'EXTENSION_DISCONNECTED' ? 503 : 500, {
        error: { message: error.message, type: 'upstream_error' }
      });
    }
  }

  /* ----------------------------- Gemini API ------------------------------ */

  function geminiModelList() {
    return {
      models: GEMINI_WEB_MODELS.map((entry) => ({
        name: `models/${entry.id}`,
        displayName: entry.label,
        description: `Fleet Gemini Web bridge model (${entry.model}/${entry.effort})`,
        version: BRIDGE_VERSION,
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      }))
    };
  }

  async function handleGeminiGenerate(req, res, pathname) {
    const body = await readJsonBody(req);
    const raw = decodeURIComponent(pathname.slice('/v1beta/models/'.length));
    const sep = raw.lastIndexOf(':');
    const modelId = sep >= 0 ? raw.slice(0, sep) : raw;
    const action = sep >= 0 ? raw.slice(sep + 1) : 'generateContent';

    if (action !== 'generateContent' && action !== 'streamGenerateContent') {
      sendJson(res, 404, { error: { code: 404, message: `unsupported method: ${action}`, status: 'NOT_FOUND' } });
      return;
    }

    const composed = composePromptFromGeminiRequest(body);
    if (!composed.prompt.trim() && composed.images.length === 0) {
      sendJson(res, 400, { error: { code: 400, message: 'contents must contain at least one text part', status: 'INVALID_ARGUMENT' } });
      return;
    }

    const modelInfo = modelToWebModel(modelId);
    const params = {
      prompt: composed.prompt,
      images: composed.images,
      model: modelInfo.model,
      effort: modelInfo.effort,
      mode: 'chat',
      newChat: false,
      settleMs: 1200,
      timeoutMs: 300000
    };

    if (!extensionConnected()) {
      sendJson(res, 503, {
        error: { code: 503, message: 'Gemini Web extension is not connected', status: 'UNAVAILABLE' }
      });
      return;
    }

    const buildChunk = (text) => ({
      candidates: [
        {
          content: { role: 'model', parts: text ? [{ text }] : [] },
          index: 0
        }
      ],
      modelVersion: modelId,
      responseId: `gweb-${randomBytes(6).toString('hex')}`
    });

    if (action === 'streamGenerateContent' || body.stream === true) {
      startSse(res);
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        const result = await executeTurn(params, {
          onDelta: (delta) => sseSend(res, buildChunk(delta)),
          signal: controller.signal
        });
        if (result.ok) {
          sseSend(res, {
            candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP', index: 0 }],
            modelVersion: modelId,
            usageMetadata: {
              promptTokenCount: estimateTokens(composed.prompt.length),
              candidatesTokenCount: estimateTokens(result.answer.length),
              totalTokenCount: estimateTokens(composed.prompt.length) + estimateTokens(result.answer.length)
            }
          });
        } else {
          sseSend(res, { error: { code: result.authRequired ? 401 : 502, message: result.error, status: 'FAILED' } });
        }
      } catch (error) {
        sseSend(res, { error: { code: 502, message: error.message, status: 'FAILED' } });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    try {
      const result = await executeTurn(params, {});
      if (!result.ok) {
        sendJson(res, result.authRequired ? 401 : 502, {
          error: { code: result.authRequired ? 401 : 502, message: result.error, status: 'FAILED' }
        });
        return;
      }
      const promptTokens = estimateTokens(composed.prompt.length);
      const completionTokens = estimateTokens(result.answer.length);
      sendJson(res, 200, {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: result.answer }] },
            finishReason: 'STOP',
            index: 0
          }
        ],
        modelVersion: modelId,
        usageMetadata: {
          promptTokenCount: promptTokens,
          candidatesTokenCount: completionTokens,
          totalTokenCount: promptTokens + completionTokens
        }
      });
    } catch (error) {
      sendJson(res, error.code === 'EXTENSION_DISCONNECTED' ? 503 : 500, {
        error: { code: 500, message: error.message, status: 'INTERNAL' }
      });
    }
  }

  async function handleHttp(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${host}:${actualPort || port}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid request url' });
      return;
    }

    const hostHeader = String(req.headers.host || '').trim();
    if (hostHeader && !/^(127\.0\.0\.1|localhost|\[::1\]|::1)(:\d+)?$/i.test(hostHeader)) {
      sendJson(res, 403, { ok: false, error: 'forbidden host header' });
      return;
    }

    const origin = String(req.headers.origin || '').trim();
    const isSafeOrigin =
      !origin ||
      /^(chrome-extension:\/\/[a-z0-9_-]+|moz-extension:\/\/[a-z0-9_-]+|https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?)$/i.test(
        origin
      );
    if (origin && !isSafeOrigin) {
      sendJson(res, 403, { ok: false, error: 'forbidden cross-site origin' });
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', origin || 'http://127.0.0.1');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-goog-api-key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    // Health and wakeup are unauthenticated loopback endpoints (discovery + instant MV3 wakeup).
    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/api/health' || pathname === '/health')) {
      sendJson(res, 200, buildHealth());
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/wakeup') {
      const rawTarget = String(url.searchParams.get('target') || '').trim();
      const safeTarget = /^https:\/\/([a-z0-9-]+\.)?gemini\.google\.com(\/|$)/i.test(rawTarget)
        ? rawTarget
        : 'https://gemini.google.com/app';
      const escapedAttr = safeTarget.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="fleet-gweb-target" content="${escapedAttr}"><title>Fleet Gemini Web</title></head><body><script>setTimeout(function(){location.replace(${JSON.stringify(safeTarget)});},3500);</script></body></html>`;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(req.method === 'HEAD' ? '' : html);
      return;
    }

    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized: missing or invalid bridge token' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      sendJson(res, 200, buildHealth());
      return;
    }
    if (req.method === 'POST' && pathname === '/api/chat') {
      await handleChat(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/control') {
      await handleControl(req, res);
      return;
    }
    if (req.method === 'GET' && pathname === '/v1/models') {
      sendJson(res, 200, openAiModelList());
      return;
    }
    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      await handleOpenAiChat(req, res);
      return;
    }
    if (req.method === 'GET' && pathname === '/v1beta/models') {
      sendJson(res, 200, geminiModelList());
      return;
    }
    if (req.method === 'POST' && pathname.startsWith('/v1beta/models/')) {
      await handleGeminiGenerate(req, res, pathname);
      return;
    }

    sendJson(res, 404, { ok: false, error: `no route for ${req.method} ${pathname}` });
  }

  /* ------------------------------ lifecycle ------------------------------ */

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      sendJson(res, error.statusCode || 500, { ok: false, error: error.message });
    });
  });
  server.on('clientError', (error, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      socket.destroy();
    }
  });

  await new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      rejectPromise(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolvePromise();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(Number(port) || 0, host);
  });

  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : Number(port) || 0;

  const wsServer = attachWebSocketServer(server, {
    path: WS_PATH,
    verifyRequest: (req, url) => {
      if (!token) return true;
      const queryToken = url.searchParams.get('token') || url.searchParams.get('key') || '';
      const headerToken = String(req.headers['x-bridge-token'] || '').trim();
      const auth = String(req.headers.authorization || '');
      const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
      return [queryToken, headerToken, bearer].some((value) => value && tokenEquals(value, token));
    },
    onConnection: (conn, req, url) => {
      if (state.extensionConn && state.extensionConn !== conn) {
        try {
          state.extensionConn.close(1000, 'superseded by a newer extension connection');
        } catch {
          // ignore
        }
        rejectPendingForConnection(state.extensionConn, 'extension reconnected');
      }
      state.extensionConn = conn;
      state.tabStatus.lastSeen = Date.now();
      const tabHint = url.searchParams.get('tab');
      if (tabHint) applyTabStatus({ tabId: tabHint });
      emitState();

      conn.on('message', (text) => handleExtensionMessage(conn, text));
      conn.on('ping', () => {
        state.tabStatus.lastSeen = Date.now();
      });
      conn.on('pong', () => {
        state.tabStatus.lastSeen = Date.now();
      });
      conn.on('error', () => {});
      const keepAliveTimer = setInterval(() => {
        if (conn.isOpen) {
          conn.ping('fleet');
        }
      }, 20000);
      keepAliveTimer.unref?.();
      conn.on('close', () => {
        clearInterval(keepAliveTimer);
        if (state.extensionConn === conn) {
          state.extensionConn = null;
          rejectPendingForConnection(conn, 'extension disconnected');
          emitState();
        }
      });
    }
  });

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    rejectPendingForConnection(state.extensionConn, 'bridge shutting down');
    state.extensionConn = null;
    try {
      wsServer.close();
    } catch {
      // ignore
    }
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
      const timer = setTimeout(() => resolvePromise(), 1500);
      timer.unref?.();
    });
    try {
      server.closeAllConnections?.();
    } catch {
      // ignore
    }
    events.emit('closed');
  }

  const handle = {
    server,
    host,
    port: actualPort,
    token,
    profileId,
    profileDir,
    paths,
    dirs,
    state,
    events,
    url: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}${WS_PATH}`,
    buildHealth,
    executeTurn,
    syncExtension: (extra = {}) =>
      syncRuntimeExtension({
        pluginRoot: paths.pluginRoot || PLUGIN_ROOT_FALLBACK,
        paths,
        host,
        port: actualPort,
        token,
        profileId,
        ...extra
      }),
    close: shutdown
  };

  return handle;
}

/* -------------------------------------------------------------------------- */
/* loopback + client helpers                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Direct loopback request that ignores HTTP_PROXY / HTTPS_PROXY entirely.
 *
 * @param {{ port?: number, url?: string, path?: string, method?: string, token?: string,
 *   body?: unknown, headers?: Record<string,string>, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, status: number, headers: object, body: string, json: any, error?: string, url: string }>}
 */
export function loopbackRequest(options = {}) {
  const {
    port = 0,
    url = '',
    path = '/',
    method = 'GET',
    token = '',
    body,
    headers = {},
    timeoutMs = 15000,
    signal = null
  } = options;

  let targetHost = '127.0.0.1';
  let targetPort = Number(port) || 0;
  let targetPath = path || '/';

  if (url) {
    try {
      const parsed = new URL(url);
      const hostname = (parsed.hostname || '127.0.0.1').replace(/^\[|\]$/g, '');
      if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(hostname.toLowerCase())) {
        return Promise.resolve({
          ok: false,
          status: 0,
          headers: {},
          body: '',
          json: null,
          error: `loopbackRequest refuses non-loopback url: ${url}`,
          url: String(url)
        });
      }
      targetHost = hostname.toLowerCase() === 'localhost' ? '127.0.0.1' : hostname;
      targetPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
      const search = parsed.search || '';
      const urlPath = parsed.pathname || '/';
      // A bare base URL (`http://127.0.0.1:18766`) must not swallow an explicit `path`.
      targetPath = urlPath === '/' || urlPath === '' ? `${path || '/'}${search}` : `${urlPath}${search}`;
    } catch {
      return Promise.resolve({ ok: false, status: 0, headers: {}, body: '', json: null, error: `invalid url: ${url}`, url: String(url) });
    }
  }

  const requestUrl = `http://${targetHost}:${targetPort}${targetPath}`;
  const hasPayload = body !== undefined && body !== null;
  const payload = hasPayload
    ? Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    : null;

  const requestHeaders = { ...headers };
  if (token) requestHeaders.authorization = `Bearer ${token}`;
  if (payload) {
    if (!requestHeaders['content-type']) {
      requestHeaders['content-type'] = typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json';
    }
    requestHeaders['content-length'] = String(payload.length);
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };

    const req = http.request(
      {
        host: targetHost,
        port: targetPort,
        path: targetPath,
        method,
        agent: false,
        headers: requestHeaders,
        timeout: Math.max(200, Number(timeoutMs) || 15000)
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          settle({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            headers: res.headers || {},
            body: text,
            json,
            url: requestUrl
          });
        });
        res.on('error', (error) => settle({ ok: false, status: 0, headers: {}, body: '', json: null, error: error.message, url: requestUrl }));
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`loopback request timed out after ${timeoutMs}ms`));
    });
    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error('request aborted'));
      } else {
        signal.addEventListener('abort', () => req.destroy(new Error('request aborted')), { once: true });
      }
    }
    req.on('error', (error) => {
      settle({ ok: false, status: 0, headers: {}, body: '', json: null, error: error.message, url: requestUrl });
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function buildRuntimeStatus({ source, baseUrl, port, health, dirs, stateFile }) {
  const json = health?.json && typeof health.json === 'object' ? health.json : {};
  const running = Boolean(health?.ok);
  return {
    ok: running,
    running,
    source,
    baseUrl,
    port: Number(port) || 0,
    host: '127.0.0.1',
    extensionConnected: Boolean(json.extensionConnected ?? json.extension_connected),
    editorReady: Boolean(json.editorReady),
    authState: json.authState || 'unknown',
    activeModel: json.activeModel || '',
    thinkingLevel: json.thinkingLevel || '',
    chatMode: json.chatMode || '',
    quotaBanner: json.quotaBanner || '',
    sessionMetrics: json.sessionMetrics || null,
    runtimeExtDir: json.runtimeExtDir || dirs.runtimeExtDir,
    profileDir: json.profileDir || dirs.profileDir,
    browserInfo: json.browser || null,
    version: json.version || '',
    pid: json.pid || Number(stateFile?.pid) || 0,
    error: running ? '' : health?.error || 'bridge is not running',
    raw: json
  };
}

/**
 * Detect a running bridge: Fleet's built-in daemon first, then a compatible external
 * `gemini-web-bridge-cli` instance.
 */
export async function probeGeminiWebBridge(options = {}) {
  const { paths = {}, settings = {} } = options;
  const dirs = resolveGeminiWebDirs(paths);
  const gweb = settings?.providers?.gemini_web || {};
  const stateFile = readJsonFile(dirs.statePath);

  const builtinPort = Number(stateFile?.port) || Number(gweb.port) || DEFAULT_BRIDGE_PORT;
  const builtinHealth = await loopbackRequest({ port: builtinPort, path: '/api/health', timeoutMs: 1500 });
  if (builtinHealth.ok) {
    return buildRuntimeStatus({
      source: 'builtin',
      baseUrl: `http://127.0.0.1:${builtinPort}`,
      port: builtinPort,
      health: builtinHealth,
      dirs,
      stateFile
    });
  }

  const externalUrl = String(gweb.externalBridgeUrl || DEFAULT_EXTERNAL_BRIDGE_URL).replace(/\/+$/, '');
  const externalHealthUrl = externalUrl.endsWith('/api/health') ? externalUrl : `${externalUrl}/api/health`;
  const externalHealth = await loopbackRequest({ url: externalHealthUrl, path: '/api/health', timeoutMs: 1500 });
  if (externalHealth.ok) {
    let externalPort = 0;
    try {
      externalPort = Number(new URL(externalHealthUrl).port) || 0;
    } catch {
      externalPort = 0;
    }
    return buildRuntimeStatus({
      source: 'external',
      baseUrl: externalUrl,
      port: externalPort,
      health: externalHealth,
      dirs,
      stateFile
    });
  }

  return {
    ok: false,
    running: false,
    source: 'none',
    baseUrl: '',
    port: 0,
    host: '127.0.0.1',
    extensionConnected: false,
    editorReady: false,
    authState: 'unknown',
    activeModel: '',
    thinkingLevel: '',
    chatMode: '',
    quotaBanner: '',
    sessionMetrics: null,
    runtimeExtDir: dirs.runtimeExtDir,
    profileDir: dirs.profileDir,
    browserInfo: null,
    version: '',
    pid: Number(stateFile?.pid) || 0,
    error: 'Gemini Web bridge is not running',
    raw: null
  };
}

function resolvePluginRoot(paths) {
  return paths?.pluginRoot || PLUGIN_ROOT_FALLBACK;
}

function resolveBridgeToken(paths, settings) {
  const gweb = settings?.providers?.gemini_web || {};
  const configured = String(gweb.token || '').trim();
  if (configured) return configured;
  return ensureBridgeToken(resolveGeminiWebDirs(paths));
}

function bridgeBaseUrl(probe) {
  if (!probe?.baseUrl) return `http://127.0.0.1:${probe?.port || DEFAULT_BRIDGE_PORT}`;
  return probe.baseUrl;
}

function resolveDaemonNodeExecutable(settings = {}) {
  const currentBase = String(process.execPath || '')
    .split(/[\\/]/)
    .pop()
    .toLowerCase();
  if (currentBase === 'node' || currentBase === 'node.exe') {
    return process.execPath;
  }
  const candidate = resolveBinary('node', settings, process.env);
  if (candidate) {
    try {
      const probe = spawnSync(candidate, ['-p', 'process.versions.node'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true
      });
      const parts = String(probe?.stdout || '')
        .trim()
        .split('.')
        .map((n) => Number.parseInt(n, 10) || 0);
      if (parts[0] > 22 || (parts[0] === 22 && parts[1] >= 13)) {
        return candidate;
      }
    } catch {
      // fall back to process.execPath with ELECTRON_RUN_AS_NODE=1
    }
  }
  return process.execPath;
}

/**
 * Start the daemon if needed, optionally launching the dedicated browser.
 */
export async function ensureGeminiWebDaemon(options = {}) {
  const { paths = {}, settings = {}, launchBrowser = false, hiddenBrowser = false } = options;

  const existing = await probeGeminiWebBridge({ paths, settings });
  if (existing.running) {
    let browser = null;
    if (launchBrowser) {
      browser = await controlGeminiWebBridge({
        paths,
        settings,
        action: 'launch_browser',
        payload: { hidden: hiddenBrowser }
      });
    }
    return { ...existing, started: false, browser };
  }

  const dirs = resolveGeminiWebDirs(paths);
  const gweb = settings?.providers?.gemini_web || {};
  const port = Number(gweb.port) || DEFAULT_BRIDGE_PORT;
  const token = resolveBridgeToken(paths, settings);
  const profileId = sanitizeProfileId(gweb.profileId || 'default');

  syncRuntimeExtension({ pluginRoot: resolvePluginRoot(paths), paths, host: DEFAULT_BRIDGE_HOST, port, token, profileId });

  const daemonPath = join(resolvePluginRoot(paths), 'scripts', 'gemini-web-daemon.mjs');
  if (!existsSync(daemonPath)) {
    return {
      ...existing,
      running: false,
      started: false,
      error: `daemon script not found: ${daemonPath}`
    };
  }

  const args = [daemonPath];
  if (paths.pluginDataDir) args.push('--data-dir', String(paths.pluginDataDir));
  args.push('--port', String(port));

  const daemonExe = resolveDaemonNodeExecutable(settings);
  const child = spawn(daemonExe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  });
  child.unref();

  const deadline = Date.now() + 6000;
  let probe = null;
  while (Date.now() < deadline) {
    await delay(300);
    probe = await probeGeminiWebBridge({ paths, settings });
    if (probe.running && probe.source === 'builtin') break;
  }

  if (!probe?.running || probe.source !== 'builtin') {
    return {
      ...(probe || existing),
      running: false,
      started: false,
      spawnPid: child.pid,
      error: 'Gemini Web daemon did not answer /api/health within 6s'
    };
  }

  let browser = null;
  if (launchBrowser) {
    browser = await controlGeminiWebBridge({
      paths,
      settings,
      action: 'launch_browser',
      payload: { hidden: hiddenBrowser }
    });
  }

  return { ...probe, started: true, spawnPid: child.pid, browser };
}

/** Stop the built-in daemon (and optionally its browser) and clear the state file. */
export async function stopGeminiWebDaemon(options = {}) {
  const { paths = {}, settings = {}, stopBrowser = false } = options;
  const dirs = resolveGeminiWebDirs(paths);
  const probe = await probeGeminiWebBridge({ paths, settings });

  if (!probe.running) {
    rmSync(dirs.statePath, { force: true });
    return { ok: true, running: false, stopped: false, reason: 'bridge was not running' };
  }
  if (probe.source === 'external') {
    return { ok: false, running: true, stopped: false, error: 'external bridge instances cannot be stopped by Fleet' };
  }

  const token = resolveBridgeToken(paths, settings);

  if (stopBrowser) {
    await loopbackRequest({
      url: bridgeBaseUrl(probe),
      path: '/api/control',
      method: 'POST',
      token,
      body: { action: 'stop_browser' },
      timeoutMs: 8000
    });
  }

  const response = await loopbackRequest({
    url: bridgeBaseUrl(probe),
    path: '/api/control',
    method: 'POST',
    token,
    body: { action: 'shutdown' },
    timeoutMs: 5000
  });

  let running = true;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await delay(200);
    const check = await probeGeminiWebBridge({ paths, settings });
    if (!check.running) {
      running = false;
      break;
    }
  }

  rmSync(dirs.statePath, { force: true });

  return {
    ok: !running,
    running,
    stopped: Boolean(response.ok) || !running,
    error: running ? 'daemon is still answering /api/health' : ''
  };
}

/**
 * Single entry point used by adapters, the console UI and the CLI.
 *
 * @param {{ paths?: object, settings?: object, action?: string, payload?: object }} options
 */
export async function controlGeminiWebBridge(options = {}) {
  const { paths = {}, settings = {}, action = 'status', payload = {} } = options;
  const normalized = String(action || 'status').trim();

  if (normalized === 'start') {
    return ensureGeminiWebDaemon({
      paths,
      settings,
      launchBrowser: Boolean(payload.launchBrowser ?? payload.launch_browser),
      hiddenBrowser: Boolean(payload.hidden)
    });
  }
  if (normalized === 'stop') {
    return stopGeminiWebDaemon({ paths, settings, stopBrowser: Boolean(payload.stopBrowser ?? payload.stop_browser) });
  }
  if (normalized === 'status' || normalized === 'get_status') {
    return probeGeminiWebBridge({ paths, settings });
  }

  const probe = await probeGeminiWebBridge({ paths, settings });
  if (!probe.running) {
    return { ok: false, action: normalized, running: false, error: 'Gemini Web bridge is not running' };
  }

  const token = resolveBridgeToken(paths, settings);
  const response = await loopbackRequest({
    url: bridgeBaseUrl(probe),
    path: '/api/control',
    method: 'POST',
    token,
    body: { action: normalized, ...payload },
    timeoutMs: Number(payload.timeoutMs) || 25000
  });

  const json = response.json && typeof response.json === 'object' ? response.json : {};
  return {
    ...json,
    ok: Boolean(response.ok && json.ok !== false),
    action: normalized,
    source: probe.source,
    status: response.status,
    error: json.error || response.error || ''
  };
}
