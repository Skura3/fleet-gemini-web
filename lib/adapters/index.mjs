import {
  EXTERNAL_AGENT_PRESETS,
  probeExternalAgents,
  resolveExternalAgentSpec,
  runAcpSessionTurn,
  runTemplateCliTurn
} from './acp-cli-adapter.mjs';
import { checkAgyHealth, runAgyTask, AGY_MODELS, resolveAgyModelAndEffort } from './agy-bridge-adapter.mjs';
import { checkClaudeHealth, runClaudeTask } from './claude-adapter.mjs';
import { checkCodexHealth, runCodexTask } from './codex-adapter.mjs';
import {
  loadSharedPowertoolsProviders,
  normalizeCustomProvider,
  runCustomApiTask
} from './custom-api-adapter.mjs';
import { checkDeepSeekHealth, runDeepSeekTask } from './deepseek-adapter.mjs';
import { checkDoubaoHealth, listDoubaoModels, runDoubaoTask } from './doubao-adapter.mjs';
import { GEMINI_WEB_MODELS, checkGeminiWebHealth, runGeminiWebTask } from './gemini-web-adapter.mjs';

export {
  EXTERNAL_AGENT_PRESETS,
  GEMINI_WEB_MODELS,
  checkGeminiWebHealth,
  probeExternalAgents,
  resolveAgyModelAndEffort,
  resolveExternalAgentSpec,
  runGeminiWebTask
};

export function parseTargetRef(targetStr) {
  const raw = String(targetStr || '').trim();
  if (!raw) return { provider: '', model: '', raw: '' };
  if (raw.includes('::')) {
    const idx = raw.indexOf('::');
    return {
      provider: raw.slice(0, idx).trim().toLowerCase(),
      model: raw.slice(idx + 2).trim(),
      raw
    };
  }
  if (raw.includes(':')) {
    const idx = raw.indexOf(':');
    return {
      provider: raw.slice(0, idx).trim().toLowerCase(),
      model: raw.slice(idx + 1).trim(),
      raw
    };
  }
  return { provider: raw.toLowerCase(), model: 'default', raw };
}

export function getMergedCustomProviders(settings = {}) {
  const localList = (Array.isArray(settings?.customProviders) ? settings.customProviders : []).map((p) =>
    normalizeCustomProvider(p)
  );
  if (!settings?.sharePowertoolsProviders) {
    return localList;
  }
  const sharedList = loadSharedPowertoolsProviders({
    excludeIds: Array.isArray(settings?.excludeSharedProviderIds) ? settings.excludeSharedProviderIds : []
  });
  const byId = new Map();
  for (const sp of sharedList) {
    byId.set(sp.id, { ...sp, sharedFromPowertools: true });
  }
  for (const lp of localList) {
    byId.set(lp.id, lp);
  }
  return [...byId.values()];
}

export function findCustomProvider(providerId, settings = {}) {
  const needle = String(providerId || '').toLowerCase();
  if (!needle) return null;
  const list = getMergedCustomProviders(settings);
  return list.find((p) => String(p.id || '').toLowerCase() === needle) || null;
}

async function dispatchExternalAgentSpec({
  agentSpec,
  prompt,
  cwd,
  model = '',
  effort = '',
  permission = 'workspace-write',
  sessionId = '',
  timeoutMs = 300_000,
  onEvent,
  onPermissionRequest
}) {
  if (!agentSpec) {
    return { ok: false, error: 'External agent spec not found' };
  }
  if (agentSpec.enabled === false) {
    return {
      ok: false,
      blocked: true,
      provider: agentSpec.id,
      error: `外部编码 Agent '${agentSpec.name || agentSpec.id}' 当前已停用。`
    };
  }
  const effectiveModel = model && model !== 'default' ? model : (agentSpec.model || '');
  if (agentSpec.protocol === 'cli' || agentSpec.cliOptions) {
    return runTemplateCliTurn({
      agentSpec,
      prompt,
      cwd,
      model: effectiveModel,
      effort,
      sessionId,
      permission,
      timeoutMs,
      onEvent
    });
  }
  return runAcpSessionTurn({
    agentSpec,
    prompt,
    cwd,
    model: effectiveModel,
    effort,
    sessionId,
    permission,
    timeoutMs,
    onEvent,
    onPermissionRequest
  });
}

export async function runTargetAdapter({
  target,
  prompt,
  images = [],
  cwd,
  effort = '',
  permission = 'workspace-write',
  sessionId = '',
  history = [],
  timeoutMs = 600_000,
  idleTimeoutMs = 180_000,
  toolsEnabled = true,
  allowWeb = true,
  systemPrompt = '',
  settings = {},
  paths = null,
  auditFile = '',
  signal = null,
  onApprovalRequest = null,
  onEvent
}) {
  const { provider, model } = parseTargetRef(target);

  switch (provider) {
    case 'doubao':
      return runDoubaoTask({ prompt, cwd, model, effort, permission, sessionId, timeoutMs, idleTimeoutMs, settings, onEvent });
    case 'deepseek': {
      const customDs = findCustomProvider('deepseek', settings);
      const hasBuiltInKey = Boolean(settings?.providers?.deepseek?.apiKey || process.env.DEEPSEEK_API_KEY);
      if (!hasBuiltInKey && customDs) {
        return runCustomApiTask({
          providerConfig: customDs,
          prompt,
          images,
          cwd,
          model,
          effort,
          sessionId,
          history,
          permission,
          toolsEnabled,
          allowWeb,
          systemPrompt,
          timeoutMs,
          signal,
          settings,
          auditFile,
          onApprovalRequest,
          onEvent
        });
      }
      if (!toolsEnabled && hasBuiltInKey) {
        return runCustomApiTask({
          providerConfig: {
            id: 'deepseek',
            name: 'DeepSeek 官方',
            protocol: 'openai',
            baseUrl: settings?.providers?.deepseek?.apiBaseUrl || 'https://api.deepseek.com/v1',
            apiKey: settings?.providers?.deepseek?.apiKey || process.env.DEEPSEEK_API_KEY,
            defaultModel: settings?.providers?.deepseek?.model || 'deepseek-chat',
            enabled: settings?.providers?.deepseek?.enabled !== false
          },
          prompt,
          images,
          cwd,
          model,
          effort,
          sessionId,
          history,
          permission,
          toolsEnabled: false,
          allowWeb: false,
          systemPrompt,
          timeoutMs,
          signal,
          settings,
          auditFile,
          onApprovalRequest,
          onEvent
        });
      }
      return runDeepSeekTask({ prompt, cwd, model, effort, sessionId, history, permission, timeoutMs, settings });
    }
    case 'codex':
      return runCodexTask({ prompt, cwd, model, effort, permission, sessionId, timeoutMs, settings });
    case 'claude':
      return runClaudeTask({ prompt, cwd, model, permission, sessionId, timeoutMs, settings });
    case 'agy':
      return runAgyTask({ prompt, cwd, model, effort, permission, conversationId: sessionId, timeoutMs, settings });
    case 'gemini_web':
    case 'gweb':
      return runGeminiWebTask({
        prompt,
        images,
        cwd,
        model,
        effort,
        permission,
        sessionId,
        history,
        timeoutMs,
        toolsEnabled,
        allowWeb,
        systemPrompt,
        settings,
        paths,
        auditFile,
        signal,
        onApprovalRequest,
        onEvent
      });
    case 'agy_native':
      return {
        ok: true,
        provider: 'agy_native',
        modelId: model,
        delegationRequired: true,
        text: `[NATIVE_DELEGATION:${model}] 此任务应由 Antigravity 大脑直接调用原生子智能体或内置工具 (${model}) 完成。`,
        durationMs: 1
      };
    case 'multimodal_slot':
      return {
        ok: true,
        provider: 'multimodal_slot',
        modelId: model,
        delegationRequired: true,
        text: `[MULTIMODAL_SLOT:${model}] 已定位多模态插槽 (${model})；如未配置外部 HTTP API，请按 ppt-master / image-generator / fleet_render_doc 链路生成。`,
        durationMs: 1
      };
    case 'acp': {
      // Explicit `acp::<agentId>` or `acp::<agentId>/<model>`
      const slashIdx = model.indexOf('/');
      const agentId = slashIdx > 0 ? model.slice(0, slashIdx) : model;
      const subModel = slashIdx > 0 ? model.slice(slashIdx + 1) : '';
      const spec = resolveExternalAgentSpec(agentId, settings);
      if (!spec) {
        return { ok: false, provider: 'acp', error: `Unknown external ACP/CLI agent: ${agentId}` };
      }
      return dispatchExternalAgentSpec({
        agentSpec: spec,
        prompt,
        cwd,
        model: subModel,
        effort,
        permission,
        sessionId,
        timeoutMs,
        onEvent,
        onPermissionRequest
      });
    }
    default: {
      const custom = findCustomProvider(provider, settings);
      if (custom) {
        return runCustomApiTask({
          providerConfig: custom,
          prompt,
          images,
          cwd,
          model,
          effort,
          sessionId,
          history,
          permission,
          toolsEnabled,
          allowWeb,
          systemPrompt,
          timeoutMs,
          signal,
          settings,
          auditFile,
          onApprovalRequest,
          onEvent
        });
      }
      const extAgent = resolveExternalAgentSpec(provider, settings);
      if (extAgent) {
        return dispatchExternalAgentSpec({
          agentSpec: extAgent,
          prompt,
          cwd,
          model,
          effort,
          permission,
          sessionId,
          timeoutMs,
          onEvent,
          onPermissionRequest
        });
      }
      return {
        ok: false,
        provider: provider || 'unknown',
        error: `Unsupported provider target: ${target}`
      };
    }
  }
}

export async function collectFleetInventory({ settings = {}, paths = null, force = false } = {}) {
  const [doubao, deepseek, codex, claude, agy, doubaoModels, geminiWeb] = await Promise.all([
    checkDoubaoHealth({ settings }),
    Promise.resolve(checkDeepSeekHealth({ settings })),
    Promise.resolve(checkCodexHealth({ settings })),
    Promise.resolve(checkClaudeHealth({ settings })),
    Promise.resolve(checkAgyHealth({ settings })),
    listDoubaoModels({ settings, force }),
    checkGeminiWebHealth({ paths, settings }).catch(() => ({
      available: false,
      running: false,
      source: 'none',
      extensionConnected: false,
      authState: 'unknown',
      models: GEMINI_WEB_MODELS
    }))
  ]);

  const customProviders = getMergedCustomProviders(settings).map((p) => ({
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    hasApiKey: Boolean(p.apiKey),
    defaultModel: p.defaultModel,
    defaultEffort: p.defaultEffort || 'default',
    models: p.models,
    enabled: p.enabled !== false,
    sharedFromPowertools: Boolean(p.sharedFromPowertools),
    available: Boolean(p.baseUrl && (p.apiKey || p.baseUrl.includes('127.0.0.1') || p.baseUrl.includes('localhost')))
  }));

  const customCatalogs = {};
  for (const cp of customProviders) {
    customCatalogs[cp.id] = cp.models.map((m) => ({ id: m, name: m }));
  }

  const externalAgents = probeExternalAgents({ settings });

  return {
    providers: {
      doubao: { ...doubao, enabled: settings?.providers?.doubao?.enabled !== false },
      agy: { ...agy, enabled: settings?.providers?.agy?.enabled !== false },
      deepseek: { ...deepseek, enabled: settings?.providers?.deepseek?.enabled !== false },
      codex: { ...codex, note: settings?.providers?.codex?.note || '' },
      claude: { ...claude, note: settings?.providers?.claude?.note || '' },
      gemini_web: {
        ...geminiWeb,
        note: settings?.providers?.gemini_web?.note || '',
        enabled: settings?.providers?.gemini_web?.enabled !== false
      }
    },
    customProviders,
    externalAgents,
    catalogs: {
      doubao: doubaoModels,
      agy: AGY_MODELS,
      deepseek: deepseek.models,
      gemini_web: GEMINI_WEB_MODELS,
      custom: customCatalogs
    }
  };
}
