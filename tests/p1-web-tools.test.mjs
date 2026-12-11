import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeHtmlEntities,
  extractReadableText,
  isBlockedWebHost,
  webFetch,
  webSearch
} from '../lib/web-tools.mjs';

test('SSRF host guard blocks loopback, RFC1918, link-local, CGNAT, and IPv6 mapped private addresses', () => {
  assert.equal(isBlockedWebHost('localhost'), true);
  assert.equal(isBlockedWebHost('api.localhost'), true);
  assert.equal(isBlockedWebHost('printer.local'), true);
  assert.equal(isBlockedWebHost('metadata.google.internal'), true);
  assert.equal(isBlockedWebHost('127.0.0.1'), true);
  assert.equal(isBlockedWebHost('10.0.0.8'), true);
  assert.equal(isBlockedWebHost('172.16.5.4'), true);
  assert.equal(isBlockedWebHost('172.31.255.255'), true);
  assert.equal(isBlockedWebHost('192.168.1.1'), true);
  assert.equal(isBlockedWebHost('169.254.169.254'), true);
  assert.equal(isBlockedWebHost('100.64.0.1'), true);
  assert.equal(isBlockedWebHost('[::1]'), true);
  assert.equal(isBlockedWebHost('fe80::1'), true);
  assert.equal(isBlockedWebHost('fd00::1234'), true);
  assert.equal(isBlockedWebHost('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedWebHost('::ffff:7f00:1'), true);

  // Public hosts pass
  assert.equal(isBlockedWebHost('172.32.0.1'), false);
  assert.equal(isBlockedWebHost('8.8.8.8'), false);
  assert.equal(isBlockedWebHost('developer.mozilla.org'), false);
});

test('decodeHtmlEntities and extractReadableText strip scripts/styles and preserve readable structure', () => {
  assert.equal(decodeHtmlEntities('A &amp; B &lt;tag&gt; &#39;ok&#39; &#x41;'), "A & B <tag> 'ok' A");

  const html = `
    <html>
      <head><style>.hidden{display:none}</style><script>alert("xss")</script></head>
      <body>
        <h1>Fleet &amp; Docs</h1>
        <p>First paragraph with <b>bold</b> text.</p>
        <ul><li>Item 1</li><li>Item 2</li></ul>
      </body>
    </html>
  `;
  const res = extractReadableText(html, 5000);
  assert.equal(res.truncated, false);
  assert.ok(res.text.includes('Fleet & Docs'));
  assert.ok(res.text.includes('First paragraph with bold text.'));
  assert.ok(!res.text.includes('alert'));
  assert.ok(!res.text.includes('display:none'));
});

test('webFetch enforces SSRF checks on both initial URL and 302 redirect hops', async () => {
  const directBlock = await webFetch('http://127.0.0.1:8080/secret');
  assert.equal(directBlock.ok, false);
  assert.match(directBlock.error, /Blocked internal\/private host/);

  // Simulate public URL redirecting to AWS metadata IP 169.254.169.254
  const redirectSsrfFetch = async (targetUrl) => {
    if (targetUrl === 'https://example.com/jump') {
      return {
        ok: false,
        status: 302,
        headers: new Map([['location', 'http://169.254.169.254/latest/meta-data/']]),
        text: async () => ''
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/plain']]),
      text: async () => 'LEAKED'
    };
  };

  const hopBlock = await webFetch('https://example.com/jump', { fetchImpl: redirectSsrfFetch });
  assert.equal(hopBlock.ok, false);
  assert.match(hopBlock.error, /169\.254\.169\.254/);

  // Valid redirect to another public URL succeeds
  const validFetch = async (targetUrl) => {
    if (targetUrl === 'https://example.com/old') {
      return {
        ok: false,
        status: 301,
        headers: new Map([['location', 'https://example.com/new']]),
        text: async () => ''
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/html; charset=utf-8']]),
      text: async () => '<html><body><h2>Updated Spec</h2><p>Hello world</p></body></html>'
    };
  };

  const okRes = await webFetch('https://example.com/old', { fetchImpl: validFetch });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.url, 'https://example.com/new');
  assert.match(okRes.text, /Updated Spec/);
});

test('webSearch falls back seamlessly across Bing -> DuckDuckGo -> Wikipedia', async () => {
  // Case 1: Bing succeeds
  const bingMock = async () => ({
    ok: true,
    status: 200,
    text: async () => `
      <ul>
        <li class="b_algo">
          <h2><a href="https://nodejs.org/api/sqlite.html">Node.js SQLite &amp; WAL</a></h2>
          <div class="b_caption"><p>Built-in synchronous SQLite module in Node 22.13+.</p></div>
        </li>
      </ul>
    `
  });
  const r1 = await webSearch('node sqlite', { fetchImpl: bingMock });
  assert.equal(r1.ok, true);
  assert.equal(r1.engine, 'bing');
  assert.equal(r1.results[0].title, 'Node.js SQLite & WAL');
  assert.equal(r1.results[0].url, 'https://nodejs.org/api/sqlite.html');

  // Case 2: Bing 503 -> DuckDuckGo succeeds and unwraps uddg redirect
  const ddgMock = async (u) => {
    if (u.includes('bing.com')) return { ok: false, status: 503, text: async () => '' };
    return {
      ok: true,
      status: 200,
      text: async () => `
        <div>
          <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://git-scm.com/docs/git-worktree')}">Git Worktree Docs</a>
          <a class="result__snippet">Manage multiple working trees attached to the same repo.</a>
        </div>
      `
    };
  };
  const r2 = await webSearch('git worktree', { fetchImpl: ddgMock });
  assert.equal(r2.ok, true);
  assert.equal(r2.engine, 'duckduckgo');
  assert.equal(r2.results[0].url, 'https://git-scm.com/docs/git-worktree');

  // Case 3: Bing & DDG fail -> Wikipedia OpenSearch JSON fallback succeeds
  const wikiMock = async (u) => {
    if (!u.includes('wikipedia.org')) throw new Error('blocked');
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify([
          'Merkle tree',
          ['Merkle tree'],
          ['Hash tree used in Git and distributed systems'],
          ['https://en.wikipedia.org/wiki/Merkle_tree']
        ])
    };
  };
  const r3 = await webSearch('Merkle tree', { fetchImpl: wikiMock });
  assert.equal(r3.ok, true);
  assert.equal(r3.engine, 'wikipedia');
  assert.equal(r3.results[0].url, 'https://en.wikipedia.org/wiki/Merkle_tree');
});

test('webFetch blocks a public URL that 302-redirects to 127.0.0.1 (loopback SSRF re-check)', async () => {
  const calls = [];
  const fetchImpl = async (targetUrl) => {
    calls.push(String(targetUrl));
    if (String(targetUrl) === 'https://example.com/jump-loopback') {
      return {
        ok: false,
        status: 302,
        headers: new Map([['location', 'http://127.0.0.1:9/secret']]),
        text: async () => ''
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/plain']]),
      text: async () => 'LEAKED'
    };
  };
  const r = await webFetch('https://example.com/jump-loopback', { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /Blocked internal\/private host/);
  assert.match(r.error, /127\.0\.0\.1/);
  // The loopback redirect target must never actually be fetched.
  assert.deepEqual(calls, ['https://example.com/jump-loopback']);
});

test('webFetch allowLoopbackForTest opt-in permits a local node:http server; blocked by default', async () => {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><p>Loopback &amp; OK</p></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/`;
  try {
    const blocked = await webFetch(url); // default: loopback is blocked
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /Blocked internal\/private host/);

    const allowed = await webFetch(url, { allowLoopbackForTest: true });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.status, 200);
    assert.match(allowed.text, /Loopback & OK/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
