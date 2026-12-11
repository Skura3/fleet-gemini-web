#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadSharedPowertoolsProviders,
  normalizeCustomProvider,
  parseImportedProviders,
  testCustomProvider
} from '../lib/adapters/custom-api-adapter.mjs';
import { collectFleetInventory, findCustomProvider } from '../lib/adapters/index.mjs';
import { probeCdpStatus } from '../lib/cdp-chat-injector.mjs';
import { Cerebellum } from '../lib/cerebellum.mjs';
import { executeMultimodalSlot, renderDocument } from '../lib/multimodal-engine.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import {
  getAgyPowertoolsModStatus,
  installAgyPowertoolsMod,
  uninstallAgyPowertoolsMod
} from '../lib/powertools-companion.mjs';
import {
  ensureInitializedSettings,
  patchSettings,
  removeCustomProvider,
  upsertCustomProvider
} from '../lib/settings.mjs';
import { restoreCheckpoint } from '../lib/worktree-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

const SERVER_INFO = {
  name: 'fleet_orchestrator',
  version: '1.2.0'
};

export const TOOLS = [
  {
    name: 'fleet_status',
    description:
      'Inspect Fleet health, available models across doubao (19 models), deepseek, agy, external ACP agents, dynamic EWMA/cooldown health ledger, pending high-risk approvals, role routing table, and memory nest sync status.',
    inputSchema: {
      type: 'object',
      properties: {
        forceRefresh: { type: 'boolean', description: 'Bypass 60s model list cache' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'fleet_dispatch_task',
    description:
      'Dispatch a single task to a specialized worker via role routing, external ACP agent, or explicit @provider:model override. Supports verifyCmd self-repair, dynamic cooldown auto-fallback, reviewBeforeMerge 3-way worktree diff workflow, and waitMs async time budget.',
    inputSchema: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          enum: ['brain', 'backend', 'scaffold', 'fast_edit', 'frontend_ui', 'long_doc', 'presentation', 'image_gen', 'video_gen', 'reviewer']
        },
        target: { type: 'string', description: 'Optional explicit target e.g. doubao::12263429378, doubao::glm-5.4, qoder-cli::default' },
        prompt: { type: 'string' },
        images: { type: 'array', items: { type: 'string' }, description: 'Optional base64 data:image/... URLs' },
        cwd: { type: 'string', description: 'Absolute workspace directory' },
        title: { type: 'string' },
        runId: { type: 'string' },
        taskId: { type: 'string' },
        reworkTaskId: { type: 'string', description: 'Optional taskId of an active pending_review worktree to continue reworking in-place' },
        permission: { type: 'string', enum: ['read-only', 'workspace-write', 'workspace-exec', 'full-access'] },
        isolation: { type: 'string', enum: ['shared', 'worktree'] },
        reviewBeforeMerge: { type: 'boolean', description: 'Hold isolated worktree in pending_review state for diff inspection before 3-way merge' },
        mergeStrategy: { type: 'string', enum: ['apply', 'merge_commit'], description: 'apply (default 3-way patch without merge commits) or merge_commit' },
        verifyCmd: { type: 'string', description: 'Optional zero-token shell verification command (e.g. npm test)' },
        sessionId: { type: 'string', description: 'Optional explicit sessionId to resume' },
        sessionMode: { type: 'string', enum: ['auto', 'fresh'], description: 'auto (default): reuse project/conversation session slot; fresh: start an isolated new session' },
        parentConversationId: { type: 'string', description: 'Optional parent Antigravity conversation ID for session affinity' },
        effort: { type: 'string' },
        timeoutMs: { type: 'integer' },
        waitMs: { type: 'integer', description: 'Optional sync wait budget in ms (0 = immediate async background launch)' },
        autoFallback: { type: 'boolean', description: 'Auto-fallback to healthy target on 429/503/cooldown (default true)' }
      },
      required: ['prompt', 'cwd'],
      additionalProperties: false
    }
  },
  {
    name: 'fleet_run_dag',
    description:
      'Run a dependency DAG of tasks across multiple specialized agents in waves. Automatically shares contract & upstream summaries via L1 SQLite blackboard, isolates parallel write tasks in Git worktrees, and executes verifyCmd gates.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string' },
        contract: { type: 'string', description: 'Shared interface/schema contract written to L1 blackboard before workers launch' },
        cwd: { type: 'string' },
        maxConcurrency: { type: 'integer' },
        parentConversationId: { type: 'string' },
        reviewBeforeMerge: { type: 'boolean', description: 'Hold parallel worktrees in pending_review state for diff inspection before merging' },
        mergeStrategy: { type: 'string', enum: ['apply', 'merge_commit'] },
        async: { type: 'boolean', description: 'Return runId immediately and execute waves in background' },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              role: { type: 'string' },
              target: { type: 'string' },
              prompt: { type: 'string' },
              deps: { type: 'array', items: { type: 'string' } },
              permission: { type: 'string' },
              isolation: { type: 'string', enum: ['shared', 'worktree'] },
              reviewBeforeMerge: { type: 'boolean' },
              mergeStrategy: { type: 'string', enum: ['apply', 'merge_commit'] },
              verifyCmd: { type: 'string' },
              effort: { type: 'string' },
              sessionMode: { type: 'string', enum: ['auto', 'fresh'] }
            },
            required: ['id', 'prompt'],
            additionalProperties: false
          }
        }
      },
      required: ['goal', 'cwd', 'tasks'],
      additionalProperties: false
    }
  },
  {
    name: 'fleet_run_inspect',
    description:
      'Inspect runs/tasks, wait/cancel async tasks, review/3-way-merge/discard pending worktrees, resolve high-risk command approvals, reset model health cooldowns, or restore a hidden Git checkpoint.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'get',
            'wait_task',
            'cancel_task',
            'inspect_diff',
            'merge_task',
            'discard_task',
            'list_approvals',
            'resolve_approval',
            'health_reset',
            'restore_checkpoint'
          ]
        },
        runId: { type: 'string' },
        taskId: { type: 'string' },
        approvalId: { type: 'string' },
        decision: { type: 'string', enum: ['allow', 'deny'] },
        strategy: { type: 'string', enum: ['apply', 'merge_commit'] },
        file: { type: 'string', description: 'Optional file filter for inspect_diff' },
        target: { type: 'string', description: 'Optional model target for health_reset (empty = reset all)' },
        waitMs: { type: 'integer' },
        cwd: { type: 'string' },
        checkpointRef: { type: 'string' },
        limit: { type: 'integer' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'fleet_parallel_review',
    description:
      'Dispatch the same architecture, code review, or debugging prompt concurrently to multiple heterogeneous models with optional quorum early-stopping, cooldown auto-fallback, and compact reasoning summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of model targets (1-8). Omit to auto-pick 3 healthy heterogeneous model families.'
        },
        systemPrompt: { type: 'string' },
        effort: { type: 'string' },
        quorum: { type: 'integer', description: 'Optional early-stop threshold (e.g. 2 of 3 models succeed -> abort slow tail)' },
        timeoutMs: { type: 'integer' },
        includeReasoning: { type: 'boolean', description: 'Include full reasoning stream text (default false, returns reasoningChars only)' },
        autoFallback: { type: 'boolean' },
        cwd: { type: 'string' }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'fleet_blackboard',
    description: 'Read or write L1 SQLite live blackboard notes shared across agents inside a Run.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'put'] },
        runId: { type: 'string' },
        scope: { type: 'string' },
        key: { type: 'string' },
        author: { type: 'string' },
        content: { type: 'string' }
      },
      required: ['action', 'runId'],
      additionalProperties: false
    }
  },
  {
    name: 'fleet_memory',
    description:
      'Access L2 dual-mode shared memory nest (private Git repo + local offline cache): load_resident, search, write, sync, check_layout, mailbox_send, mailbox_read, distill_prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['load_resident', 'search', 'write', 'sync', 'check_layout', 'mailbox_send', 'mailbox_read', 'distill_prompt']
        },
        query: { type: 'string' },
        scope: { type: 'string', enum: ['all', 'agent', 'project', 'workflow', 'shared', 'queen'] },
        topic: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        content: { type: 'string' },
        append: { type: 'boolean' },
        to: { type: 'string' },
        subject: { type: 'string' },
        markSeen: { type: 'boolean' },
        pullOnly: { type: 'boolean' }
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  {
    name: 'fleet_render_doc',
    description:
      'Render Markdown (with headings, tables, code blocks, callouts, and PNG/JPEG images) into formatted OOXML .docx and optional .pdf (via LibreOffice), or query multimodal image/video slots.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['render_doc', 'multimodal_slot'] },
        markdown: { type: 'string' },
        inputPath: { type: 'string' },
        outDocx: { type: 'string' },
        outPdf: { type: 'string' },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        baseDir: { type: 'string' },
        slotKind: { type: 'string', enum: ['image', 'video'] },
        prompt: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'fleet_ask_model',
    description:
      'Directly ask a fast single-turn question or get a second opinion from any configured provider (Doubao 19 models, DeepSeek, OpenAI/Responses/Anthropic/Gemini APIs) with dynamic EWMA health tracking and cooldown auto-fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'e.g. deepseek::deepseek-chat, siliconflow::deepseek-ai/DeepSeek-V3, doubao::12263429378' },
        role: { type: 'string', description: 'Optional role fallback if target is omitted' },
        effort: { type: 'string', description: 'Optional reasoning effort: default|none|minimal|low|medium|high|xhigh|max' },
        prompt: { type: 'string' },
        images: { type: 'array', items: { type: 'string' } },
        systemPrompt: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer' },
        includeReasoning: { type: 'boolean' },
        autoFallback: { type: 'boolean' }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'fleet_route_config',
    description:
      'Read/update role routes, toggle providers, reset worker session slots, sync Powertools shared providers, install/uninstall Agy Powertools companion bridge, or import/test custom third-party API providers.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'get',
            'update',
            'upsert_provider',
            'delete_provider',
            'import_providers',
            'sync_powertools_providers',
            'test_provider',
            'reset_sessions',
            'install_powertools_mod',
            'uninstall_powertools_mod'
          ]
        },
        patch: { type: 'object' },
        provider: { type: 'object' },
        providerId: { type: 'string' },
        affinityKey: { type: 'string', description: 'Optional affinity key scope when action is reset_sessions' },
        importText: { type: 'string', description: 'CC-Switch JSON or .env KEY=VALUE text to import' }
      },
      required: ['action'],
      additionalProperties: false
    }
  }
];

export function createFleetMcpServer(pathsOrEnv) {
  const paths = resolveFleetPaths(pathsOrEnv);
  ensureInitializedSettings(paths);
  const cerebellum = new Cerebellum(paths);
  cerebellum.memory.ensureInitialized();

  const disabledGuard = () => ({
    ok: false,
    disabled: true,
    code: 'FLEET_DISABLED',
    status: 'disabled',
    error: 'Fleet 协同插件当前已在控制台关闭总开关（enabled=false）。请直接使用 Antigravity 原生能力处理，无需调用 fleet_* 工具。'
  });

  async function handleToolCall(name, args = {}, { onProgress = null } = {}) {
    switch (name) {
      case 'fleet_status': {
        const settings = cerebellum.settings;
        const [inventory, cdpStatus] = await Promise.all([
          collectFleetInventory({ settings, force: Boolean(args.forceRefresh) }),
          probeCdpStatus({ settings, home: paths.home }).catch(() => null)
        ]);
        const resident = cerebellum.memory.loadResidentBundle();
        const recentRuns = cerebellum.db.listRuns(5);
        return {
          ok: true,
          enabled: settings.enabled !== false,
          autoOrchestrate: settings.autoOrchestrate !== false,
          paths,
          inventory,
          roleRoutes: settings.roleRoutes,
          mixPolicy: settings.mixPolicy,
          modelHealth: cerebellum.db.getModelHealthMap(),
          pendingApprovals: cerebellum.db.listApprovals({ status: 'pending' }),
          powertoolsMod: getAgyPowertoolsModStatus({ homeDir: paths.home }),
          cdpStatus,
          multimodalSlots: {
            image: { mode: settings.multimodalSlots?.image?.mode || 'native', configured: Boolean(settings.multimodalSlots?.image?.endpoint) },
            video: { mode: settings.multimodalSlots?.video?.mode || 'native-ppt', configured: Boolean(settings.multimodalSlots?.video?.endpoint) }
          },
          memory: {
            nestDir: cerebellum.memory.nestDir,
            cacheDir: cerebellum.memory.cacheDir,
            residentBytes: resident.totalBytes
          },
          activeSessionSlots: cerebellum.db.listSessionSlots({ limit: 10 }),
          recentRuns
        };
      }
      case 'fleet_dispatch_task':
        if (cerebellum.settings.enabled === false) return disabledGuard();
        return cerebellum.dispatchTask({ ...args, onProgress });
      case 'fleet_run_dag':
        if (cerebellum.settings.enabled === false) return disabledGuard();
        return cerebellum.runDag({ ...args, onProgress });
      case 'fleet_parallel_review':
        if (cerebellum.settings.enabled === false) return disabledGuard();
        return cerebellum.parallelReview({ ...args, onProgress });
      case 'fleet_run_inspect': {
        const action = args.action || 'list';
        if (action === 'restore_checkpoint') {
          if (!args.cwd || !args.checkpointRef) {
            return { ok: false, error: 'cwd and checkpointRef are required' };
          }
          return restoreCheckpoint(args.cwd, args.checkpointRef);
        }
        if (action === 'wait_task') {
          if (!args.taskId) return { ok: false, error: 'taskId is required for wait_task' };
          return cerebellum.waitTask(args.taskId, { waitMs: args.waitMs });
        }
        if (action === 'cancel_task') {
          if (!args.taskId) return { ok: false, error: 'taskId is required for cancel_task' };
          return cerebellum.cancelTask(args.taskId);
        }
        if (action === 'inspect_diff') {
          if (!args.taskId) return { ok: false, error: 'taskId is required for inspect_diff' };
          return cerebellum.inspectTaskDiff(args.taskId, { file: args.file || '' });
        }
        if (action === 'merge_task') {
          if (!args.taskId) return { ok: false, error: 'taskId is required for merge_task' };
          return cerebellum.mergeTaskWorktree(args.taskId, { strategy: args.strategy || '' });
        }
        if (action === 'discard_task') {
          if (!args.taskId) return { ok: false, error: 'taskId is required for discard_task' };
          return cerebellum.discardTaskWorktree(args.taskId);
        }
        if (action === 'list_approvals') {
          return {
            ok: true,
            approvals: cerebellum.db.listApprovals({ status: 'pending', runId: args.runId || '', limit: args.limit || 50 })
          };
        }
        if (action === 'resolve_approval') {
          if (!args.approvalId) return { ok: false, error: 'approvalId is required for resolve_approval' };
          return cerebellum.db.resolveApproval(args.approvalId, {
            decision: args.decision || 'allow',
            by: 'brain_mcp'
          });
        }
        if (action === 'health_reset') {
          return cerebellum.db.resetModelHealth(args.target || '');
        }
        if (action === 'get' && args.runId) {
          return {
            ok: true,
            run: cerebellum.db.getRun(args.runId),
            tasks: cerebellum.db.listTasks(args.runId),
            notes: cerebellum.db.getNotes(args.runId),
            events: cerebellum.db.listEvents(args.runId, { limit: args.limit || 50 }),
            pendingApprovals: cerebellum.db.listApprovals({ status: 'pending', runId: args.runId })
          };
        }
        return {
          ok: true,
          runs: cerebellum.db.listRuns(args.limit || 15),
          pendingApprovals: cerebellum.db.listApprovals({ status: 'pending' })
        };
      }
      case 'fleet_blackboard': {
        if (args.action === 'put') {
          if (!args.key || args.content === undefined) {
            return { ok: false, error: 'key and content are required for put' };
          }
          const note = cerebellum.db.putNote({
            runId: args.runId,
            scope: args.scope || 'shared',
            key: args.key,
            author: args.author || 'brain',
            content: args.content
          });
          return { ok: true, note };
        }
        return { ok: true, notes: cerebellum.db.getNotes(args.runId, args.scope || '') };
      }
      case 'fleet_memory': {
        const mem = cerebellum.memory;
        switch (args.action) {
          case 'load_resident':
            return { ok: true, ...mem.loadResidentBundle() };
          case 'search':
            return { ok: true, results: mem.searchMemory(args.query || '', { scope: args.scope || 'all' }) };
          case 'write': {
            const res = mem.writeNote({
              scope: args.scope === 'all' ? 'agent' : (args.scope || 'agent'),
              topic: args.topic,
              title: args.title,
              description: args.description,
              content: args.content,
              append: Boolean(args.append)
            });
            const syncRes = await mem.syncMemory({ pullOnly: false });
            return { ...res, sync: syncRes };
          }
          case 'sync':
            return mem.syncMemory({ pullOnly: Boolean(args.pullOnly) });
          case 'check_layout':
            return mem.checkMemoryLayout();
          case 'mailbox_send':
            return mem.sendMailbox({ to: args.to || 'all', subject: args.subject || '', body: args.content || '' });
          case 'mailbox_read':
            return { ok: true, ...mem.readMailbox({ markSeen: Boolean(args.markSeen) }) };
          case 'distill_prompt':
            return { ok: true, ...mem.buildDistillPrompt() };
          default:
            return { ok: false, error: `Unknown memory action: ${args.action}` };
        }
      }
      case 'fleet_render_doc': {
        if (cerebellum.settings.enabled === false) return disabledGuard();
        if (args.action === 'multimodal_slot') {
          return executeMultimodalSlot({
            kind: args.slotKind || 'image',
            prompt: args.prompt || '',
            settings: cerebellum.settings
          });
        }
        if (!args.outDocx) {
          return { ok: false, error: 'outDocx is required for render_doc' };
        }
        return renderDocument({
          markdown: args.markdown || '',
          inputPath: args.inputPath || '',
          outDocx: args.outDocx,
          outPdf: args.outPdf || '',
          title: args.title || '',
          subtitle: args.subtitle || '',
          baseDir: args.baseDir || process.cwd(),
          settings: cerebellum.settings
        });
      }
      case 'fleet_ask_model': {
        if (cerebellum.settings.enabled === false) return disabledGuard();
        return cerebellum.askModel({ ...args, onProgress });
      }
      case 'fleet_route_config': {
        if (args.action === 'update') {
          const updated = patchSettings(args.patch || {}, paths);
          return { ok: true, settings: updated };
        }
        if (args.action === 'upsert_provider') {
          const normalized = normalizeCustomProvider(args.provider || {});
          const updated = upsertCustomProvider(normalized, paths);
          return { ok: true, provider: normalized, settings: updated };
        }
        if (args.action === 'delete_provider') {
          const updated = removeCustomProvider(args.providerId || '', paths);
          return { ok: true, settings: updated };
        }
        if (args.action === 'import_providers') {
          const list = parseImportedProviders(args.importText || '');
          let updated = cerebellum.settings;
          for (const item of list) {
            updated = upsertCustomProvider(item, paths);
          }
          return { ok: true, importedCount: list.length, importedIds: list.map((p) => p.id), settings: updated };
        }
        if (args.action === 'sync_powertools_providers') {
          const shared = loadSharedPowertoolsProviders({ home: paths.home });
          let updated = patchSettings({ sharePowertoolsProviders: true }, paths);
          for (const item of shared) {
            updated = upsertCustomProvider(item, paths);
          }
          return { ok: true, syncedCount: shared.length, syncedIds: shared.map((p) => p.id), settings: updated };
        }
        if (args.action === 'install_powertools_mod') {
          return installAgyPowertoolsMod({ fleetRoot: PLUGIN_ROOT, homeDir: paths.home });
        }
        if (args.action === 'uninstall_powertools_mod') {
          return uninstallAgyPowertoolsMod({ homeDir: paths.home });
        }
        if (args.action === 'test_provider') {
          const cfg = args.provider ? normalizeCustomProvider(args.provider) : findCustomProvider(args.providerId, cerebellum.settings);
          if (!cfg) return { ok: false, error: 'Provider not found' };
          return testCustomProvider(cfg);
        }
        if (args.action === 'reset_sessions') {
          return cerebellum.db.clearSessionSlots({
            affinityKey: args.affinityKey || '',
            provider: args.providerId || ''
          });
        }
        return { ok: true, settings: cerebellum.settings };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  function sendResponse(obj) {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'initialize') {
      sendResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      });
      return;
    }

    if (method === 'ping') {
      sendResponse({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const progressToken = params?._meta?.progressToken;
      const onProgress =
        progressToken !== undefined && progressToken !== null
          ? ({ progress = 0, total, message = '' } = {}) => {
              sendResponse({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress,
                  ...(Number.isFinite(total) ? { total } : {}),
                  ...(message ? { message } : {})
                }
              });
            }
          : null;

      try {
        const result = await handleToolCall(params?.name, params?.arguments || {}, { onProgress });
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: result?.ok === false
          }
        });
      } catch (err) {
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }],
            isError: true
          }
        });
      }
      return;
    }

    if (id !== undefined) {
      sendResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    }
  }

  return {
    tools: TOOLS,
    handleToolCall,
    dispatchMessage,
    close: () => cerebellum.close()
  };
}

function startStdio() {
  const server = createFleetMcpServer(process.env);
  let buf = '';

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        void server.dispatchMessage(parsed);
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      }
    }
  });

  const cleanup = () => {
    server.close();
    process.exit(0);
  };
  process.stdin.on('end', cleanup);
  process.once('SIGTERM', cleanup);
  process.once('SIGINT', cleanup);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
})();

if (isMain) {
  startStdio();
}
