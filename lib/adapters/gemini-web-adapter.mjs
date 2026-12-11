/**
 * Fleet Gemini Web adapter (v1.2.0).
 *
 * Drives the Fleet Gemini Web bridge — a signed-in Gemini Web tab plus the buildless MV3
 * extension — through the same local tool executor the custom API adapter uses, so a
 * zero-API-cost web model can read/write the workspace under `security-policy.mjs`.
 *
 * Protocol shape: the web model never touches the filesystem. It emits one ```fleet-action
 * block per turn (max 4 actions), Fleet executes it locally and returns a compact structured
 * receipt as the next prompt of the very same Gemini Web conversation (ReAct loop).
 *
 * Compliance: Google sign-in / CAPTCHA is never clicked, solved or bypassed. An
 * `authRequired` result is surfaced verbatim and never retried.
 *
 * Pure Node.js built-ins only (zero external dependencies).
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const MAX_INLINE_IMAGE_CHARS = 16 * 1024 * 1024;

import {
  DEFAULT_BRIDGE_PORT,
  controlGeminiWebBridge,
  ensureBridgeToken,
  ensureGeminiWebDaemon,
  loopbackRequest,
  probeGeminiWebBridge,
  resolveGeminiWebDirs
} from '../gemini-web-bridge.mjs';
import { redactSecrets } from '../health-ledger.mjs';
import { resolveFleetPaths } from '../paths.mjs';
import {
  buildWebToolSystemInstruction,
  formatStructuredReceipt,
  parseFleetActionBlocks,
  FLEET_DONE_MARKER
} from '../receipt-formatter.mjs';
import { allowedToolsForPermission, executeWorkspaceTool } from './custom-api-adapter.mjs';

export const GEMINI_WEB_MODELS = [
  { id: 'pro', name: 'Gemini Web Pro', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
  { id: 'flash', name: 'Gemini Web Flash', efforts: ['low', 'medium', 'high'], default_effort: 'low' },
  { id: 'task', name: 'Gemini Web Task', efforts: ['medium', 'high'], default_effort: 'high' },
  { id: 'search', name: 'Gemini Web Search (/web)', efforts: ['low', 'medium', 'high'], default_effort: 'medium' }
];

const MODEL_BY_ID = new Map(GEMINI_WEB_MODELS.map((entry) => [entry.id, entry]));

const NOT_READY_ERROR =
  'Gemini Web 桥接未就绪（守护进程未启动或浏览器扩展未连接）。请在右侧 Fleet 控制台点击「启动引擎 & 浏览器」并登录 Google 账号，或执行 fleet gweb start。';

function buildNotReadyError(probe) {
  if (!probe?.running) {
    return NOT_READY_ERROR;
  }
  const bKind = String(probe?.browserInfo?.kind || '').toLowerCase();
  const flagBlocked = probe?.browserInfo?.supportsLoadExtensionFlag === false || bKind === 'chrome';
  if (flagBlocked) {
    const extDir = probe?.runtimeExtDir || '<plugin_data>/fleet/gemini-web/extension';
    return [
      'Gemini Web 桥接未就绪（守护进程已运行，但 Google Chrome 137+ 官方屏蔽了命令行自动挂载扩展，桥接扩展尚未加载）。',
      '解决方式（二选一）：',
      '①【推荐·免手动配置】在右侧 Fleet 控制台「舰队与路由」将浏览器偏好改为「自动 (优先 Edge)」后点击「启动引擎 & 浏览器」，Edge 会自动挂载扩展；',
      `②【继续使用 Chrome】在已打开的 Chrome 地址栏输入 chrome://extensions -> 开启右上角「开发者模式」-> 点击「加载已解压的扩展程序」选择目录：${extDir}（仅首次需加载一次，后续永久生效）。`
    ].join('');
  }
  return NOT_READY_ERROR;
}

const AUTH_REQUIRED_ERROR =
  'Google 账号未登录：请在 Fleet 专用浏览器窗口手动完成登录后重试（Fleet 绝不会点击、破解或绕过 Google 登录与验证码）。';

const QUOTA_LIMIT_RE = /(\b429\b|quota|rate[ _-]?limit|usage limit|limit reached|too many requests|额度|上限)/i;

const TOOL_FAILURE_PREFIX_RE =
  /^(Security policy blocked|High-risk operation rejected|Operation requires explicit human approval|Permission denied|Target text not found|Not found:|Tool error|Unknown tool|query is required)/;

const HANDOFF_SUMMARY_PROMPT = [
  '请为接下来的新会话生成一份紧凑交接摘要（简体中文，硬性上限 600 字）：',
  '1) 当前任务目标与验收标准；2) 已确认的路径、命令与关键事实；3) 待办事项与已知风险。',
  '只输出摘要正文；不要调用任何工具，也不要输出 fleet-action 代码块。'
].join('\n');

/**
 * Map any Fleet model reference onto a Gemini Web model id (`pro` / `flash` / `task` / `search`).
 * Accepts `default`, `gemini-web-pro`, `gemini_web::flash`, `gweb-task`, `web`, ...
 */
export function normalizeWebModel(raw) {
  let key = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!key || key === 'default') return 'pro';
  if (key.includes('::')) key = key.slice(key.lastIndexOf('::') + 2).trim();
  key = key
    .replace(/^gemini[-_]?web[-_]?/, '')
    .replace(/^gweb[-_]?/, '')
    .trim();
  if (MODEL_BY_ID.has(key)) return key;
  if (/search|^web$/.test(key)) return 'search';
  if (/flash|lite/.test(key)) return 'flash';
  if (/task|agent/.test(key)) return 'task';
  return 'pro';
}

/** Clamp an effort token onto the efforts the selected web model actually accepts. */
export function normalizeWebEffort(raw, modelDef) {
  const allowed =
    Array.isArray(modelDef?.efforts) && modelDef.efforts.length ? modelDef.efforts : ['low', 'medium', 'high'];
  const key = String(raw == null ? '' : raw).trim().toLowerCase();
  const alias = {
    default: '',
    none: 'low',
    minimal: 'low',
    low: 'low',
    medium: 'medium',
    mid: 'medium',
    '中': 'medium',
    high: 'high',
    xhigh: 'high',
    max: 'high',
    ultra: 'high'
  };
  let mapped = Object.prototype.hasOwnProperty.call(alias, key) ? alias[key] : '';
  if (!mapped && allowed.includes(key)) mapped = key;
  if (!allowed.includes(mapped)) mapped = String(modelDef?.default_effort || '');
  if (!allowed.includes(mapped)) mapped = allowed[0] || 'high';
  return mapped;
}

function truncateText(text, limit) {
  const value = String(text == null ? '' : text);
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 18))}\n...[truncated]`;
}

function stripDoneMarker(text) {
  return String(text == null ? '' : text)
    .split(FLEET_DONE_MARKER)
    .join('')
    .trim()
    .replace(/^(?:#{1,6}\s+)?(?:Gemini\s+said|Gemini\s*(?:回答道|回答说|回答|说))\s*:?\s*\n+/i, '')
    .trim();
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function normalizeImageUrls(images = []) {
  const out = [];
  for (const raw of Array.isArray(images) ? images : []) {
    const value = typeof raw === 'string' ? raw.trim() : String(raw?.dataUrl || raw?.url || '').trim();
    if (!value || value.length > MAX_INLINE_IMAGE_CHARS) continue;
    if (!SAFE_DATA_IMAGE_RE.test(value)) continue;
    out.push(value);
    if (out.length >= 4) break;
  }
  return out;
}

function buildHistoryContext(history = [], { maxTurns = 6, maxCharsPerTurn = 700 } = {}) {
  if (!Array.isArray(history)) return '';
  const turns = history
    .filter(
      (h) =>
        h &&
        (h.role === 'user' || h.role === 'assistant' || h.role === 'model') &&
        typeof h.content === 'string' &&
        h.content.trim()
    )
    .slice(-maxTurns);
  if (!turns.length) return '';
  const lines = turns.map((h) => {
    const label = h.role === 'user' ? 'User' : 'Assistant';
    return `${label}: ${truncateText(h.content.trim(), maxCharsPerTurn)}`;
  });
  return ['## Prior Conversation (compressed)', ...lines].join('\n');
}

function isToolOutputOk(output, { exitCode = null } = {}) {
  if (exitCode !== null && exitCode !== undefined && Number(exitCode) !== 0) return false;
  return !TOOL_FAILURE_PREFIX_RE.test(String(output || '').trim());
}

/** Short async `git diff --stat` for the receipt; empty string when the workspace is not a repo. */
async function readGitDiffStat(cwd) {
  const dir = String(cwd || '');
  if (!dir || !existsSync(join(dir, '.git'))) return '';
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--stat'], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 1024 * 1024
    });
    return truncateText(String(stdout || '').trim(), 600);
  } catch {
    return '';
  }
}

function resolveTurnToken({ source, paths, cfg }) {
  const configured = String(cfg?.token || '').trim();
  if (source === 'external') return String(cfg?.externalBridgeToken || configured || '').trim();
  if (configured) return configured;
  return ensureBridgeToken(resolveGeminiWebDirs(paths));
}

/**
 * Probe the Gemini Web bridge for the Fleet inventory / console.
 * `available` means: daemon answering, extension connected and not sitting on the login page.
 */
export async function checkGeminiWebHealth({ paths, settings = {} } = {}) {
  const probe = await probeGeminiWebBridge({ paths: paths || resolveFleetPaths(), settings });
  return {
    available: Boolean(probe.running && probe.extensionConnected && probe.authState !== 'login_required'),
    running: probe.running,
    source: probe.source,
    baseUrl: probe.baseUrl,
    port: probe.port,
    extensionConnected: probe.extensionConnected,
    editorReady: probe.editorReady,
    authState: probe.authState,
    activeModel: probe.activeModel,
    thinkingLevel: probe.thinkingLevel,
    quotaBanner: probe.quotaBanner,
    sessionMetrics: probe.sessionMetrics,
    runtimeExtDir: probe.runtimeExtDir,
    browserInfo: probe.browserInfo,
    models: GEMINI_WEB_MODELS
  };
}

/**
 * Run one prompt through Gemini Web with the local tool receipt loop.
 *
 * @param {object} options
 * @returns {Promise<object>} `{ ok, provider:'gemini_web', modelId, text, reasoning, touchedFiles, ... }`
 */
export async function runGeminiWebTask({
  prompt,
  images = [],
  cwd = process.cwd(),
  model = 'pro',
  effort = 'high',
  permission = 'workspace-write',
  sessionId = '',
  history = [],
  timeoutMs = 300_000,
  toolsEnabled = true,
  allowWeb = true,
  systemPrompt = '',
  settings = {},
  paths = null,
  auditFile = '',
  signal = null,
  onApprovalRequest = null,
  onEvent = null
} = {}) {
  const startedAt = Date.now();
  const effectivePaths = paths || resolveFleetPaths();
  const gwebCfg = settings?.providers?.gemini_web || {};
  const normModel = normalizeWebModel(model);
  const modelDef = MODEL_BY_ID.get(normModel) || GEMINI_WEB_MODELS[0];
  const normEffort = normalizeWebEffort(effort, modelDef);
  const searchModel = normModel === 'search';
  const webMode = searchModel ? 'search' : normModel === 'task' ? 'task' : 'chat';
  const base = { provider: 'gemini_web', modelId: normModel, modelName: modelDef.name };

  if (gwebCfg.enabled === false) {
    return {
      ...base,
      ok: false,
      blocked: true,
      error: 'Gemini 网页端桥接已在 Fleet 控制台关闭（providers.gemini_web.enabled=false）。'
    };
  }
  if (signal?.aborted) {
    return { ...base, ok: false, aborted: true, error: 'aborted', durationMs: 0 };
  }

  let probe = await probeGeminiWebBridge({ paths: effectivePaths, settings });
  if (!probe.running && gwebCfg.autoStartDaemon) {
    await ensureGeminiWebDaemon({ paths: effectivePaths, settings, launchBrowser: false });
    probe = await probeGeminiWebBridge({ paths: effectivePaths, settings });
  }
  if (
    probe.running &&
    !probe.extensionConnected &&
    probe.source === 'builtin' &&
    Number(probe.browserInfo?.pid) > 0 &&
    String(probe.browserInfo?.kind || '').toLowerCase() !== 'chrome'
  ) {
    try {
      await controlGeminiWebBridge({
        paths: effectivePaths,
        settings,
        action: 'launch_browser',
        payload: { hidden: Boolean(probe.browserInfo?.hidden), forceRestart: true }
      });
      const healDeadline = Date.now() + 5500;
      while (Date.now() < healDeadline && !signal?.aborted) {
        await new Promise((r) => setTimeout(r, 350));
        probe = await probeGeminiWebBridge({ paths: effectivePaths, settings });
        if (probe.extensionConnected) break;
      }
    } catch {
      // fall through to buildNotReadyError if auto-heal could not reconnect
    }
  }
  if (!probe.running || !probe.extensionConnected) {
    return {
      ...base,
      ok: false,
      running: Boolean(probe.running),
      extensionConnected: Boolean(probe.extensionConnected),
      error: buildNotReadyError(probe),
      durationMs: Date.now() - startedAt
    };
  }
  if (probe.authState === 'login_required') {
    return { ...base, ok: false, authRequired: true, error: AUTH_REQUIRED_ERROR, durationMs: Date.now() - startedAt };
  }

  const source = probe.source === 'external' ? 'external' : 'builtin';
  const baseUrl = probe.baseUrl || `http://127.0.0.1:${probe.port || DEFAULT_BRIDGE_PORT}`;
  const token = resolveTurnToken({ source, paths: effectivePaths, cfg: gwebCfg });
  const baseSystemPrompt = String(systemPrompt || '').trim();

  const sendBridgeTurn = async ({ text, turnImages = [], newChat = false, turnTimeoutMs = timeoutMs } = {}) => {
    const effectiveTimeout = Math.max(5000, Number(turnTimeoutMs) || 300000);
    if (signal?.aborted) return { ok: false, aborted: true, error: 'aborted' };

    if (source === 'external') {
      const imageUrls = normalizeImageUrls(turnImages);
      const userContent = imageUrls.length
        ? [
            { type: 'text', text: String(text) },
            ...imageUrls.map((url) => ({ type: 'image_url', image_url: { url } }))
          ]
        : String(text);
      const res = await loopbackRequest({
        url: baseUrl,
        path: '/v1/chat/completions',
        method: 'POST',
        token,
        timeoutMs: effectiveTimeout,
        signal,
        body: {
          model: 'gemini-web',
          stream: false,
          messages: [
            ...(baseSystemPrompt ? [{ role: 'system', content: baseSystemPrompt }] : []),
            { role: 'user', content: userContent }
          ]
        }
      });
      const json = res.json && typeof res.json === 'object' ? res.json : null;
      if (!res.ok || !json) {
        const detail = String(
          json?.error?.message || json?.error || res.error || res.body || `HTTP ${res.status || 0}`
        ).slice(0, 400);
        const merged = `Gemini Web external bridge (${baseUrl}) 调用失败: ${detail}`;
        const authHint = /login_required|sign[ -]?in required/i.test(merged);
        return {
          ok: false,
          authRequired: authHint || (/\b(401|403)\b/.test(merged) && /auth|login|token/i.test(merged)),
          quotaLimited: QUOTA_LIMIT_RE.test(merged),
          error: merged
        };
      }
      const message = json?.choices?.[0]?.message || {};
      return {
        ok: true,
        answer: extractMessageText(message.content),
        thoughts: String(message.reasoning_content || message.reasoning || ''),
        activeModel: String(json.model || 'gemini-web'),
        thinkingLevel: '',
        quotaLimited: Boolean(json.quotaLimited),
        quotaBanner: String(json.quotaBanner || ''),
        sessionMetrics: json.sessionMetrics || null
      };
    }

    const res = await loopbackRequest({
      url: baseUrl,
      path: '/api/chat',
      method: 'POST',
      token,
      timeoutMs: effectiveTimeout + 5000,
      signal,
      body: {
        prompt: String(text),
        images: normalizeImageUrls(turnImages),
        model: modelDef.id,
        effort: normEffort,
        mode: webMode,
        newChat: Boolean(newChat),
        timeoutMs: effectiveTimeout
      }
    });
    const json = res.json && typeof res.json === 'object' ? res.json : {};

    if (json.authRequired === true) {
      return {
        ok: false,
        authRequired: true,
        error: String(json.error || 'Google sign-in is required in the Gemini Web browser window')
      };
    }
    if (json.ok === false) {
      const detail = String(json.error || `Gemini Web bridge HTTP ${res.status || 0}`).slice(0, 400);
      return {
        ok: false,
        quotaLimited: Boolean(json.quotaLimited) || QUOTA_LIMIT_RE.test(detail),
        quotaBanner: String(json.quotaBanner || ''),
        error: detail
      };
    }
    if (!res.ok) {
      const detail = String(json.error || res.body || res.error || '').slice(0, 400);
      const merged = `Gemini Web bridge HTTP ${res.status || 0}: ${detail}`;
      return { ok: false, quotaLimited: res.status === 429 || QUOTA_LIMIT_RE.test(merged), error: merged };
    }
    return {
      ok: true,
      answer: String(json.answer ?? ''),
      thoughts: String(json.thoughts ?? ''),
      activeModel: String(json.activeModel || ''),
      thinkingLevel: String(json.thinkingLevel || ''),
      quotaLimited: Boolean(json.quotaLimited),
      quotaBanner: String(json.quotaBanner || ''),
      sessionMetrics: json.sessionMetrics || null
    };
  };

  // ---- context growth guard: summarize the old web session, then continue in a fresh chat ----
  const metrics = probe.sessionMetrics || null;
  const turnThreshold = Number(gwebCfg.maxTurnsBeforeHandoff) || 28;
  const charsThreshold = Number(gwebCfg.maxCharsBeforeHandoff) || 180_000;
  const needsHandoff = Boolean(
    !searchModel &&
      gwebCfg.autoHandoff !== false &&
      source === 'builtin' &&
      metrics &&
      (Number(metrics.turnCount) >= turnThreshold || Number(metrics.estimatedChars) >= charsThreshold)
  );

  let handoffPrefix = '';
  let startNewChat = false;
  if (needsHandoff) {
    const summaryRes = await sendBridgeTurn({
      text: HANDOFF_SUMMARY_PROMPT,
      turnImages: [],
      newChat: false,
      turnTimeoutMs: 90_000
    });
    if (summaryRes.ok) {
      const cleanedSummary = redactSecrets(
        parseFleetActionBlocks(stripDoneMarker(summaryRes.answer)).cleanText,
        settings
      );
      const summary = truncateText(cleanedSummary, 2400).trim();
      if (summary) {
        handoffPrefix = `[Previous Web Session Handoff (reference context only)]\n${summary}\n\n`;
        startNewChat = true;
      }
    }
    onEvent?.({ type: 'session_handoff', turnCount: Number(metrics.turnCount) || 0 });
  }

  // ---- first turn prompt: tool protocol + system prompt + compressed history + user prompt ----
  const allowLocalTools = Boolean(toolsEnabled) && !searchModel;
  const allowedSpecs = allowLocalTools ? allowedToolsForPermission(permission, true, allowWeb) : [];
  const allowedNames = new Set(allowedSpecs.map((spec) => spec.name));

  const sections = [];
  if (allowedSpecs.length) {
    sections.push(buildWebToolSystemInstruction({ permission, allowedTools: allowedSpecs.map((spec) => spec.name) }));
  }
  if (baseSystemPrompt) sections.push(baseSystemPrompt);
  const historyBlock = redactSecrets(buildHistoryContext(history), settings);
  if (historyBlock) sections.push(historyBlock);
  sections.push(redactSecrets(String(prompt ?? ''), settings));

  let composed = sections.filter(Boolean).join('\n\n');
  if (searchModel && !/^\/web(\s|$)/i.test(composed)) composed = `/web ${composed}`;

  const maxSteps = Math.max(1, Number(gwebCfg.maxToolSteps) || 8);
  const touchedFiles = new Set();
  const commandsRun = [];
  let thoughts = '';
  let gitDiffStat = '';
  let lastMetrics = metrics;
  let turnPrompt = searchModel ? composed : `${handoffPrefix}${composed}`;

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) {
      return {
        ...base,
        ok: false,
        aborted: true,
        error: 'aborted',
        touchedFiles: [...touchedFiles],
        durationMs: Date.now() - startedAt
      };
    }

    const stepStartedAt = Date.now();
    const res = await sendBridgeTurn({
      text: turnPrompt,
      turnImages: step === 0 ? images : [],
      newChat: step === 0 ? startNewChat : false,
      turnTimeoutMs: timeoutMs
    });

    if (res.sessionMetrics) lastMetrics = res.sessionMetrics;
    if (res.thoughts) thoughts = thoughts ? `${thoughts}\n${res.thoughts}` : res.thoughts;

    if (!res.ok) {
      if (res.authRequired) {
        return {
          ...base,
          ok: false,
          authRequired: true,
          error: redactSecrets(res.error || 'Google sign-in required', settings),
          durationMs: Date.now() - startedAt
        };
      }
      if (res.quotaLimited || QUOTA_LIMIT_RE.test(String(res.error || ''))) {
        const reason = res.quotaBanner || res.error || 'rate limited';
        return {
          ...base,
          ok: false,
          quotaLimited: true,
          error: `429 Gemini Web quota limit reached: ${reason}`,
          durationMs: Date.now() - startedAt
        };
      }
      return {
        ...base,
        ok: false,
        error: redactSecrets(res.error || 'Gemini Web turn failed', settings),
        durationMs: Date.now() - startedAt
      };
    }

    const parsed = parseFleetActionBlocks(res.answer);
    if (!parsed.actions.length || !allowLocalTools) {
      const text = stripDoneMarker(parsed.cleanText);
      const reasoning = thoughts.trim();
      return {
        ...base,
        ok: true,
        effort: normEffort,
        sessionId: sessionId || `gweb-${source}-${randomUUID().slice(0, 8)}`,
        text,
        reasoning,
        reasoningChars: reasoning.length,
        touchedFiles: [...touchedFiles],
        commandsRun,
        source,
        sessionMetrics: lastMetrics,
        durationMs: Date.now() - startedAt
      };
    }

    const toolResults = [];
    for (const action of parsed.actions.slice(0, 4)) {
      const toolName = String(action.tool || '').trim();
      if (!allowedNames.has(toolName)) {
        toolResults.push({
          tool: toolName || 'unknown',
          ok: false,
          error: `Tool "${toolName}" is not allowed under permission "${permission}".`
        });
        continue;
      }
      const args = action.args && typeof action.args === 'object' && !Array.isArray(action.args) ? action.args : {};
      const output = await executeWorkspaceTool(toolName, args, cwd, permission, touchedFiles, {
        auditFile,
        onApprovalRequest,
        onEvent
      });

      if (toolName === 'run_command') {
        const exitMatch = /^Command finished \(exit=(-?\d+|null)\)/m.exec(String(output || ''));
        const exitCode = exitMatch && exitMatch[1] !== 'null' ? Number(exitMatch[1]) : null;
        const safeCmd = redactSecrets(String(args.command || ''), settings);
        const safeOut = redactSecrets(String(output || ''), settings);
        commandsRun.push({ command: safeCmd, exitCode: exitCode == null ? '?' : exitCode });
        toolResults.push({ tool: toolName, ok: isToolOutputOk(output, { exitCode }), output: safeOut, exitCode });
        continue;
      }
      const safeOut = redactSecrets(String(output || ''), settings);
      toolResults.push({ tool: toolName, ok: isToolOutputOk(output), output: safeOut });
    }
    for (const extra of parsed.actions.slice(4)) {
      toolResults.push({
        tool: String(extra?.tool || 'unknown'),
        ok: false,
        error: 'Skipped: max 4 actions per turn; re-issue on next turn if still needed.'
      });
    }

    gitDiffStat = redactSecrets((await readGitDiffStat(cwd)) || gitDiffStat, settings);

    turnPrompt = formatStructuredReceipt({
      step: step + 1,
      maxSteps,
      durationMs: Date.now() - stepStartedAt,
      status: toolResults.every((item) => item.ok) ? 'ok' : 'partial',
      toolResults,
      touchedFiles: [...touchedFiles],
      commandsRun,
      gitDiffStat,
      maxChars: 6000
    });
  }

  return {
    ...base,
    ok: false,
    effort: normEffort,
    error: `Exceeded maximum Gemini Web tool steps (${maxSteps})`,
    touchedFiles: [...touchedFiles],
    commandsRun,
    durationMs: Date.now() - startedAt
  };
}
