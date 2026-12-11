import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path';

export function isExecutable(filePath, platform = process.platform) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    // Skip 0-byte WindowsApps Microsoft Store execution alias stubs (e.g. python3.exe stub)
    if (platform === 'win32' && st.size === 0 && /WindowsApps/i.test(filePath)) {
      return false;
    }
    accessSync(filePath, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function compareSemverDesc(a, b) {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return db - da;
  }
  return b.localeCompare(a);
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readEnvPath(env = {}) {
  return env.PATH || env.Path || env.path || '';
}

/**
 * Collect deterministic binary search directories across Linux, macOS, and Windows 11
 * so GUI/sidecar processes without interactive shell PATH locate fnm/nvm/npm/Antigravity binaries.
 */
export function getDeterministicSearchDirs(env = process.env, home = homedir(), platform = process.platform) {
  const dirs = [];
  const seen = new Set();
  const addDir = (dir) => {
    if (!dir) return;
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(dir);
  };

  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const progFiles = env.ProgramFiles || 'C:\\Program Files';
    const progFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    // 1. Global npm bin (where `npm i -g` puts doubao.cmd, codex.cmd, claude.cmd) & local bin
    addDir(join(appData, 'npm'));
    addDir(join(home, '.local', 'bin'));
    addDir(join(home, 'bin'));

    // 2. Antigravity Windows CLI & bundled node shims
    addDir(join(appData, 'Antigravity', 'bin'));
    addDir(join(localAppData, 'Programs', 'Antigravity', 'bin'));
    addDir(join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'bin'));
    addDir(join(localAppData, 'Antigravity', 'bin'));

    // 3. fnm on Windows (default alias & permanent node-versions; note: no `/bin` subfolder on Windows)
    for (const fnmRoot of [
      env.FNM_DIR,
      join(appData, 'fnm'),
      join(localAppData, 'fnm'),
      join(home, '.fnm'),
      join(home, '.local', 'share', 'fnm')
    ].filter(Boolean)) {
      addDir(join(fnmRoot, 'aliases', 'default'));
      const versions = safeReaddir(join(fnmRoot, 'node-versions')).sort(compareSemverDesc);
      for (const v of versions) {
        addDir(join(fnmRoot, 'node-versions', v, 'installation'));
      }
    }

    // 4. nvm-windows, Volta, Scoop, standard Node.js & Git for Windows
    if (env.NVM_SYMLINK) addDir(env.NVM_SYMLINK);
    const nvmHome = env.NVM_HOME || join(appData, 'nvm');
    for (const v of safeReaddir(nvmHome).sort(compareSemverDesc)) {
      if (/^v?\d+\./.test(v)) addDir(join(nvmHome, v));
    }
    addDir(join(env.VOLTA_HOME || join(localAppData, 'Volta'), 'bin'));
    addDir(join(home, 'scoop', 'shims'));
    addDir(join(progFiles, 'nodejs'));
    addDir(join(progFilesX86, 'nodejs'));
    addDir(join(progFiles, 'Git', 'cmd'));
    addDir(join(progFiles, 'Git', 'bin'));

    // 5. Python 3 on Windows
    const pyRoot = join(localAppData, 'Programs', 'Python');
    for (const pyVer of safeReaddir(pyRoot).sort().reverse()) {
      addDir(join(pyRoot, pyVer));
      addDir(join(pyRoot, pyVer, 'Scripts'));
    }
  } else {
    // POSIX (Linux / macOS)
    // 1. fnm: honor FNM_DIR, default aliases first, then installed versions newest-first
    const fnmRoots = [
      env.FNM_DIR,
      join(home, '.local', 'share', 'fnm'),
      join(home, '.fnm')
    ].filter(Boolean);
    for (const fnmRoot of fnmRoots) {
      addDir(join(fnmRoot, 'aliases', 'default', 'bin'));
    }
    for (const fnmRoot of fnmRoots) {
      const versions = safeReaddir(join(fnmRoot, 'node-versions')).sort(compareSemverDesc);
      for (const v of versions) {
        addDir(join(fnmRoot, 'node-versions', v, 'installation', 'bin'));
      }
    }

    // 2. nvm
    const nvmDir = env.NVM_DIR || join(home, '.nvm');
    const nvmVersions = safeReaddir(join(nvmDir, 'versions', 'node')).sort(compareSemverDesc);
    for (const v of nvmVersions) {
      addDir(join(nvmDir, 'versions', 'node', v, 'bin'));
    }

    // 3. Volta, Mise, asdf version managers
    addDir(join(env.VOLTA_HOME || join(home, '.volta'), 'bin'));
    addDir(join(home, '.local', 'share', 'mise', 'shims'));
    const miseVersions = safeReaddir(join(home, '.local', 'share', 'mise', 'installs', 'node')).sort(compareSemverDesc);
    for (const v of miseVersions) {
      addDir(join(home, '.local', 'share', 'mise', 'installs', 'node', v, 'bin'));
    }
    addDir(join(home, '.asdf', 'shims'));

    // 4. Ubuntu global npm/pnpm/yarn bin dirs
    addDir(env.PNPM_HOME || join(home, '.local', 'share', 'pnpm'));
    addDir(join(home, '.npm-global', 'bin'));
    addDir(join(home, '.yarn', 'bin'));

    // 5. Antigravity Linux CLI dirs
    addDir(join(home, '.antigravity', 'bin'));
    addDir('/opt/Antigravity/bin');
    addDir('/usr/share/antigravity/bin');

    addDir(join(home, '.local', 'bin'));
    addDir(join(home, 'bin'));
    addDir('/opt/homebrew/bin');
    addDir('/usr/local/bin');
    addDir('/snap/bin');
    addDir('/usr/bin');
    addDir('/bin');
  }

  // Active Node runtime directory fallback (handles custom non-standard Node install paths even with empty GUI PATH)
  if (platform === process.platform && resolve(home) === resolve(homedir())) {
    if (process.execPath && /^node(?:\.exe)?$/i.test(basename(process.execPath)) && existsSync(process.execPath)) {
      addDir(dirname(process.execPath));
    }
  }

  // Existing PATH entries
  const pathDelim = platform === 'win32' ? ';' : ':';
  const existing = readEnvPath(env).split(pathDelim).filter(Boolean);
  for (const p of existing) {
    addDir(p);
  }

  return dirs;
}

/**
 * Resolve an executable binary path deterministically across Linux, macOS, and Windows 11.
 */
export function resolveBinary(name, settings = {}, env = process.env, home = homedir(), platform = process.platform) {
  const override = settings?.binaryOverrides?.[name];
  if (typeof override === 'string' && override.trim() && isExecutable(override.trim(), platform)) {
    return override.trim();
  }

  const envKey = `FLEET_BIN_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  if (typeof env[envKey] === 'string' && env[envKey].trim() && isExecutable(env[envKey].trim(), platform)) {
    return env[envKey].trim();
  }

  const dirs = getDeterministicSearchDirs(env, home, platform);
  const hasExt = Boolean(extname(name));
  const candidates =
    platform === 'win32' && !hasExt
      ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
      : [name];

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const fullPath = join(dir, candidate);
      if (isExecutable(fullPath, platform)) {
        // Resolve fnm_multishells junctions/symlinks to permanent paths when possible
        if (fullPath.includes('fnm_multishells')) {
          try {
            return realpathSync(fullPath);
          } catch {
            return fullPath;
          }
        }
        return fullPath;
      }
    }
  }
  return null;
}

/**
 * Build a sanitized child process environment:
 * - Prepends stable fnm/nvm/npm/local bin directories to PATH (and normalizes Windows `Path` vs `PATH`)
 * - Sets CI=1, NO_COLOR=1, TERM=dumb to suppress interactive TTY prompts and ANSI codes
 */
export function buildCleanChildEnv(baseEnv = process.env, extraBinDirs = [], home = homedir(), platform = process.platform) {
  const env = { ...baseEnv };
  const dirs = [];
  const seen = new Set();
  const pathDelim = platform === 'win32' ? ';' : ':';

  const pushDir = (d) => {
    if (!d) return;
    const key = platform === 'win32' ? d.toLowerCase() : d;
    if (seen.has(key)) return;
    if (!existsSync(d)) return;
    seen.add(key);
    dirs.push(d);
  };

  for (const d of extraBinDirs) pushDir(d);
  for (const d of getDeterministicSearchDirs(baseEnv, home, platform)) {
    if (!d.includes('fnm_multishells')) pushDir(d);
  }
  for (const p of readEnvPath(baseEnv).split(pathDelim).filter(Boolean)) {
    pushDir(p);
  }

  const joinedPath = dirs.join(pathDelim);
  if (platform === 'win32') {
    delete env.Path;
    delete env.path;
    env.PATH = joinedPath;
    env.Path = joinedPath;
  } else {
    env.PATH = joinedPath;
  }

  env.CI = '1';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.TERM = 'dumb';
  return env;
}

/**
 * Unwrap Windows `.cmd` / `.bat` npm shims into direct `node.exe <cli.js>` invocations
 * to avoid Node CVE-2024-27980 `spawn EINVAL` and prevent `cmd.exe` from mangling multiline prompts.
 */
export function resolveSpawnCommand(binPath, args = [], nodePath = '', platform = process.platform) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(String(binPath || ''))) {
    return {
      command: binPath,
      args,
      spawnOptions: { windowsHide: true }
    };
  }

  const shimDir = dirname(binPath);
  try {
    const content = readFileSync(binPath, 'utf8');
    // Standard npm cmd-shim pattern: "%dp0%\node_modules\...\bin.js" %* or "%~dp0\...\cli.mjs" %*
    const jsMatch = /%(?:~?dp0)%[\\/]([^"\r\n]+?\.(?:mjs|cjs|js))\b/i.exec(content);
    if (jsMatch) {
      const scriptCandidate = resolve(shimDir, jsMatch[1].replace(/[\\/]+/g, '/'));
      const nodeExe =
        (nodePath && /\.exe$/i.test(nodePath) && existsSync(nodePath) && nodePath) ||
        (/\.exe$/i.test(process.execPath) && !/antigravity\.exe$/i.test(process.execPath) ? process.execPath : '');
      if (nodeExe && existsSync(scriptCandidate)) {
        return {
          command: nodeExe,
          args: [scriptCandidate, ...args],
          spawnOptions: { windowsHide: true }
        };
      }
    }

    // Native .exe wrapper shim pattern (e.g. "%~dp0\..\agy.exe" %*)
    const exeMatch = /%(?:~?dp0)%[\\/]([^"\r\n]+?\.exe)\b/i.exec(content);
    if (exeMatch) {
      const exeCandidate = resolve(shimDir, exeMatch[1].replace(/[\\/]+/g, '/'));
      if (existsSync(exeCandidate)) {
        return {
          command: exeCandidate,
          args,
          spawnOptions: { windowsHide: true }
        };
      }
    }
  } catch {
    // fall through to cmd.exe wrapper
  }

  // Fallback for generic .cmd / .bat files using safe Win32 argument quoting
  const quoteCmdArg = (arg) => {
    const s = String(arg ?? '');
    if (!s.length) return '""';
    if (!/[\s"&|<>^()%!]/.test(s)) return s;
    return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1').replace(/%/g, '%%')}"`;
  };
  const cmdLine = `${quoteCmdArg(binPath)} ${args.map(quoteCmdArg).join(' ')}`.trim();
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    spawnOptions: { windowsVerbatimArguments: true, windowsHide: true }
  };
}

/**
 * Cross-platform shell command specification for verifyCmd and workspace `run_command` tools.
 */
export function resolveShellExecution(command, platform = process.platform) {
  if (platform === 'win32') {
    const ps = resolveBinary('pwsh', {}, process.env, homedir(), 'win32') || 'powershell.exe';
    return {
      file: ps,
      args: ['-NoProfile', '-NonInteractive', '-Command', String(command || '')],
      options: { windowsHide: true }
    };
  }
  return {
    file: 'bash',
    args: ['-lc', String(command || '')],
    options: {}
  };
}

export function resolveToolRuntime(name, settings = {}, env = process.env, home = homedir(), platform = process.platform) {
  const binPath = resolveBinary(name, settings, env, home, platform);
  const nodePath = resolveBinary('node', settings, env, home, platform);
  const extraDirs = [];
  if (binPath) extraDirs.push(dirname(binPath));
  if (nodePath) extraDirs.push(dirname(nodePath));
  return {
    name,
    found: Boolean(binPath),
    path: binPath,
    nodePath,
    env: buildCleanChildEnv(env, extraDirs, home, platform)
  };
}
