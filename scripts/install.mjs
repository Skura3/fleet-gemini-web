#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectFleetInventory } from '../lib/adapters/index.mjs';
import { BlackboardDB } from '../lib/blackboard-db.mjs';
import { resolveBinary } from '../lib/binary-resolver.mjs';
import {
  DEFAULT_BRIDGE_PORT,
  ensureGeminiWebDaemon,
  probeGeminiWebBridge,
  readBridgeToken,
  resolveGeminiWebDirs,
  stopGeminiWebDaemon,
  syncRuntimeExtension
} from '../lib/gemini-web-bridge.mjs';
import { MemoryNest } from '../lib/memory-nest.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { installAgyPowertoolsMod } from '../lib/powertools-companion.mjs';
import { ensureInitializedSettings, saveSettings } from '../lib/settings.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function parseArgs(argv) {
  const opts = { memoryNestDir: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--memory-nest' && argv[i + 1]) {
      opts.memoryNestDir = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return opts;
}

function checkNodeVersion() {
  const [maj, min] = process.versions.node.split('.').map((n) => parseInt(n, 10) || 0);
  if (maj < 22 || (maj === 22 && min < 13)) {
    console.error(`[ERROR] Fleet requires Node.js >= 22.13 (for built-in node:sqlite). Current: v${process.versions.node}`);
    process.exit(1);
  }
}

function isNodeAtLeast2213(binPath) {
  try {
    execFileSync(
      binPath,
      ['-e', 'const [M,m]=process.versions.node.split(".").map(Number);process.exit(M>22||(M===22&&m>=13)?0:1)'],
      { stdio: 'ignore', windowsHide: true, timeout: 8000 }
    );
    return true;
  } catch {
    return false;
  }
}

function resolvePersistentNodeBin(home) {
  const fromResolver = resolveBinary('node', {}, process.env, home, process.platform);
  // Ubuntu 22.04 apt node (v12/v18) must never be persisted into configs: verify the
  // candidate really runs Node >= 22.13 before trusting it, else use our own runtime.
  const candidate =
    fromResolver && !/antigravity/i.test(basename(fromResolver)) && isNodeAtLeast2213(fromResolver)
      ? fromResolver
      : process.execPath;
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function recycleFleetSidecar() {
  try {
    if (IS_WIN) {
      const psScript = [
        "$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
        "  $_.CommandLine -and $_.CommandLine -like '*register_loader.js*' -and ($_.CommandLine -like '*--sidecar-id=fleet-console*' -or $_.CommandLine -like '*--no-warnings main.mjs*')",
        "};",
        "foreach ($p in $procs) {",
        "  Write-Output $p.ProcessId;",
        "  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue;",
        "}"
      ].join(' ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 8000
      }).trim();
      if (out) {
        console.log(`-> Recycled Fleet sidecar PIDs: ${out.split(/\r?\n/).join(', ')}`);
      }
    } else {
      const out = execFileSync(
        'sh',
        [
          '-c',
          "ps -eo pid=,args= | awk '/register_loader\\.js/ && (/--sidecar-id=fleet-console/ || /--no-warnings main\\.mjs/ || /plugins\\/fleet\\/sidecars\\/console/) && !/awk/ {print $1}'"
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (out) {
        const pids = out.split(/\s+/).filter(Boolean);
        console.log(`-> Recycling Fleet sidecar PIDs: ${pids.join(' ')}`);
        for (const pid of pids) {
          try {
            process.kill(Number(pid), 'SIGTERM');
          } catch {
            // ignore exited process
          }
        }
      }
    }
  } catch {
    // non-fatal if ps/powershell unavailable
  }
}

function copyPluginFiles(srcDir, targetDir) {
  const normSrc = IS_WIN ? resolve(srcDir).toLowerCase() : resolve(srcDir);
  const normDst = IS_WIN ? resolve(targetDir).toLowerCase() : resolve(targetDir);
  if (normSrc === normDst) {
    console.log('   (Running in-place inside target plugin directory; skipping file copy)');
    return;
  }

  mkdirSync(targetDir, { recursive: true });
  const excludedNames = new Set(['.git', 'tests', 'node_modules', '.DS_Store']);

  cpSync(srcDir, targetDir, {
    recursive: true,
    force: true,
    filter: (srcPath) => {
      if (resolve(srcPath) === resolve(srcDir)) return true;
      const name = basename(srcPath);
      if (excludedNames.has(name)) return false;
      if (name.endsWith('.zip')) return false;
      return true;
    }
  });
}

function writePluginConfigs(pluginTarget, nodeBin) {
  const buildStamp = String(Math.floor(Date.now() / 1000));
  const mcpConfig = {
    mcpServers: {
      fleet_orchestrator: {
        command: nodeBin,
        args: ['--no-warnings', join(pluginTarget, 'scripts', 'fleet-mcp.mjs')],
        env: {
          FLEET_BUILD_STAMP: buildStamp
        }
      }
    }
  };
  writeFileSync(join(pluginTarget, 'mcp_config.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8');

  // Note: Antigravity executes hook commands with cwd = pluginTarget (`sh -c` on Unix, `cmd /c` on Windows).
  // Using a single quoted binary path + unquoted relative script path avoids cmd.exe multi-quote stripping on Windows!
  const hookCmd = (event) => `"${nodeBin}" --no-warnings ./scripts/fleet-hook.mjs ${event}`;
  const hooksConfig = {
    'fleet-memory-and-session': {
      SessionStart: [{ type: 'command', command: hookCmd('SessionStart'), timeout: 15 }],
      PreInvocation: [{ type: 'command', command: hookCmd('PreInvocation'), timeout: 8 }],
      PreToolUse: [
        {
          matcher: 'call_mcp_tool|mcp_fleet_.*',
          hooks: [{ type: 'command', command: hookCmd('PreToolUse'), timeout: 5 }]
        }
      ],
      Stop: [{ type: 'command', command: hookCmd('Stop'), timeout: 20 }]
    }
  };
  writeFileSync(join(pluginTarget, 'hooks.json'), `${JSON.stringify(hooksConfig, null, 2)}\n`, 'utf8');

  // v1.1.0 ships a console sidecar. Keep its `command: "node"` untouched (the host
  // resolves it) and only refresh FLEET_BUILD_STAMP so Antigravity hot-reloads it.
  const sidecarCfgPath = join(pluginTarget, 'sidecars', 'console', 'sidecar.json');
  if (existsSync(sidecarCfgPath)) {
    try {
      const sidecarCfg = JSON.parse(readFileSync(sidecarCfgPath, 'utf8'));
      sidecarCfg.env = { ...(sidecarCfg.env || {}), FLEET_BUILD_STAMP: buildStamp };
      writeFileSync(sidecarCfgPath, `${JSON.stringify(sidecarCfg, null, 2)}\n`, 'utf8');
    } catch {
      // non-fatal: leave an unreadable sidecar config untouched
    }
  }
}

function installCliEntrypoints(pluginTarget, nodeBin, home) {
  const installedBins = [];
  if (IS_WIN) {
    const cmdBody = `@echo off\r\n"${nodeBin}" --no-warnings "${join(pluginTarget, 'bin', 'fleet.mjs')}" %*\r\n`;
    const localBinDir = join(home, '.local', 'bin');
    mkdirSync(localBinDir, { recursive: true });
    const localCmd = join(localBinDir, 'fleet.cmd');
    writeFileSync(localCmd, cmdBody, 'utf8');
    installedBins.push(localCmd);

    const npmGlobalDir = join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm');
    if (existsSync(npmGlobalDir)) {
      try {
        const npmCmd = join(npmGlobalDir, 'fleet.cmd');
        writeFileSync(npmCmd, cmdBody, 'utf8');
        installedBins.push(npmCmd);
      } catch {
        // non-fatal
      }
    }
  } else {
    for (const rel of ['bin/fleet.mjs', 'bin/fleet-powertools-adapter.mjs', 'scripts/fleet-mcp.mjs', 'scripts/fleet-hook.mjs', 'scripts/doc-render.py']) {
      const p = join(pluginTarget, rel);
      if (existsSync(p)) {
        try { chmodSync(p, 0o755); } catch {}
      }
    }
    try { chmodSync(join(SRC_DIR, 'bin', 'fleet.mjs'), 0o755); } catch {}

    const localBinDir = join(home, '.local', 'bin');
    mkdirSync(localBinDir, { recursive: true });
    const symlinkTarget = join(localBinDir, 'fleet');
    try {
      if (existsSync(symlinkTarget)) unlinkSync(symlinkTarget);
    } catch {}
    try {
      symlinkSync(join(pluginTarget, 'bin', 'fleet.mjs'), symlinkTarget);
      installedBins.push(symlinkTarget);
    } catch {
      // non-fatal
    }
  }
  return installedBins;
}

async function main() {
  checkNodeVersion();
  const cliOpts = parseArgs(process.argv.slice(2));
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const pluginTarget = join(home, '.gemini', 'config', 'plugins', 'fleet');
  const dataDir = join(home, '.gemini', 'antigravity', 'plugin_data', 'fleet');
  const nodeBin = resolvePersistentNodeBin(home);

  console.log('-> Installing Fleet multi-agent orchestration plugin');
  console.log(`   platform : ${process.platform} (${process.arch})`);
  console.log(`   source   : ${SRC_DIR}`);
  console.log(`   target   : ${pluginTarget}`);
  console.log(`   node     : ${nodeBin} (v${process.versions.node})`);

  // On Windows, stop running sidecar first so target directory handles are not locked
  if (IS_WIN) {
    recycleFleetSidecar();
  }

  mkdirSync(dataDir, { recursive: true });
  copyPluginFiles(SRC_DIR, pluginTarget);
  writePluginConfigs(pluginTarget, nodeBin);
  const cliBins = installCliEntrypoints(pluginTarget, nodeBin, home);

  let ptMod = { modDir: '', error: '' };
  try {
    ptMod = installAgyPowertoolsMod({ fleetRoot: pluginTarget, homeDir: home });
  } catch (err) {
    ptMod.error = err?.message || String(err);
  }

  const overrides = { home, pluginDataDir: dataDir };
  if (cliOpts.memoryNestDir) {
    overrides.memoryNestDir = cliOpts.memoryNestDir;
  }
  const paths = resolveFleetPaths(process.env, overrides);
  const settings = ensureInitializedSettings(paths);
  // Persist merged defaults so a v1.0 settings.json keeps every user value while
  // gaining the new v1.1.0 fields on disk (not just in memory).
  saveSettings(settings, paths);

  // v1.2.0: hot-restart the built-in Gemini Web bridge so it runs the code just copied,
  // while keeping the signed-in browser profile (`profiles/`) and bridge token (`secrets.json`).
  let gwebInstall = null;
  try {
    const gwebCfg = settings?.providers?.gemini_web || {};
    const gwebDirs = resolveGeminiWebDirs(paths);
    const gwebProbe = await probeGeminiWebBridge({ paths, settings });
    if (gwebProbe.running && gwebProbe.source === 'builtin') {
      await stopGeminiWebDaemon({ paths, settings, stopBrowser: false });
      const restarted = await ensureGeminiWebDaemon({ paths, settings, launchBrowser: false });
      gwebInstall = {
        action: 'restarted',
        running: Boolean(restarted.running),
        port: Number(restarted.port) || Number(gwebProbe.port) || 0,
        error: restarted.error || ''
      };
    } else if (existsSync(gwebDirs.runtimeExtDir)) {
      const synced = syncRuntimeExtension({
        pluginRoot: paths.pluginRoot,
        paths,
        host: '127.0.0.1',
        port: Number(gwebCfg.port) || DEFAULT_BRIDGE_PORT,
        token: readBridgeToken(gwebDirs),
        profileId: gwebCfg.profileId || 'default'
      });
      gwebInstall = {
        action: 'synced',
        copiedFiles: synced.copiedFiles,
        runtimeExtDir: synced.runtimeExtDir
      };
    } else {
      gwebInstall = { action: 'skipped', reason: 'daemon not running and no runtime extension dir yet' };
    }
  } catch (err) {
    gwebInstall = { action: 'error', error: err?.message || String(err) };
  }

  const db = new BlackboardDB(paths);
  db.close();

  const mem = new MemoryNest(paths, settings);
  const memInit = mem.ensureInitialized();

  if (!IS_WIN) {
    recycleFleetSidecar();
  }

  const inventory = await collectFleetInventory({ settings, paths });
  const gitBin = resolveBinary('git', settings, process.env, home, process.platform);
  const pyBin =
    resolveBinary('python', settings, process.env, home, process.platform) ||
    resolveBinary('python3', settings, process.env, home, process.platform);

  console.log('');
  console.log(`[ok] settings    : ${paths.settingsPath}`);
  console.log(`[ok] sqlite L1   : ${paths.sqlitePath}`);
  console.log(`[ok] memory-nest : ${memInit.nestDir}`);
  console.log(`[ok] memory-cache: ${memInit.cacheDir}`);
  if (ptMod.error) {
    console.log(`[warn] powertools : ${ptMod.error}`);
  } else {
    console.log(`[ok] powertools   : ${ptMod.modDir}`);
  }
  console.log(`[ok] doubao CLI  : ${inventory.providers.doubao.available ? `${inventory.providers.doubao.path} (${inventory.providers.doubao.modelsCount} models ready)` : 'NOT FOUND (install/login doubao CLI to enable Doubao pool)'}`);
  console.log(`[ok] agy CLI     : ${inventory.providers.agy.available ? inventory.providers.agy.path : 'optional (host IDE handles brain natively)'}`);
  console.log(`[ok] git         : ${gitBin || 'NOT FOUND (recommended for worktree isolation & memory-nest sync)'}`);
  console.log(`[ok] python      : ${pyBin || 'optional (needed only for local .docx/.pdf rendering)'}`);
  if (gwebInstall?.action === 'restarted') {
    console.log(`[ok] gemini-web  : ${gwebInstall.running ? `daemon hot-restarted on 127.0.0.1:${gwebInstall.port}` : 'daemon stopped'} (browser profile & login preserved)`);
  } else if (gwebInstall?.action === 'synced') {
    console.log(`[ok] gemini-web  : runtime extension refreshed (${gwebInstall.copiedFiles} files) at ${gwebInstall.runtimeExtDir}`);
  } else if (gwebInstall?.action === 'error') {
    console.log(`[warn] gemini-web : ${gwebInstall.error}`);
  }
  if (cliBins.length) {
    console.log(`[ok] CLI wrapper : ${cliBins.join(', ')}`);
  }
  console.log('');
  console.log('OK Fleet plugin installed and ready! Open Antigravity right-hand panel -> Fleet.');
}

main().catch((err) => {
  console.error('[ERROR] Fleet installation failed:', err?.stack || err?.message || String(err));
  process.exit(1);
});
