import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  EXTERNAL_AGENT_PRESETS,
  probeExternalAgents,
  resolveExternalAgentSpec,
  runAcpSessionTurn,
  runTemplateCliTurn
} from '../lib/adapters/acp-cli-adapter.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'fleet-acp-'));
const acpScript = join(workDir, 'mock-acp.cjs');
const cliScript = join(workDir, 'mock-cli.cjs');

writeFileSync(
  acpScript,
  `const readline = require('node:readline');

const mode = process.argv[2] || 'happy';
const toolKind = process.argv[3] || 'edit';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let first = true;
let promptId = null;

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function ok(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function update(update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update } });
}
function chunk(text, kind) {
  update({ sessionUpdate: kind || 'agent_message_chunk', content: { type: 'text', text } });
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === undefined) {
    if (msg.id === 777) {
      const optionId = (msg.result && msg.result.outcome && msg.result.outcome.optionId) || 'none';
      chunk('decision:' + optionId);
      if (promptId !== null) { ok(promptId, { stopReason: 'end_turn' }); promptId = null; }
    }
    return;
  }

  const { id, method, params = {} } = msg;

  if (first) {
    first = false;
    if (method !== 'initialize') {
      process.stderr.write('expected initialize first, got ' + method + '\\n');
      process.exit(1);
    }
  }

  if (method === 'initialize') {
    if (mode === 'timeout') return;
    if (params.protocolVersion !== 1) { fail(id, -32602, 'bad protocolVersion'); return; }
    ok(id, { protocolVersion: 1, agentCapabilities: {} });
    return;
  }

  if (method === 'session/resume') {
    if (mode === 'resume') { ok(id, { sessionId: 'resumed-1' }); return; }
    fail(id, -32601, 'method not found');
    return;
  }

  if (method === 'session/load') {
    if (mode === 'load') { ok(id, { sessionId: 'loaded-1' }); return; }
    fail(id, -32601, 'method not found');
    return;
  }

  if (method === 'session/new') {
    ok(id, { sessionId: mode === 'new' ? 'fresh-1' : 'unexpected-new' });
    return;
  }

  if (method === 'session/set_config_option') {
    chunk('cfg:' + params.configId + '=' + params.value + '|');
    ok(id, {});
    return;
  }

  if (method === 'session/prompt') {
    if (mode === 'error') { fail(id, -32000, 'model exploded'); return; }

    if (mode === 'permission') {
      promptId = id;
      send({
        jsonrpc: '2.0',
        id: 777,
        method: 'session/request_permission',
        params: {
          sessionId: 's',
          toolCall: {
            toolCallId: 't1',
            title: toolKind === 'execute' ? 'Run command' : 'Edit file',
            kind: toolKind,
            rawInput: toolKind === 'execute' ? { command: 'rm -rf /' } : { path: 'src/app.js' }
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' }
          ]
        }
      });
      return;
    }

    chunk('Hello ');
    chunk('world');
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      title: 'Write file',
      kind: 'edit',
      status: 'pending',
      rawInput: { path: 'src/app.js' },
      locations: [{ path: 'src/other.js' }]
    });
    ok(id, { stopReason: 'end_turn' });
    return;
  }

  fail(id, -32601, 'unknown method ' + method);
});
`,
  'utf8'
);

writeFileSync(
  cliScript,
  `const mode = process.argv[2] || 'argv';

if (mode === 'argv') {
  process.stdout.write(JSON.stringify(process.argv.slice(3)) + '\\n');
  process.stdout.write('session_id=abc123\\n');
  process.exit(0);
}

if (mode === 'ndjson') {
  process.stdout.write(JSON.stringify({ type: 'text', text: 'alpha' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'file_edit', path: 'src/a.js' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'text', text: 'beta' }) + '\\n');
  process.exit(0);
}

if (mode === 'fail') {
  process.stdout.write('boom\\n');
  process.exit(3);
}

process.exit(0);
`,
  'utf8'
);

after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function acpSpec(mode = 'happy', toolKind = 'edit') {
  return {
    id: 'mock-acp',
    name: 'Mock ACP',
    protocol: 'acp',
    command: 'node',
    binaryPath: process.execPath,
    args: [acpScript, mode, toolKind]
  };
}

function cliSpec(cliOptions, extra = {}) {
  return {
    id: 'mock-cli',
    name: 'Mock CLI',
    protocol: 'template',
    command: 'node',
    binaryPath: process.execPath,
    cliOptions,
    ...extra
  };
}

test('exposes the nine built-in ACP presets', () => {
  const ids = EXTERNAL_AGENT_PRESETS.map((preset) => preset.id);
  assert.deepEqual(ids, [
    'dsh',
    'qoder-cli',
    'qwen-acp',
    'kimi-acp',
    'codebuddy-acp',
    'gemini-acp',
    'cursor-acp',
    'copilot-acp',
    'opencode-acp'
  ]);

  for (const preset of EXTERNAL_AGENT_PRESETS) {
    assert.equal(preset.protocol, 'acp', `${preset.id} protocol`);
    assert.ok(preset.command, `${preset.id} command`);
    assert.ok(Array.isArray(preset.args), `${preset.id} args`);
  }

  const byId = Object.fromEntries(EXTERNAL_AGENT_PRESETS.map((preset) => [preset.id, preset]));
  assert.deepEqual(byId.dsh.args, ['--profile', 'acp']);
  assert.deepEqual(byId['qoder-cli'].fallbackCommands, ['qoderclicn']);
  assert.deepEqual(byId['qwen-acp'].args, ['--acp']);
  assert.deepEqual(byId['kimi-acp'].args, ['acp']);
  assert.deepEqual(byId['cursor-acp'].fallbackCommands, ['agent']);
  assert.deepEqual(byId['copilot-acp'].args, ['--acp', '--stdio']);
  assert.deepEqual(byId['opencode-acp'].args, ['acp']);
});

test('resolveExternalAgentSpec merges presets with externalAgents overrides', () => {
  const dsh = resolveExternalAgentSpec('dsh');
  assert.equal(dsh.id, 'dsh');
  assert.equal(dsh.command, 'dsh');
  assert.equal(dsh.protocol, 'acp');
  assert.deepEqual(dsh.args, ['--profile', 'acp']);
  assert.equal(dsh.enabled, true);

  const qoder = resolveExternalAgentSpec('qoder-cli');
  assert.deepEqual(qoder.fallbackCommands, ['qoderclicn']);

  const settings = {
    externalAgents: [
      { id: 'dsh', command: 'dsh-custom', args: ['--x'], enabled: false },
      { id: 'my-acp', name: 'Mine', protocol: 'acp', command: 'mine', args: ['go'] }
    ]
  };

  const overridden = resolveExternalAgentSpec('dsh', settings);
  assert.equal(overridden.command, 'dsh-custom');
  assert.deepEqual(overridden.args, ['--x']);
  assert.equal(overridden.enabled, false);

  const custom = resolveExternalAgentSpec('my-acp', settings);
  assert.equal(custom.name, 'Mine');
  assert.equal(custom.command, 'mine');

  assert.equal(resolveExternalAgentSpec('nope'), null);
  assert.equal(resolveExternalAgentSpec(''), null);
});

test('probeExternalAgents reports installation via binary resolution', () => {
  const settings = {
    binaryOverrides: { dsh: process.execPath },
    externalAgents: [{ id: 'ghost-agent', protocol: 'acp', command: 'fleet-definitely-missing-binary' }]
  };
  const probed = probeExternalAgents({ settings, env: process.env });

  assert.equal(probed.length, 10);

  const dsh = probed.find((entry) => entry.id === 'dsh');
  assert.equal(dsh.installed, true);
  assert.equal(dsh.binaryPath, process.execPath);
  assert.equal(dsh.enabled, true);
  assert.equal(dsh.protocol, 'acp');

  const ghost = probed.find((entry) => entry.id === 'ghost-agent');
  assert.equal(ghost.installed, false);
  assert.equal(ghost.binaryPath, '');
  assert.equal(ghost.enabled, true);

  for (const entry of probed) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'binaryPath',
      'enabled',
      'id',
      'installed',
      'name',
      'protocol'
    ]);
  }
});

test('runAcpSessionTurn drives initialize -> session/new -> config -> prompt', async () => {
  const events = [];
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('new'),
    prompt: 'build the module',
    cwd: workDir,
    model: 'glm-5',
    effort: 'high',
    timeoutMs: 15_000,
    onEvent: (event) => events.push(event)
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.provider, 'mock-acp');
  assert.equal(result.modelId, 'glm-5');
  assert.equal(result.sessionId, 'fresh-1');
  assert.ok(result.durationMs >= 0);

  assert.ok(result.text.includes('cfg:model=glm-5|'), result.text);
  assert.ok(result.text.includes('cfg:reasoning_effort=high|'), result.text);
  assert.ok(result.text.includes('Hello world'), result.text);
  assert.equal(result.text.slice(-11), 'Hello world');

  assert.deepEqual(result.touchedFiles.sort(), ['src/app.js', 'src/other.js']);

  const types = events.map((event) => event.type);
  assert.ok(types.includes('text'));
  assert.ok(types.includes('thought'));
  assert.ok(types.includes('tool_call'));
  assert.ok(types.includes('session'));
  assert.ok(events.some((event) => event.type === 'thought' && event.text === 'thinking'));
});

test('runAcpSessionTurn prefers session/resume for a known session', async () => {
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('resume'),
    prompt: 'continue',
    cwd: workDir,
    sessionId: 'client-session',
    timeoutMs: 15_000
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.sessionId, 'resumed-1');
});

test('runAcpSessionTurn falls back from session/resume to session/load', async () => {
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('load'),
    prompt: 'continue',
    cwd: workDir,
    sessionId: 'client-session',
    timeoutMs: 15_000
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.sessionId, 'loaded-1');
});

test('runAcpSessionTurn falls back to session/new when resume and load fail', async () => {
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('new'),
    prompt: 'continue',
    cwd: workDir,
    sessionId: 'client-session',
    timeoutMs: 15_000
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.sessionId, 'fresh-1');
});

test('runAcpSessionTurn rejects permission requests that policy denies', async () => {
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('permission', 'edit'),
    prompt: 'write a file',
    cwd: workDir,
    permission: 'read-only',
    timeoutMs: 15_000
  });

  assert.equal(result.ok, true, result.error);
  assert.ok(result.text.includes('decision:reject_once'), result.text);
});

test('runAcpSessionTurn allows permission requests that policy approves', async () => {
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('permission', 'edit'),
    prompt: 'write a file',
    cwd: workDir,
    permission: 'workspace-write',
    timeoutMs: 15_000
  });

  assert.equal(result.ok, true, result.error);
  assert.ok(result.text.includes('decision:allow_once'), result.text);
});

test('runAcpSessionTurn defers "ask" decisions to onPermissionRequest', async () => {
  const askedFor = [];
  const rejected = await runAcpSessionTurn({
    agentSpec: acpSpec('permission', 'execute'),
    prompt: 'run a command',
    cwd: workDir,
    permission: 'workspace-exec',
    timeoutMs: 15_000,
    onPermissionRequest: async (request) => {
      askedFor.push(request.policy.decision);
      return false;
    }
  });

  assert.equal(rejected.ok, true, rejected.error);
  assert.deepEqual(askedFor, ['ask']);
  assert.ok(rejected.text.includes('decision:reject_once'), rejected.text);

  const approved = await runAcpSessionTurn({
    agentSpec: acpSpec('permission', 'execute'),
    prompt: 'run a command',
    cwd: workDir,
    permission: 'workspace-exec',
    timeoutMs: 15_000,
    onPermissionRequest: async () => ({ allowed: true })
  });

  assert.equal(approved.ok, true, approved.error);
  assert.ok(approved.text.includes('decision:allow_once'), approved.text);

  const rejectedByDefault = await runAcpSessionTurn({
    agentSpec: acpSpec('permission', 'execute'),
    prompt: 'run a command',
    cwd: workDir,
    permission: 'workspace-exec',
    timeoutMs: 15_000
  });

  assert.ok(rejectedByDefault.text.includes('decision:reject_once'), rejectedByDefault.text);
});

test('runAcpSessionTurn surfaces protocol errors without throwing', async () => {
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('error'),
    prompt: 'fail please',
    cwd: workDir,
    timeoutMs: 15_000
  });

  assert.equal(result.ok, false);
  assert.equal(result.text, '');
  assert.ok(result.error.includes('model exploded'), result.error);
  assert.deepEqual(result.touchedFiles, []);
});

test('runAcpSessionTurn times out a silent agent', async () => {
  const started = Date.now();
  const result = await runAcpSessionTurn({
    agentSpec: acpSpec('timeout'),
    prompt: 'never answered',
    cwd: workDir,
    timeoutMs: 600
  });

  assert.equal(result.ok, false);
  assert.ok(result.error.includes('超时'), result.error);
  assert.ok(Date.now() - started < 10_000, 'timeout must not hang');
});

test('runAcpSessionTurn reports a spawn failure instead of throwing', async () => {
  const result = await runAcpSessionTurn({
    agentSpec: {
      id: 'missing-bin',
      protocol: 'acp',
      command: 'fleet-definitely-missing-binary',
      args: []
    },
    prompt: 'hi',
    cwd: workDir,
    timeoutMs: 5_000
  });

  assert.equal(result.ok, false);
  assert.ok(result.error.length > 0);
  assert.equal(result.provider, 'missing-bin');
});

test('runTemplateCliTurn interpolates argsTemplate placeholders', async () => {
  const events = [];
  const result = await runTemplateCliTurn({
    agentSpec: cliSpec({
      argsTemplate: [cliScript, 'argv', '{{prompt}}', '{{model}}', '{{effort}}', '{{permission}}'],
      sessionIdPattern: 'session_id=(\\w+)'
    }),
    prompt: 'hello there',
    cwd: workDir,
    model: 'glm-5',
    effort: 'high',
    permission: 'workspace-write',
    timeoutMs: 15_000,
    onEvent: (event) => events.push(event)
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.provider, 'mock-cli');
  assert.equal(result.modelId, 'glm-5');
  assert.deepEqual(
    JSON.parse(result.text.split('\n')[0]),
    ['hello there', 'glm-5', 'high', 'workspace-write']
  );
  assert.equal(result.sessionId, 'abc123');
  assert.ok(events.length > 0);
});

test('runTemplateCliTurn uses resumeArgsTemplate when a sessionId is supplied', async () => {
  const result = await runTemplateCliTurn({
    agentSpec: cliSpec({
      argsTemplate: [cliScript, 'argv', 'fresh', '{{sessionId}}'],
      resumeArgsTemplate: [cliScript, 'argv', 'resume', '{{sessionId}}']
    }),
    prompt: 'ignored',
    cwd: workDir,
    sessionId: 'sess-42',
    timeoutMs: 15_000
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.sessionId, 'sess-42');
  assert.deepEqual(JSON.parse(result.text.split('\n')[0]), ['resume', 'sess-42']);
});

test('runTemplateCliTurn parses ndjson streams and collects touched files', async () => {
  const result = await runTemplateCliTurn({
    agentSpec: cliSpec({
      argsTemplate: [cliScript, 'ndjson'],
      outputFormat: 'ndjson'
    }),
    prompt: 'go',
    cwd: workDir,
    timeoutMs: 15_000
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.text, 'alphabeta');
  assert.deepEqual(result.touchedFiles, ['src/a.js']);
});

test('runTemplateCliTurn reports non-zero exit codes', async () => {
  const result = await runTemplateCliTurn({
    agentSpec: cliSpec({ argsTemplate: [cliScript, 'fail'] }),
    prompt: 'go',
    cwd: workDir,
    timeoutMs: 15_000
  });

  assert.equal(result.ok, false);
  assert.equal(result.text, 'boom');
  assert.ok(result.error.includes('3'), result.error);
});

test('runTemplateCliTurn rejects an unusable spec without spawning', async () => {
  let spawned = false;
  const result = await runTemplateCliTurn({
    agentSpec: null,
    prompt: 'go',
    spawnImpl: () => {
      spawned = true;
      return spawn(process.execPath, ['-e', '']);
    }
  });

  assert.equal(result.ok, false);
  assert.equal(spawned, false);
  assert.ok(result.error.length > 0);
});
