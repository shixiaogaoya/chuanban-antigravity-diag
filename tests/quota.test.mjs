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
  normalizeBankedResets,
  normalizeQuotaGroups,
  readResetSec,
  saveCachedQuota
} from '../src/lib/quota.mjs';
import {
  fetchOfficialQuotaCli,
  getCachedCliQuotaStatus,
  parseUsageJsonPayload,
  resetCliQuotaCacheForTests
} from '../src/lib/quota-cli.mjs';

test('normalizes Antigravity retrieveUserQuotaSummary groups, sentinels, bankedResets, and expiration state', () => {
  const rawGroups = [
    {
      displayName: 'Gemini Models',
      description: 'Gemini 4 Hydrogen / Neon / Carbon',
      buckets: [
        { window: 'weekly', remaining: { case: 'remainingFraction', value: 0.75 }, resetTime: { seconds: '1800000000' } },
        { window: '5h', remaining: { case: 'remainingFraction', value: 0.98 }, resetTime: { seconds: '1799005000' } }
      ]
    },
    {
      displayName: 'Third-party Models',
      buckets: [
        { bucketId: '3p-wk', window: 'weekly', remaining: { case: 'remainingFraction', value: 0 }, resetTime: { seconds: '1800100000' } },
        { bucketId: '3p-5h', window: '5h', remaining: { case: 'remainingFraction', value: 1 }, resetTime: '1970-01-01T00:00:00Z' }
      ]
    }
  ];

  const groups = normalizeQuotaGroups(rawGroups);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].poolKey, 'Gemini');
  assert.equal(groups[0].buckets[0].remainingFraction, 0.75);
  assert.equal(groups[0].buckets[0].resetSec, 1800000000);
  assert.equal(groups[1].poolKey, 'Claude'); // matched via 3p- bucketId
  assert.equal(groups[1].buckets[0].remainingFraction, 0);
  assert.equal(groups[1].buckets[1].resetSec, null); // epoch sentinel filtered
  assert.equal(readResetSec('1970-01-01T00:00:00Z'), null);
  assert.equal(mapGroupToPoolKey('Argon Preview'), 'Argon');
  assert.equal(mapGroupToPoolKey('Custom Sandbox'), 'Custom Sandbox');
  assert.equal(mapGroupToPoolKey(''), 'Other');

  const banked = normalizeBankedResets([
    { reset_id: 'bank-1', remaining_count: 2, expires_at: '2026-12-20T00:00:00Z' }
  ]);
  assert.equal(banked.length, 1);
  assert.equal(banked[0].remainingCount, 2);
  assert.ok(banked[0].expiresSec > 86400);

  assert.equal(hasExpiredQuotaBucket({ groups }, 1799000000), false);
  assert.equal(hasExpiredQuotaBucket({ groups }, 1799006000), true);
});

test('parses official agy usage --json output and enforces CLI cache/debounce/errors', async () => {
  const sampleJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        description: 'Official quota',
        groups: [
          {
            name: 'Gemini',
            description: 'Gemini 4 series',
            buckets: [
              { id: 'gem-5h', window: '5h', remaining_fraction: 0.88, reset_time: '2026-12-10T01:00:00Z' },
              { id: 'gem-wk', window: 'weekly', remaining_fraction: 0.91, reset_time: '2026-12-15T00:00:00Z' }
            ]
          }
        ],
        banked_resets: [{ reset_id: 'r1', remaining_count: 1 }]
      }
    }
  });

  const parsed = parseUsageJsonPayload(sampleJson);
  assert.equal(parsed.groups.length, 1);
  assert.equal(parsed.groups[0].poolKey, 'Gemini');
  assert.equal(parsed.groups[0].buckets[0].remainingFraction, 0.88);
  assert.equal(parsed.bankedResets.length, 1);

  resetCliQuotaCacheForTests();
  let calls = 0;
  const okExec = (_cmd, _args, _opts, cb) => {
    calls += 1;
    cb(null, sampleJson, '');
    return { pid: 123, kill() {} };
  };

  const r1 = await fetchOfficialQuotaCli({
    execFileImpl: okExec,
    resolveBinaryImpl: () => ({ cmd: '/usr/bin/agy', bare: false }),
    nowMs: 1_000_000
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.source, 'agy-cli');
  assert.equal(r1.quota.groups[0].buckets[0].remainingFraction, 0.88);
  assert.equal(calls, 1);

  const cached = getCachedCliQuotaStatus();
  assert.equal(cached.hasData, true);

  // Within 60s TTL -> serves memory cache
  const r2 = await fetchOfficialQuotaCli({
    force: false,
    execFileImpl: okExec,
    resolveBinaryImpl: () => ({ cmd: '/usr/bin/agy', bare: false }),
    nowMs: Date.now() + 1000
  });
  assert.equal(r2.fromCache, true);
  assert.equal(calls, 1);

  // Error classification test
  resetCliQuotaCacheForTests();
  const notLoggedExec = (_cmd, _args, _opts, cb) => {
    cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'Please sign in first');
    return { pid: 124, kill() {} };
  };
  const errRes = await fetchOfficialQuotaCli({
    execFileImpl: notLoggedExec,
    resolveBinaryImpl: () => ({ cmd: '/usr/bin/agy', bare: false }),
    nowMs: 2_000_000
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.errorCode, 'cli_not_logged_in');
  resetCliQuotaCacheForTests();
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

test('reads host uiLang from theme-patch user/config.json accurately (including BOM)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-lang-'));
  try {
    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgPath, '\uFEFF' + JSON.stringify({ installedLocale: 'zh-CN', modules: { i18n: true } }));
    assert.equal(readHostUiLang(cfgPath), 'zh-CN');

    fs.writeFileSync(cfgPath, JSON.stringify({ installedLocale: 'none', modules: { i18n: false } }));
    assert.equal(readHostUiLang(cfgPath), 'en');

    fs.writeFileSync(cfgPath, JSON.stringify({ uiLang: 'en', installedLocale: 'zh-CN', modules: { i18n: true } }));
    assert.equal(readHostUiLang(cfgPath), 'en');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
