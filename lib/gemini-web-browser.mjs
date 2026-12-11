/**
 * Dedicated Chromium-family browser controller for the Fleet Gemini Web bridge.
 *
 * Gemini Web is driven through a real, signed-in browser tab, so Fleet launches its own
 * browser process with an isolated `--user-data-dir` and the unpacked MV3 extension mounted
 * via `--load-extension`. The user's personal browser profile is never touched.
 *
 * Everything here is cross-platform (Windows 11 / Ubuntu 22.04 / macOS) and uses only
 * Node built-ins plus OS utilities that ship with the platform (`powershell.exe`, `ps`,
 * `osascript`, `wmctrl`, `xdotool`, `taskkill`).
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const BROWSER_PROCESS_NAMES = ['msedge.exe', 'chrome.exe', 'chromium.exe'];
const BROWSER_BINARY_PATTERN = /(msedge|chrome|chromium|microsoft-edge)/i;

function safeExists(exists, target) {
  if (!target) return false;
  try {
    return Boolean(exists(target));
  } catch {
    return false;
  }
}

function windowsRoots(env) {
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || env.PROGRAMFILES_X86 || 'C:\\Program Files (x86)';
  const localAppData = env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), 'AppData', 'Local');
  return { programFiles, programFilesX86, localAppData };
}

function pathDirs(env, platform) {
  const raw = String(env.PATH || env.Path || '');
  const sep = platform === 'win32' ? ';' : delimiter;
  return raw
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Candidate executables per browser family and platform, highest priority first. */
function candidatePaths(kind, platform, env) {
  const list = [];
  const add = (p) => {
    if (p) list.push(p);
  };

  if (platform === 'win32') {
    const { programFiles, programFilesX86, localAppData } = windowsRoots(env);
    if (kind === 'edge') {
      add(join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      add(join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      add(join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    } else if (kind === 'chromium') {
      add(join(localAppData, 'Chromium', 'Application', 'chrome.exe'));
      add(join(programFiles, 'Chromium', 'Application', 'chrome.exe'));
      add(join(programFilesX86, 'Chromium', 'Application', 'chrome.exe'));
    } else if (kind === 'chrome') {
      add(join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      add(join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      add(join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    return list;
  }

  if (platform === 'darwin') {
    if (kind === 'edge') add('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    else if (kind === 'chromium') add('/Applications/Chromium.app/Contents/MacOS/Chromium');
    else if (kind === 'chrome') add('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    return list;
  }

  // linux (Ubuntu 22.04 and friends)
  if (kind === 'edge') {
    add('/usr/bin/microsoft-edge');
    add('/usr/bin/microsoft-edge-stable');
    add('/opt/microsoft/msedge/msedge');
  } else if (kind === 'chromium') {
    add('/usr/bin/chromium');
    add('/usr/bin/chromium-browser');
    add('/snap/bin/chromium');
  } else if (kind === 'chrome') {
    add('/usr/bin/google-chrome');
    add('/usr/bin/google-chrome-stable');
  }
  return list;
}

function pathBinaryNames(kind, platform) {
  if (kind === 'edge') {
    return platform === 'win32' ? ['msedge.exe'] : platform === 'darwin' ? [] : ['microsoft-edge', 'microsoft-edge-stable'];
  }
  if (kind === 'chromium') {
    return platform === 'win32' ? [] : platform === 'darwin' ? [] : ['chromium', 'chromium-browser'];
  }
  return platform === 'win32' ? ['chrome.exe'] : platform === 'darwin' ? [] : ['google-chrome', 'google-chrome-stable'];
}

/** Infer the browser family from an executable path or a command line. */
export function inferBrowserKind(executablePath) {
  const value = String(executablePath || '').toLowerCase();
  if (!value) return '';
  if (value.includes('msedge') || value.includes('microsoft edge') || value.includes('microsoft-edge')) return 'edge';
  if (value.includes('chromium')) return 'chromium';
  if (value.includes('chrome')) return 'chrome';
  return '';
}

/** Edge and Chromium still honour `--load-extension`; Chrome brand (137+) ignores it. */
export function browserSupportsLoadExtension(kind) {
  return kind === 'edge' || kind === 'chromium';
}

/**
 * Locate a Chromium-family browser executable on the current machine.
 *
 * @param {{ preferred?: 'auto'|'edge'|'chrome'|'chromium', platform?: string, env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean }} [options]
 * @returns {{ found: boolean, kind: 'edge'|'chrome'|'chromium'|'', executablePath: string, supportsLoadExtensionFlag: boolean }}
 */
export function detectBrowserExecutable(options = {}) {
  const {
    preferred = 'auto',
    platform = process.platform,
    env = process.env,
    exists = existsSync
  } = options;

  const wanted = String(preferred || 'auto').toLowerCase();
  // Edge first everywhere it exists: it is the only Chromium brand that still honours
  // `--load-extension`, so an unpacked MV3 extension mounts without manual steps.
  const order =
    wanted === 'edge' || wanted === 'chrome' || wanted === 'chromium'
      ? [wanted]
      : ['edge', 'chromium', 'chrome'];

  for (const kind of order) {
    for (const candidate of candidatePaths(kind, platform, env)) {
      if (safeExists(exists, candidate)) {
        return {
          found: true,
          kind,
          executablePath: candidate,
          supportsLoadExtensionFlag: browserSupportsLoadExtension(kind)
        };
      }
    }

    for (const dir of pathDirs(env, platform)) {
      for (const binary of pathBinaryNames(kind, platform)) {
        const candidate = join(dir, binary);
        if (safeExists(exists, candidate)) {
          return {
            found: true,
            kind,
            executablePath: candidate,
            supportsLoadExtensionFlag: browserSupportsLoadExtension(kind)
          };
        }
      }
    }
  }

  return { found: false, kind: '', executablePath: '', supportsLoadExtensionFlag: false };
}

function parseWindowsProcessRows(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('|');
    if (sep <= 0) continue;
    const pid = Number.parseInt(trimmed.slice(0, sep), 10);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    rows.push({ pid, commandLine: trimmed.slice(sep + 1) });
  }
  return rows;
}

function parsePosixProcessRows(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    rows.push({ pid, commandLine: match[2] });
  }
  return rows;
}

/**
 * Snapshot every running Chromium-family browser process with its command line.
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Array<{ pid: number, commandLine: string, executable: string }>}
 */
export function listBrowserProcesses(options = {}) {
  const { platform = process.platform, env = process.env } = options;
  let rows = [];

  if (platform === 'win32') {
    const filter = BROWSER_PROCESS_NAMES.map((name) => `Name='${name}'`).join(' OR ');
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`
    ].join('\n');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true
    });
    rows = parseWindowsProcessRows(result?.stdout);
  } else {
    const result = spawnSync('ps', ['-eo', 'pid=,args='], {
      env,
      encoding: 'utf8',
      timeout: 8000
    });
    rows = parsePosixProcessRows(result?.stdout).filter((row) => BROWSER_BINARY_PATTERN.test(row.commandLine));
  }

  const seen = new Set();
  const processes = [];
  for (const row of rows) {
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    const commandLine = String(row.commandLine || '').trim();
    const firstToken = commandLine.match(/^"([^"]+)"|^(\S+)/);
    const executable = firstToken ? firstToken[1] || firstToken[2] || '' : '';
    if (executable && !BROWSER_BINARY_PATTERN.test(executable)) continue;
    processes.push({ pid: row.pid, commandLine, executable });
  }
  return processes;
}

/**
 * Browser processes whose command line carries `profileDir` (i.e. Fleet's isolated profile).
 * Matching is intentionally narrow so a personal browser can never be adopted or killed.
 * @param {string} profileDir
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function findBrowserProcessesForProfile(profileDir, options = {}) {
  const normalize = (value) => String(value || '').trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
  const needle = normalize(profileDir);
  if (!needle) return [];
  return listBrowserProcesses(options).filter((proc) => normalize(proc.commandLine).includes(needle));
}

function isExtensionRegisteredInProfile(profileDir, extensionDir) {
  if (!profileDir || !extensionDir) return false;
  const normExt = String(extensionDir).toLowerCase().replace(/\\/g, '/');
  for (const rel of ['Default/Preferences', 'Default/Secure Preferences']) {
    try {
      const candidate = join(profileDir, rel);
      if (!existsSync(candidate)) continue;
      const raw = readFileSync(candidate, 'utf8').toLowerCase().replace(/\\\\/g, '/').replace(/\\/g, '/');
      if (raw.includes('fleet gemini web bridge') || raw.includes(normExt)) {
        return true;
      }
    } catch {
      // ignore unreadable preference files
    }
  }
  return false;
}

const REQUIRED_DEV_EXTENSION_FEATURE = 'ExtensionDisableUnsupportedDeveloper';

/**
 * Pre-seed `<profileDir>/Default/Preferences` with `extensions.ui.developer_mode = true` and
 * clean crash markers before launching Chromium/Edge 138+, plus heal any command-line extension
 * entry in `Secure Preferences` that an earlier unpatched launch flagged with
 * `DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION` (1 << 24 = 16777216). Preserves all cookies and
 * `Local State` login sessions untouched.
 */
export function prepareProfileForUnpackedExtension(profileDir, extensionDir = '') {
  if (!profileDir) return { ok: false, developerModeSet: false, healedEntries: 0, resetSecurePrefs: false };
  const defaultDir = join(profileDir, 'Default');
  let developerModeSet = false;
  let hadDeveloperMode = false;
  let healedEntries = 0;
  let resetSecurePrefs = false;

  try {
    mkdirSync(defaultDir, { recursive: true });
  } catch {
    return { ok: false, developerModeSet: false, healedEntries: 0, resetSecurePrefs: false };
  }

  const prefPath = join(defaultDir, 'Preferences');
  try {
    let pref = {};
    if (existsSync(prefPath)) {
      try {
        pref = JSON.parse(readFileSync(prefPath, 'utf8')) || {};
      } catch {
        pref = {};
      }
    }
    if (!pref || typeof pref !== 'object' || Array.isArray(pref)) pref = {};
    hadDeveloperMode = pref?.extensions?.ui?.developer_mode === true;

    if (!pref.extensions || typeof pref.extensions !== 'object') pref.extensions = {};
    if (!pref.extensions.ui || typeof pref.extensions.ui !== 'object') pref.extensions.ui = {};
    pref.extensions.ui.developer_mode = true;

    if (!pref.profile || typeof pref.profile !== 'object') pref.profile = {};
    pref.profile.exit_type = 'Normal';
    pref.profile.exited_cleanly = true;

    if (!pref.performance_tuning || typeof pref.performance_tuning !== 'object') pref.performance_tuning = {};
    pref.performance_tuning.high_efficiency_mode = { state: 0 };

    writeFileSync(prefPath, JSON.stringify(pref), 'utf8');
    developerModeSet = true;
  } catch {
    // best-effort; browser may create Preferences on launch
  }

  // Chromium / Edge 138-158+ HMAC-signs `extensions.ui.developer_mode` inside `Secure Preferences`
  // (`protection.macs.extensions.ui.developer_mode` + `developer_mode_encrypted_hash` + `super_mac`).
  // If an existing `Secure Preferences` was signed while `developer_mode` was false/undefined, or
  // already recorded `DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION` (16777216), editing `Preferences`
  // alone gets rolled back on startup. Removing `Secure Preferences` (cookies live in
  // `Default/Network/Cookies` + `Local State`, never in `Secure Preferences`) makes Chromium/Edge
  // adopt `Preferences` (`developer_mode: true`) and mint valid HMACs while keeping logins intact.
  const secPrefPath = join(defaultDir, 'Secure Preferences');
  try {
    if (existsSync(secPrefPath)) {
      let needsReset = !hadDeveloperMode;
      try {
        const secPref = JSON.parse(readFileSync(secPrefPath, 'utf8'));
        const settings = secPref?.extensions?.settings;
        if (settings && typeof settings === 'object') {
          const normExt = String(extensionDir || '').toLowerCase().replace(/\\/g, '/');
          for (const entry of Object.values(settings)) {
            if (!entry || typeof entry !== 'object') continue;
            const entryPath = String(entry.path || '').toLowerCase().replace(/\\/g, '/');
            const entryName = String(entry?.manifest?.name || '').toLowerCase();
            const matchesFleet =
              entry.location === 8 ||
              (normExt && entryPath === normExt) ||
              entryName.includes('fleet gemini web bridge');
            if (matchesFleet && Array.isArray(entry.disable_reasons) && entry.disable_reasons.length > 0) {
              healedEntries += 1;
              needsReset = true;
            }
          }
        }
      } catch {
        needsReset = true;
      }

      if (needsReset) {
        rmSync(secPrefPath, { force: true });
        rmSync(`${secPrefPath}.bad`, { force: true });
        resetSecurePrefs = true;
      }
    }
  } catch {
    // ignore locked Secure Preferences
  }

  return { ok: true, developerModeSet, healedEntries, resetSecurePrefs };
}

function buildLaunchArgs({ profileDir, extensionDir, url, openExtensionsTab = false }) {
  const disabledFeatures = [
    REQUIRED_DEV_EXTENSION_FEATURE,
    'DisableLoadExtensionCommandLineSwitch',
    'CalculateNativeWinOcclusion',
    'IntensiveWakeUpThrottling',
    'PageFreeze',
    'msEdgeSleepingTabs',
    'msSleepingTabs',
    'SleepingTabs'
  ].join(',');
  const args = [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extensionDir}`,
    `--disable-features=${disabledFeatures}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-ipc-flooding-protection'
  ];
  if (openExtensionsTab) {
    args.push('chrome://extensions');
  }
  args.push(url);
  return args;
}

/**
 * Launch (or reuse) the dedicated Fleet browser for the Gemini Web profile.
 *
 * @param {{
 *   profileDir: string,
 *   extensionDir?: string,
 *   url?: string,
 *   preferred?: 'auto'|'edge'|'chrome'|'chromium',
 *   hidden?: boolean,
 *   forceRestart?: boolean
 * }} options
 */
export function launchDedicatedBrowser(options = {}) {
  const {
    profileDir,
    extensionDir = '',
    url = 'https://gemini.google.com/app',
    preferred = 'auto',
    hidden = false,
    forceRestart = false
  } = options;

  if (!profileDir) {
    return { ok: false, reused: false, pid: 0, kind: '', executablePath: '', supportsLoadExtensionFlag: false, error: 'profileDir is required' };
  }

  try {
    mkdirSync(profileDir, { recursive: true });
  } catch (error) {
    return { ok: false, reused: false, pid: 0, kind: '', executablePath: '', supportsLoadExtensionFlag: false, error: `cannot create profile dir: ${error.message}` };
  }

  const detected = detectBrowserExecutable({ preferred });
  const running = findBrowserProcessesForProfile(profileDir);
  if (running.length > 0) {
    const primary = running.find((proc) => !/--type=/i.test(proc.commandLine)) || running[0];
    const kind = inferBrowserKind(primary.executable || primary.commandLine) || '';
    const missingDevFlag =
      Boolean(extensionDir) && !new RegExp(REQUIRED_DEV_EXTENSION_FEATURE, 'i').test(String(primary.commandLine || ''));
    // Restart the isolated profile browser if the user switched browser family, requested a
    // forced heal/restart, or an older unflagged process is running without developer-mode flags.
    if ((detected.found && kind && detected.kind && detected.kind !== kind) || forceRestart || missingDevFlag) {
      stopDedicatedBrowser({ profileDir });
    } else {
      if (hidden) {
        setBrowserWindowVisibility({ pid: primary.pid, profileDir, visible: false });
      } else {
        setBrowserWindowVisibility({ pid: primary.pid, profileDir, visible: true });
      }
      return {
        ok: true,
        reused: true,
        pid: primary.pid,
        kind,
        executablePath: primary.executable,
        supportsLoadExtensionFlag: browserSupportsLoadExtension(kind)
      };
    }
  }

  if (!detected.found) {
    return {
      ok: false,
      reused: false,
      pid: 0,
      kind: '',
      executablePath: '',
      supportsLoadExtensionFlag: false,
      error: 'no Chromium-family browser (Edge/Chrome/Chromium) found on this machine'
    };
  }

  prepareProfileForUnpackedExtension(profileDir, extensionDir);

  const openExtensionsTab =
    !detected.supportsLoadExtensionFlag &&
    Boolean(extensionDir) &&
    !isExtensionRegisteredInProfile(profileDir, extensionDir);
  const args = buildLaunchArgs({ profileDir, extensionDir, url, openExtensionsTab });

  let child;
  try {
    child = spawn(detected.executablePath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: Boolean(hidden)
    });
  } catch (error) {
    return {
      ok: false,
      reused: false,
      pid: 0,
      kind: detected.kind,
      executablePath: detected.executablePath,
      supportsLoadExtensionFlag: detected.supportsLoadExtensionFlag,
      error: `failed to spawn browser: ${error.message}`
    };
  }
  child.unref();

  const result = {
    ok: true,
    reused: false,
    pid: child.pid || 0,
    kind: detected.kind,
    executablePath: detected.executablePath,
    supportsLoadExtensionFlag: detected.supportsLoadExtensionFlag
  };

  if (hidden) {
    // Chromium needs a moment before it owns its top-level window.
    const timer = setTimeout(() => {
      try {
        setBrowserWindowVisibility({ pid: result.pid, profileDir, visible: false });
      } catch {
        // best effort only
      }
    }, 1200);
    timer.unref?.();
  }

  return result;
}

const WINDOW_HELPER_SOURCE = `
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class FleetWinWindow
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

    private const int GWL_STYLE = -16;
    private const int GWL_EXSTYLE = -20;
    private const long WS_CAPTION = 0x00C00000L;
    private const long WS_EX_TOOLWINDOW = 0x00000080L;
    private const long WS_EX_APPWINDOW = 0x00040000L;
    private const uint GW_OWNER = 4;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOZORDER = 0x0004;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const int SW_HIDE = 0;
    private const int SW_SHOWNOACTIVATE = 4;
    private const int SW_RESTORE = 9;

    private static long GetStyle(IntPtr hWnd)
    {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_STYLE).ToInt64();
        return (long)GetWindowLong32(hWnd, GWL_STYLE);
    }

    private static long GetExStyle(IntPtr hWnd)
    {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
        return (long)GetWindowLong32(hWnd, GWL_EXSTYLE);
    }

    private static void SetExStyle(IntPtr hWnd, long value)
    {
        if (IntPtr.Size == 8) SetWindowLongPtr64(hWnd, GWL_EXSTYLE, new IntPtr(value));
        else SetWindowLong32(hWnd, GWL_EXSTYLE, (int)value);
    }

    private static bool BelongsTo(uint pid, uint[] pids)
    {
        if (pids == null) return false;
        for (int i = 0; i < pids.Length; i++)
        {
            if (pids[i] == pid) return true;
        }
        return false;
    }

    // Strict filter: ONLY match real top-level Chromium browser frames (Chrome_WidgetWin_1 with
    // WS_CAPTION and non-empty title). Never touch internal Default IME, MSCTFIME UI, UIProxy,
    // or unnamed 0x0 black GPU/message helper windows!
    private static bool IsRealBrowserWindow(IntPtr hWnd)
    {
        if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return false;
        if (GetWindowTextLength(hWnd) <= 0) return false;

        var cls = new StringBuilder(128);
        GetClassName(hWnd, cls, cls.Capacity);
        if (!string.Equals(cls.ToString(), "Chrome_WidgetWin_1", StringComparison.Ordinal)) return false;

        if ((GetStyle(hWnd) & WS_CAPTION) != WS_CAPTION) return false;

        var title = new StringBuilder(256);
        GetWindowText(hWnd, title, title.Capacity);
        string titleStr = title.ToString();
        if (titleStr.IndexOf("Default IME", StringComparison.OrdinalIgnoreCase) >= 0 ||
            titleStr.IndexOf("MSCTFIME", StringComparison.OrdinalIgnoreCase) >= 0 ||
            titleStr.IndexOf("UIProxy", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            return false;
        }
        return true;
    }

    // Auto-heal any internal helper windows (Default IME / unnamed 0x0 windows) if an earlier
    // build accidentally promoted them to WS_EX_APPWINDOW.
    public static int HealHelpers(uint[] allPids)
    {
        int healed = 0;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (BelongsTo(pid, allPids) && !IsRealBrowserWindow(hWnd))
            {
                long ex = GetExStyle(hWnd);
                if ((ex & WS_EX_APPWINDOW) != 0)
                {
                    ShowWindow(hWnd, SW_HIDE);
                    SetExStyle(hWnd, (ex & ~WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW);
                    healed++;
                }
            }
            return true;
        }, IntPtr.Zero);
        return healed;
    }

    public static int Hide(uint[] mainPids, uint[] allPids, int x, int y)
    {
        HealHelpers(allPids);
        int count = 0;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (BelongsTo(pid, mainPids) && IsRealBrowserWindow(hWnd))
            {
                // Always un-minimize first: Windows WS_MINIMIZE causes Chromium/Edge 158 to freeze
                // renderer timers (tab.frozen = true), whereas parking off-screen keeps them live.
                if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
                ShowWindow(hWnd, SW_HIDE);
                long style = GetExStyle(hWnd);
                style = (style | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW;
                SetExStyle(hWnd, style);
                SetWindowPos(hWnd, IntPtr.Zero, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                ShowWindow(hWnd, SW_SHOWNOACTIVATE);
                count++;
            }
            return true;
        }, IntPtr.Zero);
        return count;
    }

    public static int Show(uint[] mainPids, uint[] allPids, int x, int y, int width, int height)
    {
        HealHelpers(allPids);
        int count = 0;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (BelongsTo(pid, mainPids) && IsRealBrowserWindow(hWnd))
            {
                ShowWindow(hWnd, SW_HIDE);
                long style = GetExStyle(hWnd);
                style = (style | WS_EX_APPWINDOW) & ~WS_EX_TOOLWINDOW;
                SetExStyle(hWnd, style);
                ShowWindow(hWnd, SW_RESTORE);
                SetWindowPos(hWnd, IntPtr.Zero, x, y, width, height, SWP_NOZORDER);
                SetForegroundWindow(hWnd);
                count++;
            }
            return true;
        }, IntPtr.Zero);
        return count;
    }
}
`;

function win32WindowScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    '$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:FLEET_WIN_CS))',
    'Add-Type -TypeDefinition $source -Language CSharp',
    '$mainIds = @()',
    'foreach ($entry in ($env:FLEET_WIN_MAIN_PIDS -split ",")) {',
    '  $parsed = 0',
    '  if ([int]::TryParse($entry, [ref]$parsed) -and $parsed -gt 0) { $mainIds += [uint32]$parsed }',
    '}',
    '$allIds = @()',
    'foreach ($entry in ($env:FLEET_WIN_ALL_PIDS -split ",")) {',
    '  $parsed = 0',
    '  if ([int]::TryParse($entry, [ref]$parsed) -and $parsed -gt 0) { $allIds += [uint32]$parsed }',
    '}',
    'if ($mainIds.Length -eq 0) { \'{"ok":false,"reason":"no target window"}\'; exit 0 }',
    'if ($env:FLEET_WIN_MODE -eq "hide") { $count = [FleetWinWindow]::Hide([uint32[]]$mainIds, [uint32[]]$allIds, -32000, -32000) }',
    'else { $count = [FleetWinWindow]::Show([uint32[]]$mainIds, [uint32[]]$allIds, 120, 80, 1280, 860) }',
    '@{ ok = $true; mode = $env:FLEET_WIN_MODE; windows = $count } | ConvertTo-Json -Compress'
  ].join('\n');
}

function collectTargetPidGroups({ pid, profileDir }) {
  const mainSet = new Set();
  const allSet = new Set();
  if (profileDir) {
    for (const proc of findBrowserProcessesForProfile(profileDir)) {
      allSet.add(proc.pid);
      if (!/--type=/i.test(proc.commandLine)) {
        mainSet.add(proc.pid);
      }
    }
  }
  if (Number(pid) > 0) {
    allSet.add(Number(pid));
    if (mainSet.size === 0) mainSet.add(Number(pid));
  }
  const allPids = [...allSet];
  const mainPids = mainSet.size > 0 ? [...mainSet] : allPids;
  return { mainPids, allPids };
}

function collectTargetPids({ pid, profileDir }) {
  return collectTargetPidGroups({ pid, profileDir }).mainPids;
}

function setVisibilityWindows({ pid, profileDir, visible }) {
  const { mainPids, allPids } = collectTargetPidGroups({ pid, profileDir });
  if (mainPids.length === 0) {
    return { ok: false, reason: 'no matching browser process', platform: 'win32' };
  }

  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', win32WindowScript()], {
    env: {
      ...process.env,
      FLEET_WIN_CS: Buffer.from(WINDOW_HELPER_SOURCE, 'utf8').toString('base64'),
      FLEET_WIN_MAIN_PIDS: mainPids.join(','),
      FLEET_WIN_ALL_PIDS: allPids.join(','),
      FLEET_WIN_MODE: visible ? 'show' : 'hide'
    },
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true
  });

  const stdout = String(result?.stdout || '').trim();
  let parsed = null;
  try {
    parsed = stdout ? JSON.parse(stdout.split(/\r?\n/).pop()) : null;
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return {
      ok: false,
      platform: 'win32',
      reason: result?.error?.message || 'window helper failed',
      stderr: String(result?.stderr || '').slice(0, 400)
    };
  }
  return { ...parsed, platform: 'win32', pids: mainPids };
}

function setVisibilityDarwin({ pid, profileDir, visible }) {
  let targetPid = Number(pid) > 0 ? Number(pid) : 0;
  if (!targetPid && profileDir) {
    const matches = findBrowserProcessesForProfile(profileDir, { platform: 'darwin' });
    targetPid = matches[0]?.pid || 0;
  }
  if (!targetPid) {
    return { ok: false, reason: 'no matching browser process', platform: 'darwin' };
  }

  const script = [
    'tell application "System Events"',
    `  set targetProcess to first process whose unix id is ${targetPid}`,
    `  set visible of targetProcess to ${visible ? 'true' : 'false'}`,
    'end tell'
  ].join('\n');

  const result = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 10000 });
  return {
    ok: result?.status === 0,
    platform: 'darwin',
    pid: targetPid,
    reason: result?.status === 0 ? undefined : String(result?.stderr || 'osascript failed').slice(0, 400)
  };
}

function commandAvailable(command) {
  const probe = spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8', timeout: 5000 });
  return probe?.status === 0 && String(probe.stdout || '').trim().length > 0;
}

function setVisibilityLinux({ pid, profileDir, visible }) {
  const pids = collectTargetPids({ pid, profileDir });
  if (pids.length === 0) {
    return { ok: false, reason: 'no matching browser process', platform: 'linux' };
  }

  if (commandAvailable('wmctrl')) {
    const listing = spawnSync('wmctrl', ['-lp'], { encoding: 'utf8', timeout: 6000 });
    const windows = [];
    for (const line of String(listing?.stdout || '').split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 3) continue;
      const winPid = Number.parseInt(cols[2], 10);
      if (pids.includes(winPid)) windows.push(cols[0]);
    }
    if (windows.length === 0) {
      return { ok: false, reason: 'wmctrl found no window for the profile', platform: 'linux', pids };
    }
    for (const id of windows) {
      if (visible) {
        spawnSync('wmctrl', ['-i', '-r', id, '-b', 'remove,hidden'], { timeout: 4000 });
        spawnSync('wmctrl', ['-i', '-r', id, '-e', '0,120,80,1280,860'], { timeout: 4000 });
        spawnSync('wmctrl', ['-i', '-a', id], { timeout: 4000 });
      } else {
        spawnSync('wmctrl', ['-i', '-r', id, '-b', 'add,hidden'], { timeout: 4000 });
        spawnSync('wmctrl', ['-i', '-r', id, '-e', '0,-32000,-32000,-1,-1'], { timeout: 4000 });
      }
    }
    return { ok: true, platform: 'linux', windows: windows.length, pids };
  }

  if (commandAvailable('xdotool')) {
    let count = 0;
    for (const target of pids) {
      const search = spawnSync('xdotool', ['search', '--pid', String(target)], { encoding: 'utf8', timeout: 5000 });
      const ids = String(search?.stdout || '')
        .split(/\s+/)
        .map((value) => value.trim())
        .filter(Boolean);
      for (const id of ids) {
        if (visible) {
          spawnSync('xdotool', ['windowmap', id], { timeout: 4000 });
          spawnSync('xdotool', ['windowmove', id, '120', '80'], { timeout: 4000 });
          spawnSync('xdotool', ['windowactivate', id], { timeout: 4000 });
        } else {
          spawnSync('xdotool', ['windowminimize', id], { timeout: 4000 });
        }
        count += 1;
      }
    }
    if (count === 0) return { ok: false, reason: 'xdotool found no window for the profile', platform: 'linux', pids };
    return { ok: true, platform: 'linux', windows: count, pids };
  }

  return { ok: false, reason: 'window manager tool unavailable', platform: 'linux', pids };
}

/**
 * Show or hide the dedicated browser window.
 *
 * Hiding parks the window off-screen and flags it as a tool window instead of minimising it,
 * so Chromium keeps rendering at full speed (no background throttling) while the window
 * disappears from both the desktop and the taskbar.
 *
 * @param {{ pid?: number, profileDir?: string, visible?: boolean, platform?: string }} [options]
 */
export function setBrowserWindowVisibility(options = {}) {
  const { pid = 0, profileDir = '', visible = true, platform = process.platform } = options;

  if (!Number(pid) && !profileDir) {
    return { ok: false, reason: 'pid or profileDir is required', platform };
  }

  try {
    if (platform === 'win32') return setVisibilityWindows({ pid, profileDir, visible });
    if (platform === 'darwin') return setVisibilityDarwin({ pid, profileDir, visible });
    return setVisibilityLinux({ pid, profileDir, visible });
  } catch (error) {
    return { ok: false, reason: error.message, platform };
  }
}

/**
 * Stop the dedicated Fleet browser only. Never touches a personal browser profile because
 * every process must match `profileDir` (or an explicit pid belonging to it).
 *
 * @param {{ pid?: number, profileDir?: string, platform?: string }} [options]
 */
export function stopDedicatedBrowser(options = {}) {
  const { pid = 0, profileDir = '', platform = process.platform } = options;

  const needle = String(profileDir || '').trim();
  if (!needle && !Number(pid)) {
    return { ok: false, stopped: [], reason: 'profileDir or pid is required; refusing to kill unrelated browsers' };
  }

  const targets = new Set();
  if (needle) {
    for (const proc of findBrowserProcessesForProfile(needle, { platform })) targets.add(proc.pid);
  } else if (Number(pid) > 0) {
    targets.add(Number(pid));
  }

  const stopped = [];
  for (const target of targets) {
    if (platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(target), '/T', '/F'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
      if (result?.status === 0) stopped.push(target);
    } else {
      try {
        process.kill(target, 'SIGTERM');
        stopped.push(target);
      } catch {
        // already gone
      }
    }
  }

  return { ok: stopped.length > 0, stopped, matched: targets.size };
}
