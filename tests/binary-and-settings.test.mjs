import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveAgyModelAndEffort, runTargetAdapter } from '../lib/adapters/index.mjs';
import {
  buildCleanChildEnv,
  getDeterministicSearchDirs,
  isExecutable,
  resolveBinary,
  resolveShellExecution,
  resolveSpawnCommand
} from '../lib/binary-resolver.mjs';
import { Cerebellum, resolveRoute } from '../lib/cerebellum.mjs';
import { getDefaultMemoryNestDir, resolveFleetPaths } from '../lib/paths.mjs';
import { DEFAULT_SETTINGS, ensureInitializedSettings, patchSettings } from '../lib/settings.mjs';
import { createFleetMcpServer } from '../scripts/fleet-mcp.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = resolve(__dirname, '../scripts/fleet-hook.mjs');

test('resolves persistent node and doubao binaries even with empty PATH', () => {
  const emptyPathEnv = { ...process.env, PATH: '', Path: '' };
  const nodeBin = resolveBinary('node', {}, emptyPathEnv);
  const doubaoBin = resolveBinary('doubao', {}, emptyPathEnv);
  assert.ok(nodeBin && existsSync(nodeBin), `expected node binary, got ${nodeBin}`);
  // Fresh Ubuntu CI hosts have no doubao CLI; only assert discovery when it is installed.
  if (resolveBinary('doubao', {}, process.env)) {
    assert.ok(doubaoBin && existsSync(doubaoBin), `expected doubao binary, got ${doubaoBin}`);
  }

  const cleanEnv = buildCleanChildEnv(emptyPathEnv);
  assert.equal(cleanEnv.CI, '1');
  assert.equal(cleanEnv.NO_COLOR, '1');
  assert.ok(cleanEnv.PATH.length > 0);
});

test('Ubuntu 22.04 / Linux compatibility: fnm/nvm/volta/pnpm/npm-global/snap search paths, POSIX env, bash -lc, and isolated memory-nest', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-ubuntu-'));
  try {
    const home = join(tmp, 'home', 'ubuntu');
    const env = {
      PATH: '',
      FNM_DIR: join(home, 'opt', 'fnm'),
      NVM_DIR: join(home, '.nvm'),
      VOLTA_HOME: join(home, '.volta'),
      PNPM_HOME: join(home, '.pnpm-global')
    };

    const fnmDefault = join(env.FNM_DIR, 'aliases', 'default', 'bin');
    const fnmV24 = join(env.FNM_DIR, 'node-versions', 'v24.1.0', 'installation', 'bin');
    const fnmV22 = join(env.FNM_DIR, 'node-versions', 'v22.14.0', 'installation', 'bin');
    const fnmHomeAlias = join(home, '.fnm', 'aliases', 'default', 'bin');
    const nvmV22 = join(env.NVM_DIR, 'versions', 'node', 'v22.13.0', 'bin');
    const voltaBin = join(env.VOLTA_HOME, 'bin');
    const miseShims = join(home, '.local', 'share', 'mise', 'shims');
    const miseV22 = join(home, '.local', 'share', 'mise', 'installs', 'node', '22.15.0', 'bin');
    const asdfShims = join(home, '.asdf', 'shims');
    const npmGlobal = join(home, '.npm-global', 'bin');
    const yarnBin = join(home, '.yarn', 'bin');
    const localBin = join(home, '.local', 'bin');
    const antigravityBin = join(home, '.antigravity', 'bin');

    const madeDirs = [
      fnmDefault, fnmV24, fnmV22, fnmHomeAlias, nvmV22, voltaBin,
      miseShims, miseV22, asdfShims, env.PNPM_HOME, npmGlobal, yarnBin, localBin, antigravityBin
    ];
    for (const dir of madeDirs) mkdirSync(dir, { recursive: true });

    const makeBin = (dir, name) => {
      const p = join(dir, name);
      writeFileSync(p, '#!/usr/bin/env bash\necho fleet-fake\n', 'utf8');
      chmodSync(p, 0o755);
      return p;
    };
    const fnmNode = makeBin(fnmDefault, 'node');
    const npmGlobalNode = makeBin(npmGlobal, 'node');
    const doubaoBin = makeBin(npmGlobal, 'doubao');
    const pnpmBin = makeBin(env.PNPM_HOME, 'pnpm');

    const dirs = getDeterministicSearchDirs(env, home, 'linux');

    for (const dir of [...madeDirs, '/opt/homebrew/bin', '/usr/local/bin', '/snap/bin', '/usr/bin', '/bin', '/opt/Antigravity/bin', '/usr/share/antigravity/bin']) {
      assert.ok(dirs.includes(dir), `expected Linux search dir: ${dir}`);
    }

    // fnm default alias -> newest installed version -> older version -> nvm -> ... -> apt dirs
    assert.ok(dirs.indexOf(fnmDefault) < dirs.indexOf(fnmV24), 'fnm alias must precede versions');
    assert.ok(dirs.indexOf(fnmV24) < dirs.indexOf(fnmV22), 'fnm versions must be newest-first');
    assert.ok(dirs.indexOf(fnmV22) < dirs.indexOf(nvmV22), 'fnm must precede nvm');
    assert.ok(dirs.indexOf(nvmV22) < dirs.indexOf(voltaBin), 'nvm must precede volta');
    assert.ok(dirs.indexOf(voltaBin) < dirs.indexOf(miseShims), 'volta must precede mise');
    assert.ok(dirs.indexOf(npmGlobal) < dirs.indexOf('/usr/bin'), 'npm-global must precede apt node');
    assert.ok(dirs.indexOf('/usr/local/bin') < dirs.indexOf('/usr/bin'), 'apt node must not shadow /usr/local');

    // Ubuntu apt node in a late dir must never win over the fnm Node 22/24 install.
    assert.equal(resolveBinary('node', {}, env, home, 'linux'), fnmNode);
    assert.notEqual(resolveBinary('node', {}, env, home, 'linux'), npmGlobalNode);
    assert.equal(resolveBinary('doubao', {}, env, home, 'linux'), doubaoBin);
    assert.equal(resolveBinary('pnpm', {}, env, home, 'linux'), pnpmBin);
    assert.equal(resolveBinary('fleet-missing-binary', {}, env, home, 'linux'), null);

    const cleanEnv = buildCleanChildEnv(env, [localBin], home, 'linux');
    assert.equal(cleanEnv.CI, '1');
    assert.equal(cleanEnv.NO_COLOR, '1');
    assert.equal(cleanEnv.FORCE_COLOR, '0');
    assert.equal(cleanEnv.TERM, 'dumb');
    assert.ok(cleanEnv.PATH.startsWith(localBin), 'extra bin dirs must lead PATH');
    assert.ok(cleanEnv.PATH.includes(':'), 'POSIX PATH must use colon delimiter');
    assert.equal(cleanEnv.Path, undefined, 'POSIX env must not create Win32 Path key');
    assert.ok(cleanEnv.PATH.includes(fnmDefault));
    assert.ok(cleanEnv.PATH.includes(npmGlobal));

    const shell = resolveShellExecution('npm test', 'linux');
    assert.equal(shell.file, 'bash');
    assert.deepEqual(shell.args, ['-lc', 'npm test']);

    const spawnPlan = resolveSpawnCommand(fnmNode, ['--version'], '', 'linux');
    assert.equal(spawnPlan.command, fnmNode);
    assert.deepEqual(spawnPlan.args, ['--version']);
    assert.equal(spawnPlan.spawnOptions.windowsHide, true);

    // POSIX never unwraps Windows .cmd shims.
    const cmdShim = join(npmGlobal, 'doubao.cmd');
    const cmdPlan = resolveSpawnCommand(cmdShim, ['--version'], '', 'linux');
    assert.equal(cmdPlan.command, cmdShim);
    assert.deepEqual(cmdPlan.args, ['--version']);

    // A custom home must stay isolated from the real host user's home directory.
    const nest = getDefaultMemoryNestDir(home, 'linux');
    assert.equal(nest, join(home, 'Agent_collaboration', 'memory-nest'));
    assert.notEqual(resolve(nest), resolve(join(homedir(), 'Agent_collaboration', 'memory-nest')), 'tests must never write into the real memory nest');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('codex and claude stay disabled by default and block free-quota leakage', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-settings-'));
  try {
    const paths = resolveFleetPaths({ HOME: tmp, FLEET_DATA_DIR: join(tmp, 'data'), FLEET_MEMORY_NEST_DIR: join(tmp, 'nest') });
    const settings = ensureInitializedSettings(paths);

    assert.equal(settings.providers.codex.enabled, false);
    assert.equal(settings.providers.codex.reserveFreeQuota, true);
    assert.equal(settings.providers.claude.enabled, false);
    assert.equal(settings.providers.doubao.enabled, true);

    const routeCodex = resolveRoute({ role: 'scaffold', explicitTarget: 'codex::default', prompt: 'test', settings });
    assert.equal(routeCodex.allowed, false);
    assert.match(routeCodex.reason, /已禁用|保护配额/);

    const directCodexRes = await runTargetAdapter({ target: 'codex::default', prompt: 'hi', cwd: tmp, settings });
    assert.equal(directCodexRes.ok, false);
    assert.equal(directCodexRes.blocked, true);
    assert.equal(directCodexRes.code, 'QUOTA_RESERVED');

    const updated = patchSettings({ providers: { codex: { enabled: true } } }, paths);
    assert.equal(updated.providers.codex.enabled, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('inline @provider:model override parses cleanly and preserves prompt body', () => {
  const res = resolveRoute({
    role: 'scaffold',
    prompt: '@doubao:glm-5.4 Implement healthcheck endpoint',
    settings: DEFAULT_SETTINGS
  });
  assert.equal(res.allowed, true);
  assert.equal(res.provider, 'doubao');
  assert.equal(res.target, 'doubao::12263429378');
  assert.equal(res.cleanedPrompt, 'Implement healthcheck endpoint');

  const withEffortEn = resolveRoute({
    role: 'backend',
    prompt: '@doubao:glm-5.4#max Optimize SQLite WAL query',
    settings: DEFAULT_SETTINGS
  });
  assert.equal(withEffortEn.allowed, true);
  assert.equal(withEffortEn.target, 'doubao::12263429378');
  assert.equal(withEffortEn.effort, 'max');
  assert.equal(withEffortEn.cleanedPrompt, 'Optimize SQLite WAL query');

  const withEffortCn = resolveRoute({
    role: 'frontend_ui',
    prompt: '@minimax#最高 美化控制台排版',
    settings: DEFAULT_SETTINGS
  });
  assert.equal(withEffortCn.allowed, true);
  assert.equal(withEffortCn.target, 'doubao::9266700802');
  assert.equal(withEffortCn.effort, 'max');
  assert.equal(withEffortCn.cleanedPrompt, '美化控制台排版');

  const agyResolved = resolveAgyModelAndEffort('claude-opus-5-5-high', 'medium');
  assert.equal(agyResolved.modelId, 'claude-opus-5-5-medium');
  assert.equal(agyResolved.effort, 'medium');
});

test('master toggle disables dispatch/MCP/hooks and restores live when re-enabled', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-master-toggle-'));
  try {
    const env = {
      ...process.env,
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
    };
    const paths = resolveFleetPaths(env);
    const initial = ensureInitializedSettings(paths);
    assert.equal(initial.enabled, true);

    const invokeHook = (eventName, payload) => {
      const stdout = execFileSync(process.execPath, ['--no-warnings', HOOK_SCRIPT, eventName], {
        env,
        input: JSON.stringify(payload),
        encoding: 'utf8'
      });
      return JSON.parse(stdout.trim() || '{}');
    };

    const convId = 'conv-toggle-test-1';
    const start1 = invokeHook('SessionStart', { conversationId: convId });
    assert.equal(start1.injectSteps?.length, 1);
    assert.match(start1.injectSteps[0].systemMessage.systemMessage, /Auto-Active on Startup/);

    const preNoop = invokeHook('PreInvocation', { conversationId: convId });
    assert.deepEqual(preNoop, {});

    const allowTool = invokeHook('PreToolUse', {
      conversationId: convId,
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'fleet_fleet_orchestrator', ToolName: 'fleet_dispatch_task' } }
    });
    assert.equal(allowTool.decision, 'allow');

    // Flip master switch OFF
    patchSettings({ enabled: false }, paths);

    const cerebellum = new Cerebellum(paths);
    const mcp = createFleetMcpServer(env);
    try {
      const dRes = await cerebellum.dispatchTask({ prompt: 'hi', cwd: tmp });
      assert.equal(dRes.ok, false);
      assert.equal(dRes.disabled, true);
      assert.equal(dRes.code, 'FLEET_DISABLED');

      const dagRes = await cerebellum.runDag({
        goal: 'test',
        cwd: tmp,
        tasks: [{ id: 't1', prompt: 'hello' }]
      });
      assert.equal(dagRes.ok, false);
      assert.equal(dagRes.disabled, true);
      assert.equal(dagRes.code, 'FLEET_DISABLED');

      const mcpDispatch = await mcp.handleToolCall('fleet_dispatch_task', { prompt: 'hi', cwd: tmp });
      assert.equal(mcpDispatch.code, 'FLEET_DISABLED');

      const mcpAsk = await mcp.handleToolCall('fleet_ask_model', { prompt: 'hi' });
      assert.equal(mcpAsk.code, 'FLEET_DISABLED');

      const mcpStatus = await mcp.handleToolCall('fleet_status', {});
      assert.equal(mcpStatus.ok, true);
      assert.equal(mcpStatus.enabled, false);

      const prePaused = invokeHook('PreInvocation', { conversationId: convId });
      assert.equal(prePaused.injectSteps?.length, 1);
      assert.match(prePaused.injectSteps[0].systemMessage.systemMessage, /PAUSED/);

      const prePausedNoop = invokeHook('PreInvocation', { conversationId: convId });
      assert.deepEqual(prePausedNoop, {});

      const denyTool = invokeHook('PreToolUse', {
        conversationId: convId,
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'fleet_fleet_orchestrator', ToolName: 'fleet_dispatch_task' } }
      });
      assert.equal(denyTool.decision, 'deny');

      const stopPaused = invokeHook('Stop', { conversationId: convId });
      assert.deepEqual(stopPaused, {});

      // Re-enable live
      patchSettings({ enabled: true }, paths);
      const mcpStatusOn = await mcp.handleToolCall('fleet_status', {});
      assert.equal(mcpStatusOn.enabled, true);

      const preResumed = invokeHook('PreInvocation', { conversationId: convId });
      assert.equal(preResumed.injectSteps?.length, 1);
      assert.match(preResumed.injectSteps[0].systemMessage.systemMessage, /Fleet Config Updated/);

      const resEnabledRoute = resolveRoute({
        role: 'backend',
        prompt: 'test',
        settings: cerebellum.settings
      });
      assert.equal(resEnabledRoute.allowed, true);
    } finally {
      mcp.close();
      cerebellum.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stop hook ignores ERROR/USER_CANCELED terminations and only checks layout on NO_TOOL_CALL', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-stop-guard-'));
  try {
    const env = {
      ...process.env,
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
    };
    const paths = resolveFleetPaths(env);
    ensureInitializedSettings(paths);

    const invokeHook = (eventName, payload) => {
      const stdout = execFileSync(process.execPath, ['--no-warnings', HOOK_SCRIPT, eventName], {
        env,
        input: JSON.stringify(payload),
        encoding: 'utf8'
      });
      return JSON.parse(stdout.trim() || '{}');
    };

    const convId = 'conv-stop-1';
    const startRes = invokeHook('SessionStart', { conversationId: convId });
    assert.equal(startRes.injectSteps?.length, 1);

    // Create a malformed topic note without frontmatter description to trigger layout problem
    writeFileSync(join(paths.memoryNestDir, 'shared', 'bad-topic.md'), '# Missing frontmatter description\n', 'utf8');

    assert.deepEqual(
      invokeHook('Stop', {
        conversationId: convId,
        terminationReason: 'ERROR',
        error: 'Agent execution terminated due to error.'
      }),
      {}
    );

    assert.deepEqual(
      invokeHook('Stop', {
        conversationId: convId,
        terminationReason: 'USER_CANCELED'
      }),
      {}
    );

    assert.deepEqual(
      invokeHook('Stop', {
        conversationId: convId,
        terminationReason: 'MAX_INVOCATIONS'
      }),
      {}
    );

    const normalRes = invokeHook('Stop', {
      conversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false
    });
    assert.equal(normalRes.decision, 'continue');
    assert.match(normalRes.reason, /missing frontmatter/);

    assert.deepEqual(
      invokeHook('Stop', {
        conversationId: convId,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: true
      }),
      {}
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows 11 compatibility: search paths, .cmd shim unwrapping, 0-byte WindowsApps stub skip, and backslash paths', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-win11-'));
  try {
    const winHome = join(tmp, 'Users', 'DemoUser');
    const npmDir = join(winHome, 'AppData', 'Roaming', 'npm');
    const cliDir = join(npmDir, 'node_modules', 'doubao-cli', 'bin');
    const winAppsDir = join(winHome, 'AppData', 'Local', 'Microsoft', 'WindowsApps');
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(winAppsDir, { recursive: true });

    // Simulate Windows Node.exe & npm doubao.cmd shim
    const fakeNodeExe = join(tmp, 'nodejs', 'node.exe');
    mkdirSync(join(tmp, 'nodejs'), { recursive: true });
    writeFileSync(fakeNodeExe, 'MZ-fake-node', 'utf8');

    const cliJs = join(cliDir, 'cli.mjs');
    writeFileSync(cliJs, 'console.log("ok");\n', 'utf8');
    const doubaoCmd = join(npmDir, 'doubao.cmd');
    writeFileSync(
      doubaoCmd,
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\doubao-cli\\bin\\cli.mjs" %*\r\n',
      'utf8'
    );

    // Simulate 0-byte WindowsApps python3.exe Microsoft Store stub
    const stubPy = join(winAppsDir, 'python3.exe');
    writeFileSync(stubPy, '', 'utf8');
    assert.equal(isExecutable(stubPy, 'win32'), false);

    // Search dirs include Roaming/npm and Antigravity/bin on win32
    const winDirs = getDeterministicSearchDirs(
      { APPDATA: join(winHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(winHome, 'AppData', 'Local'), Path: `${winAppsDir};${join(tmp, 'nodejs')}` },
      winHome,
      'win32'
    );
    assert.ok(winDirs.some((d) => d.endsWith('npm')));

    const resolvedDoubao = resolveBinary(
      'doubao',
      {},
      { APPDATA: join(winHome, 'AppData', 'Roaming'), Path: join(tmp, 'nodejs') },
      winHome,
      'win32'
    );
    assert.equal(resolvedDoubao, doubaoCmd);

    // Unwraps .cmd directly to node.exe + cli.mjs (bypassing cmd.exe escaping & CVE-2024-27980 EINVAL)
    const unwrapped = resolveSpawnCommand(doubaoCmd, ['-p', 'Line1\nLine2 "%PATH%" & echo'], fakeNodeExe, 'win32');
    assert.equal(unwrapped.command, fakeNodeExe);
    assert.equal(unwrapped.args[0], cliJs);
    assert.equal(unwrapped.args[2], 'Line1\nLine2 "%PATH%" & echo');
    assert.equal(unwrapped.spawnOptions.windowsHide, true);

    // Clean child env normalizes Path & PATH with `;` on win32
    const winEnv = buildCleanChildEnv({ Path: join(tmp, 'nodejs') }, [npmDir], winHome, 'win32');
    assert.equal(winEnv.PATH, winEnv.Path);
    assert.ok(winEnv.PATH.includes(';'));

    // Shell resolver selects PowerShell on win32
    const shSpec = resolveShellExecution('npm test', 'win32');
    assert.match(shSpec.file, /pwsh|powershell\.exe/i);
    assert.ok(shSpec.args.includes('-Command'));

    // Backslash PLUGIN_DATA recognition
    const winPaths = resolveFleetPaths({
      USERPROFILE: winHome,
      PLUGIN_DATA: `${winHome}\\.gemini\\antigravity\\plugin_data\\fleet`
    });
    assert.ok(winPaths.pluginDataDir.endsWith('fleet'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
