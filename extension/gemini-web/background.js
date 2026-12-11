/**
 * Fleet Gemini Web Bridge - MV3 background service worker.
 * Buildless, zero external dependencies. Bridges the Gemini Web tab and the
 * local Fleet daemon over a loopback WebSocket (ws://127.0.0.1:<port>/ws/extension).
 */
'use strict';

importScripts('bootstrap.js');

const VERSION = '1.2.0';
const PING_INTERVAL_MS = 20000;
const KEEPALIVE_ALARM = 'fleet-gweb-keepalive';
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 8000;
const GEMINI_APP_URL = 'https://gemini.google.com/app';
const GEMINI_TAB_PATTERNS = ['https://gemini.google.com/*', 'https://*.gemini.google.com/*'];

let ws = null;
let wsConnecting = false;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer = null;
let pingTimer = null;
let helloTimer = null;
let config = null;
let clientId = '';
let geminiTabId = null;
let lastStatus = null;
let selectorsCache = null;
let activeTurnWatchdog = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout:' + label)), ms))
  ]);
}

/* ---------------- selectors (decoupled JSON, hot-updatable) ---------------- */

async function getSelectors() {
  if (selectorsCache) return selectorsCache;
  const res = await fetch(chrome.runtime.getURL('selectors.json'));
  selectorsCache = await res.json();
  return selectorsCache;
}

/* ---------------- config & identity ---------------- */

async function loadConfig() {
  const boot = (typeof self !== 'undefined' && self.FLEET_GWEB_BOOTSTRAP) || {};
  let stored = {};
  try {
    const got = await chrome.storage.local.get(['fleetGwebBootstrap', 'fleetGwebClientId']);
    stored = got.fleetGwebBootstrap || {};
    clientId = got.fleetGwebClientId || '';
  } catch (_) { /* storage unavailable */ }
  if (!clientId) {
    clientId = 'gweb-' + (typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : Date.now() + '-' + Math.random().toString(16).slice(2));
    try { await chrome.storage.local.set({ fleetGwebClientId: clientId }); } catch (_) { /* ignore */ }
  }
  const pick = (key, fallback) => {
    const v = boot[key];
    if (v !== undefined && v !== null && v !== '') return v;
    const s = stored[key];
    if (s !== undefined && s !== null && s !== '') return s;
    return fallback;
  };
  config = {
    wsUrl: pick('wsUrl', 'ws://127.0.0.1:18766/ws/extension'),
    httpUrl: pick('httpUrl', 'http://127.0.0.1:18766'),
    token: pick('token', ''),
    profileId: pick('profileId', 'default')
  };
  return config;
}

/* ---------------- websocket lifecycle ---------------- */

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); return true; } catch (_) { /* fall through */ }
  }
  return false;
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => { wsSend({ type: 'PING', ts: Date.now() }); }, PING_INTERVAL_MS);
}

function stopPing() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect().catch(() => {}); }, delay);
}

async function connect() {
  if (wsConnecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  wsConnecting = true;
  try {
    if (!config) await loadConfig();
    const url = config.wsUrl + '?token=' + encodeURIComponent(config.token || '');
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = async () => {
      wsConnecting = false;
      reconnectDelay = RECONNECT_MIN_MS;
      startPing();
      wsSend({ type: 'PING', ts: Date.now() });
      try { await ensureGeminiTab(); } catch (_) { /* tab may still be loading */ }
      await sendHello();
    };
    sock.onmessage = (ev) => { handleDaemonMessage(ev.data).catch(() => {}); };
    sock.onclose = () => {
      if (ws === sock) ws = null;
      wsConnecting = false;
      stopPing();
      scheduleReconnect();
    };
    sock.onerror = () => { try { sock.close(); } catch (_) { /* ignore */ } };
  } catch (_) {
    wsConnecting = false;
    scheduleReconnect();
  }
}

/* ---------------- daemon -> extension commands ---------------- */

async function handleDaemonMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'PONG') return;
  if (msg.type === 'SEND_PROMPT') { await handleSendPrompt(msg); return; }
  if (msg.type === 'CONTROL') { await handleControl(msg); return; }
}

function turnDoneFailure(reqId, error, extra) {
  wsSend(Object.assign({
    type: 'TURN_DONE',
    reqId,
    ok: false,
    answer: '',
    thoughts: '',
    activeModel: null,
    thinkingLevel: null,
    quotaLimited: false,
    quotaBanner: null,
    authRequired: false,
    error: String(error || 'unknown error')
  }, extra || {}));
}

function startTurnWatchdog(tabId) {
  stopTurnWatchdog();
  activeTurnWatchdog = setInterval(() => {
    ensureTabAwake(tabId).catch(() => {});
  }, 2000);
}

function stopTurnWatchdog() {
  if (activeTurnWatchdog) {
    clearInterval(activeTurnWatchdog);
    activeTurnWatchdog = null;
  }
}

async function handleSendPrompt(msg) {
  const reqId = msg.reqId;
  try {
    const tabId = await ensureGeminiTab();
    startTurnWatchdog(tabId);
    const payload = {
      type: 'GWEB_SEND_PROMPT',
      reqId,
      prompt: String(msg.prompt || ''),
      images: Array.isArray(msg.images) ? msg.images : [],
      model: msg.model || null,
      effort: msg.effort || null,
      mode: msg.mode || null,
      newChat: !!msg.newChat,
      settleMs: Number.isFinite(msg.settleMs) ? msg.settleMs : 1200,
      timeoutMs: Number.isFinite(msg.timeoutMs) ? msg.timeoutMs : 180000
    };
    const ack = await sendToTab(tabId, payload);
    if (!ack || ack.ok !== true) {
      stopTurnWatchdog();
      turnDoneFailure(reqId, (ack && ack.error) || 'content script rejected SEND_PROMPT');
    }
    // Stream events (TURN_ACK / DELTA / THOUGHT_DELTA / TURN_DONE) arrive via
    // chrome.runtime messages from content.js and are relayed verbatim below.
  } catch (err) {
    stopTurnWatchdog();
    turnDoneFailure(reqId, (err && err.message) || err);
  }
}

async function handleControl(msg) {
  const reqId = msg.reqId;
  const action = msg.action;
  if (action === 'reload_extension') {
    // Ack FIRST, then reload after 120ms so the ack survives the worker teardown.
    wsSend({ type: 'CONTROL_ACK', reqId, ok: true });
    setTimeout(() => chrome.runtime.reload(), 120);
    return;
  }
  try {
    const tabId = await ensureGeminiTab();
    const result = await sendToTab(tabId, {
      type: 'GWEB_CONTROL',
      reqId,
      action,
      model: msg.model || null,
      effort: msg.effort || null,
      mode: msg.mode || null
    });
    wsSend({
      type: 'CONTROL_ACK',
      reqId,
      ok: !!(result && result.ok),
      data: (result && result.data) || null,
      error: (result && result.error) || null
    });
  } catch (err) {
    wsSend({ type: 'CONTROL_ACK', reqId, ok: false, data: null, error: String((err && err.message) || err) });
  }
  await sendHello();
}

/* ---------------- Gemini tab management ---------------- */

async function findGeminiTab() {
  const tabs = await chrome.tabs.query({ url: GEMINI_TAB_PATTERNS });
  if (!tabs.length) return null;
  const isApp = (t) => { try { return new URL(t.url).pathname.startsWith('/app'); } catch (_) { return false; } };
  const chosen = tabs.find((t) => t.active && isApp(t))
    || tabs.find(isApp)
    || tabs.find((t) => t.active)
    || tabs[0];
  const isBareRootApp = (t) => {
    try {
      const u = new URL(t.url || '');
      return (u.pathname === '/app' || u.pathname === '/app/') && !u.search;
    } catch (_) {
      return false;
    }
  };
  if (chosen && isBareRootApp(chosen)) {
    const extras = tabs.filter((t) => t.id !== chosen.id && isBareRootApp(t));
    if (extras.length > 0) {
      try { await chrome.tabs.remove(extras.map((t) => t.id)); } catch (_) { /* ignore */ }
    }
  }
  return chosen;
}

async function ensureTabAwake(tabIdHint) {
  const id = tabIdHint || geminiTabId;
  if (!id) return null;
  let tab = null;
  try {
    tab = await chrome.tabs.get(id);
  } catch (_) {
    return null;
  }
  if (!tab) return null;
  if (tab.autoDiscardable !== false || !tab.active) {
    try {
      tab = await chrome.tabs.update(tab.id, { autoDiscardable: false, active: true });
    } catch (_) { /* ignore */ }
  }
  try {
    const win = await chrome.windows.get(tab.windowId);
    // Edge 158 freezes renderer timers whenever `win.state === 'minimized'`. Convert a manual
    // minimize into off-screen stealth mode (`state: 'normal'` parked at -32000,-32000) so the
    // window disappears from view without freezing Gemini Web's streaming DOM!
    if (win && win.state === 'minimized') {
      await chrome.windows.update(tab.windowId, {
        state: 'normal',
        focused: false,
        left: -32000,
        top: -32000
      });
      wsSend({ type: 'WINDOW_MINIMIZED', windowId: tab.windowId, tabId: tab.id });
      await sleep(200);
    } else if (tab.frozen) {
      await chrome.tabs.update(tab.id, { active: true, autoDiscardable: false });
      await sleep(200);
    }
  } catch (_) { /* ignore */ }
  return tab;
}

async function ensureGeminiTab() {
  let tab = await findGeminiTab();
  if (!tab) tab = await chrome.tabs.create({ url: GEMINI_APP_URL, active: true });
  geminiTabId = tab.id;
  await ensureTabAwake(tab.id);
  await ensureContentScript(tab.id);
  return tab.id;
}

async function ensureContentScript(tabId, deadlineMs = 25000) {
  const selectors = await getSelectors();
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    await ensureTabAwake(tabId);
    try {
      const pong = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'GWEB_PING' }), 1800, 'ping');
      if (pong && pong.ready) {
        try { await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'GWEB_SELECTORS', selectors }), 1800, 'selectors'); } catch (_) { /* ignore */ }
        return true;
      }
    } catch (_) { /* no receiver yet */ }
    try {
      // Idempotent: content.js guards with window.__FLEET_GWEB_CONTENT_READY__.
      await withTimeout(chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }), 2500, 'inject');
    } catch (_) { /* page still loading / restricted; retry */ }
    await sleep(600);
  }
  throw new Error('content script not ready in Gemini tab ' + tabId);
}

async function sendToTab(tabId, payload, retries = 2, retryDelayMs = 1500) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await chrome.tabs.sendMessage(tabId, payload);
    } catch (err) {
      lastErr = err;
      const text = String((err && err.message) || err);
      const transient = /message port closed|Receiving end does not exist|Could not establish connection|frame was removed/i.test(text);
      if (!transient || attempt === retries) break;
      await sleep(retryDelayMs);
      try { await ensureContentScript(tabId, 15000); } catch (_) { /* keep retrying */ }
    }
  }
  throw lastErr || new Error('sendMessage failed');
}

/* ---------------- HELLO status reporting ---------------- */

async function sendHello() {
  if (!config) await loadConfig();
  let tabId = null;
  let url = null;
  let status = lastStatus || {};
  try {
    const tab = await findGeminiTab();
    if (tab) {
      tabId = tab.id;
      url = tab.url || null;
      geminiTabId = tab.id;
      try {
        const st = await chrome.tabs.sendMessage(tab.id, { type: 'GWEB_GET_STATUS' });
        if (st && st.ok && st.status) status = st.status;
      } catch (_) { /* content not ready; report tab basics only */ }
    }
  } catch (_) { /* ignore */ }
  wsSend({
    type: 'HELLO',
    clientId,
    profileId: config.profileId,
    version: VERSION,
    tabId,
    url,
    editorReady: !!status.editorReady,
    authState: status.authState || 'unknown',
    activeModel: status.activeModel || null,
    thinkingLevel: status.thinkingLevel || null,
    chatMode: status.chatMode || null,
    quotaBanner: status.quotaBanner || null
  });
}

function queueHello() {
  if (helloTimer) return;
  helloTimer = setTimeout(() => { helloTimer = null; sendHello().catch(() => {}); }, 300);
}

/* ---------------- content -> background messages ---------------- */

async function waitForWsOpen(timeoutMs = 2500) {
  if (ws && ws.readyState === WebSocket.OPEN) return true;
  connect().catch(() => {});
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ws && ws.readyState === WebSocket.OPEN) return true;
    await sleep(60);
  }
  return Boolean(ws && ws.readyState === WebSocket.OPEN);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    connect().catch(() => {});
  }
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.type === 'GWEB_WAKE') {
    waitForWsOpen(2500)
      .then((connected) => sendResponse({ ok: true, connected }))
      .catch(() => sendResponse({ ok: false, connected: false }));
    return true;
  }
  if (msg.type === 'GWEB_SELECTORS_REQUEST') {
    getSelectors()
      .then((selectors) => sendResponse({ ok: true, selectors }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  if (msg.type === 'GWEB_STATUS') {
    lastStatus = msg.status || null;
    if (sender && sender.tab) geminiTabId = sender.tab.id;
    queueHello();
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'GWEB_TURN_EVENT') {
    const ev = msg.event || {};
    wsSend(ev);
    if (ev.type === 'TURN_DONE') {
      stopTurnWatchdog();
      queueHello();
    }
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

/* ---------------- keepalive & lifecycle ---------------- */

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (geminiTabId) ensureTabAwake(geminiTabId).catch(() => {});
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    connect().catch(() => {});
  } else {
    wsSend({ type: 'PING', ts: Date.now() });
  }
});

if (chrome.windows && chrome.windows.onBoundsChanged) {
  chrome.windows.onBoundsChanged.addListener(() => {
    if (geminiTabId) ensureTabAwake(geminiTabId).catch(() => {});
  });
}

chrome.tabs.onCreated.addListener(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) connect().catch(() => {});
});

chrome.tabs.onActivated.addListener(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) connect().catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === geminiTabId) { geminiTabId = null; queueHello(); }
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) connect().catch(() => {});
  if (tabId === geminiTabId && info.status === 'complete' && tab.url && tab.url.includes('gemini.google.com')) {
    queueHello();
  }
});

function bootstrapStart() {
  try { chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 }); } catch (_) { /* ignore */ }
  connect().catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => bootstrapStart());
chrome.runtime.onStartup.addListener(() => bootstrapStart());

// Top-level start also covers MV3 worker wake-ups (alarm / message / tab event).
bootstrapStart();