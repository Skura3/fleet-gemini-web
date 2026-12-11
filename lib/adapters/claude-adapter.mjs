import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolveSpawnCommand, resolveToolRuntime } from '../binary-resolver.mjs';

/**
 * Claude CLI adapter (standby by default while local CLI is unavailable).
 */
export async function runClaudeTask({
  prompt,
  cwd,
  model = '',
  permission = 'read-only',
  sessionId = '',
  timeoutMs = 600_000,
  settings = {}
}) {
  const cfg = settings?.providers?.claude || {};
  if (cfg.enabled !== true) {
    return {
      ok: false,
      provider: 'claude',
      blocked: true,
      code: 'PROVIDER_DISABLED',
      error: '独立 Claude CLI 当前设置为禁用/待机状态 (enabled=false)。如需调用 Claude 模型，请使用 Antigravity 内置 Claude Opus/Sonnet 5.5 或在恢复后开启此插件开关。'
    };
  }

  const rt = resolveToolRuntime('claude', settings);
  if (!rt.found) {
    return { ok: false, provider: 'claude', error: 'claude CLI binary not found' };
  }
  if (!existsSync(cwd)) {
    return { ok: false, provider: 'claude', error: `Working directory does not exist: ${cwd}` };
  }

  const args = ['-p', prompt, '--output-format', 'stream-json'];
  if (model && model !== 'default') args.push('--model', model);
  if (sessionId) args.push('--resume', sessionId);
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
    let resolvedSession = sessionId || '';
    let resultText = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => {
      clearTimeout(timer);
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.session_id) resolvedSession = evt.session_id;
          if (evt.type === 'result' && typeof evt.result === 'string') resultText = evt.result;
        } catch {}
      }
      resolvePromise({
        ok: code === 0,
        provider: 'claude',
        modelId: model || 'default',
        sessionId: resolvedSession,
        text: (resultText || out).trim(),
        error: code === 0 ? '' : (err.trim() || `claude exited with code ${code}`),
        durationMs: Date.now() - startedAt
      });
    });
  });
}

export function checkClaudeHealth({ settings = {} } = {}) {
  const cfg = settings?.providers?.claude || {};
  const rt = resolveToolRuntime('claude', settings);
  return {
    available: Boolean(rt.found),
    enabled: cfg.enabled === true,
    path: rt.path || ''
  };
}
