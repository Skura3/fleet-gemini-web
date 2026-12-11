import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compactToolMessages } from '../lib/adapters/custom-api-adapter.mjs';
import { Cerebellum } from '../lib/cerebellum.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { installAgyPowertoolsMod, uninstallAgyPowertoolsMod } from '../lib/powertools-companion.mjs';
import { ensureInitializedSettings, patchSettings, upsertCustomProvider } from '../lib/settings.mjs';
import { runHook } from '../scripts/fleet-hook.mjs';
import { createFleetMcpServer } from '../scripts/fleet-mcp.mjs';
import { createConsoleBackend } from '../sidecars/console/main.mjs';

test('P1+P2: 429 cooldown auto-fallback, quorum early-stop blind review, and MCP notifications/progress', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-p1p2-'));
  let slowAborted = false;

  const mockGateway = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      const model = payload.model;

      if (model === 'flaky-primary') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '429 rate_limit exceeded, Retry-After: 180' }));
        return;
      }

      if (model === 'slow-tail') {
        const timer = setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'SLOW_OK' } }] }));
        }, 15_000);
        req.on('close', () => {
          clearTimeout(timer);
          slowAborted = true;
        });
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                reasoning_content: 'internal chain of thought that stays compact by default',
                content: `REVIEW_OK_FROM_${model}`
              }
            }
          ]
        })
      );
    });
  });

  await new Promise((r) => mockGateway.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockGateway.address().port}/v1`;

  try {
    const paths = resolveFleetPaths({
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
    });
    ensureInitializedSettings(paths);
    upsertCustomProvider(
      {
        id: 'gw',
        name: 'Test Gateway',
        protocol: 'openai',
        baseUrl,
        apiKey: 'sk-super-secret-token-123456',
        defaultModel: 'flaky-primary',
        models: ['flaky-primary', 'healthy-backup', 'fast-reviewer-2', 'slow-tail'],
        enabled: true
      },
      paths
    );
    patchSettings(
      {
        roleRoutes: {
          backend: {
            target: 'gw::flaky-primary',
            effort: 'high',
            fallbacks: ['gw::healthy-backup']
          }
        }
      },
      paths
    );

    const mcp = createFleetMcpServer(paths);
    try {
      // 1. Primary hits 429 -> recorded in health ledger as cooling down -> auto-falls back to gw::healthy-backup
      const askRes = await mcp.handleToolCall('fleet_ask_model', {
        role: 'backend',
        prompt: 'Check architecture'
      });
      assert.equal(askRes.ok, true);
      assert.equal(askRes.target, 'gw::healthy-backup');
      assert.equal(askRes.fallbackFrom, 'gw::flaky-primary');
      assert.equal(askRes.text, 'REVIEW_OK_FROM_healthy-backup');
      // Reasoning folded by default
      assert.equal(askRes.reasoning, undefined);
      assert.ok(askRes.reasoningChars > 10);

      // Hook reports cooling-down model to Brain
      const hookOut = await runHook('PreInvocation', { conversationId: 'conv_cool_1' }, {
        HOME: tmp,
        FLEET_DATA_DIR: join(tmp, 'data'),
        FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
      });
      const sysMsg = hookOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      assert.match(sysMsg, /Cooling-down Targets.*gw::flaky-primary/);

      // 2. Quorum early-stopping blind review (quorum: 2 out of 3 aborts slow-tail immediately!)
      const progressEvents = [];
      const t0 = Date.now();
      const reviewRes = await mcp.handleToolCall(
        'fleet_parallel_review',
        {
          prompt: 'Audit concurrency edge cases',
          targets: ['gw::healthy-backup', 'gw::fast-reviewer-2', 'gw::slow-tail'],
          quorum: 2,
          timeoutMs: 20_000
        },
        {
          onProgress: (evt) => progressEvents.push(evt)
        }
      );
      const elapsed = Date.now() - t0;
      assert.equal(reviewRes.ok, true);
      assert.equal(reviewRes.quorum, 2);
      assert.equal(reviewRes.quorumReached, true);
      assert.equal(reviewRes.succeededCount, 2);
      assert.ok(elapsed < 4000, `Expected quorum early-stop under 4s, took ${elapsed}ms`);
      assert.ok(progressEvents.length >= 2);
      const slowItem = reviewRes.results.find((r) => r.target === 'gw::slow-tail');
      assert.equal(slowItem.skipped, 'quorum_reached');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(slowAborted, true);
    } finally {
      mcp.close();
    }
  } finally {
    await new Promise((r) => mockGateway.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1: OpenAI Responses (/v1/responses) tool loop, stale output compaction, and interactive SQLite approval gate', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-resp-approval-'));
  const workDir = join(tmp, 'proj');
  mkdirSync(workDir, { recursive: true });

  // Unit check for compactToolMessages on openai-responses
  const bigMsgs = Array.from({ length: 10 }, (_, i) => ({
    type: 'function_call_output',
    call_id: `c_${i}`,
    output: 'X'.repeat(15_000)
  }));
  const compacted = compactToolMessages('openai-responses', bigMsgs, { maxTotalChars: 50_000, keepRecent: 4, maxStaleChars: 300 });
  assert.equal(compacted, 6);
  assert.ok(bigMsgs[0].output.length < 400);
  assert.equal(bigMsgs[9].output.length, 15_000);

  const mockResponsesSrv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      assert.equal(req.url, '/v1/responses');
      const payload = JSON.parse(body || '{}');
      const items = Array.isArray(payload.input) ? payload.input : [];
      const last = items[items.length - 1] || {};

      if (last.type === 'function_call_output') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: `FINAL_AFTER_APPROVAL: ${last.output.trim()}` }]
              }
            ]
          })
        );
        return;
      }

      // First turn requests a high-risk command (`git push --dry-run` triggers `git-push` ask policy!)
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          output: [
            {
              type: 'function_call',
              call_id: 'call_high_risk_1',
              name: 'run_command',
              arguments: JSON.stringify({ command: 'echo APPROVED_PUSH && git push --help' })
            }
          ]
        })
      );
    });
  });

  await new Promise((r) => mockResponsesSrv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockResponsesSrv.address().port}/v1`;

  try {
    const paths = resolveFleetPaths({
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
    });
    ensureInitializedSettings(paths);
    upsertCustomProvider(
      {
        id: 'resp_prov',
        name: 'Responses Provider',
        protocol: 'openai-responses',
        baseUrl,
        apiKey: 'sk-resp-key-999999',
        defaultModel: 'gpt-5-mini',
        models: ['gpt-5-mini'],
        enabled: true
      },
      paths
    );

    const cerebellum = new Cerebellum(paths);
    const consoleBackend = createConsoleBackend(paths);
    try {
      // Launch with short waitMs -> pauses cleanly on `waiting_approval`!
      const initial = await cerebellum.dispatchTask({
        title: 'Run gated command via Responses API',
        target: 'resp_prov::gpt-5-mini',
        cwd: workDir,
        permission: 'workspace-exec',
        prompt: 'Trigger gated command',
        waitMs: 5000
      });

      assert.equal(initial.status, 'waiting_approval');
      assert.equal(initial.pendingApprovals.length, 1);
      const approvalId = initial.pendingApprovals[0].id;

      // Console UI resolves the approval across separate SQLite connection!
      const overview = await consoleBackend.handleApi('/api/overview');
      assert.equal(overview.pendingApprovals.length, 1);
      const resolveRes = await consoleBackend.handleApi('/api/approvals/resolve', {
        approvalId,
        decision: 'allow'
      });
      assert.equal(resolveRes.ok, true);

      // Resume waiting for completion
      const settled = await cerebellum.waitTask(initial.taskId, { waitMs: 15_000 });
      assert.equal(settled.ok, true);
      assert.equal(settled.status, 'completed');
      assert.match(settled.text, /FINAL_AFTER_APPROVAL/);
      assert.ok(existsSync(cerebellum.auditFilePath));
    } finally {
      consoleBackend.close();
      cerebellum.close();
    }
  } finally {
    await new Promise((r) => mockResponsesSrv.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2+P3: Worktree pending_review -> inspect_diff -> in-place rework -> 3-way patch merge (no merge commit) & Powertools Companion Mod probe', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-wt3way-'));
  const repo = join(tmp, 'repo');
  mkdirSync(repo, { recursive: true });

  execFileSync('git', ['-C', repo, 'init', '-b', 'main']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Tester']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'tester@local']);
  writeFileSync(join(repo, 'app.js'), 'export const VERSION = 1;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'app.js']);
  execFileSync('git', ['-C', repo, 'commit', '-m', 'initial commit']);
  const initialHead = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const mockCoder = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      const msgs = payload.messages || [];
      const last = msgs[msgs.length - 1] || {};
      if (last.role === 'tool') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'DONE_EDIT' } }] }));
        return;
      }
      const txt = String(last.content || '');
      const callWrite = (file, content) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: { name: 'write_file', arguments: JSON.stringify({ path: file, content }) }
                    }
                  ]
                }
              }
            ]
          })
        );
      };

      if (txt.includes('STEP_REWORK')) {
        callWrite('feature.js', 'export const FEATURE = "v2-refined";\n');
        return;
      }
      callWrite('feature.js', 'export const FEATURE = "v1-draft";\n');
    });
  });

  await new Promise((r) => mockCoder.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockCoder.address().port}/v1`;

  try {
    const paths = resolveFleetPaths({
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
    });
    ensureInitializedSettings(paths);
    upsertCustomProvider(
      {
        id: 'coder',
        name: 'Coder API',
        protocol: 'openai',
        baseUrl,
        apiKey: 'sk-coder-123456',
        defaultModel: 'code-1',
        models: ['code-1'],
        enabled: true
      },
      paths
    );

    const cerebellum = new Cerebellum(paths);
    try {
      // 1. Dispatch in isolated worktree with `reviewBeforeMerge: true`
      const draftRes = await cerebellum.dispatchTask({
        title: 'Draft feature in worktree',
        target: 'coder::code-1',
        cwd: repo,
        isolation: 'worktree',
        reviewBeforeMerge: true,
        prompt: 'STEP_DRAFT'
      });

      assert.equal(draftRes.ok, true);
      assert.equal(draftRes.status, 'pending_review');
      assert.equal(draftRes.worktreeState, 'active');
      // Main workspace is still clean before approval/merge!
      assert.equal(existsSync(join(repo, 'feature.js')), false);

      // 2. Inspect unified diff (includes untracked feature.js!)
      const diff1 = cerebellum.inspectTaskDiff(draftRes.taskId);
      assert.equal(diff1.ok, true);
      assert.match(diff1.diffPreview, /v1-draft/);

      // 3. Rework inside the SAME worktree using reworkTaskId
      const reworkRes = await cerebellum.dispatchTask({
        title: 'Refine feature in same worktree',
        target: 'coder::code-1',
        cwd: repo,
        isolation: 'worktree',
        reworkTaskId: draftRes.taskId,
        reviewBeforeMerge: true,
        prompt: 'STEP_REWORK'
      });
      assert.equal(reworkRes.ok, true);
      assert.equal(reworkRes.worktreePath, draftRes.worktreePath);

      const diff2 = cerebellum.inspectTaskDiff(reworkRes.taskId);
      assert.match(diff2.diffPreview, /v2-refined/);

      // 4. Merge via 3-way patch (`apply`) -> applies cleanly to main working tree WITHOUT creating a merge commit!
      const mergeRes = cerebellum.mergeTaskWorktree(reworkRes.taskId, { strategy: 'apply' });
      assert.equal(mergeRes.ok, true);
      assert.equal(mergeRes.merged, true);
      assert.equal(readFileSync(join(repo, 'feature.js'), 'utf8'), 'export const FEATURE = "v2-refined";\n');
      const headAfterApply = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      assert.equal(headAfterApply, initialHead, 'git apply --3way must not pollute main branch commit history');
      assert.equal(existsSync(reworkRes.worktreePath), false, 'temporary worktree cleaned up after merge');

      // 5. P3: Install Agy Powertools Companion Mod into isolated HOME and execute `probe`
      const installMod = installAgyPowertoolsMod({ homeDir: tmp });
      assert.equal(installMod.ok, true);
      assert.ok(existsSync(join(installMod.modDir, 'subagent-adapter.json')));

      const probeStdout = execFileSync(process.execPath, ['--no-warnings', installMod.entryPath, 'probe'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: tmp,
          USERPROFILE: tmp,
          FLEET_DATA_DIR: join(tmp, 'data'),
          FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
        }
      });
      const probeJson = JSON.parse(probeStdout.trim());
      assert.equal(probeJson.available, true);
      assert.ok(probeJson.models.length >= 19, `Expected >= 19 models in companion probe, got ${probeJson.models.length}`);
      assert.ok(probeJson.models.some((m) => m.model === 'coder/code-1'));
      assert.ok(probeJson.models.every((m) => !m.model.includes('::') && !m.displayName.includes('·')));

      const uninst = uninstallAgyPowertoolsMod({ homeDir: tmp });
      assert.equal(uninst.removed, true);
    } finally {
      cerebellum.close();
    }
  } finally {
    await new Promise((r) => mockCoder.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
