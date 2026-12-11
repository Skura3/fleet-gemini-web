import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  findCustomProvider,
  getMergedCustomProviders,
  parseTargetRef,
  resolveExternalAgentSpec,
  runTargetAdapter
} from './adapters/index.mjs';
import { BlackboardDB } from './blackboard-db.mjs';
import { buildCleanChildEnv, resolveShellExecution } from './binary-resolver.mjs';
import {
  isTransientOrFallbackError,
  normalizeModelFamily,
  parseCooldownUntil,
  pickHealthyFallback,
  redactSecrets
} from './health-ledger.mjs';
import { MemoryNest } from './memory-nest.mjs';
import { resolveFleetPaths } from './paths.mjs';
import { DOUBAO_STATIC_MODELS, loadSettings } from './settings.mjs';
import {
  acquireWorkspace,
  captureCheckpoint,
  discardWorktree,
  inspectWorktreeDiff,
  listChangedFiles,
  mergeWorktreeChanges,
  removeWorktree,
  resolveProjectRoot
} from './worktree-guard.mjs';

const execFileAsync = promisify(execFile);

const DIRECT_ALIAS_MAP = new Map([
  ['codex', 'codex::default'],
  ['claude', 'claude::default'],
  ['deepseek', 'deepseek::deepseek-chat'],
  ['dsh', 'deepseek::dsh-headless'],
  ['dsh-acp', 'dsh::default'],
  ['qoder', 'qoder-cli::default'],
  ['qwen-code', 'qwen-acp::default'],
  ['kimi-cli', 'kimi-acp::default'],
  ['codebuddy', 'codebuddy-acp::default'],
  ['gemini-cli', 'gemini-acp::default'],
  ['cursor', 'cursor-acp::default'],
  ['copilot', 'copilot-acp::default'],
  ['opencode', 'opencode-acp::default'],
  ['doubao', 'doubao::9'],
  ['glm', 'doubao::12263429378'],
  ['glm-5.4', 'doubao::12263429378'],
  ['qwen', 'doubao::12259585282'],
  ['qwen-4-max', 'doubao::12259585282'],
  ['kimi', 'doubao::5102'],
  ['kimi-k3.1-pro', 'doubao::5102'],
  ['deepseek-pro', 'doubao::5577991426'],
  ['deepseek-flash', 'doubao::5101'],
  ['minimax', 'doubao::9266700802'],
  ['step', 'doubao::6061825794'],
  ['mimo', 'doubao::11543859714'],
  ['agy', 'agy::gemini-4-carbon-high'],
  ['gemini_web', 'gemini_web::pro'],
  ['gemini-web', 'gemini_web::pro'],
  ['gweb', 'gemini_web::pro'],
  ['gweb-pro', 'gemini_web::pro'],
  ['gweb-flash', 'gemini_web::flash'],
  ['gemini-web-flash', 'gemini_web::flash'],
  ['gweb-task', 'gemini_web::task'],
  ['gweb-search', 'gemini_web::search'],
  ['gweb-web', 'gemini_web::search']
]);

const EFFORT_TOKEN_MAP = new Map([
  ['default', 'default'],
  ['默认', 'default'],
  ['none', 'none'],
  ['无', 'none'],
  ['不思考', 'none'],
  ['minimal', 'minimal'],
  ['极低', 'minimal'],
  ['low', 'low'],
  ['低', 'low'],
  ['medium', 'medium'],
  ['mid', 'medium'],
  ['中', 'medium'],
  ['high', 'high'],
  ['高', 'high'],
  ['xhigh', 'xhigh'],
  ['ultra', 'xhigh'],
  ['极高', 'xhigh'],
  ['max', 'max'],
  ['最高', 'max']
]);

export function normalizeEffortToken(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return EFFORT_TOKEN_MAP.get(key) || '';
}

function splitTargetAndEffort(spec) {
  const str = String(spec || '').trim();
  const hashIdx = str.lastIndexOf('#');
  if (hashIdx > 0) {
    const maybeEffort = normalizeEffortToken(str.slice(hashIdx + 1));
    if (maybeEffort) {
      return { base: str.slice(0, hashIdx).trim(), effort: maybeEffort };
    }
  }
  return { base: str, effort: '' };
}

function extractInlineOverride(prompt) {
  const match = /^\s*@([a-zA-Z0-9_./:-]+(?:#[^\s]+)?)(?=\s|$)/.exec(String(prompt || ''));
  if (!match) return { override: '', overrideEffort: '', cleanedPrompt: prompt };
  const { base, effort } = splitTargetAndEffort(match[1]);
  return {
    override: base,
    overrideEffort: effort,
    cleanedPrompt: String(prompt).slice(match[0].length).trimStart()
  };
}

function normalizeOverrideSpec(spec, settings = {}) {
  const { base, effort } = splitTargetAndEffort(spec);
  if (!base) return { target: '', effort: '' };
  if (base.includes('::') || base.includes(':')) {
    const sep = base.includes('::') ? '::' : ':';
    const idx = base.indexOf(sep);
    const prov = base.slice(0, idx).trim().toLowerCase();
    const modelPart = base.slice(idx + sep.length).trim();
    if (prov === 'doubao' && DIRECT_ALIAS_MAP.has(modelPart.toLowerCase())) {
      return { target: DIRECT_ALIAS_MAP.get(modelPart.toLowerCase()), effort };
    }
    return { target: `${prov}::${modelPart}`, effort };
  }
  const lower = base.toLowerCase();
  if (DIRECT_ALIAS_MAP.has(lower)) return { target: DIRECT_ALIAS_MAP.get(lower), effort };
  const custom = findCustomProvider(lower, settings);
  if (custom) return { target: `${custom.id}::${custom.defaultModel || custom.models[0] || 'default'}`, effort };
  const ext = resolveExternalAgentSpec(lower, settings);
  if (ext) return { target: `${ext.id}::default`, effort };
  return { target: `doubao::${base}`, effort };
}

export function isTargetEnabledInSettings(target, settings = {}) {
  const parsed = parseTargetRef(target);
  if (!parsed.provider) return false;
  if (parsed.provider === 'agy_native' || parsed.provider === 'multimodal_slot') return true;
  const builtInCfg = settings?.providers?.[parsed.provider];
  if (builtInCfg) {
    if (builtInCfg.enabled === false) return false;
    if (parsed.provider === 'deepseek') {
      const hasKey = Boolean(builtInCfg.apiKey || process.env.DEEPSEEK_API_KEY || findCustomProvider('deepseek', settings)?.apiKey);
      if (!hasKey && parsed.model !== 'dsh-headless') return false;
    }
    return true;
  }
  const customCfg = findCustomProvider(parsed.provider, settings);
  if (customCfg) return customCfg.enabled !== false && Boolean(customCfg.baseUrl);
  const extSpec = resolveExternalAgentSpec(parsed.provider === 'acp' ? parsed.model.split('/')[0] : parsed.provider, settings);
  if (extSpec) return extSpec.enabled !== false;
  return true;
}

export function collectCandidateTargets(settings = {}, { externalOnly = false } = {}) {
  const candidates = [];
  if (settings?.providers?.doubao?.enabled !== false) {
    for (const m of DOUBAO_STATIC_MODELS) {
      candidates.push(`doubao::${m.id}`);
    }
  }
  for (const cp of getMergedCustomProviders(settings)) {
    if (cp.enabled === false || !cp.baseUrl) continue;
    for (const m of cp.models || []) {
      candidates.push(`${cp.id}::${m}`);
    }
  }
  if (!externalOnly && settings?.providers?.agy?.enabled !== false) {
    candidates.push('agy::gemini-4-neon-high', 'agy::gemini-4-carbon-high');
  }
  return [...new Set(candidates)];
}

export function resolveRoute({
  role = 'scaffold',
  explicitTarget = '',
  prompt = '',
  effort = '',
  settings,
  healthMap = null,
  autoFallback = false
}) {
  const inline = extractInlineOverride(prompt);
  const parsedExplicit = explicitTarget ? normalizeOverrideSpec(explicitTarget, settings) : { target: '', effort: '' };
  const parsedInline = inline.override ? normalizeOverrideSpec(inline.override, settings) : { target: '', effort: '' };
  const requested = parsedExplicit.target || parsedInline.target || '';
  const routeEntry = settings?.roleRoutes?.[role] || settings?.roleRoutes?.scaffold || { target: 'doubao::12259585282', effort: 'high' };
  const resolvedEffort =
    normalizeEffortToken(effort) ||
    parsedExplicit.effort ||
    parsedInline.effort ||
    inline.overrideEffort ||
    normalizeEffortToken(routeEntry.effort) ||
    '';

  const target = requested || routeEntry.target;
  const parsed = parseTargetRef(target);
  const builtInCfg = settings?.providers?.[parsed.provider];
  const customCfg = findCustomProvider(parsed.provider, settings);
  const extCfg = resolveExternalAgentSpec(parsed.provider === 'acp' ? parsed.model.split('/')[0] : parsed.provider, settings);
  const providerCfg = builtInCfg || customCfg || extCfg;

  if (requested && providerCfg && providerCfg.enabled === false) {
    return {
      allowed: false,
      reason: `目标平台 '${parsed.provider}' 当前已禁用 (${providerCfg.note || 'disabled in settings'})。为保护配额不自动越权执行。`,
      target,
      provider: parsed.provider,
      effort: resolvedEffort,
      cleanedPrompt: inline.cleanedPrompt
    };
  }

  let finalTarget = target;
  let finalProvider = parsed.provider;
  let fallbackFrom = '';
  const fallbacks = Array.isArray(routeEntry.fallbacks) ? routeEntry.fallbacks : [];

  // 1. Static disabled provider fallback (default role routing only)
  if (!requested && providerCfg && providerCfg.enabled === false) {
    const usable = fallbacks.find((fb) => isTargetEnabledInSettings(fb, settings));
    if (!usable) {
      return {
        allowed: false,
        reason: `角色 '${role}' 的主平台与备选平台均不可用或已禁用。`,
        target,
        provider: parsed.provider,
        effort: resolvedEffort,
        cleanedPrompt: inline.cleanedPrompt
      };
    }
    fallbackFrom = finalTarget;
    finalTarget = usable;
    finalProvider = parseTargetRef(usable).provider;
  }

  // 2. Dynamic cooldown health fallback (when healthMap is supplied & autoFallback enabled)
  if (
    autoFallback &&
    healthMap &&
    !['agy_native', 'multimodal_slot'].includes(finalProvider)
  ) {
    const now = Date.now();
    const h = healthMap[finalTarget];
    if (h && Number(h.cooldownUntil) > now) {
      const candidatePool = collectCandidateTargets(settings, { externalOnly: finalProvider !== 'agy' });
      const replacement = pickHealthyFallback({
        failedTarget: finalTarget,
        roleFallbacks: requested ? [] : fallbacks,
        candidateTargets: candidatePool,
        healthMap,
        isTargetEnabled: (cand) => isTargetEnabledInSettings(cand, settings),
        now
      });
      if (replacement) {
        fallbackFrom = fallbackFrom || finalTarget;
        finalTarget = replacement;
        finalProvider = parseTargetRef(replacement).provider;
      }
    }
  }

  return {
    allowed: true,
    target: finalTarget,
    provider: finalProvider,
    effort: resolvedEffort,
    role,
    ...(fallbackFrom ? { fallbackFrom } : {}),
    isExplicitOverride: Boolean(requested),
    cleanedPrompt: inline.cleanedPrompt
  };
}

async function runVerifyCommand(command, cwd, env) {
  if (!command || !String(command).trim()) {
    return { ran: false, passed: true, output: '' };
  }
  const sh = resolveShellExecution(command);
  try {
    const { stdout, stderr } = await execFileAsync(sh.file, sh.args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      ...sh.options
    });
    return {
      ran: true,
      passed: true,
      exitCode: 0,
      output: `${stdout || ''}\n${stderr || ''}`.trim().slice(-4000)
    };
  } catch (err) {
    return {
      ran: true,
      passed: false,
      exitCode: err.code ?? 1,
      output: `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim().slice(-4000)
    };
  }
}

export function notifyParentConversation(conversationId, message) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (!exe || !conversationId) return false;
  try {
    const child = execFile(exe, ['agentapi', 'send-message', conversationId, message], {
      env: process.env,
      timeout: 10_000,
      windowsHide: true
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

export class Cerebellum {
  #paths;
  #db;
  #memory;
  #liveTasks = new Map();

  constructor(pathsOrEnv) {
    this.#paths = pathsOrEnv?.sqlitePath ? pathsOrEnv : resolveFleetPaths(pathsOrEnv);
    this.#db = new BlackboardDB(this.#paths);
    this.#memory = new MemoryNest(this.#paths, this.settings);
  }

  get paths() {
    return this.#paths;
  }

  get settings() {
    return loadSettings(this.#paths);
  }

  get db() {
    return this.#db;
  }

  get memory() {
    return this.#memory;
  }

  get auditFilePath() {
    return join(this.#paths.pluginDataDir, 'command-audit.jsonl');
  }

  close() {
    for (const live of this.#liveTasks.values()) {
      try {
        live.controller?.abort('cerebellum_closed');
      } catch {}
    }
    this.#liveTasks.clear();
    this.#db.close();
  }

  resolveAffinityKey({ cwd, parentConversationId = '', affinityKey = '', sessionMode = 'auto', settings = this.settings }) {
    if (sessionMode === 'fresh' || settings?.execution?.reuseWorkerSessions === false || settings?.execution?.sessionScope === 'none') {
      return '';
    }
    if (affinityKey) {
      return `custom:${affinityKey}`;
    }
    const projectRoot = resolveProjectRoot(cwd);
    if (settings?.execution?.sessionScope === 'conversation') {
      let convId = String(parentConversationId || '').trim();
      if (!convId) {
        const activeFile = join(this.#paths.pluginDataDir, 'active-session.json');
        if (existsSync(activeFile)) {
          try {
            const parsed = JSON.parse(readFileSync(activeFile, 'utf8'));
            if (parsed?.conversationId && Date.now() - (parsed.updatedAt || 0) < 12 * 3600_000) {
              convId = String(parsed.conversationId).trim();
            }
          } catch {
            // ignore corrupted active-session marker
          }
        }
      }
      if (convId) return `conv:${convId}`;
    }
    return `proj:${projectRoot}`;
  }

  buildContextPack({
    runId = '',
    taskTitle = '',
    role = 'scaffold',
    depIds = [],
    cwd,
    projectRoot = '',
    isResumed = false,
    isWorktree = false,
    slot = 0
  }) {
    const projectName = basename(projectRoot || cwd || process.cwd()) || 'workspace';
    const parts = isResumed
      ? [
          `# [Fleet 同会话续接任务 · ${taskTitle || 'Ad-hoc task'}]`,
          `- Working Dir: ${cwd}`,
          `- Role: ${role}${slot > 0 ? ` (Concurrent Slot #${slot})` : ''}`
        ]
      : [
          `# [Fleet 协同项目 · ${projectName}${slot > 0 ? ` · 并发槽#${slot}` : ''}]`,
          `- Current Subtask: ${taskTitle || 'Ad-hoc task'}`,
          `- Workspace: ${cwd}`,
          `- Assigned Role: ${role}`
        ];

    if (!isResumed) {
      const resident = this.#memory.loadResidentBundle();
      if (resident.files.length > 0) {
        parts.push(
          `## Resident Rules & Guidance (Priority: queen > shared > agents)`,
          ...resident.files.map((f) => `### ${f.relPath}\n${f.content.slice(0, 1200)}`)
        );
      }
    }

    if (runId) {
      const notes = this.#db.getNotes(runId);
      const contractNotes = notes.filter((n) => n.scope === 'contract' || n.scope === 'shared');
      if (contractNotes.length > 0) {
        parts.push(
          `## L1 Blackboard Contracts & Shared Notes`,
          ...contractNotes.map((n) => `### [${n.scope}:${n.key}] (by ${n.author})\n${n.content.slice(0, 3000)}`)
        );
      }

      if (depIds.length > 0) {
        const allTasks = this.#db.listTasks(runId);
        const depOutputs = allTasks
          .filter((t) => depIds.includes(t.id))
          .map((t) => `- Task \`${t.id}\` (${t.role}, ${t.status}): ${t.outputSummary.slice(0, 1000)}${t.touchedFiles.length ? ` | files: ${t.touchedFiles.join(', ')}` : ''}`);
        if (depOutputs.length > 0) {
          parts.push(`## Upstream Dependency Results`, ...depOutputs);
        }
      }
    }

    const discipline = [
      `## Execution Discipline`,
      `- Stay strictly inside ${cwd} and fulfill the task precisely.`,
      `- Output a concise factual summary of what files you changed and what checks ran.`
    ];
    if (isWorktree) {
      discipline.push(
        `- You are operating inside an isolated Git worktree. Do NOT run git commit, git push, or switch branches — Cerebellum handles diff review and 3-way patch merge.`
      );
    }
    parts.push(...discipline);

    return parts.join('\n\n');
  }

  /**
   * P1: Single-turn ask with health tracking, secret redaction, and optional cooldown auto-fallback.
   */
  async askModel({
    target = '',
    role = 'backend',
    effort = '',
    prompt = '',
    images = [],
    systemPrompt = '',
    cwd = process.cwd(),
    timeoutMs = 90_000,
    includeReasoning = false,
    autoFallback = true,
    excludeTargets = new Set(),
    signal = null,
    onProgress = null
  } = {}) {
    const settings = this.settings;
    if (settings.enabled === false) {
      return {
        ok: false,
        disabled: true,
        code: 'FLEET_DISABLED',
        status: 'disabled',
        error: 'Fleet 协同插件当前已在控制台关闭总开关（enabled=false）。'
      };
    }

    const useFallback = autoFallback !== false && settings.mixPolicy?.autoFallbackOnCooldown !== false;
    const healthMap = this.#db.getModelHealthMap();
    const route = resolveRoute({
      role,
      explicitTarget: target,
      prompt,
      effort,
      settings,
      healthMap,
      autoFallback: useFallback
    });

    if (!route.allowed) {
      return { ok: false, error: route.reason, target: route.target };
    }

    let activeTarget = route.target;
    let fallbackFrom = route.fallbackFrom || '';
    const excluded = new Set(excludeTargets);
    excluded.add(activeTarget);
    if (fallbackFrom) excluded.add(fallbackFrom);

    const invokeOnce = async (chosenTarget) => {
      onProgress?.({ target: chosenTarget, stage: 'requesting' });
      const t0 = Date.now();
      const res = await runTargetAdapter({
        target: chosenTarget,
        prompt: route.cleanedPrompt,
        images,
        effort: effort || route.effort || '',
        systemPrompt,
        cwd,
        permission: 'read-only',
        toolsEnabled: false,
        allowWeb: false,
        timeoutMs,
        signal,
        settings,
        paths: this.paths
      });
      const elapsed = res.durationMs || (Date.now() - t0);
      if (res.ok) {
        this.#db.recordTargetSuccess(chosenTarget, elapsed);
      } else if (!signal?.aborted) {
        this.#db.recordTargetFailure(chosenTarget, redactSecrets(res.error || 'failed', settings));
      }
      return { ...res, durationMs: elapsed };
    };

    let res = await invokeOnce(activeTarget);
    if (!res.ok && !signal?.aborted && useFallback && isTransientOrFallbackError(res.error)) {
      const latestHealth = this.#db.getModelHealthMap();
      const roleEntry = settings?.roleRoutes?.[role];
      const explicitProv = route.isExplicitOverride ? parseTargetRef(activeTarget).provider : '';
      const rawCandidates = collectCandidateTargets(settings, { externalOnly: parseTargetRef(activeTarget).provider !== 'agy' });
      const scopedCandidates = explicitProv
        ? rawCandidates.filter((c) => parseTargetRef(c).provider === explicitProv)
        : rawCandidates;
      const scopedRoleFallbacks = (Array.isArray(roleEntry?.fallbacks) ? roleEntry.fallbacks : []).filter(
        (fb) => !explicitProv || parseTargetRef(fb).provider === explicitProv
      );
      const nextTarget = pickHealthyFallback({
        failedTarget: activeTarget,
        roleFallbacks: scopedRoleFallbacks,
        candidateTargets: scopedCandidates,
        healthMap: latestHealth,
        excludeTargets: excluded,
        isTargetEnabled: (cand) => isTargetEnabledInSettings(cand, settings)
      });
      if (nextTarget) {
        fallbackFrom = fallbackFrom || activeTarget;
        activeTarget = nextTarget;
        excluded.add(nextTarget);
        res = await invokeOnce(activeTarget);
      }
    }

    const reasoningText = String(res.reasoning || '');
    const out = {
      ok: Boolean(res.ok),
      target: activeTarget,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      provider: res.provider || parseTargetRef(activeTarget).provider,
      modelId: res.modelId || parseTargetRef(activeTarget).model,
      modelName: res.modelName || activeTarget,
      effort: res.effort || effort || route.effort || 'default',
      text: res.text || '',
      reasoningChars: reasoningText.length,
      ...(includeReasoning && reasoningText ? { reasoning: reasoningText } : {}),
      durationMs: res.durationMs || 0,
      ...(res.error ? { error: redactSecrets(res.error, settings) } : {})
    };
    return out;
  }

  /**
   * P2: Heterogeneous multi-model concurrent blind review with `quorum` early stopping and auto-fallback.
   */
  async parallelReview({
    prompt,
    targets = [],
    systemPrompt = '',
    effort = '',
    quorum = 0,
    timeoutMs = 90_000,
    includeReasoning = false,
    autoFallback = true,
    cwd = process.cwd(),
    onProgress = null
  } = {}) {
    const settings = this.settings;
    if (settings.enabled === false) {
      return {
        ok: false,
        disabled: true,
        code: 'FLEET_DISABLED',
        status: 'disabled',
        error: 'Fleet 协同插件当前已在控制台关闭总开关（enabled=false）。'
      };
    }

    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, error: 'prompt 不能为空' };
    }

    const healthMap = this.#db.getModelHealthMap();
    const now = Date.now();
    let selectedTargets = (Array.isArray(targets) ? targets : [])
      .map((t) => normalizeOverrideSpec(t, settings).target)
      .filter(Boolean)
      .slice(0, 8);

    // Auto-select up to 3 healthy heterogeneous model families if caller omitted explicit targets
    if (selectedTargets.length === 0) {
      const preferred = Array.isArray(settings.mixPolicy?.blindReviewPreferred)
        ? settings.mixPolicy.blindReviewPreferred
        : [];
      const allPool = [...preferred, ...collectCandidateTargets(settings, { externalOnly: true })];
      const usedFamilies = new Set();
      for (const cand of allPool) {
        if (selectedTargets.length >= 3) break;
        if (!isTargetEnabledInSettings(cand, settings)) continue;
        if (healthMap[cand] && Number(healthMap[cand].cooldownUntil) > now) continue;
        const fam = normalizeModelFamily(cand) || cand;
        if (usedFamilies.has(fam) && allPool.length > 3) continue;
        usedFamilies.add(fam);
        selectedTargets.push(cand);
      }
      if (selectedTargets.length === 0) {
        selectedTargets = ['doubao::12263429378', 'doubao::5577991426', 'doubao::5102'];
      }
    }

    const effectiveQuorum =
      Number(quorum) > 0 ? Math.min(selectedTargets.length, Math.floor(Number(quorum))) : 0;
    const sharedExclusions = new Set(selectedTargets);
    const controllers = selectedTargets.map(() => new AbortController());
    const results = new Array(selectedTargets.length);
    let succeeded = 0;
    let quorumAborted = false;

    const defaultSys =
      systemPrompt ||
      'You are an independent blind reviewer. Analyze risks, edge cases, architecture trade-offs, and bugs concisely and objectively.';

    await Promise.all(
      selectedTargets.map(async (tgt, idx) => {
        onProgress?.({ progress: idx + 1, total: selectedTargets.length, message: `并发盲评请求: ${tgt}` });
        try {
          const res = await this.askModel({
            target: tgt,
            prompt: cleanPrompt,
            systemPrompt: defaultSys,
            effort,
            cwd,
            timeoutMs,
            includeReasoning,
            autoFallback,
            excludeTargets: sharedExclusions,
            signal: controllers[idx].signal
          });

          if (controllers[idx].signal.aborted && controllers[idx].signal.reason === 'quorum_reached') {
            results[idx] = { target: tgt, ok: false, skipped: 'quorum_reached' };
            return;
          }

          results[idx] = res;
          if (res.ok) {
            succeeded += 1;
            onProgress?.({ progress: succeeded, total: effectiveQuorum || selectedTargets.length, message: `已完成: ${res.target}` });
            if (effectiveQuorum > 0 && succeeded >= effectiveQuorum && !quorumAborted) {
              quorumAborted = true;
              controllers.forEach((ctrl, j) => {
                if (j !== idx && !results[j]) {
                  ctrl.abort('quorum_reached');
                }
              });
            }
          }
        } catch (err) {
          if (controllers[idx].signal.aborted && controllers[idx].signal.reason === 'quorum_reached') {
            results[idx] = { target: tgt, ok: false, skipped: 'quorum_reached' };
          } else {
            results[idx] = {
              target: tgt,
              ok: false,
              error: redactSecrets(err?.message || String(err), settings)
            };
          }
        }
      })
    );

    const okOverall = effectiveQuorum > 0 ? succeeded >= effectiveQuorum : succeeded > 0;
    return {
      ok: okOverall,
      targetsRequested: selectedTargets,
      succeededCount: succeeded,
      ...(effectiveQuorum > 0 ? { quorum: effectiveQuorum, quorumReached: succeeded >= effectiveQuorum } : {}),
      results
    };
  }

  async dispatchTask({
    runId = '',
    taskId = '',
    title = '',
    role = 'scaffold',
    prompt,
    images = [],
    cwd,
    target = '',
    effort = '',
    permission = 'workspace-write',
    isolation = 'shared',
    verifyCmd = '',
    sessionId = '',
    reworkTaskId = '',
    parentConversationId = '',
    affinityKey = '',
    sessionMode = 'auto',
    deps = [],
    maxRepairAttempts,
    timeoutMs,
    idleTimeoutMs,
    waitMs,
    reviewBeforeMerge,
    mergeStrategy = '',
    autoFallback = true,
    onProgress = null
  }) {
    const settings = this.settings;
    if (settings.enabled === false) {
      return {
        ok: false,
        disabled: true,
        code: 'FLEET_DISABLED',
        status: 'disabled',
        error: 'Fleet 协同插件当前已在控制台关闭总开关（enabled=false）。请直接使用 Antigravity 原生能力处理，无需调用 fleet_* 工具。'
      };
    }

    const resolvedCwd = resolve(cwd || process.cwd());
    const projectRoot = resolveProjectRoot(resolvedCwd);
    const actualRunId = runId || `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const actualTaskId = taskId || `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    if (!this.#db.getRun(actualRunId)) {
      this.#db.createRun({
        id: actualRunId,
        goal: title || String(prompt || '').slice(0, 120),
        cwd: resolvedCwd,
        parentConversationId,
        status: 'running'
      });
    }

    const useFallback = autoFallback !== false && settings.mixPolicy?.autoFallbackOnCooldown !== false;
    const healthMap = this.#db.getModelHealthMap();
    const route = resolveRoute({
      role,
      explicitTarget: target,
      prompt,
      effort,
      settings,
      healthMap,
      autoFallback: useFallback
    });

    if (!route.allowed) {
      this.#db.upsertTask({
        id: actualTaskId,
        runId: actualRunId,
        title: title || actualTaskId,
        role,
        target: route.target,
        status: 'blocked',
        deps,
        error: route.reason,
        startedAt: Date.now(),
        finishedAt: Date.now()
      });
      this.#db.appendEvent({ runId: actualRunId, taskId: actualTaskId, type: 'task_blocked', payload: { reason: route.reason } });
      return { ok: false, runId: actualRunId, taskId: actualTaskId, status: 'blocked', error: route.reason };
    }

    const taskController = new AbortController();
    const liveEntry = {
      runId: actualRunId,
      taskId: actualTaskId,
      controller: taskController,
      promise: null,
      waiters: new Set()
    };
    const notifyWaiters = () => {
      for (const w of liveEntry.waiters) {
        try { w(); } catch {}
      }
    };

    const runCore = async () => {
      let activeTarget = route.target;
      let activeProvider = route.provider;
      let fallbackFrom = route.fallbackFrom || '';

      const computedAffinityKey =
        !sessionId && !['agy_native', 'multimodal_slot'].includes(activeProvider)
          ? this.resolveAffinityKey({
              cwd: resolvedCwd,
              parentConversationId,
              affinityKey,
              sessionMode,
              settings
            })
          : '';

      const leasedSlot = computedAffinityKey
        ? this.#db.acquireSessionSlot({
            affinityKey: computedAffinityKey,
            provider: activeProvider,
            leaseOwner: actualTaskId
          })
        : null;

      let leaseReleased = false;
      const finishLease = (opts = {}) => {
        if (!leasedSlot || leaseReleased) return;
        leaseReleased = true;
        this.#db.releaseSessionSlot({
          affinityKey: leasedSlot.affinityKey,
          provider: leasedSlot.provider,
          slot: leasedSlot.slot,
          ...opts
        });
      };

      try {
        // P2: Reuse active pending_review worktree when reworking with reworkTaskId or sessionId
        const priorWtTask =
          reworkTaskId || sessionId
            ? this.#db.findActiveWorktreeTask({ taskId: reworkTaskId, sessionId })
            : null;
        const priorWtInfo = priorWtTask?.meta?.worktreeInfo || (priorWtTask?.worktreePath ? {
          worktreePath: priorWtTask.worktreePath,
          repoRoot: resolveProjectRoot(priorWtTask.worktreePath),
          branch: priorWtTask.meta?.branch || '',
          baseHead: priorWtTask.meta?.baseHead || ''
        } : null);

        const workspace = acquireWorkspace({
          cwd: resolvedCwd,
          runId: actualRunId,
          taskId: actualTaskId,
          isolation,
          reuseWorktree: priorWtInfo
        });

        const workdir = workspace.workdir;
        const checkpoint = workspace.mode === 'shared' ? captureCheckpoint(workdir, actualTaskId) : { ok: false, ref: '' };
        const initialSessionId = sessionId || priorWtTask?.sessionId || leasedSlot?.sessionId || '';
        const sessionHistory = Array.isArray(leasedSlot?.history) ? leasedSlot.history : [];
        const isResumed = Boolean(
          (sessionId || priorWtTask?.sessionId) ||
          (leasedSlot?.reused && (initialSessionId || sessionHistory.length > 0))
        );

        const holdForReview =
          workspace.mode === 'worktree' &&
          Boolean(reviewBeforeMerge !== undefined ? reviewBeforeMerge : settings.execution?.reviewBeforeMerge);
        const chosenMergeStrategy =
          mergeStrategy || settings.execution?.worktreeMergeStrategy || 'apply';

        this.#db.upsertTask({
          id: actualTaskId,
          runId: actualRunId,
          title: title || actualTaskId,
          role,
          target: activeTarget,
          status: 'running',
          deps,
          workspaceMode: workspace.mode,
          worktreePath: workspace.worktreePath || '',
          checkpointRef: checkpoint.ref || '',
          sessionId: initialSessionId,
          verifyCmd,
          startedAt: Date.now(),
          meta: {
            sessionSlot: leasedSlot ? leasedSlot.slot : null,
            sessionReused: isResumed,
            affinityKey: computedAffinityKey,
            ...(fallbackFrom ? { fallbackFrom } : {}),
            ...(workspace.mode === 'worktree'
              ? {
                  worktreeState: 'active',
                  worktreeInfo: {
                    repoRoot: workspace.repoRoot,
                    worktreePath: workspace.worktreePath,
                    branch: workspace.branch,
                    baseHead: workspace.baseHead
                  }
                }
              : {})
          }
        });
        this.#db.appendEvent({
          runId: actualRunId,
          taskId: actualTaskId,
          type: 'task_started',
          payload: {
            role,
            target: activeTarget,
            ...(fallbackFrom ? { fallbackFrom } : {}),
            workdir,
            workspaceMode: workspace.mode,
            sessionSlot: leasedSlot ? leasedSlot.slot : null,
            sessionReused: isResumed
          }
        });

        const effTimeout = timeoutMs || settings.execution?.defaultTimeoutMs || 600_000;
        const effIdle = idleTimeoutMs || settings.execution?.idleTimeoutMs || 180_000;
        const effectivePermission = verifyCmd && permission === 'workspace-write' ? 'workspace-exec' : permission;

        let progressStep = 0;
        const emitDelta = (evt) => {
          if (evt.type !== 'cli_heartbeat') {
            this.#db.appendEvent({ runId: actualRunId, taskId: actualTaskId, type: 'stream_delta', payload: evt });
            if (evt.type === 'tool_start' || evt.type === 'tool_end') {
              progressStep += 1;
              onProgress?.({
                progress: progressStep,
                message: `[${actualTaskId}] ${evt.type}: ${evt.tool || evt.name || ''}`
              });
            }
          }
        };

        // P1: Cross-process SQLite approval gate for high-risk commands / sensitive paths
        const handleApprovalRequest =
          settings.execution?.interactiveApproval === false
            ? null
            : async (reqMeta) => {
                const approval = this.#db.createApproval({
                  runId: actualRunId,
                  taskId: actualTaskId,
                  toolName: reqMeta.toolName || 'tool',
                  permission: reqMeta.permission || effectivePermission,
                  riskLevel: reqMeta.riskLevel || 'high',
                  summary: reqMeta.summary || reqMeta.toolName,
                  reason: reqMeta.reason || 'High-risk operation requires confirmation',
                  args: reqMeta.args || {}
                });
                this.#db.updateTask(actualTaskId, {
                  status: 'waiting_approval',
                  meta: { pendingApprovalId: approval.id }
                });
                this.#db.appendEvent({
                  runId: actualRunId,
                  taskId: actualTaskId,
                  type: 'approval_requested',
                  payload: { approvalId: approval.id, summary: approval.summary, reason: approval.reason }
                });
                onProgress?.({ progress: progressStep, message: `[等待审批] ${approval.summary}` });
                notifyWaiters();

                const decision = await this.#db.waitForApproval(approval.id, {
                  timeoutMs: 120_000,
                  signal: taskController.signal
                });

                this.#db.updateTask(actualTaskId, {
                  status: 'running',
                  meta: { pendingApprovalId: '' }
                });
                this.#db.appendEvent({
                  runId: actualRunId,
                  taskId: actualTaskId,
                  type: 'approval_resolved',
                  payload: { approvalId: approval.id, decision }
                });
                notifyWaiters();
                return decision;
              };

        const contextPack = this.buildContextPack({
          runId: actualRunId,
          taskTitle: title || actualTaskId,
          role,
          depIds: deps,
          cwd: workdir,
          projectRoot,
          isResumed,
          isWorktree: workspace.mode === 'worktree',
          slot: leasedSlot?.slot ?? 0
        });

        let fullPrompt = `${contextPack}\n\n---\n\n# Current Assignment\n${route.cleanedPrompt}`;
        let usedResumedSession = isResumed;
        let usedHistory = sessionHistory;

        onProgress?.({ progress: 1, message: `[${actualTaskId}] 已派发至 ${activeTarget}` });

        const runWorkerOnce = async (chosenTarget, sessId, hist) => {
          const t0 = Date.now();
          const res = await runTargetAdapter({
            target: chosenTarget,
            prompt: fullPrompt,
            images,
            cwd: workdir,
            effort: effort || route.effort,
            permission: effectivePermission,
            sessionId: sessId,
            history: hist,
            timeoutMs: effTimeout,
            idleTimeoutMs: effIdle,
            settings,
            paths: this.paths,
            auditFile: this.auditFilePath,
            signal: taskController.signal,
            onApprovalRequest: handleApprovalRequest,
            onEvent: emitDelta
          });
          const elapsed = res.durationMs || (Date.now() - t0);
          if (res.ok) {
            this.#db.recordTargetSuccess(chosenTarget, elapsed);
          } else if (!taskController.signal.aborted) {
            this.#db.recordTargetFailure(chosenTarget, redactSecrets(res.error || 'failed', settings));
          }
          return res;
        };

        let adapterResult = await runWorkerOnce(activeTarget, initialSessionId, usedHistory);

        // Self-heal first if cached session/history was rejected upstream (unless it is an explicit 429/503 rate-limit cooldown)
        if (
          !adapterResult.ok &&
          !taskController.signal.aborted &&
          !sessionId &&
          leasedSlot?.reused &&
          (leasedSlot?.sessionId || usedHistory.length > 0) &&
          parseCooldownUntil(adapterResult.error) === 0
        ) {
          this.#db.appendEvent({
            runId: actualRunId,
            taskId: actualTaskId,
            type: 'session_resume_fallback',
            payload: {
              provider: activeProvider,
              slot: leasedSlot.slot,
              staleSessionId: leasedSlot.sessionId,
              error: redactSecrets(adapterResult.error || '', settings)
            }
          });
          usedResumedSession = false;
          usedHistory = [];
          const freshPack = this.buildContextPack({
            runId: actualRunId,
            taskTitle: title || actualTaskId,
            role,
            depIds: deps,
            cwd: workdir,
            projectRoot,
            isResumed: false,
            isWorktree: workspace.mode === 'worktree',
            slot: leasedSlot.slot
          });
          fullPrompt = `${freshPack}\n\n---\n\n# Current Assignment\n${route.cleanedPrompt}`;
          adapterResult = await runWorkerOnce(activeTarget, '', []);
        }

        // P1: Runtime cooldown / 429 / 503 / timeout automatic healthy fallback
        if (
          !adapterResult.ok &&
          !taskController.signal.aborted &&
          useFallback &&
          isTransientOrFallbackError(adapterResult.error)
        ) {
          const latestHealth = this.#db.getModelHealthMap();
          const roleEntry = settings?.roleRoutes?.[role];
          const explicitProv = route.isExplicitOverride ? activeProvider : '';
          const rawCandidates = collectCandidateTargets(settings, { externalOnly: activeProvider !== 'agy' });
          const scopedCandidates = explicitProv
            ? rawCandidates.filter((c) => parseTargetRef(c).provider === explicitProv)
            : rawCandidates;
          const scopedRoleFallbacks = (Array.isArray(roleEntry?.fallbacks) ? roleEntry.fallbacks : []).filter(
            (fb) => !explicitProv || parseTargetRef(fb).provider === explicitProv
          );
          const backupTarget = pickHealthyFallback({
            failedTarget: activeTarget,
            roleFallbacks: scopedRoleFallbacks,
            candidateTargets: scopedCandidates,
            healthMap: latestHealth,
            excludeTargets: new Set([activeTarget, ...(fallbackFrom ? [fallbackFrom] : [])]),
            isTargetEnabled: (cand) => isTargetEnabledInSettings(cand, settings)
          });
          if (backupTarget) {
            const prevFailed = activeTarget;
            fallbackFrom = fallbackFrom || prevFailed;
            activeTarget = backupTarget;
            activeProvider = parseTargetRef(backupTarget).provider;
            this.#db.appendEvent({
              runId: actualRunId,
              taskId: actualTaskId,
              type: 'model_cooldown_fallback',
              payload: { from: prevFailed, to: activeTarget, reason: redactSecrets(adapterResult.error || '', settings) }
            });
            onProgress?.({ progress: progressStep + 1, message: `[自动健康降级] ${prevFailed} -> ${activeTarget}` });
            usedResumedSession = false;
            adapterResult = await runWorkerOnce(activeTarget, '', []);
          }
        }

        if (!adapterResult.ok) {
          if (workspace.mode === 'worktree' && !workspace.reusedWorktree) {
            removeWorktree(workspace);
          }
          const cleanErr = redactSecrets(
            taskController.signal.aborted ? 'Task cancelled' : (adapterResult.error || 'Worker execution failed'),
            settings
          );
          const failStatus = taskController.signal.aborted ? 'cancelled' : 'failed';
          finishLease({ reset: Boolean(!sessionId && leasedSlot?.reused && leasedSlot?.sessionId) });
          this.#db.updateTask(actualTaskId, {
            status: failStatus,
            target: activeTarget,
            sessionId: adapterResult.sessionId || initialSessionId || '',
            error: cleanErr,
            finishedAt: Date.now(),
            meta: {
              ...(workspace.mode === 'worktree' && !workspace.reusedWorktree ? { worktreeState: 'discarded' } : {})
            }
          });
          this.#db.appendEvent({ runId: actualRunId, taskId: actualTaskId, type: 'task_failed', payload: { error: cleanErr } });
          return {
            ok: false,
            runId: actualRunId,
            taskId: actualTaskId,
            target: activeTarget,
            ...(fallbackFrom ? { fallbackFrom } : {}),
            sessionId: adapterResult.sessionId || '',
            sessionSlot: leasedSlot ? leasedSlot.slot : null,
            sessionReused: usedResumedSession,
            affinityKey: computedAffinityKey,
            status: failStatus,
            error: cleanErr
          };
        }

        // Mechanical Verification Gate (Cerebellum zero-token verify + auto --resume repair)
        let verifyRes = { ran: false, passed: true, output: '' };
        let repairCount = 0;
        let latestText = adapterResult.text || '';
        let activeSession = adapterResult.sessionId || initialSessionId || '';
        const repairBudget = maxRepairAttempts ?? settings.execution?.maxRepairAttempts ?? 1;
        const cleanEnv = buildCleanChildEnv(process.env);
        const repairHistory = [
          ...usedHistory,
          { role: 'user', content: fullPrompt },
          ...(latestText ? [{ role: 'assistant', content: latestText }] : [])
        ];

        if (verifyCmd) {
          onProgress?.({ progress: progressStep + 1, message: `[${actualTaskId}] 执行机械门禁验证: ${verifyCmd}` });
          verifyRes = await runVerifyCommand(verifyCmd, workdir, cleanEnv);
          while (!verifyRes.passed && repairCount < repairBudget && activeSession && !taskController.signal.aborted) {
            repairCount += 1;
            this.#db.appendEvent({
              runId: actualRunId,
              taskId: actualTaskId,
              type: 'verify_repair_attempt',
              payload: { attempt: repairCount, verifyCmd, output: verifyRes.output.slice(0, 800) }
            });
            const repairPrompt = `Mechanical verification failed for command \`${verifyCmd}\` (exit ${verifyRes.exitCode}).\nFix the issue in ${workdir} so the command passes, then briefly report the fix.\n\nError output:\n\`\`\`\n${verifyRes.output}\n\`\`\``;
            const retryRes = await runTargetAdapter({
              target: activeTarget,
              prompt: repairPrompt,
              cwd: workdir,
              effort: effort || route.effort,
              permission: effectivePermission,
              sessionId: activeSession,
              history: repairHistory,
              timeoutMs: effTimeout,
              idleTimeoutMs: effIdle,
              settings,
              paths: this.paths,
              auditFile: this.auditFilePath,
              signal: taskController.signal,
              onApprovalRequest: handleApprovalRequest
            });
            if (retryRes.sessionId) activeSession = retryRes.sessionId;
            if (retryRes.text) {
              latestText = retryRes.text;
              repairHistory.push({ role: 'user', content: repairPrompt }, { role: 'assistant', content: retryRes.text });
            }
            verifyRes = await runVerifyCommand(verifyCmd, workdir, cleanEnv);
          }
        }

        let touched = adapterResult.touchedFiles?.length ? adapterResult.touchedFiles : listChangedFiles(workdir);
        let mergeError = '';
        let diffSummary = null;
        let nextWorktreeState = workspace.mode === 'worktree' ? 'merged' : '';

        if (workspace.mode === 'worktree') {
          if (holdForReview) {
            // P2: Hold isolated worktree in `pending_review` state for Brain/User diff inspection, rework, or 3-way merge
            nextWorktreeState = 'active';
            diffSummary = inspectWorktreeDiff(workspace.worktreePath, {
              baseHead: workspace.baseHead,
              maxChars: 12_000
            });
            if (diffSummary.files?.length) touched = diffSummary.files;
          } else {
            const mergeRes = mergeWorktreeChanges({
              repoRoot: workspace.repoRoot,
              worktreePath: workspace.worktreePath,
              branch: workspace.branch,
              baseHead: workspace.baseHead,
              strategy: chosenMergeStrategy,
              commitMessage: `fleet(${actualRunId}): ${title || actualTaskId}`,
              cleanup: true
            });
            if (!mergeRes.ok) {
              mergeError = mergeRes.error;
              nextWorktreeState = 'conflict';
            }
            if (mergeRes.files?.length) touched = mergeRes.files;
          }
        }

        const finalOk = verifyRes.passed && !mergeError;
        const finalStatus = !finalOk
          ? 'failed'
          : holdForReview
            ? 'pending_review'
            : 'completed';
        const summary = latestText.slice(0, 4000);
        const errorMsg = mergeError || (!verifyRes.passed ? `Verification failed (${verifyCmd}):\n${verifyRes.output}` : '');

        finishLease({
          sessionId: activeSession,
          target: activeTarget,
          turnPair: {
            user: `[${role}:${title || actualTaskId}] ${route.cleanedPrompt.slice(0, 600)}`,
            assistant: latestText.slice(0, 1200)
          }
        });

        this.#db.updateTask(actualTaskId, {
          target: activeTarget,
          status: finalStatus,
          sessionId: activeSession,
          verifyPassed: verifyRes.ran ? verifyRes.passed : null,
          repairAttempts: repairCount,
          touchedFiles: touched,
          outputSummary: summary,
          error: errorMsg,
          finishedAt: Date.now(),
          meta: {
            sessionSlot: leasedSlot ? leasedSlot.slot : null,
            sessionReused: usedResumedSession,
            affinityKey: computedAffinityKey,
            ...(fallbackFrom ? { fallbackFrom } : {}),
            ...(workspace.mode === 'worktree' ? { worktreeState: nextWorktreeState } : {})
          }
        });
        this.#db.putNote({
          runId: actualRunId,
          scope: 'task_output',
          key: actualTaskId,
          author: `${role}(${activeTarget})`,
          content: `${summary}\n\nTouched: ${touched.join(', ') || '(none)'}\nVerify: ${verifyRes.ran ? (verifyRes.passed ? 'PASSED' : 'FAILED') : 'skipped'}${holdForReview ? `\nWorktree pending review: ${workspace.worktreePath}` : ''}`
        });
        this.#db.appendEvent({
          runId: actualRunId,
          taskId: actualTaskId,
          type: finalOk ? (holdForReview ? 'task_pending_review' : 'task_completed') : 'task_failed',
          payload: {
            target: activeTarget,
            ...(fallbackFrom ? { fallbackFrom } : {}),
            durationMs: adapterResult.durationMs,
            verifyPassed: verifyRes.passed,
            repairCount,
            touched,
            worktreeState: nextWorktreeState,
            sessionSlot: leasedSlot ? leasedSlot.slot : null,
            sessionReused: usedResumedSession
          }
        });

        if (!runId) {
          this.#db.updateRun(actualRunId, { status: finalStatus, summary });
        }

        return {
          ok: finalOk,
          runId: actualRunId,
          taskId: actualTaskId,
          role,
          target: activeTarget,
          ...(fallbackFrom ? { fallbackFrom } : {}),
          effort: adapterResult.effort || route.effort || 'default',
          modelName: adapterResult.modelName || activeTarget,
          sessionId: activeSession,
          sessionSlot: leasedSlot ? leasedSlot.slot : null,
          sessionReused: usedResumedSession,
          affinityKey: computedAffinityKey,
          status: finalStatus,
          ...(workspace.mode === 'worktree'
            ? {
                worktreePath: workspace.worktreePath,
                worktreeState: nextWorktreeState,
                ...(diffSummary ? { diffSummary } : {})
              }
            : {}),
          delegationRequired: Boolean(adapterResult.delegationRequired),
          verifyRan: verifyRes.ran,
          verifyPassed: verifyRes.passed,
          verifyOutput: verifyRes.output,
          repairAttempts: repairCount,
          touchedFiles: touched,
          text: latestText,
          checkpointRef: checkpoint.ref || '',
          error: errorMsg
        };
      } finally {
        finishLease();
        this.#liveTasks.delete(actualTaskId);
        notifyWaiters();
      }
    };

    const promise = runCore();
    liveEntry.promise = promise;
    this.#liveTasks.set(actualTaskId, liveEntry);

    // P2: Optional `waitMs` time-budget (0 = immediate background launch; >0 = wait up to waitMs or until waiting_approval)
    if (waitMs !== undefined && waitMs !== null) {
      const budget = Math.max(0, Number(waitMs) || 0);
      if (budget === 0) {
        promise.catch(() => {});
        return {
          ok: true,
          async: true,
          runId: actualRunId,
          taskId: actualTaskId,
          target: route.target,
          status: 'running',
          message: `Task '${actualTaskId}' launched asynchronously. Poll or wait via fleet_run_inspect({ action: "wait_task", taskId: "${actualTaskId}" }).`
        };
      }
      return this.waitTask(actualTaskId, { waitMs: budget });
    }

    return promise;
  }

  /**
   * P2: Wait up to `waitMs` for a live task to complete or enter `waiting_approval`.
   */
  async waitTask(taskId, { waitMs = 60_000 } = {}) {
    const live = this.#liveTasks.get(taskId);
    if (!live) {
      const saved = this.#db.getTask(taskId);
      if (!saved) return { ok: false, error: `Task not found: ${taskId}` };
      return {
        ok: saved.status === 'completed' || saved.status === 'pending_review',
        runId: saved.runId,
        taskId: saved.id,
        status: saved.status,
        task: saved,
        pendingApprovals: this.#db.listApprovals({ status: 'pending' }).filter((a) => a.taskId === taskId)
      };
    }

    const cur = this.#db.getTask(taskId);
    const activePending = this.#db.listApprovals({ status: 'pending' }).filter((a) => a.taskId === taskId);
    if (cur?.status === 'waiting_approval' && activePending.length > 0) {
      return {
        ok: true,
        runId: cur.runId,
        taskId,
        status: 'waiting_approval',
        task: cur,
        pendingApprovals: activePending
      };
    }

    const budget = Math.max(50, Math.min(150_000, Number(waitMs) || 60_000));
    let timer;
    let unsub;
    const settled = await Promise.race([
      live.promise.then((res) => ({ done: true, res })),
      new Promise((resolveWait) => {
        const onState = () => {
          const snapshot = this.#db.getTask(taskId);
          if (snapshot?.status === 'waiting_approval') {
            resolveWait({ done: false, approvalPause: true });
          }
        };
        live.waiters.add(onState);
        unsub = () => live.waiters.delete(onState);
        timer = setTimeout(() => resolveWait({ done: false, timeout: true }), budget);
        timer.unref?.();
      })
    ]);
    if (timer) clearTimeout(timer);
    if (unsub) unsub();

    if (settled.done) {
      return settled.res;
    }

    const latest = this.#db.getTask(taskId);
    return {
      ok: true,
      async: true,
      runId: latest?.runId || live.runId,
      taskId,
      status: latest?.status || 'running',
      task: latest,
      pendingApprovals: this.#db.listApprovals({ status: 'pending' }).filter((a) => a.taskId === taskId)
    };
  }

  cancelTask(taskId) {
    const live = this.#liveTasks.get(taskId);
    this.#db.cancelTaskApprovals(taskId, 'task cancelled');
    if (live) {
      live.controller.abort('cancelled_by_user');
      return { ok: true, taskId, status: 'cancelling' };
    }
    const existing = this.#db.getTask(taskId);
    if (!existing) return { ok: false, error: `Task not found: ${taskId}` };
    if (existing.status === 'running' || existing.status === 'waiting_approval' || existing.status === 'pending') {
      this.#db.updateTask(taskId, { status: 'cancelled', finishedAt: Date.now(), error: 'Cancelled by user' });
    }
    return { ok: true, taskId, status: 'cancelled' };
  }

  /**
   * P2: Inspect unified diff of an active `pending_review` or conflict task worktree.
   */
  inspectTaskDiff(taskId, { file = '', maxChars = 60_000 } = {}) {
    const task = this.#db.getTask(taskId);
    if (!task) return { ok: false, error: `Task not found: ${taskId}` };
    const wtInfo = task.meta?.worktreeInfo;
    const wtPath = wtInfo?.worktreePath || task.worktreePath;
    if (!wtPath) {
      return { ok: false, error: `Task '${taskId}' does not have an isolated worktree.` };
    }
    const diff = inspectWorktreeDiff(wtPath, {
      baseHead: wtInfo?.baseHead || '',
      file,
      maxChars
    });
    return {
      ...diff,
      taskId: task.id,
      runId: task.runId,
      worktreeState: task.meta?.worktreeState || 'unknown'
    };
  }

  /**
   * P2: Merge a reviewed `pending_review` (or conflict-resolved) task worktree back into the main workspace.
   */
  mergeTaskWorktree(taskId, { strategy = '', commitMessage = '' } = {}) {
    const task = this.#db.getTask(taskId);
    if (!task) return { ok: false, error: `Task not found: ${taskId}` };
    const wtInfo = task.meta?.worktreeInfo;
    const wtPath = wtInfo?.worktreePath || task.worktreePath;
    if (!wtPath || !existsSync(wtPath)) {
      return { ok: false, error: `Active worktree directory no longer exists for task '${taskId}'` };
    }
    const repoRoot = wtInfo?.repoRoot || resolveProjectRoot(wtPath);
    const chosenStrategy = strategy || this.settings.execution?.worktreeMergeStrategy || 'apply';
    const res = mergeWorktreeChanges({
      repoRoot,
      worktreePath: wtPath,
      branch: wtInfo?.branch || '',
      baseHead: wtInfo?.baseHead || '',
      strategy: chosenStrategy,
      commitMessage: commitMessage || `fleet(${task.runId}): ${task.title || task.id}`,
      cleanup: true
    });

    if (res.ok) {
      this.#db.updateTask(taskId, {
        status: 'completed',
        touchedFiles: res.files?.length ? res.files : task.touchedFiles,
        error: '',
        meta: { worktreeState: 'merged' }
      });
      this.#db.appendEvent({
        runId: task.runId,
        taskId: task.id,
        type: 'worktree_merged',
        payload: { strategy: chosenStrategy, files: res.files || [] }
      });
    } else {
      this.#db.updateTask(taskId, {
        error: res.error || 'Worktree merge conflict',
        meta: { worktreeState: 'conflict' }
      });
    }
    return { ...res, taskId: task.id, runId: task.runId };
  }

  /**
   * P2: Discard an active task worktree and clean up its temporary branch.
   */
  discardTaskWorktree(taskId) {
    const task = this.#db.getTask(taskId);
    if (!task) return { ok: false, error: `Task not found: ${taskId}` };
    const wtInfo = task.meta?.worktreeInfo;
    const wtPath = wtInfo?.worktreePath || task.worktreePath;
    const repoRoot = wtInfo?.repoRoot || (wtPath && existsSync(wtPath) ? resolveProjectRoot(wtPath) : '');
    if (repoRoot && wtPath) {
      discardWorktree({
        repoRoot,
        worktreePath: wtPath,
        branch: wtInfo?.branch || ''
      });
    }
    this.#db.updateTask(taskId, {
      status: 'discarded',
      meta: { worktreeState: 'discarded' }
    });
    this.#db.appendEvent({
      runId: task.runId,
      taskId: task.id,
      type: 'worktree_discarded',
      payload: { worktreePath: wtPath || '' }
    });
    return { ok: true, discarded: true, taskId: task.id, runId: task.runId };
  }

  /**
   * Execute a DAG of tasks across waves with bounded concurrency and automatic L1 blackboard wiring.
   */
  async runDag({
    goal,
    contract = '',
    cwd,
    tasks = [],
    maxConcurrency,
    parentConversationId = '',
    reviewBeforeMerge,
    mergeStrategy = '',
    onProgress = null,
    async: runAsync = false
  }) {
    const settings = this.settings;
    if (settings.enabled === false) {
      return {
        ok: false,
        disabled: true,
        code: 'FLEET_DISABLED',
        status: 'disabled',
        error: 'Fleet 协同插件当前已在控制台关闭总开关（enabled=false）。请直接使用 Antigravity 原生能力处理，无需调用 fleet_* 工具。'
      };
    }

    if (!Array.isArray(tasks) || tasks.length === 0) {
      return { ok: false, error: 'DAG requires a non-empty tasks array' };
    }

    const ids = new Set(tasks.map((t) => t.id));
    if (ids.size !== tasks.length) {
      return { ok: false, error: 'Duplicate task ids in DAG' };
    }
    for (const t of tasks) {
      for (const dep of t.deps || []) {
        if (!ids.has(dep)) {
          return { ok: false, error: `Task '${t.id}' depends on unknown task '${dep}'` };
        }
      }
    }

    // Cycle check via Kahn's algorithm
    const indeg = new Map(tasks.map((t) => [t.id, (t.deps || []).length]));
    const queue = tasks.filter((t) => (t.deps || []).length === 0).map((t) => t.id);
    let visited = 0;
    while (queue.length) {
      const cur = queue.shift();
      visited += 1;
      for (const t of tasks) {
        if ((t.deps || []).includes(cur)) {
          const next = indeg.get(t.id) - 1;
          indeg.set(t.id, next);
          if (next === 0) queue.push(t.id);
        }
      }
    }
    if (visited !== tasks.length) {
      return { ok: false, error: 'Cycle detected in task DAG dependencies' };
    }

    const resolvedCwd = resolve(cwd || process.cwd());
    const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.#db.createRun({
      id: runId,
      goal,
      contract,
      cwd: resolvedCwd,
      parentConversationId,
      status: 'running'
    });

    const healthMap = this.#db.getModelHealthMap();
    for (const t of tasks) {
      const previewRoute = resolveRoute({
        role: t.role || 'scaffold',
        explicitTarget: t.target || '',
        prompt: t.prompt,
        effort: t.effort || '',
        settings,
        healthMap,
        autoFallback: settings.mixPolicy?.autoFallbackOnCooldown !== false
      });
      this.#db.upsertTask({
        id: t.id,
        runId,
        title: t.title || t.id,
        role: t.role || 'scaffold',
        target: previewRoute.target,
        status: 'pending',
        deps: t.deps || [],
        workspaceMode: t.isolation || 'shared',
        verifyCmd: t.verifyCmd || ''
      });
    }

    const limit = Math.max(1, maxConcurrency || settings.execution?.maxConcurrency || 3);

    const executeAll = async () => {
      const results = new Map();
      const pending = new Set(tasks.map((t) => t.id));
      const taskMap = new Map(tasks.map((t) => [t.id, t]));

      while (pending.size > 0) {
        const ready = [...pending].filter((id) => {
          const deps = taskMap.get(id).deps || [];
          return deps.every((d) => results.has(d));
        });

        if (ready.length === 0) break;

        const blockedByDepFail = [];
        const runnable = [];
        for (const id of ready) {
          const deps = taskMap.get(id).deps || [];
          const failedDep = deps.find((d) => !results.get(d)?.ok);
          if (failedDep) {
            blockedByDepFail.push({ id, failedDep });
          } else {
            runnable.push(taskMap.get(id));
          }
        }

        for (const item of blockedByDepFail) {
          pending.delete(item.id);
          const msg = `Skipped because upstream dependency '${item.failedDep}' failed`;
          this.#db.updateTask(item.id, { status: 'skipped', error: msg, finishedAt: Date.now() });
          results.set(item.id, { ok: false, taskId: item.id, status: 'skipped', error: msg });
        }

        if (runnable.length === 0) continue;

        const useWorktreeForWave =
          runnable.length > 1 &&
          settings.execution?.autoWorktreeOnParallel !== false;

        for (let i = 0; i < runnable.length; i += limit) {
          const batch = runnable.slice(i, i + limit);
          const batchResults = await Promise.all(
            batch.map((t) => {
              const effectiveIsolation =
                t.isolation ||
                (useWorktreeForWave && (t.permission || 'workspace-write') !== 'read-only' ? 'worktree' : 'shared');
              return this.dispatchTask({
                runId,
                taskId: t.id,
                title: t.title || t.id,
                role: t.role || 'scaffold',
                prompt: t.prompt,
                cwd: t.cwd || resolvedCwd,
                target: t.target || '',
                effort: t.effort || '',
                permission: t.permission || 'workspace-write',
                isolation: effectiveIsolation,
                verifyCmd: t.verifyCmd || '',
                parentConversationId,
                sessionMode: t.sessionMode || 'auto',
                deps: t.deps || [],
                reviewBeforeMerge: t.reviewBeforeMerge ?? reviewBeforeMerge,
                mergeStrategy: t.mergeStrategy || mergeStrategy,
                timeoutMs: t.timeoutMs,
                idleTimeoutMs: t.idleTimeoutMs,
                onProgress
              });
            })
          );
          for (const res of batchResults) {
            pending.delete(res.taskId);
            results.set(res.taskId, res);
          }
        }
      }

      const list = [...results.values()];
      const allOk = list.length === tasks.length && list.every((r) => r.ok);
      const hasPendingReview = list.some((r) => r.status === 'pending_review');
      const runStatus = !allOk ? 'failed' : hasPendingReview ? 'pending_review' : 'completed';
      const summary = list
        .map((r) => `- ${r.taskId} [${r.status}] (${r.target || 'n/a'}): ${(r.text || r.error || '').slice(0, 180)}`)
        .join('\n');

      this.#db.updateRun(runId, {
        status: runStatus,
        summary
      });
      this.#db.appendEvent({ runId, type: 'run_finished', payload: { ok: allOk, status: runStatus, tasksCount: list.length } });

      await this.#memory.syncMemory({ pullOnly: false }).catch(() => {});

      if (runAsync && parentConversationId) {
        notifyParentConversation(
          parentConversationId,
          `[Fleet DAG Settled] runId=${runId} status=${runStatus}\n${summary}\n请大脑调用 fleet_run_inspect 检查详情并执行终审验收。`
        );
      }

      return {
        ok: allOk,
        runId,
        status: runStatus,
        tasks: list,
        summary
      };
    };

    if (runAsync) {
      executeAll().catch((err) => {
        this.#db.updateRun(runId, { status: 'failed', summary: err?.message || String(err) });
      });
      return {
        ok: true,
        async: true,
        runId,
        status: 'running',
        message: `DAG run '${runId}' 已在后台波次并发执行，可通过 fleet_run_inspect({ runId: "${runId}" }) 查看实时进度。`
      };
    }

    return executeAll();
  }
}
