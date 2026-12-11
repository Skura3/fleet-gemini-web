import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolveSpawnCommand, resolveToolRuntime } from '../binary-resolver.mjs';

export const AGY_MODELS = [
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high' },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], default_effort: 'high' }
];

const SUFFIXED_MODEL_FAMILIES = [
  { prefix: 'gemini-4-neon-', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { prefix: 'gemini-4-carbon-', efforts: ['low', 'medium', 'high'] },
  { prefix: 'gemini-4-hydrogen-', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { prefix: 'claude-opus-5-5-', efforts: ['low', 'medium', 'high'] },
  { prefix: 'claude-sonnet-5-5-', efforts: ['low', 'medium', 'high'] }
];

const AGY_CLI_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export function resolveAgyModelAndEffort(model = 'gemini-4-carbon-high', requestedEffort = '') {
  const cleanModel = String(model || 'gemini-4-carbon-high').trim();
  const req = String(requestedEffort || '').trim().toLowerCase();
  const normEffort = req === 'none' || req === 'minimal' ? 'low' : req;

  let effectiveModel = cleanModel;
  const family = SUFFIXED_MODEL_FAMILIES.find((f) => cleanModel.startsWith(f.prefix));
  let finalEffort = AGY_CLI_EFFORTS.has(normEffort) ? normEffort : '';

  if (family && finalEffort) {
    const mappedEffort = family.efforts.includes(finalEffort)
      ? finalEffort
      : finalEffort === 'max' && family.efforts.includes('xhigh')
        ? 'xhigh'
        : family.efforts[family.efforts.length - 1];
    effectiveModel = `${family.prefix}${mappedEffort}`;
    finalEffort = mappedEffort;
  }

  return {
    modelId: effectiveModel,
    effort: finalEffort
  };
}

export async function runAgyTask({
  prompt,
  cwd,
  model = 'gemini-4-carbon-high',
  effort = '',
  permission = 'workspace-write',
  conversationId = '',
  timeoutMs = 600_000,
  settings = {}
}) {
  const rt = resolveToolRuntime('agy', settings);
  if (!rt.found) {
    return { ok: false, provider: 'agy', error: 'agy CLI binary not found' };
  }
  if (!existsSync(cwd)) {
    return { ok: false, provider: 'agy', error: `Working directory does not exist: ${cwd}` };
  }

  const resolved = resolveAgyModelAndEffort(model, effort);
  const mode = permission === 'read-only' ? 'plan' : permission === 'full-access' ? 'auto' : 'accept-edits';
  const args = ['-p', prompt, '--output-format', 'json', '--mode', mode];
  if (resolved.modelId && resolved.modelId !== 'default') args.push('--model', resolved.modelId);
  if (resolved.effort && AGY_CLI_EFFORTS.has(resolved.effort)) args.push('--effort', resolved.effort);
  if (conversationId) args.push('--conversation', conversationId);
  if (permission === 'full-access') args.push('--dangerously-skip-permissions');

  const startedAt = Date.now();
  const spawnSpec = resolveSpawnCommand(rt.path, args, rt.nodePath);
  return new Promise((resolvePromise) => {
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd,
      env: rt.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...spawnSpec.spawnOptions
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => {
      clearTimeout(timer);
      let text = out.trim();
      let conv = conversationId || '';
      try {
        const parsed = JSON.parse(text);
        text = parsed.result || parsed.response || parsed.text || text;
        conv = parsed.conversationId || parsed.session_id || conv;
      } catch {}
      resolvePromise({
        ok: code === 0,
        provider: 'agy',
        modelId: resolved.modelId,
        modelName: AGY_MODELS.find((m) => m.id === model || m.id === resolved.modelId)?.name || resolved.modelId,
        effort: resolved.effort || 'default',
        sessionId: conv,
        text,
        error: code === 0 ? '' : (err.trim() || `agy exited with code ${code}`),
        durationMs: Date.now() - startedAt
      });
    });
  });
}

export function checkAgyHealth({ settings = {} } = {}) {
  const rt = resolveToolRuntime('agy', settings);
  return {
    available: Boolean(rt.found),
    path: rt.path || '',
    models: AGY_MODELS
  };
}
