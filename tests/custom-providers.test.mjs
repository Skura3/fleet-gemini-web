import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  fetchRemoteModels,
  parseImportedProviders,
  runCustomApiTask,
  testCustomProvider
} from '../lib/adapters/custom-api-adapter.mjs';
import { resolveRoute } from '../lib/cerebellum.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { ensureInitializedSettings, upsertCustomProvider } from '../lib/settings.mjs';
import { createFleetMcpServer } from '../scripts/fleet-mcp.mjs';
import { startStandaloneServer } from '../sidecars/console/main.mjs';

test('supports OpenAI, Anthropic, and Gemini protocols including tool loops and model discovery', async () => {
  const work = mkdtempSync(join(tmpdir(), 'fleet-custom-'));
  let openaiStep = 0;
  let anthropicStep = 0;

  const mockServer = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (req.url === '/v1/models') {
        res.end(JSON.stringify({ data: [{ id: 'deepseek-ai/DeepSeek-V3' }, { id: 'Qwen/Qwen2.5-72B-Instruct' }] }));
        return;
      }

      if (req.url === '/v1/chat/completions') {
        if (json.messages?.some((m) => m.content?.includes('Reply with OK'))) {
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
          return;
        }
        openaiStep += 1;
        if (openaiStep === 1) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'oai.txt', content: 'hello-openai' }) } }]
              }
            }]
          }));
        } else {
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Created oai.txt' } }] }));
        }
        return;
      }

      if (req.url === '/v1/messages') {
        anthropicStep += 1;
        if (anthropicStep === 1) {
          res.end(JSON.stringify({
            content: [{ type: 'tool_use', id: 'tu_1', name: 'write_file', input: { path: 'claude.txt', content: 'hello-anthropic' } }]
          }));
        } else {
          res.end(JSON.stringify({ content: [{ type: 'text', text: 'Created claude.txt' }] }));
        }
        return;
      }

      if (req.url?.startsWith('/v1beta/models/')) {
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Gemini OK' }] } }]
        }));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Model discovery & connectivity probe
    const modelsRes = await fetchRemoteModels({ id: 'sf', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-test' });
    assert.equal(modelsRes.ok, true);
    assert.deepEqual(modelsRes.models, ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct']);

    const probeRes = await testCustomProvider({ id: 'sf', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-test', defaultModel: 'deepseek-ai/DeepSeek-V3' });
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.sample, 'OK');

    // 2. OpenAI tool loop
    const oaiRes = await runCustomApiTask({
      providerConfig: { id: 'sf', name: 'SiliconFlow', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-test', defaultModel: 'deepseek-ai/DeepSeek-V3' },
      prompt: 'Create oai.txt',
      cwd: work,
      permission: 'workspace-write'
    });
    assert.equal(oaiRes.ok, true);
    assert.equal(readFileSync(join(work, 'oai.txt'), 'utf8'), 'hello-openai');

    // 3. Anthropic tool loop
    const antRes = await runCustomApiTask({
      providerConfig: { id: 'relay', name: 'Claude Relay', protocol: 'anthropic', baseUrl, apiKey: 'sk-ant', defaultModel: 'claude-sonnet-4-5' },
      prompt: 'Create claude.txt',
      cwd: work,
      permission: 'workspace-write'
    });
    assert.equal(antRes.ok, true);
    assert.equal(readFileSync(join(work, 'claude.txt'), 'utf8'), 'hello-anthropic');

    // 4. Gemini ask
    const gemRes = await runCustomApiTask({
      providerConfig: { id: 'gem', name: 'Gemini API', protocol: 'gemini', baseUrl: `${baseUrl}/v1beta`, apiKey: 'AIzaTest', defaultModel: 'gemini-2.5-pro' },
      prompt: 'Hi',
      cwd: work,
      toolsEnabled: false
    });
    assert.equal(gemRes.ok, true);
    assert.equal(gemRes.text, 'Gemini OK');
  } finally {
    await new Promise((r) => mockServer.close(r));
    rmSync(work, { recursive: true, force: true });
  }
});

test('parses CC-Switch JSON and .env imports, resolves @custom:org/model routes, and serves console provider APIs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-cc-'));
  try {
    const ccJson = JSON.stringify({
      name: 'My Claude Relay',
      settingsConfig: {
        env: {
          ANTHROPIC_BASE_URL: 'https://relay.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-cc-switch-123',
          ANTHROPIC_MODEL: 'claude-sonnet-4-5-20250929'
        }
      }
    });
    const parsedCc = parseImportedProviders(ccJson);
    assert.equal(parsedCc.length, 1);
    assert.equal(parsedCc[0].protocol, 'anthropic');
    assert.equal(parsedCc[0].apiKey, 'sk-cc-switch-123');

    const envText = 'DEEPSEEK_API_KEY=sk-ds-999\nOPENAI_BASE_URL=https://api.siliconflow.cn/v1\nOPENAI_API_KEY=sk-sf-888\nOPENAI_MODEL=deepseek-ai/DeepSeek-V3\n';
    const parsedEnv = parseImportedProviders(envText);
    assert.equal(parsedEnv.length, 2);

    const paths = resolveFleetPaths({ HOME: tmp, FLEET_DATA_DIR: join(tmp, 'data'), FLEET_MEMORY_NEST_DIR: join(tmp, 'nest') });
    ensureInitializedSettings(paths);
    const updated = upsertCustomProvider({
      id: 'siliconflow',
      name: '硅基流动',
      protocol: 'openai',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-sf',
      defaultModel: 'deepseek-ai/DeepSeek-V3',
      models: ['deepseek-ai/DeepSeek-V3'],
      enabled: true
    }, paths);

    const route1 = resolveRoute({ prompt: '@siliconflow:deepseek-ai/DeepSeek-V3 review code', settings: updated });
    assert.equal(route1.allowed, true);
    assert.equal(route1.target, 'siliconflow::deepseek-ai/DeepSeek-V3');
    assert.equal(route1.cleanedPrompt, 'review code');

    const route2 = resolveRoute({ prompt: '@siliconflow explain this', settings: updated });
    assert.equal(route2.allowed, true);
    assert.equal(route2.target, 'siliconflow::deepseek-ai/DeepSeek-V3');

    // Test MCP tool registration includes fleet_ask_model
    const mcp = createFleetMcpServer({ HOME: tmp, FLEET_DATA_DIR: join(tmp, 'mcpdata'), FLEET_MEMORY_NEST_DIR: join(tmp, 'mcpnest') });
    try {
      assert.ok(mcp.tools.some((t) => t.name === 'fleet_ask_model'));
      const impRes = await mcp.handleToolCall('fleet_route_config', { action: 'import_providers', importText: ccJson });
      assert.equal(impRes.ok, true);
      assert.equal(impRes.importedCount, 1);
    } finally {
      mcp.close();
    }

    // Test Console HTTP API endpoints
    const srv = await startStandaloneServer({
      port: 0,
      env: { ...process.env, HOME: tmp, FLEET_DATA_DIR: join(tmp, 'uidata'), FLEET_MEMORY_NEST_DIR: join(tmp, 'uinest') }
    });
    try {
      const presetsRes = await fetch(`${srv.url}/api/providers/presets`).then((r) => r.json());
      assert.equal(presetsRes.ok, true);
      assert.ok(presetsRes.presets.length >= 10);

      const upsertRes = await fetch(`${srv.url}/api/providers/upsert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: { id: 'deepseek', name: 'DeepSeek 官方', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-ds-ui', defaultModel: 'deepseek-chat' } })
      }).then((r) => r.json());
      assert.equal(upsertRes.ok, true);
      assert.equal(upsertRes.settings.providers.deepseek.apiKey, 'sk-ds-ui');
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('passes reasoning_effort on custom OpenAI API and falls back cleanly on HTTP 400 rejection', async () => {
  const work = mkdtempSync(join(tmpdir(), 'fleet-effort-'));
  const observedEfforts = [];
  let rejectWithEffort = false;
  let attempts = 0;

  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      attempts += 1;
      const json = body ? JSON.parse(body) : {};
      observedEfforts.push(json.reasoning_effort ?? null);

      if (rejectWithEffort && 'reasoning_effort' in json) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'EFFORT_OK' } }] }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;
  try {
    const res1 = await runCustomApiTask({
      providerConfig: { id: 'oai', name: 'OpenAI Test', protocol: 'openai', baseUrl, apiKey: 'sk-test', defaultModel: 'o3-mini' },
      prompt: 'Solve carefully',
      effort: 'high',
      cwd: work,
      toolsEnabled: false
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.effort, 'high');
    assert.equal(observedEfforts[0], 'high');

    rejectWithEffort = true;
    attempts = 0;
    const res2 = await runCustomApiTask({
      providerConfig: { id: 'oai', name: 'OpenAI Test', protocol: 'openai', baseUrl, apiKey: 'sk-test', defaultModel: 'gpt-4o' },
      prompt: 'Say hi',
      effort: 'max',
      cwd: work,
      toolsEnabled: false
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.text, 'EFFORT_OK');
    assert.equal(attempts, 2);
  } finally {
    await new Promise((r) => srv.close(r));
    rmSync(work, { recursive: true, force: true });
  }
});
