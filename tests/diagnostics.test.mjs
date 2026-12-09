import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeConversationCalls, queryDiagnosticsDataset } from '../src/lib/diagnostics.mjs';

test('flags short-interval cache drop while suppressing post-compaction, model-switch, >5m, and <16K', () => {
  const baseTs = 1796000000;
  const calls = [
    {
      kind: 'regular',
      stepIdx: 1,
      gIdx: 0,
      ts: baseTs,
      model: 'Gemini 4 Neon (XHigh)',
      pool: 'Gemini',
      reqId: 'r1',
      inTok: 20000,
      cacheRead: 0,
      outTok: 500
    },
    // 2. Normal cached turn (+30s, 90% cache hit)
    {
      kind: 'regular',
      stepIdx: 3,
      gIdx: 1,
      ts: baseTs + 30,
      model: 'Gemini 4 Neon (XHigh)',
      pool: 'Gemini',
      reqId: 'r2',
      inTok: 3000,
      cacheRead: 27000,
      outTok: 500
    },
    // 3. Short-interval cache drop (+60s, Ctx 30K, hit dropped from 90% to 10%) -> SHOULD FLAG
    {
      kind: 'regular',
      stepIdx: 5,
      gIdx: 2,
      ts: baseTs + 90,
      model: 'Gemini 4 Neon (XHigh)',
      pool: 'Gemini',
      reqId: 'r3',
      inTok: 27000,
      cacheRead: 3000,
      outTok: 600
    },
    // 4. Billed compaction step_type=23 -> diagStatus='compaction'
    {
      kind: 'compaction',
      stepIdx: 6,
      gIdx: -1,
      ts: baseTs + 110,
      durSec: 40,
      model: 'Gemini 4 Neon (XHigh)',
      pool: 'Gemini',
      reqId: 'r4-comp',
      inTok: 5000,
      cacheRead: 50000,
      outTok: 4000
    },
    // 5. Post-compaction rebuild (+125s, cache=0) -> SHOULD BE 'post_compaction', NOT flagged!
    {
      kind: 'regular',
      stepIdx: 8,
      gIdx: 3,
      ts: baseTs + 125,
      model: 'Gemini 4 Neon (XHigh)',
      pool: 'Gemini',
      reqId: 'r5',
      inTok: 40000,
      cacheRead: 0,
      outTok: 800
    },
    // 6. Model switch (+140s, cache=0) -> SHOULD BE 'model_switch', NOT flagged!
    {
      kind: 'regular',
      stepIdx: 10,
      gIdx: 4,
      ts: baseTs + 140,
      model: 'Claude Opus 5.5 (Medium)',
      pool: 'Claude',
      reqId: 'r6',
      inTok: 42000,
      cacheRead: 0,
      outTok: 700
    },
    // 7. Interval > 300s (+500s, cache=0) -> SHOULD BE 'normal' (expired TTL), NOT flagged!
    {
      kind: 'regular',
      stepIdx: 12,
      gIdx: 5,
      ts: baseTs + 640,
      model: 'Claude Opus 5.5 (Medium)',
      pool: 'Claude',
      reqId: 'r7',
      inTok: 43000,
      cacheRead: 0,
      outTok: 400
    },
    // 8. Context < 16K (+660s, same model, cache=0) -> SHOULD BE 'normal', NOT flagged!
    {
      kind: 'regular',
      stepIdx: 14,
      gIdx: 6,
      ts: baseTs + 660,
      model: 'Claude Opus 5.5 (Medium)',
      pool: 'Claude',
      reqId: 'r8',
      inTok: 8000,
      cacheRead: 0,
      outTok: 200
    }
  ];

  // Also test unbilled compaction marker between step 14 and step 16
  const markers = [{ stepIdx: 15, ts: baseTs + 670 }];
  calls.push({
    kind: 'regular',
    stepIdx: 16,
    gIdx: 7,
    ts: baseTs + 680,
    model: 'Claude Opus 5.5 (Medium)',
    pool: 'Claude',
    reqId: 'r9',
    inTok: 30000,
    cacheRead: 0,
    outTok: 500
  });

  const out = analyzeConversationCalls(calls, markers);
  const byReq = Object.fromEntries(out.map((x) => [x.reqId, x]));

  assert.equal(byReq.r1.diagStatus, 'cold_start');
  assert.equal(byReq.r2.diagStatus, 'normal');
  assert.equal(byReq.r3.diagStatus, 'cache_drop');
  assert.ok(byReq.r3.wasteUsd > 0);
  assert.equal(byReq['r4-comp'].diagStatus, 'compaction');
  assert.equal(byReq.r5.diagStatus, 'post_compaction');
  assert.equal(byReq.r6.diagStatus, 'model_switch');
  assert.equal(byReq.r7.diagStatus, 'normal');
  assert.equal(byReq.r8.diagStatus, 'normal');
  assert.equal(byReq.r9.diagStatus, 'post_compaction');
});

test('deduplicates forked conversations sharing reqId when dedupeForks=true', () => {
  const ts = 1796001000;
  const convA = {
    cid: 'aaa',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: 'Main',
    projectName: 'P1',
    projectKey: 'p1',
    rawCalls: [
      { kind: 'regular', stepIdx: 1, gIdx: 0, ts, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'dup-1', inTok: 1000, cacheRead: 20000, outTok: 200 }
    ],
    compactionMarkers: []
  };
  const convB = {
    cid: 'bbb',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: 'Fork',
    projectName: 'P1',
    projectKey: 'p1',
    rawCalls: [
      { kind: 'regular', stepIdx: 1, gIdx: 0, ts, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'dup-1', inTok: 1000, cacheRead: 20000, outTok: 200 }
    ],
    compactionMarkers: []
  };

  const deduped = queryDiagnosticsDataset([convA, convB], { rangePreset: 'all', dedupeForks: true }, { nowSec: ts + 10 });
  assert.equal(deduped.summary.totalCalls, 1);
  assert.equal(deduped.summary.forkedDuplicatesFolded, 1);

  const raw = queryDiagnosticsDataset([convA, convB], { rangePreset: 'all', dedupeForks: false }, { nowSec: ts + 10 });
  assert.equal(raw.summary.totalCalls, 2);
});

test('computes poolWindowStats in single pass and stays consistent across dbSig cache hits', () => {
  const ts = 1796002000;
  const conv = {
    cid: 'sig-conv-1',
    dbPath: '/tmp/sig-conv-1.db',
    dbSig: '1000:2048|0:0',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: 'Sig Test',
    projectName: 'P1',
    projectKey: 'p1',
    rawCalls: [
      { kind: 'regular', stepIdx: 1, gIdx: 0, ts: ts - 1000, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 's1', inTok: 100000, cacheRead: 0, outTok: 0 },
      { kind: 'regular', stepIdx: 2, gIdx: 1, ts: ts - 100, model: 'Claude Opus 5.5 (Medium)', pool: 'Claude', reqId: 's2', inTok: 100000, cacheRead: 0, outTok: 0 }
    ],
    compactionMarkers: []
  };

  const p1 = queryDiagnosticsDataset(
    [conv],
    {
      rangePreset: '5h',
      poolWindows: [
        { pool: 'Gemini', sinceSec: ts - 500 },
        { pool: 'Claude', sinceSec: ts - 500 }
      ]
    },
    { nowSec: ts }
  );
  // First call filters out ts-1000 for Gemini window (ts-500), keeps Claude call
  assert.equal(p1.poolWindowStats.Gemini.calls, 0);
  assert.equal(p1.poolWindowStats.Claude.calls, 1);
  assert.ok(p1.poolWindowStats.Claude.costUsd > 0);

  // Second call hits analyzedConvCache and must match identically; also verify custom key support
  const p2 = queryDiagnosticsDataset(
    [conv],
    {
      rangePreset: '5h',
      poolWindows: [
        { key: 'Gemini:weekly', pool: 'Gemini', sinceSec: ts - 2000 },
        { key: 'Gemini:5h', pool: 'Gemini', sinceSec: ts - 500 },
        { key: 'Claude:5h', pool: 'Claude', sinceSec: ts - 500 }
      ]
    },
    { nowSec: ts }
  );
  assert.equal(p2.poolWindowStats['Gemini:weekly'].calls, 1);
  assert.equal(p2.poolWindowStats['Gemini:5h'].calls, 0);
  assert.equal(p2.poolWindowStats['Claude:5h'].calls, 1);
  assert.equal(p2.summary.totalCalls, p1.summary.totalCalls);
});

test('supports 1h range preset, pageSize (20/100/200), page clamping, and fast 20k warm queries', () => {
  const nowSec = 1796100000;
  const convs = [];
  const totalConvs = 40;
  const callsPerConv = 500; // 40 * 500 = 20,000 calls

  for (let c = 0; c < totalConvs; c += 1) {
    const rawCalls = [];
    for (let i = 0; i < callsPerConv; i += 1) {
      // Spread timestamps across last 48 hours so ~1/48 (~416) fall in 1h
      const offsetSec = (c * callsPerConv + i) * 9;
      rawCalls.push({
        kind: 'regular',
        stepIdx: i * 2 + 1,
        gIdx: i,
        ts: nowSec - offsetSec,
        model: i % 3 === 0 ? 'Claude Opus 5.5 (Medium)' : 'Gemini 4 Hydrogen (High)',
        pool: i % 3 === 0 ? 'Claude' : 'Gemini',
        reqId: `perf-${c}-${i}`,
        inTok: i % 50 === 0 ? 30000 : 1200,
        cacheRead: i % 50 === 0 ? 2000 : 60000,
        outTok: 350
      });
    }
    convs.push({
      cid: `perf-conv-${c}`,
      dbPath: `/tmp/perf-conv-${c}.db`,
      dbSig: `sig-${c}:v1`,
      source: 'desktop',
      sourceLabel: 'desktop',
      title: `Perf Session ${c}`,
      projectName: 'ScaleBench',
      projectKey: 'scalebench',
      rawCalls,
      compactionMarkers: []
    });
  }

  // Default pageSize is 20 when omitted
  const qDefault = queryDiagnosticsDataset(convs, { rangePreset: '1h', page: 1 }, { nowSec });
  assert.equal(qDefault.pagination.pageSize, 20);
  assert.equal(qDefault.items.length, 20);

  // Warm compile (first pass builds pre-sorted descending index)
  const q1h = queryDiagnosticsDataset(convs, { rangePreset: '1h', pageSize: 20, page: 1 }, { nowSec });
  assert.equal(q1h.pagination.pageSize, 20);
  assert.equal(q1h.items.length, 20);
  assert.ok(q1h.items.every((it) => it.ts >= nowSec - 3600));
  assert.ok(q1h.summary.totalCalls >= 390 && q1h.summary.totalCalls <= 420);

  // Page clamping & pageSize=200
  const qJumpOverflow = queryDiagnosticsDataset(
    convs,
    { rangePreset: 'all', pageSize: 200, page: 999999 },
    { nowSec }
  );
  assert.equal(qJumpOverflow.pagination.totalItems, 20000);
  assert.equal(qJumpOverflow.pagination.totalPages, 100);
  assert.equal(qJumpOverflow.pagination.page, 100);
  assert.equal(qJumpOverflow.items.length, 200);
  assert.ok(qJumpOverflow.items[0].ts >= qJumpOverflow.items[qJumpOverflow.items.length - 1].ts);

  // Warm query latency benchmark (must stay fast on 20k records)
  const t0 = performance.now();
  for (let p = 1; p <= 5; p += 1) {
    queryDiagnosticsDataset(convs, { rangePreset: '7d', pageSize: 100, page: p, search: 'perf session' }, { nowSec });
  }
  const avgMs = (performance.now() - t0) / 5;
  assert.ok(avgMs < 35, `Expected 20k warm query < 35ms, got ${avgMs.toFixed(2)}ms`);
});

test('filters today range preset strictly from local midnight 00:00:00', () => {
  const ref = new Date(2026, 11, 2, 10, 30, 0); // Dec 2 2026 10:30:00 local time
  const nowSec = Math.floor(ref.getTime() / 1000);
  const midnight = new Date(ref.getTime());
  midnight.setHours(0, 0, 0, 0);
  const midnightSec = Math.floor(midnight.getTime() / 1000);

  const conv = {
    cid: 'today-conv',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: 'Today Boundary',
    projectName: 'P1',
    projectKey: 'p1',
    rawCalls: [
      { kind: 'regular', stepIdx: 1, gIdx: 0, ts: midnightSec - 1, model: 'Gemini 4 Hydrogen (High)', pool: 'Gemini', reqId: 'prev-day', inTok: 1000, cacheRead: 0, outTok: 100 },
      { kind: 'regular', stepIdx: 2, gIdx: 1, ts: midnightSec, model: 'Gemini 4 Hydrogen (High)', pool: 'Gemini', reqId: 'at-midnight', inTok: 1000, cacheRead: 0, outTok: 100 },
      { kind: 'regular', stepIdx: 3, gIdx: 2, ts: nowSec - 60, model: 'Gemini 4 Hydrogen (High)', pool: 'Gemini', reqId: 'in-today', inTok: 1000, cacheRead: 0, outTok: 100 }
    ],
    compactionMarkers: []
  };

  const out = queryDiagnosticsDataset([conv], { rangePreset: 'today' }, { nowSec });
  assert.equal(out.summary.totalCalls, 2);
  assert.deepEqual(
    out.items.map((x) => x.reqId),
    ['in-today', 'at-midnight']
  );
});

test('assigns shared reqId to primary conversation ahead of larger /btw fork snapshots', () => {
  const baseTs = 1796000000;
  const mainConv = {
    cid: 'main-conv-1',
    dbPath: '/db/main-conv-1.db',
    dbSig: '100:10|0:0',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: 'Primary Task',
    projectName: 'P1',
    projectKey: 'p1',
    isSubagent: false,
    isSideQuestion: false,
    rawCalls: [
      { kind: 'regular', stepIdx: 1, gIdx: 0, ts: baseTs, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'shared-req-1', inTok: 5000, cacheRead: 20000, outTok: 200 }
    ],
    compactionMarkers: []
  };
  const btwConv = {
    cid: 'btw-conv-2',
    dbPath: '/db/btw-conv-2.db',
    dbSig: '101:20|0:0',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: '[/btw] Quick Question',
    projectName: 'P1',
    projectKey: 'p1',
    isSubagent: false,
    isSideQuestion: true,
    rawCalls: [
      { kind: 'regular', stepIdx: 1, gIdx: 0, ts: baseTs, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'shared-req-1', inTok: 5000, cacheRead: 20000, outTok: 200 },
      { kind: 'regular', stepIdx: 5, gIdx: 1, ts: baseTs + 20, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'btw-only-1', inTok: 1000, cacheRead: 24000, outTok: 150 },
      { kind: 'regular', stepIdx: 7, gIdx: 2, ts: baseTs + 40, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'btw-only-2', inTok: 1200, cacheRead: 25000, outTok: 180 }
    ],
    compactionMarkers: []
  };

  // Deliberately pass btwConv first despite having more calls than mainConv
  const out = queryDiagnosticsDataset([btwConv, mainConv], { rangePreset: 'all', dedupeForks: true });
  assert.equal(out.summary.totalCalls, 3);
  const shared = out.items.find((x) => x.reqId === 'shared-req-1');
  assert.equal(shared?.cid, 'main-conv-1');
  assert.equal(shared?.title, 'Primary Task');
  assert.equal(out.items.filter((x) => x.cid === 'btw-conv-2').length, 2);
});

test('avoids false cache_drop on pure context expansion and supports cross-source sessionId dedupe, project filter, and sortBy', () => {
  const ts = 1796005000;
  const calls = [
    { kind: 'regular', stepIdx: 1, gIdx: 0, ts, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'exp-1', inTok: 15000, cacheRead: 0, outTok: 200 },
    // Pure context expansion: 15K previous cache fully hit, 25K new file added -> 37.5% rate, 0 lost tokens!
    { kind: 'regular', stepIdx: 2, gIdx: 1, ts: ts + 20, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'exp-2', inTok: 25000, cacheRead: 15000, outTok: 300 },
    // Genuine cache drop (+30s, 40K prev ctx -> only 4K cacheRead)
    { kind: 'regular', stepIdx: 3, gIdx: 2, ts: ts + 50, model: 'Gemini 4 Neon (XHigh)', pool: 'Gemini', reqId: 'exp-3', inTok: 36000, cacheRead: 4000, outTok: 400 }
  ];

  const convDesktop = {
    cid: 'dup-cid',
    dbPath: '/desktop/dup-cid.db',
    dbSig: '1:1',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: 'Expansion & Cross Source',
    projectName: 'Alpha',
    projectKey: '/work/alpha',
    rawCalls: calls,
    compactionMarkers: []
  };
  const convWslMirror = {
    cid: 'dup-cid',
    dbPath: '/wsl/dup-cid.db',
    dbSig: '1:1',
    source: 'wsl',
    sourceLabel: 'wsl:Ubuntu',
    title: 'Expansion & Cross Source',
    projectName: 'Alpha',
    projectKey: '/work/alpha',
    rawCalls: calls,
    compactionMarkers: []
  };
  const convBeta = {
    cid: 'beta-cid',
    dbPath: '/desktop/beta.db',
    dbSig: '2:2',
    source: 'desktop',
    sourceLabel: 'desktop',
    title: 'Beta Heavy Call',
    projectName: 'Beta',
    projectKey: '/work/beta',
    rawCalls: [
      { kind: 'regular', stepIdx: 1, gIdx: 0, ts: ts + 80, model: 'Claude Opus 5.5 (High)', pool: 'Claude', reqId: 'beta-1', inTok: 120000, cacheRead: 0, outTok: 4000 }
    ],
    compactionMarkers: []
  };

  // Dedupe across desktop+wsl mirror when filtering by sessionId
  const sessDeduped = queryDiagnosticsDataset([convDesktop, convWslMirror], { rangePreset: 'all', sessionId: 'dup-cid', dedupeForks: true }, { nowSec: ts + 200 });
  assert.equal(sessDeduped.summary.totalCalls, 3);
  const byReq = Object.fromEntries(sessDeduped.items.map((x) => [x.reqId, x]));
  assert.equal(byReq['exp-2'].diagStatus, 'normal');
  assert.equal(byReq['exp-2'].diagReason, 'context_expansion');
  assert.equal(byReq['exp-2'].lostCacheTok, 0);
  assert.equal(byReq['exp-3'].diagStatus, 'cache_drop');
  assert.equal(byReq['exp-3'].dropHintCode, 'partial_invalidation');
  assert.ok(byReq['exp-3'].ctxUtilPct > 0);

  // Project facet + filtering + sorting
  const projFiltered = queryDiagnosticsDataset(
    [convDesktop, convBeta],
    { rangePreset: 'all', project: '/work/beta' },
    { nowSec: ts + 200 }
  );
  assert.equal(projFiltered.facets.projects.length, 2);
  assert.equal(projFiltered.summary.totalCalls, 1);
  assert.equal(projFiltered.items[0].cid, 'beta-cid');

  const sortedWaste = queryDiagnosticsDataset(
    [convDesktop, convBeta],
    { rangePreset: 'all', sortBy: 'waste_desc' },
    { nowSec: ts + 200 }
  );
  assert.equal(sortedWaste.items[0].reqId, 'exp-3');

  const sortedCost = queryDiagnosticsDataset(
    [convDesktop, convBeta],
    { rangePreset: 'all', sortBy: 'cost_desc' },
    { nowSec: ts + 200 }
  );
  assert.equal(sortedCost.items[0].reqId, 'beta-1');
});

test('tracks per-model cache baseline across mid-session model switches and resets on compaction', () => {
  const ts = 1796010000;
  const calls = [
    { kind: 'regular', stepIdx: 1, gIdx: 0, ts, model: 'Gemini 4 Carbon (High)', pool: 'Gemini', reqId: 'a1', inTok: 40000, cacheRead: 0, outTok: 500 },
    { kind: 'regular', stepIdx: 2, gIdx: 1, ts: ts + 20, model: 'Gemini 4 Carbon (High)', pool: 'Gemini', reqId: 'a2', inTok: 2000, cacheRead: 38000, outTok: 400 },
    // Interjected one-off call with Model B
    { kind: 'regular', stepIdx: 3, gIdx: 2, ts: ts + 35, model: 'Gemini 4 Hydrogen (High)', pool: 'Gemini', reqId: 'b1', inTok: 20000, cacheRead: 0, outTok: 300 },
    // Returning to Model A within maxIntervalSec (95s - 20s = 75s) with dropped cache -> must compare against a2, not mask as model_switch!
    { kind: 'regular', stepIdx: 4, gIdx: 3, ts: ts + 95, model: 'Gemini 4 Carbon (High)', pool: 'Gemini', reqId: 'a3', inTok: 36000, cacheRead: 4000, outTok: 500 },
    // Compaction clears per-model baselines
    { kind: 'compaction', stepIdx: 5, gIdx: -1, ts: ts + 110, durSec: 12, model: 'Gemini 4 Carbon (High)', pool: 'Gemini', reqId: 'c1', inTok: 3000, cacheRead: 40000, outTok: 2000 },
    { kind: 'regular', stepIdx: 6, gIdx: 4, ts: ts + 120, model: 'Gemini 4 Carbon (High)', pool: 'Gemini', reqId: 'a4', inTok: 25000, cacheRead: 0, outTok: 400 }
  ];

  const analyzed = analyzeConversationCalls(calls, []);
  const byReq = Object.fromEntries(analyzed.map((x) => [x.reqId, x]));
  assert.equal(byReq.b1.diagStatus, 'model_switch');
  assert.equal(byReq.a3.diagStatus, 'cache_drop');
  assert.equal(byReq.a3.deltaSec, 75);
  assert.ok(byReq.a3.prevCacheRate > 0.9);
  assert.ok(byReq.a3.wasteUsd > 0);
  assert.equal(byReq.a4.diagStatus, 'post_compaction');
});
