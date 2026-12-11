/**
 * ACP (Agent Client Protocol) and template CLI adapters.
 *
 * Speaks lightweight JSON-RPC 2.0 over NDJSON stdio — no external SDK.
 * Only Node.js built-ins are used.
 */

import { spawn } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';
import { resolveBinary, resolveSpawnCommand } from '../binary-resolver.mjs';
import { evaluateToolPolicy } from '../security-policy.mjs';

/** Built-in external agent presets (ACP stdio agents). */
export const EXTERNAL_AGENT_PRESETS = [
  {
    id: 'dsh',
    name: 'DeepSeek Shell',
    protocol: 'acp',
    command: 'dsh',
    args: ['--profile', 'acp']
  },
  {
    id: 'qoder-cli',
    name: 'Qoder CLI',
    protocol: 'acp',
    command: 'qodercli',
    fallbackCommands: ['qoderclicn'],
    args: ['--acp']
  },
  {
    id: 'qwen-acp',
    name: 'Qwen Code',
    protocol: 'acp',
    command: 'qwen',
    args: ['--acp']
  },
  {
    id: 'kimi-acp',
    name: 'Kimi CLI',
    protocol: 'acp',
    command: 'kimi',
    args: ['acp']
  },
  {
    id: 'codebuddy-acp',
    name: 'CodeBuddy',
    protocol: 'acp',
    command: 'codebuddy',
    args: ['--acp']
  },
  {
    id: 'gemini-acp',
    name: 'Gemini CLI',
    protocol: 'acp',
    command: 'gemini',
    args: ['--acp']
  },
  {
    id: 'cursor-acp',
    name: 'Cursor Agent',
    protocol: 'acp',
    command: 'cursor-agent',
    fallbackCommands: ['agent'],
    args: ['acp']
  },
  {
    id: 'copilot-acp',
    name: 'GitHub Copilot CLI',
    protocol: 'acp',
    command: 'copilot',
    args: ['--acp', '--stdio']
  },
  {
    id: 'opencode-acp',
    name: 'OpenCode',
    protocol: 'acp',
    command: 'opencode',
    args: ['acp']
  }
];

const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 180_000;
const KILL_GRACE_MS = 500;

/**
 * Resolve an agent id against built-in presets merged with `settings.externalAgents`.
 *
 * @returns {object|null} normalized spec, or null when unknown.
 */
export function resolveExternalAgentSpec(agentId, settings = {}) {
  const id = String(agentId ?? '').trim();
  if (!id) return null;

  const custom = Array.isArray(settings?.externalAgents)
    ? settings.externalAgents.filter((entry) => entry && typeof entry === 'object')
    : [];

  const builtin = EXTERNAL_AGENT_PRESETS.find((preset) => preset.id === id) || null;
  const override = custom.find((entry) => String(entry.id || '').trim() === id) || null;

  if (!builtin && !override) return null;

  const merged = {
    ...(builtin || {}),
    ...(override || {}),
    id
  };

  return normalizeSpec(merged);
}

/**
 * Probe which external agents are installed on this machine.
 *
 * @returns {Array<{id:string,name:string,protocol:string,installed:boolean,binaryPath:string,enabled:boolean}>}
 */
export function probeExternalAgents({ settings = {}, env = process.env } = {}) {
  const specs = listSpecs(settings);

  return specs.map((spec) => {
    let binaryPath = '';
    const candidates = [spec.command, ...(spec.fallbackCommands || [])].filter(Boolean);

    for (const candidate of candidates) {
      const found = resolveBinary(candidate, settings, env);
      if (found) {
        binaryPath = found;
        break;
      }
    }

    return {
      id: spec.id,
      name: spec.name,
      protocol: spec.protocol,
      installed: Boolean(binaryPath),
      binaryPath,
      enabled: spec.enabled !== false
    };
  });
}

/**
 * Run one ACP conversation turn over stdio.
 *
 * @returns {Promise<{ok:boolean,provider:string,modelId:string,sessionId:string,text:string,
 *   touchedFiles:string[],durationMs:number,error:string}>}
 */
export async function runAcpSessionTurn({
  agentSpec,
  prompt,
  cwd = process.cwd(),
  model = '',
  effort = '',
  sessionId = '',
  permission = 'workspace-write',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onEvent,
  onPermissionRequest,
  spawnImpl
} = {}) {
  const startedAt = Date.now();
  const spec = normalizeSpec(agentSpec);
  const base = {
    ok: false,
    provider: spec?.id || '',
    modelId: model || spec?.model || '',
    sessionId: String(sessionId || ''),
    text: '',
    touchedFiles: [],
    durationMs: 0,
    error: ''
  };

  if (!spec) {
    return { ...base, durationMs: Date.now() - startedAt, error: '缺少有效的 agentSpec' };
  }

  const cwdAbs = resolve(cwd || process.cwd());
  const binary = spec.binaryPath || resolveBinary(spec.command, spec.settings || {}) || spec.command;

  let child;
  try {
    child = launch({ binary, args: spec.args, cwd: cwdAbs, spawnImpl });
  } catch (error) {
    return { ...base, durationMs: Date.now() - startedAt, error: toMessage(error) };
  }

  const state = {
    text: '',
    touchedFiles: new Set(),
    closed: false,
    error: '',
    timedOut: false
  };

  const client = createJsonRpcClient({
    child,
    state,
    deadline: Number(timeoutMs) > 0 ? startedAt + Number(timeoutMs) : 0
  });
  const settle = createLifecycle({ child, timeoutMs, state });

  const emit = (event) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(event);
    } catch {
      // a broken listener must not kill the session
    }
  };

  client.handlers.onNotification = (method, params) => {
    if (method !== 'session/update') return;
    const update = params?.update || {};
    const kind = update.sessionUpdate || params?.sessionUpdate || '';
    const text = extractText(update);

    if (kind === 'agent_message_chunk') {
      if (text) {
        state.text += text;
        emit({ type: 'text', text, sessionId: params?.sessionId || '' });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      if (text) emit({ type: 'thought', text });
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      for (const file of extractTouchedFiles(update, cwdAbs)) state.touchedFiles.add(file);
      emit({
        type: 'tool_call',
        status: update.status || '',
        title: update.title || update.toolCallId || '',
        toolKind: update.kind || '',
        text
      });
      return;
    }

    emit({ type: 'update', updateKind: kind, text });
  };

  client.handlers.onRequest = async (method, params) => {
    if (method !== 'session/request_permission') {
      return { error: { code: -32601, message: `Unsupported client method: ${method}` } };
    }
    return resolvePermission({ params, permission, cwd: cwdAbs, onPermissionRequest });
  };

  try {
    // 1) initialize
    await client.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {}
    });

    // 2) establish a session
    let activeSessionId = base.sessionId;
    const created = await openSession(client, { sessionId: activeSessionId, cwd: cwdAbs, state });
    activeSessionId = created.sessionId;

    // 3) optional config options
    if (model) {
      await trySetConfig(client, activeSessionId, 'model', model);
    }
    if (effort) {
      await trySetConfig(client, activeSessionId, 'reasoning_effort', effort);
    }
    if (created.sessionId) emit({ type: 'session', sessionId: created.sessionId });

    // 4) prompt
    const promptResult = await client.request('session/prompt', {
      sessionId: activeSessionId,
      prompt: [{ type: 'text', text: String(prompt ?? '') }]
    });

    if (promptResult && typeof promptResult === 'object' && promptResult.error) {
      throw rpcError(promptResult.error);
    }

    const stopReason = promptResult?.stopReason || '';
    if (stopReason && stopReason !== 'end_turn') {
      emit({ type: 'stop', stopReason });
    }

    await settle.finish({ graceful: true });

    return {
      ok: true,
      provider: spec.id,
      modelId: model || spec.model || '',
      sessionId: activeSessionId,
      text: state.text,
      touchedFiles: [...state.touchedFiles],
      durationMs: Date.now() - startedAt,
      error: ''
    };
  } catch (error) {
    await settle.finish({ graceful: false });
    return {
      ...base,
      sessionId: client.currentSessionId || base.sessionId,
      text: state.text,
      touchedFiles: [...state.touchedFiles],
      durationMs: Date.now() - startedAt,
      error: state.timedOut ? `ACP 会话超时（${timeoutMs}ms）` : toMessage(error)
    };
  }
}

/**
 * Run one turn against a declarative CLI agent (`protocol: 'template'`).
 *
 * `agentSpec.cliOptions` supports:
 * - argsTemplate: string[] with {{prompt}} {{model}} {{effort}} {{cwd}} {{sessionId}} {{permission}}
 * - resumeArgsTemplate: same placeholders, used when a sessionId is supplied
 * - outputFormat: 'text' (default) | 'ndjson'
 * - sessionIdPattern: optional regex string to capture a session id from stdout
 * - filePathKeys: optional override of JSON keys inspected for touched files
 */
export async function runTemplateCliTurn({
  agentSpec,
  prompt,
  cwd = process.cwd(),
  model = '',
  effort = '',
  sessionId = '',
  permission = 'workspace-write',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onEvent,
  spawnImpl
} = {}) {
  const startedAt = Date.now();
  const spec = normalizeSpec(agentSpec);
  const base = {
    ok: false,
    provider: spec?.id || '',
    modelId: model || spec?.model || '',
    sessionId: String(sessionId || ''),
    text: '',
    touchedFiles: [],
    durationMs: 0,
    error: ''
  };

  if (!spec) {
    return { ...base, durationMs: Date.now() - startedAt, error: '缺少有效的 agentSpec' };
  }

  const cwdAbs = resolve(cwd || process.cwd());
  const cliOptions = spec.cliOptions || {};
  const values = {
    prompt: String(prompt ?? ''),
    model: model || spec.model || '',
    effort: effort || spec.effort || '',
    cwd: cwdAbs,
    sessionId: base.sessionId,
    permission
  };

  const useResume = Boolean(base.sessionId && Array.isArray(cliOptions.resumeArgsTemplate));
  const template = useResume ? cliOptions.resumeArgsTemplate : cliOptions.argsTemplate;
  const args = Array.isArray(template)
    ? template.map((piece) => interpolate(piece, values))
    : [...(spec.args || [])];

  const binary = spec.binaryPath || resolveBinary(spec.command, spec.settings || {}) || spec.command;

  let child;
  try {
    child = launch({ binary, args, cwd: cwdAbs, spawnImpl });
  } catch (error) {
    return { ...base, durationMs: Date.now() - startedAt, error: toMessage(error) };
  }

  const state = {
    text: '',
    touchedFiles: new Set(),
    sessionId: base.sessionId,
    error: '',
    timedOut: false
  };
  const lifecycle = createLifecycle({ child, timeoutMs, state });
  const emit = (event) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(event);
    } catch {
      // ignore listener failures
    }
  };

  const outputFormat = cliOptions.outputFormat === 'ndjson' ? 'ndjson' : 'text';
  const fileKeys = Array.isArray(cliOptions.filePathKeys)
    ? cliOptions.filePathKeys
    : ['path', 'file_path', 'filePath', 'file', 'target'];

  const handleLine = (line) => {
    const raw = line.trim();
    if (!raw) return;

    if (outputFormat === 'ndjson') {
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        state.text += (state.text ? '\n' : '') + raw;
        emit({ type: 'text', text: raw });
        return;
      }

      const text = extractText(event) || (typeof event.text === 'string' ? event.text : '');
      if (text) {
        state.text += text;
        emit({ type: event.type || 'text', text });
      } else {
        emit({ type: event.type || 'event', event });
      }

      for (const key of fileKeys) {
        const value = event?.[key] ?? event?.tool?.[key] ?? event?.toolCall?.[key];
        if (typeof value === 'string' && value.trim()) {
          state.touchedFiles.add(relativize(value.trim(), cwdAbs));
        }
      }
      if (event?.sessionId) state.sessionId = String(event.sessionId);
      return;
    }

    state.text += raw + '\n';
    emit({ type: 'text', text: raw });
  };

  const buffer = createLineBuffer(handleLine);
  try {
    child.stdin?.end?.();
  } catch {
    // stdin already closed
  }
  child.stdout?.setEncoding?.('utf8');
  child.stdout?.on('data', (chunk) => buffer.push(chunk));
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on('data', () => {});

  try {
    await lifecycle.finished;
  } catch (error) {
    return {
      ...base,
      sessionId: state.sessionId,
      text: state.text.trimEnd(),
      touchedFiles: [...state.touchedFiles],
      durationMs: Date.now() - startedAt,
      error: state.timedOut ? `CLI 会话超时（${timeoutMs}ms）` : toMessage(error)
    };
  }

  buffer.flush();

  if (cliOptions.sessionIdPattern && state.sessionId === base.sessionId) {
    try {
      const match = new RegExp(cliOptions.sessionIdPattern, 'm').exec(state.text);
      if (match?.[1]) state.sessionId = match[1];
    } catch {
      // invalid user pattern: ignore
    }
  }

  const exitCode = lifecycle.exitCode;
  const ok = exitCode === 0 || exitCode == null;

  return {
    ok,
    provider: spec.id,
    modelId: values.model,
    sessionId: state.sessionId,
    text: state.text.trimEnd(),
    touchedFiles: [...state.touchedFiles],
    durationMs: Date.now() - startedAt,
    error: ok ? '' : `命令退出码 ${exitCode}`
  };
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function listSpecs(settings) {
  const merged = new Map();
  for (const preset of EXTERNAL_AGENT_PRESETS) merged.set(preset.id, normalizeSpec(preset));
  for (const entry of Array.isArray(settings?.externalAgents) ? settings.externalAgents : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id || '').trim();
    if (!id) continue;
    merged.set(id, normalizeSpec({ ...(merged.get(id) || {}), ...entry, id }));
  }
  return [...merged.values()].filter(Boolean);
}

function normalizeSpec(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const id = String(raw.id || raw.agentId || '').trim();
  const command = String(raw.command || '').trim();
  if (!id) return null;
  if (!command && !raw.argsTemplate) return null;

  const args = Array.isArray(raw.args)
    ? raw.args.map((arg) => String(arg))
    : typeof raw.args === 'string' && raw.args.trim()
      ? raw.args.trim().split(/\s+/)
      : [];

  return {
    ...raw,
    id,
    name: String(raw.name || id),
    protocol: String(raw.protocol || 'acp'),
    command,
    args,
    fallbackCommands: Array.isArray(raw.fallbackCommands)
      ? raw.fallbackCommands.map((entry) => String(entry)).filter(Boolean)
      : [],
    enabled: raw.enabled !== false,
    model: String(raw.model || ''),
    effort: String(raw.effort || ''),
    cliOptions: raw.cliOptions && typeof raw.cliOptions === 'object' ? raw.cliOptions : null
  };
}

function launch({ binary, args, cwd, spawnImpl }) {
  const spawnFn = spawnImpl || spawn;
  // resolveSpawnCommand is an identity mapping off Windows and for plain executables;
  // it unwraps npm-style .cmd/.bat shims into a direct node/exe invocation.
  const plan = resolveSpawnCommand(binary, args);

  return spawnFn(plan.command, plan.args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...plan.spawnOptions
  });
}

function createJsonRpcClient({ child, state, deadline = 0 }) {
  const pending = new Map();
  let nextId = 1;
  let closed = false;

  const handlers = {
    onNotification: () => {},
    onRequest: async () => ({ error: { code: -32601, message: 'Unsupported method' } })
  };

  const client = {
    handlers,
    currentSessionId: '',
    request,
    notify
  };

  const buffer = createLineBuffer((line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    dispatch(message);
  });

  child.stdout?.setEncoding?.('utf8');
  child.stdout?.on('data', (chunk) => buffer.push(chunk));
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on('data', () => {});
  child.on('error', (error) => failAll(error));
  child.on('close', () => failAll(new Error('ACP 子进程已退出')));

  function send(message) {
    if (closed || !child.stdin || child.stdin.destroyed) return;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // the close handler reports the transport failure
    }
  }

  function request(method, params) {
    if (closed) return Promise.reject(new Error('ACP 连接已关闭'));
    const id = nextId++;

    return new Promise((resolvePromise, rejectPromise) => {
      let timer = null;
      if (deadline > 0) {
        const remaining = deadline - Date.now();
        timer = setTimeout(() => {
          pending.delete(id);
          if (state) state.timedOut = true;
          killChild(child);
          rejectPromise(new Error(`ACP 请求超时：${method}`));
        }, Math.max(0, remaining));
        timer.unref?.();
      }
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, method, timer });
      send({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }

  function notify(method, params) {
    send({ jsonrpc: '2.0', method, params: params || {} });
  }

  function dispatch(message) {
    if (!message || typeof message !== 'object') return;

    // response to one of our requests
    if (message.id !== undefined && message.method === undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error) {
        const error = rpcError(message.error);
        entry.reject(error);
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }

    // incoming request from the agent
    if (message.id !== undefined && typeof message.method === 'string') {
      Promise.resolve()
        .then(() => handlers.onRequest(message.method, message.params || {}))
        .then((result) => {
          if (result && result.error) {
            send({ jsonrpc: '2.0', id: message.id, error: result.error });
          } else {
            send({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
          }
        })
        .catch((error) => {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: toMessage(error) }
          });
        });
      return;
    }

    // notification
    if (typeof message.method === 'string') {
      try {
        handlers.onNotification(message.method, message.params || {});
      } catch {
        // listener failures are non-fatal
      }
    }
  }

  function failAll(error) {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  return client;
}

async function openSession(client, { sessionId, cwd, state }) {
  const sessionParams = { cwd, mcpServers: [] };

  if (sessionId) {
    for (const method of ['session/resume', 'session/load']) {
      try {
        const result = await client.request(method, { sessionId, ...sessionParams });
        const id = extractSessionId(result) || sessionId;
        client.currentSessionId = id;
        return { sessionId: id, reused: true, method };
      } catch {
        // fall through to the next strategy
      }
    }
  }

  const result = await client.request('session/new', sessionParams);
  const id = extractSessionId(result) || sessionId || '';
  client.currentSessionId = id;
  return { sessionId: id, reused: false, method: 'session/new' };
}

async function trySetConfig(client, sessionId, configId, value) {
  try {
    await client.request('session/set_config_option', { sessionId, configId, value });
  } catch {
    // unsupported config option: ignore gracefully
  }
}

async function resolvePermission({ params, permission, cwd, onPermissionRequest }) {
  const toolCall = params?.toolCall || {};
  const options = Array.isArray(params?.options) ? params.options : [];
  const toolName = String(toolCall.kind || toolCall.title || 'tool_call');
  const args = toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {};

  const policy = evaluateToolPolicy({
    permission,
    workspaceRoot: cwd,
    toolName,
    args
  });

  const allowOption = pickOption(options, 'allow');
  const rejectOption = pickOption(options, 'reject');

  const allow = () =>
    allowOption
      ? { outcome: { outcome: 'selected', optionId: allowOption.optionId } }
      : { outcome: { outcome: 'selected', optionId: 'allow' } };

  const reject = () =>
    rejectOption
      ? { outcome: { outcome: 'selected', optionId: rejectOption.optionId } }
      : { outcome: { outcome: 'cancelled' } };

  if (policy.decision === 'allow') return allow();

  if (policy.decision === 'deny') {
    return rejectOption ? reject() : { outcome: { outcome: 'selected', optionId: 'reject' } };
  }

  // decision === 'ask'
  if (typeof onPermissionRequest !== 'function') return reject();

  let verdict;
  try {
    verdict = await onPermissionRequest({
      sessionId: params?.sessionId || '',
      toolCall,
      options,
      policy
    });
  } catch {
    return reject();
  }

  if (verdict === true || verdict?.allowed === true || verdict?.decision === 'allow') {
    return verdict?.optionId
      ? { outcome: { outcome: 'selected', optionId: verdict.optionId } }
      : allow();
  }
  if (typeof verdict?.optionId === 'string' && verdict.optionId) {
    return { outcome: { outcome: 'selected', optionId: verdict.optionId } };
  }
  return reject();
}

function pickOption(options, prefix) {
  const match = options.find((option) => String(option?.kind || '').toLowerCase().startsWith(prefix));
  if (match) return match;

  return options.find((option) => String(option?.optionId || '').toLowerCase().includes(prefix)) || null;
}

function createLifecycle({ child, timeoutMs, state }) {
  let settled = false;
  let exitCode = null;

  const finished = new Promise((resolvePromise, rejectPromise) => {
    const timer =
      Number(timeoutMs) > 0
        ? setTimeout(() => {
            state.timedOut = true;
            killChild(child);
            done(rejectPromise, new Error(`超时 ${timeoutMs}ms`));
          }, Number(timeoutMs))
        : null;

    if (timer?.unref) timer.unref();

    child.on('exit', (code, signal) => {
      exitCode = code;
      if (signal) exitCode = null;
      done(resolvePromise, null);
    });
    child.on('error', (error) => done(rejectPromise, error));
    child.on('close', (code) => {
      if (exitCode === null && typeof code === 'number') exitCode = code;
      done(resolvePromise, null);
    });

    function done(fn, error) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise({ code: exitCode });
    }
  });

  return {
    finished,
    get exitCode() {
      return exitCode;
    },
    async finish({ graceful = true }) {
      try {
        child.stdin?.end?.();
      } catch {
        // already closed
      }
      if (!graceful) killChild(child);
      else {
        setTimeout(() => killChild(child), KILL_GRACE_MS).unref?.();
      }
      await Promise.race([finished.catch(() => {}), delay(KILL_GRACE_MS * 2)]);
    }
  };
}

function killChild(child) {
  try {
    if (!child.killed) child.kill('SIGTERM');
  } catch {
    // process already gone
  }
}

function createLineBuffer(onLine) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += String(chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.trim()) onLine(line);
        index = buffer.indexOf('\n');
      }
    },
    flush() {
      const rest = buffer.replace(/\r$/, '');
      buffer = '';
      if (rest.trim()) onLine(rest);
    }
  };
}

function extractSessionId(result) {
  if (!result || typeof result !== 'object') return '';
  if (typeof result.sessionId === 'string' && result.sessionId) return result.sessionId;
  if (typeof result.session?.id === 'string' && result.session.id) return result.session.id;
  return '';
}

function extractText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const content = payload.content;
  if (Array.isArray(content)) {
    return content
      .map((item) => (typeof item?.text === 'string' ? item.text : ''))
      .join('');
  }
  if (content && typeof content.text === 'string') return content.text;
  if (typeof payload.text === 'string') return payload.text;
  return '';
}

function extractTouchedFiles(update, cwd) {
  const found = [];
  const pushValue = (value) => {
    if (typeof value === 'string' && value.trim()) found.push(relativize(value.trim(), cwd));
  };

  const rawInput = update?.rawInput || update?.toolCall?.rawInput;
  if (rawInput && typeof rawInput === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'file', 'target']) pushValue(rawInput[key]);
    if (Array.isArray(rawInput.paths)) rawInput.paths.forEach(pushValue);
    if (Array.isArray(rawInput.files)) rawInput.files.forEach(pushValue);
  }

  if (Array.isArray(update?.locations)) {
    for (const location of update.locations) pushValue(location?.path);
  }

  return found;
}

function relativize(filePath, cwd) {
  if (!filePath) return '';
  const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  const rel = relative(cwd, abs);
  if (!rel || rel === '') return '.';
  if (rel.startsWith('..') || isAbsolute(rel)) return abs;
  return rel.split('\\').join('/');
}

function interpolate(piece, values) {
  return String(piece).replace(/\{\{(\w+)\}\}/g, (placeholder, key) =>
    key in values ? String(values[key]) : placeholder
  );
}

function rpcError(error) {
  const err = new Error(typeof error === 'string' ? error : error?.message || 'JSON-RPC 错误');
  if (error && typeof error === 'object') {
    err.code = error.code;
    err.data = error.data;
  }
  return err;
}

function toMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return String(error.message || error);
}

function delay(ms) {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}
