import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getDefaultMemoryNestDir, resolveFleetPaths } from './paths.mjs';

export const DOUBAO_STATIC_MODELS = [
  { id: '9', name: 'Auto', efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
  { id: '5', name: 'Doubao 2.1 Pro', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
  { id: '4', name: 'Doubao 2.1 Turbo', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
  { id: '5101', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'high', 'max'], default_effort: 'low' },
  { id: '5577991426', name: 'DeepSeek V4 Pro', efforts: ['none', 'low', 'high', 'max'], default_effort: 'high' },
  { id: '12263429378', name: 'GLM 5.4', efforts: ['low', 'high', 'max'], default_effort: 'high' },
  { id: '5104', name: 'GLM 5.3', efforts: ['low', 'high', 'max'], default_effort: 'high' },
  { id: '10598414850', name: 'GLM 5.3 Flash', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'max' },
  { id: '12259585282', name: 'Qwen 4 Max', efforts: ['low', 'high', 'xhigh'], default_effort: 'high' },
  { id: '12259589122', name: 'Qwen 3.8 Max', efforts: ['low', 'medium', 'xhigh'], default_effort: 'xhigh' },
  { id: '6038793474', name: 'Qwen 3.8 Flash', efforts: ['low', 'medium', 'xhigh'], default_effort: 'xhigh' },
  { id: '5102', name: 'Kimi K3.1 Pro', efforts: ['low', 'high', 'max'], default_effort: 'high' },
  { id: '9878038274', name: 'Kimi K3.1 Pro 高速', efforts: ['low', 'high', 'max'], default_effort: 'high' },
  { id: '9881096450', name: 'Kimi K3', efforts: ['low', 'high', 'max'], default_effort: 'high' },
  { id: '9266700802', name: 'MiniMax M4', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'max' },
  { id: '6061825794', name: 'Step 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
  { id: '11543859714', name: 'MiMo V2.6 Pro', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
  { id: '12364045314', name: 'MiMo V2.6 Flash', efforts: ['low', 'medium', 'high'], default_effort: 'high' }
];

export const EFFORT_LABELS = {
  default: '默认',
  none: '不思考',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高'
};

export const DEFAULT_SETTINGS = {
  version: 1,
  enabled: true,
  autoOrchestrate: true,
  providers: {
    doubao: {
      enabled: true,
      defaultPermission: 'always_allow',
      note: '豆包 CLI 模型池（安装并登录后可用 19 个跨厂商模型）'
    },
    agy: {
      enabled: true,
      note: 'Antigravity 主力大脑（Orchestrator Neon / Carbon / 内置 Claude & Gemini）'
    },
    deepseek: {
      enabled: true,
      apiBaseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      model: 'deepseek-chat',
      preferCli: false,
      note: 'DeepSeek 直连 API / dsh CLI 双模'
    },
    codex: {
      enabled: false,
      reserveFreeQuota: true,
      defaultModel: 'default',
      note: '保留位置，默认不使用以保护免费额度'
    },
    claude: {
      enabled: false,
      defaultModel: '',
      note: '本地 Claude Code CLI（默认待机以保护额度，按需开启）'
    },
    gemini_web: {
      enabled: true,
      port: 18766,
      browser: 'auto',
      profileId: 'default',
      autoStartDaemon: false,
      autoHideBrowser: false,
      autoHandoff: true,
      maxTurnsBeforeHandoff: 28,
      maxCharsBeforeHandoff: 180000,
      maxToolSteps: 8,
      externalBridgeUrl: '',
      externalBridgeToken: '',
      note: 'Gemini 网页端零 API 费用桥接（独立浏览器 Profile + 免构建 MV3 扩展）'
    }
  },
  roleRoutes: {
    brain: {
      target: 'agy::gemini-pro-orchestrator',
      effort: 'high',
      fallbacks: ['agy::gemini-pro-orchestrator-neon', 'agy::claude-opus-5-5-high'],
      label: '大脑中枢 · 任务规划、契约拆解与终审验收'
    },
    backend: {
      target: 'doubao::12263429378',
      effort: 'high',
      fallbacks: ['doubao::5577991426', 'doubao::12259585282'],
      label: '主力后端 · 核心架构实现与复杂逻辑'
    },
    scaffold: {
      target: 'doubao::12259585282',
      effort: 'high',
      fallbacks: ['doubao::5101', 'doubao::10598414850'],
      label: '工程脚手架 · 环境搭建、目录初始化与常规编码'
    },
    fast_edit: {
      target: 'doubao::5101',
      effort: 'low',
      fallbacks: ['doubao::seed-lite-7b', 'doubao::10598414850'],
      label: '轻量快改 · 配置生成、脚本与低成本改写'
    },
    frontend_ui: {
      target: 'doubao::5102',
      effort: 'high',
      fallbacks: ['doubao::12263429378', 'agy::gemini-4-neon-high'],
      label: '前端与审美 · 网页界面、交互设计与视觉美化'
    },
    long_doc: {
      target: 'doubao::5102',
      effort: 'high',
      fallbacks: ['doubao::5', 'doubao::9266700802'],
      label: '深度文档 · Word/PDF 技术报告与长文撰写'
    },
    presentation: {
      target: 'doubao::5102',
      effort: 'high',
      skill: 'ppt-master',
      fallbacks: ['doubao::5'],
      label: '演示文稿 · PPT 策划与视觉编排'
    },
    image_gen: {
      target: 'agy_native::image-generator',
      slot: 'image',
      label: '图像生成 · Antigravity 原生生图 + 外部生图插槽'
    },
    video_gen: {
      target: 'multimodal_slot::video',
      slot: 'video',
      label: '视频创作 · PPT 旁白视频流 + 外部视频 API 插槽'
    },
    reviewer: {
      target: 'doubao::5577991426',
      effort: 'high',
      fallbacks: ['doubao::12263429378'],
      label: '独立复核 · 交叉代码审查与风险核验'
    }
  },
  multimodalSlots: {
    image: {
      mode: 'native',
      endpoint: '',
      apiKey: '',
      model: '',
      headers: {}
    },
    video: {
      mode: 'native-ppt',
      endpoint: '',
      apiKey: '',
      model: '',
      headers: {}
    }
  },
  memory: {
    nestDir: getDefaultMemoryNestDir(),
    autoSync: true,
    syncTimeoutMs: 4000,
    residentMaxBytes: 4096,
    splitMaxLines: 300,
    splitMaxKb: 32
  },
  execution: {
    maxConcurrency: 3,
    defaultTimeoutMs: 600_000,
    idleTimeoutMs: 180_000,
    defaultWaitMs: 120_000,
    maxRepairAttempts: 1,
    autoWorktreeOnParallel: true,
    worktreeMergeStrategy: 'apply',
    reviewBeforeMerge: false,
    interactiveApproval: true,
    reuseWorkerSessions: true,
    sessionScope: 'project'
  },
  mixPolicy: {
    blindReviewMix: false,
    swarmMix: false,
    autoFallbackOnCooldown: true,
    blindReviewPreferred: ['doubao::12263429378', 'doubao::5577991426', 'doubao::5102']
  },
  ui: {
    injectNativeModelPicker: false
  },
  sharePowertoolsProviders: false,
  excludeSharedProviderIds: [],
  externalAgents: [],
  customProviders: [],
  binaryOverrides: {}
};

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function deepMerge(base, override) {
  if (!isPlainObject(base)) return override !== undefined ? override : base;
  const out = { ...base };
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = Array.isArray(v) ? [...v] : isPlainObject(v) ? deepMerge({}, v) : v;
    }
  }
  return out;
}

export function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function loadSettings(pathsOrEnv) {
  const paths = pathsOrEnv?.settingsPath ? pathsOrEnv : resolveFleetPaths(pathsOrEnv);
  if (!existsSync(paths.settingsPath)) {
    return deepMerge(DEFAULT_SETTINGS, {});
  }
  try {
    const raw = JSON.parse(readFileSync(paths.settingsPath, 'utf8'));
    return deepMerge(DEFAULT_SETTINGS, raw);
  } catch {
    return deepMerge(DEFAULT_SETTINGS, {});
  }
}

export function saveSettings(nextSettings, pathsOrEnv) {
  const paths = pathsOrEnv?.settingsPath ? pathsOrEnv : resolveFleetPaths(pathsOrEnv);
  const merged = deepMerge(DEFAULT_SETTINGS, nextSettings);
  atomicWriteJson(paths.settingsPath, merged);
  return merged;
}

export function patchSettings(patch, pathsOrEnv) {
  const current = loadSettings(pathsOrEnv);
  const next = deepMerge(current, patch);
  return saveSettings(next, pathsOrEnv);
}

export function ensureInitializedSettings(pathsOrEnv) {
  const paths = pathsOrEnv?.settingsPath ? pathsOrEnv : resolveFleetPaths(pathsOrEnv);
  if (!existsSync(paths.settingsPath)) {
    return saveSettings(DEFAULT_SETTINGS, paths);
  }
  return loadSettings(paths);
}

export function upsertCustomProvider(provider, pathsOrEnv) {
  const current = loadSettings(pathsOrEnv);
  const list = Array.isArray(current.customProviders) ? [...current.customProviders] : [];
  const idx = list.findIndex((p) => p.id === provider.id);
  if (idx >= 0) {
    // Preserve existing apiKey if patch left apiKey blank unless explicitly provided
    list[idx] = { ...list[idx], ...provider, apiKey: provider.apiKey !== undefined && provider.apiKey !== '' ? provider.apiKey : (list[idx].apiKey || '') };
  } else {
    list.push(provider);
  }
  // Keep built-in deepseek key synced when user configures the 'deepseek' preset
  const nextProviders = { ...current.providers };
  if (provider.id === 'deepseek') {
    nextProviders.deepseek = {
      ...nextProviders.deepseek,
      enabled: provider.enabled !== false,
      apiBaseUrl: provider.baseUrl || nextProviders.deepseek?.apiBaseUrl || 'https://api.deepseek.com/v1',
      apiKey: provider.apiKey || nextProviders.deepseek?.apiKey || '',
      model: provider.defaultModel || nextProviders.deepseek?.model || 'deepseek-chat'
    };
  }
  return saveSettings({ ...current, providers: nextProviders, customProviders: list }, pathsOrEnv);
}

export function removeCustomProvider(id, pathsOrEnv) {
  const current = loadSettings(pathsOrEnv);
  const list = (Array.isArray(current.customProviders) ? current.customProviders : []).filter((p) => p.id !== id);
  return saveSettings({ ...current, customProviders: list }, pathsOrEnv);
}
