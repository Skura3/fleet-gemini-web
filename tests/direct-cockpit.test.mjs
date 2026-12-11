import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cerebellum } from '../lib/cerebellum.mjs';
import { extractConversationHandoff, runDirectCockpitTurn } from '../lib/direct-cockpit.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { ensureInitializedSettings, patchSettings, upsertCustomProvider } from '../lib/settings.mjs';
import { startStandaloneServer } from '../sidecars/console/main.mjs';

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

test('extractConversationHandoff strips host tags and direct cockpit runs even when settings.enabled is false', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-direct-'));
  const workRepo = join(tmp, 'my-project');
  const observedTurns = [];

  const mockSrv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = JSON.parse(body || '{}');
      const msgs = Array.isArray(json.messages) ? json.messages : [];
      const lastMsg = msgs[msgs.length - 1] || {};
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (lastMsg.role === 'tool') {
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Updated direct_out.txt using inherited context.' } }]
        }));
        return;
      }

      const content = String(lastMsg.content || '');
      observedTurns.push({
        msgCount: msgs.length,
        hasHandoff: content.includes('已从左侧 Antigravity 对话继承的上下文'),
        hasProjectHeader: content.includes('[Fleet 协同项目'),
        hasResumedHeader: content.includes('[Fleet 应急直连舱同会话续接'),
        content
      });

      if (content.includes('Write file now')) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'tc_direct_1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'direct_out.txt', content: 'continued-without-host-quota\n' })
                }
              }]
            }
          }]
        }));
        return;
      }

      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Follow-up acknowledged on same slot.' } }]
      }));
    });
  });

  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockSrv.address().port}/v1`;

  try {
    mkdirSync(workRepo, { recursive: true });
    git(workRepo, ['init', '-b', 'main']);
    git(workRepo, ['config', 'user.name', 'Tester']);
    git(workRepo, ['config', 'user.email', 'test@local']);
    writeFileSync(join(workRepo, 'README.md'), '# Project\n', 'utf8');
    git(workRepo, ['add', 'README.md']);
    git(workRepo, ['commit', '-m', 'init']);

    const convId = 'conv-direct-test-001';
    const logsDir = join(tmp, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n请帮我设计认证接口，先实现 auth 骨架\n</USER_REQUEST>\n<ADDITIONAL_METADATA>secret_ts</ADDITIONAL_METADATA><SYSTEM_MESSAGE>hidden_hook</SYSTEM_MESSAGE>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: '好的，已完成 README 规划，下一步即将生成 auth_helper 模块。'
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const env = {
      ...process.env,
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
    };
    const paths = resolveFleetPaths(env);
    ensureInitializedSettings(paths);
    patchSettings({ enabled: false }, paths);
    upsertCustomProvider({
      id: 'ext_mock',
      name: 'External Emergency API',
      protocol: 'openai',
      baseUrl,
      apiKey: 'sk-ext',
      defaultModel: 'ext-coder',
      models: ['ext-coder'],
      enabled: true
    }, paths);

    const handoff = extractConversationHandoff({
      paths,
      conversationId: convId,
      workspaceUri: `file://${workRepo}`
    });
    assert.equal(handoff.found, true);
    assert.equal(handoff.messageCount, 2);
    assert.equal(handoff.cwd, workRepo);
    assert.match(handoff.handoffText, /请帮我设计认证接口/);
    assert.match(handoff.handoffText, /即将生成 auth_helper 模块/);
    assert.equal(handoff.handoffText.includes('ADDITIONAL_METADATA'), false);
    assert.equal(handoff.handoffText.includes('hidden_hook'), false);

    // Direct cockpit strictly rejects agy:: and quota-protected codex::
    const cb = new Cerebellum(paths);
    cb.memory.ensureInitialized();
    try {
      const blockedAgy = await runDirectCockpitTurn({
        cerebellum: cb,
        prompt: 'Hi',
        target: 'agy::gemini-4-neon-high',
        cwd: workRepo,
        conversationId: convId
      });
      assert.equal(blockedAgy.ok, false);
      assert.equal(blockedAgy.blocked, true);

      const blockedCodex = await runDirectCockpitTurn({
        cerebellum: cb,
        prompt: 'Hi',
        target: 'codex::default',
        cwd: workRepo,
        conversationId: convId
      });
      assert.equal(blockedCodex.ok, false);
      assert.equal(blockedCodex.blocked, true);
    } finally {
      cb.close();
    }

    // End-to-end via console HTTP API routes even with settings.enabled === false
    const srv = await startStandaloneServer({ port: 0, env });
    try {
      const st1 = await fetch(`${srv.url}/api/direct/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: convId, workspaceUri: `file://${workRepo}` })
      }).then((r) => r.json());
      assert.equal(st1.ok, true);
      assert.equal(st1.handoff.found, true);
      assert.equal(st1.threadKey, `direct:conv:${convId}`);

      // Turn 1: injects handoff, acquires slot #0, creates file
      const send1 = await fetch(`${srv.url}/api/direct/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Write file now based on previous auth plan',
          target: 'ext_mock::ext-coder',
          cwd: workRepo,
          permission: 'workspace-write',
          conversationId: convId,
          inheritTranscript: true
        })
      }).then((r) => r.json());

      assert.equal(send1.ok, true, `send1 failed: ${send1.error}`);
      assert.equal(send1.handoffUsed, true);
      assert.equal(send1.turn.sessionSlot, 0);
      assert.equal(send1.turn.sessionReused, false);
      assert.equal(readFileSync(join(workRepo, 'direct_out.txt'), 'utf8'), 'continued-without-host-quota\n');
      assert.equal(observedTurns[0].hasHandoff, true);
      assert.equal(observedTurns[0].hasProjectHeader, true);

      // Turn 2: reuses slot #0 with prior history, does not duplicate handoff
      const send2 = await fetch(`${srv.url}/api/direct/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Verify next step',
          target: 'ext_mock::ext-coder',
          cwd: workRepo,
          permission: 'read-only',
          conversationId: convId,
          inheritTranscript: true
        })
      }).then((r) => r.json());

      assert.equal(send2.ok, true);
      assert.equal(send2.handoffUsed, false);
      assert.equal(send2.turn.sessionSlot, 0);
      assert.equal(send2.turn.sessionReused, true);
      assert.equal(send2.messages.length, 4);
      assert.equal(observedTurns[1].hasResumedHeader, true);
      assert.ok(observedTurns[1].msgCount > 2);

      // Handoff summary to L2 memory nest
      const handoffRes = await fetch(`${srv.url}/api/direct/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadKey: send2.threadKey, cwd: workRepo, conversationId: convId })
      }).then((r) => r.json());

      assert.equal(handoffRes.ok, true);
      assert.ok(handoffRes.writtenPaths.some((p) => p.includes('direct-handoff')));
      assert.ok(existsSync(join(paths.memoryNestDir, handoffRes.writtenPaths[0])));

      // Clear thread messages
      const clr = await fetch(`${srv.url}/api/direct/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadKey: send2.threadKey })
      }).then((r) => r.json());
      assert.equal(clr.ok, true);

      const st2 = await fetch(`${srv.url}/api/direct/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: convId, workspaceUri: `file://${workRepo}` })
      }).then((r) => r.json());
      assert.equal(st2.messages.length, 0);
      assert.equal(st2.handoff.found, true);
    } finally {
      await srv.close();
    }
  } finally {
    await new Promise((r) => mockSrv.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
