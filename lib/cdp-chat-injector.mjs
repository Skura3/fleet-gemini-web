/**
 * CDP native model picker helper.
 *
 * Antigravity (the host IDE) exposes a Chrome DevTools Protocol endpoint when it is
 * started with `--remote-debugging-port=<port>`. The endpoint is advertised through a
 * `DevToolsActivePort` file whose first line is the port and whose second line is the
 * browser websocket path.
 *
 * Everything here is optional and read-only by default: the module only *locates* the
 * port file, *parses* it, *probes* `http://127.0.0.1:<port>/json/list`, and *builds* the
 * model list that may be injected into the native picker. No network write and no
 * page mutation happens in this module.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix as posixPath, win32 as win32Path } from 'node:path';
import { DOUBAO_STATIC_MODELS, loadSettings } from './settings.mjs';

/** Settings key that gates the whole feature. */
export const CDP_INJECT_SETTING_PATH = 'ui.injectNativeModelPicker';
/** Port suggested in the user guidance when no DevToolsActivePort exists yet. */
export const DEFAULT_DEVTOOLS_PORT = 9222;
/** Hard cap so a runaway catalog can never produce an unusable picker payload. */
export const MAX_MODEL_ENTRIES = 128;
/** Maximum length of a picker label. */
export const MAX_LABEL_LENGTH = 120;
/** Maximum length of a picker value/id. */
export const MAX_ID_LENGTH = 160;

const PORT_FILE_NAME = 'DevToolsActivePort';
const APP_DIR_NAME = 'Antigravity';
const WSL_USERS_ROOT = '/mnt/c/Users';
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const CONTROL_CHARS_TEST = /[\u0000-\u001f\u007f-\u009f]/;
const ID_FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f<>"'`\\]/g;
const PORT_PATTERN = /^\d{1,5}$/;

function safeExists(exists, filePath) {
  if (!filePath) return false;
  try {
    return Boolean(exists(filePath));
  } catch {
    return false;
  }
}

function safeReaddir(readDir, dirPath) {
  try {
    const entries = readDir(dirPath);
    return Array.isArray(entries) ? entries.map((entry) => String(entry)) : [];
  } catch {
    return [];
  }
}

function safeReadText(readFile, filePath) {
  try {
    const raw = readFile(filePath, 'utf8');
    return typeof raw === 'string' ? raw : String(raw ?? '');
  } catch {
    return '';
  }
}

function asText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' || typeof value === 'function' || typeof value === 'symbol') return '';
  return String(value);
}

/**
 * Normalize free-form UI text: strip control characters, collapse whitespace, trim and cap.
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
export function cleanPickerLabel(value, maxLength = MAX_LABEL_LENGTH) {
  const collapsed = asText(value).replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const limit = Number.isInteger(maxLength) && maxLength > 1 ? maxLength : MAX_LABEL_LENGTH;
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, limit - 1).trimEnd()}\u2026`;
}

/**
 * Normalize an id/fragment: strip control characters and quoting/escape characters,
 * collapse whitespace into `-`, and keep the `provider::model` separator intact.
 * @param {unknown} value
 * @returns {string}
 */
export function cleanPickerId(value) {
  const collapsed = asText(value)
    .replace(ID_FORBIDDEN_CHARS, '')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .trim();
  if (!collapsed) return '';
  return collapsed.length > MAX_ID_LENGTH ? collapsed.slice(0, MAX_ID_LENGTH) : collapsed;
}

/**
 * Resolve the `DevToolsActivePort` file for the target platform.
 *
 * - win32  : `%APPDATA%\Antigravity\DevToolsActivePort` (falls back to `<home>\AppData\Roaming`)
 * - darwin : `~/Library/Application Support/Antigravity/DevToolsActivePort`
 * - linux  : `$XDG_CONFIG_HOME/Antigravity/DevToolsActivePort` or `~/.config/Antigravity/DevToolsActivePort`,
 *            then the WSL bridge `/mnt/c/Users/<user>/AppData/Roaming/Antigravity/DevToolsActivePort`
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   exists?: (filePath: string) => boolean,
 *   readDir?: (dirPath: string) => string[]
 * }} [options]
 * @returns {string} absolute path of the first existing candidate, or '' when none exists
 */
export function resolveDevToolsPortFile({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
  readDir = readdirSync
} = {}) {
  const homeDir = asText(home).trim();
  /** @type {string[]} */
  const candidates = [];

  if (platform === 'win32') {
    const appData = asText(env?.APPDATA).trim() || (homeDir ? win32Path.join(homeDir, 'AppData', 'Roaming') : '');
    if (appData) candidates.push(win32Path.join(appData, APP_DIR_NAME, PORT_FILE_NAME));
  } else if (platform === 'darwin') {
    if (homeDir) {
      candidates.push(posixPath.join(homeDir, 'Library', 'Application Support', APP_DIR_NAME, PORT_FILE_NAME));
    }
  } else {
    const configRoot = asText(env?.XDG_CONFIG_HOME).trim() || (homeDir ? posixPath.join(homeDir, '.config') : '');
    if (configRoot) candidates.push(posixPath.join(configRoot, APP_DIR_NAME, PORT_FILE_NAME));

    // WSL: the Windows-side IDE writes into the mounted C: drive.
    for (const user of safeReaddir(readDir, WSL_USERS_ROOT)) {
      if (!user || user.startsWith('.')) continue;
      candidates.push(posixPath.join(WSL_USERS_ROOT, user, 'AppData', 'Roaming', APP_DIR_NAME, PORT_FILE_NAME));
    }
  }

  for (const candidate of candidates) {
    if (safeExists(exists, candidate)) return candidate;
  }
  return '';
}

/**
 * Parse the two-line `DevToolsActivePort` payload.
 *
 * Line 1 is the TCP port, line 2 is the browser websocket path. Anything malformed
 * degrades to `{ port: 0, wsPath: '' }` instead of throwing.
 *
 * @param {unknown} content
 * @returns {{ port: number, wsPath: string }}
 */
export function parseDevToolsPortFile(content) {
  const parsed = { port: 0, wsPath: '' };
  if (typeof content !== 'string' || !content) return parsed;

  const text = content;
  const lines = text.split(/\r\n|\r|\n/);
  const portLine = asText(lines[0]).trim();
  if (PORT_PATTERN.test(portLine)) {
    const port = Number.parseInt(portLine, 10);
    if (Number.isInteger(port) && port > 0 && port <= 65535) parsed.port = port;
  }

  const wsLine = asText(lines[1]).trim();
  if (wsLine && !CONTROL_CHARS_TEST.test(wsLine)) {
    parsed.wsPath = wsLine;
  }

  return parsed;
}

/**
 * Read the injection gate from settings.
 * @param {Record<string, any>} [settings]
 * @returns {boolean}
 */
export function isNativePickerInjectionEnabled(settings = {}) {
  return settings?.ui?.injectNativeModelPicker === true;
}

function withTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(promise);
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`CDP probe timed out after ${timeoutMs}ms`)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function buildCdpGuide(status) {
  if (!status.enabled) {
    return `原生模型选择器注入未开启：在 fleet settings.json 中设置 ${CDP_INJECT_SETTING_PATH} = true 后重新探测。`;
  }
  if (!status.portFile) {
    return `未找到 Antigravity 的 ${PORT_FILE_NAME}：请带 --remote-debugging-port=${DEFAULT_DEVTOOLS_PORT} 启动 Antigravity，启动后重新探测。`;
  }
  if (!status.portFound) {
    return `${PORT_FILE_NAME} 存在但没有有效端口：关闭 Antigravity，删除 ${status.portFile}，再以 --remote-debugging-port=${DEFAULT_DEVTOOLS_PORT} 重新启动。`;
  }
  if (!status.reachable) {
    return `DevTools 端口 ${status.port} 无响应：确认 127.0.0.1:${status.port} 未被防火墙或其他进程占用，并保持 Antigravity 运行。`;
  }
  return `CDP 已就绪：127.0.0.1:${status.port} 上有 ${status.pageCount} 个可注入页面，可以执行原生模型选择器注入。`;
}

/**
 * Probe the optional CDP endpoint behind the native model picker.
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   fetchImpl?: typeof fetch,
 *   settings?: Record<string, any>,
 *   exists?: (filePath: string) => boolean,
 *   readDir?: (dirPath: string) => string[],
 *   readFile?: (filePath: string, encoding: string) => string,
 *   timeoutMs?: number
 * }} [options]
 * @returns {Promise<{
 *   portFile: string,
 *   portFound: boolean,
 *   port: number,
 *   wsPath: string,
 *   reachable: boolean,
 *   pageCount: number,
 *   enabled: boolean,
 *   guide: string
 * }>}
 */
export async function probeCdpStatus({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  fetchImpl = globalThis.fetch,
  settings,
  exists = existsSync,
  readDir = readdirSync,
  readFile = readFileSync,
  timeoutMs = 1500
} = {}) {
  const resolvedSettings =
    settings && typeof settings === 'object' ? settings : loadSettings(env);
  const enabled = isNativePickerInjectionEnabled(resolvedSettings);

  const portFile = resolveDevToolsPortFile({ platform, env, home, exists, readDir });
  /** @type {{portFile: string, portFound: boolean, port: number, wsPath: string, reachable: boolean, pageCount: number, enabled: boolean, guide: string}} */
  const status = {
    portFile,
    portFound: false,
    port: 0,
    wsPath: '',
    reachable: false,
    pageCount: 0,
    enabled,
    guide: ''
  };

  if (portFile) {
    const parsed = parseDevToolsPortFile(safeReadText(readFile, portFile));
    if (parsed.port > 0) {
      status.portFound = true;
      status.port = parsed.port;
      status.wsPath = parsed.wsPath;
    }
  }

  if (status.portFound && typeof fetchImpl === 'function') {
    const endpoint = `http://127.0.0.1:${status.port}/json/list`;
    try {
      const response = await withTimeout(
        fetchImpl(endpoint, { method: 'GET', headers: { accept: 'application/json' } }),
        timeoutMs
      );
      const ok = response && typeof response.ok === 'boolean' ? response.ok : Boolean(response);
      if (ok) {
        status.reachable = true;
        try {
          const pages = await response.json();
          status.pageCount = Array.isArray(pages) ? pages.length : 0;
        } catch {
          status.pageCount = 0;
        }
      }
    } catch {
      status.reachable = false;
      status.pageCount = 0;
    }
  }

  status.guide = buildCdpGuide(status);
  return status;
}

function resolveDoubaoCatalog(inventory) {
  const catalog = inventory?.catalogs?.doubao;
  if (Array.isArray(catalog) && catalog.length > 0) return catalog;
  return DOUBAO_STATIC_MODELS;
}

function resolveCustomModels(inventory, providerId) {
  const catalog = inventory?.catalogs?.custom?.[providerId];
  if (!Array.isArray(catalog)) return [];
  return catalog.map((item) => (typeof item === 'string' ? item : item?.id ?? item?.name));
}

/**
 * Build the entries that may be pushed into Antigravity's native model picker.
 *
 * The list mirrors Fleet's routing targets: `doubao::<modelId>` for the Doubao pool and
 * `<providerId>::<modelId>` for enabled custom providers. Nothing is returned when the
 * `ui.injectNativeModelPicker` gate is closed.
 *
 * @param {{ inventory?: Record<string, any>, settings?: Record<string, any> }} [options]
 * @returns {Array<{
 *   id: string,
 *   label: string,
 *   provider: string,
 *   providerLabel: string,
 *   model: string,
 *   modelLabel: string,
 *   efforts: string[],
 *   defaultEffort: string,
 *   description: string
 * }>}
 */
export function buildInjectableModelEntries({ inventory = {}, settings = {} } = {}) {
  if (!isNativePickerInjectionEnabled(settings)) return [];

  const source = inventory && typeof inventory === 'object' ? inventory : {};
  const entries = [];
  const seen = new Set();

  const pushEntry = (raw) => {
    if (entries.length >= MAX_MODEL_ENTRIES) return;
    const id = cleanPickerId(raw?.id);
    if (!id || seen.has(id) || !id.includes('::')) return;
    const label = cleanPickerLabel(raw?.label);
    if (!label) return;
    const model = cleanPickerId(raw?.model);
    if (!model) return;
    seen.add(id);
    entries.push({
      id,
      label,
      provider: cleanPickerId(raw?.provider),
      providerLabel: cleanPickerLabel(raw?.providerLabel || raw?.provider),
      model,
      modelLabel: cleanPickerLabel(raw?.modelLabel || model),
      efforts: Array.isArray(raw?.efforts) ? raw.efforts.map((effort) => asText(effort).trim()).filter(Boolean) : [],
      defaultEffort: cleanPickerId(raw?.defaultEffort),
      description: cleanPickerLabel(raw?.description || '')
    });
  };

  const doubaoEnabled = source?.providers?.doubao?.enabled !== false;
  if (doubaoEnabled) {
    for (const model of resolveDoubaoCatalog(source)) {
      const modelId = cleanPickerId(model?.id);
      if (!modelId) continue;
      const modelLabel = cleanPickerLabel(model?.name || modelId) || modelId;
      pushEntry({
        id: `doubao::${modelId}`,
        label: `Doubao \u00b7 ${modelLabel}`,
        provider: 'doubao',
        providerLabel: 'Doubao',
        model: modelId,
        modelLabel,
        efforts: model?.efforts,
        defaultEffort: model?.default_effort || model?.defaultEffort || ''
      });
    }
  }

  const customProviders = Array.isArray(source?.customProviders) ? source.customProviders : [];
  for (const provider of customProviders) {
    if (!provider || provider.enabled === false) continue;
    const providerId = cleanPickerId(provider.id);
    if (!providerId) continue;
    const providerLabel = cleanPickerLabel(provider.name || providerId) || providerId;
    const models = Array.isArray(provider.models) && provider.models.length > 0
      ? provider.models
      : resolveCustomModels(source, providerId);
    for (const model of models) {
      const modelId = cleanPickerId(typeof model === 'string' ? model : model?.id ?? model?.name);
      if (!modelId) continue;
      pushEntry({
        id: `${providerId}::${modelId}`,
        label: `${providerLabel} \u00b7 ${modelId}`,
        provider: providerId,
        providerLabel,
        model: modelId,
        modelLabel: modelId,
        efforts: [],
        defaultEffort: provider.defaultEffort || ''
      });
    }
  }

  return entries;
}
