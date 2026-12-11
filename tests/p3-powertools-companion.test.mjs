import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  COMPANION_EVENT_TYPES,
  CompanionEventStream,
  POWERTOOLS_PROTOCOL,
  POWERTOOLS_PROTOCOL_VERSION,
  companionInstallDir,
  createProcessExecutor,
  formatCompanionEvent,
  installCompanion,
  isCompanionSlug,
  listInstalledCompanions,
  parseCompanionEvents,
  probeCompanions,
  readCompanionManifest,
  resolveCompanionCatalog,
  runCompanionTurn,
  slugifyCompanionId,
  toCompanionDescriptor,
  uninstallCompanion
} from '../lib/powertools-companion.mjs';

const ADAPTER_BIN = resolve('bin/fleet-powertools-adapter.mjs');

function makeTempDir(prefix = 'fleet-powertools-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/* ---------------------------------------------------------------- *
 * Slug sanitization
 * ---------------------------------------------------------------- */

test('slugifyCompanionId removes middle dots, provider::model separators and unsafe chars', () => {
  const cases = [
    ['doubao::12263429378', 'doubao-12263429378'],
    ['agy::gemini-pro-orchestrator', 'agy-gemini-pro-orchestrator'],
    ['kimi·acp', 'kimi-acp'],
    ['后端 · DeepSeek', 'deepseek'],
    ['backend · doubao::5101', 'backend-doubao-5101'],
    ['Qwen  Code', 'qwen-code'],
    ['C:\\tools\\dsh.exe', 'c-tools-dsh-exe'],
    ['  ::  ', 'companion'],
    ['', 'companion'],
    ['__proto__', 'proto'],
    ['a'.repeat(80), 'a'.repeat(48)]
  ];

  for (const [input, expected] of cases) {
    const slug = slugifyCompanionId(input);
    assert.equal(slug, expected, `slug for ${JSON.stringify(input)}`);
    assert.equal(isCompanionSlug(slug), true, `slug is canonical: ${slug}`);
    assert.equal(slug.includes('·'), false, 'no middle dot');
    assert.equal(slug.includes('::'), false, 'no double colon');
    assert.equal(slug.includes(':'), false, 'no colon at all');
    assert.equal(/[\\/ ]/.test(slug), false, 'no separators or spaces');
    assert.equal(slug, slug.toLowerCase(), 'lowercase');
  }

  assert.equal(slugifyCompanionId('doubao::5101', { fallback: 'custom' }), 'doubao-5101');
  assert.equal(slugifyCompanionId('···', { fallback: 'custom' }), 'custom');
  assert.equal(slugifyCompanionId('role::dsh', { maxLength: 6 }), 'role-d');
});

test('toCompanionDescriptor normalizes presets without breaking ids', () => {
  const descriptor = toCompanionDescriptor({
    id: 'qoder-cli',
    name: 'Qoder CLI',
    protocol: 'acp',
    command: 'qodercli',
    fallbackCommands: ['qoderclicn'],
    args: ['--acp']
  });

  assert.equal(descriptor.id, 'qoder-cli');
  assert.equal(descriptor.transport, 'stdio-ndjson');
  assert.deepEqual(descriptor.fallbackCommands, ['qoderclicn']);
  assert.deepEqual(descriptor.args, ['--acp']);
  assert.equal(descriptor.enabled, true);
  assert.deepEqual(descriptor.capabilities, ['prompt', 'stream', 'session', 'model-select']);

  const disabled = toCompanionDescriptor({ id: 'Kimi::ACP', enabled: false, protocol: 'acp' });
  assert.equal(disabled.id, 'kimi-acp');
  assert.equal(disabled.enabled, false);
});

test('resolveCompanionCatalog merges presets, settings and externalAgents without duplicates', () => {
  const catalog = resolveCompanionCatalog(
    {
      powertools: { companions: [{ id: 'extra::one', command: 'extra' }] },
      externalAgents: [
        { id: 'dsh', name: 'Duplicate dsh', command: 'dsh' },
        { id: 'doubao::5101', protocol: 'api', command: 'doubao' }
      ]
    },
    { presets: [{ id: 'dsh', name: 'DeepSeek Shell', protocol: 'acp', command: 'dsh', args: ['--profile', 'acp'] }] }
  );

  assert.deepEqual(catalog.map((entry) => entry.id), ['dsh', 'extra-one', 'doubao-5101']);
  assert.equal(catalog[0].name, 'DeepSeek Shell', 'first definition wins');
  assert.deepEqual(catalog[0].args, ['--profile', 'acp']);
  assert.equal(catalog[1].command, 'extra');
});

/* ---------------------------------------------------------------- *
 * Probe contract
 * ---------------------------------------------------------------- */

test('probeCompanions returns the stable probe JSON contract', () => {
  const companions = [
    { id: 'qoder-cli', name: 'Qoder CLI', protocol: 'acp', command: 'qodercli', fallbackCommands: ['qoderclicn'], args: ['--acp'] },
    { id: 'doubao::5101', name: 'Doubao', protocol: 'cli', command: 'no-such-binary-xyz' },
    { id: 'kimi-acp', name: 'Kimi', protocol: 'acp', command: 'kimi', enabled: false }
  ];

  const probe = probeCompanions({
    companions,
    settings: {},
    env: {},
    resolveBinaryImpl: (name) => (name === 'qoderclicn' ? 'C:/tools/qoderclicn.exe' : null),
    now: Date.UTC(2026, 0, 2, 3, 4, 5)
  });

  assert.equal(probe.protocol, POWERTOOLS_PROTOCOL);
  assert.equal(probe.version, POWERTOOLS_PROTOCOL_VERSION);
  assert.equal(probe.ok, true);
  assert.equal(probe.generatedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(typeof probe.host.platform, 'string');
  assert.match(probe.host.node, /^v\d+/);

  const [qoder, doubao, kimi] = probe.companions;
  assert.equal(qoder.id, 'qoder-cli');
  assert.equal(qoder.installed, true);
  assert.equal(qoder.binaryPath, 'C:/tools/qoderclicn.exe');
  assert.equal(qoder.command, 'qoderclicn', 'fallback command reported when used');
  assert.deepEqual(qoder.args, ['--acp']);
  assert.equal(qoder.transport, 'stdio-ndjson');
  assert.equal(qoder.installState, 'unknown');

  assert.equal(doubao.id, 'doubao-5101');
  assert.equal(doubao.installed, false);
  assert.equal(doubao.binaryPath, '');

  assert.equal(kimi.installed, false);
  assert.equal(kimi.enabled, false);

  assert.deepEqual(probe.summary, {
    total: 3,
    installed: 1,
    enabled: 2,
    ready: 1,
    installState: 'unknown'
  });

  // The contract must survive a JSON round trip unchanged.
  assert.deepEqual(JSON.parse(JSON.stringify(probe)), probe);
});

test('probeCompanions reports install state against a target directory', () => {
  const targetDir = makeTempDir();
  try {
    installCompanion({
      targetDir,
      companion: { id: 'dsh', protocol: 'acp', command: 'dsh', args: ['--profile', 'acp'] }
    });

    const probe = probeCompanions({
      companions: [
        { id: 'dsh', protocol: 'acp', command: 'dsh' },
        { id: 'qwen-acp', protocol: 'acp', command: 'qwen' }
      ],
      targetDir,
      resolveBinaryImpl: () => null,
      now: 0
    });

    const byId = new Map(probe.companions.map((row) => [row.id, row]));
    assert.equal(byId.get('dsh').installState, 'installed');
    assert.equal(byId.get('dsh').installDir, companionInstallDir(targetDir, 'dsh'));
    assert.equal(byId.get('qwen-acp').installState, 'absent');
    assert.equal(probe.summary.installState, 'tracked');
    assert.equal(probe.summary.installed, 0);
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * Install / uninstall
 * ---------------------------------------------------------------- */

test('installCompanion materializes and refreshes a companion directory', () => {
  const targetDir = makeTempDir();
  try {
    const first = installCompanion({
      targetDir,
      companion: { id: 'doubao::5101', name: 'Doubao 2.1 Flash', protocol: 'acp', command: 'doubao', args: ['--acp'] },
      now: Date.UTC(2026, 0, 1)
    });

    assert.equal(first.ok, true);
    assert.equal(first.id, 'doubao-5101');
    assert.equal(first.created, true);
    assert.equal(first.updated, false);
    assert.equal(first.dir, join(targetDir, '.fleet', 'companions', 'doubao-5101'));
    assert.equal(existsSync(first.manifestPath), true);
    assert.equal(existsSync(first.launcherPath), true);
    assert.match(first.launcherPath, /run\.(cmd|sh)$/);

    const manifest = JSON.parse(readFileSync(first.manifestPath, 'utf8'));
    assert.equal(manifest.protocol, POWERTOOLS_PROTOCOL);
    assert.equal(manifest.version, POWERTOOLS_PROTOCOL_VERSION);
    assert.equal(manifest.id, 'doubao-5101');
    assert.equal(manifest.protocolKind, 'acp');
    assert.equal(manifest.transport, 'stdio-ndjson');
    assert.equal(manifest.command, 'doubao');
    assert.deepEqual(manifest.args, ['--acp']);
    assert.equal(manifest.method, 'session/turn');
    assert.equal(manifest.installedAt, '2026-01-01T00:00:00.000Z');
    assert.deepEqual(manifest.entry.args.slice(-3), ['run', '--companion', 'doubao-5101']);
    assert.equal(manifest.entry.command, process.execPath);

    // directory name is the slug: no `::`, no `·`
    assert.equal(first.dir.includes('::'), false);
    assert.equal(first.dir.includes('·'), false);

    const installed = listInstalledCompanions(targetDir);
    assert.equal(installed.length, 1);
    assert.equal(installed[0].id, 'doubao-5101');
    assert.equal(installed[0].protocol, 'acp');
    assert.deepEqual(installed[0].args, ['--acp']);

    const refreshed = installCompanion({
      targetDir,
      companion: { id: 'doubao::5101', name: 'Doubao 2.1 Flash', protocol: 'acp', command: 'doubao', args: ['--acp', '--stdio'] },
      now: Date.UTC(2026, 0, 3)
    });

    assert.equal(refreshed.created, false);
    assert.equal(refreshed.updated, true);
    assert.equal(refreshed.manifest.installedAt, '2026-01-01T00:00:00.000Z', 'install timestamp preserved');
    assert.equal(refreshed.manifest.updatedAt, '2026-01-03T00:00:00.000Z');
    assert.deepEqual(refreshed.manifest.args, ['--acp', '--stdio']);
    assert.equal(readCompanionManifest(targetDir, 'doubao-5101').updatedAt, '2026-01-03T00:00:00.000Z');

    const removed = uninstallCompanion({ targetDir, companionId: 'doubao::5101' });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(existsSync(removed.dir), false);
    assert.deepEqual(listInstalledCompanions(targetDir), []);
    assert.equal(readCompanionManifest(targetDir, 'doubao-5101'), null);

    const again = uninstallCompanion({ targetDir, companionId: 'doubao-5101' });
    assert.equal(again.ok, false);
    assert.equal(again.removed, false);
    assert.equal(again.reason, 'not-installed');

    assert.throws(() => installCompanion({ targetDir }), /requires companion/);
    assert.throws(() => uninstallCompanion({ targetDir }), /requires companionId/);
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * Event stream order
 * ---------------------------------------------------------------- */

test('runCompanionTurn streams NDJSON events as init -> phase -> delta -> done', async () => {
  const lines = [];
  const observed = [];
  let clock = 1_000;
  const now = () => {
    clock += 100;
    return clock;
  };

  const result = await runCompanionTurn({
    companion: { id: 'dsh', protocol: 'acp', command: 'dsh', args: ['--profile', 'acp'] },
    prompt: 'Summarize the repo',
    cwd: 'C:\\work\\repo',
    model: 'deepseek-chat',
    sessionId: 'sess_1',
    write: (line) => lines.push(line),
    onEvent: (event) => observed.push(event.type),
    now,
    executor: async ({ stream, prompt, model }) => {
      assert.equal(prompt, 'Summarize the repo');
      assert.equal(model, 'deepseek-chat');
      stream.delta('Hel');
      stream.delta('lo');
      return { ok: true, text: 'Hello' };
    }
  });

  assert.deepEqual(observed, ['init', 'phase', 'delta', 'delta', 'done']);
  assert.deepEqual(COMPANION_EVENT_TYPES, ['init', 'phase', 'delta', 'done']);

  assert.equal(lines.every((line) => line.endsWith('\n')), true);
  const events = parseCompanionEvents(lines.join(''));
  assert.deepEqual(events.map((event) => event.type), ['init', 'phase', 'delta', 'delta', 'done']);
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5]);
  assert.equal(events[0].companion, 'dsh');
  assert.equal(events[0].protocol, POWERTOOLS_PROTOCOL);
  assert.equal(events[0].version, POWERTOOLS_PROTOCOL_VERSION);
  assert.equal(events[0].sessionId, 'sess_1');
  assert.equal(events[0].model, 'deepseek-chat');
  assert.equal(events[1].phase, 'prepare');
  assert.equal(events[2].text, 'Hel');
  assert.equal(events[2].channel, 'text');
  assert.equal(events[4].ok, true);
  assert.equal(events[4].text, 'Hello');
  assert.equal(events[4].sessionId, 'sess_1');
  assert.equal(events[4].durationMs >= 0, true);

  assert.equal(result.ok, true);
  assert.equal(result.protocol, POWERTOOLS_PROTOCOL);
  assert.equal(result.provider, 'dsh');
  assert.equal(result.modelId, 'deepseek-chat');
  assert.equal(result.text, 'Hello');
  assert.equal(result.error, '');
  assert.equal(result.events.length, 5);
  assert.equal(formatCompanionEvent({ seq: 1, type: 'init' }), '{"seq":1,"type":"init"}\n');
});

test('CompanionEventStream refuses out-of-order events', () => {
  const stream = new CompanionEventStream({ companion: 'doubao::5101' });

  assert.throws(() => stream.delta('early'), /before init/);
  assert.throws(() => stream.phase('prepare'), /before init/);
  assert.throws(() => stream.done({ ok: true }), /before init/);

  const init = stream.init({ sessionId: 's1' });
  assert.equal(init.type, 'init');
  assert.equal(init.companion, 'doubao-5101');
  assert.throws(() => stream.init({}), /init already emitted/);

  stream.phase('prepare');
  stream.delta('chunk', { channel: 'thought' });
  assert.equal(stream.text, '', 'thought deltas do not accumulate into answer text');
  stream.delta('answer');
  assert.equal(stream.text, 'answer');

  const done = stream.done({ ok: true });
  assert.equal(done.text, 'answer', 'done falls back to accumulated text');
  assert.equal(stream.state, 'done');

  assert.throws(() => stream.delta('late'), /after done/);
  assert.throws(() => stream.phase('late'), /after done/);
  assert.throws(() => stream.done({ ok: false }), /after done/);
  assert.throws(() => stream.emit('bogus'), /unknown event type/);
  assert.equal(stream.events.length, 5);
  assert.equal(stream.toNdjson().split('\n').filter(Boolean).length, 5);
});

test('runCompanionTurn fails cleanly without a prompt', async () => {
  const result = await runCompanionTurn({
    companion: { id: 'kimi-acp', protocol: 'acp', command: 'kimi' },
    prompt: '   ',
    executor: async () => {
      throw new Error('executor must not run');
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'EMPTY_PROMPT');
  assert.deepEqual(result.events.map((event) => event.type), ['init', 'done']);
});

test('runCompanionTurn reports executor failures in the done event', async () => {
  const result = await runCompanionTurn({
    companion: { id: 'dsh', protocol: 'acp', command: 'dsh' },
    prompt: 'do work',
    executor: async ({ stream }) => {
      stream.delta('partial');
      return { ok: false, text: 'partial', error: 'exit code 7' };
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'exit code 7');
  assert.equal(result.text, 'partial');
  const done = result.events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.ok, false);
  assert.equal(done.error, 'exit code 7');
});

/* ---------------------------------------------------------------- *
 * Plain CLI executor (fake child process)
 * ---------------------------------------------------------------- */

function fakeSpawn({ chunks = [], code = 0, stderr = '', onSpawn = () => {} } = {}) {
  return (command, args, options) => {
    const child = new EventEmitter();
    const stdinData = [];
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stdin = { end: (data) => stdinData.push(String(data)) };
    child.kill = () => {};
    child.captured = { command, args, options, stdinData };

    onSpawn(child);
    setTimeout(() => {
      for (const chunk of chunks) child.stdout.emit('data', chunk);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', code);
    }, 5);

    return child;
  };
}

test('createProcessExecutor streams stdout and feeds the prompt', async () => {
  let captured = null;
  const companion = { id: 'dsh', protocol: 'cli', command: 'dsh-bin', args: ['--profile', 'acp'] };
  const executor = createProcessExecutor({
    companion,
    spawnImpl: fakeSpawn({ chunks: ['hello ', 'world'], onSpawn: (child) => { captured = child; } }),
    env: { PATH: '/usr/bin' }
  });

  const result = await runCompanionTurn({ companion, prompt: 'ping', executor });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'hello world');
  assert.deepEqual(result.events.map((event) => event.type), ['init', 'phase', 'delta', 'delta', 'done']);
  assert.deepEqual(captured.captured.args, ['--profile', 'acp']);
  assert.equal(captured.captured.command, 'dsh-bin');
  assert.deepEqual(captured.captured.stdinData, ['ping']);
  assert.equal(captured.captured.options.windowsHide, true);
});

test('createProcessExecutor surfaces a non-zero exit as a failed turn', async () => {
  const companion = { id: 'kimi-acp', protocol: 'cli', command: 'kimi-bin' };
  const executor = createProcessExecutor({ companion, spawnImpl: fakeSpawn({ chunks: ['oops'], code: 3, stderr: 'boom\n' }) });

  const result = await runCompanionTurn({ companion, prompt: 'go', executor });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'boom');
  assert.equal(result.events.at(-1).ok, false);
});

/* ---------------------------------------------------------------- *
 * Happy-path ACP / template executors are wired through
 * ---------------------------------------------------------------- */

test('resolveCompanionExecutor prefers the ACP adapter for acp companions', async () => {
  const { resolveCompanionExecutor } = await import('../lib/powertools-companion.mjs');
  const acpExecutor = await resolveCompanionExecutor({ companion: { id: 'dsh', protocol: 'acp', command: 'dsh' } });
  assert.equal(typeof acpExecutor, 'function');

  const cliExecutor = await resolveCompanionExecutor({ companion: { id: 'x', protocol: 'cli', command: 'x' } });
  assert.equal(typeof cliExecutor, 'function');
  assert.notEqual(cliExecutor, acpExecutor);
});

/* ---------------------------------------------------------------- *
 * Adapter CLI integration
 * ---------------------------------------------------------------- */

test('adapter CLI probe prints the probe JSON contract', () => {
  const targetDir = makeTempDir();
  try {
    const stdout = execFileSync(process.execPath, [ADAPTER_BIN, 'probe', '--target', targetDir], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' }
    });

    const probe = JSON.parse(stdout);
    assert.equal(probe.protocol, POWERTOOLS_PROTOCOL);
    assert.equal(probe.version, 1);
    assert.equal(probe.ok, true);
    assert.equal(Array.isArray(probe.companions), true);
    assert.equal(probe.summary.total, probe.companions.length);
    for (const row of probe.companions) {
      assert.equal(isCompanionSlug(row.id), true);
      assert.equal(row.transport, 'stdio-ndjson');
    }
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test('adapter CLI lists installed companions and rejects unknown ids', () => {
  const targetDir = makeTempDir();
  try {
    installCompanion({
      targetDir,
      companion: { id: 'dsh', protocol: 'acp', command: 'dsh', args: ['--profile', 'acp'] }
    });

    const listed = JSON.parse(execFileSync(process.execPath, [ADAPTER_BIN, 'list', '--target', targetDir], { encoding: 'utf8' }));
    assert.equal(listed.ok, true);
    assert.equal(listed.version, 1);
    assert.deepEqual(listed.installed.map((entry) => entry.id), ['dsh']);

    const unknownRun = spawnSync(
      process.execPath,
      [ADAPTER_BIN, 'run', '--companion', 'not-a-real-companion', '--prompt', 'hi'],
      { encoding: 'utf8' }
    );
    assert.equal(unknownRun.status, 2);
    assert.match(unknownRun.stderr, /unknown companion/i);

    const missingPrompt = spawnSync(process.execPath, [ADAPTER_BIN, 'run', '--companion', 'dsh'], { encoding: 'utf8' });
    assert.equal(missingPrompt.status, 2);
    assert.match(missingPrompt.stderr, /requires --companion/i);
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test('adapter CLI serve answers initialize and shutdown over NDJSON', () => {
  const targetDir = makeTempDir();
  try {
    const run = spawnSync(process.execPath, [ADAPTER_BIN, 'serve', '--target', targetDir], {
      input: '{"id":1,"method":"initialize"}\n{"id":2,"method":"shutdown"}\n',
      encoding: 'utf8'
    });

    assert.equal(run.status, 0, run.stderr);
    const replies = run.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    assert.equal(replies.length, 2);
    assert.equal(replies[0].type, 'result');
    assert.equal(replies[0].requestId, 1);
    assert.equal(replies[0].method, 'initialize');
    assert.equal(replies[0].result.protocol, POWERTOOLS_PROTOCOL);
    assert.equal(replies[0].result.version, 1);
    assert.deepEqual(replies[1].result, { ok: true });

    const badJson = spawnSync(process.execPath, [ADAPTER_BIN, 'serve', '--target', targetDir], {
      input: 'not-json\n{"id":9,"method":"nope"}\n',
      encoding: 'utf8'
    });
    const badReplies = badJson.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(badReplies[0].code, 'INVALID_JSON');
    assert.equal(badReplies[1].code, 'UNKNOWN_METHOD');
    assert.equal(badReplies[1].requestId, 9);
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});
