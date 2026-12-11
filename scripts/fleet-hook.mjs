#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMergedCustomProviders } from '../lib/adapters/index.mjs';
import { BlackboardDB } from '../lib/blackboard-db.mjs';
import { MemoryNest } from '../lib/memory-nest.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { EFFORT_LABELS, ensureInitializedSettings } from '../lib/settings.mjs';

const BLOCKED_WHEN_DISABLED = new Set([
  'fleet_dispatch_task',
  'fleet_run_dag',
  'fleet_parallel_review',
  'fleet_render_doc',
  'fleet_ask_model'
]);

function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function readCoolingModelsSafe(paths) {
  if (!existsSync(paths.sqlitePath)) return [];
  let db = null;
  try {
    db = new BlackboardDB(paths);
    const map = db.getModelHealthMap();
    const now = Date.now();
    return Object.values(map)
      .filter((h) => Number(h.cooldownUntil) > now)
      .map((h) => {
        const remSec = Math.max(1, Math.round((Number(h.cooldownUntil) - now) / 1000));
        return `${h.target}(${remSec}s)`;
      });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function buildStateFingerprint(settings, coolingList = []) {
  const custom = getMergedCustomProviders(settings).map((p) => [
    p.id,
    p.enabled !== false,
    p.defaultModel || '',
    p.defaultEffort || 'default'
  ]);
  const snapshot = {
    enabled: settings?.enabled !== false,
    autoOrchestrate: settings?.autoOrchestrate !== false,
    roleRoutes: settings?.roleRoutes || {},
    mixPolicy: settings?.mixPolicy || {},
    sharePowertoolsProviders: Boolean(settings?.sharePowertoolsProviders),
    customProviders: custom,
    codex: Boolean(settings?.providers?.codex?.enabled),
    claude: Boolean(settings?.providers?.claude?.enabled),
    deepseekKey: Boolean(settings?.providers?.deepseek?.apiKey),
    cooling: coolingList.map((c) => c.split('(')[0]).sort()
  };
  return createHash('sha1').update(JSON.stringify(snapshot)).digest('hex').slice(0, 12);
}

function formatActiveRoutingSummary(settings, coolingList = []) {
  const routes = Object.entries(settings?.roleRoutes || {}).map(([role, cfg]) => {
    const eff = cfg?.effort ? `#${EFFORT_LABELS[cfg.effort] || cfg.effort}` : '';
    return `  - ${role}: ${cfg?.target || 'auto'}${eff}`;
  });
  const enabledCustom = getMergedCustomProviders(settings)
    .filter((p) => p.enabled !== false)
    .map((p) => `@${p.id}(${p.defaultModel || p.models?.[0] || 'default'})`);

  const blocks = [`Active Role Routes:\n${routes.join('\n')}`];
  if (enabledCustom.length > 0) {
    blocks.push(`Enabled Custom @Providers: ${enabledCustom.join(', ')}`);
  }
  if (coolingList.length > 0) {
    blocks.push(`Cooling-down Targets (auto-fallback active): ${coolingList.join(', ')}`);
  }
  if (settings?.mixPolicy?.blindReviewMix) {
    blocks.push(
      `[Hybrid Blind-Review Active] 遇到高风险架构设计、疑难排障或 Code Review 时，请主动调用 fleet_parallel_review 进行多模型异构并发盲评（支持 quorum 早停）。`
    );
  }
  if (settings?.mixPolicy?.swarmMix) {
    blocks.push(
      `[Hybrid Swarm Active] 执行 /swarm 或多智能体并发任务时，可将独立子模块或阶段验收混合委派给 fleet_dispatch_task / fleet_parallel_review。`
    );
  }
  return blocks.join('\n');
}

function getSessionStatePath(paths, convId) {
  const markerDir = join(paths.pluginDataDir, 'hook-sessions');
  mkdirSync(markerDir, { recursive: true });
  return join(markerDir, `${convId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

function readSessionState(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeSessionState(filePath, state) {
  writeFileSync(filePath, `${JSON.stringify(state)}\n`, 'utf8');
}

function recordActiveSession(paths, convId, payload) {
  if (!convId) return;
  try {
    mkdirSync(paths.pluginDataDir, { recursive: true });
    writeFileSync(
      join(paths.pluginDataDir, 'active-session.json'),
      `${JSON.stringify({
        conversationId: convId,
        cwd: payload?.cwd || payload?.workspacePaths?.[0] || '',
        transcriptPath: payload?.transcriptPath || '',
        updatedAt: Date.now()
      })}\n`,
      'utf8'
    );
  } catch {
    // non-fatal
  }
}

function pausedMessage(isUpdate = false) {
  const prefix = isUpdate ? '[Fleet Status Changed: PAUSED]' : '[Fleet Status: PAUSED]';
  return `${prefix} 用户已在右侧 Fleet 控制台关闭总开关 (enabled=false)。请直接使用 Antigravity 原生单智能体模式处理任务，不要调用 fleet_* 工具。`;
}

function injectSingleSystemMessage(text) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text
        }
      }
    ]
  };
}

async function handleSessionStart(payload, paths, settings) {
  const convId = String(payload.conversationId || '').trim();
  const cooling = readCoolingModelsSafe(paths);
  const fp = buildStateFingerprint(settings, cooling);
  const enabled = settings?.enabled !== false;

  if (convId) {
    recordActiveSession(paths, convId, payload);
    const stateFile = getSessionStatePath(paths, convId);
    const prev = readSessionState(stateFile);
    if (prev?.fingerprint === fp) {
      return {};
    }
    writeSessionState(stateFile, { enabled, fingerprint: fp, updatedAt: Date.now() });
  }

  if (!enabled) {
    return injectSingleSystemMessage(pausedMessage(false));
  }

  const mem = new MemoryNest(paths, settings);
  mem.ensureInitialized();
  const syncRes = await mem.syncMemory({ pullOnly: true }).catch(() => ({ mode: 'offline-local' }));
  const bundle = mem.loadResidentBundle();
  const inbox = mem.readMailbox({ markSeen: false });

  const lines = [
    `[Fleet Multi-Agent Orchestrator & Memory Nest — Auto-Active on Startup]`,
    `Sync mode: ${syncRes.mode} | Host/Agent: ${bundle.hostId}/${bundle.agentId} | Auto-Orchestrate: ${settings?.autoOrchestrate !== false}`,
    `Fleet 已随 Antigravity 自动就绪（无需用户口头启动）：遇到多步骤工程开发、脚手架搭建、批量代码或文档/多模态任务，自动使用 Brain-Cerebellum-Limbs 路由协同执行。`,
    formatActiveRoutingSummary(settings, cooling),
    `Priority chain: queen/ > shared/ > agents/ > projects/ & workflow/`,
    `Resident context (${bundle.totalBytes}B):`
  ];

  for (const f of bundle.files) {
    lines.push(`--- ${f.relPath} ---\n${f.content.slice(0, 700)}`);
  }

  if (inbox.unreadCount > 0) {
    lines.push(`Unread mailbox notes: ${inbox.unreadCount} (read via fleet_memory({ action: "mailbox_read" })).`);
  }

  lines.push(
    `Dashboard: [Fleet](sidecar://fleet/console/) | Tools: fleet_dispatch_task, fleet_run_dag, fleet_parallel_review, fleet_ask_model, fleet_memory, fleet_render_doc`
  );

  return injectSingleSystemMessage(lines.join('\n'));
}

async function handlePreInvocation(payload, paths, settings) {
  const convId = String(payload.conversationId || '').trim();
  if (!convId) return {};

  recordActiveSession(paths, convId, payload);
  const stateFile = getSessionStatePath(paths, convId);
  const prev = readSessionState(stateFile);
  const cooling = readCoolingModelsSafe(paths);
  const fp = buildStateFingerprint(settings, cooling);
  const enabled = settings?.enabled !== false;

  if (prev && prev.fingerprint === fp) {
    return {};
  }

  writeSessionState(stateFile, { enabled, fingerprint: fp, updatedAt: Date.now() });

  if (!enabled) {
    return injectSingleSystemMessage(pausedMessage(Boolean(prev)));
  }

  const header = prev
    ? `[Fleet Config Updated] 用户在控制台更新了 Fleet 总开关/角色路由/混合盲评或第三方 API 配置，即刻生效：`
    : `[Fleet Multi-Agent Orchestrator Active] Fleet 当前已开启自动协同：`;
  return injectSingleSystemMessage(`${header}\n${formatActiveRoutingSummary(settings, cooling)}`);
}

function handlePreToolUse(payload, settings) {
  if (settings?.enabled !== false) {
    return { decision: 'allow' };
  }
  const tc = payload?.toolCall || {};
  const toolName = String(tc.name || '').trim();
  const args = tc.args || {};

  const isDirectBlocked = /^mcp_fleet_(?:fleet_)?orchestrator_fleet_(dispatch_task|run_dag|parallel_review|render_doc|ask_model)$/.test(
    toolName
  );
  const isLazyBlocked =
    toolName === 'call_mcp_tool' &&
    String(args.ServerName || '') === 'fleet_fleet_orchestrator' &&
    BLOCKED_WHEN_DISABLED.has(String(args.ToolName || ''));

  if (isDirectBlocked || isLazyBlocked) {
    return {
      decision: 'deny',
      reason: 'Fleet 总开关当前处于关闭状态（可在右侧 Fleet 面板右上角一键开启）。请直接使用 Antigravity 原生能力完成当前请求。'
    };
  }
  return { decision: 'allow' };
}

async function handleStop(payload, paths, settings) {
  if (settings?.enabled === false) {
    return {};
  }
  if (payload.continuationActive) {
    return {};
  }
  const terminationReason = String(payload.terminationReason || '').trim();
  if ((terminationReason && terminationReason !== 'NO_TOOL_CALL') || payload.error) {
    return {};
  }

  try {
    const mem = new MemoryNest(paths, settings);
    mem.ensureInitialized();
    if (settings?.memory?.autoSync !== false) {
      await mem.syncMemory({ pullOnly: false }).catch(() => {});
    }
    const layout = mem.checkMemoryLayout();
    if (!layout.ok && layout.problems.length > 0) {
      return {
        decision: 'continue',
        reason: `Fleet memory-nest layout check reported issues:\n- ${layout.problems.join('\n- ')}`
      };
    }
  } catch {
    return {};
  }
  return {};
}

export async function runHook(event, payload = {}, env = process.env) {
  const paths = resolveFleetPaths(env);
  const settings = ensureInitializedSettings(paths);

  switch (event) {
    case 'SessionStart':
      return handleSessionStart(payload, paths, settings);
    case 'PreInvocation':
      return handlePreInvocation(payload, paths, settings);
    case 'PreToolUse':
      return handlePreToolUse(payload, settings);
    case 'Stop':
      return handleStop(payload, paths, settings);
    default:
      return {};
  }
}

async function main() {
  const event = process.argv[2] || '';
  const payload = readStdinJson();
  const out = await runHook(event, payload, process.env);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`fleet-hook error: ${err?.message || err}\n`);
    process.stdout.write('{}\n');
  });
}
