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
    if (!resetSec || !Number.isFinite(resetSec) || resetSec <= 0) {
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

    const earlySecCutoff = Math.min(900, Math.round(wSec * 0.03));
    if (elapsedSec < earlySecCutoff && used < 0.015) {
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
        wSec >= 86400 ? elapsedSec < 12 * 3600 && clampedR >= 0.5 : clampedR >= 0.35 && exhaustInSec >= 3600;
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

  function convertUsdTextToCny(text, rate) {
    // Match currency amounts like $1.23, $12.4k, <$0.01, $0, $1,234.56 while NEVER touching $/百万 or $/1M unit rate labels
    return String(text).replace(/(<?)\$([0-9][0-9,]*(?:\.[0-9]+)?)(k)?(?![/\w])/gi, (_m, lt, numRaw, kSfx) => {
      const base = Number(String(numRaw).replace(/,/g, ''));
      if (!Number.isFinite(base)) return _m;
      const usdVal = base * (kSfx ? 1000 : 1);
      const cnyVal = usdVal * rate;
      if (usdVal === 0) return `${lt || ''}¥0`;
      if (cnyVal < 0.01) return `<¥0.01`;
      if (cnyVal >= 10000) return `${lt || ''}¥${(cnyVal / 1000).toFixed(1)}k`;
      if (cnyVal >= 1000) return `${lt || ''}¥${Math.round(cnyVal).toLocaleString('en-US')}`;
      if (cnyVal >= 100) return `${lt || ''}¥${Math.round(cnyVal)}`;
      if (cnyVal >= 10) return `${lt || ''}¥${cnyVal.toFixed(1)}`;
      return `${lt || ''}¥${cnyVal.toFixed(2)}`;
    });
  }

  function rewriteCurrencyNode(el, targetCurrency, rate) {
    if (!el) return false;
    const raw = el.textContent || '';
    const r = Number(rate);
    if (targetCurrency === 'CNY' && Number.isFinite(r) && r > 0) {
      if (raw.includes('$')) {
        el.dataset.agDiagOrigUsd = raw;
        const next = convertUsdTextToCny(raw, r);
        if (raw !== next) {
          el.textContent = next;
          return true;
        }
      } else if (el.dataset.agDiagOrigUsd) {
        const next = convertUsdTextToCny(el.dataset.agDiagOrigUsd, r);
        if (raw !== next) {
          el.textContent = next;
          return true;
        }
      }
    } else if (el.dataset.agDiagOrigUsd) {
      const orig = el.dataset.agDiagOrigUsd;
      delete el.dataset.agDiagOrigUsd;
      if (raw !== orig) {
        el.textContent = orig;
        return true;
      }
    }
    return false;
  }

  function calcBarFillPct(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(100, Math.max(2, Math.round(n)));
  }

  function resolveInitialDiagView({ rememberLastTab = false, storedLastTab = 'overview' } = {}) {
    return rememberLastTab && storedLastTab === 'diag' ? 'diag' : 'overview';
  }
  /* DIAG_PURE_LOGIC_END */

  if (rootScope && typeof rootScope === 'object') {
    rootScope.__agDiagLogic = {
      fmtDurSec,
      computeQuotaPace,
      formatQuotaForecast,
      shortModelName,
      convertUsdTextToCny,
      rewriteCurrencyNode,
      calcBarFillPct,
      resolveInitialDiagView
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
