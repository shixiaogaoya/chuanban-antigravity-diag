(function (rootScope) {
  'use strict';

  /* DIAG_PURE_LOGIC_START */
  function fmtDurSec(sec, en = false) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
    const diff = Math.max(0, Math.round(sec));
    if (diff < 60) return en ? '<1m' : '<1分钟';
    const m = Math.floor(diff / 60);
    if (m < 60) return en ? `${m}m` : `${m}分钟`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    if (h < 24) return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return en ? (rh > 0 ? `${d}d ${rh}h` : `${d}d`) : rh > 0 ? `${d}天 ${rh}h` : `${d}天`;
  }

  function computeQuotaPace({
    remainingFraction,
    resetSec,
    windowSec,
    nowSec = Math.floor(Date.now() / 1000),
    blockedByWeekly = false
  }) {
    const r = Number(remainingFraction);
    if (!Number.isFinite(r)) {
      return { status: 'unknown', level: 'muted', markerPct: null };
    }
    const clampedR = Math.max(0, Math.min(1, r));
    const used = 1 - clampedR;
    const usedPct = used > 0 ? Math.max(1, Math.round(used * 100)) : 0;

    if (blockedByWeekly) {
      return {
        status: 'blocked_by_weekly',
        level: 'muted',
        markerPct: null,
        pace: null,
        usedPct,
        exhaustInSec: null,
        earlyBySec: null,
        safePerDayPct: null,
        safePerHourPct: null,
        projectedAtResetPct: Math.round(clampedR * 100),
        elapsedSec: 0,
        timeLeftSec: null
      };
    }
    if (!resetSec || !Number.isFinite(resetSec) || resetSec <= 86400) {
      return {
        status: 'idle',
        level: 'muted',
        markerPct: null,
        pace: null,
        usedPct,
        exhaustInSec: null,
        earlyBySec: null,
        safePerDayPct: null,
        safePerHourPct: null,
        projectedAtResetPct: Math.round(clampedR * 100),
        elapsedSec: 0,
        timeLeftSec: null
      };
    }

    const wSec = Math.max(1, Number(windowSec) || 604800);
    if (resetSec <= nowSec) {
      return {
        status: 'resetting',
        level: 'ok',
        markerPct: 0,
        pace: null,
        usedPct,
        exhaustInSec: null,
        earlyBySec: 0,
        safePerDayPct: null,
        safePerHourPct: null,
        projectedAtResetPct: 100,
        elapsedSec: wSec,
        timeLeftSec: 0
      };
    }

    const timeLeftSec = Math.max(0, Math.min(wSec, Math.floor(resetSec - nowSec)));
    const elapsedSec = wSec - timeLeftSec;
    const markerPct = Math.round((timeLeftSec / wSec) * 1000) / 10;
    const safePerDayPct =
      timeLeftSec > 0 ? Math.round(((clampedR * 100) / (timeLeftSec / 86400)) * 10) / 10 : null;
    const safePerHourPct =
      timeLeftSec > 0 ? Math.round(((clampedR * 100) / (timeLeftSec / 3600)) * 10) / 10 : null;

    if (clampedR <= 0) {
      return {
        status: 'exhausted',
        level: 'crit',
        markerPct,
        pace: null,
        usedPct: 100,
        exhaustInSec: 0,
        earlyBySec: timeLeftSec,
        safePerDayPct,
        safePerHourPct,
        projectedAtResetPct: 0,
        elapsedSec,
        timeLeftSec
      };
    }

    const earlySecCutoff = wSec >= 86400 ? 3600 : Math.min(900, Math.round(wSec * 0.03));
    const earlyUsedCutoff = wSec >= 86400 ? 0.02 : 0.015;
    if (elapsedSec < earlySecCutoff && used < earlyUsedCutoff) {
      return {
        status: 'early',
        level: 'ok',
        markerPct,
        pace: null,
        usedPct,
        exhaustInSec: null,
        earlyBySec: null,
        safePerDayPct,
        safePerHourPct,
        projectedAtResetPct: Math.round(clampedR * 100),
        elapsedSec,
        timeLeftSec
      };
    }

    if (used <= 0.0005) {
      return {
        status: 'healthy',
        level: 'ok',
        markerPct,
        pace: 0,
        usedPct: 0,
        exhaustInSec: null,
        earlyBySec: 0,
        safePerDayPct,
        safePerHourPct,
        projectedAtResetPct: Math.round(clampedR * 100),
        elapsedSec,
        timeLeftSec
      };
    }

    const burnPerSec = used / Math.max(elapsedSec, 60);
    const paceRaw = used / Math.max(elapsedSec / wSec, 1e-4);
    const pace = Math.round(paceRaw * 10) / 10;
    const exhaustInSec = Math.round(clampedR / burnPerSec);

    if (exhaustInSec < timeLeftSec) {
      const earlyWarn =
        wSec >= 86400
          ? elapsedSec < 12 * 3600 && clampedR >= 0.5
          : (elapsedSec < 1800 && clampedR >= 0.75) || (clampedR >= 0.35 && exhaustInSec >= 3600);
      return {
        status: 'exhaust',
        level: earlyWarn ? 'warn' : 'crit',
        markerPct,
        pace,
        usedPct,
        exhaustInSec,
        earlyBySec: timeLeftSec - exhaustInSec,
        safePerDayPct,
        safePerHourPct,
        projectedAtResetPct: 0,
        elapsedSec,
        timeLeftSec
      };
    }

    const projectedAtResetPct = Math.max(0, Math.round((clampedR - burnPerSec * timeLeftSec) * 100));
    return {
      status: 'healthy',
      level: projectedAtResetPct < 10 ? 'warn' : 'ok',
      markerPct,
      pace,
      usedPct,
      exhaustInSec,
      earlyBySec: 0,
      safePerDayPct,
      safePerHourPct,
      projectedAtResetPct,
      elapsedSec,
      timeLeftSec
    };
  }

  function formatQuotaForecast(paceInfo, { isWeekly = true, en = false } = {}) {
    if (!paceInfo || paceInfo.status === 'unknown') return null;
    if (paceInfo.status === 'blocked_by_weekly') {
      return {
        level: 'muted',
        badge: en ? 'Unavailable' : '暂不可用',
        text: en
          ? 'Weekly quota is 0% · resumes when weekly resets'
          : '本周总额度已用完，需等下方周限额重置后恢复'
      };
    }
    if (paceInfo.status === 'resetting') {
      return {
        level: 'ok',
        badge: en ? 'Resetting' : '即将重置',
        text: en ? 'Reset time reached · click Refresh' : '已到重置时间，点击右上角「刷新」同步新周期'
      };
    }
    if (paceInfo.status === 'idle') {
      return {
        level: 'muted',
        badge: en ? 'Not Started' : '未开始',
        text: en ? 'Full · timer starts on first request' : '当前满额，发送首次请求后开始计时'
      };
    }
    if (paceInfo.status === 'exhausted') {
      return {
        level: 'crit',
        badge: en ? 'Depleted' : '已用完',
        text: isWeekly
          ? en
            ? 'Weekly quota used up · switch model pool until reset'
            : '本周额度已用完，重置前请切换其他模型池'
          : en
            ? '5h quota used up · resumes after countdown'
            : '本轮 5h 额度已用完，倒计时结束后自动恢复'
      };
    }
    if (paceInfo.status === 'early') {
      return {
        level: 'ok',
        badge: en ? 'Just Reset' : '刚重置',
        text: en ? 'New cycle just started · plenty of quota' : '新周期刚开始，当前余量充裕'
      };
    }

    if (paceInfo.status === 'exhaust') {
      if (isWeekly && paceInfo.level === 'warn') {
        return {
          level: 'warn',
          badge: en ? 'Fast Start' : '近期消耗较快',
          text: en
            ? `Used ${paceInfo.usedPct}% in ${fmtDurSec(paceInfo.elapsedSec, true)} · keep ≤${paceInfo.safePerDayPct}%/day to last the week`
            : `开局 ${fmtDurSec(paceInfo.elapsedSec, false)} 已用 ${paceInfo.usedPct}%，后续每天控在 ${paceInfo.safePerDayPct}% 内即可够用整周`
        };
      }
      if (isWeekly) {
        return {
          level: 'crit',
          badge: en ? 'Runs Out Early' : '预计提前用完',
          text: en
            ? `Runs out in ~${fmtDurSec(paceInfo.exhaustInSec, true)} at current rate · keep ≤${paceInfo.safePerDayPct}%/day`
            : `按当前速度约 ${fmtDurSec(paceInfo.exhaustInSec, false)} 后用完，接下来每天需 ≤${paceInfo.safePerDayPct}% 才够用`
        };
      }
      return {
        level: paceInfo.level,
        badge: paceInfo.level === 'warn' ? (en ? 'Fast Burn' : '消耗偏快') : en ? 'Runs Out Early' : '预计提前用完',
        text: en
          ? `Runs out in ~${fmtDurSec(paceInfo.exhaustInSec, true)} (${fmtDurSec(paceInfo.earlyBySec, true)} before reset)`
          : `按当前速度约 ${fmtDurSec(paceInfo.exhaustInSec, false)} 后用完（比重置早 ${fmtDurSec(paceInfo.earlyBySec, false)}）`
      };
    }

    if (paceInfo.level === 'warn') {
      return {
        level: 'warn',
        badge: en ? 'Tight' : '余量偏紧',
        text: en
          ? `Close to cap (~${paceInfo.projectedAtResetPct}% left at reset)`
          : `按当前速度临近重置仅剩约 ${paceInfo.projectedAtResetPct}%`
      };
    }

    return {
      level: 'ok',
      badge: en ? 'Plenty' : '额度充裕',
      text: en
        ? `Enough until reset (~${paceInfo.projectedAtResetPct}% est. remaining)`
        : `按当前进度够用，重置时预计还剩 ~${paceInfo.projectedAtResetPct}%`
    };
  }

  function shortModelName(model) {
    let s = String(model || '').trim();
    if (!s) return '--';
    const orchMatch = s.match(/^Orchestrator\s*\((.+)\)$/i);
    if (orchMatch) {
      return `Orch · ${orchMatch[1].trim()}`;
    }
    s = s.replace(/^Gemini\s+4\s+/i, '').replace(/^Claude\s+/i, '');
    s = s.replace(/\s*\(([^()]+)\)$/, ' · $1');
    return s.trim();
  }

  function calcBarFillPct(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(100, Math.max(2, Math.round(n)));
  }

  function classifyDropAdvice(item, en = false) {
    if (!item || typeof item !== 'object') return '';
    if (item.diagStatus === 'cache_drop') {
      switch (item.dropHintCode) {
        case 'near_ttl':
          return en
            ? 'Interval approached prompt-cache TTL (~4-5m), so cached prefix likely expired right before this turn. Continue earlier or compact before pausing.'
            : '请求间隔接近缓存有效期（约 4–5 分钟），旧上下文缓存可能刚过期。建议缩短停顿或提前做一次压缩。';
        case 'prefix_reset':
          return en
            ? 'Entire prefix missed cache (near 0% hit). Check whether system instructions, MCP tools, or pinned rules changed mid-session.'
            : '历史前缀几乎全部未命中，通常是中途修改了系统提示、MCP 工具集或工作区规则导致前缀指纹失效。';
        case 'ctx_shift':
          return en
            ? 'Large context size jump or trim invalidated cached prefix. Avoid repeatedly inserting/removing early files or large blocks.'
            : '上下文长度出现较大幅度跳变，触发前缀重算。建议避免在对话前段反复增删大文件或切换工作区上下文。';
        default:
          return en
            ? 'Partial prefix invalidation within a short interval. Check mid-thread file edits or tool schema changes.'
            : '短间隔内发生部分缓存前缀失效，建议检查本轮是否修改了前序文件内容或工具配置。';
      }
    }
    if (item.diagReason === 'context_expansion') {
      return en
        ? 'Previous cache remained intact (0 lost tokens); lower hit % reflects newly added input rather than a cache drop.'
        : '历史缓存实际已全部命中（0 token 失效），命中率下降是因为本轮新塞入了较多文件或文本内容，并非真正掉缓存。';
    }
    if (item.kind === 'compaction' || item.diagStatus === 'compaction') {
      return en
        ? 'Context compaction step (step_type=23) summarized earlier turns to reclaim context window; the next turn will rebuild cache once.'
        : '上下文压缩步骤（step_type=23）已将早先对话浓缩以释放窗口，紧随其后的首轮会正常重建缓存。';
    }
    if (item.diagStatus === 'post_compaction') {
      return en
        ? 'Expected first-turn cache rebuild immediately following context compaction (not flagged as an anomaly).'
        : '紧接在上下文压缩后的首轮缓存重建，属于预期重置，不计入异常掉缓存。';
    }
    return '';
  }

  function fmtReportCost(usd, currency = 'USD', fxRate = 7.25) {
    const u = Number(usd) || 0;
    const isCny = currency === 'CNY' && Number(fxRate) > 0;
    const val = isCny ? u * Number(fxRate) : u;
    const sym = isCny ? '¥' : '$';
    if (val <= 0) return `${sym}0.00`;
    if (val < 0.01) return `<${sym}0.01`;
    return `${sym}${val.toFixed(2)}`;
  }

  function fmtReportTok(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function buildDiagnosticMarkdownReport({
    summary,
    quotaResp = null,
    items = [],
    currency = 'USD',
    fxRate = 7.25,
    rangeLabel = '',
    en = false
  } = {}) {
    const s = summary || {};
    const hitPct = s.avgCacheRate !== null && s.avgCacheRate !== undefined ? `${(s.avgCacheRate * 100).toFixed(1)}%` : '--';
    const lines = [];
    lines.push(en ? '## Antigravity Quota & Request Diagnostics' : '## Antigravity 额度与请求诊断报告');
    if (rangeLabel) {
      lines.push(en ? `- Range: ${rangeLabel}` : `- 统计范围：${rangeLabel}`);
    }
    lines.push(
      en
        ? `- Calls: ${s.totalCalls || 0} (Compactions: ${s.compactionCalls || 0}, Cache Drops: ${s.cacheDropCalls || 0})`
        : `- 请求汇总：${s.totalCalls || 0} 次（压缩 ${s.compactionCalls || 0} 次，掉缓存 ${s.cacheDropCalls || 0} 次）`
    );
    lines.push(
      en
        ? `- Est. Cost: ${fmtReportCost(s.totalCostUsd, currency, fxRate)} | Extra Cache Waste: ${fmtReportCost(s.cacheDropWasteUsd, currency, fxRate)} | Avg Cache Hit: ${hitPct}`
        : `- 估算总费用：${fmtReportCost(s.totalCostUsd, currency, fxRate)} ｜ 掉缓存多花：${fmtReportCost(s.cacheDropWasteUsd, currency, fxRate)} ｜ 平均缓存命中率：${hitPct}`
    );

    const groups = quotaResp?.quota?.groups || [];
    if (groups.length > 0) {
      lines.push('');
      lines.push(en ? '### Model Pool Quotas' : '### 模型池配额');
      for (const g of groups) {
        const parts = (g.buckets || [])
          .filter((b) => b && b.remainingFraction !== null)
          .map((b) => `${b.window || b.name || 'quota'}: ${Math.round(b.remainingFraction * 100)}%`);
        if (parts.length > 0) {
          lines.push(`- ${g.poolKey || g.displayName}: ${parts.join(' · ')}`);
        }
      }
      const banked = quotaResp?.quota?.bankedResets || [];
      const totalBanked = banked.reduce((acc, r) => acc + (Number(r?.remainingCount) || 0), 0);
      if (totalBanked > 0) {
        lines.push(en ? `- Banked resets: ${totalBanked}` : `- 储备重置券：${totalBanked} 次`);
      }
    }

    const drops = (Array.isArray(items) ? items : [])
      .filter((it) => it && it.diagStatus === 'cache_drop')
      .sort((a, b) => (b.wasteUsd || 0) - (a.wasteUsd || 0))
      .slice(0, 5);
    if (drops.length > 0) {
      lines.push('');
      lines.push(en ? '### Top Cache Drops' : '### 重点掉缓存记录 (Top 5)');
      for (const d of drops) {
        const title = String(d.title || d.cid || 'session').replace(/[\r\n]+/g, ' ').slice(0, 60);
        const hitStr = d.cacheRate !== null && d.cacheRate !== undefined ? `${Math.round(d.cacheRate * 100)}%` : '--';
        const prevStr = d.prevCacheRate !== null && d.prevCacheRate !== undefined ? `${Math.round(d.prevCacheRate * 100)}%` : '--';
        const advice = classifyDropAdvice(d, en);
        lines.push(
          `- **${title}** · ${shortModelName(d.model)} · ${prevStr}→${hitStr} · -${fmtReportTok(d.lostCacheTok)} tok · +${fmtReportCost(d.wasteUsd, currency, fxRate)}${advice ? ` — ${advice}` : ''}`
        );
      }
    }

    return lines.join('\n');
  }

  function buildDiagnosticJsonReport({
    summary,
    quotaResp = null,
    items = [],
    currency = 'USD',
    fxRate = 7.25,
    rangeLabel = '',
    en = false
  } = {}) {
    const groups = (quotaResp?.quota?.groups || []).map((g) => ({
      pool: g.poolKey || g.displayName || '',
      displayName: g.displayName || g.poolKey || '',
      buckets: (g.buckets || [])
        .filter((b) => b && b.remainingFraction !== null && b.remainingFraction !== undefined)
        .map((b) => ({
          window: b.window || b.name || 'quota',
          remainingFraction: b.remainingFraction,
          remainingPct: Math.round(Number(b.remainingFraction) * 100),
          resetSec: Number(b.resetSec) || 0
        }))
    }));
    const banked = quotaResp?.quota?.bankedResets || [];
    const bankedResetsTotal = banked.reduce((acc, r) => acc + (Number(r?.remainingCount) || 0), 0);

    const topCacheDrops = (Array.isArray(items) ? items : [])
      .filter((it) => it && it.diagStatus === 'cache_drop')
      .sort((a, b) => (b.wasteUsd || 0) - (a.wasteUsd || 0))
      .slice(0, 10)
      .map((d) => ({
        title: String(d.title || d.cid || 'session')
          .replace(/[\r\n]+/g, ' ')
          .slice(0, 60),
        projectName: String(d.projectName || ''),
        model: String(d.model || ''),
        source: String(d.source || 'desktop'),
        ts: Number(d.ts) || 0,
        deltaSec: d.deltaSec ?? null,
        prevCacheRate: d.prevCacheRate ?? null,
        cacheRate: d.cacheRate ?? null,
        lostCacheTok: Number(d.lostCacheTok) || 0,
        costUsd: Number(d.costUsd) || 0,
        wasteUsd: Number(d.wasteUsd) || 0,
        dropHintCode: String(d.dropHintCode || ''),
        advice: classifyDropAdvice(d, en)
      }));

    return JSON.stringify(
      {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        range: rangeLabel || 'all',
        currency: currency === 'CNY' ? 'CNY' : 'USD',
        fxRate: Number(fxRate) || 7.25,
        summary: summary || {},
        quotas: groups,
        bankedResetsTotal,
        topCacheDrops
      },
      null,
      2
    );
  }
  /* DIAG_PURE_LOGIC_END */

  if (rootScope && typeof rootScope === 'object') {
    rootScope.__agDiagLogic = {
      fmtDurSec,
      computeQuotaPace,
      formatQuotaForecast,
      shortModelName,
      calcBarFillPct,
      classifyDropAdvice,
      buildDiagnosticMarkdownReport,
      buildDiagnosticJsonReport
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
