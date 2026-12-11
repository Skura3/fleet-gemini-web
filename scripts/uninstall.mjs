#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stopGeminiWebDaemon } from '../lib/gemini-web-bridge.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { loadSettings } from '../lib/settings.mjs';

const IS_WIN = process.platform === 'win32';
const purge = process.argv.includes('--purge') || process.argv.includes('-Purge');
const home = process.env.HOME || process.env.USERPROFILE || homedir();

const pluginTarget = join(home, '.gemini', 'config', 'plugins', 'fleet');
const powertoolsModDir = join(home, '.gemini', 'config', 'plugins', 'agy-powertools-mods-fleet');
const dataDir = join(home, '.gemini', 'antigravity', 'plugin_data', 'fleet');

// v1.2.0: gracefully stop the built-in Gemini Web bridge first so its files are not held
// open while removing the plugin. Browser profiles, Google login state and secrets.json
// stay inside plugin_data and are never touched here (they survive a reinstall).
try {
  const paths = resolveFleetPaths(process.env, { pluginDataDir: dataDir });
  const settings = loadSettings(paths);
  const stopRes = await stopGeminiWebDaemon({ paths, settings, stopBrowser: true });
  if (stopRes?.stopped) console.log('-> Stopped Fleet Gemini Web bridge daemon');
} catch {
  // best effort: an already-dead daemon must never block uninstall
}

if (IS_WIN) {
  try {
    const psScript = [
      "$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
      "  $_.CommandLine -and ($_.CommandLine -like '*fleet-mcp.mjs*' -or $_.CommandLine -like '*gemini-web-daemon.mjs*' -or ($_.CommandLine -like '*register_loader.js*' -and $_.CommandLine -like '*--sidecar-id=fleet-console*'))",
      "};",
      "foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; }"
    ].join(' ');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 8000
    });
  } catch {}
} else {
  // Best-effort: stop the MCP server and any running fleet-console sidecar so the
  // plugin directory is not held open while we remove it (v1.0 and v1.1 layouts).
  try {
    const out = execFileSync(
      'sh',
      [
        '-c',
        "ps -eo pid=,args= | awk '(/fleet-mcp\\.mjs/ || /gemini-web-daemon\\.mjs/ || (/register_loader\\.js/ && (/--sidecar-id=fleet-console/ || /--no-warnings main\\.mjs/ || /plugins\\/fleet\\/sidecars\\/console/))) && !/awk/ {print $1}'"
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 }
    ).trim();
    for (const pid of out.split(/\s+/).filter(Boolean)) {
      try {
        process.kill(Number(pid), 'SIGTERM');
      } catch {
        // already exited
      }
    }
  } catch {}
}

rmSync(pluginTarget, { recursive: true, force: true });
rmSync(powertoolsModDir, { recursive: true, force: true });

const cliCandidates = IS_WIN
  ? [
      join(home, '.local', 'bin', 'fleet.cmd'),
      join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm', 'fleet.cmd')
    ]
  : [join(home, '.local', 'bin', 'fleet')];

for (const p of cliCandidates) {
  try {
    if (existsSync(p)) rmSync(p, { force: true });
  } catch {}
}

if (purge) {
  rmSync(dataDir, { recursive: true, force: true });
  console.log('OK Fleet plugin and plugin_data purged (memory-nest git repository kept untouched).');
} else {
  console.log('OK Fleet plugin removed (settings, sqlite blackboard, and memory-nest kept intact).');
}
