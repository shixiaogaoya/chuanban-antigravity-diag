import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyModelPool,
  estimateCacheWasteUsd,
  estimateCallCost,
  normalizeModelLabel,
  parseCustomPricingEntries,
  resolveModelPricing
} from '../src/lib/pricing.mjs';

test('normalizes known enum IDs and slugs accurately', () => {
  assert.equal(normalizeModelLabel({ enumId: 1535 }), 'Gemini 4 Neon (XHigh)');
  assert.equal(normalizeModelLabel({ slug: 'claude-opus-5-5-medium' }), 'Claude Opus 5.5 (Medium)');
  assert.equal(classifyModelPool({ label: 'Claude Opus 5.5 (Medium)' }), 'Claude');
  assert.equal(classifyModelPool({ label: 'Gemini 4 Argon (High)' }), 'Argon');
  assert.equal(classifyModelPool({ label: 'Gemini 4 Neon (XHigh)' }), 'Gemini');
});

test('estimates call cost and supports custom tokenPricing overrides', () => {
  const c = estimateCallCost({
    inTok: 100000,
    cacheRead: 500000,
    outTok: 10000,
    model: 'Gemini 4 Neon (XHigh)',
    pool: 'Gemini'
  });
  // Neon approx rate: in=2.0, cache=0.2, out=12.0
  assert.ok(Math.abs(c.inCostUsd - 0.2) < 1e-9);
  assert.ok(Math.abs(c.cacheCostUsd - 0.1) < 1e-9);
  assert.ok(Math.abs(c.outCostUsd - 0.12) < 1e-9);
  assert.ok(Math.abs(c.costUsd - 0.42) < 1e-9);

  const custom = parseCustomPricingEntries({ neon: [10, 1, 50] });
  const r = resolveModelPricing('Gemini 4 Neon (XHigh)', 'Gemini', custom);
  assert.equal(r.custom, true);
  assert.equal(r.in, 10);

  const waste = estimateCacheWasteUsd(100000, { in: 2.0, cache: 0.2 });
  assert.ok(Math.abs(waste - 0.18) < 1e-9);
});
