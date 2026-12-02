/**
 * chuanban-diag-extension — Frontend Companion UI (injected via user/custom.js)
 * Zero main-UI clutter: mounts strictly inside Settings -> Token Usage (#ag-token-analytics-panel).
 */
((ctx) => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.top !== window) return;
  if (window.location && String(window.location.protocol || '').startsWith('plugin:')) return;
  if (ctx?.config?.enabled === false) return;
  if (ctx?.version && typeof ctx.version === 'string') {
    const m = ctx.version.match(/^(\d+)\.(\d+)/);
    if (m && (Number(m[1]) > 6 || (Number(m[1]) === 6 && Number(m[2]) >= 2))) return;
  }

  if (typeof window.__ag_teardown_diag_ui_fn === 'function') {
    try {
      window.__ag_teardown_diag_ui_fn();
    } catch {}
  }

  const TOP_BAR_ID = 'ag-diag-top-bar';
  const ROOT_ID = 'ag-diag-root';
  const PANEL_ID = 'ag-token-analytics-panel';
  const CURSOR_TIP_ID = 'ag-ta-cursor-tip';
  const HM_TOOLTIP_ID = 'ag-ta-tooltip';
  const CURRENCY_STORAGE_KEY = 'ag-diag-currency-v1';
  const REMEMBER_TAB_KEY = 'ag-diag-remember-tab-v1';
  const LAST_TAB_KEY = 'ag-diag-last-tab-v1';
  const QUOTA_STORAGE_KEY = 'ag-diag-quota-cache-v1';
  const PAGESIZE_STORAGE_KEY = 'ag-diag-pagesize-v2';
  const QUOTA_TTL_MS = 60000;
  const ALLOWED_PAGE_SIZES = [20, 50, 100, 200];

  try {
    window.sessionStorage.removeItem('ag-diag-view-v1');
  } catch {}

  let disposed = false;
  let rememberLastTab = readStoredRememberTab();
  let activeView = resolveInitialDiagView({ rememberLastTab, storedLastTab: readStoredLastTab() });
  let currency = readStoredCurrency();
  let fxState = { rate: 7.25, mode: 'fallback', source: 'fallback', updatedAtMs: 0, stale: true };
  const poolWindowMap = new Map();
  let overviewSyncRaf = null;
  let quotaTickTimer = null;
  let diagConfig = {
    currency,
    rememberLastTab,
    fxManualRate: null,
    fxFallbackRate: 7.25,
    thresholds: { maxIntervalSec: 300, minContextTok: 16000, minCacheRate: 0.5, maxDropPct: 0.3 }
  };

  const queryState = {
    rangePreset: '1h',
    sinceSec: 0,
    untilSec: 0,
    pinnedWindowLabel: '',
    pinnedWindowKey: '',
    source: 'all',
    pool: 'all',
    model: 'all',
    status: 'all',
    sessionId: '',
    sessionTitle: '',
    search: '',
    dedupeForks: true,
    page: 1,
    pageSize: readStoredPageSize()
  };

  let diagLoading = false;
  let diagError = '';
  let diagData = null;
  let settingsDrawerOpen = false;
  let quotaState = readStoredQuota();
  let quotaStatus = quotaState?.groups?.length ? 'ready' : 'idle';
  let quotaLoading = false;
  let lastQuotaFetchMs = quotaState?.updatedAtSec ? quotaState.updatedAtSec * 1000 : 0;
  let cachedServices = null;

  let rpcSeq = 0;
  let fetchReqSeq = 0;
  const pendingRpc = new Map();
  let panelChildObserver = null;
  let overviewMutationObserver = null;
  let modalWatchTimer = null;
  let searchTimer = null;
  let rewiringOverview = false;
  let fxInitialized = false;
  let wasPanelVisible = false;
  let observedPanelEl = null;
  let observedOverviewPanelEl = null;
  let observedCursorTipEl = null;
  let observedHmTipEl = null;
  let skeletonBoundRoot = null;
  let skeletonLang = '';

  function isEn() {
    try {
      const attr = String(document.documentElement?.getAttribute('data-ag-lang') || '').trim().toLowerCase();
      if (attr === 'en') return true;
      if (attr.startsWith('zh')) return false;
    } catch {}
    if (ctx?.modules?.i18n === false) return true;
    return String(ctx?.config?.installedLocale || 'zh-CN').trim().toLowerCase() === 'none';
  }

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  function readStoredRememberTab() {
    try {
      return window.localStorage.getItem(REMEMBER_TAB_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeStoredRememberTab(val) {
    try {
      window.localStorage.setItem(REMEMBER_TAB_KEY, val ? '1' : '0');
    } catch {}
  }

  function readStoredLastTab() {
    try {
      return window.localStorage.getItem(LAST_TAB_KEY) === 'diag' ? 'diag' : 'overview';
    } catch {
      return 'overview';
    }
  }

  function writeStoredLastTab(val) {
    try {
      window.localStorage.setItem(LAST_TAB_KEY, val === 'diag' ? 'diag' : 'overview');
    } catch {}
  }

  function readStoredCurrency() {
    try {
      const v = String(window.localStorage.getItem(CURRENCY_STORAGE_KEY) || '').toUpperCase();
      return v === 'CNY' ? 'CNY' : 'USD';
    } catch {
      return 'USD';
    }
  }

  function writeStoredCurrency(val) {
    try {
      window.localStorage.setItem(CURRENCY_STORAGE_KEY, val === 'CNY' ? 'CNY' : 'USD');
    } catch {}
  }

  function readStoredPageSize() {
    try {
      const n = Number(window.localStorage.getItem(PAGESIZE_STORAGE_KEY));
      return ALLOWED_PAGE_SIZES.includes(n) ? n : 20;
    } catch {
      return 20;
    }
  }

  function writeStoredPageSize(size) {
    try {
      if (ALLOWED_PAGE_SIZES.includes(Number(size))) {
        window.localStorage.setItem(PAGESIZE_STORAGE_KEY, String(size));
      }
    } catch {}
  }

  function readStoredQuota() {
    try {
      const raw = window.localStorage.getItem(QUOTA_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && Array.isArray(parsed.groups) ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeStoredQuota(state) {
    try {
      window.localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify(state));
    } catch {}
  }

  // ---- RPC Client ----
  window.__ag_on_diag_rpc = (reqId, res) => {
    const entry = pendingRpc.get(String(reqId || ''));
    if (!entry) return;
    pendingRpc.delete(String(reqId || ''));
    clearTimeout(entry.timer);
    if (res && res.ok) entry.resolve(res.data);
    else entry.reject(new Error(res?.error || 'Sidecar RPC failed'));
  };

  function callDiagRpc(method, params = {}, timeoutMs = 20000) {
    if (disposed) return Promise.reject(new Error('Disposed'));
    if (typeof window.__agDiagRpc !== 'function') {
      return Promise.reject(
        new Error(
          isEn()
            ? 'Diagnostics Sidecar not connected yet (restart Antigravity once after installing plugin)'
            : '诊断 Sidecar 尚未连接（新装插件需重启一次 Antigravity 生效）'
        )
      );
    }
    const reqId = `diag-${Date.now()}-${++rpcSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(reqId);
        reject(new Error(isEn() ? 'Sidecar request timed out (20s)' : 'Sidecar 请求超时 (20s)'));
      }, timeoutMs);
      pendingRpc.set(reqId, { resolve, reject, timer });
      try {
        window.__agDiagRpc(JSON.stringify({ reqId, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pendingRpc.delete(reqId);
        reject(err);
      }
    });
  }

  // ---- Formatting Helpers ----
  function fmtCompact(n) {
    const v = Number(n) || 0;
    if (v >= 1e9) return `${(v / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
    return String(Math.round(v));
  }

  function fmtKpiTok(n) {
    const v = Number(n) || 0;
    if (v >= 1e9) return `${(v / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
    if (v >= 1e8) return `${Math.round(v / 1e6)}M`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
    if (v >= 1e4) return `${Math.round(v / 1e3)}K`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
    return String(Math.round(v));
  }

  function fmtCost(usd, { mode = 'cell' } = {}) {
    const u = Number(usd) || 0;
    const isCny = currency === 'CNY' && Number(fxState?.rate) > 0;
    const val = isCny ? u * Number(fxState.rate) : u;
    const sym = isCny ? '¥' : '$';
    if (val <= 0) return mode === 'cell' ? `${sym}0` : `${sym}0.00`;
    if (val < 0.01) return mode === 'exact' ? `${sym}${val.toFixed(4)}` : `<${sym}0.01`;
    if (mode === 'exact') {
      return `${sym}${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })}`;
    }
    if (val >= 1000) return `${sym}${(val / 1000).toFixed(val >= 10000 ? 1 : 2).replace(/\.0+$/, '')}k`;
    if (val >= 100) return `${sym}${Math.round(val)}`;
    if (val >= 10) return `${sym}${val.toFixed(1)}`;
    return `${sym}${val.toFixed(2)}`;
  }

  function fmtDeltaSec(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return remS > 0 ? `${m}m${remS}s` : `${m}m`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    if (h < 24) return remM > 0 ? `${h}h${remM}m` : `${h}h`;
    const d = Math.floor(h / 24);
    return `${d}d`;
  }

  function fmtTimeShort(tsSec) {
    if (!tsSec) return '--';
    const d = new Date(tsSec * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtTimeCompact(tsSec) {
    if (!tsSec) return '--';
    const d = new Date(tsSec * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtDeltaCompact(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    return `${Math.floor(h / 24)}d`;
  }

  function fmtCountdown(resetSec) {
    if (!resetSec || !Number.isFinite(resetSec)) return '--';
    const diff = Math.max(0, Math.floor(resetSec - Date.now() / 1000));
    if (diff === 0) return isEn() ? 'Resetting' : '即将重置';
    return fmtDurSec(diff, isEn());
  }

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

  // ---- Non-destructive USD <-> CNY Overview Rewriter ----
  function applyCurrencyToElement(el) {
    if (!el || el.childElementCount > 0) return;
    rewriteCurrencyNode(el, currency, fxState?.rate);
  }

  function applyCurrencyToCursorTip() {
    const tip = document.getElementById(CURSOR_TIP_ID);
    if (!tip) return;
    const raw = tip.textContent || '';
    if (!raw) return;

    if (currency === 'CNY' && Number(fxState?.rate) > 0) {
      const baseText = raw.includes('$') && !raw.includes('¥') ? raw : tip.dataset.agDiagOrigUsd || raw;
      if (!baseText.includes('$')) return;
      tip.dataset.agDiagOrigUsd = baseText;
      const lines = baseText.split('\n').map((line) => {
        if (/单价\s*\(\$|\bRate\s*\(\$/i.test(line)) return line;
        return convertUsdTextToCny(line, Number(fxState.rate));
      });
      const fxNote = isEn()
        ? `FX: 1 USD = ¥${Number(fxState.rate).toFixed(2)} (${fxState.mode === 'manual' ? 'Manual' : fxState.stale ? 'Cached' : 'Live'})`
        : `汇率：1 USD = ¥${Number(fxState.rate).toFixed(2)}（${fxState.mode === 'manual' ? '手动锁定' : fxState.stale ? '离线缓存' : '24h 实时'}）`;
      lines.push(fxNote);
      const next = lines.join('\n');
      if (tip.textContent !== next) tip.textContent = next;
    } else if (tip.dataset.agDiagOrigUsd) {
      const orig = tip.dataset.agDiagOrigUsd;
      delete tip.dataset.agDiagOrigUsd;
      if (tip.textContent !== orig) {
        tip.textContent = orig;
      }
    }
  }

  function syncOverviewCurrencyDom() {
    if (disposed || rewiringOverview) return;
    rewiringOverview = true;
    try {
      const panel = document.getElementById(PANEL_ID);
      if (panel) {
        panel
          .querySelectorAll('.ag-ta-cost-pill-val, .ag-ta-cost-cell, .ag-ta-kpi-val, .ag-ta-bar-val, .ag-ta-num-strong')
          .forEach(applyCurrencyToElement);
      }
      const hmTip = document.getElementById(HM_TOOLTIP_ID);
      if (hmTip) {
        hmTip.querySelectorAll('strong').forEach((el) => {
          if ((el.textContent || '').includes('$') || el.dataset.agDiagOrigUsd) {
            applyCurrencyToElement(el);
          }
        });
      }
      applyCurrencyToCursorTip();
    } finally {
      if (overviewMutationObserver) {
        try {
          overviewMutationObserver.takeRecords();
        } catch {}
      }
      rewiringOverview = false;
    }
  }

  function scheduleOverviewCurrencySync() {
    if (disposed || overviewSyncRaf || currency !== 'CNY') return;
    overviewSyncRaf = requestAnimationFrame(() => {
      overviewSyncRaf = null;
      if (!disposed) syncOverviewCurrencyDom();
    });
  }

  function ensureOverviewObservers() {
    if (disposed || typeof MutationObserver === 'undefined') return;
    if (!overviewMutationObserver) {
      overviewMutationObserver = new MutationObserver((mutations) => {
        if (disposed || rewiringOverview || currency !== 'CNY') return;
        let touchPanel = false;
        let touchTip = false;
        for (const m of mutations) {
          const t = m.target instanceof Element ? m.target : m.target?.parentElement;
          if (!t) continue;
          if (t.closest?.(`#${TOP_BAR_ID}, #${ROOT_ID}`)) continue;
          if (t.id === CURSOR_TIP_ID || t.closest?.(`#${CURSOR_TIP_ID}`) || t.id === HM_TOOLTIP_ID || t.closest?.(`#${HM_TOOLTIP_ID}`)) {
            touchTip = true;
          } else if (t.closest?.(`#${PANEL_ID}`)) {
            touchPanel = true;
          }
        }
        if (touchPanel || touchTip) {
          scheduleOverviewCurrencySync();
        }
      });
    }
    const panel = document.getElementById(PANEL_ID);
    if (panel && panel !== observedOverviewPanelEl) {
      overviewMutationObserver.observe(panel, { childList: true, subtree: true });
      observedOverviewPanelEl = panel;
    }
    const cTip = document.getElementById(CURSOR_TIP_ID);
    if (cTip && cTip !== observedCursorTipEl) {
      overviewMutationObserver.observe(cTip, { childList: true, subtree: true, characterData: true });
      observedCursorTipEl = cTip;
    }
    const hmTip = document.getElementById(HM_TOOLTIP_ID);
    if (hmTip && hmTip !== observedHmTipEl) {
      overviewMutationObserver.observe(hmTip, { childList: true, subtree: true });
      observedHmTipEl = hmTip;
    }
  }

  // ---- Read-only Host Fiber Quota Reader ----
  function findFrontendServices() {
    if (cachedServices?.cloudCodeService) return cachedServices;
    const rootEl =
      document.getElementById('root') ||
      document.getElementById('react-app') ||
      document.body?.firstElementChild ||
      null;
    if (!rootEl) return null;

    let rootFiber = null;
    try {
      for (const k of Object.keys(rootEl)) {
        if (k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')) {
          const cand = rootEl[k];
          if (cand && typeof cand === 'object') {
            rootFiber = cand.current || cand;
            break;
          }
        }
      }
    } catch {
      return null;
    }
    if (!rootFiber) return null;

    let cloudCodeService = null;
    let authService = null;
    let fiberUserStatus = null;
    const visited = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
    const queue = [rootFiber];
    let head = 0;
    let steps = 0;
    const startMs = performance?.now ? performance.now() : Date.now();

    const inspectBag = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 2) return;
      if (!cloudCodeService && typeof obj.retrieveUserQuotaSummary === 'function') {
        cloudCodeService = obj;
      }
      if (
        !authService &&
        (typeof obj._lsClient === 'object' ||
          typeof obj.getUserStatus === 'function' ||
          typeof obj.getAuthState === 'function')
      ) {
        authService = obj;
      }
      if (obj.core && typeof obj.core === 'object') {
        if (!cloudCodeService && typeof obj.core.retrieveUserQuotaSummary === 'function') {
          cloudCodeService = obj.core;
        } else if (
          !cloudCodeService &&
          obj.core.cloudCodeService &&
          typeof obj.core.cloudCodeService.retrieveUserQuotaSummary === 'function'
        ) {
          cloudCodeService = obj.core.cloudCodeService;
        }
        if (!authService && obj.core.authService && typeof obj.core.authService === 'object') {
          authService = obj.core.authService;
        }
      }
      if (!cloudCodeService && obj.cloudCodeService && typeof obj.cloudCodeService.retrieveUserQuotaSummary === 'function') {
        cloudCodeService = obj.cloudCodeService;
      }
      if (!authService && obj.authService && typeof obj.authService === 'object') {
        authService = obj.authService;
      }
      if (!fiberUserStatus && obj.userStatus && typeof obj.userStatus === 'object') {
        fiberUserStatus = obj.userStatus;
      }
      if (depth < 2 && obj.value && typeof obj.value === 'object') inspectBag(obj.value, depth + 1);
      if (depth < 2 && obj.services && typeof obj.services === 'object') inspectBag(obj.services, depth + 1);
    };

    while (head < queue.length && steps < 6000) {
      if ((steps & 127) === 127) {
        const elapsed = (performance?.now ? performance.now() : Date.now()) - startMs;
        if (elapsed > 60) break;
      }
      const node = queue[head++];
      if (!node || typeof node !== 'object') continue;
      if (visited) {
        if (visited.has(node)) continue;
        visited.add(node);
      }
      steps += 1;
      try {
        inspectBag(node.memoizedProps, 0);
        inspectBag(node.pendingProps, 0);
        if (!cloudCodeService && !authService) inspectBag(node.stateNode, 0);
      } catch {}
      if (cloudCodeService && authService) break;
      if (node.child) queue.push(node.child);
      if (node.sibling) queue.push(node.sibling);
      if (node.alternate && (!visited || !visited.has(node.alternate))) queue.push(node.alternate);
    }

    if (!cloudCodeService) return null;
    cachedServices = { cloudCodeService, authService, fiberUserStatus };
    return cachedServices;
  }

  function readBucketFraction(b) {
    if (!b || typeof b !== 'object') return null;
    const rem = b.remaining;
    if (rem && typeof rem === 'object') {
      if (rem.case === 'remainingFraction' && typeof rem.value === 'number') return Math.max(0, Math.min(1, rem.value));
      if (rem.case === 'remainingPercent' && typeof rem.value === 'number') return Math.max(0, Math.min(1, rem.value / 100));
      if (rem.case === 'isExhausted' && rem.value) return 0;
      if (typeof rem.value === 'number') return Math.max(0, Math.min(1, rem.value));
    }
    if (typeof b.remainingFraction === 'number') return Math.max(0, Math.min(1, b.remainingFraction));
    return null;
  }

  function readResetSec(rt) {
    if (!rt) return null;
    if (typeof rt === 'number' && Number.isFinite(rt)) return rt > 1e12 ? Math.floor(rt / 1000) : Math.floor(rt);
    if (typeof rt === 'string') {
      const s = rt.trim();
      if (!s) return null;
      if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
      }
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    }
    if (typeof rt === 'object') {
      const sec = Number(rt.seconds ?? rt.resetSec);
      if (Number.isFinite(sec) && sec > 0) return Math.floor(sec);
    }
    return null;
  }

  function mapGroupToPoolKey(displayName) {
    const low = String(displayName || '').toLowerCase();
    if (low.includes('argon')) return 'Argon';
    if (low.includes('claude') || low.includes('gpt') || low.includes('oss')) return 'Claude';
    return 'Gemini';
  }

  function normalizeQuotaGroups(rawGroups) {
    if (!Array.isArray(rawGroups)) return [];
    return rawGroups
      .filter((g) => g && typeof g === 'object')
      .map((g) => {
        const displayName = String(g.displayName || '').trim() || 'Quota';
        const buckets = Array.isArray(g.buckets)
          ? g.buckets.map((b) => {
              const bid = String(b?.bucketId || '').trim();
              const winRaw = String(b?.window || '').toLowerCase();
              const hay = `${winRaw} ${bid} ${b?.displayName || ''}`.toLowerCase();
              const win = /5h|five.?hour|5.?hour/.test(hay) ? '5h' : /week|7d/.test(hay) ? 'weekly' : winRaw || 'other';
              return {
                bucketId: bid,
                window: win,
                remainingFraction: readBucketFraction(b),
                resetSec: readResetSec(b?.resetTime ?? b?.resetSec)
              };
            })
          : [];
        return {
          displayName,
          poolKey: mapGroupToPoolKey(displayName),
          buckets
        };
      });
  }

  function hasExpiredQuotaBucket(nowSec = Math.floor(Date.now() / 1000)) {
    const groups = quotaState?.groups || [];
    for (const g of groups) {
      for (const b of g.buckets || []) {
        if (b?.resetSec > 0 && b.resetSec <= nowSec) return true;
      }
    }
    return false;
  }

  async function refreshQuota(force = false) {
    if (disposed || quotaLoading) return;
    const dueReset = hasExpiredQuotaBucket();
    if (!force && !dueReset && quotaState?.groups?.length && Date.now() - lastQuotaFetchMs < QUOTA_TTL_MS) {
      return;
    }
    const useForce = Boolean(force || dueReset);
    quotaLoading = true;
    renderDiagContent();
    try {
      const services = findFrontendServices();
      if (!services?.cloudCodeService) {
        quotaStatus = quotaState?.groups?.length ? 'stale' : 'unavailable';
        return;
      }
      const summary = await services.cloudCodeService.retrieveUserQuotaSummary(useForce);
      const rawGroups = Array.isArray(summary?.response?.groups)
        ? summary.response.groups
        : Array.isArray(summary?.groups)
          ? summary.groups
          : [];
      const groups = normalizeQuotaGroups(rawGroups);
      let tier = '';
      try {
        const ls = services.authService?._lsClient;
        const st =
          (ls && typeof ls.getUserStatus === 'function' ? await ls.getUserStatus({}) : null) ||
          (typeof services.authService?.getUserStatus === 'function' ? await services.authService.getUserStatus() : null) ||
          services.fiberUserStatus;
        const u = st?.userStatus || st;
        tier = String(u?.userTier?.name || u?.userTier?.id || u?.tierLabel || u?.planName || '').trim();
      } catch {}

      if (groups.length > 0) {
        quotaState = {
          updatedAtSec: Math.floor(Date.now() / 1000),
          tier,
          groups
        };
        lastQuotaFetchMs = Date.now();
        quotaStatus = 'ready';
        writeStoredQuota(quotaState);
        if (poolWindowMap.size === 0 && activeView === 'diag' && !diagLoading) {
          void fetchDiagnostics(false);
        }
      } else {
        quotaStatus = quotaState?.groups?.length ? 'stale' : 'unavailable';
      }
    } catch {
      cachedServices = null;
      quotaStatus = quotaState?.groups?.length ? 'stale' : 'unavailable';
    } finally {
      quotaLoading = false;
      renderDiagContent();
    }
  }

  function buildPoolWindowsParam() {
    const out = [];
    const groups = quotaState?.groups || [];
    for (const g of groups) {
      const bWk = g.buckets?.find((b) => b.window === 'weekly' && b.resetSec);
      if (bWk) {
        out.push({
          key: `${g.poolKey}:weekly`,
          pool: g.poolKey,
          sinceSec: bWk.resetSec - 7 * 86400
        });
      }
      const b5h = g.buckets?.find((b) => b.window === '5h' && b.resetSec);
      if (b5h) {
        out.push({
          key: `${g.poolKey}:5h`,
          pool: g.poolKey,
          sinceSec: b5h.resetSec - 5 * 3600
        });
      }
    }
    return out;
  }

  // ---- Data Fetchers ----
  async function syncFxInit() {
    if (fxInitialized) return;
    fxInitialized = true;
    try {
      const res = await callDiagRpc('getFx', {}, 8000);
      if (disposed || !res) return;
      if (res.fx) fxState = res.fx;
      if (res.config) {
        diagConfig = res.config;
        if (!window.localStorage.getItem(CURRENCY_STORAGE_KEY) && res.config.currency) {
          currency = res.config.currency === 'CNY' ? 'CNY' : 'USD';
          writeStoredCurrency(currency);
        }
        if (window.localStorage.getItem(REMEMBER_TAB_KEY) === null && typeof res.config.rememberLastTab === 'boolean') {
          rememberLastTab = res.config.rememberLastTab;
          writeStoredRememberTab(rememberLastTab);
        }
      }
      renderTopBar();
      syncOverviewCurrencyDom();
    } catch {}
  }

  async function fetchDiagnostics(force = false) {
    if (disposed) return;
    const seq = ++fetchReqSeq;
    diagLoading = true;
    diagError = '';
    renderDiagContent();
    try {
      const res = await callDiagRpc(
        'query',
        {
          ...queryState,
          poolWindows: buildPoolWindowsParam(),
          force
        },
        25000
      );
      if (disposed || seq !== fetchReqSeq) return;
      diagData = res;
      if (res?.pagination?.page && res.pagination.page !== queryState.page) {
        queryState.page = res.pagination.page;
      }
      if (res?.poolWindowStats && typeof res.poolWindowStats === 'object') {
        for (const [winKey, st] of Object.entries(res.poolWindowStats)) {
          poolWindowMap.set(winKey, {
            costUsd: Number(st?.costUsd) || 0,
            calls: Number(st?.calls) || 0
          });
        }
      }
      if (res?.fx) fxState = res.fx;
      if (res?.config) diagConfig = res.config;
      diagError = '';
      renderTopBar();
      syncOverviewCurrencyDom();
    } catch (err) {
      if (disposed || seq !== fetchReqSeq) return;
      diagError = String(err?.message || err || 'Failed to load diagnostics');
    } finally {
      if (!disposed && seq === fetchReqSeq) {
        diagLoading = false;
        renderDiagContent();
      }
    }
  }

  async function toggleCurrency(nextCur) {
    currency = nextCur === 'CNY' ? 'CNY' : 'USD';
    writeStoredCurrency(currency);
    renderTopBar();
    syncOverviewCurrencyDom();
    if (activeView === 'diag') renderDiagContent();
    try {
      const res = await callDiagRpc('updateConfig', { currency }, 5000);
      if (res?.fx) fxState = res.fx;
      if (res?.config) diagConfig = res.config;
      renderTopBar();
      syncOverviewCurrencyDom();
    } catch {}
  }

  // ---- Top Bar & View Switching ----
  function renderTopBar() {
    const bar = document.getElementById(TOP_BAR_ID);
    if (!bar) return;
    const en = isEn();
    const rateVal = Number(fxState?.rate || 7.25).toFixed(2);
    const fxBadgeText =
      fxState?.mode === 'manual'
        ? en
          ? `Fixed ¥${rateVal}`
          : `固定 ¥${rateVal}`
        : fxState?.stale
          ? en
            ? `Cached ¥${rateVal}`
            : `缓存 ¥${rateVal}`
          : `1$ ≈ ¥${rateVal}`;

    bar.innerHTML =
      `<div class="ag-diag-top-left">` +
      `  <div id="ag-diag-view-sw" class="ag-ta-seg" role="tablist">` +
      `    <button type="button" class="ag-ta-seg-btn ${activeView === 'overview' ? 'active' : ''}" data-diag-view="overview">${en ? 'Overview' : '概览统计'}</button>` +
      `    <button type="button" class="ag-ta-seg-btn ${activeView === 'diag' ? 'active' : ''}" data-diag-view="diag">${en ? 'Quota & Request Diagnostics' : '额度与请求诊断'}</button>` +
      `  </div>` +
      `</div>` +
      `<div class="ag-diag-top-right">` +
      `  <div id="ag-diag-curr-sw" class="ag-ta-seg">` +
      `    <button type="button" class="ag-ta-seg-btn ${currency === 'USD' ? 'active' : ''}" data-diag-cur="USD">$ USD</button>` +
      `    <button type="button" class="ag-ta-seg-btn ${currency === 'CNY' ? 'active' : ''}" data-diag-cur="CNY">¥ CNY</button>` +
      `  </div>` +
      `  <button type="button" id="ag-diag-fx-pill" class="ag-diag-fx-pill ag-diag-num" title="${
        en ? 'Click to configure FX rate & diagnostic thresholds' : '点击设置汇率与掉缓存诊断阈值'
      }">${esc(fxBadgeText)}</button>` +
      `</div>`;

    bar.querySelectorAll('[data-diag-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-diag-view') === 'diag' ? 'diag' : 'overview';
        if (activeView === next) return;
        activeView = next;
        writeStoredLastTab(activeView);
        applyViewMode();
      });
    });
    bar.querySelectorAll('[data-diag-cur]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-diag-cur') === 'CNY' ? 'CNY' : 'USD';
        void toggleCurrency(next);
      });
    });
    bar.querySelector('#ag-diag-fx-pill')?.addEventListener('click', () => {
      if (activeView !== 'diag') {
        activeView = 'diag';
        writeStoredLastTab(activeView);
        settingsDrawerOpen = true;
        applyViewMode();
      } else {
        settingsDrawerOpen = !settingsDrawerOpen;
        renderDiagContent();
      }
    });
  }

  function applyViewMode() {
    const panel = document.getElementById(PANEL_ID);
    const root = document.getElementById(ROOT_ID);
    if (!panel || !root) return;
    const isDiag = activeView === 'diag';
    panel.classList.toggle('ag-diag-view-active', isDiag);
    root.hidden = !isDiag;
    renderTopBar();
    if (isDiag) {
      renderDiagContent();
      void refreshQuota(false);
      if (!diagData && !diagLoading) {
        void fetchDiagnostics(false);
      }
    } else {
      syncOverviewCurrencyDom();
    }
  }

  // ---- Render Helpers for Zoned Diagnostics UI ----
  function setZoneHtml(el, html) {
    if (!el) return false;
    if (el._agPrevHtml === html) return false;
    el._agPrevHtml = html;
    el.innerHTML = html;
    return true;
  }

  function buildQuotaZoneHtml() {
    const en = isEn();
    const groups = quotaState?.groups || [];
    const syncBusy = quotaLoading || diagLoading;
    const sum = diagData?.summary;
    const ruleTip = en
      ? `Includes step_type=23 compaction; red flags same-model drops within ${diagConfig.thresholds.maxIntervalSec}s (Ctx ≥ ${fmtCompact(diagConfig.thresholds.minContextTok)})${sum?.forkedDuplicatesFolded ? ` · ${sum.forkedDuplicatesFolded} fork duplicates folded` : ''}`
      : `已纳入 step_type=23 压缩计价；同模型 ${diagConfig.thresholds.maxIntervalSec}s 内且上下文 ≥ ${fmtCompact(diagConfig.thresholds.minContextTok)} 掉缓存自动标红${sum?.forkedDuplicatesFolded ? ` · 已折叠 ${sum.forkedDuplicatesFolded} 条分支重复调用` : ''}`;

    const headerHtml =
      `  <div class="ag-diag-sec-bar">` +
      `    <div class="ag-diag-sec-left">` +
      `      <h2 class="ag-diag-sec-title">${en ? 'Model Pool Quotas' : '实时模型池额度'}</h2>` +
      (quotaState?.tier ? `<span class="ag-ta-badge ag-diag-num">${esc(quotaState.tier)}</span>` : '') +
      `      <span class="ag-diag-sec-sub">${
        en
          ? 'Tick = remaining time % (bar past tick = on track) · click row to filter'
          : '竖线 = 剩余时间比例（彩条过线即够用）· 点击进度条筛选该周期'
      }</span>` +
      `    </div>` +
      `    <div class="ag-diag-sec-right">` +
      `      <button type="button" id="ag-diag-refresh-all" class="ag-ta-refresh" title="${esc(
        en
          ? 'Refresh live quotas and request logs (Shift+Click to rebuild SQLite index)'
          : '刷新实时额度与请求明细（Shift+点击强制重扫索引）'
      )}">${syncBusy ? (en ? 'Syncing…' : '同步中…') : en ? 'Refresh' : '刷新'}</button>` +
      `      <button type="button" id="ag-diag-settings-btn" class="ag-ta-refresh" title="${esc(ruleTip)}">⚙ ${
        en ? 'Rules & FX' : '阈值与汇率'
      }</button>` +
      `    </div>` +
      `  </div>`;

    if (groups.length === 0) {
      const msg = quotaLoading
        ? en
          ? 'Reading host quota service…'
          : '正在读取宿主实时配额…'
        : quotaStatus === 'unavailable'
          ? en
            ? 'Host quota interface unavailable. Local request diagnostics below remain active.'
            : '宿主内部额度接口暂不可用，下方本地请求诊断与计价不受影响。'
          : en
            ? 'Pending quota sync…'
            : '等待读取实时额度…';
      return `${headerHtml}<div class="ag-ta-card"><div class="ag-diag-muted-note">${esc(msg)}</div></div>`;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const cardsHtml = groups
      .map((g) => {
        const poolTitle = g.poolKey === 'Claude' ? 'Claude & GPT' : g.poolKey;
        const b5h = g.buckets.find((b) => b.window === '5h');
        const bWk = g.buckets.find((b) => b.window === 'weekly');
        const weekCost = poolWindowMap.get(`${g.poolKey}:weekly`) || poolWindowMap.get(g.poolKey);
        const fiveHCost = poolWindowMap.get(`${g.poolKey}:5h`);
        const isWeeklyExhausted = Boolean(bWk && bWk.remainingFraction !== null && bWk.remainingFraction <= 0);
        const wkUsedFrac = bWk && bWk.remainingFraction !== null ? Math.max(0, 1 - bWk.remainingFraction) : 0;

        const renderBar = (b, label, winSec, isWeekly) => {
          if (!b || b.remainingFraction === null) return '';
          const pct = Math.round(b.remainingFraction * 100);
          const locked = !isWeekly && isWeeklyExhausted;
          const lvl = locked ? 'locked' : pct <= 10 ? 'crit' : pct <= 25 ? 'warn' : 'ok';
          const resetRight = locked
            ? en
              ? 'Weekly 0%'
              : '周额度已用完'
            : b.resetSec
              ? b.resetSec <= nowSec
                ? en
                  ? 'Resetting'
                  : '待刷新'
                : en
                  ? `resets in ${fmtCountdown(b.resetSec)}`
                  : `${fmtCountdown(b.resetSec)} 后重置`
              : en
                ? 'Full · Standby'
                : '满额未计时';
          const winStartSec = b.resetSec ? b.resetSec - winSec : 0;
          const pinKey = `${g.poolKey}:${b.window}`;
          const isPinned = queryState.pinnedWindowKey === pinKey;

          const paceInfo = computeQuotaPace({
            remainingFraction: b.remainingFraction,
            resetSec: b.resetSec,
            windowSec: winSec,
            nowSec,
            blockedByWeekly: locked
          });
          const markerPct = paceInfo?.markerPct;
          const forecast = formatQuotaForecast(paceInfo, { isWeekly, en });

          const tipParts = [];
          if (locked) {
            tipParts.push(
              en
                ? 'Weekly quota for this pool is 0%; even if 5h resets, usage remains paused until weekly reset.'
                : '该模型池本周总额度已用完；即使 5h 到点重置也需等下方周限额重置后恢复'
            );
          } else {
            if (b.resetSec) {
              tipParts.push(en ? 'Click to filter requests in this cycle' : '点击筛选本周期请求明细');
            }
            if (markerPct !== null && markerPct !== undefined) {
              tipParts.push(
                en
                  ? `Time pace tick: ${markerPct}% of time remaining in cycle`
                  : `时间进度参考：当前周期时间还剩 ${markerPct}%（剩余额度高于 ${markerPct}% 代表进度够用）`
              );
            }
          }
          if (!isWeekly && fiveHCost && fiveHCost.calls > 0) {
            tipParts.push(
              en
                ? `Local 5h spend: ${fmtCost(fiveHCost.costUsd, { mode: 'exact' })} (${fiveHCost.calls} calls)`
                : `本 5h 窗口本地已用 ${fmtCost(fiveHCost.costUsd, { mode: 'exact' })}（${fiveHCost.calls} 次请求）`
            );
          }

          const clickAttrs =
            winStartSec > 0
              ? `data-pin-pool="${esc(g.poolKey)}" data-pin-since="${winStartSec}" data-pin-key="${esc(pinKey)}" data-pin-lbl="${esc(`${poolTitle} · ${label}`)}"`
              : '';

          const pinChip = winStartSec > 0
            ? `<span class="ag-diag-q-pin-chip">${
                isPinned ? (en ? 'Filtered ×' : '筛选中 ×') : en ? 'Filter' : '筛选此周期'
              }</span>`
            : '';

          const fillWidth = calcBarFillPct(pct);
          const showMarker = markerPct !== null && markerPct !== undefined && pct > 0;

          return (
            `<div class="ag-diag-q-row ${isPinned ? 'active' : ''} ${locked ? 'ag-diag-q-row--locked' : ''}" ${clickAttrs} title="${esc(tipParts.join(' | '))}">` +
            `  <div class="ag-diag-q-top">` +
            `    <span class="ag-diag-q-left">` +
            `      <span class="ag-diag-q-lbl">${esc(label)}</span>` +
            pinChip +
            `    </span>` +
            `    <span class="ag-diag-q-right ag-diag-num">` +
            `      <strong class="ag-diag-q-pct" data-lvl="${lvl}">${pct}%</strong>` +
            `      <span class="ag-diag-q-cd">${esc(resetRight)}</span>` +
            `    </span>` +
            `  </div>` +
            `  <div class="ag-diag-q-track" data-empty="${fillWidth === 0 ? '1' : '0'}">` +
            `    <div class="ag-diag-q-track-clip"><div class="ag-diag-q-fill" data-lvl="${lvl}" style="width:${fillWidth}%"></div></div>` +
            (showMarker ? `<span class="ag-diag-q-marker" style="left:${markerPct}%"></span>` : '') +
            `  </div>` +
            (forecast
              ? `<div class="ag-diag-q-forecast">` +
                `  <span class="ag-diag-q-fbadge" data-lvl="${esc(forecast.level)}">${esc(forecast.badge)}</span>` +
                `  <span class="ag-diag-q-ftext" data-lvl="${esc(forecast.level)}">${esc(forecast.text)}</span>` +
                `</div>`
              : '') +
            `</div>`
          );
        };

        let budgetHtml;
        let budgetTitle = '';
        if (weekCost && weekCost.calls > 0) {
          const usedStr = fmtCost(weekCost.costUsd, { mode: 'cell' });
          if (isWeeklyExhausted) {
            budgetHtml = en
              ? `<span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">Used this week</span><span class="ag-diag-q-bval ag-diag-num">${esc(usedStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bstate-done">Weekly quota used up, awaiting reset</span>`
              : `<span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">本周已用</span><span class="ag-diag-q-bval ag-diag-num">${esc(usedStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bstate-done">本周额度已用完，等待重置</span>`;
            budgetTitle = en
              ? `Spent ${fmtCost(weekCost.costUsd, { mode: 'exact' })} API-equiv across ${weekCost.calls} calls in this depleted week`
              : `本周已消耗等效 API 价值：${fmtCost(weekCost.costUsd, { mode: 'exact' })}（共 ${weekCost.calls} 次请求，周额度已用尽）`;
          } else if (wkUsedFrac >= 0.05 && weekCost.costUsd > 0) {
            const estTotalUsd = weekCost.costUsd / wkUsedFrac;
            const estRemainUsd = Math.max(0, estTotalUsd - weekCost.costUsd);
            const remStr = fmtCost(estRemainUsd, { mode: 'cell' });
            const totalStr = fmtCost(estTotalUsd, { mode: 'cell' });
            budgetHtml = en
              ? `<span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">Used</span><span class="ag-diag-q-bval ag-diag-num">${esc(usedStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">Est. left</span><span class="ag-diag-q-bval ag-diag-num">≈ ${esc(remStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">Est. week</span><span class="ag-diag-q-bval--muted ag-diag-num">≈ ${esc(totalStr)}</span></span>`
              : `<span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">本周已用</span><span class="ag-diag-q-bval ag-diag-num">${esc(usedStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">预计剩余</span><span class="ag-diag-q-bval ag-diag-num">≈ ${esc(remStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">预计总额</span><span class="ag-diag-q-bval--muted ag-diag-num">≈ ${esc(totalStr)}</span></span>`;
            budgetTitle = en
              ? `Used this week: ${fmtCost(weekCost.costUsd, { mode: 'exact' })} (${(wkUsedFrac * 100).toFixed(1)}% of quota) | Est. remaining: ~${fmtCost(estRemainUsd, { mode: 'exact' })} | Est. full-week total: ~${fmtCost(estTotalUsd, { mode: 'exact' })}`
              : `本周已消耗：${fmtCost(weekCost.costUsd, { mode: 'exact' })}（共 ${weekCost.calls} 次，已耗 ${(wkUsedFrac * 100).toFixed(1)}%） | 预计剩余可用：≈ ${fmtCost(estRemainUsd, { mode: 'exact' })} | 预计整周总额度：≈ ${fmtCost(estTotalUsd, { mode: 'exact' })}（按当前模型单价线性推算，仅供参考）`;
          } else {
            budgetHtml = en
              ? `<span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">Used this week</span><span class="ag-diag-q-bval ag-diag-num">${esc(usedStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bstate-done">Est. total shown once ≥5% used</span>`
              : `<span class="ag-diag-q-bitem"><span class="ag-diag-q-blbl">本周已用</span><span class="ag-diag-q-bval ag-diag-num">${esc(usedStr)}</span></span><span class="ag-diag-q-bdivider"></span><span class="ag-diag-q-bstate-done">消耗满 5% 后估算剩余与总额</span>`;
            budgetTitle = en
              ? `Used this week: ${fmtCost(weekCost.costUsd, { mode: 'exact' })} (${weekCost.calls} calls)`
              : `本周已消耗：${fmtCost(weekCost.costUsd, { mode: 'exact' })}（共 ${weekCost.calls} 次请求）`;
          }
        } else {
          budgetHtml = `<span class="ag-diag-q-bstate-done">${
            en ? 'No local calls recorded this week yet' : '本周暂无本地调用记录'
          }</span>`;
        }

        const callsChip =
          weekCost && weekCost.calls > 0
            ? `<span class="ag-diag-q-calls ag-diag-num">${en ? `${weekCost.calls} calls this week` : `本周 ${weekCost.calls} 次调用`}</span>`
            : '';

        const bar5hHtml = renderBar(b5h, en ? '5h Limit' : '5h 限额', 5 * 3600, false);
        const barWkHtml = renderBar(bWk, en ? 'Weekly Limit' : '周限额', 7 * 86400, true);

        return (
          `<div class="ag-ta-card ag-diag-q-card">` +
          `  <div class="ag-diag-q-head">` +
          `    <div class="ag-diag-q-title-wrap">` +
          `      <span class="ag-diag-pool-dot" data-pool="${esc(g.poolKey)}"></span>` +
          `      <span class="ag-diag-q-name">${esc(poolTitle)}</span>` +
          `    </div>` +
          callsChip +
          `  </div>` +
          `  <div class="ag-diag-q-budget-bar" title="${esc(budgetTitle)}">${budgetHtml}</div>` +
          bar5hHtml +
          (bar5hHtml && barWkHtml ? `<div class="ag-diag-q-sep"></div>` : '') +
          barWkHtml +
          `</div>`
        );
      })
      .join('');

    return `${headerHtml}<div class="ag-diag-q-grid">${cardsHtml}</div>`;
  }

  function buildSettingsDrawerHtml() {
    if (!settingsDrawerOpen) return '';
    const en = isEn();
    const th = diagConfig?.thresholds || {};
    const manualVal = diagConfig?.fxManualRate ? String(diagConfig.fxManualRate) : '';
    return (
      `<div class="ag-ta-card ag-diag-drawer">` +
      `  <div class="ag-diag-drawer-grid">` +
      `    <label class="ag-diag-field ag-diag-field--fx">` +
      `      <span>${en ? 'Manual USD→CNY Rate (empty = auto 24h)' : '手动固定汇率 (留空则每 24h 自动拉取)'}</span>` +
      `      <div style="display:flex;gap:6px;">` +
      `        <input id="ag-diag-cfg-fx" class="ag-ta-input ag-diag-num" type="number" step="0.01" min="1" max="30" placeholder="7.25" value="${esc(manualVal)}" />` +
      `        <button type="button" id="ag-diag-fx-now" class="ag-ta-refresh">${en ? 'Fetch Live' : '立即更新汇率'}</button>` +
      `      </div>` +
      `    </label>` +
      `    <label class="ag-diag-field">` +
      `      <span>${en ? 'Max Short-Interval (sec)' : '短间隔上限 (秒)'}</span>` +
      `      <input id="ag-diag-cfg-int" class="ag-ta-input ag-diag-num" type="number" min="30" max="3600" value="${Number(th.maxIntervalSec || 300)}" />` +
      `    </label>` +
      `    <label class="ag-diag-field">` +
      `      <span>${en ? 'Min Context (tokens)' : '最小上下文门槛 (tokens)'}</span>` +
      `      <input id="ag-diag-cfg-ctx" class="ag-ta-input ag-diag-num" type="number" min="1000" max="500000" step="1000" value="${Number(th.minContextTok || 16000)}" />` +
      `    </label>` +
      `    <label class="ag-diag-field">` +
      `      <span>${en ? 'Min Cache Hit (%)' : '低命中率红线 (%)'}</span>` +
      `      <input id="ag-diag-cfg-hit" class="ag-ta-input ag-diag-num" type="number" min="5" max="95" value="${Math.round(Number(th.minCacheRate ?? 0.5) * 100)}" />` +
      `    </label>` +
      `    <label class="ag-diag-field">` +
      `      <span>${en ? 'Sudden Drop Threshold (%)' : '骤降幅度红线 (%)'}</span>` +
      `      <input id="ag-diag-cfg-drop" class="ag-ta-input ag-diag-num" type="number" min="5" max="95" value="${Math.round(Number(th.maxDropPct ?? 0.3) * 100)}" />` +
      `    </label>` +
      `  </div>` +
      `  <div class="ag-diag-drawer-actions">` +
      `    <div class="ag-diag-drawer-toggles">` +
      `      <label class="ag-ta-check-lbl">` +
      `        <input id="ag-diag-dedupe-cb" type="checkbox" ${queryState.dedupeForks ? 'checked' : ''} />` +
      `        <span>${en ? 'Fold Fork Duplicates' : '折叠分支重复调用'}</span>` +
      `      </label>` +
      `      <label class="ag-ta-check-lbl" title="${esc(
        en
          ? 'Off: always open Overview first. On: remember your last opened tab.'
          : '关闭时每次打开 Token 统计默认进入概览页；开启后自动恢复上次停留的标签页'
      )}">` +
      `        <input id="ag-diag-remember-tab-cb" type="checkbox" ${rememberLastTab ? 'checked' : ''} />` +
      `        <span>${en ? 'Remember last tab' : '记住上次打开的页面'}</span>` +
      `      </label>` +
      `    </div>` +
      `    <button type="button" id="ag-diag-cfg-save" class="ag-diag-primary-btn">${en ? 'Save & Re-evaluate' : '保存并重新诊断'}</button>` +
      `    <button type="button" id="ag-diag-cfg-close" class="ag-ta-refresh">${en ? 'Close' : '收起'}</button>` +
      `  </div>` +
      `</div>`
    );
  }

  function buildKpiZoneHtml(sum) {
    if (!sum) return '';
    const en = isEn();
    const isAllActive = queryState.status === 'all';
    const isCompActive = queryState.status === 'compaction';
    const isDropActive = queryState.status === 'cache_drop';
    const hitPctStr = sum.avgCacheRate !== null ? `${(sum.avgCacheRate * 100).toFixed(1)}%` : '--';
    const srcParts = [];
    if ((sum.bySource.desktop || 0) > 0 || ((sum.bySource.cli || 0) === 0 && (sum.bySource.wsl || 0) === 0)) {
      srcParts.push(`${en ? 'App' : '桌面'} ${sum.bySource.desktop || 0}`);
    }
    if ((sum.bySource.cli || 0) > 0) srcParts.push(`CLI ${sum.bySource.cli}`);
    if ((sum.bySource.wsl || 0) > 0) srcParts.push(`WSL ${sum.bySource.wsl}`);

    const dropExtraText =
      sum.cacheDropCalls > 0
        ? `${en ? 'Extra ' : '多花 '}${esc(fmtCost(sum.cacheDropWasteUsd, { mode: 'cell' }))}`
        : esc(fmtCost(0, { mode: 'cell' }));

    return (
      `<div class="ag-diag-kpi-grid">` +
      `  <button type="button" class="ag-diag-kpi-card ag-diag-kpi-btn ${isAllActive ? 'active' : ''}" data-kpi-status="all" title="${
        en
          ? `In ${fmtCompact(sum.inTok)} · Cache ${fmtCompact(sum.cacheRead)} · Out ${fmtCompact(sum.outTok)} (click to show all)`
          : `新入 ${fmtCompact(sum.inTok)} · 缓读 ${fmtCompact(sum.cacheRead)} · 输出 ${fmtCompact(sum.outTok)}（点击查看全部请求）`
      }">` +
      `    <div class="ag-diag-kpi-top">` +
      `      <span class="ag-diag-kpi-lbl">${en ? 'Total Calls' : '全部调用'}</span>` +
      `      <span class="ag-diag-kpi-chip">${isAllActive ? (en ? 'Active' : '当前视图') : en ? 'Show All' : '查看全部'}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-val-row">` +
      `      <span class="ag-diag-kpi-val-main-wrap"><span class="ag-diag-kpi-main ag-diag-num">${sum.totalCalls}</span>${en ? '' : '<span class="ag-diag-kpi-unit">次</span>'}</span>` +
      `      <span class="ag-diag-kpi-extra ag-diag-num">${esc(fmtCost(sum.totalCostUsd, { mode: 'cell' }))}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-sub ag-diag-num">${en ? 'In' : '入'} ${fmtKpiTok(sum.inTok)} · ${en ? 'Hit' : '缓'} ${fmtKpiTok(sum.cacheRead)} · ${en ? 'Out' : '出'} ${fmtKpiTok(sum.outTok)}</div>` +
      `  </button>` +
      `  <button type="button" class="ag-diag-kpi-card ag-diag-kpi-btn ${isCompActive ? 'active' : ''}" data-kpi-status="compaction" title="${
        en
          ? `Compacted ${fmtCompact(sum.compactionTok)} · Rebuilds ${sum.postCompactionCalls} (click to filter)`
          : `累计压缩 ${fmtCompact(sum.compactionTok)} · 触发重建 ${sum.postCompactionCalls} 次（点击筛选）`
      }">` +
      `    <div class="ag-diag-kpi-top">` +
      `      <span class="ag-diag-kpi-lbl">${en ? 'Compactions' : '上下文压缩'}</span>` +
      `      <span class="ag-diag-kpi-chip">${isCompActive ? (en ? 'Selected ×' : '已选 ×') : en ? 'Filter' : '筛选'}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-val-row">` +
      `      <span class="ag-diag-kpi-val-main-wrap"><span class="ag-diag-kpi-main ag-diag-num">${sum.compactionCalls}</span>${en ? '' : '<span class="ag-diag-kpi-unit">次</span>'}</span>` +
      `      <span class="ag-diag-kpi-extra ag-diag-num">${esc(fmtCost(sum.compactionCostUsd, { mode: 'cell' }))}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-sub ag-diag-num">${en ? 'Compacted' : '压缩'} ${fmtKpiTok(sum.compactionTok)} · ${en ? 'Rebuilds' : '重建'} ${sum.postCompactionCalls}${en ? '' : ' 次'}</div>` +
      `  </button>` +
      `  <button type="button" class="ag-diag-kpi-card ag-diag-kpi-btn ${isDropActive ? 'active' : ''}" data-kpi-status="cache_drop" title="${
        en
          ? `Abnormal cache drops within short intervals · missed ${fmtCompact(sum.cacheDropLostTok)} tokens (click to filter)`
          : `同模型短间隔内缓存命中异常骤降 · 失效缓存约 ${fmtCompact(sum.cacheDropLostTok)} tokens（点击筛选）`
      }">` +
      `    <div class="ag-diag-kpi-top">` +
      `      <span class="ag-diag-kpi-lbl">${en ? 'Cache Drops' : '掉缓存'}</span>` +
      `      <span class="ag-diag-kpi-chip">${isDropActive ? (en ? 'Selected ×' : '已选 ×') : en ? 'Filter' : '筛选'}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-val-row">` +
      `      <span class="ag-diag-kpi-val-main-wrap"><span class="ag-diag-kpi-main ag-diag-num" data-tone="${sum.cacheDropCalls > 0 ? 'err' : 'ok'}">${sum.cacheDropCalls}</span>${en ? '' : '<span class="ag-diag-kpi-unit">次</span>'}</span>` +
      `      <span class="ag-diag-kpi-extra ag-diag-num" data-tone="${sum.cacheDropCalls > 0 ? 'err' : 'ok'}">${dropExtraText}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-sub ag-diag-num">${en ? 'Missed' : '失效缓存'} ${fmtKpiTok(sum.cacheDropLostTok)}</div>` +
      `  </button>` +
      `  <div class="ag-diag-kpi-card ag-diag-kpi-static">` +
      `    <div class="ag-diag-kpi-top">` +
      `      <span class="ag-diag-kpi-lbl">${en ? 'Avg Cache Hit' : '缓存命中率'}</span>` +
      `      <span class="ag-diag-kpi-readonly-tag">${en ? 'Read-only' : '只读'}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-val-row">` +
      `      <span class="ag-diag-kpi-main ag-diag-num">${hitPctStr}</span>` +
      `    </div>` +
      `    <div class="ag-diag-kpi-sub ag-diag-num">${esc(srcParts.join(' · '))}</div>` +
      `  </div>` +
      `</div>`
    );
  }

  function renderStatusBadgeHtml(item) {
    const en = isEn();
    switch (item.diagStatus) {
      case 'compaction':
        return `<span class="ag-diag-tag ag-diag-tag--comp" title="${
          en ? `Context compaction step (${item.durSec || 0}s)` : `上下文压缩调用（耗时 ${item.durSec || 0}s）`
        }">${en ? 'Compact' : '压缩'}</span>`;
      case 'post_compaction':
        return `<span class="ag-diag-tag ag-diag-tag--post" title="${
          en ? 'First turn after compaction (expected cache rebuild)' : '压缩后首轮缓存重建（正常重置，不标红）'
        }">${en ? 'Rebuild' : '压缩重建'}</span>`;
      case 'cache_drop': {
        const prevStr = item.prevCacheRate !== null ? `${Math.round(item.prevCacheRate * 100)}%` : '--';
        const curStr = item.cacheRate !== null ? `${Math.round(item.cacheRate * 100)}%` : '--';
        const wasteStr = fmtCost(item.wasteUsd, { mode: 'exact' });
        return `<span class="ag-diag-tag ag-diag-tag--drop" title="${
          en
            ? `Cache dropped ${prevStr} → ${curStr} within ${fmtDeltaSec(item.deltaSec)}; est. extra cost ${wasteStr}`
            : `${fmtDeltaSec(item.deltaSec)} 内缓存从 ${prevStr} 跌至 ${curStr}；预计多消耗 ${wasteStr}`
        }">${en ? 'Drop' : '掉缓存'}</span>`;
      }
      default:
        return '';
    }
  }

  function buildTableRowsHtml(items) {
    const en = isEn();
    if (!items || items.length === 0) {
      return `<tr><td colspan="5" class="ag-ta-empty">${
        diagLoading
          ? en
            ? 'Scanning Desktop + CLI + WSL2 databases…'
            : '正在扫描桌面端 + CLI + WSL2 会话库…'
          : esc(diagError || (en ? 'No matching requests' : '当前筛选条件下暂无请求记录'))
      }</td></tr>`;
    }
    return items
      .map((it) => {
        const rateStr = it.cacheRate !== null ? `${(it.cacheRate * 100).toFixed(1)}%` : '--';
        const isDrop = it.diagStatus === 'cache_drop';
        const isComp = it.kind === 'compaction';
        const rowCls = isDrop ? 'ag-diag-row-drop' : isComp ? 'ag-diag-row-comp' : '';
        const nonDesktopBadge =
          it.source === 'cli'
            ? '<span class="ag-ta-badge">CLI</span>'
            : it.source === 'wsl'
              ? '<span class="ag-ta-badge">WSL2</span>'
              : '';
        const badgeHtml = renderStatusBadgeHtml(it);
        const compactModel = shortModelName(it.model);
        const cacheAndDelta =
          it.deltaSec !== null && it.deltaSec !== undefined ? `${rateStr} · ${fmtDeltaCompact(it.deltaSec)}` : rateStr;
        const dropSubHtml =
          isDrop && it.prevCacheRate !== null
            ? `<span class="ag-diag-num">${Math.round(it.prevCacheRate * 100)}%→${Math.round((it.cacheRate || 0) * 100)}%</span>${
                it.wasteUsd > 0
                  ? ` · ${en ? 'extra ' : '多花 '}<span class="ag-diag-num">${esc(fmtCost(it.wasteUsd, { mode: 'exact' }))}</span>`
                  : ''
              }`
            : '';

        return (
          `<tr class="${rowCls}" title="${esc(`#${it.stepIdx} · ${it.model} · ${fmtTimeShort(it.ts)}`)}">` +
          `  <td class="ag-diag-num ag-diag-td-time">` +
          `    <div>${esc(fmtTimeCompact(it.ts))}</div>` +
          (nonDesktopBadge ? `<div class="ag-diag-sub-meta">${nonDesktopBadge}</div>` : '') +
          `  </td>` +
          `  <td class="ag-diag-td-sess">` +
          `    <div class="ag-diag-sess-top">` +
          `      <button type="button" class="ag-diag-sess-link" data-pick-sess="${esc(it.cid)}" data-pick-title="${esc(it.title)}" title="${esc(it.title)}">${esc(it.title)}</button>` +
          badgeHtml +
          `    </div>` +
          `    <div class="ag-diag-sub-meta ag-diag-ellipsis" title="${esc(`${it.model} · ${it.projectName}`)}">${esc(`${compactModel} · ${it.projectName}`)}</div>` +
          `  </td>` +
          `  <td class="ag-ta-num ag-diag-num ag-diag-td-tok" title="${
            en
              ? `Ctx ${fmtCompact(it.ctxTok)} · Think ${fmtCompact(it.thinkTok)} · Resp ${fmtCompact(it.respTok)}${it.durSec ? ` · ${it.durSec}s` : ''}`
              : `上下文 ${fmtCompact(it.ctxTok)} · 思考 ${fmtCompact(it.thinkTok)} · 正文 ${fmtCompact(it.respTok)}${it.durSec ? ` · 耗时 ${it.durSec}s` : ''}`
          }"><span class="ag-diag-tok-in">${fmtCompact(it.inTok)}</span><span class="ag-diag-tok-sep">/</span><span class="ag-diag-tok-cache">${fmtCompact(it.cacheRead)}</span><span class="ag-diag-tok-sep">/</span><span class="ag-diag-tok-out">${fmtCompact(it.outTok)}</span></td>` +
          `  <td class="ag-ta-num">` +
          `    <div class="ag-diag-num ${isDrop ? 'ag-ta-lowcache' : ''}">${esc(cacheAndDelta)}</div>` +
          (dropSubHtml ? `<div class="ag-diag-waste">${dropSubHtml}</div>` : '') +
          `  </td>` +
          `  <td class="ag-ta-num ag-diag-num" style="font-weight:600;">${esc(fmtCost(it.costUsd, { mode: 'exact' }))}</td>` +
          `</tr>`
        );
      })
      .join('');
  }

  function buildFooterZoneHtml(pag) {
    const en = isEn();
    const curPageSize = ALLOWED_PAGE_SIZES.includes(Number(pag.pageSize)) ? Number(pag.pageSize) : queryState.pageSize;
    return (
      `<div class="ag-diag-foot-left">` +
      `  <span class="ag-diag-num">${en ? `${pag.totalItems} items` : `共 ${pag.totalItems} 条`}</span>` +
      `  <span>·</span>` +
      `  <span>${en ? 'Per page' : '每页'}</span>` +
      `  <select id="ag-diag-pagesize-sel" class="ag-ta-select ag-diag-num ag-diag-pagesize-sel">` +
      ALLOWED_PAGE_SIZES.map(
        (n) => `<option value="${n}" ${curPageSize === n ? 'selected' : ''}>${en ? `${n}` : `${n} 条`}</option>`
      ).join('') +
      `  </select>` +
      `</div>` +
      `<div class="ag-diag-foot-right">` +
      `  <button type="button" id="ag-diag-prev-pg" class="ag-ta-refresh" ${pag.page <= 1 ? 'disabled' : ''}>${en ? 'Prev' : '上一页'}</button>` +
      `  <span>${en ? 'Page' : '第'}</span>` +
      `  <input id="ag-diag-page-input" class="ag-ta-input ag-diag-num ag-diag-page-input" type="number" min="1" max="${pag.totalPages}" value="${pag.page}" />` +
      `  <span class="ag-diag-num">/ ${pag.totalPages}${en ? '' : ' 页'}</span>` +
      `  <button type="button" id="ag-diag-page-go" class="ag-ta-refresh ag-diag-page-go">${en ? 'Go' : '跳转'}</button>` +
      `  <button type="button" id="ag-diag-next-pg" class="ag-ta-refresh" ${pag.page >= pag.totalPages ? 'disabled' : ''}>${en ? 'Next' : '下一页'}</button>` +
      `</div>`
    );
  }

  function jumpToPageInput(root) {
    const input = root?.querySelector('#ag-diag-page-input');
    if (!input) return;
    const total = Math.max(1, Number(diagData?.pagination?.totalPages) || 1);
    const parsed = Math.floor(Number(input.value));
    if (!Number.isFinite(parsed)) {
      input.value = String(queryState.page);
      return;
    }
    const target = Math.max(1, Math.min(total, parsed));
    input.value = String(target);
    if (target === queryState.page) return;
    queryState.page = target;
    root.querySelector('.ag-diag-req-sec')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    void fetchDiagnostics(false);
  }

  function resetAllFilters() {
    queryState.rangePreset = '1h';
    queryState.sinceSec = 0;
    queryState.untilSec = 0;
    queryState.pinnedWindowLabel = '';
    queryState.pinnedWindowKey = '';
    queryState.source = 'all';
    queryState.pool = 'all';
    queryState.model = 'all';
    queryState.status = 'all';
    queryState.sessionId = '';
    queryState.sessionTitle = '';
    queryState.search = '';
    queryState.page = 1;
    const searchEl = document.getElementById('ag-diag-search');
    if (searchEl) searchEl.value = '';
    void fetchDiagnostics(false);
  }

  function ensureDiagSkeleton(root) {
    const en = isEn();
    const langKey = en ? 'en' : 'zh';
    if (skeletonBoundRoot === root && skeletonLang === langKey && root.querySelector('#ag-diag-tbody')) {
      return;
    }

    skeletonLang = langKey;
    root.innerHTML =
      `<div id="ag-diag-quota-zone"></div>` +
      `<div id="ag-diag-drawer-zone"></div>` +
      `<div id="ag-diag-banner-zone"></div>` +
      `<section class="ag-diag-local-sec">` +
      `  <div class="ag-diag-sec-bar">` +
      `    <div class="ag-diag-sec-left">` +
      `      <h2 class="ag-diag-sec-title">${en ? 'Local Request Diagnostics' : '本地请求诊断'}</h2>` +
      `      <span id="ag-diag-total-meta" class="ag-diag-inline-meta ag-diag-num"></span>` +
      `      <div id="ag-diag-pins-zone" class="ag-diag-pins-inline" hidden></div>` +
      `    </div>` +
      `    <div class="ag-diag-sec-right">` +
      `      <div class="ag-ta-seg" id="ag-diag-range-sw">` +
      ['1h', 'today', '7d', '30d', 'all']
        .map(
          (r) =>
            `<button type="button" class="ag-ta-seg-btn" data-drange="${r}">${
              r === '1h'
                ? '1h'
                : r === 'today'
                  ? en
                    ? 'Today'
                    : '今天'
                  : r === '7d'
                    ? en
                      ? '7D'
                      : '7天'
                    : r === '30d'
                      ? en
                        ? '30D'
                        : '30天'
                      : en
                        ? 'All'
                        : '全部'
            }</button>`
        )
        .join('') +
      `      </div>` +
      `    </div>` +
      `  </div>` +
      `  <div id="ag-diag-kpi-zone"></div>` +
      `  <section class="ag-ta-card ag-diag-req-sec">` +
      `    <div class="ag-diag-toolbar">` +
      `      <div class="ag-ta-seg" id="ag-diag-status-sw">` +
      [
        ['all', en ? 'All' : '全部'],
        ['cache_drop', en ? 'Cache Drop' : '掉缓存'],
        ['compaction', en ? 'Compact' : '压缩'],
        ['post_compaction', en ? 'Rebuild' : '压缩重建']
      ]
        .map(([k, lbl]) => `<button type="button" class="ag-ta-seg-btn" data-dst="${k}">${lbl}</button>`)
        .join('') +
      `      </div>` +
      `      <div class="ag-diag-search-box">` +
      `        <input id="ag-diag-search" class="ag-ta-input" type="text" value="${esc(queryState.search)}" placeholder="${
        en ? 'Search session, project, model, or reqId…' : '搜索会话标题、项目、模型或 reqId…'
      }" />` +
      `        <button type="button" id="ag-diag-search-clear" class="ag-diag-search-clear" title="${en ? 'Clear search' : '清空搜索'}" hidden>×</button>` +
      `      </div>` +
      `      <select id="ag-diag-model-sel" class="ag-ta-select"></select>` +
      `      <select id="ag-diag-src-sel" class="ag-ta-select" hidden></select>` +
      `      <button type="button" class="ag-diag-reset-all" id="ag-diag-reset-all" hidden>${
        en ? 'Reset' : '重置筛选'
      }</button>` +
      `    </div>` +
      `    <div class="ag-diag-table-scroll">` +
      `      <table class="ag-ta-table ag-diag-table">` +
      `        <colgroup>` +
      `          <col style="width:84px" />` +
      `          <col />` +
      `          <col style="width:162px" />` +
      `          <col style="width:152px" />` +
      `          <col style="width:84px" />` +
      `        </colgroup>` +
      `        <thead>` +
      `          <tr>` +
      `            <th>${en ? 'Time' : '时间'}</th>` +
      `            <th>${en ? 'Session / Model' : '会话 / 模型'}</th>` +
      `            <th class="ag-ta-num">${en ? 'In / Cache / Out' : '新入 / 缓读 / 输出'}</th>` +
      `            <th class="ag-ta-num">${en ? 'Hit · Δt' : '命中率 · 间隔'}</th>` +
      `            <th class="ag-ta-num">${en ? 'Cost' : '单次费用'}</th>` +
      `          </tr>` +
      `        </thead>` +
      `        <tbody id="ag-diag-tbody"></tbody>` +
      `      </table>` +
      `    </div>` +
      `    <div id="ag-diag-foot-zone" class="ag-diag-foot"></div>` +
      `  </section>` +
      `</section>`;

    if (skeletonBoundRoot === root) return;
    skeletonBoundRoot = root;

    // Single delegated listener set attached once per #ag-diag-root lifetime
    root.addEventListener('click', async (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;

      if (target.closest('#ag-diag-refresh-all')) {
        void refreshQuota(true);
        void fetchDiagnostics(ev.shiftKey ? 'hard' : true);
        return;
      }

      const pinRow = target.closest('[data-pin-pool]');
      if (pinRow) {
        const poolKey = pinRow.getAttribute('data-pin-pool') || 'all';
        const sinceSec = Number(pinRow.getAttribute('data-pin-since') || 0);
        const pinKey = pinRow.getAttribute('data-pin-key') || '';
        const lbl = pinRow.getAttribute('data-pin-lbl') || '';
        if (queryState.pinnedWindowKey === pinKey) {
          queryState.pool = 'all';
          queryState.sinceSec = 0;
          queryState.pinnedWindowLabel = '';
          queryState.pinnedWindowKey = '';
        } else {
          queryState.pool = poolKey;
          queryState.sinceSec = sinceSec;
          queryState.pinnedWindowLabel = lbl;
          queryState.pinnedWindowKey = pinKey;
        }
        queryState.page = 1;
        void fetchDiagnostics(false);
        return;
      }

      if (target.closest('#ag-diag-clear-pin')) {
        queryState.pool = 'all';
        queryState.sinceSec = 0;
        queryState.pinnedWindowLabel = '';
        queryState.pinnedWindowKey = '';
        queryState.page = 1;
        void fetchDiagnostics(false);
        return;
      }

      if (target.closest('#ag-diag-clear-sess')) {
        queryState.sessionId = '';
        queryState.sessionTitle = '';
        queryState.page = 1;
        void fetchDiagnostics(false);
        return;
      }

      if (target.closest('#ag-diag-reset-all')) {
        resetAllFilters();
        return;
      }

      const kpiBtn = target.closest('[data-kpi-status]');
      if (kpiBtn) {
        const st = kpiBtn.getAttribute('data-kpi-status') || 'all';
        queryState.status = st === 'all' ? 'all' : queryState.status === st ? 'all' : st;
        queryState.page = 1;
        void fetchDiagnostics(false);
        return;
      }

      if (target.closest('#ag-diag-settings-btn')) {
        settingsDrawerOpen = !settingsDrawerOpen;
        renderDiagContent();
        return;
      }

      const rangeBtn = target.closest('[data-drange]');
      if (rangeBtn) {
        const nextRange = rangeBtn.getAttribute('data-drange') || '1h';
        if (!queryState.sinceSec && queryState.rangePreset === nextRange) return;
        queryState.rangePreset = nextRange;
        queryState.sinceSec = 0;
        queryState.pinnedWindowLabel = '';
        queryState.pinnedWindowKey = '';
        queryState.pool = 'all';
        queryState.page = 1;
        void fetchDiagnostics(false);
        return;
      }

      const statusBtn = target.closest('[data-dst]');
      if (statusBtn) {
        const st = statusBtn.getAttribute('data-dst') || 'all';
        if (queryState.status === st) return;
        queryState.status = st;
        queryState.page = 1;
        void fetchDiagnostics(false);
        return;
      }

      if (target.closest('#ag-diag-search-clear')) {
        queryState.search = '';
        queryState.page = 1;
        const searchEl = root.querySelector('#ag-diag-search');
        if (searchEl) {
          searchEl.value = '';
          searchEl.focus();
        }
        void fetchDiagnostics(false);
        return;
      }

      const sessBtn = target.closest('[data-pick-sess]');
      if (sessBtn) {
        const cid = sessBtn.getAttribute('data-pick-sess') || '';
        const title = sessBtn.getAttribute('data-pick-title') || '';
        if (!cid) return;
        queryState.sessionId = queryState.sessionId === cid ? '' : cid;
        queryState.sessionTitle = queryState.sessionId ? title : '';
        queryState.page = 1;
        void fetchDiagnostics(false);
        return;
      }

      if (target.closest('#ag-diag-prev-pg')) {
        if (queryState.page > 1) {
          queryState.page -= 1;
          root.querySelector('.ag-diag-req-sec')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          void fetchDiagnostics(false);
        }
        return;
      }

      if (target.closest('#ag-diag-next-pg')) {
        const total = diagData?.pagination?.totalPages || 1;
        if (queryState.page < total) {
          queryState.page += 1;
          root.querySelector('.ag-diag-req-sec')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          void fetchDiagnostics(false);
        }
        return;
      }

      if (target.closest('#ag-diag-page-go')) {
        jumpToPageInput(root);
        return;
      }

      if (target.closest('#ag-diag-cfg-close')) {
        settingsDrawerOpen = false;
        renderDiagContent();
        return;
      }

      if (target.closest('#ag-diag-fx-now')) {
        try {
          const res = await callDiagRpc('refreshFx', {}, 10000);
          if (res?.fx) fxState = res.fx;
          renderTopBar();
          syncOverviewCurrencyDom();
          renderDiagContent();
        } catch {}
        return;
      }

      if (target.closest('#ag-diag-cfg-save')) {
        const rawFx = root.querySelector('#ag-diag-cfg-fx')?.value?.trim();
        const fxManualRate = rawFx ? Number(rawFx) : null;
        const maxIntervalSec = Number(root.querySelector('#ag-diag-cfg-int')?.value || 300);
        const minContextTok = Number(root.querySelector('#ag-diag-cfg-ctx')?.value || 16000);
        const minCacheRate = Number(root.querySelector('#ag-diag-cfg-hit')?.value || 50) / 100;
        const maxDropPct = Number(root.querySelector('#ag-diag-cfg-drop')?.value || 30) / 100;
        const nextRemember = Boolean(root.querySelector('#ag-diag-remember-tab-cb')?.checked);
        rememberLastTab = nextRemember;
        writeStoredRememberTab(nextRemember);
        if (nextRemember) writeStoredLastTab(activeView);
        try {
          const res = await callDiagRpc(
            'updateConfig',
            {
              fxManualRate,
              rememberLastTab: nextRemember,
              thresholds: { maxIntervalSec, minContextTok, minCacheRate, maxDropPct }
            },
            8000
          );
          if (res?.config) diagConfig = res.config;
          if (res?.fx) fxState = res.fx;
          settingsDrawerOpen = false;
          void fetchDiagnostics(false);
        } catch (err) {
          diagError = String(err?.message || err);
          renderDiagContent();
        }
      }
    });

    root.addEventListener('change', (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.id === 'ag-diag-model-sel') {
        queryState.model = target.value || 'all';
        queryState.page = 1;
        void fetchDiagnostics(false);
      } else if (target.id === 'ag-diag-src-sel') {
        queryState.source = target.value || 'all';
        queryState.page = 1;
        void fetchDiagnostics(false);
      } else if (target.id === 'ag-diag-pagesize-sel') {
        const nextSize = Number(target.value);
        if (ALLOWED_PAGE_SIZES.includes(nextSize) && nextSize !== queryState.pageSize) {
          queryState.pageSize = nextSize;
          writeStoredPageSize(nextSize);
          queryState.page = 1;
          void fetchDiagnostics(false);
        }
      } else if (target.id === 'ag-diag-dedupe-cb') {
        queryState.dedupeForks = Boolean(target.checked);
        queryState.page = 1;
        void fetchDiagnostics(false);
      } else if (target.id === 'ag-diag-remember-tab-cb' && target instanceof HTMLInputElement) {
        rememberLastTab = Boolean(target.checked);
        writeStoredRememberTab(rememberLastTab);
        if (rememberLastTab) {
          writeStoredLastTab(activeView);
        }
        void callDiagRpc('updateConfig', { rememberLastTab }, 5000)
          .then((res) => {
            if (res?.config) diagConfig = res.config;
          })
          .catch(() => {});
      }
    });

    root.addEventListener('input', (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (target.id === 'ag-diag-search') {
        queryState.search = target.value || '';
        const clearBtn = root.querySelector('#ag-diag-search-clear');
        if (clearBtn) clearBtn.hidden = !queryState.search;
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          searchTimer = null;
          queryState.page = 1;
          void fetchDiagnostics(false);
        }, 160);
      }
    });

    root.addEventListener('keydown', (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (target.id === 'ag-diag-page-input' && ev.key === 'Enter') {
        ev.preventDefault();
        jumpToPageInput(root);
      }
    });

    root.addEventListener('focusin', (ev) => {
      const target = ev.target;
      if (target instanceof HTMLInputElement && target.id === 'ag-diag-page-input') {
        try {
          target.select();
        } catch {}
      }
    });
  }

  function renderDiagContent() {
    const root = document.getElementById(ROOT_ID);
    if (!root || activeView !== 'diag') return;
    ensureDiagSkeleton(root);

    const en = isEn();
    const sum = diagData?.summary;
    const pag = diagData?.pagination || { page: 1, pageSize: queryState.pageSize, totalItems: 0, totalPages: 1 };
    const items = diagData?.items || [];
    const facets = diagData?.facets || { models: [], pools: [] };

    setZoneHtml(root.querySelector('#ag-diag-quota-zone'), buildQuotaZoneHtml());
    setZoneHtml(root.querySelector('#ag-diag-drawer-zone'), buildSettingsDrawerHtml());
    setZoneHtml(
      root.querySelector('#ag-diag-banner-zone'),
      diagError ? `<div class="ag-ta-banner" data-kind="error">${esc(diagError)}</div>` : ''
    );
    setZoneHtml(root.querySelector('#ag-diag-kpi-zone'), buildKpiZoneHtml(sum));

    const totalMeta = root.querySelector('#ag-diag-total-meta');
    if (totalMeta) {
      totalMeta.textContent = en ? `${pag.totalItems} items` : `共 ${pag.totalItems} 条记录`;
    }

    root.querySelectorAll('[data-drange]').forEach((btn) => {
      const r = btn.getAttribute('data-drange');
      btn.classList.toggle('active', !queryState.sinceSec && queryState.rangePreset === r);
    });
    root.querySelectorAll('[data-dst]').forEach((btn) => {
      btn.classList.toggle('active', queryState.status === btn.getAttribute('data-dst'));
    });

    const searchEl = root.querySelector('#ag-diag-search');
    if (searchEl && document.activeElement !== searchEl && searchEl.value !== queryState.search) {
      searchEl.value = queryState.search;
    }
    const searchClear = root.querySelector('#ag-diag-search-clear');
    if (searchClear) {
      searchClear.hidden = !queryState.search;
    }

    const modelSel = root.querySelector('#ag-diag-model-sel');
    if (modelSel) {
      const modelOptionsHtml =
        `<option value="all">${en ? 'All Models' : '全部模型'}</option>` +
        facets.models
          .map((m) => `<option value="${esc(m)}" ${queryState.model === m ? 'selected' : ''}>${esc(m)}</option>`)
          .join('');
      setZoneHtml(modelSel, modelOptionsHtml);
      if (modelSel.value !== queryState.model) {
        modelSel.value = facets.models.includes(queryState.model) ? queryState.model : 'all';
      }
    }

    const srcSel = root.querySelector('#ag-diag-src-sel');
    if (srcSel) {
      const showSourceSelect = (sum?.bySource?.cli || 0) + (sum?.bySource?.wsl || 0) > 0 || queryState.source !== 'all';
      srcSel.hidden = !showSourceSelect;
      if (showSourceSelect) {
        const srcHtml = [
          ['all', en ? 'All Sources' : '全部来源'],
          ['desktop', en ? 'Desktop' : '桌面端'],
          ['cli', 'CLI'],
          ['wsl', 'WSL2']
        ]
          .map(([k, lbl]) => `<option value="${k}" ${queryState.source === k ? 'selected' : ''}>${lbl}</option>`)
          .join('');
        setZoneHtml(srcSel, srcHtml);
        if (srcSel.value !== queryState.source) srcSel.value = queryState.source;
      }
    }

    const hasNarrowFilter = Boolean(
      queryState.pinnedWindowLabel ||
        queryState.sessionId ||
        queryState.status !== 'all' ||
        queryState.model !== 'all' ||
        queryState.source !== 'all' ||
        queryState.search
    );
    const resetAllBtn = root.querySelector('#ag-diag-reset-all');
    if (resetAllBtn) {
      resetAllBtn.hidden = !hasNarrowFilter;
    }

    const hasPinPills = Boolean(queryState.pinnedWindowLabel || queryState.sessionId);
    const pinsZone = root.querySelector('#ag-diag-pins-zone');
    if (pinsZone) {
      pinsZone.hidden = !hasPinPills;
      if (hasPinPills) {
        const pinsHtml =
          (queryState.pinnedWindowLabel
            ? `<button type="button" class="ag-ta-filter-pill" id="ag-diag-clear-pin">${esc(queryState.pinnedWindowLabel)} ×</button>`
            : '') +
          (queryState.sessionId
            ? `<button type="button" class="ag-ta-filter-pill" id="ag-diag-clear-sess">${esc(
                queryState.sessionTitle || queryState.sessionId.slice(0, 8)
              )} ×</button>`
            : '');
        setZoneHtml(pinsZone, pinsHtml);
      } else {
        setZoneHtml(pinsZone, '');
      }
    }

    setZoneHtml(root.querySelector('#ag-diag-tbody'), buildTableRowsHtml(items));
    setZoneHtml(root.querySelector('#ag-diag-foot-zone'), buildFooterZoneHtml(pag));
  }

  // ---- Mount inside #ag-token-analytics-panel ----
  function mountIntoTokenPanel() {
    if (disposed) return;
    const panel = document.getElementById(PANEL_ID);
    if (!panel || panel.hidden) {
      wasPanelVisible = false;
      return;
    }
    const wrap = panel.querySelector('.ag-ta-wrap');
    if (!wrap) return;

    if (observedPanelEl !== panel && typeof MutationObserver !== 'undefined') {
      if (panelChildObserver) {
        try {
          panelChildObserver.disconnect();
        } catch {}
      }
      panelChildObserver = new MutationObserver(() => {
        if (!disposed && !document.getElementById(TOP_BAR_ID)) {
          mountIntoTokenPanel();
        }
      });
      panelChildObserver.observe(panel, { childList: true });
      observedPanelEl = panel;
    }

    let newlyMounted = false;
    let bar = document.getElementById(TOP_BAR_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = TOP_BAR_ID;
      bar.setAttribute('data-ag-plugin-ui', '1');
      wrap.prepend(bar);
      newlyMounted = true;
    }

    let root = document.getElementById(ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = ROOT_ID;
      root.setAttribute('data-ag-plugin-ui', '1');
      root.hidden = activeView !== 'diag';
      bar.insertAdjacentElement('afterend', root);
      newlyMounted = true;
    }

    ensureOverviewObservers();
    void syncFxInit();
    if (newlyMounted || !wasPanelVisible) {
      rememberLastTab = readStoredRememberTab();
      activeView = resolveInitialDiagView({ rememberLastTab, storedLastTab: readStoredLastTab() });
      applyViewMode();
      if (activeView === 'overview' && currency === 'CNY') {
        syncOverviewCurrencyDom();
      }
    }
    wasPanelVisible = true;
  }

  function onBridgeReady() {
    fxInitialized = false;
    void syncFxInit();
    if (activeView === 'diag') {
      void fetchDiagnostics(false);
    }
  }

  window.addEventListener('ag-diag-bridge-ready', onBridgeReady);
  modalWatchTimer = setInterval(mountIntoTokenPanel, 350);
  quotaTickTimer = setInterval(() => {
    if (disposed || activeView !== 'diag' || !wasPanelVisible || document.hidden) return;
    if (hasExpiredQuotaBucket()) {
      void refreshQuota(true);
      return;
    }
    const root = document.getElementById(ROOT_ID);
    const qZone = root?.querySelector('#ag-diag-quota-zone');
    if (qZone && quotaState?.groups?.length) {
      setZoneHtml(qZone, buildQuotaZoneHtml());
    }
  }, 30000);
  mountIntoTokenPanel();

  function teardown() {
    disposed = true;
    if (modalWatchTimer) {
      clearInterval(modalWatchTimer);
      modalWatchTimer = null;
    }
    if (quotaTickTimer) {
      clearInterval(quotaTickTimer);
      quotaTickTimer = null;
    }
    if (overviewSyncRaf) {
      cancelAnimationFrame(overviewSyncRaf);
      overviewSyncRaf = null;
    }
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    window.removeEventListener('ag-diag-bridge-ready', onBridgeReady);
    if (panelChildObserver) {
      try {
        panelChildObserver.disconnect();
      } catch {}
      panelChildObserver = null;
    }
    if (overviewMutationObserver) {
      try {
        overviewMutationObserver.disconnect();
      } catch {}
      overviewMutationObserver = null;
    }
    for (const entry of pendingRpc.values()) {
      clearTimeout(entry.timer);
    }
    pendingRpc.clear();

    currency = 'USD';
    syncOverviewCurrencyDom();
    wasPanelVisible = false;
    skeletonBoundRoot = null;
    observedPanelEl = null;
    observedOverviewPanelEl = null;
    observedCursorTipEl = null;
    observedHmTipEl = null;
    document.getElementById(PANEL_ID)?.classList.remove('ag-diag-view-active');
    document.getElementById(TOP_BAR_ID)?.remove();
    document.getElementById(ROOT_ID)?.remove();
  }

  window.__ag_teardown_diag_ui_fn = teardown;
  if (ctx && typeof ctx.onCleanup === 'function') {
    ctx.onCleanup(teardown);
  }
})(typeof ctx !== 'undefined' ? ctx : undefined);
