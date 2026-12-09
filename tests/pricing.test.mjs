import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyModelPool,
  estimateCacheWasteUsd,
  estimateCallCost,
  getModelContextWindow,
  loadChuanbanTokenPricing,
  normalizeModelLabel,
  parseCustomPricingEntries,
  resolveModelPricing
} from '../src/lib/pricing.mjs';

test('normalizes all known enum IDs and slugs accurately', () => {
  assert.equal(normalizeModelLabel({ enumId: 1535 }), 'Gemini 4 Neon (XHigh)');
  assert.equal(normalizeModelLabel({ enumId: 1531 }), 'Gemini 4 Hydrogen (Extra High)');
  assert.equal(normalizeModelLabel({ enumId: 1402 }), 'Claude Opus 5.5 (High)');
  assert.equal(normalizeModelLabel({ enumId: 1667 }), 'Orchestrator (Carbon)');
  assert.equal(normalizeModelLabel({ enumId: 342 }), 'GPT-OSS 120B (Medium)');
  assert.equal(normalizeModelLabel({ slug: 'claude-opus-5-5-medium' }), 'Claude Opus 5.5 (Medium)');
  assert.equal(classifyModelPool({ label: 'Claude Opus 5.5 (Medium)' }), 'Claude');
  assert.equal(classifyModelPool({ label: 'Gemini 4 Argon (High)' }), 'Argon');
  assert.equal(classifyModelPool({ label: 'Gemini 4 Neon (XHigh)' }), 'Gemini');
});

test('estimates call cost with updated Gemini 4 standard rates and supports custom/BOM tokenPricing overrides', () => {
  const neon = estimateCallCost({
    inTok: 100000,
    cacheRead: 500000,
    outTok: 10000,
    model: 'Gemini 4 Neon (XHigh)',
    pool: 'Gemini'
  });
  // Neon standard rate: in=3.0, cache=0.15, out=15.0
  assert.ok(Math.abs(neon.inCostUsd - 0.3) < 1e-9);
  assert.ok(Math.abs(neon.cacheCostUsd - 0.075) < 1e-9);
  assert.ok(Math.abs(neon.outCostUsd - 0.15) < 1e-9);
  assert.ok(Math.abs(neon.costUsd - 0.525) < 1e-9);
  assert.equal(neon.approx, false);

  const hyd = resolveModelPricing('Gemini 4 Hydrogen (Extra High)', 'Gemini');
  assert.deepEqual({ in: hyd.in, cache: hyd.cache, out: hyd.out, approx: hyd.approx }, { in: 1.5, cache: 0.075, out: 7.5, approx: false });

  const carb = resolveModelPricing('Gemini 4 Carbon (High)', 'Gemini');
  assert.deepEqual({ in: carb.in, cache: carb.cache, out: carb.out, approx: carb.approx }, { in: 4.0, cache: 0.2, out: 20.0, approx: false });

  const orch = resolveModelPricing('Orchestrator (Carbon)', 'Gemini');
  assert.equal(orch.in, 4.0);
  assert.equal(orch.approx, true);

  const custom = parseCustomPricingEntries({ neon: [10, 1, 50] });
  const r = resolveModelPricing('Gemini 4 Neon (XHigh)', 'Gemini', custom);
  assert.equal(r.custom, true);
  assert.equal(r.in, 10);

  const waste = estimateCacheWasteUsd(100000, neon.rate);
  assert.ok(Math.abs(waste - 0.285) < 1e-9);

  assert.equal(getModelContextWindow('Gemini 4 Neon (XHigh)', 'Gemini'), 1000000);
  assert.equal(getModelContextWindow('Claude Opus 5.5 (High)', 'Claude'), 200000);
  assert.equal(getModelContextWindow('GPT-OSS 120B (Medium)', 'Claude'), 128000);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-bom-price-'));
  try {
    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgPath, '\uFEFF' + JSON.stringify({ tokenPricing: { 'custom-x': [6, 0.5, 18] } }), 'utf8');
    const loaded = loadChuanbanTokenPricing(cfgPath);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].rate.in, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
