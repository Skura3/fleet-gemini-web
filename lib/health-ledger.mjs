/**
 * Health ledger: target health tracking, cooldown parsing, and fallback selection.
 *
 * Pure Node.js built-ins only. All timestamps are epoch milliseconds.
 */

export const DEFAULT_COOLDOWN_MS = 300_000;
export const CONSECUTIVE_ERR_COOLDOWN_MS = 120_000;
export const MAX_CONSECUTIVE_ERRORS_BEFORE_COOLDOWN = 3;

const REDACTED = '***REDACTED***';
const MIN_SECRET_LENGTH = 6;

/** Doubao numeric model id -> model family. */
const MODEL_ID_FAMILY = new Map([
  ['12263429378', 'glm'],
  ['5104', 'glm'],
  ['10598414850', 'glm'],
  ['5101', 'deepseek'],
  ['5577991426', 'deepseek'],
  ['12259585282', 'qwen'],
  ['12259589122', 'qwen'],
  ['6038793474', 'qwen'],
  ['5102', 'kimi'],
  ['9878038274', 'kimi'],
  ['9881096450', 'kimi'],
  ['9266700802', 'minimax'],
  ['6061825794', 'step'],
  ['11543859714', 'mimo'],
  ['12364045314', 'mimo'],
  ['9', 'doubao'],
  ['4', 'doubao'],
  ['5', 'doubao'],
  ['seed-lite-7b', 'doubao']
]);

const MODEL_FAMILY_RE = /(kimi|glm|deepseek|qwen|minimax|claude|gemini|gpt|o1|o3|o4|step|mimo|doubao)/i;
/** Gemini Web (`gemini_web::pro`, `gweb-flash`, ...) is its own zero-host-quota family. */
const GEMINI_WEB_FAMILY_RE = /(^|::)(gemini[-_ ]?web|gweb)(::|[-_]|$)/;
const TRANSIENT_ERROR_RE =
  /\b(?:429|500|502|503|504)\b|rate[ _-]?limit|overloaded|timeout|timed out|aborted|ECONNRESET|fetch failed|no_available_account|冷却/i;
const COOLDOWN_HINT_RE =
  /\b(?:429|503)\b|no_available_account|冷却|rate[ _-]?limit|overloaded|too many requests|quota/i;

/**
 * Parse an explicit cooldown deadline out of an error message.
 * Supports `最早恢复=YYYY-MM-DD HH:mm:ss` and `Retry-After: <sec>`.
 * Falls back to a generic regex hint -> now + DEFAULT_COOLDOWN_MS.
 *
 * @returns {number} epoch ms strictly greater than `now`, or 0 when unknown.
 */
export function parseCooldownUntil(errorText, now = Date.now()) {
  const text = toText(errorText);
  if (!text) return 0;

  const explicit = parseChineseRecoveryStamp(text);
  if (explicit > now) return explicit;

  const retryAfter = parseRetryAfterHeader(text);
  if (retryAfter > 0) return now + retryAfter;

  if (COOLDOWN_HINT_RE.test(text)) return now + DEFAULT_COOLDOWN_MS;

  return 0;
}

/** Whether an error is worth retrying elsewhere rather than failing hard. */
export function isTransientOrFallbackError(errorText) {
  const text = toText(errorText);
  if (!text) return false;
  return TRANSIENT_ERROR_RE.test(text);
}

/**
 * Map a target reference or model name onto a coarse model family.
 * `doubao::12263429378#high` -> 'glm'. Unknown inputs yield ''.
 */
export function normalizeModelFamily(targetOrModel) {
  const raw = toText(targetOrModel).trim().toLowerCase();
  if (!raw) return '';

  // Checked before the generic `gemini` regex so web quota never shares the Antigravity family.
  if (GEMINI_WEB_FAMILY_RE.test(raw)) return 'gemini-web';

  const base = raw.includes('::') ? raw.slice(raw.lastIndexOf('::') + 2) : raw;
  const key = base.split('#')[0].trim().replace(/\s+/g, '');

  if (MODEL_ID_FAMILY.has(key)) return MODEL_ID_FAMILY.get(key);
  if (MODEL_ID_FAMILY.has(base.split('#')[0].trim())) {
    return MODEL_ID_FAMILY.get(base.split('#')[0].trim());
  }

  const match = raw.match(MODEL_FAMILY_RE);
  return match ? match[1].toLowerCase() : '';
}

/**
 * Replace configured API keys and `sk-` tokens with a placeholder.
 */
export function redactSecrets(text, settings = {}) {
  const source = toText(text);
  if (!source) return source;

  const secrets = collectSecrets(settings);
  let output = source;
  for (const secret of secrets) {
    output = output.split(secret).join(REDACTED);
  }
  return output.replace(/sk-[a-zA-Z0-9_-]{12,}/g, REDACTED);
}

/** Record a successful call: resets error counters and refreshes the EWMA. */
export function computeSuccessRecord(prev, latencyMs, now = Date.now()) {
  const latency = Number(latencyMs);
  const safeLatency = Number.isFinite(latency) && latency >= 0 ? latency : 0;
  const previousEwma = Number(prev?.ewmaMs);

  return {
    status: 'ok',
    latencyMs: safeLatency,
    ewmaMs:
      Number.isFinite(previousEwma) && previousEwma > 0
        ? Math.round(previousEwma * 0.7 + safeLatency * 0.3)
        : safeLatency,
    okCount: toCount(prev?.okCount) + 1,
    errorCount: toCount(prev?.errorCount),
    consecutiveErrors: 0,
    cooldownUntil: 0,
    lastError: '',
    updatedAt: now
  };
}

/** Record a failed call: bumps error counters and derives a cooldown window. */
export function computeFailureRecord(prev, errorMessage, now = Date.now()) {
  const consecutiveErrors = toCount(prev?.consecutiveErrors) + 1;
  const errorText = toText(errorMessage).slice(0, 1000);

  const parsed = parseCooldownUntil(errorText, now);
  const cooldownUntil =
    parsed > 0
      ? parsed
      : consecutiveErrors >= MAX_CONSECUTIVE_ERRORS_BEFORE_COOLDOWN
        ? now + CONSECUTIVE_ERR_COOLDOWN_MS
        : 0;

  const previousEwma = Number(prev?.ewmaMs);

  return {
    status: cooldownUntil > now ? 'cooldown' : 'error',
    latencyMs: toCount(prev?.latencyMs),
    ewmaMs: Number.isFinite(previousEwma) && previousEwma > 0 ? previousEwma : 0,
    okCount: toCount(prev?.okCount),
    errorCount: toCount(prev?.errorCount) + 1,
    consecutiveErrors,
    cooldownUntil,
    lastError: errorText,
    updatedAt: now
  };
}

/**
 * Choose the healthiest fallback target for a failed one.
 *
 * Ordering: roleFallbacks declared order -> same model family -> status 'ok'
 * -> lowest EWMA latency. Excluded / disabled / cooling targets are skipped.
 *
 * @returns {string} target reference, or '' when nothing is usable.
 */
export function pickHealthyFallback({
  failedTarget,
  roleFallbacks = [],
  candidateTargets = [],
  healthMap = {},
  excludeTargets = new Set(),
  isTargetEnabled = () => true,
  now = Date.now()
} = {}) {
  const excluded = toExcludedSet(excludeTargets);
  if (failedTarget) excluded.add(failedTarget);

  const roleOrder = new Map();
  for (const target of asArray(roleFallbacks)) {
    if (!roleOrder.has(target)) roleOrder.set(target, roleOrder.size);
  }

  const pool = [];
  const seen = new Set();
  for (const target of [...asArray(candidateTargets), ...asArray(roleFallbacks)]) {
    if (!target || seen.has(target) || excluded.has(target)) continue;
    seen.add(target);
    if (!isTargetEnabled(target)) continue;

    const entry = healthMap[target] || {};
    if (isCooling(entry, now)) continue;

    pool.push({ target, entry });
  }

  if (pool.length === 0) return '';

  const failedFamily = failedTarget ? normalizeModelFamily(failedTarget) : '';

  const scored = pool.map(({ target, entry }) => {
    const inRole = roleOrder.has(target);
    const family = normalizeModelFamily(target);
    const sameFamily = Boolean(failedFamily) && family === failedFamily && Boolean(family);

    return {
      target,
      roleTier: inRole ? 0 : 1,
      roleIndex: inRole ? roleOrder.get(target) : Number.POSITIVE_INFINITY,
      familyTier: sameFamily ? 0 : 1,
      statusTier: entry.status === 'ok' ? 0 : 1,
      ewma: Number.isFinite(Number(entry.ewmaMs)) ? Number(entry.ewmaMs) : Number.POSITIVE_INFINITY
    };
  });

  scored.sort(compareCandidates);
  return scored[0].target;
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function compareCandidates(a, b) {
  return (
    a.roleTier - b.roleTier ||
    a.roleIndex - b.roleIndex ||
    a.familyTier - b.familyTier ||
    a.statusTier - b.statusTier ||
    a.ewma - b.ewma ||
    (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)
  );
}

function isCooling(entry, now) {
  const until = Number(entry?.cooldownUntil);
  if (Number.isFinite(until)) return until > now;
  return entry?.status === 'cooldown';
}

function parseChineseRecoveryStamp(text) {
  const match = text.match(
    /最早恢复\s*[=:：]\s*(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/
  );
  if (!match) return 0;

  const [, y, mo, d, h, mi, s] = match;
  const stamp = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    s ? Number(s) : 0
  ).getTime();

  return Number.isFinite(stamp) ? stamp : 0;
}

function parseRetryAfterHeader(text) {
  const match = text.match(/retry[-_ ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds|秒)?/i);
  if (!match) return 0;

  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;

  const unit = (match[2] || 's').toLowerCase();
  if (unit === 'ms') return value;
  if (unit === '秒' || unit.startsWith('sec') || unit === 's') return value * 1000;
  return value * 1000;
}

function collectSecrets(settings) {
  const found = new Set();
  const push = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length < MIN_SECRET_LENGTH) return;
    found.add(trimmed);
  };

  for (const provider of Object.values(settings?.providers || {})) {
    push(provider?.apiKey);
  }
  for (const provider of asArray(settings?.customProviders)) {
    push(provider?.apiKey);
  }
  for (const slot of Object.values(settings?.multimodalSlots || {})) {
    push(slot?.apiKey);
  }

  // Longest first so a key containing another key is fully redacted.
  return [...found].sort((a, b) => b.length - a.length);
}

function toExcludedSet(excludeTargets) {
  if (excludeTargets instanceof Set) return new Set(excludeTargets);
  return new Set(asArray(excludeTargets));
}

function asArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean);
  if (value instanceof Set) return [...value].filter(Boolean);
  return [value];
}

function toCount(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function toText(value) {
  if (value == null) return '';
  if (value instanceof Error) return String(value.message || value);
  return String(value);
}
