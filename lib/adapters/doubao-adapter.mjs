import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { resolveSpawnCommand, resolveToolRuntime } from '../binary-resolver.mjs';
import { DOUBAO_STATIC_MODELS } from '../settings.mjs';

const execFileAsync = promisify(execFile);

let cachedModels = null;
let cachedAt = 0;

const MODEL_ALIASES = new Map([
  ['auto', '9'],
  ['default', '9'],
  ['lite', 'seed-lite-7b'],
  ['doubao-lite', 'seed-lite-7b'],
  ['doubao-pro', '5'],
  ['doubao-2.1-pro', '5'],
  ['doubao-turbo', '4'],
  ['deepseek-flash', '5101'],
  ['deepseek-v4.1-flash', '5101'],
  ['deepseek', '5577991426'],
  ['deepseek-pro', '5577991426'],
  ['deepseek-v4-pro', '5577991426'],
  ['glm', '12263429378'],
  ['glm-5.4', '12263429378'],
  ['glm5.4', '12263429378'],
  ['glm-5.3', '5104'],
  ['glm-5.3-flash', '10598414850'],
  ['qwen', '12259585282'],
  ['qwen-4-max', '12259585282'],
  ['qwen4-max', '12259585282'],
  ['qwen-3.8-max', '12259589122'],
  ['qwen-3.8-flash', '6038793474'],
  ['kimi', '5102'],
  ['kimi-k3.1-pro', '5102'],
  ['kimi-pro', '5102'],
  ['kimi-fast', '9878038274'],
  ['kimi-k3', '9881096450'],
  ['minimax', '9266700802'],
  ['minimax-m4', '9266700802'],
  ['step', '6061825794'],
  ['step-5', '6061825794'],
  ['mimo', '11543859714'],
  ['mimo-pro', '11543859714'],
  ['mimo-flash', '12364045314']
]);

function mapPermissionMode(permission = 'workspace-write', defaultMode = 'always_allow') {
  if (permission === 'read-only') return 'ask_always';
  if (permission === 'full-access' || permission === 'workspace-exec' || permission === 'workspace-write') {
    return defaultMode === 'ask_risky' ? 'ask_risky' : 'always_allow';
  }
  return defaultMode || 'always_allow';
}

function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.unref?.();
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // ignore already exited
    }
  }, 1500).unref?.();
}

export async function listDoubaoModels({ settings = {}, force = false } = {}) {
  const now = Date.now();
  if (!force) {
    return cachedModels && now - cachedAt < 60_000 ? cachedModels : DOUBAO_STATIC_MODELS;
  }
  const rt = resolveToolRuntime('doubao', settings);
  if (!rt.found) {
    return DOUBAO_STATIC_MODELS;
  }
  try {
    const specCmd = resolveSpawnCommand(rt.path, ['model', 'list', '--json'], rt.nodePath);
    const { stdout } = await execFileAsync(specCmd.command, specCmd.args, {
      env: rt.env,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      ...specCmd.spawnOptions
    });
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed?.result?.type === 'model_list' && Array.isArray(parsed.result.models)) {
          cachedModels = parsed.result.models;
          cachedAt = now;
          return cachedModels;
        }
      } catch {
        // skip non-json log line
      }
    }
  } catch {
    // fallback to static verified list
  }
  return DOUBAO_STATIC_MODELS;
}

export function resolveDoubaoModelSpec(modelInput, requestedEffort = '', catalog = DOUBAO_STATIC_MODELS) {
  const raw = String(modelInput || '9').trim();
  const lower = raw.toLowerCase();
  const aliasId = MODEL_ALIASES.get(lower);

  let found =
    catalog.find((m) => m.id === (aliasId || raw)) ||
    catalog.find((m) => m.name.toLowerCase() === lower) ||
    catalog.find((m) => m.name.toLowerCase().includes(lower) || lower.includes(m.name.toLowerCase()));

  if (!found) {
    found = catalog.find((m) => m.id === '9') || DOUBAO_STATIC_MODELS[0];
  }

  const supported = Array.isArray(found.efforts) && found.efforts.length ? found.efforts : ['low', 'medium', 'high'];
  let effort = requestedEffort && supported.includes(requestedEffort) ? requestedEffort : '';
  if (!effort && requestedEffort === 'medium' && supported.includes('high')) {
    effort = 'high';
  }
  if (!effort && requestedEffort === 'xhigh' && supported.includes('max')) {
    effort = 'max';
  }
  if (!effort) {
    effort = found.default_effort || supported[0];
  }

  return {
    modelId: found.id,
    modelName: found.name,
    effort
  };
}

export async function runDoubaoTask(opts) {
  const maxTransientRetries = 2;
  for (let attempt = 0; attempt <= maxTransientRetries; attempt++) {
    const res = await runDoubaoAttempt(opts);
    const isTransientDisconnect =
      !res.ok &&
      !res.sessionId &&
      /service_unavailable|尚未完成连接就与共享服务断开|ECONNRESET|socket hang up/i.test(res.error || '');
    if (!isTransientDisconnect || attempt === maxTransientRetries) {
      return res;
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1) + Math.floor(Math.random() * 400)));
  }
}

async function runDoubaoAttempt({
  prompt,
  cwd,
  model = '9',
  effort = '',
  permission = 'workspace-write',
  sessionId = '',
  timeoutMs = 600_000,
  idleTimeoutMs = 180_000,
  settings = {},
  onEvent
}) {
  const rt = resolveToolRuntime('doubao', settings);
  if (!rt.found) {
    return {
      ok: false,
      provider: 'doubao',
      error: 'doubao CLI binary not found on system',
      code: 'BINARY_NOT_FOUND'
    };
  }
  if (!existsSync(cwd)) {
    return { ok: false, provider: 'doubao', error: `Working directory does not exist: ${cwd}` };
  }

  const catalog = await listDoubaoModels({ settings });
  const spec = resolveDoubaoModelSpec(model, effort, catalog);
  const permMode = mapPermissionMode(permission, settings?.providers?.doubao?.defaultPermission);

  const args = ['-C', cwd];
  if (sessionId) {
    args.push('--resume', sessionId);
  }
  args.push(
    '-p',
    prompt,
    '--model',
    spec.modelId,
    '--effort',
    spec.effort,
    '--permission-mode',
    permMode,
    '--output-format',
    'stream-json'
  );

  const startedAt = Date.now();
  const spawnSpec = resolveSpawnCommand(rt.path, args, rt.nodePath);
  return new Promise((resolvePromise) => {
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd,
      env: rt.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      ...spawnSpec.spawnOptions
    });

    let stdoutBuf = '';
    let stderrText = '';
    let resolvedSessionId = sessionId || '';
    let streamText = '';
    let assistantText = '';
    let finalResultText = '';
    let finalMeta = {};
    let timedOutReason = '';
    let settled = false;

    let lastActivityAt = Date.now();
    const touch = () => {
      lastActivityAt = Date.now();
    };

    const totalTimer = setTimeout(() => {
      timedOutReason = `Execution exceeded total timeout (${timeoutMs}ms)`;
      killProcessTree(child);
    }, timeoutMs);
    totalTimer.unref?.();

    const idleInterval = setInterval(() => {
      if (Date.now() - lastActivityAt > idleTimeoutMs) {
        timedOutReason = `No CLI activity for ${idleTimeoutMs}ms`;
        killProcessTree(child);
      }
    }, Math.min(5000, Math.max(1000, Math.floor(idleTimeoutMs / 4))));
    idleInterval.unref?.();

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      touch();
      if (line.startsWith('[cli-chat]')) {
        onEvent?.({ type: 'cli_heartbeat', raw: line });
        return;
      }
      if (!line.startsWith('{')) {
        return;
      }
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        return;
      }
      if (evt.session_id) {
        resolvedSessionId = evt.session_id;
      }
      if (evt.type === 'stream_event' && evt.event?.delta?.text) {
        streamText += evt.event.delta.text;
        onEvent?.({ type: 'text_delta', text: evt.event.delta.text });
      } else if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
        const parts = evt.message.content.filter((c) => c?.type === 'text' && c.text).map((c) => c.text);
        if (parts.length) assistantText = parts.join('');
      } else if (evt.type === 'result') {
        finalMeta = {
          subtype: evt.subtype,
          isError: Boolean(evt.is_error),
          logId: evt.log_id || '',
          messageId: evt.message_id || ''
        };
        if (typeof evt.result?.content === 'string') {
          finalResultText = evt.result.content;
        } else if (typeof evt.result === 'string') {
          finalResultText = evt.result;
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const l of lines) handleLine(l);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      touch();
      stderrText += chunk;
      if (stderrText.length > 16_000) stderrText = stderrText.slice(-16_000);
    });

    const finalize = (code, errMsg = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      clearInterval(idleInterval);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);

      const text = finalResultText || assistantText || streamText;
      const ok = !timedOutReason && !errMsg && code === 0 && !finalMeta.isError;
      const error = timedOutReason || errMsg || (finalMeta.isError ? (text || 'doubao reported error') : '') || (code !== 0 ? `Exit code ${code}: ${stderrText.slice(-400)}` : '');

      resolvePromise({
        ok,
        provider: 'doubao',
        modelId: spec.modelId,
        modelName: spec.modelName,
        effort: spec.effort,
        sessionId: resolvedSessionId,
        text: text.trim(),
        durationMs: Date.now() - startedAt,
        error: ok ? '' : error,
        meta: finalMeta
      });
    };

    child.on('error', (err) => finalize(1, err.message));
    child.on('close', (code) => finalize(code ?? 1));
  });
}

export async function checkDoubaoHealth({ settings = {} } = {}) {
  const rt = resolveToolRuntime('doubao', settings);
  if (!rt.found) return { available: false, reason: 'binary_not_found' };
  const models = await listDoubaoModels({ settings });
  return {
    available: true,
    path: rt.path,
    modelsCount: models.length,
    models
  };
}
