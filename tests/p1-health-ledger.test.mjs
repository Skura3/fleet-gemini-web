import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONSECUTIVE_ERR_COOLDOWN_MS,
  DEFAULT_COOLDOWN_MS,
  computeFailureRecord,
  computeSuccessRecord,
  isTransientOrFallbackError,
  normalizeModelFamily,
  parseCooldownUntil,
  pickHealthyFallback,
  redactSecrets
} from '../lib/health-ledger.mjs';

const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime();

test('exposes the contract cooldown constants', () => {
  assert.equal(DEFAULT_COOLDOWN_MS, 300_000);
  assert.equal(CONSECUTIVE_ERR_COOLDOWN_MS, 120_000);
});

test('computeSuccessRecord seeds the EWMA on the first success', () => {
  const record = computeSuccessRecord(undefined, 1500, NOW);

  assert.equal(record.status, 'ok');
  assert.equal(record.latencyMs, 1500);
  assert.equal(record.ewmaMs, 1500);
  assert.equal(record.okCount, 1);
  assert.equal(record.errorCount, 0);
  assert.equal(record.consecutiveErrors, 0);
  assert.equal(record.cooldownUntil, 0);
  assert.equal(record.lastError, '');
  assert.equal(record.updatedAt, NOW);
});

test('computeSuccessRecord applies a 0.7 / 0.3 EWMA and resets failure state', () => {
  const prev = {
    status: 'cooldown',
    latencyMs: 4000,
    ewmaMs: 1000,
    okCount: 3,
    errorCount: 2,
    consecutiveErrors: 2,
    cooldownUntil: NOW + 60_000,
    lastError: 'HTTP 429'
  };

  const record = computeSuccessRecord(prev, 2000, NOW + 1000);

  // 1000 * 0.7 + 2000 * 0.3 = 1300
  assert.equal(record.ewmaMs, 1300);
  assert.equal(record.okCount, 4);
  assert.equal(record.errorCount, 2);
  assert.equal(record.consecutiveErrors, 0);
  assert.equal(record.cooldownUntil, 0);
  assert.equal(record.status, 'ok');
  assert.equal(record.lastError, '');
  assert.equal(record.updatedAt, NOW + 1000);

  const rounded = computeSuccessRecord({ ewmaMs: 1000 }, 1010, NOW);
  assert.equal(rounded.ewmaMs, 1003); // 700 + 303
});

test('parseCooldownUntil reads the Chinese 最早恢复 timestamp', () => {
  const errorText = '上游账号耗尽，最早恢复=2026-12-10 13:30:00';
  const expected = new Date(2026, 11, 10, 13, 30, 0).getTime();

  assert.equal(parseCooldownUntil(errorText, NOW), expected);

  const withColon = '最早恢复：2026-12-10 13:30:00';
  assert.equal(parseCooldownUntil(withColon, NOW), expected);

  const past = parseCooldownUntil('最早恢复=2026-12-10 11:00:00', NOW);
  assert.equal(past, 0, 'a stamp already in the past must not produce a cooldown');
});

test('parseCooldownUntil reads Retry-After seconds', () => {
  assert.equal(parseCooldownUntil('HTTP 503\nRetry-After: 120', NOW), NOW + 120_000);
  assert.equal(parseCooldownUntil('retry-after: 45', NOW), NOW + 45_000);
  assert.equal(parseCooldownUntil('Retry-After: 2.5', NOW), NOW + 2500);
});

test('parseCooldownUntil falls back to the default window on cooldown hints', () => {
  assert.equal(parseCooldownUntil('HTTP 429 Too Many Requests', NOW), NOW + DEFAULT_COOLDOWN_MS);
  assert.equal(parseCooldownUntil('503 Service Unavailable', NOW), NOW + DEFAULT_COOLDOWN_MS);
  assert.equal(parseCooldownUntil('no_available_account', NOW), NOW + DEFAULT_COOLDOWN_MS);
  assert.equal(parseCooldownUntil('账号池冷却中', NOW), NOW + DEFAULT_COOLDOWN_MS);
  assert.equal(parseCooldownUntil('rate_limit exceeded', NOW), NOW + DEFAULT_COOLDOWN_MS);
  assert.equal(parseCooldownUntil('rate limit exceeded', NOW), NOW + DEFAULT_COOLDOWN_MS);
  assert.equal(parseCooldownUntil('provider overloaded', NOW), NOW + DEFAULT_COOLDOWN_MS);
  assert.equal(parseCooldownUntil('exceeded quota', NOW), NOW + DEFAULT_COOLDOWN_MS);
});

test('parseCooldownUntil returns 0 for unrelated errors', () => {
  assert.equal(parseCooldownUntil('ENOENT: no such file or directory', NOW), 0);
  assert.equal(parseCooldownUntil('', NOW), 0);
  assert.equal(parseCooldownUntil(undefined, NOW), 0);
  assert.ok(parseCooldownUntil('429', NOW) > NOW);
});

test('isTransientOrFallbackError matches retryable failures only', () => {
  for (const text of [
    'HTTP 429',
    'status 500',
    '502 Bad Gateway',
    '503 Service Unavailable',
    '504 Gateway Timeout',
    'rate_limit reached',
    'server overloaded',
    'request timeout',
    'connection timed out',
    'request aborted',
    'read ECONNRESET',
    'TypeError: fetch failed',
    'no_available_account',
    '账号冷却'
  ]) {
    assert.equal(isTransientOrFallbackError(text), true, `expected transient: ${text}`);
  }

  for (const text of ['syntax error', 'ENOENT', '', 'auth failed']) {
    assert.equal(isTransientOrFallbackError(text), false, `expected fatal: ${text}`);
  }
});

test('normalizeModelFamily maps Doubao numeric ids to families', () => {
  const cases = {
    '12263429378': 'glm',
    '5104': 'glm',
    '10598414850': 'glm',
    '5101': 'deepseek',
    '5577991426': 'deepseek',
    '12259585282': 'qwen',
    '12259589122': 'qwen',
    '6038793474': 'qwen',
    '5102': 'kimi',
    '9878038274': 'kimi',
    '9881096450': 'kimi',
    '9266700802': 'minimax',
    '6061825794': 'step',
    '11543859714': 'mimo',
    '12364045314': 'mimo',
    '9': 'doubao',
    '4': 'doubao',
    '5': 'doubao',
    'seed-lite-7b': 'doubao',
    'doubao::12263429378': 'glm',
    'doubao::5101#low': 'deepseek',
    'agy::gemini-4-neon-high': 'gemini',
    'agy::claude-opus-5-5-high': 'claude',
    'kimi-k3.1-pro': 'kimi',
    'unknown-model': ''
  };

  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(normalizeModelFamily(input), expected, `family for ${input}`);
  }
});

test('redactSecrets scrubs configured keys and sk- tokens', () => {
  const settings = {
    providers: {
      deepseek: { apiKey: 'plain-provider-key-1' },
      doubao: { apiKey: '' }
    },
    customProviders: [{ apiKey: 'custom-provider-key-2' }],
    multimodalSlots: {
      image: { apiKey: 'slot-image-key-3' },
      video: { apiKey: 'abc' }
    }
  };

  const text = [
    'provider=plain-provider-key-1',
    'custom=custom-provider-key-2',
    'slot=slot-image-key-3',
    'inline sk-abcdefghijklmnopqrstuvwxyz',
    'short=abc'
  ].join(' | ');

  const redacted = redactSecrets(text, settings);

  assert.ok(!redacted.includes('plain-provider-key-1'));
  assert.ok(!redacted.includes('custom-provider-key-2'));
  assert.ok(!redacted.includes('slot-image-key-3'));
  assert.ok(!redacted.includes('sk-abcdefghijklmnopqrstuvwxyz'));
  assert.equal(redacted.match(/\*\*\*REDACTED\*\*\*/g).length, 4);
  assert.ok(redacted.includes('short=abc'), 'keys shorter than 6 chars are left alone');
  assert.ok(redacted.includes('provider='), 'surrounding text is preserved');

  assert.equal(redactSecrets('sk-short', settings), 'sk-short');
  assert.equal(redactSecrets('', settings), '');
});

test('computeFailureRecord starts a cooldown after 3 consecutive errors', () => {
  const first = computeFailureRecord(undefined, 'boom', NOW);
  assert.equal(first.status, 'error');
  assert.equal(first.consecutiveErrors, 1);
  assert.equal(first.cooldownUntil, 0);
  assert.equal(first.errorCount, 1);
  assert.equal(first.lastError, 'boom');

  const second = computeFailureRecord(first, 'boom again', NOW);
  assert.equal(second.consecutiveErrors, 2);
  assert.equal(second.cooldownUntil, 0);
  assert.equal(second.status, 'error');

  const third = computeFailureRecord(second, 'boom third', NOW);
  assert.equal(third.consecutiveErrors, 3);
  assert.equal(third.cooldownUntil, NOW + CONSECUTIVE_ERR_COOLDOWN_MS);
  assert.equal(third.status, 'cooldown');
  assert.equal(third.errorCount, 3);
  assert.equal(third.okCount, 0);
});

test('computeFailureRecord prefers an explicit cooldown over the error count', () => {
  const prev = { okCount: 5, errorCount: 0, consecutiveErrors: 0, ewmaMs: 800 };
  const record = computeFailureRecord(prev, 'HTTP 429 Retry-After: 90', NOW);

  assert.equal(record.consecutiveErrors, 1);
  assert.equal(record.cooldownUntil, NOW + 90_000);
  assert.equal(record.status, 'cooldown');
  assert.equal(record.okCount, 5);
  assert.equal(record.ewmaMs, 800, 'EWMA is preserved across failures');

  const stamped = computeFailureRecord(prev, '最早恢复=2026-12-10 14:00:00', NOW);
  assert.equal(stamped.cooldownUntil, new Date(2026, 11, 10, 14, 0, 0).getTime());
});

test('computeFailureRecord keeps an error status for non-cooldown failures', () => {
  const record = computeFailureRecord({ consecutiveErrors: 0 }, 'ENOENT missing binary', NOW);
  assert.equal(record.status, 'error');
  assert.equal(record.cooldownUntil, 0);
});

test('pickHealthyFallback honours roleFallbacks declaration order first', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'doubao::12263429378',
    roleFallbacks: ['doubao::5577991426', 'doubao::12259585282'],
    candidateTargets: ['doubao::12259585282', 'doubao::5577991426'],
    healthMap: {
      'doubao::5577991426': { status: 'ok', ewmaMs: 900 },
      'doubao::12259585282': { status: 'ok', ewmaMs: 100 }
    },
    now: NOW
  });

  assert.equal(picked, 'doubao::5577991426');
});

test('pickHealthyFallback skips cooling, excluded, disabled, and the failed target', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'doubao::5101',
    roleFallbacks: ['doubao::5101', 'doubao::5102', 'doubao::5104'],
    candidateTargets: ['doubao::5101', 'doubao::5102', 'doubao::5104', 'doubao::9266700802'],
    healthMap: {
      'doubao::5102': { status: 'cooldown', cooldownUntil: NOW + 10_000 },
      'doubao::5104': { status: 'ok', ewmaMs: 300 },
      'doubao::9266700802': { status: 'ok', ewmaMs: 50 }
    },
    excludeTargets: new Set(['doubao::9266700802']),
    now: NOW
  });

  assert.equal(picked, 'doubao::5104');
});

test('pickHealthyFallback respects isTargetEnabled', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'doubao::5101',
    roleFallbacks: ['doubao::5102', 'doubao::5104'],
    healthMap: {
      'doubao::5102': { status: 'ok', ewmaMs: 100 },
      'doubao::5104': { status: 'ok', ewmaMs: 200 }
    },
    isTargetEnabled: (target) => target !== 'doubao::5102',
    now: NOW
  });

  assert.equal(picked, 'doubao::5104');
});

test('pickHealthyFallback prefers the same model family outside roleFallbacks', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'doubao::12263429378', // glm
    candidateTargets: ['doubao::5101', 'doubao::5104'],
    healthMap: {
      'doubao::5101': { status: 'ok', ewmaMs: 100 }, // deepseek, fastest
      'doubao::5104': { status: 'error', ewmaMs: 900 } // glm, slow, errored
    },
    now: NOW
  });

  assert.equal(picked, 'doubao::5104');
});

test('pickHealthyFallback prefers status ok over a faster erroring target', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'agy::gemini-pro-orchestrator', // gemini: no family match available
    candidateTargets: ['doubao::5101', 'doubao::5577991426'],
    healthMap: {
      'doubao::5101': { status: 'error', ewmaMs: 50 },
      'doubao::5577991426': { status: 'ok', ewmaMs: 800 }
    },
    now: NOW
  });

  assert.equal(picked, 'doubao::5577991426');
});

test('pickHealthyFallback breaks ties on the lowest EWMA', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'agy::claude-opus-5-5-high',
    candidateTargets: ['doubao::5102', 'doubao::9878038274', 'doubao::9881096450'],
    healthMap: {
      'doubao::5102': { status: 'ok', ewmaMs: 1200 },
      'doubao::9878038274': { status: 'ok', ewmaMs: 400 },
      'doubao::9881096450': { status: 'ok', ewmaMs: 900 }
    },
    now: NOW
  });

  assert.equal(picked, 'doubao::9878038274');
});

test('pickHealthyFallback treats a stale cooldown timestamp as healthy', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'doubao::5101',
    candidateTargets: ['doubao::5102'],
    healthMap: {
      'doubao::5102': { status: 'cooldown', cooldownUntil: NOW - 1, ewmaMs: 300 }
    },
    now: NOW
  });

  assert.equal(picked, 'doubao::5102');
});

test('pickHealthyFallback returns an empty string when nothing is usable', () => {
  assert.equal(
    pickHealthyFallback({
      failedTarget: 'doubao::5101',
      candidateTargets: ['doubao::5102'],
      healthMap: { 'doubao::5102': { status: 'cooldown', cooldownUntil: NOW + 60_000 } },
      now: NOW
    }),
    ''
  );

  assert.equal(pickHealthyFallback({ now: NOW }), '');
  assert.equal(pickHealthyFallback({ failedTarget: 'doubao::5101', now: NOW }), '');
});

test('pickHealthyFallback accepts an array for excludeTargets', () => {
  const picked = pickHealthyFallback({
    failedTarget: 'doubao::5101',
    candidateTargets: ['doubao::5102', 'doubao::5104'],
    healthMap: {
      'doubao::5102': { status: 'ok', ewmaMs: 100 },
      'doubao::5104': { status: 'ok', ewmaMs: 200 }
    },
    excludeTargets: ['doubao::5102'],
    now: NOW
  });

  assert.equal(picked, 'doubao::5104');
});
