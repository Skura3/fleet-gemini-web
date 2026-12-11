import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  fetchRemoteModels,
  loadSharedPowertoolsProviders,
  normalizeCustomProvider,
  parseImportedProviders,
  PROVIDER_PRESETS,
  testCustomProvider
} from '../../lib/adapters/custom-api-adapter.mjs';
import { collectFleetInventory, findCustomProvider } from '../../lib/adapters/index.mjs';
import { probeCdpStatus } from '../../lib/cdp-chat-injector.mjs';
import { Cerebellum } from '../../lib/cerebellum.mjs';
import {
  computeDirectThreadKey,
  extractConversationHandoff,
  handoffDirectToMemory,
  runDirectCockpitTurn
} from '../../lib/direct-cockpit.mjs';
import { controlGeminiWebBridge, probeGeminiWebBridge } from '../../lib/gemini-web-bridge.mjs';
import { resolveFleetPaths } from '../../lib/paths.mjs';
import {
  getAgyPowertoolsModStatus,
  installAgyPowertoolsMod,
  uninstallAgyPowertoolsMod
} from '../../lib/powertools-companion.mjs';
import {
  ensureInitializedSettings,
  patchSettings,
  removeCustomProvider,
  upsertCustomProvider
} from '../../lib/settings.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_DIR = join(__dirname, 'ui');
const PLUGIN_ROOT = resolve(__dirname, '../..');

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {
    const fallback = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
    if (existsSync(fallback)) {
      return await import(pathToFileURL(fallback).href);
    }
    return null;
  }
}

export function createConsoleBackend(pathsOrEnv = process.env) {
  const paths = resolveFleetPaths(pathsOrEnv);
  ensureInitializedSettings(paths);
  const cerebellum = new Cerebellum(paths);
  cerebellum.memory.ensureInitialized();

  async function getOverview() {
    const settings = cerebellum.settings;
    const [inventory, cdpStatus, geminiWeb] = await Promise.all([
      collectFleetInventory({ settings, paths }),
      probeCdpStatus({ settings, home: paths.home }).catch(() => null),
      probeGeminiWebBridge({ paths, settings }).catch(() => null)
    ]);
    const resident = cerebellum.memory.loadResidentBundle();
    const layout = cerebellum.memory.checkMemoryLayout();
    const inbox = cerebellum.memory.readMailbox({ markSeen: false });
    const runs = cerebellum.db.listRuns(12).map((run) => ({
      ...run,
      tasks: cerebellum.db.listTasks(run.id),
      notes: cerebellum.db.getNotes(run.id)
    }));

    return {
      ok: true,
      version: '1.2.0',
      paths,
      settings,
      inventory,
      geminiWeb,
      modelHealth: cerebellum.db.getModelHealthMap(),
      pendingApprovals: cerebellum.db.listApprovals({ status: 'pending' }),
      powertoolsMod: getAgyPowertoolsModStatus({ homeDir: paths.home }),
      cdpStatus,
      memory: {
        nestDir: cerebellum.memory.nestDir,
        cacheDir: cerebellum.memory.cacheDir,
        residentBytes: resident.totalBytes,
        residentFiles: resident.files.map((f) => ({ relPath: f.relPath, bytes: Buffer.byteLength(f.content, 'utf8') })),
        layout,
        unreadCount: inbox.unreadCount
      },
      sessions: cerebellum.db.listSessionSlots({ limit: 25 }),
      runs
    };
  }

  async function handleApi(pathname, data = {}) {
    switch (pathname) {
      case '/api/overview':
        return getOverview();
      case '/api/settings': {
        if (data && data.patch) {
          const updated = patchSettings(data.patch, paths);
          return { ok: true, settings: updated };
        }
        return { ok: true, settings: cerebellum.settings };
      }
      case '/api/health/reset':
        return cerebellum.db.resetModelHealth(data.target || '');
      case '/api/approvals/resolve': {
        if (!data.approvalId) return { ok: false, error: 'approvalId is required' };
        return cerebellum.db.resolveApproval(data.approvalId, {
          decision: data.decision || 'allow',
          by: 'console_ui',
          note: data.note || ''
        });
      }
      case '/api/worktree/diff': {
        if (!data.taskId) return { ok: false, error: 'taskId is required' };
        return cerebellum.inspectTaskDiff(data.taskId, { file: data.file || '' });
      }
      case '/api/worktree/merge': {
        if (!data.taskId) return { ok: false, error: 'taskId is required' };
        return cerebellum.mergeTaskWorktree(data.taskId, { strategy: data.strategy || 'apply' });
      }
      case '/api/worktree/discard': {
        if (!data.taskId) return { ok: false, error: 'taskId is required' };
        return cerebellum.discardTaskWorktree(data.taskId);
      }
      case '/api/ecosystem/companion': {
        if (data.action === 'install') {
          return installAgyPowertoolsMod({ fleetRoot: PLUGIN_ROOT, homeDir: paths.home });
        }
        if (data.action === 'uninstall') {
          return uninstallAgyPowertoolsMod({ homeDir: paths.home });
        }
        return { ok: true, ...getAgyPowertoolsModStatus({ homeDir: paths.home }) };
      }
      case '/api/memory/search':
        return {
          ok: true,
          results: cerebellum.memory.searchMemory(data.query || '', { scope: data.scope || 'all', limit: 20 })
        };
      case '/api/memory/write': {
        const res = cerebellum.memory.writeNote({
          scope: data.scope || 'agent',
          topic: data.topic,
          title: data.title,
          description: data.description,
          content: data.content,
          append: Boolean(data.append)
        });
        const sync = await cerebellum.memory.syncMemory({ pullOnly: false });
        return { ...res, sync };
      }
      case '/api/memory/sync':
        return cerebellum.memory.syncMemory({ pullOnly: Boolean(data.pullOnly) });
      case '/api/runs':
        return {
          ok: true,
          runs: cerebellum.db.listRuns(20).map((r) => ({
            ...r,
            tasks: cerebellum.db.listTasks(r.id),
            notes: cerebellum.db.getNotes(r.id)
          }))
        };
      case '/api/providers/presets':
        return { ok: true, presets: PROVIDER_PRESETS };
      case '/api/providers/upsert': {
        const normalized = normalizeCustomProvider(data.provider || data || {});
        if (!normalized.baseUrl) {
          return { ok: false, error: 'Base URL 不能为空' };
        }
        const updated = upsertCustomProvider(normalized, paths);
        return { ok: true, provider: normalized, settings: updated };
      }
      case '/api/providers/delete': {
        const updated = removeCustomProvider(data.id || '', paths);
        return { ok: true, settings: updated };
      }
      case '/api/providers/test': {
        let cfg = data.provider ? normalizeCustomProvider(data.provider) : findCustomProvider(data.id, cerebellum.settings);
        if (cfg && !cfg.apiKey && data.id) {
          const saved = findCustomProvider(data.id, cerebellum.settings);
          if (saved?.apiKey) cfg = { ...cfg, apiKey: saved.apiKey };
        }
        if (!cfg) return { ok: false, error: '未找到该厂商配置' };
        const probeRes = await testCustomProvider(cfg, data.model || '');
        const targetRef = `${cfg.id}::${probeRes.model || cfg.defaultModel}`;
        if (probeRes.ok) {
          cerebellum.db.recordTargetSuccess(targetRef, probeRes.latencyMs);
        } else {
          cerebellum.db.recordTargetFailure(targetRef, probeRes.error);
        }
        return probeRes;
      }
      case '/api/providers/fetch-models': {
        let cfg = data.provider ? normalizeCustomProvider(data.provider) : findCustomProvider(data.id, cerebellum.settings);
        if (cfg && !cfg.apiKey && data.id) {
          const saved = findCustomProvider(data.id, cerebellum.settings);
          if (saved?.apiKey) cfg = { ...cfg, apiKey: saved.apiKey };
        }
        if (!cfg) return { ok: false, error: 'Base URL 不能为空' };
        return fetchRemoteModels(cfg);
      }
      case '/api/providers/import': {
        let list = [];
        try {
          list = parseImportedProviders(data.rawText || '');
        } catch (err) {
          return { ok: false, error: `解析失败: ${err.message}` };
        }
        if (!list.length) {
          return { ok: false, error: '未识别出包含 Base URL 或 API Key 的有效供应商配置' };
        }
        let updated = cerebellum.settings;
        for (const item of list) {
          updated = upsertCustomProvider(item, paths);
        }
        return { ok: true, importedCount: list.length, imported: list, settings: updated };
      }
      case '/api/providers/sync-powertools': {
        const shared = loadSharedPowertoolsProviders({ home: paths.home });
        let updated = patchSettings({ sharePowertoolsProviders: true }, paths);
        for (const item of shared) {
          updated = upsertCustomProvider(item, paths);
        }
        return { ok: true, syncedCount: shared.length, synced: shared, settings: updated };
      }
      case '/api/sessions/reset':
        return cerebellum.db.clearSessionSlots({
          affinityKey: data.affinityKey || '',
          provider: data.provider || ''
        });
      case '/api/direct/state': {
        const handoff = extractConversationHandoff({
          paths,
          conversationId: data.conversationId || '',
          workspaceUri: data.workspaceUri || ''
        });
        const cwd = data.cwd || handoff.cwd || process.cwd();
        const threadKey =
          data.threadKey ||
          computeDirectThreadKey({
            conversationId: handoff.conversationId || data.conversationId || '',
            cwd
          });
        const messages = cerebellum.db.listDirectMessages(threadKey, 80);
        return {
          ok: true,
          threadKey,
          cwd,
          handoff,
          messages
        };
      }
      case '/api/direct/send':
        return runDirectCockpitTurn({
          cerebellum,
          prompt: data.prompt || '',
          target: data.target || '',
          effort: data.effort || '',
          cwd: data.cwd || '',
          workspaceUri: data.workspaceUri || '',
          permission: data.permission || 'workspace-exec',
          conversationId: data.conversationId || '',
          inheritTranscript: data.inheritTranscript !== false,
          forceResyncTranscript: Boolean(data.forceResyncTranscript)
        });
      case '/api/direct/clear':
        return cerebellum.db.clearDirectMessages(data.threadKey || '');
      case '/api/direct/handoff':
        return handoffDirectToMemory({
          cerebellum,
          threadKey: data.threadKey || '',
          cwd: data.cwd || '',
          conversationId: data.conversationId || ''
        });
      case '/api/gemini-web/action': {
        const action = String(data.action || 'status').trim() || 'status';
        try {
          return await controlGeminiWebBridge({
            paths,
            settings: cerebellum.settings,
            action,
            payload: data.payload || data
          });
        } catch (err) {
          return { ok: false, action, error: err?.message || String(err) };
        }
      }
      default:
        return { ok: false, error: `Unknown API route: ${pathname}` };
    }
  }

  return {
    paths,
    cerebellum,
    getOverview,
    handleApi,
    readUiFile(name) {
      return readFileSync(join(UI_DIR, name), 'utf8');
    },
    close() {
      cerebellum.close();
    }
  };
}

export async function startStandaloneServer({ port = 47890, env = process.env } = {}) {
  const backend = createConsoleBackend(env);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET') {
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(backend.readUiFile('index.html'));
        return;
      }
      if (url.pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(backend.readUiFile('styles.css'));
        return;
      }
      if (url.pathname === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(backend.readUiFile('app.js'));
        return;
      }
      if (url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(`
          window.sidecar = window.sidecar || {
            conversationId: '',
            fetch: (u, o) => fetch(u, { ...(o||{}), headers: { 'Content-Type': 'application/json', ...((o&&o.headers)||{}) } }),
            onWorkspaceChange: () => () => {},
            agent: { sendMessage: async () => ({ standalone: true }) }
          };
        `);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        const result = await backend.handleApi(url.pathname, Object.fromEntries(url.searchParams.entries()));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
        return;
      }
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        try {
          const data = body.trim() ? JSON.parse(body) : {};
          const result = await backend.handleApi(url.pathname, data);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolveListen) => {
    server.listen(port, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  return {
    port: typeof addr === 'object' && addr ? addr.port : port,
    url: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : port}`,
    close: async () => {
      await new Promise((r) => server.close(() => r()));
      backend.close();
    }
  };
}

async function main() {
  const inSidecarHost = Boolean(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN
  );

  if (inSidecarHost) {
    const sdk = await loadSidecarSdk();
    if (sdk?.SidecarApp) {
      const backend = createConsoleBackend(process.env);
      const app = new sdk.SidecarApp();
      app.page('/', () => new sdk.Response(backend.readUiFile('index.html'), { contentType: 'text/html; charset=utf-8', headers: { 'Cache-Control': 'no-store' } }));
      app.page('/styles.css', () => new sdk.Response(backend.readUiFile('styles.css'), { contentType: 'text/css; charset=utf-8', headers: { 'Cache-Control': 'no-store' } }));
      app.page('/app.js', () => new sdk.Response(backend.readUiFile('app.js'), { contentType: 'text/javascript; charset=utf-8', headers: { 'Cache-Control': 'no-store' } }));
      app.api('/api/overview', () => backend.handleApi('/api/overview'), 'GET');
      app.api('/api/overview', (d) => backend.handleApi('/api/overview', d), 'POST');
      app.api('/api/settings', (d) => backend.handleApi('/api/settings', d), 'POST');
      app.api('/api/health/reset', (d) => backend.handleApi('/api/health/reset', d), 'POST');
      app.api('/api/approvals/resolve', (d) => backend.handleApi('/api/approvals/resolve', d), 'POST');
      app.api('/api/worktree/diff', (d) => backend.handleApi('/api/worktree/diff', d), 'POST');
      app.api('/api/worktree/merge', (d) => backend.handleApi('/api/worktree/merge', d), 'POST');
      app.api('/api/worktree/discard', (d) => backend.handleApi('/api/worktree/discard', d), 'POST');
      app.api('/api/ecosystem/companion', (d) => backend.handleApi('/api/ecosystem/companion', d), 'POST');
      app.api('/api/memory/search', (d) => backend.handleApi('/api/memory/search', d), 'POST');
      app.api('/api/memory/write', (d) => backend.handleApi('/api/memory/write', d), 'POST');
      app.api('/api/memory/sync', (d) => backend.handleApi('/api/memory/sync', d), 'POST');
      app.api('/api/runs', (d) => backend.handleApi('/api/runs', d), 'GET');
      app.api('/api/providers/presets', () => backend.handleApi('/api/providers/presets'), 'GET');
      app.api('/api/providers/upsert', (d) => backend.handleApi('/api/providers/upsert', d), 'POST');
      app.api('/api/providers/delete', (d) => backend.handleApi('/api/providers/delete', d), 'POST');
      app.api('/api/providers/test', (d) => backend.handleApi('/api/providers/test', d), 'POST');
      app.api('/api/providers/fetch-models', (d) => backend.handleApi('/api/providers/fetch-models', d), 'POST');
      app.api('/api/providers/import', (d) => backend.handleApi('/api/providers/import', d), 'POST');
      app.api('/api/providers/sync-powertools', (d) => backend.handleApi('/api/providers/sync-powertools', d), 'POST');
      app.api('/api/sessions/reset', (d) => backend.handleApi('/api/sessions/reset', d), 'POST');
      app.api('/api/direct/state', (d) => backend.handleApi('/api/direct/state', d), 'POST');
      app.api('/api/direct/send', (d) => backend.handleApi('/api/direct/send', d), 'POST');
      app.api('/api/direct/clear', (d) => backend.handleApi('/api/direct/clear', d), 'POST');
      app.api('/api/direct/handoff', (d) => backend.handleApi('/api/direct/handoff', d), 'POST');
      app.api('/api/gemini-web/action', (d) => backend.handleApi('/api/gemini-web/action', d), 'POST');
      await app.run();
      return;
    }
  }

  const port = parseInt(process.env.FLEET_UI_PORT || '47890', 10);
  const srv = await startStandaloneServer({ port, env: process.env });
  console.log(`[fleet-console] standalone listening on ${srv.url}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('[fleet-console] fatal:', err);
    process.exit(1);
  });
}
