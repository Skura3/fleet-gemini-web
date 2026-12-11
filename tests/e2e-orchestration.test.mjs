import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveBinary } from '../lib/binary-resolver.mjs';
import { Cerebellum } from '../lib/cerebellum.mjs';
import { renderDocument } from '../lib/multimodal-engine.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { ensureInitializedSettings, upsertCustomProvider } from '../lib/settings.mjs';
import { startStandaloneServer } from '../sidecars/console/main.mjs';

test('end-to-end DAG reuses worker session #0 across waves, expands to #1 only on concurrent wave, self-repairs verifyCmd, and falls back on stale session', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-e2e-mock-'));
  const workRepo = join(tmp, 'workspace');
  const recordedCalls = [];
  let mathFailOnce = true;
  let staleFailOnce = true;

  const mockWorker = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      const msgs = Array.isArray(json.messages) ? json.messages : [];
      const lastMsg = msgs[msgs.length - 1] || {};

      // Detect first user turn vs tool response turn
      if (lastMsg.role === 'tool') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `Completed tool work (${lastMsg.content})` } }]
        }));
        return;
      }

      const firstPromptText = typeof lastMsg.content === 'string' ? lastMsg.content : '';
      recordedCalls.push({
        model: json.model,
        messageCount: msgs.length,
        hasProjectHeader: firstPromptText.includes('[Fleet 协同项目'),
        hasResumeHeader: firstPromptText.includes('[Fleet 同会话续接任务'),
        promptSnippet: firstPromptText.slice(0, 160)
      });

      // Simulate upstream stale resume rejection once when requested
      if (staleFailOnce && firstPromptText.includes('FORCE_STALE_FAIL') && msgs.length > 2) {
        staleFailOnce = false;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'stale upstream session rejected' }));
        return;
      }

      const sendWrite = (path, content) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: `tc_${Date.now()}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path, content }) } }]
            }
          }]
        }));
      };

      if (firstPromptText.includes('Mechanical verification failed')) {
        sendWrite('math.mjs', 'export function add(a, b) { return a + b; }\n');
        return;
      }
      if (firstPromptText.includes('CREATE_MATH_MODULE')) {
        if (mathFailOnce) {
          mathFailOnce = false;
          sendWrite('math.mjs', 'export function add(a, b) { return a - b; }\n');
          return;
        }
        sendWrite('math.mjs', 'export function add(a, b) { return a + b; }\n');
        return;
      }
      if (firstPromptText.includes('CREATE_PART_A')) {
        sendWrite('part_a.mjs', 'export const A = 10;\n');
        return;
      }
      if (firstPromptText.includes('CREATE_PART_B')) {
        sendWrite('part_b.mjs', 'export const B = 20;\n');
        return;
      }
      if (firstPromptText.includes('CREATE_FINAL_SUMMARY')) {
        sendWrite('summary.txt', 'ALL_GOOD\n');
        return;
      }
      if (firstPromptText.includes('FORCE_STALE_FAIL')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'RECOVERED_FRESH_SESSION' } }] }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
    });
  });

  await new Promise((r) => mockWorker.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockWorker.address().port}/v1`;

  try {
    mkdirSync(workRepo, { recursive: true });
    execFileSync('git', ['-C', workRepo, 'init', '-b', 'main']);
    execFileSync('git', ['-C', workRepo, 'config', 'user.name', 'Fleet Test']);
    execFileSync('git', ['-C', workRepo, 'config', 'user.email', 'fleet@test.local']);
    writeFileSync(join(workRepo, 'package.json'), JSON.stringify({ name: 'e2e-sample', type: 'module' }, null, 2));
    writeFileSync(
      join(workRepo, 'verify-math.mjs'),
      "import { add } from './math.mjs';\nif (add(2, 3) !== 5) process.exit(1);\n",
      'utf8'
    );
    execFileSync('git', ['-C', workRepo, 'add', 'package.json', 'verify-math.mjs']);
    execFileSync('git', ['-C', workRepo, 'commit', '-m', 'init']);

    const paths = resolveFleetPaths({
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'plugin_data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'memory-nest')
    });
    ensureInitializedSettings(paths);
    upsertCustomProvider({
      id: 'mock_worker',
      name: 'Mock Worker Pool',
      protocol: 'openai',
      baseUrl,
      apiKey: 'sk-mock',
      defaultModel: 'mock-pro',
      models: ['mock-pro', 'mock-fast'],
      enabled: true
    }, paths);

    const cerebellum = new Cerebellum(paths);
    try {
      // Wave 1: impl (verifyCmd fails once and self-repairs on same slot #0)
      // Wave 2: partA + partB run CONCURRENTLY in worktrees -> expands to slot #0 and slot #1
      // Wave 3: final sequential task -> reuses idle slot #0 cleanly
      const dagRes = await cerebellum.runDag({
        goal: 'Multi-wave DAG with session reuse and bounded parallel expansion',
        contract: 'Write math.mjs, parallel part_a.mjs & part_b.mjs, and final summary.txt.',
        cwd: workRepo,
        maxConcurrency: 2,
        tasks: [
          {
            id: 'impl',
            title: 'Implement math.mjs',
            role: 'backend',
            target: 'mock_worker::mock-pro',
            permission: 'workspace-exec',
            prompt: 'CREATE_MATH_MODULE',
            verifyCmd: 'node verify-math.mjs'
          },
          {
            id: 'partA',
            title: 'Write part_a.mjs',
            role: 'scaffold',
            target: 'mock_worker::mock-fast',
            deps: ['impl'],
            permission: 'workspace-write',
            prompt: 'CREATE_PART_A'
          },
          {
            id: 'partB',
            title: 'Write part_b.mjs',
            role: 'scaffold',
            target: 'mock_worker::mock-fast',
            deps: ['impl'],
            permission: 'workspace-write',
            prompt: 'CREATE_PART_B'
          },
          {
            id: 'final',
            title: 'Write summary.txt',
            role: 'fast_edit',
            target: 'mock_worker::mock-fast',
            deps: ['partA', 'partB'],
            permission: 'workspace-write',
            prompt: 'CREATE_FINAL_SUMMARY'
          }
        ]
      });

      assert.equal(dagRes.ok, true, `DAG failed: ${JSON.stringify(dagRes, null, 2)}`);
      assert.equal(dagRes.tasks.length, 4);
      assert.ok(existsSync(join(workRepo, 'math.mjs')));
      assert.ok(existsSync(join(workRepo, 'part_a.mjs')));
      assert.ok(existsSync(join(workRepo, 'part_b.mjs')));
      assert.ok(existsSync(join(workRepo, 'summary.txt')));

      const implRes = dagRes.tasks.find((t) => t.taskId === 'impl');
      const parallelSlots = dagRes.tasks.filter((t) => t.taskId === 'partA' || t.taskId === 'partB').map((t) => t.sessionSlot).sort();
      const finalRes = dagRes.tasks.find((t) => t.taskId === 'final');

      assert.equal(implRes.sessionSlot, 0);
      assert.equal(implRes.sessionReused, false);
      assert.equal(implRes.repairAttempts, 1);
      assert.equal(implRes.verifyPassed, true);

      // Wave 2 concurrent tasks expand dynamically to [0, 1]
      assert.deepEqual(parallelSlots, [0, 1]);

      // Wave 3 sequential task reuses idle slot #0 with resumed history
      assert.equal(finalRes.sessionSlot, 0);
      assert.equal(finalRes.sessionReused, true);

      // Strict cap: total worker session slots stay at 2 for this project
      const slots = cerebellum.db.listSessionSlots();
      assert.equal(slots.length, 2);
      assert.ok(recordedCalls.some((c) => c.hasResumeHeader && c.messageCount > 2));

      // Fresh isolated session explicitly bypasses pool
      const freshRes = await cerebellum.dispatchTask({
        title: 'Blind audit',
        role: 'reviewer',
        target: 'mock_worker::mock-pro',
        cwd: workRepo,
        sessionMode: 'fresh',
        prompt: 'Audit silently'
      });
      assert.equal(freshRes.ok, true);
      assert.equal(freshRes.sessionSlot, null);
      assert.equal(cerebellum.db.listSessionSlots().length, 2);

      // Stale resume fallback test on slot 0
      const fallbackRes = await cerebellum.dispatchTask({
        title: 'Recover stale resume',
        role: 'backend',
        target: 'mock_worker::mock-pro',
        cwd: workRepo,
        prompt: 'FORCE_STALE_FAIL'
      });
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.text, 'RECOVERED_FRESH_SESSION');
      const fallbackEvents = cerebellum.db.listEvents(fallbackRes.runId).filter((e) => e.type === 'session_resume_fallback');
      assert.equal(fallbackEvents.length, 1);
    } finally {
      cerebellum.close();
    }
  } finally {
    await new Promise((r) => mockWorker.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('optional live Doubao CLI smoke test (runs only when FLEET_LIVE_DOUBAO_TEST=1)', { skip: process.env.FLEET_LIVE_DOUBAO_TEST !== '1' }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-live-doubao-'));
  try {
    const paths = resolveFleetPaths({ HOME: tmp, FLEET_DATA_DIR: join(tmp, 'data'), FLEET_MEMORY_NEST_DIR: join(tmp, 'nest') });
    ensureInitializedSettings(paths);
    const cerebellum = new Cerebellum(paths);
    try {
      const r1 = await cerebellum.dispatchTask({ title: 'Turn 1', role: 'fast_edit', target: 'doubao::seed-lite-7b', effort: 'low', cwd: tmp, prompt: 'Reply OK' });
      assert.equal(r1.ok, true);
      const r2 = await cerebellum.dispatchTask({ title: 'Turn 2', role: 'fast_edit', target: 'doubao::seed-lite-7b', effort: 'low', cwd: tmp, prompt: 'Reply OK2' });
      assert.equal(r2.ok, true);
      assert.equal(r2.sessionId, r1.sessionId);
      assert.equal(r2.sessionSlot, 0);
    } finally {
      cerebellum.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('local document engine renders valid .docx (with embedded PNG) and .pdf', async () => {
  const pyBin =
    process.platform === 'win32'
      ? (resolveBinary('python') || resolveBinary('python3'))
      : (resolveBinary('python3') || resolveBinary('python'));
  if (!pyBin) {
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'fleet-doc-'));
  try {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    writeFileSync(join(tmp, 'sample.png'), Buffer.from(pngBase64, 'base64'));

    const md = [
      '# 一级架构概述',
      '',
      '这是一个由 **Fleet** 排版引擎生成的 `DOCX` 与 `PDF` 实测文档。',
      '',
      '> 核心亮点：零第三方依赖生成 OOXML 并嵌入高清图片。',
      '',
      '| 模块 | 负责模型 | 状态 |',
      '|---|---|---|',
      '| 大脑规划 | Orchestrator Carbon | 就绪 |',
      '| 后端编码 | GLM 5.4 | 就绪 |',
      '',
      '```js',
      'console.log("Fleet Ready");',
      '```',
      '',
      '![示例架构图](sample.png)',
      ''
    ].join('\n');

    const outDocx = join(tmp, 'report.docx');
    const outPdf = join(tmp, 'report.pdf');
    const res = await renderDocument({
      markdown: md,
      outDocx,
      outPdf,
      title: 'Fleet 技术验证报告',
      subtitle: '大脑 · 小脑 · 手脚协同系统',
      baseDir: tmp
    });

    assert.equal(res.ok, true, `renderDocument failed: ${res.error}`);
    assert.ok(existsSync(outDocx));

    const listOut = execFileSync(pyBin, [
      '-c',
      'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print("\\n".join(z.namelist()))',
      outDocx
    ], { encoding: 'utf8' });
    assert.match(listOut, /word\/document\.xml/);
    assert.match(listOut, /word\/media\/image_1\.png/);

    const hasSoffice = Boolean(resolveBinary('soffice') || resolveBinary('libreoffice'));
    if (hasSoffice) {
      assert.equal(res.pdfRendered, true, 'Expected LibreOffice PDF conversion to succeed');
      assert.ok(existsSync(outPdf));
      const pdfMagic = readFileSync(outPdf).subarray(0, 5).toString('ascii');
      assert.equal(pdfMagic, '%PDF-');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('standalone console sidecar API serves overview, session pool reset, and routes cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-ui-'));
  try {
    const env = {
      ...process.env,
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest')
    };
    const srv = await startStandaloneServer({ port: 0, env });
    try {
      const ov = await fetch(`${srv.url}/api/overview`).then((r) => r.json());
      assert.equal(ov.ok, true);
      assert.equal(ov.settings.providers.codex.enabled, false);
      assert.equal(ov.settings.execution.sessionScope, 'project');
      assert.ok(Array.isArray(ov.sessions));
      assert.ok(ov.inventory.catalogs.doubao.length >= 15);

      const rst = await fetch(`${srv.url}/api/sessions/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }).then((r) => r.json());
      assert.equal(rst.ok, true);
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
