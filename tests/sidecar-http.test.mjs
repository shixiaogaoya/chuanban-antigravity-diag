import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/lib/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'src', 'sidecar', 'server.mjs');

test('serves native Sidecar Web UI pages, static assets, and JSON APIs in standalone mode', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-http-'));
  const mockPath = path.join(tmp, 'mock.json');
  const mockData = {
    health: { ok: true, version: VERSION, uiLang: 'zh-CN', hasWebUi: true },
    update: {
      latestVersion: '2.9.0',
      updateAvailable: true,
      checkedAt: '2026-12-02T10:00:00.000Z',
      changelog: ['Support auto-update']
    },
    config: {
      currency: 'USD',
      rememberLastTab: false,
      fxManualRate: null,
      fxFallbackRate: 7.25,
      thresholds: { maxIntervalSec: 300, minContextTok: 16000, minCacheRate: 0.5, maxDropPct: 0.3 }
    },
    fx: { rate: 7.12, mode: 'auto', source: 'open.er-api', updatedAtMs: 1796200000000, stale: false, lastError: '' },
    quota: {
      status: 'ready',
      cdpConnected: true,
      quota: {
        updatedAtSec: 1796200000,
        tier: 'Pro',
        groups: [
          {
            displayName: 'Gemini Models',
            poolKey: 'Gemini',
            buckets: [
              { bucketId: 'g-5h', window: '5h', remainingFraction: 0.85, resetSec: 1796215000 },
              { bucketId: 'g-wk', window: 'weekly', remainingFraction: 0.72, resetSec: 1796710000 }
            ]
          }
        ]
      }
    },
    query: {
      summary: {
        totalCalls: 42,
        compactionCalls: 2,
        compactionCostUsd: 1.5,
        compactionTok: 800000,
        cacheDropCalls: 1,
        cacheDropWasteUsd: 0.42,
        cacheDropLostTok: 320000,
        postCompactionCalls: 2,
        totalCostUsd: 12.34,
        inTok: 500000,
        cacheRead: 8500000,
        outTok: 120000,
        avgCacheRate: 0.944,
        bySource: { desktop: 42, cli: 0, wsl: 0 },
        forkedDuplicatesFolded: 0
      },
      poolWindowStats: { 'Gemini:weekly': { costUsd: 12.34, calls: 42 }, 'Gemini:5h': { costUsd: 1.2, calls: 6 } },
      facets: { models: ['Gemini 4 Carbon (High)'], pools: ['Gemini'] },
      pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
      scanStats: { sourceDirs: [], scannedDbs: 8, failedDbs: 0 },
      items: [
        {
          kind: 'regular',
          ts: 1796199000,
          stepIdx: 12,
          model: 'Gemini 4 Carbon (High)',
          pool: 'Gemini',
          cid: 'demo-conv-1',
          title: 'Demo API Refactor',
          projectName: 'demo-service',
          source: 'desktop',
          inTok: 4000,
          cacheRead: 96000,
          outTok: 1200,
          thinkTok: 400,
          respTok: 800,
          ctxTok: 100000,
          cacheRate: 0.96,
          deltaSec: 14,
          diagStatus: 'normal',
          costUsd: 0.041
        }
      ]
    }
  };
  fs.writeFileSync(mockPath, JSON.stringify(mockData));

  const proc = spawn(process.execPath, [serverScript, '--standalone', '--port', '0', '--mock-file', mockPath], {
    env: { ...process.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: tmp },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('standalone server startup timeout')), 6000);
      let buf = '';
      proc.stdout.on('data', (d) => {
        buf += d.toString();
        const m = buf.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.stderr.on('data', (d) => {
        buf += d.toString();
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${buf}`));
      });
    });

    for (const p of ['/', '/pane', '/global', '/preload.js', '/diag-logic.js', '/app.js', '/app.css', '/logo.svg']) {
      const r = await fetch(`${baseUrl}${p}`);
      assert.equal(r.status, 200, `GET ${p} must return 200`);
      const text = await r.text();
      assert.ok(text.length > 20);
    }

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.version, VERSION);

    const upd = await (await fetch(`${baseUrl}/api/update`)).json();
    assert.equal(upd.ok, true);
    assert.equal(upd.updateAvailable, true);
    assert.equal(upd.latestVersion, '2.9.0');

    const theme1 = await (await fetch(`${baseUrl}/api/theme`)).json();
    assert.equal(theme1.ok, true);
    assert.equal(theme1.unchanged, false);
    assert.ok(Number(theme1.seq) >= 1);

    const themeUnchanged = await (
      await fetch(`${baseUrl}/api/theme`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ since: theme1.seq })
      })
    ).json();
    assert.equal(themeUnchanged.ok, true);
    assert.equal(themeUnchanged.unchanged, true);
    assert.equal(themeUnchanged.seq, theme1.seq);

    const themeForced = await (
      await fetch(`${baseUrl}/api/theme`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ since: theme1.seq, force: true })
      })
    ).json();
    assert.equal(themeForced.ok, true);
    assert.equal(themeForced.unchanged, false);
    assert.equal(themeForced.seq, theme1.seq);

    const quota = await (await fetch(`${baseUrl}/api/quota`, { method: 'POST', body: '{}' })).json();
    assert.equal(quota.status, 'ready');
    assert.equal(quota.quota.groups[0].poolKey, 'Gemini');

    const queryRes = await (
      await fetch(`${baseUrl}/api/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rangePreset: '1h', pageSize: 50, page: 1, project: 'all', sortBy: 'cost_desc' })
      })
    ).json();
    assert.equal(queryRes.summary.totalCalls, 42);
    assert.equal(queryRes.items[0].title, 'Demo API Refactor');

    const cfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currency: 'CNY', dismissedUpdateVersion: '2.9.0' })
    });
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.config.currency, 'CNY');
    assert.equal(cfgJson.config.dismissedUpdateVersion, '2.9.0');

    // Standalone security hardening: cross-origin / oversized body / invalid JSON checks
    const evilOriginRes = await fetch(`${baseUrl}/api/quota`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(evilOriginRes.status, 403);

    const badJsonRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{broken-json'
    });
    assert.equal(badJsonRes.status, 400);

    const bigBodyRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ padding: 'x'.repeat(300 * 1024) })
    });
    assert.equal(bigBodyRes.status, 413);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
