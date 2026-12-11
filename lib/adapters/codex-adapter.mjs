import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolveSpawnCommand, resolveToolRuntime } from '../binary-resolver.mjs';

/**
 * Codex CLI adapter (strictly gated by enabled & reserveFreeQuota flags).
 */
export async function runCodexTask({
  prompt,
  cwd,
  model = 'default',
  effort = '',
  permission = 'read-only',
  sessionId = '',
  images = [],
  timeoutMs = 600_000,
  settings = {}
}) {
  const cfg = settings?.providers?.codex || {};
  if (cfg.enabled !== true) {
    return {
      ok: false,
      provider: 'codex',
      blocked: true,
      code: 'QUOTA_RESERVED',
      error: 'Codex 当前处于免费额度保护休眠态 (enabled=false)。如需启用，请在 Fleet 控制台或 settings.json 开启 providers.codex.enabled。'
    };
  }

  const rt = resolveToolRuntime('codex', settings);
  if (!rt.found) {
    return { ok: false, provider: 'codex', error: 'codex CLI binary not found' };
  }
  if (!existsSync(cwd)) {
    return { ok: false, provider: 'codex', error: `Working directory does not exist: ${cwd}` };
  }

  const sandboxMode = permission === 'read-only' ? 'read-only' : permission === 'full-access' ? 'danger-full-access' : 'workspace-write';
  const args = sessionId
    ? ['exec', 'resume', '--json', sessionId, prompt]
    : ['exec', '--json', '--skip-git-repo-check', '-C', cwd, '--sandbox', sandboxMode];

  if (!sessionId) {
    if (model && model !== 'default') {
      args.push('-m', model);
    }
    const cleanEffort = String(effort || '').trim().toLowerCase();
    if (cleanEffort && cleanEffort !== 'default') {
      const mapped = cleanEffort === 'max' ? 'xhigh' : cleanEffort === 'none' ? 'minimal' : cleanEffort;
      if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(mapped)) {
        args.push('-c', `model_reasoning_effort="${mapped}"`);
      }
    }
    for (const img of images) {
      args.push('--image', img);
    }
    args.push(prompt);
  }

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
    let threadId = sessionId || '';
    let lastText = '';

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      for (const raw of out.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line.startsWith('{')) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.thread_id) threadId = evt.thread_id;
          if (evt.type === 'item.completed' && evt.item?.text) lastText = evt.item.text;
        } catch {}
      }
      resolvePromise({
        ok: code === 0,
        provider: 'codex',
        modelId: model,
        modelName: model === 'default' ? 'Codex Default' : model,
        sessionId: threadId,
        text: (lastText || out).trim(),
        error: code === 0 ? '' : (err.trim() || `codex exited with code ${code}`),
        durationMs: Date.now() - startedAt
      });
    });
  });
}

export function checkCodexHealth({ settings = {} } = {}) {
  const cfg = settings?.providers?.codex || {};
  const rt = resolveToolRuntime('codex', settings);
  return {
    available: Boolean(rt.found),
    enabled: cfg.enabled === true,
    reserveFreeQuota: cfg.reserveFreeQuota !== false,
    path: rt.path || ''
  };
}
