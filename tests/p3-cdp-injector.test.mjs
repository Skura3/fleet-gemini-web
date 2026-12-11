import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix as posixPath, win32 as win32Path } from 'node:path';
import { test } from 'node:test';
import {
  CDP_INJECT_SETTING_PATH,
  DEFAULT_DEVTOOLS_PORT,
  MAX_LABEL_LENGTH,
  MAX_MODEL_ENTRIES,
  buildInjectableModelEntries,
  cleanPickerId,
  cleanPickerLabel,
  isNativePickerInjectionEnabled,
  parseDevToolsPortFile,
  probeCdpStatus,
  resolveDevToolsPortFile
} from '../lib/cdp-chat-injector.mjs';
import { DOUBAO_STATIC_MODELS } from '../lib/settings.mjs';

/* ---------------------------------------------------------------- *
 * Helpers
 * ---------------------------------------------------------------- */

function existsOnly(...paths) {
  const allowed = new Set(paths);
  return (filePath) => allowed.has(filePath);
}

function readDirFrom(map) {
  return (dirPath) => {
    if (!(dirPath in map)) throw new Error(`unexpected readDir(${dirPath})`);
    return map[dirPath];
  };
}

function createPortFileDir(t, content) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-cdp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = win32Path.join(root, 'Antigravity');
  mkdirSync(appDir, { recursive: true });
  const portFile = win32Path.join(appDir, 'DevToolsActivePort');
  writeFileSync(portFile, content, 'utf8');
  return { root, appDir, portFile };
}

const ENABLED_SETTINGS = { ui: { injectNativeModelPicker: true } };

/* ---------------------------------------------------------------- *
 * DevToolsActivePort resolution: win32 / darwin / linux / WSL
 * ---------------------------------------------------------------- */

test('resolveDevToolsPortFile prefers %APPDATA%\\Antigravity on win32', () => {
  const expected = win32Path.join('C:\\Users\\alice\\AppData\\Roaming', 'Antigravity', 'DevToolsActivePort');
  const probed = [];
  const resolved = resolveDevToolsPortFile({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
    home: 'C:\\Users\\alice',
    exists: (filePath) => {
      probed.push(filePath);
      return filePath === expected;
    },
    readDir: () => []
  });
  assert.equal(resolved, expected);
  assert.deepEqual(probed, [expected]);
});

test('resolveDevToolsPortFile falls back to <home>\\AppData\\Roaming when APPDATA is missing', () => {
  const expected = win32Path.join('C:\\Users\\alice', 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort');
  const resolved = resolveDevToolsPortFile({
    platform: 'win32',
    env: {},
    home: 'C:\\Users\\alice',
    exists: existsOnly(expected),
    readDir: () => []
  });
  assert.equal(resolved, expected);
});

test('resolveDevToolsPortFile ignores an empty APPDATA string', () => {
  const expected = win32Path.join('C:\\Users\\alice', 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort');
  const resolved = resolveDevToolsPortFile({
    platform: 'win32',
    env: { APPDATA: '   ' },
    home: 'C:\\Users\\alice',
    exists: existsOnly(expected),
    readDir: () => []
  });
  assert.equal(resolved, expected);
});

test('resolveDevToolsPortFile returns an empty string when no candidate exists on win32', () => {
  const resolved = resolveDevToolsPortFile({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
    home: 'C:\\Users\\alice',
    exists: () => false,
    readDir: () => []
  });
  assert.equal(resolved, '');
});

test('resolveDevToolsPortFile uses ~/Library/Application Support on darwin', () => {
  const expected = posixPath.join('/Users/alice', 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  const resolved = resolveDevToolsPortFile({
    platform: 'darwin',
    env: {},
    home: '/Users/alice',
    exists: existsOnly(expected),
    readDir: () => []
  });
  assert.equal(resolved, expected);
});

test('resolveDevToolsPortFile uses ~/.config on linux', () => {
  const expected = posixPath.join('/home/alice', '.config', 'Antigravity', 'DevToolsActivePort');
  const resolved = resolveDevToolsPortFile({
    platform: 'linux',
    env: {},
    home: '/home/alice',
    exists: existsOnly(expected),
    readDir: () => []
  });
  assert.equal(resolved, expected);
});

test('resolveDevToolsPortFile honours XDG_CONFIG_HOME on linux', () => {
  const expected = posixPath.join('/opt/xdg', 'Antigravity', 'DevToolsActivePort');
  const resolved = resolveDevToolsPortFile({
    platform: 'linux',
    env: { XDG_CONFIG_HOME: '/opt/xdg' },
    home: '/home/alice',
    exists: existsOnly(expected),
    readDir: () => []
  });
  assert.equal(resolved, expected);
});

test('resolveDevToolsPortFile falls back to the WSL /mnt/c/Users bridge on linux', () => {
  const configFile = posixPath.join('/home/alice', '.config', 'Antigravity', 'DevToolsActivePort');
  const expected = posixPath.join('/mnt/c/Users', 'alice', 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort');
  const probed = [];
  const resolved = resolveDevToolsPortFile({
    platform: 'linux',
    env: {},
    home: '/home/alice',
    exists: (filePath) => {
      probed.push(filePath);
      return filePath === expected;
    },
    readDir: readDirFrom({ '/mnt/c/Users': ['alice', '.', 'Public', 'bob'] })
  });
  assert.equal(resolved, expected);
  assert.deepEqual(probed, [configFile, expected]);
  // dot entries are skipped, remaining Windows users are probed in directory order
  assert.equal(probed.includes(posixPath.join('/mnt/c/Users', '.', 'AppData')), false);
});

test('resolveDevToolsPortFile prefers the native linux config over the WSL bridge', () => {
  const native = posixPath.join('/home/alice', '.config', 'Antigravity', 'DevToolsActivePort');
  const wsl = posixPath.join('/mnt/c/Users', 'alice', 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort');
  const resolved = resolveDevToolsPortFile({
    platform: 'linux',
    env: {},
    home: '/home/alice',
    exists: existsOnly(native, wsl),
    readDir: readDirFrom({ '/mnt/c/Users': ['alice'] })
  });
  assert.equal(resolved, native);
});

test('resolveDevToolsPortFile survives an unreadable /mnt/c/Users', () => {
  const resolved = resolveDevToolsPortFile({
    platform: 'linux',
    env: {},
    home: '/home/alice',
    exists: () => false,
    readDir: () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }
  });
  assert.equal(resolved, '');
});

test('resolveDevToolsPortFile finds a real file on disk', (t) => {
  const { root, portFile } = createPortFileDir(t, '9421\n/devtools/browser/abc\n');
  const resolved = resolveDevToolsPortFile({
    platform: 'win32',
    env: { APPDATA: root },
    home: root
  });
  assert.equal(resolved, portFile);
});

/* ---------------------------------------------------------------- *
 * Port file parsing
 * ---------------------------------------------------------------- */

test('parseDevToolsPortFile reads the port and websocket path', () => {
  assert.deepEqual(parseDevToolsPortFile('9222\n/devtools/browser/5f3a-91c2\n'), {
    port: 9222,
    wsPath: '/devtools/browser/5f3a-91c2'
  });
});

test('parseDevToolsPortFile accepts CRLF and a missing websocket path', () => {
  assert.deepEqual(parseDevToolsPortFile('65535\r\n\r\n'), { port: 65535, wsPath: '' });
  assert.deepEqual(parseDevToolsPortFile('9222'), { port: 9222, wsPath: '' });
});

test('parseDevToolsPortFile rejects malformed ports without throwing', () => {
  for (const content of ['', '   ', 'abc', '0', '-1', '70000', '9222abc', '9222 9333', '1.5', null, undefined, 42, {}]) {
    const parsed = parseDevToolsPortFile(content);
    assert.equal(parsed.port, 0, `content=${String(content)}`);
    assert.equal(typeof parsed.wsPath, 'string');
  }
});

test('parseDevToolsPortFile drops control characters from the websocket path', () => {
  assert.deepEqual(parseDevToolsPortFile('9222\n/devtools/browser/\u0007bad'), { port: 9222, wsPath: '' });
  assert.deepEqual(parseDevToolsPortFile('9222\n  /devtools/browser/ok  '), {
    port: 9222,
    wsPath: '/devtools/browser/ok'
  });
});

/* ---------------------------------------------------------------- *
 * Live-ish probing of 127.0.0.1:<port>/json/list
 * ---------------------------------------------------------------- */

test('probeCdpStatus reports a reachable endpoint with page count', async (t) => {
  const { root, portFile } = createPortFileDir(t, '9333\n/devtools/browser/xyz\n');
  const calls = [];
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: root },
    home: root,
    settings: ENABLED_SETTINGS,
    fetchImpl: async (url) => {
      calls.push(url);
      return { ok: true, json: async () => [{ id: 'a' }, { id: 'b' }] };
    }
  });
  assert.equal(status.portFile, portFile);
  assert.equal(status.portFound, true);
  assert.equal(status.port, 9333);
  assert.equal(status.wsPath, '/devtools/browser/xyz');
  assert.equal(status.reachable, true);
  assert.equal(status.pageCount, 2);
  assert.equal(status.enabled, true);
  assert.deepEqual(calls, ['http://127.0.0.1:9333/json/list']);
  assert.match(status.guide, /CDP 已就绪/);
});

test('probeCdpStatus treats a non-array /json/list payload as zero pages', async (t) => {
  const { root } = createPortFileDir(t, '9334\n/devtools/browser/xyz\n');
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: root },
    home: root,
    settings: ENABLED_SETTINGS,
    fetchImpl: async () => ({ ok: true, json: async () => ({ pages: [] }) })
  });
  assert.equal(status.reachable, true);
  assert.equal(status.pageCount, 0);
});

test('probeCdpStatus stays reachable when the body is not valid JSON', async (t) => {
  const { root } = createPortFileDir(t, '9335\n');
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: root },
    home: root,
    settings: ENABLED_SETTINGS,
    fetchImpl: async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('bad json');
      }
    })
  });
  assert.equal(status.reachable, true);
  assert.equal(status.pageCount, 0);
});

test('probeCdpStatus reports an unreachable endpoint and explains the fix', async (t) => {
  const { root } = createPortFileDir(t, '9336\n');
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: root },
    home: root,
    settings: ENABLED_SETTINGS,
    fetchImpl: async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }
  });
  assert.equal(status.portFound, true);
  assert.equal(status.port, 9336);
  assert.equal(status.reachable, false);
  assert.equal(status.pageCount, 0);
  assert.match(status.guide, /9336/);
  assert.match(status.guide, /无响应/);
});

test('probeCdpStatus treats a non-ok HTTP response as unreachable', async (t) => {
  const { root } = createPortFileDir(t, '9337\n');
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: root },
    home: root,
    settings: ENABLED_SETTINGS,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => [] })
  });
  assert.equal(status.reachable, false);
});

test('probeCdpStatus reports a missing port file without calling fetch', async () => {
  let called = false;
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: 'C:\\definitely\\missing' },
    home: 'C:\\definitely\\missing',
    settings: ENABLED_SETTINGS,
    fetchImpl: async () => {
      called = true;
      return { ok: true, json: async () => [] };
    }
  });
  assert.equal(status.portFile, '');
  assert.equal(status.portFound, false);
  assert.equal(status.port, 0);
  assert.equal(status.reachable, false);
  assert.equal(status.pageCount, 0);
  assert.equal(called, false);
  assert.match(status.guide, /DevToolsActivePort/);
  assert.match(status.guide, new RegExp(String(DEFAULT_DEVTOOLS_PORT)));
});

test('probeCdpStatus tolerates a corrupt port file', async (t) => {
  const { root, portFile } = createPortFileDir(t, 'not-a-port\n');
  let called = false;
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: root },
    home: root,
    settings: ENABLED_SETTINGS,
    fetchImpl: async () => {
      called = true;
      return { ok: true, json: async () => [] };
    }
  });
  assert.equal(status.portFile, portFile);
  assert.equal(status.portFound, false);
  assert.equal(status.port, 0);
  assert.equal(called, false);
  assert.match(status.guide, /没有有效端口/);
});

test('probeCdpStatus keeps probing when the injection gate is closed but reports enabled=false', async (t) => {
  const { root } = createPortFileDir(t, '9338\n');
  const status = await probeCdpStatus({
    platform: 'win32',
    env: { APPDATA: root },
    home: root,
    settings: {},
    fetchImpl: async () => ({ ok: true, json: async () => [{ id: 'a' }] })
  });
  assert.equal(status.enabled, false);
  assert.equal(status.reachable, true);
  assert.equal(status.pageCount, 1);
  assert.match(status.guide, new RegExp(CDP_INJECT_SETTING_PATH.replace(/\./g, '\\.')));
});

test('probeCdpStatus runs on linux and macOS path layouts', async () => {
  const linuxPortFile = posixPath.join('/home/alice', '.config', 'Antigravity', 'DevToolsActivePort');
  const linux = await probeCdpStatus({
    platform: 'linux',
    env: {},
    home: '/home/alice',
    settings: ENABLED_SETTINGS,
    exists: existsOnly(linuxPortFile),
    readDir: () => [],
    readFile: () => '9401\n/devtools/browser/linux\n',
    fetchImpl: async () => ({ ok: true, json: async () => [] })
  });
  assert.equal(linux.portFile, linuxPortFile);
  assert.equal(linux.port, 9401);
  assert.equal(linux.reachable, true);

  const macPortFile = posixPath.join('/Users/alice', 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  const mac = await probeCdpStatus({
    platform: 'darwin',
    env: {},
    home: '/Users/alice',
    settings: ENABLED_SETTINGS,
    exists: existsOnly(macPortFile),
    readDir: () => [],
    readFile: () => '9402\n',
    fetchImpl: async () => ({ ok: true, json: async () => [] })
  });
  assert.equal(mac.portFile, macPortFile);
  assert.equal(mac.port, 9402);
});

/* ---------------------------------------------------------------- *
 * Settings gate
 * ---------------------------------------------------------------- */

test('isNativePickerInjectionEnabled only accepts a literal true', () => {
  assert.equal(isNativePickerInjectionEnabled({}), false);
  assert.equal(isNativePickerInjectionEnabled({ ui: {} }), false);
  assert.equal(isNativePickerInjectionEnabled({ ui: { injectNativeModelPicker: 'true' } }), false);
  assert.equal(isNativePickerInjectionEnabled({ ui: { injectNativeModelPicker: 1 } }), false);
  assert.equal(isNativePickerInjectionEnabled({ ui: { injectNativeModelPicker: true } }), true);
  assert.equal(isNativePickerInjectionEnabled(undefined), false);
});

/* ---------------------------------------------------------------- *
 * Injectible model entries
 * ---------------------------------------------------------------- */

const SAMPLE_INVENTORY = {
  providers: { doubao: { enabled: true } },
  catalogs: {
    doubao: [
      { id: '12263429378', name: 'GLM 5.4', efforts: ['low', 'high', 'max'], default_effort: 'high' },
      { id: '5101', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'high', 'max'], default_effort: 'low' }
    ],
    custom: { myprov: [{ id: 'm1', name: 'm1' }] }
  },
  customProviders: [
    { id: 'myprov', name: 'My Provider', enabled: true, models: ['m1', 'm2'], defaultEffort: 'low' },
    { id: 'disabled', name: 'Disabled Provider', enabled: false, models: ['nope'] }
  ]
};

test('buildInjectableModelEntries returns nothing while the gate is closed', () => {
  assert.deepEqual(buildInjectableModelEntries({ inventory: SAMPLE_INVENTORY, settings: {} }), []);
  assert.deepEqual(
    buildInjectableModelEntries({ inventory: SAMPLE_INVENTORY, settings: { ui: { injectNativeModelPicker: false } } }),
    []
  );
});

test('buildInjectableModelEntries formats Doubao and custom provider entries', () => {
  const entries = buildInjectableModelEntries({ inventory: SAMPLE_INVENTORY, settings: ENABLED_SETTINGS });
  assert.deepEqual(
    entries.map((entry) => entry.id),
    ['doubao::12263429378', 'doubao::5101', 'myprov::m1', 'myprov::m2']
  );
  assert.deepEqual(
    entries.map((entry) => entry.label),
    ['Doubao · GLM 5.4', 'Doubao · DeepSeek V4.1 Flash', 'My Provider · m1', 'My Provider · m2']
  );
  assert.deepEqual(entries[0].efforts, ['low', 'high', 'max']);
  assert.equal(entries[0].defaultEffort, 'high');
  assert.equal(entries[0].provider, 'doubao');
  assert.equal(entries[0].providerLabel, 'Doubao');
  assert.equal(entries[0].model, '12263429378');
  assert.equal(entries[2].defaultEffort, 'low');
  assert.equal(entries[2].providerLabel, 'My Provider');
});

test('buildInjectableModelEntries falls back to the static Doubao catalog', () => {
  const entries = buildInjectableModelEntries({ inventory: { providers: { doubao: { enabled: true } } }, settings: ENABLED_SETTINGS });
  assert.equal(entries.length, DOUBAO_STATIC_MODELS.length);
  assert.equal(entries[0].id, `doubao::${DOUBAO_STATIC_MODELS[0].id}`);
  assert.equal(entries[0].label, `Doubao · ${DOUBAO_STATIC_MODELS[0].name}`);
});

test('buildInjectableModelEntries skips the Doubao pool when the provider is disabled', () => {
  const entries = buildInjectableModelEntries({
    inventory: { ...SAMPLE_INVENTORY, providers: { doubao: { enabled: false } } },
    settings: ENABLED_SETTINGS
  });
  assert.deepEqual(entries.map((entry) => entry.id), ['myprov::m1', 'myprov::m2']);
});

test('buildInjectableModelEntries reads custom models from catalogs.custom when models is empty', () => {
  const entries = buildInjectableModelEntries({
    inventory: {
      providers: { doubao: { enabled: false } },
      customProviders: [{ id: 'relay', name: 'Relay', enabled: true }],
      catalogs: { custom: { relay: [{ id: 'gpt-x', name: 'gpt-x' }, 'claude-y'] } }
    },
    settings: ENABLED_SETTINGS
  });
  assert.deepEqual(entries.map((entry) => entry.id), ['relay::gpt-x', 'relay::claude-y']);
  assert.equal(entries[1].label, 'Relay · claude-y');
});

test('buildInjectableModelEntries sanitizes control characters and duplicate labels', () => {
  const entries = buildInjectableModelEntries({
    inventory: {
      providers: { doubao: { enabled: true } },
      catalogs: {
        doubao: [
          { id: '1', name: '  GLM\u0007 5.4\n Preview  ' },
          { id: '1', name: 'duplicate id' },
          { id: '  ', name: 'blank id' }
        ],
        custom: {}
      },
      customProviders: [{ id: 'p"x', name: 'P\u0000rov <b>', enabled: true, models: ['m 1'] }]
    },
    settings: ENABLED_SETTINGS
  });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].id, 'doubao::1');
  assert.equal(entries[0].label, 'Doubao · GLM 5.4 Preview');
  assert.equal(entries[1].id, 'px::m-1');
  // control characters degrade to spaces, then collapse; quoting characters are dropped from ids
  assert.equal(entries[1].label, 'P rov <b> · m-1');
  for (const entry of entries) {
    assert.doesNotMatch(entry.label, /[\u0000-\u001f\u007f-\u009f]/);
    assert.ok(entry.label.length <= MAX_LABEL_LENGTH);
  }
});

test('buildInjectableModelEntries caps the payload size', () => {
  const models = Array.from({ length: MAX_MODEL_ENTRIES + 40 }, (_, index) => `model-${index}`);
  const entries = buildInjectableModelEntries({
    inventory: {
      providers: { doubao: { enabled: false } },
      customProviders: [{ id: 'big', name: 'Big', enabled: true, models }],
      catalogs: {}
    },
    settings: ENABLED_SETTINGS
  });
  assert.equal(entries.length, MAX_MODEL_ENTRIES);
  assert.equal(entries[0].id, 'big::model-0');
  assert.equal(entries.at(-1).id, `big::model-${MAX_MODEL_ENTRIES - 1}`);
});

test('buildInjectableModelEntries tolerates a missing inventory', () => {
  const entries = buildInjectableModelEntries({ settings: ENABLED_SETTINGS });
  assert.equal(entries.length, DOUBAO_STATIC_MODELS.length);
});

/* ---------------------------------------------------------------- *
 * Text cleaning primitives
 * ---------------------------------------------------------------- */

test('cleanPickerLabel collapses whitespace and truncates with an ellipsis', () => {
  assert.equal(cleanPickerLabel('  a   b\tc\n'), 'a b c');
  assert.equal(cleanPickerLabel(null), '');
  assert.equal(cleanPickerLabel({}), '');
  const truncated = cleanPickerLabel('x'.repeat(300), 20);
  assert.equal(truncated.length, 20);
  assert.ok(truncated.endsWith('\u2026'));
  assert.equal(cleanPickerLabel('ok', 0).length <= MAX_LABEL_LENGTH, true);
});

test('cleanPickerId strips quoting characters and normalizes separators', () => {
  assert.equal(cleanPickerId(' doubao :: 12263429378 '), 'doubao-::-12263429378');
  assert.equal(cleanPickerId('p"x\'y`z'), 'pxyz');
  assert.equal(cleanPickerId('a\\b'), 'ab');
  assert.equal(cleanPickerId(''), '');
  assert.equal(cleanPickerId(undefined), '');
});
