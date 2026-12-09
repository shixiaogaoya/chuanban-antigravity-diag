import { DEFAULT_DIAG_CONFIG } from './config.mjs';
import { estimateCacheWasteUsd, estimateCallCost, getModelContextWindow } from './pricing.mjs';

const analyzedConvCache = new Map();
const searchHayMap = new WeakMap();
let compiledIndexCache = null;

function buildPricingCacheKey(customEntries) {
  if (!Array.isArray(customEntries) || customEntries.length === 0) return '';
  return customEntries
    .map((e) => `${e.keyNorm}:${e.rate?.in},${e.rate?.cache},${e.rate?.out}`)
    .join(';');
}

function buildThresholdsCacheKey(th) {
  const t = th || DEFAULT_DIAG_CONFIG.thresholds;
  return `${t.maxIntervalSec ?? 300}|${t.minContextTok ?? 16000}|${t.minCacheRate ?? 0.5}|${t.maxDropPct ?? 0.3}`;
}

function compareEventsDesc(a, b) {
  if (b.ts !== a.ts) return b.ts - a.ts;
  if (b.stepIdx !== a.stepIdx) return b.stepIdx - a.stepIdx;
  return b.gIdx - a.gIdx;
}

function toUiEvent(item, conv) {
  const { rate: _rate, ...rest } = item;
  const ev = {
    ...rest,
    cid: conv.cid,
    title: conv.title,
    projectName: conv.projectName,
    projectKey: conv.projectKey,
    source: conv.source,
    sourceLabel: conv.sourceLabel,
    isSubagent: Boolean(conv.isSubagent),
    isSideQuestion: Boolean(conv.isSideQuestion)
  };
  searchHayMap.set(ev, `${ev.title}\n${ev.projectName}\n${ev.cid}\n${ev.model}\n${ev.reqId}`.toLowerCase());
  return ev;
}

/**
 * Analyze a single conversation's chronological calls and compaction events.
 * Marks short-interval cache drops without false alarms on post-compaction rebuilds or model switches.
 */
export function analyzeConversationCalls(
  resolvedCalls = [],
  compactionMarkers = [],
  { pricingCustomEntries = [], thresholds = DEFAULT_DIAG_CONFIG.thresholds } = {}
) {
  const maxIntervalSec = Number(thresholds?.maxIntervalSec ?? 300);
  const minContextTok = Number(thresholds?.minContextTok ?? 16000);
  const minCacheRate = Number(thresholds?.minCacheRate ?? 0.5);
  const maxDropPct = Number(thresholds?.maxDropPct ?? 0.3);

  const timeline = [];
  for (const c of resolvedCalls) {
    timeline.push({
      type: c.kind === 'compaction' ? 'compaction_call' : 'regular_call',
      stepIdx: Number(c.stepIdx) || 0,
      gIdx: Number(c.gIdx ?? -1),
      ts: Number(c.ts) || 0,
      orderWeight: c.kind === 'compaction' ? 1 : 2,
      call: c
    });
  }
  for (const m of compactionMarkers) {
    timeline.push({
      type: 'compaction_marker',
      stepIdx: Number(m.stepIdx) || 0,
      gIdx: -1,
      ts: Number(m.ts) || 0,
      orderWeight: 1,
      call: null
    });
  }

  timeline.sort((a, b) => {
    if (a.stepIdx !== b.stepIdx) return a.stepIdx - b.stepIdx;
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.orderWeight !== b.orderWeight) return a.orderWeight - b.orderWeight;
    return a.gIdx - b.gIdx;
  });

  const analyzed = [];
  let prevRegular = null;
  const prevByModel = new Map();
  let prevAnyTs = 0;
  let compactionPending = false;

  for (const ev of timeline) {
    if (ev.type === 'compaction_marker') {
      compactionPending = true;
      prevByModel.clear();
      if (ev.ts > 0) prevAnyTs = ev.ts;
      continue;
    }

    const c = ev.call;
    const inTok = Number(c.inTok) || 0;
    const cacheRead = Number(c.cacheRead) || 0;
    const outTok = Number(c.outTok) || 0;
    const thinkTok = Number(c.thinkTok) || 0;
    const respTok = Number(c.respTok) || 0;
    const ctxTok = inTok + cacheRead;
    const totalTok = inTok + cacheRead + outTok;
    const cacheRate = ctxTok > 0 ? cacheRead / ctxTok : null;
    const cost = estimateCallCost({ inTok, cacheRead, outTok, model: c.model, pool: c.pool }, pricingCustomEntries);
    const ctxLimitTok = getModelContextWindow(c.model, c.pool);
    const ctxUtilPct = ctxLimitTok ? Math.round((ctxTok / ctxLimitTok) * 1000) / 10 : null;

    if (ev.type === 'compaction_call') {
      const deltaSec = prevAnyTs > 0 && c.ts >= prevAnyTs ? c.ts - prevAnyTs : null;
      analyzed.push({
        kind: 'compaction',
        ts: c.ts,
        stepIdx: c.stepIdx,
        gIdx: c.gIdx,
        durSec: Number(c.durSec) || 0,
        model: c.model,
        pool: c.pool,
        reqId: c.reqId || '',
        inTok,
        cacheRead,
        outTok,
        thinkTok,
        respTok,
        ctxTok,
        ctxLimitTok,
        ctxUtilPct,
        prevCtxTok: null,
        totalTok,
        cacheRate,
        deltaSec,
        diagStatus: 'compaction',
        diagReason: '',
        dropHintCode: '',
        prevCacheRate: null,
        lostCacheTok: 0,
        wasteUsd: 0,
        inCostUsd: cost.inCostUsd,
        cacheCostUsd: cost.cacheCostUsd,
        outCostUsd: cost.outCostUsd,
        costUsd: cost.costUsd,
        approxCost: cost.approx,
        rate: cost.rate
      });
      compactionPending = true;
      prevByModel.clear();
      if (c.ts > 0) prevAnyTs = c.ts;
      continue;
    }

    const prevSameModel = prevByModel.get(c.model) || null;
    const baseline = prevRegular && prevRegular.model === c.model ? prevRegular : prevSameModel;
    const deltaSec =
      baseline && baseline.ts > 0 && c.ts >= baseline.ts
        ? c.ts - baseline.ts
        : prevRegular && prevRegular.ts > 0 && c.ts >= prevRegular.ts
          ? c.ts - prevRegular.ts
          : null;
    let diagStatus = 'normal';
    let diagReason = '';
    let dropHintCode = '';
    let prevCacheRate = null;
    let lostCacheTok = 0;
    let wasteUsd = 0;

    if (compactionPending) {
      diagStatus = 'post_compaction';
      compactionPending = false;
    } else if (!prevRegular) {
      diagStatus = 'cold_start';
    } else if (!baseline) {
      diagStatus = 'model_switch';
    } else if (
      deltaSec !== null &&
      deltaSec <= maxIntervalSec &&
      ctxTok >= minContextTok &&
      cacheRate !== null
    ) {
      const lowHit = cacheRate < minCacheRate;
      const sharpDrop =
        baseline.cacheRate !== null && baseline.cacheRate - cacheRate >= maxDropPct;
      if (lowHit || sharpDrop) {
        const expectedCacheBaseline = Math.min(baseline.ctxTok, ctxTok);
        const candLostCacheTok = Math.min(inTok, Math.max(0, expectedCacheBaseline - cacheRead));
        if (candLostCacheTok > 0) {
          diagStatus = 'cache_drop';
          diagReason = lowHit && sharpDrop ? 'low_and_drop' : sharpDrop ? 'sharp_drop' : 'low_hit';
          prevCacheRate = baseline.cacheRate;
          lostCacheTok = candLostCacheTok;
          wasteUsd = estimateCacheWasteUsd(lostCacheTok, cost.rate);
          if (deltaSec >= Math.max(180, Math.round(maxIntervalSec * 0.75))) {
            dropHintCode = 'near_ttl';
          } else if (cacheRead === 0 || cacheRate < 0.05) {
            dropHintCode = 'prefix_reset';
          } else if (baseline.ctxTok > 0 && Math.abs(ctxTok - baseline.ctxTok) / baseline.ctxTok >= 0.25) {
            dropHintCode = 'ctx_shift';
          } else {
            dropHintCode = 'partial_invalidation';
          }
        } else if (lowHit) {
          diagReason = 'context_expansion';
        }
      }
    }

    const item = {
      kind: 'regular',
      ts: c.ts,
      stepIdx: c.stepIdx,
      gIdx: c.gIdx,
      durSec: 0,
      model: c.model,
      pool: c.pool,
      reqId: c.reqId || '',
      inTok,
      cacheRead,
      outTok,
      thinkTok,
      respTok,
      ctxTok,
      ctxLimitTok,
      ctxUtilPct,
      prevCtxTok: baseline ? baseline.ctxTok : prevRegular ? prevRegular.ctxTok : null,
      totalTok,
      cacheRate,
      deltaSec,
      diagStatus,
      diagReason,
      dropHintCode,
      prevCacheRate,
      lostCacheTok,
      wasteUsd,
      inCostUsd: cost.inCostUsd,
      cacheCostUsd: cost.cacheCostUsd,
      outCostUsd: cost.outCostUsd,
      costUsd: cost.costUsd,
      approxCost: cost.approx,
      rate: cost.rate
    };
    analyzed.push(item);
    prevRegular = item;
    prevByModel.set(c.model, item);
    if (c.ts > 0) prevAnyTs = c.ts;
  }

  return analyzed;
}

function buildCompiledIndex(
  conversations,
  { pricingCustomEntries = [], thresholds = DEFAULT_DIAG_CONFIG.thresholds } = {}
) {
  const roleRank = (c) => (c.isSideQuestion ? 2 : c.isSubagent ? 1 : 0);
  const orderedConvs = [...conversations].sort((a, b) => {
    const roleDiff = roleRank(a) - roleRank(b);
    if (roleDiff !== 0) return roleDiff;
    const srcRank = (s) => (s === 'desktop' ? 0 : s === 'cli' ? 1 : 2);
    const r = srcRank(a.source) - srcRank(b.source);
    if (r !== 0) return r;
    const lenDiff = (b.rawCalls?.length || 0) - (a.rawCalls?.length || 0);
    if (lenDiff !== 0) return lenDiff;
    return a.cid.localeCompare(b.cid);
  });

  const thresholdsKey = buildThresholdsCacheKey(thresholds);
  const pricingKey = buildPricingCacheKey(pricingCustomEntries);
  const canCache = orderedConvs.length > 0 && orderedConvs.every((c) => Boolean(c.dbSig));

  let indexKey = '';
  if (canCache) {
    indexKey = `${orderedConvs.map((c) => `${c.dbPath || c.cid}:${c.dbSig}`).join('\n')}||${thresholdsKey}||${pricingKey}`;
    if (compiledIndexCache && compiledIndexCache.indexKey === indexKey) {
      return compiledIndexCache;
    }
  }

  const dedupedEventsDesc = [];
  const convEventsDescById = new Map();
  const rawConvEventsDescById = new Map();
  const seenReqIds = new Set();
  const seenReqIdsByCid = new Map();
  let forkedDuplicatesFolded = 0;

  for (const conv of orderedConvs) {
    const callsForAnalysis = conv.resolvedCalls || conv.rawCalls || [];
    let analyzed;
    if (conv.dbSig) {
      const mapKey = conv.dbPath || conv.cid;
      const modelSig = [...new Set(callsForAnalysis.map((c) => `${c.model || ''}:${c.pool || ''}`))].join('|');
      const cacheKey = `${conv.dbSig}|${thresholdsKey}|${pricingKey}|${modelSig}`;
      const hit = analyzedConvCache.get(mapKey);
      if (hit && hit.cacheKey === cacheKey) {
        analyzed = hit.analyzed;
      } else {
        analyzed = analyzeConversationCalls(callsForAnalysis, conv.compactionMarkers || [], {
          pricingCustomEntries,
          thresholds
        });
        analyzedConvCache.set(mapKey, { cacheKey, analyzed });
      }
    } else {
      analyzed = analyzeConversationCalls(callsForAnalysis, conv.compactionMarkers || [], {
        pricingCustomEntries,
        thresholds
      });
    }

    let cidSeen = seenReqIdsByCid.get(conv.cid);
    if (!cidSeen) {
      cidSeen = new Set();
      seenReqIdsByCid.set(conv.cid, cidSeen);
    }

    const rawConvEvents = [];
    const dedupedConvEvents = [];
    for (const item of analyzed) {
      const uiEv = toUiEvent(item, conv);
      rawConvEvents.push(uiEv);
      if (!uiEv.reqId || !cidSeen.has(uiEv.reqId)) {
        if (uiEv.reqId) cidSeen.add(uiEv.reqId);
        dedupedConvEvents.push(uiEv);
      }
      if (uiEv.reqId) {
        if (seenReqIds.has(uiEv.reqId)) {
          forkedDuplicatesFolded += 1;
          continue;
        }
        seenReqIds.add(uiEv.reqId);
      }
      dedupedEventsDesc.push(uiEv);
    }

    rawConvEvents.sort(compareEventsDesc);
    if (rawConvEventsDescById.has(conv.cid)) {
      const mergedRaw = rawConvEventsDescById.get(conv.cid).concat(rawConvEvents);
      mergedRaw.sort(compareEventsDesc);
      rawConvEventsDescById.set(conv.cid, mergedRaw);
    } else {
      rawConvEventsDescById.set(conv.cid, rawConvEvents);
    }

    dedupedConvEvents.sort(compareEventsDesc);
    if (convEventsDescById.has(conv.cid)) {
      const mergedDedup = convEventsDescById.get(conv.cid).concat(dedupedConvEvents);
      mergedDedup.sort(compareEventsDesc);
      convEventsDescById.set(conv.cid, mergedDedup);
    } else {
      convEventsDescById.set(conv.cid, dedupedConvEvents);
    }
  }

  dedupedEventsDesc.sort(compareEventsDesc);

  if (analyzedConvCache.size > orderedConvs.length + 64) {
    const activeKeys = new Set(orderedConvs.map((c) => c.dbPath || c.cid));
    for (const k of analyzedConvCache.keys()) {
      if (!activeKeys.has(k)) analyzedConvCache.delete(k);
    }
  }

  let rawEventsDescCache = null;
  const compiled = {
    indexKey,
    dedupedEventsDesc,
    convEventsDescById,
    rawConvEventsDescById,
    forkedDuplicatesFolded,
    getRawEventsDesc() {
      if (rawEventsDescCache) return rawEventsDescCache;
      if (forkedDuplicatesFolded === 0) {
        rawEventsDescCache = dedupedEventsDesc;
        return rawEventsDescCache;
      }
      const all = [];
      for (const list of rawConvEventsDescById.values()) {
        for (const ev of list) all.push(ev);
      }
      all.sort(compareEventsDesc);
      rawEventsDescCache = all;
      return rawEventsDescCache;
    }
  };

  if (canCache) {
    compiledIndexCache = compiled;
  }
  return compiled;
}

export function queryDiagnosticsDataset(
  conversations = [],
  params = {},
  { pricingCustomEntries = [], thresholds = DEFAULT_DIAG_CONFIG.thresholds, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  const {
    rangePreset = '7d',
    sinceSec: rawSinceSec = 0,
    untilSec: rawUntilSec = 0,
    source = 'all',
    pool = 'all',
    model = 'all',
    project = 'all',
    status = 'all',
    sortBy = 'time_desc',
    sessionId = '',
    search = '',
    dedupeForks = true,
    poolWindows = [],
    page = 1,
    pageSize = 20
  } = params || {};

  let sinceSec = Number(rawSinceSec) || 0;
  const untilSec = Number(rawUntilSec) || 0;
  if (!sinceSec && rangePreset !== 'all') {
    if (rangePreset === 'today') {
      const d = new Date(nowSec * 1000);
      d.setHours(0, 0, 0, 0);
      sinceSec = Math.floor(d.getTime() / 1000);
    } else {
      const presetSeconds = {
        '1h': 3600,
        '5h': 5 * 3600,
        '24h': 24 * 3600,
        '7d': 7 * 86400,
        '30d': 30 * 86400
      };
      if (presetSeconds[rangePreset]) {
        sinceSec = nowSec - presetSeconds[rangePreset];
      }
    }
  }

  const index = buildCompiledIndex(conversations, { pricingCustomEntries, thresholds });

  const normalizedPoolWins = Array.isArray(poolWindows)
    ? poolWindows
        .filter((w) => w && w.pool && Number(w.sinceSec) > 0)
        .map((w) => ({
          key: String(w.key || w.pool),
          pool: String(w.pool),
          sinceSec: Number(w.sinceSec)
        }))
    : [];
  const poolWindowStats = {};
  for (const w of normalizedPoolWins) {
    poolWindowStats[w.key] = { costUsd: 0, calls: 0 };
  }
  if (normalizedPoolWins.length > 0) {
    let minWinSinceSec = Infinity;
    for (const w of normalizedPoolWins) {
      if (w.sinceSec < minWinSinceSec) minWinSinceSec = w.sinceSec;
    }
    for (const e of index.dedupedEventsDesc) {
      if (e.ts < minWinSinceSec) break;
      for (const w of normalizedPoolWins) {
        if (e.pool === w.pool && e.ts >= w.sinceSec) {
          const acc = poolWindowStats[w.key];
          acc.costUsd += e.costUsd;
          acc.calls += 1;
        }
      }
    }
  }

  // Select pre-sorted descending stream and early-break once ts < sinceSec
  const sourceList = sessionId
    ? (dedupeForks ? index.convEventsDescById.get(sessionId) : index.rawConvEventsDescById.get(sessionId)) || []
    : dedupeForks
      ? index.dedupedEventsDesc
      : index.getRawEventsDesc();

  const modelsSet = new Set();
  const poolsSet = new Set();
  const projectsMap = new Map();
  const searchLow = String(search || '').trim().toLowerCase();
  const finalFiltered = [];

  const summary = {
    totalCalls: 0,
    regularCalls: 0,
    compactionCalls: 0,
    compactionCostUsd: 0,
    compactionTok: 0,
    cacheDropCalls: 0,
    cacheDropWasteUsd: 0,
    cacheDropLostTok: 0,
    postCompactionCalls: 0,
    totalCostUsd: 0,
    inTok: 0,
    cacheRead: 0,
    outTok: 0,
    thinkTok: 0,
    avgCacheRate: null,
    bySource: { desktop: 0, cli: 0, wsl: 0 },
    forkedDuplicatesFolded: index.forkedDuplicatesFolded
  };

  for (const e of sourceList) {
    if (sinceSec > 0 && e.ts < sinceSec) break;
    if (untilSec > 0 && e.ts > untilSec) continue;
    if (source !== 'all' && e.source !== source) continue;
    modelsSet.add(e.model);
    poolsSet.add(e.pool);
    if (e.projectKey) {
      const pAcc = projectsMap.get(e.projectKey);
      if (pAcc) pAcc.count += 1;
      else projectsMap.set(e.projectKey, { key: e.projectKey, name: e.projectName || e.projectKey, count: 1 });
    }
    if (project !== 'all' && e.projectKey !== project) continue;
    if (pool !== 'all' && e.pool !== pool) continue;
    if (model !== 'all' && e.model !== model) continue;
    if (searchLow) {
      const hay = searchHayMap.get(e) || `${e.title}\n${e.projectName}\n${e.cid}\n${e.model}\n${e.reqId}`.toLowerCase();
      if (!hay.includes(searchLow)) continue;
    }

    summary.totalCalls += 1;
    summary.totalCostUsd += e.costUsd;
    summary.inTok += e.inTok;
    summary.cacheRead += e.cacheRead;
    summary.outTok += e.outTok;
    summary.thinkTok += e.thinkTok;
    summary.bySource[e.source] = (summary.bySource[e.source] || 0) + 1;
    if (e.kind === 'compaction') {
      summary.compactionCalls += 1;
      summary.compactionCostUsd += e.costUsd;
      summary.compactionTok += e.totalTok;
    } else {
      summary.regularCalls += 1;
      if (e.diagStatus === 'cache_drop') {
        summary.cacheDropCalls += 1;
        summary.cacheDropWasteUsd += e.wasteUsd;
        summary.cacheDropLostTok += e.lostCacheTok;
      } else if (e.diagStatus === 'post_compaction') {
        summary.postCompactionCalls += 1;
      }
    }

    if (status === 'all' || e.diagStatus === status) {
      finalFiltered.push(e);
    }
  }

  const totalCtx = summary.inTok + summary.cacheRead;
  summary.avgCacheRate = totalCtx > 0 ? summary.cacheRead / totalCtx : null;

  if (sortBy === 'cost_desc') {
    finalFiltered.sort((a, b) => (b.costUsd - a.costUsd) || compareEventsDesc(a, b));
  } else if (sortBy === 'waste_desc') {
    finalFiltered.sort((a, b) => ((b.wasteUsd || 0) - (a.wasteUsd || 0)) || (b.costUsd - a.costUsd) || compareEventsDesc(a, b));
  } else if (sortBy === 'cache_asc') {
    finalFiltered.sort((a, b) => {
      const ra = a.cacheRate === null || a.cacheRate === undefined ? 2 : a.cacheRate;
      const rb = b.cacheRate === null || b.cacheRate === undefined ? 2 : b.cacheRate;
      if (ra !== rb) return ra - rb;
      if (b.ctxTok !== a.ctxTok) return b.ctxTok - a.ctxTok;
      return compareEventsDesc(a, b);
    });
  }

  const safePageSize = Math.min(200, Math.max(10, Math.floor(Number(pageSize) || 20)));
  const totalItems = finalFiltered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const safePage = Math.min(totalPages, Math.max(1, Math.floor(Number(page) || 1)));
  const offset = (safePage - 1) * safePageSize;

  return {
    summary,
    poolWindowStats,
    pagination: {
      page: safePage,
      pageSize: safePageSize,
      totalItems,
      totalPages
    },
    facets: {
      models: [...modelsSet].sort((a, b) => a.localeCompare(b)),
      pools: [...poolsSet].sort((a, b) => a.localeCompare(b)),
      projects: [...projectsMap.values()].sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name))
    },
    items: finalFiltered.slice(offset, offset + safePageSize)
  };
}
