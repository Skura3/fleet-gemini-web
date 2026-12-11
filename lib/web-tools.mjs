/**
 * Zero-key multi-engine web search (Bing -> DuckDuckGo -> Wikipedia) and SSRF-guarded readable page fetcher.
 * Pure Node.js built-ins, zero external dependencies.
 */

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  reg: '®',
  copy: '©',
  trade: '™',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  laquo: '«',
  raquo: '»'
};

export function decodeHtmlEntities(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-f]+|[a-z0-9]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

export function isBlockedWebHost(hostname) {
  const h = String(hostname ?? '').replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal'
  ) {
    return true;
  }
  if (
    h === '::1' ||
    h === '::' ||
    h === '0:0:0:0:0:0:0:1' ||
    h === '0:0:0:0:0:0:0:0' ||
    h.startsWith('fe80:') ||
    h.startsWith('fc') ||
    h.startsWith('fd')
  ) {
    return true;
  }
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) {
      return isBlockedWebHost(mapped);
    }
    // Hex-encoded IPv4 mapped in IPv6 (e.g. ::ffff:7f00:1)
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1], 16);
      const lo = Number.parseInt(hexMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedWebHost(ipv4);
    }
    return true;
  }

  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  return false;
}

export function extractReadableText(htmlOrText, maxChars = 16_000) {
  const limit = Math.max(200, Math.min(100_000, Number(maxChars) || 16_000));
  let text = String(htmlOrText ?? '');
  if (!text.trim()) return { text: '', truncated: false };

  const looksHtml = /<[a-z!/][\s\S]*?>/i.test(text);
  if (looksHtml) {
    text = text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(?:script|style|noscript|svg|canvas|iframe|template)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|canvas|iframe|template)>/gi, ' ')
      .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
      .replace(/<\/?(?:p|div|section|article|header|footer|main|aside|nav|h[1-6]|li|tr|blockquote|pre|table|ul|ol)\b[^>]*>/gi, '\n')
      .replace(/<\/?(?:td|th)\b[^>]*>/gi, ' | ')
      .replace(/<[^>]+>/g, ' ');
    text = decodeHtmlEntities(text);
  }

  text = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (text.length > limit) {
    return { text: text.slice(0, limit), truncated: true };
  }
  return { text, truncated: false };
}

function validatePublicUrl(rawUrl, { allowLoopbackForTest = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (!allowLoopbackForTest && isBlockedWebHost(parsed.hostname)) {
    throw new Error(`Blocked internal/private host for SSRF protection: ${parsed.hostname}`);
  }
  return parsed;
}

export async function webFetch(
  url,
  {
    maxChars = 16_000,
    timeoutMs = 15_000,
    maxRedirects = 3,
    allowLoopbackForTest = false,
    fetchImpl = globalThis.fetch
  } = {}
) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, url: String(url || ''), status: 0, contentType: '', text: '', truncated: false, error: 'fetch unavailable' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`webFetch timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();

  try {
    let currentUrl = validatePublicUrl(url, { allowLoopbackForTest }).href;
    let resp = null;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      resp = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': DEFAULT_UA,
          accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5'
        }
      });

      const location = resp.headers?.get?.('location');
      if (resp.status >= 300 && resp.status < 400 && location) {
        if (hop === maxRedirects) {
          return {
            ok: false,
            url: currentUrl,
            status: resp.status,
            contentType: '',
            text: '',
            truncated: false,
            error: `Exceeded maximum redirects (${maxRedirects})`
          };
        }
        const nextResolved = new URL(location, currentUrl).href;
        // Re-validate redirect target against SSRF blocklist!
        currentUrl = validatePublicUrl(nextResolved, { allowLoopbackForTest }).href;
        continue;
      }
      break;
    }

    const contentType = String(resp.headers?.get?.('content-type') || '');
    const rawBody = await resp.text();

    if (!resp.ok) {
      return {
        ok: false,
        url: currentUrl,
        status: resp.status,
        contentType,
        text: '',
        truncated: false,
        error: `HTTP ${resp.status}: ${rawBody.slice(0, 240)}`
      };
    }

    if (/application\/json/i.test(contentType)) {
      const limit = Math.max(200, Math.min(100_000, Number(maxChars) || 16_000));
      let formatted = rawBody;
      try {
        formatted = JSON.stringify(JSON.parse(rawBody), null, 2);
      } catch {
        // keep raw JSON string
      }
      const truncated = formatted.length > limit;
      return {
        ok: true,
        url: currentUrl,
        status: resp.status,
        contentType,
        text: truncated ? formatted.slice(0, limit) : formatted,
        truncated,
        error: ''
      };
    }

    const extracted = extractReadableText(rawBody, maxChars);
    return {
      ok: true,
      url: currentUrl,
      status: resp.status,
      contentType,
      text: extracted.text,
      truncated: extracted.truncated,
      error: ''
    };
  } catch (err) {
    return {
      ok: false,
      url: String(url || ''),
      status: 0,
      contentType: '',
      text: '',
      truncated: false,
      error: err?.message || String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

function stripTagsClean(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function unwrapDuckDuckGoRedirect(rawHref) {
  const decoded = decodeHtmlEntities(rawHref);
  try {
    const u = new URL(decoded, 'https://html.duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) return uddg;
    return u.href;
  } catch {
    return decoded;
  }
}

function parseBingHtmlResults(html, maxResults) {
  const results = [];
  const seen = new Set();
  const blockRe = /<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let match;
  while ((match = blockRe.exec(html)) !== null && results.length < maxResults) {
    const block = match[1];
    const linkMatch = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const url = decodeHtmlEntities(linkMatch[1]).trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const title = stripTagsClean(linkMatch[2]);
    if (!title) continue;
    const snipMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block) || /<div\b[^>]*class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const snippet = snipMatch ? stripTagsClean(snipMatch[1]).slice(0, 320) : '';
    seen.add(url);
    results.push({ title, url, snippet });
  }
  return results;
}

function parseDuckDuckGoHtmlResults(html, maxResults) {
  const results = [];
  const seen = new Set();
  const linkRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets = [];
  const snipRe = /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
  let sm;
  while ((sm = snipRe.exec(html)) !== null) {
    snippets.push(stripTagsClean(sm[1]).slice(0, 320));
  }

  let idx = 0;
  let lm;
  while ((lm = linkRe.exec(html)) !== null && results.length < maxResults) {
    const url = unwrapDuckDuckGoRedirect(lm[1]).trim();
    const title = stripTagsClean(lm[2]);
    const snippet = snippets[idx] || '';
    idx += 1;
    if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url, snippet });
  }
  return results;
}

export async function webSearch(
  query,
  {
    maxResults = 6,
    timeoutMs = 12_000,
    fetchImpl = globalThis.fetch,
    endpoints = {}
  } = {}
) {
  const q = String(query ?? '').trim();
  if (!q) {
    return { ok: false, engine: '', query: '', results: [], error: 'Search query cannot be empty' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, engine: '', query: q, results: [], error: 'fetch unavailable' };
  }

  const limit = Math.max(1, Math.min(12, Number(maxResults) || 6));
  const encoded = encodeURIComponent(q);
  const bingUrl = endpoints.bing
    ? `${endpoints.bing}${endpoints.bing.includes('?') ? '&' : '?'}q=${encoded}`
    : `https://www.bing.com/search?q=${encoded}&ensearch=0`;
  const ddgUrl = endpoints.duckduckgo
    ? `${endpoints.duckduckgo}${endpoints.duckduckgo.includes('?') ? '&' : '?'}q=${encoded}`
    : `https://html.duckduckgo.com/html/?q=${encoded}`;
  const wikiUrl = endpoints.wikipedia
    ? `${endpoints.wikipedia}${endpoints.wikipedia.includes('?') ? '&' : '?'}action=opensearch&search=${encoded}&limit=${limit}&namespace=0&format=json`
    : `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encoded}&limit=${limit}&namespace=0&format=json`;

  const errors = [];

  const fetchText = async (targetUrl) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Search engine timeout')), timeoutMs);
    timer.unref?.();
    try {
      const resp = await fetchImpl(targetUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'user-agent': DEFAULT_UA,
          accept: 'text/html,application/json;q=0.9,*/*;q=0.5'
        }
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.text();
    } finally {
      clearTimeout(timer);
    }
  };

  // 1. Bing HTML
  try {
    const html = await fetchText(bingUrl);
    const results = parseBingHtmlResults(html, limit);
    if (results.length > 0) {
      return { ok: true, engine: 'bing', query: q, results, error: '' };
    }
    errors.push('bing: 0 parsed results');
  } catch (err) {
    errors.push(`bing: ${err?.message || err}`);
  }

  // 2. DuckDuckGo HTML fallback
  try {
    const html = await fetchText(ddgUrl);
    const results = parseDuckDuckGoHtmlResults(html, limit);
    if (results.length > 0) {
      return { ok: true, engine: 'duckduckgo', query: q, results, error: '' };
    }
    errors.push('duckduckgo: 0 parsed results');
  } catch (err) {
    errors.push(`duckduckgo: ${err?.message || err}`);
  }

  // 3. Wikipedia OpenSearch JSON API fallback
  try {
    const raw = await fetchText(wikiUrl);
    const data = JSON.parse(raw);
    if (Array.isArray(data) && Array.isArray(data[1]) && Array.isArray(data[3])) {
      const titles = data[1];
      const descs = Array.isArray(data[2]) ? data[2] : [];
      const urls = data[3];
      const results = [];
      for (let i = 0; i < Math.min(limit, titles.length); i++) {
        if (titles[i] && urls[i]) {
          results.push({
            title: String(titles[i]),
            url: String(urls[i]),
            snippet: String(descs[i] || '')
          });
        }
      }
      if (results.length > 0) {
        return { ok: true, engine: 'wikipedia', query: q, results, error: '' };
      }
    }
    errors.push('wikipedia: 0 results');
  } catch (err) {
    errors.push(`wikipedia: ${err?.message || err}`);
  }

  return {
    ok: false,
    engine: '',
    query: q,
    results: [],
    error: `All search engines failed (${errors.join('; ')})`
  };
}
