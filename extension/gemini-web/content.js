/**
 * Fleet Gemini Web Bridge - content script (buildless, zero deps).
 * DOM interaction, streaming Markdown extraction and compliance guardrails.
 * Selectors are delivered by background.js from selectors.json (hot-updatable).
 *
 * COMPLIANCE (highest priority): NEVER click, fill, wait out or bypass Google
 * sign-in / CAPTCHA / anti-bot challenges. On detection, immediately report
 * { ok:false, authRequired:true } and let the human log in manually.
 */
(function () {
  'use strict';

  if (window.__FLEET_GWEB_CONTENT_READY__) return;
  window.__FLEET_GWEB_CONTENT_READY__ = true;

  const VERSION = '1.2.0';
  const AUTH_ERROR = 'Gemini 网页端尚未登录或需手动验证，请在 Fleet 控制台点击「唤出浏览器」手动完成登录。';
  const QUOTA_RE = /上限|usage limit|reached your .* limit|quota|try again later|额度/i;
  const POLL_MS = 150;

  // Built-in fallback mirrors selectors.json exactly; background hot-updates override it.
  const DEFAULT_SELECTORS = {
    editor: [
      "rich-textarea div.ql-editor[contenteditable='true']",
      "div.ql-editor[contenteditable='true']",
      "rich-textarea [contenteditable='true']",
      "div[role='textbox'][contenteditable='true']",
      "[contenteditable='true'][aria-label*='prompt' i]",
      "[contenteditable='true'][aria-label*='Ask' i]",
      "[contenteditable='true'][aria-label*='Gemini' i]",
      "[contenteditable='true'][aria-label*='输入']"
    ],
    sendButton: [
      'button.send-button',
      "button[data-test-id='send-button']",
      "button[aria-label*='Send message' i]",
      "button[aria-label='Send' i]",
      "button[aria-label*='发送']",
      "button[mattooltip*='Send' i]",
      '.send-button-container button'
    ],
    stopButton: [
      "button[aria-label*='Stop' i]",
      "button[aria-label*='停止']",
      'button.stop-button',
      "button[data-test-id='stop-button']",
      'button.stop',
      '.stop-icon'
    ],
    newChatButton: [
      "a[aria-label*='New chat' i]",
      "button[aria-label*='New chat' i]",
      "a[aria-label*='发起新对话']",
      "button[aria-label*='发起新对话']",
      "[data-test-id='new-chat-button']",
      "a[href='/app']"
    ],
    modelResponses: [
      'model-response',
      '.model-response-container',
      "[data-message-author-role='model']",
      "message-content[data-role='model']"
    ],
    thoughtContainers: [
      'model-thoughts',
      '.thoughts-container',
      "[data-test-id*='thought']",
      '.model-thoughts-content'
    ],
    streamingIndicators: [
      "model-response[aria-busy='true']",
      '.response-streaming',
      ".conversation-container [aria-busy='true']"
    ],
    fileInput: ["input[type='file']"],
    modelPickerButton: [
      "button[data-test-id='bard-mode-menu-button']",
      'bard-mode-switcher button',
      "button[aria-label*='mode picker' i]",
      "button[aria-label*='模型']"
    ],
    quotaBanners: [
      'gem-banner',
      'mat-snack-bar-container',
      "[role='alert']",
      '.quota-banner',
      '.rate-limit-banner'
    ],
    loginIndicators: [
      "a[href*='accounts.google.com/ServiceLogin']",
      "button[aria-label*='Sign in' i]",
      "a[aria-label*='登录']"
    ]
  };

  let SELECTORS = DEFAULT_SELECTORS;
  let selectorsDelivered = false;
  let selectorsWaiters = [];
  let currentTurn = null;
  let lastStatusKey = '';
  let statusTimer = null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const S = () => SELECTORS || DEFAULT_SELECTORS;

  /* ---------------- selectors delivery ---------------- */

  function setSelectors(s) {
    if (!s || typeof s !== 'object') return;
    // Merge so a partial hot-update never loses the working defaults.
    const merged = Object.assign({}, DEFAULT_SELECTORS, s);
    for (const key of Object.keys(DEFAULT_SELECTORS)) {
      if (!Array.isArray(merged[key]) || !merged[key].length) merged[key] = DEFAULT_SELECTORS[key];
    }
    SELECTORS = merged;
    selectorsDelivered = true;
    const waiters = selectorsWaiters;
    selectorsWaiters = [];
    for (const fn of waiters) fn(SELECTORS);
  }

  // Defaults are always available, so this resolves immediately and simply
  // gives background.js a bounded window to deliver fresher selectors.
  function waitSelectors(timeoutMs = 3000) {
    if (selectorsDelivered) return Promise.resolve(S());
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(S()); };
      const timer = setTimeout(() => {
        selectorsWaiters = selectorsWaiters.filter((fn) => fn !== done);
        resolve(S());
      }, timeoutMs);
      selectorsWaiters.push(done);
    });
  }

  try {
    chrome.runtime.sendMessage({ type: 'GWEB_SELECTORS_REQUEST' }, (resp) => {
      void chrome.runtime.lastError;
      if (resp && resp.ok && resp.selectors) setSelectors(resp.selectors);
    });
  } catch (_) { /* extension context may be gone */ }

  /* ---------------- DOM helpers ---------------- */

  function isDisplayed(el) {
    if (!el || !el.isConnected) return false;
    if (!el.getClientRects().length) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none';
  }

  function isClickable(el) {
    return isDisplayed(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  }

  function queryFirst(list, opts) {
    const clickable = !!(opts && opts.clickable);
    if (!Array.isArray(list)) return null;
    for (const sel of list) {
      let els = [];
      try { els = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of els) {
        if (clickable ? isClickable(el) : isDisplayed(el)) return el;
      }
    }
    return null;
  }

  function queryAll(list, topOnly) {
    const seen = new Set();
    const out = [];
    for (const sel of (Array.isArray(list) ? list : [])) {
      let els = [];
      try { els = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of els) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
    }
    // Document order matters for "latest response" slicing.
    out.sort((a, b) => (a === b ? 0 : (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1));
    if (topOnly) return out.filter((el) => !out.some((o) => o !== el && o.contains(el)));
    return out;
  }

  function getEditor() {
    return queryFirst(S().editor);
  }

  /* ---------------- compliance guard (never bypass login / CAPTCHA) ---------------- */

  function detectChallenge() {
    // Only match active interactive challenge frames, never passive invisible reCAPTCHA badges
    // (.grecaptcha-badge / recaptcha anchor) or conversation code/text mentioning "captcha".
    const activeFrameSels = [
      "iframe[src*='recaptcha/api2/bframe']",
      "iframe[src*='recaptcha/enterprise/bframe']",
      "iframe[src*='hcaptcha.com']",
      "iframe[src*='challenges.cloudflare.com']",
      "iframe[src*='turnstile']"
    ];
    for (const sel of activeFrameSels) {
      let els = [];
      try { els = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of els) {
        if (!isDisplayed(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width >= 180 && rect.height >= 120) return true;
      }
    }
    if (!getEditor()) {
      const gateSels = ['#captcha-container', 'form[action*="Captcha" i]'];
      for (const sel of gateSels) {
        let els = [];
        try { els = document.querySelectorAll(sel); } catch (_) { continue; }
        for (const el of els) if (isDisplayed(el)) return true;
      }
    }
    return false;
  }

  // Highest-priority guardrail: never click, fill, wait out or bypass any
  // sign-in / verification UI. Report login_required and let the human act.
  function checkAuthAndChallenge() {
    const host = String(location.hostname || '');
    if (host.includes('accounts.google.com')) {
      return { ok: false, authRequired: true, authState: 'login_required', error: AUTH_ERROR };
    }
    if (detectChallenge()) {
      return { ok: false, authRequired: true, authState: 'login_required', error: AUTH_ERROR };
    }
    if (!getEditor() && queryFirst(S().loginIndicators)) {
      return { ok: false, authRequired: true, authState: 'login_required', error: AUTH_ERROR };
    }
    return null;
  }

  const authGuard = checkAuthAndChallenge;

  /* ---------------- status reporting ---------------- */

  function readActiveModel() {
    const btn = queryFirst(S().modelPickerButton);
    if (!btn) return null;
    const t = (btn.innerText || btn.textContent || '').trim().replace(/\s+/g, ' ');
    return t || null;
  }

  function readThinkingLevel() {
    const label = readActiveModel() || '';
    const m = label.match(/thinking|extended|standard|high|low|deep think/i);
    return m ? m[0] : null;
  }

  function readQuotaBanner() {
    for (const el of queryAll(S().quotaBanners)) {
      if (!isDisplayed(el)) continue;
      const t = (el.innerText || '').trim();
      if (t && QUOTA_RE.test(t)) return t.slice(0, 500);
    }
    return null;
  }

  function collectStatus() {
    const guard = authGuard();
    const editor = getEditor();
    return {
      url: location.href,
      editorReady: !!editor && !guard,
      authState: guard ? 'login_required' : (editor ? 'ready' : 'loading'),
      activeModel: readActiveModel(),
      thinkingLevel: readThinkingLevel(),
      chatMode: 'chat',
      quotaBanner: readQuotaBanner()
    };
  }

  function pushStatus(force) {
    let st;
    try { st = collectStatus(); } catch (_) { return; }
    const key = JSON.stringify(st);
    if (!force && key === lastStatusKey) return;
    lastStatusKey = key;
    try {
      chrome.runtime.sendMessage({ type: 'GWEB_STATUS', status: st }, () => { void chrome.runtime.lastError; });
    } catch (_) { /* ignore */ }
  }

  const observer = new MutationObserver(() => {
    if (statusTimer) return;
    statusTimer = setTimeout(() => {
      statusTimer = null;
      if (SELECTORS) pushStatus(false);
    }, 600);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-busy', 'disabled', 'aria-disabled']
  });

  function emit(event) {
    try {
      chrome.runtime.sendMessage({ type: 'GWEB_TURN_EVENT', event }, () => { void chrome.runtime.lastError; });
    } catch (_) { /* ignore */ }
  }

  /* ---------------- HTML -> Markdown serializer ---------------- */

  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'button', 'mat-icon', 'svg', 'input', 'select', 'textarea', 'iframe']);
  const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'message-content', 'model-response', 'response-container', 'markdown', 'structured-content']);

  // Text extraction that respects <br> and block boundaries (works on detached clones).
  function nodeText(node) {
    let out = '';
    const walk = (n) => {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      const tag = n.tagName.toLowerCase();
      if (tag === 'br') { out += '\n'; return; }
      const block = /^(div|p|li|tr|h[1-6]|pre|section|article)$/.test(tag);
      if (block && out && !out.endsWith('\n')) out += '\n';
      for (const c of n.childNodes) walk(c);
      if (block && out && !out.endsWith('\n')) out += '\n';
    };
    walk(node);
    return out;
  }

  function extractCodeInfo(el) {
    let lang = el.getAttribute('data-fleet-lang') || '';
    const codeEl = el.querySelector('code');
    if (!lang) {
      const cls = String((codeEl && codeEl.className) || el.className || '');
      const m = cls.match(/(?:language|lang)-([\w+#.-]+)/i);
      if (m) lang = m[1];
    }
    if (!lang) {
      const deco = el.querySelector('.code-block-decoration, .code-block-header, [data-test-id="code-language"]');
      if (deco) {
        const span = deco.querySelector('span');
        const t = String((span || deco).textContent || '').trim().split('\n')[0].trim();
        if (t && t.length <= 24 && !/copy|复制/i.test(t)) lang = t;
      }
    }
    if (!lang) lang = el.getAttribute('data-language') || (codeEl && codeEl.getAttribute('data-language')) || '';
    const textNode = el.querySelector('pre') || codeEl || el;
    const text = nodeText(textNode).replace(/\u00a0/g, ' ').replace(/\s+$/, '');
    return { lang: String(lang || '').toLowerCase(), text };
  }

  function children(node, ctx) {
    let out = '';
    for (const c of node.childNodes) out += serializeNode(c, ctx);
    return out;
  }

  function escapeCell(s) {
    return s.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
  }

  function serializeList(node, ctx) {
    const ordered = node.tagName.toLowerCase() === 'ol';
    ctx.list.push(ordered);
    const indent = '  '.repeat(ctx.list.length - 1);
    let out = ctx.list.length === 1 ? '\n\n' : '\n';
    let n = Number(node.getAttribute('start') || 1) || 1;
    for (const li of Array.from(node.children)) {
      if (li.tagName.toLowerCase() !== 'li') continue;
      let inlinePart = '';
      let nested = '';
      for (const c of li.childNodes) {
        const t = c.nodeType === 1 ? c.tagName.toLowerCase() : '';
        if (t === 'ul' || t === 'ol') nested += serializeNode(c, ctx);
        else inlinePart += serializeNode(c, ctx);
      }
      const marker = ordered ? (n++) + '. ' : '- ';
      out += indent + marker + inlinePart.replace(/\n+/g, ' ').trim() + '\n';
      if (nested) out += nested.replace(/\n+$/, '\n');
    }
    ctx.list.pop();
    return out + (ctx.list.length === 0 ? '\n' : '');
  }

  function serializeTable(table, ctx) {
    const rows = [];
    for (const tr of table.querySelectorAll('tr')) {
      const cells = [];
      for (const cell of tr.children) {
        const t = cell.tagName.toLowerCase();
        if (t !== 'td' && t !== 'th') continue;
        cells.push(escapeCell(children(cell, ctx).trim()));
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    const width = Math.max(...rows.map((r) => r.length));
    const norm = rows.map((r) => { while (r.length < width) r.push(''); return r; });
    const lines = [];
    lines.push('| ' + norm[0].join(' | ') + ' |');
    lines.push('| ' + norm[0].map(() => '---').join(' | ') + ' |');
    for (let i = 1; i < norm.length; i++) lines.push('| ' + norm[i].join(' | ') + ' |');
    return '\n\n' + lines.join('\n') + '\n\n';
  }

  function serializeNode(node, ctx) {
    if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return '';
    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n\n---\n\n';
    if (tag === 'pre' || tag === 'code-block') {
      const info = extractCodeInfo(node);
      return '\n\n```' + info.lang + '\n' + info.text + '\n```\n\n';
    }
    if (/^h[1-6]$/.test(tag)) {
      return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + children(node, ctx).trim() + '\n\n';
    }
    if (tag === 'ul' || tag === 'ol') return serializeList(node, ctx);
    if (tag === 'table') return serializeTable(node, ctx);
    if (tag === 'blockquote') {
      const inner = children(node, ctx).trim();
      return inner ? '\n\n' + inner.split('\n').map((l) => '> ' + l).join('\n') + '\n\n' : '';
    }
    if (tag === 'strong' || tag === 'b') {
      const t = children(node, ctx).trim();
      return t ? '**' + t + '**' : '';
    }
    if (tag === 'em' || tag === 'i') {
      const t = children(node, ctx).trim();
      return t ? '*' + t + '*' : '';
    }
    if (tag === 'code') {
      const t = nodeText(node).trim();
      if (!t) return '';
      return t.includes('`') ? '`` ' + t + ' ``' : '`' + t + '`';
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      const t = children(node, ctx).trim() || href;
      // Keep absolute http(s) citation links (incl. /web Google search sources).
      if (/^https?:/i.test(href)) return '[' + t + '](' + href + ')';
      if (href.startsWith('/')) {
        try { return '[' + t + '](' + new URL(href, location.origin).href + ')'; } catch (_) { /* fall through */ }
      }
      return t;
    }
    if (tag === 'img') {
      const alt = node.getAttribute('alt') || '';
      const src = node.getAttribute('src') || '';
      if (!src || (src.startsWith('data:') && src.length > 2048)) return alt;
      return '![' + alt + '](' + src + ')';
    }
    const inner = children(node, ctx);
    if (BLOCK_TAGS.has(tag) || tag.includes('-')) {
      return inner.trim() ? '\n\n' + inner + '\n\n' : '';
    }
    return inner;
  }

  function cleanMarkdown(text) {
    // Protect fenced code blocks from whitespace cleanup.
    const fences = [];
    let out = text.replace(/```[^\n]*\n[\s\S]*?```/g, (m) => {
      fences.push(m);
      return '\u0000F' + (fences.length - 1) + '\u0000';
    });
    out = out
      .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .replace(/^(?:#{1,6}\s+)?(?:Gemini\s+said|Gemini\s*(?:回答道|回答说|回答|说))\s*:?\s*\n+/i, '')
      .trim();
    return out.replace(/\u0000F(\d+)\u0000/g, (_, i) => fences[Number(i)]);
  }

  function serializeResponseMarkdown(responseEl) {
    if (!responseEl) return '';
    const clone = responseEl.cloneNode(true);
    // Preserve code language labels BEFORE stripping decoration bars.
    for (const cb of clone.querySelectorAll('code-block, pre')) {
      try {
        const info = extractCodeInfo(cb);
        if (info.lang) cb.setAttribute('data-fleet-lang', info.lang);
      } catch (_) { /* ignore */ }
    }
    const kill = [];
    for (const sel of (S().thoughtContainers || [])) kill.push(sel); // thoughts extracted separately
    kill.push(
      'button', 'mat-icon', 'copy-button', 'code-copy-button',
      '.code-block-decoration', '.code-block-header', '.copy-button',
      '[data-test-id="copy-button"]', '[aria-hidden="true"]',
      '.visually-hidden', '.cdk-visually-hidden', '.sr-only',
      'script', 'style', 'noscript'
    );
    for (const sel of kill) {
      let els = [];
      try { els = clone.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of els) el.remove();
    }
    return cleanMarkdown(serializeNode(clone, { list: [] }));
  }

  function thoughtElements() {
    return queryAll(S().thoughtContainers, true);
  }

  function extractThoughts(latestResponse, baselineThoughtCount) {
    let els = [];
    if (latestResponse) {
      const inside = [];
      for (const sel of (S().thoughtContainers || [])) {
        try { inside.push(...latestResponse.querySelectorAll(sel)); } catch (_) { /* ignore */ }
      }
      els = inside.filter((el) => !inside.some((o) => o !== el && o.contains(el)));
    }
    if (!els.length) {
      els = thoughtElements().slice(baselineThoughtCount || 0);
    }
    return els.map((el) => serializeResponseMarkdown(el)).filter(Boolean).join('\n\n');
  }

  /* ---------------- multimodal image paste ---------------- */

  async function waitForAttachment(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const sels = [
      "img[src^='blob:']", "img[src^='data:']",
      '.file-preview-container', '[data-test-id*="attachment"]',
      '.attachment-chip', 'uploader-file-preview', '.file-name'
    ];
    while (Date.now() < deadline) {
      for (const s of sels) {
        try { if (document.querySelector(s)) return true; } catch (_) { /* ignore */ }
      }
      await sleep(200);
    }
    return false;
  }

  async function pasteImages(editor, images) {
    const files = [];
    for (let i = 0; i < images.length; i++) {
      const m = String(images[i] || '').match(/^data:([^;,]+);base64,([\s\S]*)$/);
      if (!m) continue;
      const mime = m[1];
      const bin = atob(m[2]);
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
      const ext = (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      files.push(new File([bytes], 'fleet-image-' + (i + 1) + '.' + ext, { type: mime }));
    }
    if (!files.length) return { attached: 0 };
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    editor.focus();
    try {
      editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch (_) { /* ignore */ }
    let attached = await waitForAttachment(4000);
    if (!attached) {
      // Fallback: hidden <input type="file">.
      const input = queryFirst(S().fileInput);
      if (input) {
        try {
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          input.dispatchEvent(new Event('input', { bubbles: true }));
          attached = await waitForAttachment(4000);
        } catch (_) { /* ignore */ }
      }
    }
    return { attached: attached ? files.length : 0 };
  }

  /* ---------------- prompt input & send ---------------- */

  async function insertPrompt(editor, prompt) {
    editor.focus();
    // Clear any old draft.
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
    } catch (_) { /* ignore */ }
    let ok = false;
    try { ok = document.execCommand('insertText', false, prompt); } catch (_) { ok = false; }
    const got = (editor.textContent || '').replace(/\s+/g, ' ').trim();
    const want = prompt.replace(/\s+/g, ' ').trim();
    const probe = want.slice(0, Math.min(40, want.length));
    if (!ok || !got || (probe && !got.includes(probe))) {
      // Fallback: rebuild <p> paragraphs and notify the editor framework.
      editor.innerHTML = '';
      for (const line of prompt.split('\n')) {
        const p = document.createElement('p');
        if (line) p.textContent = line;
        else p.appendChild(document.createElement('br'));
        editor.appendChild(p);
      }
    }
    try {
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
    } catch (_) { /* ignore */ }
    await sleep(120);
  }

  function realClick(el) {
    try { el.scrollIntoView({ block: 'nearest' }); } catch (_) { /* ignore */ }
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const base = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
    try { el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1, isPrimary: true }, base))); } catch (_) { /* ignore */ }
    el.dispatchEvent(new MouseEvent('mousedown', base));
    try { el.dispatchEvent(new PointerEvent('pointerup', Object.assign({ pointerId: 1, isPrimary: true }, base))); } catch (_) { /* ignore */ }
    el.dispatchEvent(new MouseEvent('mouseup', base));
    el.dispatchEvent(new MouseEvent('click', base));
  }

  function isStopButton(el) {
    if (!el) return false;
    for (const sel of (S().stopButton || [])) {
      try { if (el.matches(sel) || el.closest(sel)) return true; } catch (_) { /* ignore */ }
    }
    const label = (el.getAttribute('aria-label') || '') + ' ' + String(el.className || '');
    return /stop|停止/i.test(label);
  }

  async function clickSend(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const btn = queryFirst(S().sendButton, { clickable: true });
      if (btn && !isStopButton(btn)) {
        realClick(btn);
        return true;
      }
      await sleep(150);
    }
    return false;
  }

  /* ---------------- chat / model controls ---------------- */

  async function waitEditor(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (getEditor() && !authGuard()) return true;
      await sleep(200);
    }
    return false;
  }

  async function newChat() {
    const btn = queryFirst(S().newChatButton, { clickable: true });
    if (btn) {
      realClick(btn);
      const ready = await waitEditor(8000);
      return { ok: true, data: { method: 'button', editorReady: ready } };
    }
    // Safe fallback navigation. Respond BEFORE navigating so the caller's
    // message port is not torn down; background re-establishes readiness.
    setTimeout(() => { location.href = 'https://gemini.google.com/app'; }, 150);
    return { ok: true, data: { method: 'navigate', editorReady: false } };
  }

  async function switchModel(model, effort) {
    // Best-effort: NEVER throw or block the main flow on mismatch.
    try {
      const want = String(model || '').trim();
      if (!want && !effort) return { ok: true, data: { matched: false, note: 'no model requested' } };
      const picker = queryFirst(S().modelPickerButton, { clickable: true });
      if (!picker) return { ok: true, data: { matched: false, note: 'model picker not found; keeping current model' } };
      realClick(picker);
      await sleep(450);
      const itemSels = [
        "[role='menuitem']", "[role='menuitemradio']", 'mat-option',
        '.mat-mdc-menu-item', "button[role='option']", 'bard-mode-list-button', 'li'
      ];
      const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const findItem = (re) => {
        for (const sel of itemSels) {
          let els = [];
          try { els = document.querySelectorAll(sel); } catch (_) { continue; }
          for (const el of els) {
            if (!isDisplayed(el)) continue;
            const t = (el.innerText || el.textContent || '').trim();
            if (!t || t.length > 120) continue;
            if (re.test(t)) return el;
          }
        }
        return null;
      };
      let picked = null;
      if (want) {
        picked = findItem(new RegExp(escapeRe(want), 'i'))
          || findItem(new RegExp('\\b' + escapeRe(want) + '\\b', 'i'));
        if (!picked && /pro|flash|thinking|task/i.test(want)) {
          picked = findItem(new RegExp(escapeRe(want.match(/pro|flash|thinking|task/i)[0]), 'i'));
        }
      }
      if (picked) {
        realClick(picked);
        await sleep(350);
        if (effort) {
          const effItem = findItem(new RegExp(escapeRe(effort), 'i'));
          if (effItem) { realClick(effItem); await sleep(250); }
        }
        return { ok: true, data: { matched: true, activeModel: readActiveModel() } };
      }
      // Close the menu without selecting anything.
      try {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
      } catch (_) { /* ignore */ }
      return { ok: true, data: { matched: false, note: 'requested model not found; keeping current model', activeModel: readActiveModel() } };
    } catch (err) {
      return { ok: true, data: { matched: false, note: 'switchModel best-effort failed: ' + String((err && err.message) || err) } };
    }
  }

  /* ---------------- turn execution & precise stop detection ---------------- */

  async function runTurn(payload) {
    const reqId = payload.reqId;
    const turn = { reqId, cancelled: false, finished: false };
    currentTurn = turn;

    const finish = (done) => {
      if (turn.finished) return;
      turn.finished = true;
      if (currentTurn === turn) currentTurn = null;
      emit({
        type: 'TURN_DONE',
        reqId,
        ok: !!done.ok,
        answer: done.answer || '',
        thoughts: done.thoughts || '',
        activeModel: done.activeModel || readActiveModel(),
        thinkingLevel: done.thinkingLevel || readThinkingLevel(),
        quotaLimited: !!done.quotaLimited,
        quotaBanner: done.quotaBanner || null,
        authRequired: !!done.authRequired,
        error: done.error || null
      });
      pushStatus(true);
    };

    try {
      await waitSelectors();
      const guard = authGuard();
      if (guard) { finish({ ok: false, authRequired: true, error: guard.error }); return; }

      const prompt = String(payload.prompt || '');
      if (!prompt.trim()) { finish({ ok: false, error: 'empty prompt' }); return; }

      if (payload.newChat) {
        const nc = await newChat();
        if (nc.data && nc.data.method === 'navigate') {
          // Hard navigation destroys this context; ask the daemon to retry.
          finish({ ok: false, error: 'new chat triggered page navigation; retry SEND_PROMPT shortly' });
          return;
        }
        await waitEditor(6000);
      }
      if (payload.model || payload.effort) {
        await switchModel(payload.model, payload.effort);
      }

      const editor = getEditor();
      if (!editor) {
        const g2 = authGuard();
        finish({ ok: false, authRequired: !!(g2 && g2.authRequired), error: g2 ? g2.error : 'Gemini editor not found on page' });
        return;
      }

      const baselineCount = queryAll(S().modelResponses, true).length;
      const baselineThoughts = thoughtElements().length;

      if (Array.isArray(payload.images) && payload.images.length) {
        await pasteImages(editor, payload.images);
      }
      await insertPrompt(editor, prompt);
      const sent = await clickSend(8000);
      if (!sent) { finish({ ok: false, error: 'send button not clickable; prompt not sent' }); return; }
      emit({ type: 'TURN_ACK', reqId });

      const startedAt = Date.now();
      const settle = Math.max(300, Number(payload.settleMs) || 1200);
      const timeout = Math.max(5000, Number(payload.timeoutMs) || 180000);
      let lastText = '';
      let lastThoughts = '';
      let lastChangeAt = Date.now();
      let sawResponse = false;

      for (;;) {
        if (turn.cancelled) {
          finish({ ok: true, answer: lastText, thoughts: lastThoughts });
          return;
        }
        const g = authGuard();
        if (g && g.authRequired) {
          finish({ ok: false, authRequired: true, answer: lastText, thoughts: lastThoughts, error: g.error });
          return;
        }
        const responses = queryAll(S().modelResponses, true);
        const fresh = responses.slice(baselineCount);
        const latest = fresh.length ? fresh[fresh.length - 1] : null;
        if (latest) sawResponse = true;
        const fullText = latest ? serializeResponseMarkdown(latest) : '';
        const fullThoughts = extractThoughts(latest, baselineThoughts);
        if (fullThoughts !== lastThoughts) {
          lastThoughts = fullThoughts;
          lastChangeAt = Date.now();
          emit({ type: 'THOUGHT_DELTA', reqId, fullThoughts });
        }
        if (fullText !== lastText) {
          lastText = fullText;
          lastChangeAt = Date.now();
          emit({ type: 'DELTA', reqId, fullText });
        }
        const quotaBanner = readQuotaBanner();
        const stopVisible = !!queryFirst(S().stopButton);
        let streaming = false;
        for (const sel of (S().streamingIndicators || [])) {
          try {
            if (Array.from(document.querySelectorAll(sel)).some(isDisplayed)) { streaming = true; break; }
          } catch (_) { /* ignore */ }
        }
        const settled = Date.now() - lastChangeAt >= settle;
        // Precise turn end: new response (or quota banner) captured, stop button
        // hidden, no streaming indicator, text stable for settleMs.
        if ((sawResponse || quotaBanner) && !stopVisible && !streaming && settled) {
          const quotaLimited = !!quotaBanner && !lastText;
          finish({
            ok: !quotaLimited,
            answer: lastText,
            thoughts: lastThoughts,
            quotaLimited,
            quotaBanner,
            error: quotaLimited ? quotaBanner : null
          });
          return;
        }
        if (Date.now() - startedAt > timeout) {
          finish({ ok: false, answer: lastText, thoughts: lastThoughts, error: 'turn timeout after ' + timeout + 'ms' });
          return;
        }
        await sleep(POLL_MS);
      }
    } catch (err) {
      finish({ ok: false, error: String((err && err.message) || err) });
    }
  }

  function stopTurn() {
    const hadTurn = !!currentTurn;
    const btn = queryFirst(S().stopButton, { clickable: true });
    if (btn) realClick(btn);
    if (currentTurn) currentTurn.cancelled = true;
    return { ok: true, data: { stopped: true, hadTurn, clickedStop: !!btn } };
  }

  /* ---------------- background -> content messages ---------------- */

  function inspectDom() {
    const editor = getEditor();
    const responses = queryAll(S().modelResponses, true);
    const stopEl = queryFirst(S().stopButton);
    const sendEl = queryFirst(S().sendButton, { clickable: false });
    const sendClickable = queryFirst(S().sendButton, { clickable: true });
    const streamingHits = [];
    for (const sel of (S().streamingIndicators || [])) {
      try {
        const matched = Array.from(document.querySelectorAll(sel)).filter(isDisplayed);
        if (matched.length) streamingHits.push({ sel, count: matched.length, tag: matched[0].tagName });
      } catch (_) { /* ignore */ }
    }
    return {
      url: location.href,
      title: document.title,
      activeModel: readActiveModel(),
      editorFound: !!editor,
      editorTextLen: editor ? (editor.textContent || '').length : -1,
      editorPreview: editor ? (editor.textContent || '').slice(0, 160) : '',
      responseCount: responses.length,
      lastResponsePreview: responses.length ? serializeResponseMarkdown(responses[responses.length - 1]).slice(0, 300) : '',
      stopVisible: !!stopEl,
      stopInfo: stopEl ? { tag: stopEl.tagName, aria: stopEl.getAttribute('aria-label'), cls: String(stopEl.className || ''), text: (stopEl.innerText || '').slice(0, 40) } : null,
      sendFound: !!sendEl,
      sendClickable: !!sendClickable,
      sendInfo: sendEl ? { tag: sendEl.tagName, aria: sendEl.getAttribute('aria-label'), disabled: !!sendEl.disabled, ariaDisabled: sendEl.getAttribute('aria-disabled'), cls: String(sendEl.className || '') } : null,
      streamingHits,
      quotaBanner: readQuotaBanner()
    };
  }

  async function handleControl(msg) {
    await waitSelectors();
    const action = msg.action;
    if (action === 'new_chat') return await newChat();
    if (action === 'stop_turn') return stopTurn();
    if (action === 'switch_model') return await switchModel(msg.model, msg.effort);
    if (action === 'get_status') return { ok: true, data: collectStatus() };
    if (action === 'inspect_dom') return { ok: true, data: inspectDom() };
    return { ok: false, error: 'unknown control action: ' + String(action) };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;
    switch (msg.type) {
      case 'GWEB_PING':
        sendResponse({ ok: true, ready: true, version: VERSION });
        return false;
      case 'GWEB_SELECTORS':
        setSelectors(msg.selectors);
        pushStatus(true);
        sendResponse({ ok: true });
        return false;
      case 'GWEB_GET_STATUS':
        sendResponse({ ok: true, status: collectStatus() });
        return false;
      case 'GWEB_SEND_PROMPT':
        if (currentTurn) { sendResponse({ ok: false, error: 'another turn is in progress' }); return false; }
        runTurn(msg).catch(() => { /* runTurn always finishes via TURN_DONE */ });
        sendResponse({ ok: true });
        return false;
      case 'GWEB_CONTROL':
        handleControl(msg)
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
        return true;
      default:
        return false;
    }
  });

  waitSelectors().then(() => pushStatus(true)).catch(() => { /* background will push selectors */ });
})();