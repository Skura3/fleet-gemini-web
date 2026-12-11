import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { resolveShellExecution, resolveSpawnCommand, resolveToolRuntime } from '../binary-resolver.mjs';

function resolveSafePath(cwd, relOrAbs) {
  const target = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(cwd, relOrAbs);
  const rel = relative(resolve(cwd), target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes workspace boundary: ${relOrAbs}`);
  }
  return target;
}

const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and directories under a relative path inside the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read UTF-8 text file contents inside the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command inside the workspace.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command']
      }
    }
  }
];

function executeTool(name, args, cwd, permission, touchedFiles) {
  const canWrite = permission === 'workspace-write' || permission === 'workspace-exec' || permission === 'full-access';
  const canExec = permission === 'workspace-exec' || permission === 'full-access';

  if (name === 'list_dir') {
    const dir = resolveSafePath(cwd, args.path || '.');
    if (!existsSync(dir)) return `Not found: ${args.path}`;
    return readdirSync(dir, { withFileTypes: true })
      .slice(0, 200)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .join('\n');
  }
  if (name === 'read_file') {
    const file = resolveSafePath(cwd, args.path);
    if (!existsSync(file)) return `Not found: ${args.path}`;
    return readFileSync(file, 'utf8').slice(0, 48_000);
  }
  if (name === 'write_file') {
    if (!canWrite) return 'Permission denied: read-only mode';
    const file = resolveSafePath(cwd, args.path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, String(args.content ?? ''), 'utf8');
    touchedFiles.add(relative(cwd, file));
    return `Written ${relative(cwd, file)}`;
  }
  if (name === 'run_command') {
    if (!canExec) return 'Permission denied: workspace-exec required';
    const sh = resolveShellExecution(args.command || '');
    return new Promise((res) => {
      const child = spawn(sh.file, sh.args, {
        cwd,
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
        res(`exit=${code}\n${out.slice(0, 16_000)}`);
      });
    });
  }
  return `Unknown tool: ${name}`;
}

async function runViaApi({ prompt, cwd, model, effort = '', sessionId = '', history = [], permission, settings, timeoutMs }) {
  const apiKey = settings?.providers?.deepseek?.apiKey || process.env.DEEPSEEK_API_KEY || '';
  const baseUrl = (settings?.providers?.deepseek?.apiBaseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const modelName = model && model !== 'default' ? model : (settings?.providers?.deepseek?.model || 'deepseek-chat');
  const startedAt = Date.now();
  const touchedFiles = new Set();

  const cleanHistory = Array.isArray(history)
    ? history
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim())
        .map((h) => ({ role: h.role, content: h.content }))
    : [];

  const messages = [
    { role: 'system', content: `You are a focused engineering executor operating inside ${cwd}. Be concise and accurate.` },
    ...cleanHistory,
    { role: 'user', content: prompt }
  ];

  const allowedTools = TOOL_DEFS.filter((t) => {
    if (t.function.name === 'write_file') return permission !== 'read-only';
    if (t.function.name === 'run_command') return permission === 'workspace-exec' || permission === 'full-access';
    return true;
  });

  let mappedEffort = '';
  if (effort && effort !== 'default') {
    const e = String(effort).toLowerCase();
    mappedEffort = e === 'xhigh' || e === 'max' ? 'high' : e === 'none' || e === 'minimal' ? 'low' : (['low', 'medium', 'high'].includes(e) ? e : '');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('DeepSeek API timeout')), timeoutMs);
  timer.unref?.();

  try {
    for (let step = 0; step < 12; step++) {
      const basePayload = {
        model: modelName,
        messages,
        tools: allowedTools.length ? allowedTools : undefined
      };
      let resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(mappedEffort ? { ...basePayload, reasoning_effort: mappedEffort } : basePayload)
      });
      if ((resp.status === 400 || resp.status === 422) && mappedEffort) {
        mappedEffort = '';
        resp = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify(basePayload)
        });
      }

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        return {
          ok: false,
          provider: 'deepseek',
          modelId: modelName,
          durationMs: Date.now() - startedAt,
          error: `HTTP ${resp.status}: ${errText.slice(0, 400)}`
        };
      }

      const data = await resp.json();
      const msg = data?.choices?.[0]?.message;
      if (!msg) {
        return { ok: false, provider: 'deepseek', modelId: modelName, error: 'Empty response from DeepSeek API' };
      }

      messages.push(msg);
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (calls.length === 0) {
        return {
          ok: true,
          provider: 'deepseek',
          modelId: modelName,
          modelName,
          sessionId: sessionId || 'api-deepseek-slot',
          text: String(msg.content || '').trim(),
          touchedFiles: [...touchedFiles],
          durationMs: Date.now() - startedAt
        };
      }

      for (const tc of calls) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.function?.arguments || '{}');
        } catch {}
        const result = await executeTool(tc.function?.name, parsedArgs, cwd, permission, touchedFiles);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: String(result)
        });
      }
    }

    return {
      ok: false,
      provider: 'deepseek',
      modelId: modelName,
      error: 'Exceeded maximum API tool steps (12)',
      touchedFiles: [...touchedFiles],
      durationMs: Date.now() - startedAt
    };
  } catch (err) {
    return {
      ok: false,
      provider: 'deepseek',
      modelId: modelName,
      error: err?.message || String(err),
      durationMs: Date.now() - startedAt
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runViaDsh({ prompt, cwd, settings, timeoutMs }) {
  const rt = resolveToolRuntime('dsh', settings);
  if (!rt.found) {
    return { ok: false, provider: 'deepseek', error: 'Neither DEEPSEEK_API_KEY nor dsh CLI is available' };
  }
  const startedAt = Date.now();
  const spawnSpec = resolveSpawnCommand(rt.path, ['--profile', 'headless', prompt], rt.nodePath);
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
      resolvePromise({
        ok: code === 0,
        provider: 'deepseek',
        modelId: 'dsh-headless',
        modelName: 'DeepSeek Harness (CLI)',
        text: out.trim(),
        error: code === 0 ? '' : (err.trim() || `dsh exited with code ${code}`),
        durationMs: Date.now() - startedAt
      });
    });
  });
}

export async function runDeepSeekTask(opts) {
  const settings = opts.settings || {};
  const apiKey = settings?.providers?.deepseek?.apiKey || process.env.DEEPSEEK_API_KEY || '';
  const preferCli = Boolean(settings?.providers?.deepseek?.preferCli);

  if (!preferCli && apiKey) {
    return runViaApi(opts);
  }
  const dshRt = resolveToolRuntime('dsh', settings);
  if (dshRt.found) {
    return runViaDsh(opts);
  }
  if (apiKey) {
    return runViaApi(opts);
  }
  return {
    ok: false,
    provider: 'deepseek',
    error: 'DeepSeek 未配置 DEEPSEEK_API_KEY 且未检测到可用 dsh 配置；建议使用 doubao::5577991426 (DeepSeek V4 Pro) 或 doubao::5101 (DeepSeek V4.1 Flash)'
  };
}

export function checkDeepSeekHealth({ settings = {} } = {}) {
  const apiKey = settings?.providers?.deepseek?.apiKey || process.env.DEEPSEEK_API_KEY || '';
  const dshRt = resolveToolRuntime('dsh', settings);
  const mode = apiKey ? 'api' : (dshRt.found ? 'cli-only' : 'unconfigured');
  return {
    available: Boolean(apiKey || dshRt.found),
    hasApiKey: Boolean(apiKey),
    mode,
    dshPath: dshRt.path || '',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat (API)' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner (API)' },
      ...(dshRt.found ? [{ id: 'dsh-headless', name: 'DeepSeek Harness CLI' }] : [])
    ]
  };
}
