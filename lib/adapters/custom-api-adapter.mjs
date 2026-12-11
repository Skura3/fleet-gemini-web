import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveShellExecution } from '../binary-resolver.mjs';
import { redactSecrets } from '../health-ledger.mjs';
import { appendCommandAudit, buildSafeChildEnv, evaluateToolPolicy } from '../security-policy.mjs';
import { webFetch, webSearch } from '../web-tools.mjs';

export const PROVIDER_PRESETS = [
  {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner']
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct']
  },
  {
    id: 'volcengine',
    name: '火山方舟 Ark',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    models: ['doubao-1-5-pro-32k-250115', 'deepseek-v3-241226']
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    models: ['glm-4-plus', 'glm-4-flash']
  },
  {
    id: 'bailian',
    name: '阿里百炼 Qwen',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-max',
    models: ['qwen-max', 'qwen-plus', 'qwen-coder-plus']
  },
  {
    id: 'moonshot',
    name: '月之暗面 Kimi',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-auto',
    models: ['moonshot-v1-auto', 'kimi-k2-0711-preview']
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: ['anthropic/claude-sonnet-4', 'openai/gpt-4o', 'deepseek/deepseek-chat-v3-0324']
  },
  {
    id: 'openai_responses',
    name: 'OpenAI Responses (/v1/responses)',
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-4.1', 'o3']
  },
  {
    id: 'anthropic_relay',
    name: 'Claude / Anthropic 中转',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5-20250929',
    models: ['claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805', 'claude-3-5-haiku-20241022']
  },
  {
    id: 'openai_relay',
    name: 'OpenAI 官方 / 中转',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    models: ['gpt-4.1', 'gpt-4o', 'o3-mini']
  },
  {
    id: 'gemini_api',
    name: 'Google Gemini API',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash']
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    models: ['qwen2.5-coder:14b', 'deepseek-r1:14b']
  }
];

const SUPPORTED_PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic', 'gemini']);
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.fleet-worktrees']);
const DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

function sanitizeId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizeCustomProvider(raw = {}) {
  const protocolRaw = String(raw.protocol || raw.provider || 'openai').trim().toLowerCase();
  const protocol = SUPPORTED_PROTOCOLS.has(protocolRaw) ? protocolRaw : 'openai';
  const id = sanitizeId(raw.id || raw.name || `provider-${Date.now().toString(36)}`);
  const name = String(raw.name || raw.id || id).trim();
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(raw.apiKey || '').trim();

  const rawModels = Array.isArray(raw.models)
    ? raw.models
    : String(raw.models || '')
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

  const models = [...new Set(rawModels.map((m) => String(m).trim()).filter(Boolean))];
  const defaultModel = String(raw.defaultModel || models[0] || '').trim();
  if (defaultModel && !models.includes(defaultModel)) {
    models.unshift(defaultModel);
  }

  return {
    id,
    name,
    protocol,
    baseUrl,
    apiKey,
    models,
    defaultModel,
    defaultEffort: String(raw.defaultEffort || 'default').trim().toLowerCase() || 'default',
    enabled: raw.enabled !== false,
    headers: raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers) ? raw.headers : {}
  };
}

/**
 * Load shared custom providers from Agy Powertools (`~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json`).
 */
export function loadSharedPowertoolsProviders({
  home = homedir(),
  sharedFile = '',
  excludeIds = []
} = {}) {
  const targetPath =
    sharedFile || join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ai-providers.json');
  if (!existsSync(targetPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(targetPath, 'utf8'));
    const excluded = new Set((excludeIds || []).map((x) => sanitizeId(x)));
    const list = Array.isArray(parsed?.providers) ? parsed.providers : [];
    return list
      .map((item) => normalizeCustomProvider(item))
      .filter((p) => p.id && p.baseUrl && p.models.length > 0 && !excluded.has(p.id));
  } catch {
    return [];
  }
}

function parseEnvBlock(text) {
  const map = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (k) map[k] = v;
  }
  return map;
}

function providerFromEnvMap(envMap, fallbackName = 'imported') {
  const list = [];
  if (envMap.ANTHROPIC_BASE_URL || envMap.ANTHROPIC_AUTH_TOKEN || envMap.ANTHROPIC_API_KEY) {
    const model = envMap.ANTHROPIC_MODEL || envMap.ANTHROPIC_DEFAULT_SONNET_MODEL || 'claude-sonnet-4-5-20250929';
    list.push(
      normalizeCustomProvider({
        id: sanitizeId(fallbackName) || 'anthropic-import',
        name: fallbackName !== 'imported' ? fallbackName : 'Anthropic 兼容导入',
        protocol: 'anthropic',
        baseUrl: envMap.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
        apiKey: envMap.ANTHROPIC_AUTH_TOKEN || envMap.ANTHROPIC_API_KEY || '',
        defaultModel: model,
        models: [model, envMap.ANTHROPIC_SMALL_FAST_MODEL].filter(Boolean)
      })
    );
  }
  if (envMap.OPENAI_BASE_URL || envMap.OPENAI_API_KEY) {
    const model = envMap.OPENAI_MODEL || 'gpt-4.1';
    const proto = /\/responses$/i.test(String(envMap.OPENAI_BASE_URL || '')) ? 'openai-responses' : 'openai';
    list.push(
      normalizeCustomProvider({
        id: sanitizeId(fallbackName) || 'openai-import',
        name: fallbackName !== 'imported' ? fallbackName : 'OpenAI 兼容导入',
        protocol: proto,
        baseUrl: envMap.OPENAI_BASE_URL || 'https://api.openai.com/v1',
        apiKey: envMap.OPENAI_API_KEY || '',
        defaultModel: model,
        models: [model]
      })
    );
  }
  if (envMap.DEEPSEEK_API_KEY) {
    list.push(
      normalizeCustomProvider({
        id: 'deepseek',
        name: 'DeepSeek 官方',
        protocol: 'openai',
        baseUrl: envMap.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
        apiKey: envMap.DEEPSEEK_API_KEY,
        defaultModel: envMap.DEEPSEEK_MODEL || 'deepseek-chat',
        models: ['deepseek-chat', 'deepseek-reasoner']
      })
    );
  }
  if (envMap.GEMINI_API_KEY) {
    list.push(
      normalizeCustomProvider({
        id: 'gemini-import',
        name: 'Google Gemini 导入',
        protocol: 'gemini',
        baseUrl: envMap.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: envMap.GEMINI_API_KEY,
        defaultModel: envMap.GEMINI_MODEL || 'gemini-2.5-pro',
        models: ['gemini-2.5-pro', 'gemini-2.5-flash']
      })
    );
  }
  return list;
}

/**
 * Parse Fleet JSON, CC-Switch provider export JSON, Powertools ai-providers.json, or .env KEY=VALUE blocks.
 */
export function parseImportedProviders(input) {
  let obj = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      obj = JSON.parse(trimmed);
    } else {
      return providerFromEnvMap(parseEnvBlock(trimmed));
    }
  }

  const results = [];
  const visitEntry = (entry, hintKey = '') => {
    if (!entry || typeof entry !== 'object') return;
    const ccEnv = entry.settingsConfig?.env || entry.env;
    if (ccEnv && typeof ccEnv === 'object') {
      const parsed = providerFromEnvMap(ccEnv, entry.name || hintKey || entry.id || 'cc-switch');
      for (const p of parsed) {
        if (entry.id && parsed.length === 1) p.id = sanitizeId(entry.id);
        if (entry.name && parsed.length === 1) p.name = String(entry.name);
        results.push(p);
      }
      return;
    }
    if (entry.baseUrl || entry.apiBaseUrl || entry.url) {
      results.push(
        normalizeCustomProvider({
          ...entry,
          id: entry.id || hintKey || entry.name,
          baseUrl: entry.baseUrl || entry.apiBaseUrl || entry.url
        })
      );
    }
  };

  if (Array.isArray(obj)) {
    obj.forEach((item) => visitEntry(item));
  } else if (obj && typeof obj === 'object') {
    if (Array.isArray(obj.providers)) {
      obj.providers.forEach((item) => visitEntry(item));
    } else if (Array.isArray(obj.customProviders)) {
      obj.customProviders.forEach((item) => visitEntry(item));
    } else if (obj.providers && typeof obj.providers === 'object') {
      for (const [k, v] of Object.entries(obj.providers)) {
        visitEntry(v, k);
      }
    } else if (obj.claude?.providers || obj.codex?.providers || obj.gemini?.providers) {
      for (const appKey of ['claude', 'codex', 'gemini']) {
        const pMap = obj[appKey]?.providers;
        if (pMap && typeof pMap === 'object') {
          for (const [k, v] of Object.entries(pMap)) {
            visitEntry(v, k);
          }
        }
      }
    } else {
      visitEntry(obj);
    }
  }

  return results.filter((p) => p.baseUrl);
}

function buildApiUrl(baseUrl, suffix) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (clean.endsWith(suffix)) return clean;
  if (suffix === '/v1/responses' && /\/responses$/i.test(clean)) return clean;
  if (suffix === '/v1/chat/completions' && /\/chat\/completions$/i.test(clean)) return clean;
  if (suffix === '/v1/messages' && /\/messages$/i.test(clean)) return clean;
  if (suffix.startsWith('/v1/') && clean.endsWith('/v1')) {
    return `${clean}${suffix.slice(3)}`;
  }
  if (suffix.startsWith('/v1beta/') && clean.endsWith('/v1beta')) {
    return `${clean}${suffix.slice(7)}`;
  }
  return `${clean}${suffix}`;
}

async function fetchWithSocketRetry(url, options = {}) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (options.signal?.aborted) throw err;
    const msg = String(err?.message || '') + ' ' + String(err?.cause?.code || err?.cause?.message || '');
    if (/fetch failed|ECONNRESET|UND_ERR_SOCKET|socket hang up|other side closed/i.test(msg)) {
      return await fetch(url, options);
    }
    throw err;
  }
}

export async function fetchRemoteModels(providerInput, { timeoutMs = 15_000 } = {}) {
  const p = normalizeCustomProvider(providerInput);
  if (!p.baseUrl) return { ok: false, error: 'Base URL 不能为空', models: [] };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
  timer.unref?.();

  try {
    let url = '';
    const headers = { ...p.headers };

    if (p.protocol === 'anthropic') {
      url = buildApiUrl(p.baseUrl, '/v1/models');
      if (p.apiKey) headers['x-api-key'] = p.apiKey;
      headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
    } else if (p.protocol === 'gemini') {
      const sep = p.baseUrl.includes('?') ? '&' : '?';
      url = `${buildApiUrl(p.baseUrl, '/v1beta/models')}${p.apiKey ? `${sep}key=${encodeURIComponent(p.apiKey)}` : ''}`;
    } else {
      const baseWithoutResponses = p.baseUrl.replace(/\/responses$/i, '');
      url = buildApiUrl(baseWithoutResponses, '/v1/models');
      if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;
    }

    const resp = await fetchWithSocketRetry(url, { method: 'GET', headers, signal: controller.signal });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      return {
        ok: false,
        error: redactSecrets(`HTTP ${resp.status}: ${errTxt.slice(0, 300)}`, { customProviders: [p] }),
        models: []
      };
    }

    const json = await resp.json();
    let models = [];
    if (Array.isArray(json?.data)) {
      models = json.data.map((m) => m.id || m.name).filter(Boolean);
    } else if (Array.isArray(json?.models)) {
      models = json.models.map((m) => String(m.name || m.id || '').replace(/^models\//, '')).filter(Boolean);
    }
    return { ok: true, models: [...new Set(models)] };
  } catch (err) {
    return {
      ok: false,
      error: redactSecrets(err?.message || String(err), { customProviders: [p] }),
      models: []
    };
  } finally {
    clearTimeout(timer);
  }
}

function resolveSafePath(cwd, relOrAbs) {
  const raw = String(relOrAbs || '.');
  const target = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
  const rootResolved = resolve(cwd);
  const rel = relative(rootResolved, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes workspace boundary: ${relOrAbs}`);
  }
  return target;
}

export const TOOL_SPECS = [
  {
    name: 'list_dir',
    description: 'List files and directories under a relative path inside the workspace.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  },
  {
    name: 'find_files',
    description: 'Find files inside the workspace matching a substring or simple * glob.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'search_files',
    description: 'Search text across UTF-8 files inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        path: { type: 'string' }
      },
      required: ['query']
    }
  },
  {
    name: 'read_file',
    description: 'Read UTF-8 text file contents inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'integer' },
        endLine: { type: 'integer' }
      },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file inside the workspace.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content']
    }
  },
  {
    name: 'edit_file',
    description: 'Replace exact target text inside an existing workspace file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        target: { type: 'string' },
        replacement: { type: 'string' }
      },
      required: ['path', 'target', 'replacement']
    }
  },
  {
    name: 'run_command',
    description: 'Run a shell command inside the workspace.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }
  },
  {
    name: 'web_search',
    description: 'Search the public web for up-to-date documentation, APIs, or error references.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        maxResults: { type: 'integer' }
      },
      required: ['query']
    }
  },
  {
    name: 'web_fetch',
    description: 'Fetch readable text from a public http/https webpage or JSON endpoint.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxChars: { type: 'integer' }
      },
      required: ['url']
    }
  }
];

export function allowedToolsForPermission(permission = 'read-only', toolsEnabled = true, allowWeb = true) {
  if (!toolsEnabled) return [];
  return TOOL_SPECS.filter((t) => {
    if (t.name === 'web_search' || t.name === 'web_fetch') return Boolean(allowWeb);
    if (t.name === 'write_file' || t.name === 'edit_file') return permission !== 'read-only';
    if (t.name === 'run_command') return permission === 'workspace-exec' || permission === 'full-access';
    return true;
  });
}

function walkWorkspaceFiles(startDir, out = [], maxFiles = 400, depth = 0) {
  if (depth > 6 || out.length >= maxFiles || !existsSync(startDir)) return out;
  let entries = [];
  try {
    entries = readdirSync(startDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= maxFiles) break;
    if (SKIP_SCAN_DIRS.has(e.name)) continue;
    const full = join(startDir, e.name);
    if (e.isDirectory()) {
      walkWorkspaceFiles(full, out, maxFiles, depth + 1);
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export async function executeWorkspaceTool(
  name,
  args = {},
  cwd,
  permission,
  touchedFiles,
  { auditFile = '', onApprovalRequest = null, onEvent = null } = {}
) {
  onEvent?.({ type: 'tool_start', tool: name, args });

  if (name === 'web_search') {
    const res = await webSearch(args.query || '', { maxResults: args.maxResults || 6 });
    onEvent?.({ type: 'tool_end', tool: name, ok: res.ok });
    if (!res.ok) return `web_search failed: ${res.error}`;
    return res.results.map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`).join('\n\n');
  }

  if (name === 'web_fetch') {
    const res = await webFetch(args.url || '', { maxChars: args.maxChars || 16_000 });
    onEvent?.({ type: 'tool_end', tool: name, ok: res.ok });
    if (!res.ok) return `web_fetch failed: ${res.error}`;
    return `URL: ${res.url}\n\n${res.text}`;
  }

  // Evaluate security policy (sensitive paths, workspace boundary, dangerous commands)
  const policy = evaluateToolPolicy({
    permission,
    workspaceRoot: cwd,
    toolName: name,
    args
  });

  if (policy.decision === 'deny') {
    if (auditFile && name === 'run_command') {
      try {
        appendCommandAudit(auditFile, { tool: name, command: args.command, cwd, permission, decision: 'deny', reason: policy.reason });
      } catch {}
    }
    onEvent?.({ type: 'tool_end', tool: name, ok: false, blocked: true });
    return `Security policy blocked ${name}: ${policy.reason}`;
  }

  if (policy.decision === 'ask') {
    if (typeof onApprovalRequest === 'function') {
      const decision = await onApprovalRequest({
        toolName: name,
        permission,
        riskLevel: 'high',
        summary: `${name}: ${String(args.command || args.path || '').slice(0, 140)}`,
        reason: policy.reason,
        args
      });
      if (decision !== 'approved' && decision !== 'allow') {
        if (auditFile && name === 'run_command') {
          try {
            appendCommandAudit(auditFile, { tool: name, command: args.command, cwd, permission, decision, reason: policy.reason });
          } catch {}
        }
        onEvent?.({ type: 'tool_end', tool: name, ok: false, blocked: true });
        return `High-risk operation rejected (${decision}): ${policy.reason}`;
      }
    } else {
      if (auditFile && name === 'run_command') {
        try {
          appendCommandAudit(auditFile, { tool: name, command: args.command, cwd, permission, decision: 'blocked_no_interactive_approver', reason: policy.reason });
        } catch {}
      }
      onEvent?.({ type: 'tool_end', tool: name, ok: false, blocked: true });
      return `Operation requires explicit human approval (${policy.reason}).`;
    }
  }

  const canWrite = permission === 'workspace-write' || permission === 'workspace-exec' || permission === 'full-access';
  const canExec = permission === 'workspace-exec' || permission === 'full-access';

  try {
    if (name === 'list_dir') {
      const dir = resolveSafePath(cwd, args.path || '.');
      if (!existsSync(dir)) return `Not found: ${args.path}`;
      const listing = readdirSync(dir, { withFileTypes: true })
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .join('\n');
      onEvent?.({ type: 'tool_end', tool: name, ok: true });
      return listing;
    }

    if (name === 'find_files') {
      const base = resolveSafePath(cwd, args.path || '.');
      const pat = String(args.pattern || '').trim().toLowerCase();
      const globRe = pat.includes('*')
        ? new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i')
        : null;
      const matches = walkWorkspaceFiles(base)
        .filter((f) => {
          const b = relative(cwd, f).replace(/\\/g, '/');
          return globRe ? globRe.test(b) || globRe.test(f.split(/[\\/]/).pop() || '') : b.toLowerCase().includes(pat);
        })
        .slice(0, 80)
        .map((f) => relative(cwd, f).replace(/\\/g, '/'));
      onEvent?.({ type: 'tool_end', tool: name, ok: true });
      return matches.join('\n') || '(no matching files)';
    }

    if (name === 'search_files') {
      const base = resolveSafePath(cwd, args.path || '.');
      const needle = String(args.query || '');
      if (!needle) return 'query is required';
      const files = existsSync(base) && statSync(base).isFile() ? [base] : walkWorkspaceFiles(base, [], 250);
      const hits = [];
      for (const f of files) {
        if (hits.length >= 60) break;
        try {
          const st = statSync(f);
          if (st.size > 512 * 1024) continue;
          const content = readFileSync(f, 'utf8');
          if (!content.includes(needle)) continue;
          const rel = relative(cwd, f).replace(/\\/g, '/');
          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length && hits.length < 60; i++) {
            if (lines[i].includes(needle)) {
              hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 180)}`);
            }
          }
        } catch {}
      }
      onEvent?.({ type: 'tool_end', tool: name, ok: true });
      return hits.join('\n') || '(no matches)';
    }

    if (name === 'read_file') {
      const file = resolveSafePath(cwd, args.path);
      if (!existsSync(file)) return `Not found: ${args.path}`;
      const raw = readFileSync(file, 'utf8');
      if (args.startLine || args.endLine) {
        const lines = raw.split(/\r?\n/);
        const s = Math.max(1, Number(args.startLine) || 1);
        const e = Math.min(lines.length, Number(args.endLine) || s + 249);
        onEvent?.({ type: 'tool_end', tool: name, ok: true });
        return lines
          .slice(s - 1, e)
          .map((l, idx) => `${s + idx}: ${l}`)
          .join('\n')
          .slice(0, 48_000);
      }
      onEvent?.({ type: 'tool_end', tool: name, ok: true });
      return raw.slice(0, 48_000);
    }

    if (name === 'write_file') {
      if (!canWrite) return 'Permission denied: read-only mode';
      const file = resolveSafePath(cwd, args.path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, String(args.content ?? ''), 'utf8');
      const rel = relative(cwd, file);
      touchedFiles.add(rel);
      onEvent?.({ type: 'tool_end', tool: name, ok: true, path: rel });
      return `Written ${rel}`;
    }

    if (name === 'edit_file') {
      if (!canWrite) return 'Permission denied: read-only mode';
      const file = resolveSafePath(cwd, args.path);
      if (!existsSync(file)) return `Not found: ${args.path}`;
      const existing = readFileSync(file, 'utf8');
      const target = String(args.target ?? '');
      if (!target || !existing.includes(target)) {
        return `Target text not found in ${args.path}`;
      }
      const updated = existing.replace(target, () => String(args.replacement ?? ''));
      writeFileSync(file, updated, 'utf8');
      const rel = relative(cwd, file);
      touchedFiles.add(rel);
      onEvent?.({ type: 'tool_end', tool: name, ok: true, path: rel });
      return `Edited ${rel}`;
    }

    if (name === 'run_command') {
      if (!canExec) return 'Permission denied: workspace-exec required';
      const sh = resolveShellExecution(args.command || '');
      const safeEnv = { ...buildSafeChildEnv({ baseEnv: process.env }) };
      return await new Promise((res) => {
        const child = spawn(sh.file, sh.args, {
          cwd,
          env: safeEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...sh.options
        });
        let out = '';
        child.stdout.on('data', (c) => { out += c; });
        child.stderr.on('data', (c) => { out += c; });
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 30_000);
        timer.unref?.();
        child.on('close', (code) => {
          clearTimeout(timer);
          if (auditFile) {
            try {
              appendCommandAudit(auditFile, {
                tool: 'run_command',
                command: args.command,
                cwd,
                permission,
                decision: 'allow',
                exitCode: code
              });
            } catch {}
          }
          onEvent?.({ type: 'tool_end', tool: name, ok: code === 0 });
          res(`exit=${code}\n${out.slice(0, 16_000)}`);
        });
      });
    }
  } catch (err) {
    onEvent?.({ type: 'tool_end', tool: name, ok: false });
    return `Tool error (${name}): ${err?.message || String(err)}`;
  }

  return `Unknown tool: ${name}`;
}

/**
 * Compact stale historical tool outputs across all 4 protocols so 30-step agent loops never overflow context.
 */
export function compactToolMessages(
  protocol,
  messages,
  { maxTotalChars = 90_000, keepRecent = 6, maxStaleChars = 600 } = {}
) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  if (JSON.stringify(messages).length <= maxTotalChars) return 0;

  const slots = [];
  for (const msg of messages) {
    if (!msg) continue;
    if (protocol === 'openai' && msg.role === 'tool' && typeof msg.content === 'string') {
      slots.push({ get: () => msg.content, set: (v) => { msg.content = v; } });
    } else if (protocol === 'openai-responses' && msg.type === 'function_call_output' && typeof msg.output === 'string') {
      slots.push({ get: () => msg.output, set: (v) => { msg.output = v; } });
    } else if (protocol === 'anthropic' && msg.role === 'user' && Array.isArray(msg.content)) {
      for (const blk of msg.content) {
        if (blk?.type === 'tool_result' && typeof blk.content === 'string') {
          slots.push({ get: () => blk.content, set: (v) => { blk.content = v; } });
        }
      }
    } else if (protocol === 'gemini' && msg.role === 'user' && Array.isArray(msg.parts)) {
      for (const part of msg.parts) {
        if (part?.functionResponse?.response && typeof part.functionResponse.response.result === 'string') {
          slots.push({
            get: () => part.functionResponse.response.result,
            set: (v) => { part.functionResponse.response.result = v; }
          });
        }
      }
    }
  }

  const cutoff = Math.max(0, slots.length - keepRecent);
  let compactedCount = 0;
  for (let i = 0; i < cutoff; i++) {
    const cur = slots[i].get();
    if (cur.length > maxStaleChars + 80) {
      slots[i].set(`${cur.slice(0, maxStaleChars)}\n...[compacted ${cur.length - maxStaleChars} stale chars]...`);
      compactedCount += 1;
    }
  }
  return compactedCount;
}

export function cleanDataImages(images = []) {
  if (!Array.isArray(images) || !images.length) return [];
  const out = [];
  for (const raw of images.slice(0, 4)) {
    const url = typeof raw === 'string' ? raw.trim() : String(raw?.dataUrl || raw?.url || '').trim();
    const m = DATA_IMAGE_RE.exec(url);
    if (!m || url.length > 5_600_000) continue;
    out.push({
      mimeType: m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase(),
      base64: m[2].replace(/\s+/g, ''),
      dataUrl: url
    });
  }
  return out;
}

function isUnsupportedFeatureError(status, errText, kind) {
  if (status !== 400 && status !== 422) return false;
  const txt = String(errText || '');
  if (kind === 'tools') {
    return /tool|function|function_declarations|tool_choice/i.test(txt);
  }
  if (kind === 'images') {
    return /image|vision|multimodal|image_url|input_image|inlineData|content.*string/i.test(txt);
  }
  return false;
}

function mapOpenAiEffort(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (!e || e === 'default') return '';
  if (e === 'none' || e === 'minimal') return 'low';
  if (e === 'xhigh' || e === 'max') return 'high';
  if (['low', 'medium', 'high'].includes(e)) return e;
  return '';
}

function mapAnthropicBudget(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (!e || e === 'default' || e === 'none') return 0;
  if (e === 'minimal' || e === 'low') return 1024;
  if (e === 'medium') return 4096;
  if (e === 'high') return 8192;
  if (e === 'xhigh' || e === 'max') return 16000;
  return 0;
}

function mapGeminiThinkingBudget(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (!e || e === 'default') return null;
  if (e === 'none') return 0;
  if (e === 'minimal' || e === 'low') return 1024;
  if (e === 'medium') return 4096;
  if (e === 'high') return 8192;
  if (e === 'xhigh' || e === 'max') return 24576;
  return null;
}

async function fetchWithEffortFallback({ url, headers, signal, basePayload, extraEffortPayload }) {
  const hasExtra = Boolean(extraEffortPayload && Object.keys(extraEffortPayload).length > 0);
  const resp = await fetchWithSocketRetry(url, {
    method: 'POST',
    signal,
    headers,
    body: JSON.stringify(hasExtra ? { ...basePayload, ...extraEffortPayload } : basePayload)
  });
  if ((resp.status === 400 || resp.status === 422) && hasExtra) {
    const retryResp = await fetchWithSocketRetry(url, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify(basePayload)
    });
    return { resp: retryResp, effortRejected: true };
  }
  return { resp, effortRejected: false };
}

function sanitizeHistoryTurns(history = []) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim())
    .map((h) => ({ role: h.role, content: h.content }));
}

async function runOpenAiLoop({
  provider,
  model,
  prompt,
  images = [],
  systemPrompt,
  cwd,
  permission,
  toolsEnabled,
  allowWeb = true,
  effort = '',
  history = [],
  maxSteps = 30,
  signal,
  toolCtx
}) {
  const touchedFiles = new Set();
  let activeTools = allowedToolsForPermission(permission, toolsEnabled, allowWeb).map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters }
  }));

  let activeImages = cleanDataImages(images);
  const buildUserContent = () =>
    activeImages.length
      ? [
          { type: 'text', text: prompt },
          ...activeImages.map((img) => ({ type: 'image_url', image_url: { url: img.dataUrl } }))
        ]
      : prompt;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...sanitizeHistoryTurns(history),
    { role: 'user', content: buildUserContent() }
  ];

  const url = buildApiUrl(provider.baseUrl, '/v1/chat/completions');
  const headers = {
    'Content-Type': 'application/json',
    ...provider.headers,
    ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {})
  };

  let mappedEffort = mapOpenAiEffort(effort);
  const limit = activeTools.length ? maxSteps : 1;

  for (let step = 0; step < limit; step++) {
    compactToolMessages('openai', messages);
    const basePayload = {
      model,
      messages,
      ...(activeTools.length ? { tools: activeTools } : {})
    };
    let { resp, effortRejected } = await fetchWithEffortFallback({
      url,
      headers,
      signal,
      basePayload,
      extraEffortPayload: mappedEffort ? { reasoning_effort: mappedEffort } : null
    });
    if (effortRejected) mappedEffort = '';

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      if (step === 0 && activeImages.length && isUnsupportedFeatureError(resp.status, errTxt, 'images')) {
        activeImages = [];
        messages[messages.length - 1] = { role: 'user', content: prompt };
        step -= 1;
        continue;
      }
      if (step === 0 && activeTools.length && isUnsupportedFeatureError(resp.status, errTxt, 'tools')) {
        activeTools = [];
        step -= 1;
        continue;
      }
      return { ok: false, error: `HTTP ${resp.status}: ${errTxt.slice(0, 400)}` };
    }

    const data = await resp.json();
    const msg = data?.choices?.[0]?.message;
    if (!msg) return { ok: false, error: 'Empty choices from OpenAI-compatible API' };

    messages.push(msg);
    const reasoning = String(msg.reasoning_content || msg.reasoning || '');
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!calls.length || !activeTools.length) {
      return {
        ok: true,
        text: String(msg.content || '').trim(),
        reasoning,
        touchedFiles: [...touchedFiles],
        usage: data.usage || null
      };
    }

    for (const tc of calls) {
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(tc.function?.arguments || '{}');
      } catch {}
      const out = await executeWorkspaceTool(tc.function?.name, parsedArgs, cwd, permission, touchedFiles, toolCtx);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: String(out) });
    }
  }
  return { ok: false, error: `Exceeded maximum OpenAI tool steps (${maxSteps})`, touchedFiles: [...touchedFiles] };
}

/**
 * Fourth protocol: OpenAI Responses API (`/v1/responses`) for GPT-5 / o3 / Codex-style gateways.
 */
async function runOpenAiResponsesLoop({
  provider,
  model,
  prompt,
  images = [],
  systemPrompt,
  cwd,
  permission,
  toolsEnabled,
  allowWeb = true,
  effort = '',
  history = [],
  maxSteps = 30,
  signal,
  toolCtx
}) {
  const touchedFiles = new Set();
  let activeTools = allowedToolsForPermission(permission, toolsEnabled, allowWeb).map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters
  }));

  let activeImages = cleanDataImages(images);
  const buildUserItem = () => ({
    role: 'user',
    content: activeImages.length
      ? [
          { type: 'input_text', text: prompt },
          ...activeImages.map((img) => ({ type: 'input_image', image_url: img.dataUrl }))
        ]
      : prompt
  });

  const inputItems = [
    ...sanitizeHistoryTurns(history).map((h) => ({ role: h.role, content: h.content })),
    buildUserItem()
  ];

  const url = buildApiUrl(provider.baseUrl, '/v1/responses');
  const headers = {
    'Content-Type': 'application/json',
    ...provider.headers,
    ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {})
  };

  let mappedEffort = mapOpenAiEffort(effort);
  const limit = activeTools.length ? maxSteps : 1;

  for (let step = 0; step < limit; step++) {
    compactToolMessages('openai-responses', inputItems);
    const basePayload = {
      model,
      instructions: systemPrompt,
      input: inputItems,
      ...(activeTools.length ? { tools: activeTools } : {})
    };
    const { resp, effortRejected } = await fetchWithEffortFallback({
      url,
      headers,
      signal,
      basePayload,
      extraEffortPayload: mappedEffort ? { reasoning: { effort: mappedEffort } } : null
    });
    if (effortRejected) mappedEffort = '';

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      if (step === 0 && activeImages.length && isUnsupportedFeatureError(resp.status, errTxt, 'images')) {
        activeImages = [];
        inputItems[inputItems.length - 1] = { role: 'user', content: prompt };
        step -= 1;
        continue;
      }
      if (step === 0 && activeTools.length && isUnsupportedFeatureError(resp.status, errTxt, 'tools')) {
        activeTools = [];
        step -= 1;
        continue;
      }
      return { ok: false, error: `HTTP ${resp.status}: ${errTxt.slice(0, 400)}` };
    }

    const data = await resp.json();
    const outputs = Array.isArray(data?.output) ? data.output : [];
    const fnCalls = outputs.filter((item) => item?.type === 'function_call');

    const textParts = [];
    const reasoningParts = [];
    if (typeof data?.output_text === 'string' && data.output_text) {
      textParts.push(data.output_text);
    } else {
      for (const item of outputs) {
        if (item?.type === 'message' && Array.isArray(item.content)) {
          for (const c of item.content) {
            if ((c?.type === 'output_text' || c?.type === 'text') && c.text) textParts.push(c.text);
          }
        } else if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
          for (const s of item.summary) {
            if (s?.text) reasoningParts.push(s.text);
          }
        }
      }
    }

    if (!fnCalls.length || !activeTools.length) {
      return {
        ok: true,
        text: textParts.join('\n').trim(),
        reasoning: reasoningParts.join('\n').trim(),
        touchedFiles: [...touchedFiles],
        usage: data?.usage || null
      };
    }

    for (const item of outputs) {
      if (item?.type === 'function_call' || item?.type === 'message') {
        inputItems.push(item);
      }
    }

    for (const fc of fnCalls) {
      let parsedArgs = {};
      try {
        parsedArgs = typeof fc.arguments === 'string' ? JSON.parse(fc.arguments || '{}') : (fc.arguments || {});
      } catch {}
      const out = await executeWorkspaceTool(fc.name, parsedArgs, cwd, permission, touchedFiles, toolCtx);
      inputItems.push({
        type: 'function_call_output',
        call_id: fc.call_id || fc.id,
        output: String(out)
      });
    }
  }
  return { ok: false, error: `Exceeded maximum OpenAI Responses tool steps (${maxSteps})`, touchedFiles: [...touchedFiles] };
}

async function runAnthropicLoop({
  provider,
  model,
  prompt,
  images = [],
  systemPrompt,
  cwd,
  permission,
  toolsEnabled,
  allowWeb = true,
  effort = '',
  history = [],
  maxSteps = 30,
  signal,
  toolCtx
}) {
  const touchedFiles = new Set();
  let activeTools = allowedToolsForPermission(permission, toolsEnabled, allowWeb).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters
  }));

  let activeImages = cleanDataImages(images);
  const buildUserContent = () =>
    activeImages.length
      ? [
          ...activeImages.map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.base64 }
          })),
          { type: 'text', text: prompt }
        ]
      : prompt;

  const messages = [...sanitizeHistoryTurns(history), { role: 'user', content: buildUserContent() }];
  const url = buildApiUrl(provider.baseUrl, '/v1/messages');
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...provider.headers,
    ...(provider.apiKey ? { 'x-api-key': provider.apiKey } : {})
  };

  let budget = mapAnthropicBudget(effort);
  const limit = activeTools.length ? maxSteps : 1;

  for (let step = 0; step < limit; step++) {
    compactToolMessages('anthropic', messages);
    const basePayload = {
      model,
      max_tokens: 4096,
      system: systemPrompt,
      messages,
      ...(activeTools.length ? { tools: activeTools } : {})
    };
    const extraEffortPayload =
      budget > 0
        ? {
            max_tokens: budget + 4096,
            thinking: { type: 'enabled', budget_tokens: budget }
          }
        : null;
    const { resp, effortRejected } = await fetchWithEffortFallback({
      url,
      headers,
      signal,
      basePayload,
      extraEffortPayload
    });
    if (effortRejected) budget = 0;

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      if (step === 0 && activeImages.length && isUnsupportedFeatureError(resp.status, errTxt, 'images')) {
        activeImages = [];
        messages[messages.length - 1] = { role: 'user', content: prompt };
        step -= 1;
        continue;
      }
      if (step === 0 && activeTools.length && isUnsupportedFeatureError(resp.status, errTxt, 'tools')) {
        activeTools = [];
        step -= 1;
        continue;
      }
      return { ok: false, error: `HTTP ${resp.status}: ${errTxt.slice(0, 400)}` };
    }

    const data = await resp.json();
    const contentBlocks = Array.isArray(data?.content) ? data.content : [];
    const toolUses = contentBlocks.filter((b) => b.type === 'tool_use');
    const reasoning = contentBlocks
      .filter((b) => b.type === 'thinking' && b.thinking)
      .map((b) => b.thinking)
      .join('\n')
      .trim();

    if (!toolUses.length || !activeTools.length) {
      const text = contentBlocks
        .filter((b) => b.type === 'text' && b.text)
        .map((b) => b.text)
        .join('\n')
        .trim();
      return { ok: true, text, reasoning, touchedFiles: [...touchedFiles], usage: data.usage || null };
    }

    messages.push({ role: 'assistant', content: contentBlocks });
    const toolResults = [];
    for (const tu of toolUses) {
      const out = await executeWorkspaceTool(tu.name, tu.input || {}, cwd, permission, touchedFiles, toolCtx);
      toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: String(out) });
    }
    messages.push({ role: 'user', content: toolResults });
  }
  return { ok: false, error: `Exceeded maximum Anthropic tool steps (${maxSteps})`, touchedFiles: [...touchedFiles] };
}

async function runGeminiLoop({
  provider,
  model,
  prompt,
  images = [],
  systemPrompt,
  cwd,
  permission,
  toolsEnabled,
  allowWeb = true,
  effort = '',
  history = [],
  maxSteps = 30,
  signal,
  toolCtx
}) {
  const touchedFiles = new Set();
  const tools = allowedToolsForPermission(permission, toolsEnabled, allowWeb);
  const sep = provider.baseUrl.includes('?') ? '&' : '?';
  const url = `${buildApiUrl(provider.baseUrl, `/v1beta/models/${encodeURIComponent(model)}:generateContent`)}${
    provider.apiKey ? `${sep}key=${encodeURIComponent(provider.apiKey)}` : ''
  }`;
  const headers = { 'Content-Type': 'application/json', ...provider.headers };

  let activeImages = cleanDataImages(images);
  const buildUserParts = () => [
    ...activeImages.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.base64 } })),
    { text: prompt }
  ];

  const contents = [
    ...sanitizeHistoryTurns(history).map((h) => ({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: h.content }]
    })),
    { role: 'user', parts: buildUserParts() }
  ];
  let functionDeclarations = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters
  }));

  let thinkingBudget = mapGeminiThinkingBudget(effort);
  const limit = functionDeclarations.length ? maxSteps : 1;

  for (let step = 0; step < limit; step++) {
    compactToolMessages('gemini', contents);
    const basePayload = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      ...(functionDeclarations.length ? { tools: [{ functionDeclarations }] } : {})
    };
    const extraEffortPayload =
      thinkingBudget !== null
        ? { generationConfig: { thinkingConfig: { thinkingBudget } } }
        : null;
    const { resp, effortRejected } = await fetchWithEffortFallback({
      url,
      headers,
      signal,
      basePayload,
      extraEffortPayload
    });
    if (effortRejected) thinkingBudget = null;

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      if (step === 0 && activeImages.length && isUnsupportedFeatureError(resp.status, errTxt, 'images')) {
        activeImages = [];
        contents[contents.length - 1] = { role: 'user', parts: [{ text: prompt }] };
        step -= 1;
        continue;
      }
      if (step === 0 && functionDeclarations.length && isUnsupportedFeatureError(resp.status, errTxt, 'tools')) {
        functionDeclarations = [];
        step -= 1;
        continue;
      }
      return { ok: false, error: `HTTP ${resp.status}: ${errTxt.slice(0, 400)}` };
    }

    const data = await resp.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const fnCalls = parts.filter((p) => p.functionCall);
    const reasoning = parts
      .filter((p) => p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .trim();

    if (!fnCalls.length || !functionDeclarations.length) {
      const text = parts
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      return { ok: true, text, reasoning, touchedFiles: [...touchedFiles], usage: data.usageMetadata || null };
    }

    contents.push({ role: 'model', parts });
    const respParts = [];
    for (const part of fnCalls) {
      const fc = part.functionCall;
      const out = await executeWorkspaceTool(fc.name, fc.args || {}, cwd, permission, touchedFiles, toolCtx);
      respParts.push({ functionResponse: { name: fc.name, response: { result: String(out) } } });
    }
    contents.push({ role: 'user', parts: respParts });
  }
  return { ok: false, error: `Exceeded maximum Gemini tool steps (${maxSteps})`, touchedFiles: [...touchedFiles] };
}

export async function runCustomApiTask({
  providerConfig,
  prompt,
  images = [],
  cwd = process.cwd(),
  model = '',
  effort = '',
  sessionId = '',
  history = [],
  systemPrompt = '',
  permission = 'workspace-write',
  toolsEnabled = true,
  allowWeb = true,
  maxSteps = 30,
  timeoutMs = 120_000,
  signal: externalSignal = null,
  settings = {},
  auditFile = '',
  onApprovalRequest = null,
  onEvent = null
}) {
  const provider = normalizeCustomProvider(providerConfig);
  if (provider.enabled === false) {
    return {
      ok: false,
      provider: provider.id,
      blocked: true,
      error: `厂商 '${provider.name}' 当前已关闭，请在 Fleet 面板启用后再调用。`
    };
  }
  if (!provider.baseUrl) {
    return { ok: false, provider: provider.id, error: `厂商 '${provider.name}' 尚未配置 Base URL。` };
  }
  const actualModel = model && model !== 'default' ? model : (provider.defaultModel || provider.models[0]);
  if (!actualModel) {
    return { ok: false, provider: provider.id, error: `厂商 '${provider.name}' 尚未配置可用模型名。` };
  }

  const effectiveEffort =
    effort && effort !== 'default'
      ? String(effort).trim().toLowerCase()
      : provider.defaultEffort && provider.defaultEffort !== 'default'
        ? provider.defaultEffort
        : '';

  const sys = systemPrompt || `You are a focused engineering executor operating inside ${cwd}. Be concise and accurate.`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`API request timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();

  const combinedSignal =
    externalSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal;

  const redactCtx = {
    ...settings,
    customProviders: [...(Array.isArray(settings?.customProviders) ? settings.customProviders : []), provider]
  };
  const toolCtx = { auditFile, onApprovalRequest, onEvent };

  const startedAt = Date.now();
  try {
    let out;
    const loopArgs = {
      provider,
      model: actualModel,
      prompt,
      images,
      systemPrompt: sys,
      cwd,
      permission,
      toolsEnabled,
      allowWeb,
      effort: effectiveEffort,
      history,
      maxSteps,
      signal: combinedSignal,
      toolCtx
    };

    if (provider.protocol === 'anthropic') {
      out = await runAnthropicLoop(loopArgs);
    } else if (provider.protocol === 'gemini') {
      out = await runGeminiLoop(loopArgs);
    } else if (provider.protocol === 'openai-responses') {
      out = await runOpenAiResponsesLoop(loopArgs);
    } else {
      out = await runOpenAiLoop(loopArgs);
    }

    return {
      ok: Boolean(out.ok),
      provider: provider.id,
      providerName: provider.name,
      protocol: provider.protocol,
      modelId: actualModel,
      modelName: `${provider.name} · ${actualModel}`,
      effort: effectiveEffort || 'default',
      sessionId: sessionId || `api-${provider.id}-slot`,
      text: out.text || '',
      reasoning: out.reasoning || '',
      reasoningChars: (out.reasoning || '').length,
      touchedFiles: out.touchedFiles || [],
      usage: out.usage || null,
      durationMs: Date.now() - startedAt,
      error: out.ok ? '' : redactSecrets(out.error || 'Unknown API error', redactCtx)
    };
  } catch (err) {
    return {
      ok: false,
      provider: provider.id,
      modelId: actualModel,
      durationMs: Date.now() - startedAt,
      error: redactSecrets(err?.message || String(err), redactCtx)
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function testCustomProvider(providerInput, modelOverride = '') {
  const provider = normalizeCustomProvider(providerInput);
  const res = await runCustomApiTask({
    providerConfig: { ...provider, enabled: true },
    model: modelOverride || provider.defaultModel || provider.models[0],
    prompt: 'Reply with OK only.',
    systemPrompt: 'You are a connectivity probe. Reply with OK.',
    toolsEnabled: false,
    timeoutMs: 20_000
  });
  return {
    ok: res.ok,
    latencyMs: res.durationMs,
    model: res.modelId,
    sample: (res.text || '').slice(0, 120),
    error: res.error || ''
  };
}
