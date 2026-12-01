import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FX_TTL_MS, getFxRate } from '../src/lib/fx.mjs';

test('caches live FX for 24h, supports manual override, and falls back when offline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-fx-'));
  try {
    let fetchCount = 0;
    const mockFetchOk = async () => {
      fetchCount += 1;
      return {
        ok: true,
        json: async () => ({ rates: { CNY: 7.21 } })
      };
    };

    const r1 = await getFxRate(dir, { fxFallbackRate: 7.25 }, { nowMs: 1_000_000, fetchImpl: mockFetchOk });
    assert.equal(r1.rate, 7.21);
    assert.equal(r1.mode, 'auto');
    assert.equal(r1.stale, false);
    assert.equal(fetchCount, 1);

    // Within 24h -> serves disk cache without network call
    const r2 = await getFxRate(dir, { fxFallbackRate: 7.25 }, { nowMs: 1_000_000 + 3600_000, fetchImpl: mockFetchOk });
    assert.equal(r2.rate, 7.21);
    assert.equal(fetchCount, 1);

    // After 24h & offline -> falls back to stale cached 7.21
    const mockFail = async () => {
      throw new Error('offline');
    };
    const r3 = await getFxRate(
      dir,
      { fxFallbackRate: 7.25 },
      { nowMs: 1_000_000 + FX_TTL_MS + 1000, fetchImpl: mockFail }
    );
    assert.equal(r3.rate, 7.21);
    assert.equal(r3.stale, true);

    // Manual override beats cache & network
    const r4 = await getFxRate(
      dir,
      { fxManualRate: 7.33, fxFallbackRate: 7.25 },
      { nowMs: 1_000_000 + FX_TTL_MS + 1000, fetchImpl: mockFail }
    );
    assert.equal(r4.rate, 7.33);
    assert.equal(r4.mode, 'manual');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
