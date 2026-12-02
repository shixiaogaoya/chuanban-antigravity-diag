import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readHostUiLang } from '../src/lib/config.mjs';
import {
  buildHostQuotaExpression,
  hasExpiredQuotaBucket,
  loadCachedQuota,
  mapGroupToPoolKey,
  normalizeQuotaGroups,
  saveCachedQuota
} from '../src/lib/quota.mjs';

test('normalizes Antigravity retrieveUserQuotaSummary groups and expiration state', () => {
  const rawGroups = [
    {
      displayName: 'Gemini Models',
      buckets: [
        { window: 'weekly', remaining: { case: 'remainingFraction', value: 0.75 }, resetTime: { seconds: '1800000000' } },
        { window: '5h', remaining: { case: 'remainingFraction', value: 0.98 }, resetTime: { seconds: '1799005000' } }
      ]
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { window: 'weekly', remaining: { case: 'remainingFraction', value: 0 }, resetTime: { seconds: '1800100000' } },
        { window: '5h', remaining: { case: 'remainingFraction', value: 1 }, resetTime: null }
      ]
    }
  ];

  const groups = normalizeQuotaGroups(rawGroups);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].poolKey, 'Gemini');
  assert.equal(groups[0].buckets[0].remainingFraction, 0.75);
  assert.equal(groups[0].buckets[0].resetSec, 1800000000);
  assert.equal(groups[1].poolKey, 'Claude');
  assert.equal(groups[1].buckets[0].remainingFraction, 0);
  assert.equal(mapGroupToPoolKey('Argon Preview'), 'Argon');

  assert.equal(hasExpiredQuotaBucket({ groups }, 1799000000), false);
  assert.equal(hasExpiredQuotaBucket({ groups }, 1799006000), true);
});

test('generates valid JS for CDP host quota evaluation and persists quota cache atomically', () => {
  const expr = buildHostQuotaExpression(true);
  assert.doesNotThrow(() => new Function(`return (${expr});`));
  assert.match(expr, /retrieveUserQuotaSummary\(true\)/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-quota-'));
  try {
    const sample = { updatedAtSec: 1800000000, tier: 'Pro', groups: [] };
    saveCachedQuota(tmp, sample);
    assert.deepEqual(loadCachedQuota(tmp), sample);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reads host uiLang from theme-patch user/config.json accurately', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-lang-'));
  try {
    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ installedLocale: 'zh-CN', modules: { i18n: true } }));
    assert.equal(readHostUiLang(cfgPath), 'zh-CN');

    fs.writeFileSync(cfgPath, JSON.stringify({ installedLocale: 'none', modules: { i18n: false } }));
    assert.equal(readHostUiLang(cfgPath), 'en');

    fs.writeFileSync(cfgPath, JSON.stringify({ installedLocale: 'zh-CN', modules: { i18n: false } }));
    assert.equal(readHostUiLang(cfgPath), 'en');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
