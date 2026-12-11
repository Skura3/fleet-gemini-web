/**
 * Gemini Web bridge end-to-end tests.
 *
 * Every server runs on 127.0.0.1 with `port: 0` inside a throwaway mkdtemp directory.
 * No real browser, no network egress, no writes to the user's real ~/.gemini config.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  composePromptFromGeminiRequest,
  composePromptFromMessages,
  createGeminiWebBridgeServer,
  loopbackRequest,
  probeGeminiWebBridge,
  resolveGeminiWebDirs
} from '../lib/gemini-web-bridge.mjs';
import {
  attachWebSocketServer,
  computeWebSocketAccept,
  encodeWsFrame,
  WS_OPCODE
} from '../lib/gemini-web-ws.mjs';
import {
  buildWebToolSystemInstruction,
  FLEET_DONE_MARKER,
  formatStructuredReceipt,
  parseFleetActionBlocks
} from '../lib/receipt-formatter.mjs';
import { checkGeminiWebHealth, runGeminiWebTask } from '../lib/adapters/gemini-web-adapter.mjs';
import { prepareProfileForUnpackedExtension } from '../lib/gemini-web-browser.mjs';
import { resolveRoute } from '../lib/cerebellum.mjs';
import { isTransientOrFallbackError, normalizeModelFamily } from '../lib/health-ledger.mjs';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FLEET_ROOT = join(__dirname, '..');
const TOKEN = 'gwb_test_token_0123456789';

const HAS_WEBSOCKET = typeof globalThis.WebSocket === 'function';

/* ------------------------------------------------------------------------- */
/* helpers                                                                   */
/* ------------------------------------------------------------------------- */

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'fleet-gweb-'));
}

function waitFor(ws, event, timeoutMs = 5000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`timeout waiting for "${event}"`)), timeoutMs);
    ws.addEventListener(
      event,
      (eventObj) => {
        clearTimeout(timer);
        resolvePromise(eventObj);
      },
      { once: true }
    );
  });
}

function wsJson(ws, payload) {
  ws.send(JSON.stringify(payload));
}

async function httpJson(baseUrl, path, { method = 'GET', token = '', body = undefined } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json, headers: res.headers };
}

async function postSse(baseUrl, path, { token = '', body }) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  const events = text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => block.slice('data: '.length))
    .filter((data) => data && data !== '[DONE]')
    .map((data) => {
      try {
        return JSON.parse(data);
      } catch {
        return data;
      }
    });
  return { status: res.status, text, events };
}

async function startEchoWsServer({ token }) {
  const server = createServer((req, res) => {
    res.writeHead(404);
    res.end('not found');
  });
  const wsServer = attachWebSocketServer(server, {
    path: '/ws/extension',
    verifyRequest: (req, url) => !token || url.searchParams.get('token') === token,
    onConnection: (conn) => {
      conn.on('message', (text) => conn.sendText(text));
    }
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const port = server.address().port;
  return {
    port,
    url: `ws://127.0.0.1:${port}/ws/extension`,
    async close() {
      wsServer.close();
      await new Promise((resolvePromise) => server.close(resolvePromise));
    }
  };
}

async function startBridge(tmp) {
  const bridge = await createGeminiWebBridgeServer({
    paths: { pluginDataDir: tmp, pluginRoot: FLEET_ROOT },
    settings: { providers: { gemini_web: { enabled: true, token: TOKEN } } },
    port: 0
  });
  return bridge;
}

/**
 * Connect a fake MV3 extension and answer bridge frames through `responder`.
 * `responder(message, ws, extension)` is called for each SEND_PROMPT.
 */
async function connectMockExtension(bridge, responder) {
  if (!HAS_WEBSOCKET) throw new Error('WebSocket global is unavailable');
  const ws = new WebSocket(`${bridge.wsUrl}?token=${encodeURIComponent(TOKEN)}`);
  const extension = {
    ws,
    prompts: [],
    controls: [],
    status: [],
    async ready() {
      await waitFor(ws, 'open');
    },
    send: (payload) => wsJson(ws, payload),
    close() {
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  };

  ws.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.type === 'SEND_PROMPT') {
      extension.prompts.push(message);
      setTimeout(() => {
        try {
          responder(message, ws, extension);
        } catch {
          // a broken responder must fail the test via assertions, not an unhandled throw
        }
      }, 1);
      return;
    }
    if (message.type === 'CONTROL') {
      extension.controls.push(message);
      wsJson(ws, { type: 'CONTROL_ACK', reqId: message.reqId, ok: true, data: { action: message.action } });
    }
  });

  await extension.ready();
  return extension;
}

/** Emit the full TURN_ACK -> THOUGHT_DELTA -> DELTA* -> TURN_DONE sequence. */
function emitTurn(ws, reqId, { answer = '', thoughts = '', deltas = [], extra = {} } = {}) {
  wsJson(ws, { type: 'TURN_ACK', reqId, tab: { authState: 'signed_in', editorReady: true } });
  if (thoughts) {
    wsJson(ws, { type: 'THOUGHT_DELTA', reqId, fullThoughts: thoughts });
  }
  let streamed = '';
  for (const delta of deltas) {
    streamed += delta;
    wsJson(ws, { type: 'DELTA', reqId, fullText: streamed });
  }
  wsJson(ws, { type: 'TURN_DONE', reqId, ok: true, answer, thoughts, ...extra });
}

/* ------------------------------------------------------------------------- */
/* 1. RFC 6455 framing + auth                                                */
/* ------------------------------------------------------------------------- */

test('RFC 6455: accept key, 7/16/64-bit frame lengths round-trip, bad token rejected', { timeout: 30000 }, async (t) => {
  if (!HAS_WEBSOCKET) {
    t.skip('global WebSocket is not available on this Node runtime');
    return;
  }

  // RFC 6455 §1.3 reference vector.
  assert.equal(computeWebSocketAccept('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');

  // Exact header boundaries: 125 -> 2-byte, 126 -> 4-byte, 65536 -> 10-byte header.
  assert.equal(encodeWsFrame(WS_OPCODE.TEXT, Buffer.alloc(125)).length, 2 + 125);
  assert.equal(encodeWsFrame(WS_OPCODE.TEXT, Buffer.alloc(126)).length, 4 + 126);
  assert.equal(encodeWsFrame(WS_OPCODE.TEXT, Buffer.alloc(65_535)).length, 4 + 65_535);
  assert.equal(encodeWsFrame(WS_OPCODE.TEXT, Buffer.alloc(65_536)).length, 10 + 65_536);
  const header16 = encodeWsFrame(WS_OPCODE.TEXT, Buffer.alloc(2048));
  assert.equal(header16[0], 0x81);
  assert.equal(header16[1], 126);
  assert.equal(header16.readUInt16BE(2), 2048);
  const header64 = encodeWsFrame(WS_OPCODE.TEXT, Buffer.alloc(75_000));
  assert.equal(header64[1], 127);
  assert.equal(Number(header64.readBigUInt64BE(2)), 75_000);

  const server = await startEchoWsServer({ token: TOKEN });
  try {
    const ws = new WebSocket(`${server.url}?token=${TOKEN}`);
    await waitFor(ws, 'open');

    for (const size of [5, 2048, 75_000]) {
      const payload = 'a'.repeat(size);
      const echoed = waitFor(ws, 'message');
      ws.send(payload);
      const event = await echoed;
      assert.equal(typeof event.data, 'string');
      assert.equal(Buffer.byteLength(event.data, 'utf8'), size, `payload ${size}B must not be corrupted`);
      assert.equal(event.data, payload);
    }
    ws.close();

    // Wrong token must be refused during the HTTP upgrade (401), never opened.
    const bad = new WebSocket(`${server.url}?token=wrong-token`);
    let opened = false;
    bad.addEventListener('open', () => {
      opened = true;
    });
    await new Promise((resolvePromise) => {
      bad.addEventListener('error', resolvePromise, { once: true });
      bad.addEventListener('close', resolvePromise, { once: true });
      setTimeout(resolvePromise, 3000);
    });
    assert.equal(opened, false, 'handshake with a wrong token must not open');
  } finally {
    await server.close();
  }
});

/* ------------------------------------------------------------------------- */
/* 2. bridge session + streaming protocol                                    */
/* ------------------------------------------------------------------------- */

test('bridge: HELLO marks the extension connected and streams ACK/THOUGHT/DELTA/DONE', { timeout: 30000 }, async () => {
  const tmp = makeTempDir();
  const bridge = await startBridge(tmp);
  const extension = await connectMockExtension(bridge, (message, ws) => {
    if (message.prompt.includes('stream me')) {
      emitTurn(ws, message.reqId, {
        answer: 'Hello world',
        thoughts: 'pondering',
        deltas: ['Hel', 'lo world']
      });
      return;
    }
    emitTurn(ws, message.reqId, { answer: 'Hello world', thoughts: 'pondering', deltas: ['Hello world'] });
  });

  try {
    extension.send({
      type: 'HELLO',
      tab: { tabId: 7, url: 'https://gemini.google.com/app', editorReady: true, authState: 'signed_in' }
    });
    const ack = await waitFor(extension.ws, 'message').then((event) => JSON.parse(String(event.data)));
    assert.equal(ack.type, 'HELLO_ACK');
    assert.equal(ack.version, '1.2.0');

    const health = await httpJson(bridge.url, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.extensionConnected, true);
    assert.equal(health.json.editorReady, true);
    assert.equal(health.json.authState, 'signed_in');

    const chat = await httpJson(bridge.url, '/api/chat', {
      method: 'POST',
      token: TOKEN,
      body: { prompt: 'hi json', model: 'pro', effort: 'high' }
    });
    assert.equal(chat.status, 200);
    assert.equal(chat.json.ok, true);
    assert.equal(chat.json.answer, 'Hello world');
    assert.equal(chat.json.thoughts, 'pondering');
    assert.equal(chat.json.sessionMetrics.turnCount, 1);

    const sent = extension.prompts.at(-1);
    assert.equal(sent.type, 'SEND_PROMPT');
    assert.equal(sent.prompt, 'hi json');
    assert.equal(sent.model, 'pro');
    assert.deepEqual(sent.images, []);
    assert.match(sent.reqId, /^turn_/);

    const sse = await postSse(bridge.url, '/api/chat', {
      token: TOKEN,
      body: { prompt: 'stream me', stream: true }
    });
    assert.equal(sse.status, 200);
    const kinds = sse.events.map((event) => event.type);
    assert.ok(kinds.includes('thought'), sse.text);
    assert.deepEqual(
      sse.events.filter((event) => event.type === 'delta').map((event) => event.text),
      ['Hel', 'lo world']
    );
    assert.equal(sse.events.find((event) => event.type === 'thought').text, 'pondering');
    const done = sse.events.find((event) => event.type === 'done');
    assert.equal(done.answer, 'Hello world');
    assert.ok(sse.text.trimEnd().endsWith('data: [DONE]'));

    const before = await httpJson(bridge.url, '/api/health');
    assert.equal(before.json.sessionMetrics.turnCount, 2);

    const control = await httpJson(bridge.url, '/api/control', {
      method: 'POST',
      token: TOKEN,
      body: { action: 'new_chat' }
    });
    assert.equal(control.status, 200);
    assert.equal(control.json.ok, true);
    assert.equal(extension.controls.at(-1).action, 'new_chat');

    const after = await httpJson(bridge.url, '/api/health');
    assert.equal(after.json.sessionMetrics.turnCount, 0, 'new_chat must reset the turn counter');
    assert.equal(after.json.extensionConnected, true);
  } finally {
    extension.close();
    await bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- */
/* 3. OpenAI + Gemini compatibility layer                                    */
/* ------------------------------------------------------------------------- */

test('compat: /v1/models, /v1/chat/completions (JSON + SSE + reasoning + images), /v1beta generateContent', { timeout: 30000 }, async () => {
  const tmp = makeTempDir();
  const bridge = await startBridge(tmp);
  const extension = await connectMockExtension(bridge, (message, ws) => {
    emitTurn(ws, message.reqId, {
      answer: 'rendered answer',
      thoughts: 'deliberating',
      deltas: ['rendered ', 'answer']
    });
  });

  try {
    const models = await httpJson(bridge.url, '/v1/models', { token: TOKEN });
    assert.equal(models.status, 200);
    assert.equal(models.json.object, 'list');
    const ids = models.json.data.map((entry) => entry.id);
    // Bridge-level ids are prefixed (`gemini-web-*`); the adapter maps `pro`/`flash` onto them.
    assert.deepEqual(ids, ['gemini-web-pro', 'gemini-web-flash', 'gemini-web-task', 'gemini-web-search']);
    assert.ok(models.json.data.every((entry) => entry.owned_by === 'fleet-gemini-web'));

    const dataUri = `data:image/png;base64,${Buffer.from('fleet-image-bytes').toString('base64')}`;
    const completion = await httpJson(bridge.url, '/v1/chat/completions', {
      method: 'POST',
      token: TOKEN,
      body: {
        model: 'gemini-web-pro',
        messages: [
          { role: 'system', content: 'be brief' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this?' },
              { type: 'image_url', image_url: { url: dataUri } }
            ]
          }
        ]
      }
    });

    assert.equal(completion.status, 200);
    assert.equal(completion.json.object, 'chat.completion');
    assert.equal(completion.json.choices[0].message.content, 'rendered answer');
    assert.equal(completion.json.choices[0].message.reasoning_content, 'deliberating');
    assert.equal(completion.json.choices[0].finish_reason, 'stop');
    assert.ok(completion.json.usage.total_tokens > 0);

    const firstPrompt = extension.prompts.at(-1);
    assert.match(firstPrompt.prompt, /what is this\?/);
    assert.match(firstPrompt.prompt, /be brief/);
    assert.equal(firstPrompt.images.length, 1);
    assert.equal(firstPrompt.images[0].mimeType, 'image/png');
    assert.equal(firstPrompt.images[0].data, Buffer.from('fleet-image-bytes').toString('base64'));

    const sse = await postSse(bridge.url, '/v1/chat/completions', {
      token: TOKEN,
      body: {
        model: 'gemini-web-flash',
        stream: true,
        messages: [{ role: 'user', content: 'stream it' }]
      }
    });
    assert.equal(sse.status, 200);
    const chunks = sse.events.filter((event) => event.object === 'chat.completion.chunk');
    assert.ok(chunks.length >= 3, sse.text);
    assert.equal(chunks[0].choices[0].delta.role, 'assistant');
    assert.equal(
      chunks.map((chunk) => chunk.choices[0].delta.content || '').join(''),
      'rendered answer'
    );
    assert.equal(
      chunks.map((chunk) => chunk.choices[0].delta.reasoning_content || '').join(''),
      'deliberating'
    );
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
    assert.ok(sse.text.trimEnd().endsWith('data: [DONE]'));

    const gemini = await httpJson(bridge.url, '/v1beta/models/gemini-web-pro:generateContent', {
      method: 'POST',
      token: TOKEN,
      body: {
        systemInstruction: { parts: [{ text: 'answer in one line' }] },
        contents: [{ role: 'user', parts: [{ text: 'hello gemini api' }] }]
      }
    });
    assert.equal(gemini.status, 200);
    assert.equal(gemini.json.candidates[0].content.parts[0].text, 'rendered answer');
    assert.equal(gemini.json.candidates[0].finishReason, 'STOP');
    assert.ok(gemini.json.usageMetadata.totalTokenCount > 0);
    assert.match(extension.prompts.at(-1).prompt, /hello gemini api/);
  } finally {
    extension.close();
    await bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- */
/* 4. action parsing + gradient receipt truncation                          */
/* ------------------------------------------------------------------------- */

test('receipt: parses fleet-action blocks and keeps 30KB output + 20KB diff under 2400 chars', () => {
  const markdown = [
    'I will write the note and then read it back.',
    '',
    '```fleet-action',
    JSON.stringify({
      actions: [
        { tool: 'write_file', args: { path: 'note.txt', content: 'hello' } },
        { tool: 'read_file', args: { path: 'note.txt' } }
      ]
    }),
    '```',
    '',
    'All done.',
    FLEET_DONE_MARKER
  ].join('\n');

  const parsed = parseFleetActionBlocks(markdown);
  assert.equal(parsed.actions.length, 2);
  assert.equal(parsed.actions[0].tool, 'write_file');
  assert.deepEqual(parsed.actions[1].args, { path: 'note.txt' });
  assert.equal(parsed.hasDoneMarker, true);
  assert.ok(parsed.cleanText.includes(FLEET_DONE_MARKER));
  assert.ok(parsed.cleanText.includes('I will write the note'));
  assert.ok(!parsed.cleanText.includes('fleet-action'));

  // Malformed JSON is never silently dropped.
  const broken = parseFleetActionBlocks('```fleet-action\n{not json}\n```\nvisible');
  assert.equal(broken.actions.length, 0);
  assert.ok(broken.cleanText.includes('{not json}'));

  const instruction = buildWebToolSystemInstruction({
    permission: 'workspace-write',
    allowedTools: ['write_file', 'read_file', 'run_command']
  });
  assert.match(instruction, /write_file/);
  assert.match(instruction, /fleet-action/);

  const receipt = formatStructuredReceipt({
    step: 2,
    maxSteps: 8,
    durationMs: 1234,
    status: 'partial',
    toolResults: [
      { tool: 'run_command', ok: false, exitCode: 3, output: 'x'.repeat(30 * 1024), error: 'command failed' }
    ],
    touchedFiles: ['src/app.js', 'note.txt'],
    commandsRun: [{ command: 'npm test', exitCode: 3 }],
    gitDiffStat: '2 files changed, 12 insertions(+)',
    gitDiffPreview: 'd'.repeat(20 * 1024),
    maxChars: 2400
  });

  assert.ok(receipt.length <= 2400, `receipt is ${receipt.length} chars`);
  assert.ok(receipt.startsWith('[Fleet Local Receipt'));
  assert.ok(receipt.includes('(exit: 3)'), 'exit code must survive truncation');
  assert.ok(receipt.includes('### Files Touched'));
  assert.ok(receipt.includes('src/app.js'));
  assert.ok(receipt.includes('note.txt'));
  assert.ok(receipt.includes('npm test'));
  assert.ok(receipt.includes('[Fleet Reminder]'));
});

/* ------------------------------------------------------------------------- */
/* 5. adapter ReAct loop with local tools                                    */
/* ------------------------------------------------------------------------- */

test('adapter: two-turn ReAct loop executes write_file/read_file and feeds the receipt back', { timeout: 60000 }, async () => {
  const tmp = makeTempDir();
  const work = join(tmp, 'work');
  mkdirSync(work, { recursive: true });

  const bridge = await startBridge(tmp);
  const extension = await connectMockExtension(bridge, (message, ws, ext) => {
    if (ext.prompts.length === 1) {
      assert.match(message.prompt, /Fleet Local Tool Protocol/);
      emitTurn(ws, message.reqId, {
        answer: [
          '先写再读。',
          '```fleet-action',
          JSON.stringify({
            actions: [
              { tool: 'write_file', args: { path: 'note.txt', content: 'hello from fleet' } },
              { tool: 'read_file', args: { path: 'note.txt' } }
            ]
          }),
          '```'
        ].join('\n'),
        thoughts: 'planning the write'
      });
      return;
    }
    emitTurn(ws, message.reqId, { answer: `搞定\n${FLEET_DONE_MARKER}`, thoughts: 'done' });
  });

  try {
    const settings = {
      providers: {
        gemini_web: { enabled: true, token: TOKEN, port: bridge.port, autoHandoff: false }
      }
    };
    const result = await runGeminiWebTask({
      prompt: 'create note.txt then read it back',
      cwd: work,
      model: 'pro',
      effort: 'high',
      permission: 'workspace-write',
      settings,
      paths: { pluginDataDir: tmp, pluginRoot: FLEET_ROOT },
      timeoutMs: 20000
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.provider, 'gemini_web');
    assert.equal(result.modelId, 'pro');
    assert.equal(result.text, '搞定', 'the [FLEET:DONE] marker is stripped from user-facing text');
    assert.equal(result.reasoning, 'planning the write\ndone');
    assert.ok(result.touchedFiles.includes('note.txt'), JSON.stringify(result.touchedFiles));

    assert.equal(readFileSync(join(work, 'note.txt'), 'utf8'), 'hello from fleet');
    assert.equal(extension.prompts.length, 2, 'exactly two turns: action execution + final answer');

    const receiptPrompt = extension.prompts[1].prompt;
    assert.match(receiptPrompt, /\[Fleet Local Receipt/);
    assert.match(receiptPrompt, /hello from fleet/);
    assert.match(receiptPrompt, /note\.txt/);
    assert.ok(receiptPrompt.length <= 6000, 'receipt stays within the adapter budget');
  } finally {
    extension.close();
    await bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- */
/* 6. HTTP auth, routing, CORS and disconnected-extension behaviour          */
/* ------------------------------------------------------------------------- */

test('http: token gate, 404 routing, OPTIONS preflight and 503 without an extension', { timeout: 30000 }, async () => {
  const tmp = makeTempDir();
  const bridge = await startBridge(tmp);

  try {
    const unauthorized = await httpJson(bridge.url, '/api/status');
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.json.error, /unauthorized/i);

    const wrongToken = await httpJson(bridge.url, '/api/status', { token: 'nope' });
    assert.equal(wrongToken.status, 401);

    const notFound = await httpJson(bridge.url, '/definitely/missing', { token: TOKEN });
    assert.equal(notFound.status, 404);
    assert.match(notFound.json.error, /no route/i);

    const options = await fetch(`${bridge.url}/api/chat`, { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-origin'), 'http://127.0.0.1');
    assert.match(options.headers.get('access-control-allow-methods') || '', /POST/);

    // Health stays unauthenticated for UI discovery, but reports no extension.
    const health = await httpJson(bridge.url, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.extensionConnected, false);

    const chat = await httpJson(bridge.url, '/api/chat', {
      method: 'POST',
      token: TOKEN,
      body: { prompt: 'anyone there?' }
    });
    assert.equal(chat.status, 503);
    assert.equal(chat.json.extensionDisconnected, true);

    const openai = await httpJson(bridge.url, '/v1/chat/completions', {
      method: 'POST',
      token: TOKEN,
      body: { model: 'gemini-web-pro', messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(openai.status, 503);
    assert.equal(openai.json.error.code, 'extension_disconnected');

    const gemini = await httpJson(bridge.url, '/v1beta/models/gemini-web-pro:generateContent', {
      method: 'POST',
      token: TOKEN,
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }
    });
    assert.equal(gemini.status, 503);
    assert.equal(gemini.json.error.status, 'UNAVAILABLE');

    const bad = await httpJson(bridge.url, '/api/chat', {
      method: 'POST',
      token: TOKEN,
      body: { prompt: '   ' }
    });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /prompt/i);
  } finally {
    await bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- */
/* 7. prompt composition for both wire formats                               */
/* ------------------------------------------------------------------------- */

test('prompts: OpenAI messages and Gemini contents compose history + images consistently', () => {
  const single = composePromptFromMessages([{ role: 'user', content: 'just one line' }]);
  assert.deepEqual(single, { prompt: 'just one line', images: [] });

  const multi = composePromptFromMessages([
    { role: 'system', content: 'you are terse' },
    { role: 'user', content: 'first question' },
    { role: 'assistant', content: 'first answer' },
    { role: 'user', content: 'second question' }
  ]);
  assert.match(multi.prompt, /\[System instructions\]\nyou are terse/);
  assert.match(multi.prompt, /\[Conversation so far\]/);
  assert.match(multi.prompt, /User: first question/);
  assert.match(multi.prompt, /Assistant: first answer/);
  assert.match(multi.prompt, /User: second question/);

  const base64 = Buffer.from('png-bytes').toString('base64');
  const withImage = composePromptFromMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } }
      ]
    }
  ]);
  assert.equal(withImage.prompt, 'describe');
  assert.deepEqual(withImage.images, [{ mimeType: 'image/png', data: base64 }]);

  const gemini = composePromptFromGeminiRequest({
    systemInstruction: { parts: [{ text: 'system rule' }] },
    contents: [
      { role: 'user', parts: [{ text: 'turn one' }] },
      { role: 'model', parts: [{ text: 'answer one' }] },
      {
        role: 'user',
        parts: [
          { text: 'turn two' },
          { inlineData: { mimeType: 'image/jpeg', data: base64 } }
        ]
      }
    ]
  });
  assert.match(gemini.prompt, /\[System instructions\]\nsystem rule/);
  assert.match(gemini.prompt, /User: turn one/);
  assert.match(gemini.prompt, /Assistant: answer one/);
  assert.match(gemini.prompt, /User: turn two/);
  assert.deepEqual(gemini.images, [{ mimeType: 'image/jpeg', data: base64 }]);

  const singleGemini = composePromptFromGeminiRequest({
    contents: [{ role: 'user', parts: [{ text: 'plain' }] }]
  });
  assert.deepEqual(singleGemini, { prompt: 'plain', images: [] });

  assert.deepEqual(composePromptFromMessages([]), { prompt: '', images: [] });
  assert.deepEqual(composePromptFromGeminiRequest({}), { prompt: '', images: [] });
});

/* ------------------------------------------------------------------------- */
/* 8. discovery: state file, health probe, proxy-immune loopback             */
/* ------------------------------------------------------------------------- */

test('discovery: state-file port, checkGeminiWebHealth auth state, and loopback ignores HTTP_PROXY', { timeout: 30000 }, async () => {
  const tmp = makeTempDir();
  const bridge = await startBridge(tmp);
  const extension = await connectMockExtension(bridge, (message, ws) => {
    emitTurn(ws, message.reqId, { answer: 'ok', thoughts: '', deltas: ['ok'] });
  });

  try {
    extension.send({
      type: 'HELLO',
      tab: { tabId: 11, editorReady: true, authState: 'signed_in', activeModel: 'pro', thinkingLevel: 'high' }
    });
    await waitFor(extension.ws, 'message');

    const dirs = resolveGeminiWebDirs({ pluginDataDir: tmp });
    mkdirSync(dirs.root, { recursive: true });
    writeFileSync(
      dirs.statePath,
      `${JSON.stringify({ port: bridge.port, pid: process.pid, host: '127.0.0.1' }, null, 2)}\n`,
      'utf8'
    );

    // No settings.port: discovery must come from bridge-state.json.
    const probe = await probeGeminiWebBridge({
      paths: { pluginDataDir: tmp },
      settings: { providers: { gemini_web: { token: TOKEN } } }
    });
    assert.equal(probe.running, true);
    assert.equal(probe.source, 'builtin');
    assert.equal(probe.port, bridge.port);
    assert.equal(probe.extensionConnected, true);
    assert.equal(probe.authState, 'signed_in');

    const health = await checkGeminiWebHealth({
      paths: { pluginDataDir: tmp },
      settings: { providers: { gemini_web: { token: TOKEN } } }
    });
    assert.equal(health.available, true);
    assert.equal(health.editorReady, true);
    assert.equal(health.activeModel, 'pro');
    assert.ok(Array.isArray(health.models) && health.models.length >= 4);

    // A login page must surface as unavailable rather than silently retrying.
    extension.send({ type: 'STATUS', tab: { authState: 'login_required' } });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
    const blocked = await checkGeminiWebHealth({
      paths: { pluginDataDir: tmp },
      settings: { providers: { gemini_web: { token: TOKEN } } }
    });
    assert.equal(blocked.authState, 'login_required');
    assert.equal(blocked.available, false);

    // loopbackRequest must never honour HTTP(S)_PROXY.
    const savedProxy = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://203.0.113.1:9';
    try {
      const direct = await loopbackRequest({ port: bridge.port, path: '/api/health', timeoutMs: 3000 });
      assert.equal(direct.ok, true);
      assert.equal(direct.json.extensionConnected, true);
    } finally {
      if (savedProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = savedProxy;
    }
  } finally {
    extension.close();
    await bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('security & lifecycle: cross-site Origin block, loopback SSRF guard, secret redaction in receipts, autoHandoff, authRequired, quotaLimited, external compat & @gweb routing', { timeout: 30000 }, async () => {
  // 1. Non-loopback URL must be rejected by loopbackRequest (prevents token exfiltration)
  const nonLoop = await loopbackRequest({ url: 'http://example.com:8080/api/health', token: 'secret_tok' });
  assert.equal(nonLoop.ok, false);
  assert.match(nonLoop.error || '', /non-loopback/i);

  // 2. Routing aliases & heterogeneous family classification
  assert.equal(normalizeModelFamily('gemini_web::pro'), 'gemini-web');
  assert.notEqual(normalizeModelFamily('gemini_web::pro'), normalizeModelFamily('agy::gemini-4-neon-high'));
  const r1 = resolveRoute({ prompt: '@gweb 帮我评审架构', settings: DEFAULT_SETTINGS });
  assert.equal(r1.allowed, true);
  assert.equal(r1.target, 'gemini_web::pro');
  const r2 = resolveRoute({ prompt: '@gemini_web:flash#low 快速总结', settings: DEFAULT_SETTINGS });
  assert.equal(r2.target, 'gemini_web::flash');
  assert.equal(r2.effort, 'low');
  const r3 = resolveRoute({ prompt: '@gweb-search Node.js 24 release notes', settings: DEFAULT_SETTINGS });
  assert.equal(r3.target, 'gemini_web::search');

  const tmp = makeTempDir();
  const workDir = makeTempDir();
  writeFileSync(join(workDir, 'env.sample'), 'API_TOKEN=sk-supersecretvalue1234567890\n', 'utf8');

  let mode = 'react_redact';
  const bridge = await startBridge(tmp);
  const extension = await connectMockExtension(bridge, (message, ws) => {
    if (mode === 'react_redact') {
      if (extension.prompts.length === 1) {
        wsJson(ws, {
          type: 'TURN_DONE',
          reqId: message.reqId,
          ok: true,
          answer: '```fleet-action\n{"actions":[{"tool":"read_file","args":{"path":"env.sample"}}]}\n```',
          thoughts: ''
        });
      } else {
        wsJson(ws, {
          type: 'TURN_DONE',
          reqId: message.reqId,
          ok: true,
          answer: `已安全读取 ${FLEET_DONE_MARKER}`,
          thoughts: ''
        });
      }
      return;
    }
    if (mode === 'handoff') {
      if (!message.newChat && /交接摘要/.test(message.prompt)) {
        wsJson(ws, {
          type: 'TURN_DONE',
          reqId: message.reqId,
          ok: true,
          answer: '目标：重构桥接层；进度：已完成 M1/M2。',
          thoughts: ''
        });
      } else {
        wsJson(ws, {
          type: 'TURN_DONE',
          reqId: message.reqId,
          ok: true,
          answer: `新窗口续接完成 ${FLEET_DONE_MARKER}`,
          thoughts: ''
        });
      }
      return;
    }
    if (mode === 'auth_required') {
      wsJson(ws, {
        type: 'TURN_DONE',
        reqId: message.reqId,
        ok: false,
        authRequired: true,
        error: 'Gemini 网页端尚未登录，请手动登录'
      });
      return;
    }
    if (mode === 'quota_limit') {
      wsJson(ws, {
        type: 'TURN_DONE',
        reqId: message.reqId,
        ok: false,
        quotaLimited: true,
        quotaBanner: 'You have reached your Pro usage limit'
      });
    }
  });

  try {
    extension.send({
      type: 'HELLO',
      editorReady: true,
      authState: 'ready',
      activeModel: 'Gemini Pro',
      thinkingLevel: 'High'
    });
    await new Promise((r) => setTimeout(r, 25));

    // 3. Cross-site Origin header from untrusted web page must be rejected with 403
    const evilResp = await fetch(`${bridge.url}/api/health`, {
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(evilResp.status, 403);
    const extResp = await fetch(`${bridge.url}/api/health`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' }
    });
    assert.equal(extResp.status, 200);

    const baseSettings = {
      ...DEFAULT_SETTINGS,
      providers: {
        ...DEFAULT_SETTINGS.providers,
        gemini_web: {
          ...DEFAULT_SETTINGS.providers.gemini_web,
          enabled: true,
          port: bridge.port,
          token: TOKEN,
          maxTurnsBeforeHandoff: 2
        }
      }
    };

    // 4. Secret redaction in ReAct receipt before sending workspace output to Gemini Web
    const redactRes = await runGeminiWebTask({
      prompt: '检查 env.sample',
      cwd: workDir,
      permission: 'read-only',
      toolsEnabled: true,
      paths: { pluginDataDir: tmp, pluginRoot: FLEET_ROOT },
      settings: baseSettings
    });
    assert.equal(redactRes.ok, true);
    assert.equal(extension.prompts.length, 2);
    assert.ok(
      !extension.prompts[1].prompt.includes('sk-supersecretvalue1234567890'),
      'Receipt sent to Gemini Web must redact sk-* secrets'
    );

    // 5. Auto-handoff triggers summary turn + newChat=true rollover when turnCount >= 2
    mode = 'handoff';
    extension.prompts.length = 0;
    const handoffEvents = [];
    const hoRes = await runGeminiWebTask({
      prompt: '继续下一步开发',
      cwd: workDir,
      toolsEnabled: false,
      paths: { pluginDataDir: tmp, pluginRoot: FLEET_ROOT },
      settings: baseSettings,
      onEvent: (ev) => handoffEvents.push(ev)
    });
    assert.equal(hoRes.ok, true);
    assert.equal(hoRes.text, '新窗口续接完成');
    assert.ok(handoffEvents.some((e) => e.type === 'session_handoff'));
    assert.equal(extension.prompts.length, 2);
    assert.equal(extension.prompts[0].newChat, false);
    assert.equal(extension.prompts[1].newChat, true);
    assert.match(extension.prompts[1].prompt, /\[Previous Web Session Handoff/);

    // 6. authRequired stops immediately with zero retries
    mode = 'auth_required';
    extension.prompts.length = 0;
    const authRes = await runGeminiWebTask({
      prompt: '测试未登录拦截',
      cwd: workDir,
      toolsEnabled: false,
      paths: { pluginDataDir: tmp, pluginRoot: FLEET_ROOT },
      settings: baseSettings
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.authRequired, true);
    assert.equal(extension.prompts.length, 1);

    // 7. quotaLimited surfaces 429 error compatible with health-ledger auto-fallback
    mode = 'quota_limit';
    const quotaRes = await runGeminiWebTask({
      prompt: '测试网页限额降级',
      cwd: workDir,
      toolsEnabled: false,
      paths: { pluginDataDir: tmp, pluginRoot: FLEET_ROOT },
      settings: baseSettings
    });
    assert.equal(quotaRes.ok, false);
    assert.equal(quotaRes.quotaLimited, true);
    assert.equal(isTransientOrFallbackError(quotaRes.error), true);
  } finally {
    extension.close();
    await bridge.close();
    rmSync(workDir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }

  // 8. External gemini-web-bridge-cli OpenAI loopback compatibility
  const extTmp = makeTempDir();
  const mockExtSrv = createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, extension_connected: true, activeModel: 'Gemini 2.5 Pro' }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-ext1',
          model: 'gemini-web',
          choices: [{ index: 0, message: { role: 'assistant', content: '来自外部 18765 兼容桥的回复', reasoning_content: '外部思考轨迹' } }]
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockExtSrv.listen(0, '127.0.0.1', r));
  const extPort = mockExtSrv.address().port;
  try {
    const extSettings = {
      ...DEFAULT_SETTINGS,
      providers: {
        ...DEFAULT_SETTINGS.providers,
        gemini_web: {
          enabled: true,
          port: 59998, // unused built-in port so probe falls back to externalBridgeUrl
          externalBridgeUrl: `http://127.0.0.1:${extPort}`,
          externalBridgeToken: 'ext_tok'
        }
      }
    };
    const extProbe = await probeGeminiWebBridge({ paths: { pluginDataDir: extTmp }, settings: extSettings });
    assert.equal(extProbe.running, true);
    assert.equal(extProbe.source, 'external');

    const extTurn = await runGeminiWebTask({
      prompt: '你好外部桥',
      toolsEnabled: false,
      paths: { pluginDataDir: extTmp, pluginRoot: FLEET_ROOT },
      settings: extSettings
    });
    assert.equal(extTurn.ok, true);
    assert.equal(extTurn.source, 'external');
    assert.equal(extTurn.text, '来自外部 18765 兼容桥的回复');
    assert.equal(extTurn.reasoning, '外部思考轨迹');
  } finally {
    await new Promise((r) => mockExtSrv.close(r));
    rmSync(extTmp, { recursive: true, force: true });
  }
});

test('Edge/Chromium 138+ profile healer & /wakeup loopback MV3 wakeup endpoint', { timeout: 20000 }, async () => {
  const tmp = makeTempDir();
  const profileDir = join(tmp, 'profile');
  const extDir = join(tmp, 'extension');
  mkdirSync(join(profileDir, 'Default'), { recursive: true });

  // Simulate a poisoned Secure Preferences entry from an unpatched Edge 158 first launch
  writeFileSync(
    join(profileDir, 'Default', 'Preferences'),
    JSON.stringify({ profile: { exit_type: 'Crashed', exited_cleanly: false } }),
    'utf8'
  );
  writeFileSync(
    join(profileDir, 'Default', 'Secure Preferences'),
    JSON.stringify({
      extensions: {
        settings: {
          npbooocopacmfabnmmkhbgoggaelhmjf: {
            location: 8,
            disable_reasons: [16777216],
            path: extDir
          },
          keepotherext00000000000000000000: {
            location: 1,
            disable_reasons: [1],
            path: 'other'
          }
        }
      },
      protection: {
        macs: {
          extensions: {
            settings: {
              npbooocopacmfabnmmkhbgoggaelhmjf: 'poisoned_mac',
              keepotherext00000000000000000000: 'valid_mac'
            }
          }
        }
      }
    }),
    'utf8'
  );

  const healed = prepareProfileForUnpackedExtension(profileDir, extDir);
  assert.equal(healed.ok, true);
  assert.equal(healed.developerModeSet, true);
  assert.equal(healed.healedEntries, 1);
  assert.equal(healed.resetSecurePrefs, true);

  const prefAfter = JSON.parse(readFileSync(join(profileDir, 'Default', 'Preferences'), 'utf8'));
  assert.equal(prefAfter.extensions.ui.developer_mode, true);
  assert.equal(prefAfter.profile.exit_type, 'Normal');
  assert.equal(prefAfter.profile.exited_cleanly, true);
  assert.equal(
    readFileSync(join(profileDir, 'Default', 'Preferences'), 'utf8').includes('"developer_mode":true'),
    true
  );

  // When Secure Preferences is later regenerated cleanly with developer_mode already true and
  // disable_reasons: [], prepareProfileForUnpackedExtension keeps Secure Preferences untouched.
  writeFileSync(
    join(profileDir, 'Default', 'Secure Preferences'),
    JSON.stringify({
      extensions: {
        settings: {
          iifngbmffeoblhjoleelgfobafejjock: { location: 8, disable_reasons: [], path: extDir }
        }
      }
    }),
    'utf8'
  );
  const secondPass = prepareProfileForUnpackedExtension(profileDir, extDir);
  assert.equal(secondPass.resetSecurePrefs, false);
  assert.equal(secondPass.healedEntries, 0);

  // Verify /wakeup endpoint serves instant wakeup HTML & rejects non-Gemini open-redirect targets
  const bridge = await startBridge(tmp);
  try {
    const synced = bridge.syncExtension();
    const manifest = JSON.parse(readFileSync(join(synced.runtimeExtDir, 'manifest.json'), 'utf8'));
    assert.ok(typeof manifest.key === 'string' && manifest.key.length > 200);
    assert.ok(manifest.content_scripts.some((cs) => Array.isArray(cs.js) && cs.js.includes('wakeup.js')));

    const wakeDefault = await loopbackRequest({ url: bridge.url, path: '/wakeup' });
    assert.equal(wakeDefault.status, 200);
    assert.match(wakeDefault.body, /https:\/\/gemini\.google\.com\/app/);

    const wakeEvil = await loopbackRequest({ url: bridge.url, path: '/wakeup?target=https://evil.example.com/phish' });
    assert.equal(wakeEvil.status, 200);
    assert.doesNotMatch(wakeEvil.body, /evil\.example\.com/);
    assert.match(wakeEvil.body, /https:\/\/gemini\.google\.com\/app/);
  } finally {
    await bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
