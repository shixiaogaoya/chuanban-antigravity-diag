(() => {
  'use strict';

  const logic = window.__agDiagLogic;
  const {
    computeQuotaPace,
    formatQuotaForecast,
    shortModelName,
    calcBarFillPct,
    classifyDropAdvice,
    buildDiagnosticMarkdownReport,
    buildDiagnosticJsonReport
  } = logic;

  const CURRENCY_STORAGE_KEY = 'ag-diag-currency-v1';
  const PAGESIZE_STORAGE_KEY = 'ag-diag-pagesize-v2';
  const ALLOWED_PAGE_SIZES = [20, 50, 100, 200];

  const HOST_THEME_VAR_KEYS = [
    '--background',
    '--foreground',
    '--card',
    '--card-border',
    '--border',
    '--muted',
    '--muted-foreground',
    '--secondary',
    '--secondary-foreground',
    '--primary',
    '--primary-foreground',
    '--accent',
    '--accent-foreground',
    '--error',
    '--warning',
    '--success',
    '--sidebar',
    '--sidebar-foreground',
    '--content',
    '--font-sans',
    '--vscode-font-family',
    '--editor-font-family'
  ];

  const apiFetch = (urlPath, opts = {}) => {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(urlPath, opts);
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  function safeHttpUrl(u) {
    const s = String(u || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function readStoredCurrency() {
    try {
      return String(window.localStorage.getItem(CURRENCY_STORAGE_KEY) || '').toUpperCase() === 'CNY' ? 'CNY' : 'USD';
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

  function writeStoredPageSize(n) {
    try {
      if (ALLOWED_PAGE_SIZES.includes(Number(n))) {
        window.localStorage.setItem(PAGESIZE_STORAGE_KEY, String(n));
      }
    } catch {}
  }

  let lang = 'zh-CN';
  let currency = readStoredCurrency();
  let fxState = { rate: 7.25, mode: 'fallback', source: 'fallback', updatedAtMs: 0, stale: true };
  let diagConfig = {
    currency,
    autoUpdate: false,
    dismissedUpdateVersion: '',
    fxManualRate: null,
    fxFallbackRate: 7.25,
    thresholds: { maxIntervalSec: 300, minContextTok: 16000, minCacheRate: 0.5, maxDropPct: 0.3 }
  };
  let updateState = {
    currentVersion: '',
    latestVersion: '',
    updateAvailable: false,
    incompatibleNode: false,
    minNodeVersion: '22.13.0',
    noRelease: false,
    checking: false,
    upgrading: false,
    hotReloading: false,
    checkedAt: null,
    changelog: [],
    dismissedVersion: '',
    releaseUrl: 'https://github.com/shixiaogaoya/chuanban-antigravity-diag/releases',
    autoUpdate: false,
    error: ''
  };

  let quotaResp = { status: 'idle', source: 'none', reason: '', cdpConnected: false, quota: null };
  let quotaLoading = false;
  let quotaFailStreak = 0;
  let nextAutoQuotaRetryAtMs = 0;
  let quotaNoticeDismissed = false;
  let diagLoading = false;
  let diagError = '';
  let diagData = null;
  let settingsDrawerOpen = false;
  let drawerDraft = null;
  let expandedRowKey = '';
  let reportCopiedUntilMs = 0;
  let jsonCopiedUntilMs = 0;
  let reqCopiedKey = '';
  let poolBackfillAttempted = false;
  const poolWindowMap = new Map();

  let fetchSeq = 0;
  let searchTimer = null;
  let lastThemeSeq = 0;
  let themeSyncInFlight = false;
  let pendingForceThemeSync = false;
  let lastThemeProbeAt = 0;
  let lastAppliedHostThemeSig = '';
  let themeRecheckTimer = null;
  let themeSwitchRaf1 = 0;
  let themeSwitchRaf2 = 0;
  let themeSwitchFallbackTimer = 0;
  let lastDirectSyncAt = 0;

  let colorProbeCtx = undefined;
  let isApplyingTheme = false;
  let lastExplicitThemeMode = null;
  const appliedHostVarKeys = new Set();

  const currentHostConversationId = () => String(window.sidecar?.conversationId || '').trim();

  const queryState = {
    rangePreset: '1h',
    sinceSec: 0,
    untilSec: 0,
    pinnedWindowLabel: '',
    pinnedWindowKey: '',
    source: 'all',
    pool: 'all',
    project: 'all',
    model: 'all',
    status: 'all',
    sortBy: 'time_desc',
    sessionId: '',
    sessionTitle: '',
    search: '',
    dedupeForks: true,
    page: 1,
    pageSize: readStoredPageSize()
  };

  const isEn = () => lang === 'en';

  // ---- Zero-CDP Host Theme Luminance & Native Message Sync ----
  function srgbTransfer(lin) {
    const c = Math.max(0, Math.min(1, lin));
    return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  }

  function parseCssColorLuminance(rawColor) {
    const s = String(rawColor || '').trim();
    if (!s || s === 'transparent' || s.includes('var(')) return null;

    if (/^#[0-9a-fA-F]{3,8}$/.test(s)) {
      let r;
      let g;
      let b;
      let a = 1;
      if (s.length === 4 || s.length === 5) {
        r = parseInt(s[1] + s[1], 16) / 255;
        g = parseInt(s[2] + s[2], 16) / 255;
        b = parseInt(s[3] + s[3], 16) / 255;
        if (s.length === 5) a = parseInt(s[4] + s[4], 16) / 255;
      } else if (s.length === 7 || s.length === 9) {
        r = parseInt(s.slice(1, 3), 16) / 255;
        g = parseInt(s.slice(3, 5), 16) / 255;
        b = parseInt(s.slice(5, 7), 16) / 255;
        if (s.length === 9) a = parseInt(s.slice(7, 9), 16) / 255;
      } else {
        return null;
      }
      if (a <= 0) return null;
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    const slashAlpha = /\/\s*([\d.]+%?)\s*\)$/.exec(s);
    if (slashAlpha) {
      const av = slashAlpha[1].endsWith('%') ? parseFloat(slashAlpha[1]) / 100 : Number(slashAlpha[1]);
      if (Number.isFinite(av) && av <= 0) return null;
    }

    const mRgb = /^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?/i.exec(s);
    if (mRgb) {
      if (mRgb[4] !== undefined) {
        const av = mRgb[4].endsWith('%') ? parseFloat(mRgb[4]) / 100 : Number(mRgb[4]);
        if (Number.isFinite(av) && av <= 0) return null;
      }
      const to01 = (v) => Math.max(0, Math.min(1, v.endsWith('%') ? parseFloat(v) / 100 : Number(v) / 255));
      const lum = 0.2126 * to01(mRgb[1]) + 0.7152 * to01(mRgb[2]) + 0.0722 * to01(mRgb[3]);
      return Number.isFinite(lum) ? lum : null;
    }

    const mColor = /^color\(\s*[a-z0-9-]+\s+([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+%?)/i.exec(s);
    if (mColor) {
      const to01 = (v) => Math.max(0, Math.min(1, v.endsWith('%') ? parseFloat(v) / 100 : Number(v)));
      const lum = 0.2126 * to01(mColor[1]) + 0.7152 * to01(mColor[2]) + 0.0722 * to01(mColor[3]);
      return Number.isFinite(lum) ? lum : null;
    }

    const mOklch = /^oklch\(\s*([\d.]+%?)\s+([\d.]+%?)\s+([-\d.]+)(deg|rad|turn|grad)?/i.exec(s);
    if (mOklch) {
      const L = mOklch[1].endsWith('%') ? parseFloat(mOklch[1]) / 100 : Number(mOklch[1]);
      const C = mOklch[2].endsWith('%') ? (parseFloat(mOklch[2]) / 100) * 0.4 : Number(mOklch[2]);
      let hRad = (Number(mOklch[3]) * Math.PI) / 180;
      const unit = (mOklch[4] || 'deg').toLowerCase();
      if (unit === 'rad') hRad = Number(mOklch[3]);
      else if (unit === 'turn') hRad = Number(mOklch[3]) * Math.PI * 2;
      else if (unit === 'grad') hRad = (Number(mOklch[3]) * Math.PI) / 200;
      const a = C * Math.cos(hRad);
      const b = C * Math.sin(hRad);
      const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
      const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
      const s_ = L - 0.0894841775 * a - 1.291485548 * b;
      const l = l_ * l_ * l_;
      const m = m_ * m_ * m_;
      const sv = s_ * s_ * s_;
      const r = srgbTransfer(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * sv);
      const g = srgbTransfer(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * sv);
      const bl = srgbTransfer(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * sv);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      return Number.isFinite(lum) ? lum : null;
    }

    const mOklab = /^oklab\(\s*([\d.]+%?)\s+([-\d.]+%?)\s+([-\d.]+%?)/i.exec(s);
    if (mOklab) {
      const L = mOklab[1].endsWith('%') ? parseFloat(mOklab[1]) / 100 : Number(mOklab[1]);
      return Number.isFinite(L) ? Math.max(0, Math.min(1, L)) : null;
    }

    const mLab = /^(?:lab|lch)\(\s*([\d.]+%?)/i.exec(s);
    if (mLab) {
      const L = parseFloat(mLab[1]);
      return Number.isFinite(L) ? Math.max(0, Math.min(1, L / 100)) : null;
    }

    try {
      if (colorProbeCtx === undefined) {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        colorProbeCtx = canvas.getContext ? canvas.getContext('2d', { willReadFrequently: true }) : null;
      }
      if (colorProbeCtx) {
        colorProbeCtx.clearRect(0, 0, 1, 1);
        colorProbeCtx.fillStyle = 'rgba(0,0,0,0)';
        colorProbeCtx.fillStyle = s;
        colorProbeCtx.fillRect(0, 0, 1, 1);
        const px = colorProbeCtx.getImageData(0, 0, 1, 1)?.data;
        if (px && px[3] > 0) {
          return (0.2126 * px[0] + 0.7152 * px[1] + 0.0722 * px[2]) / 255;
        }
      }
    } catch {}

    return null;
  }

  function inferThemePolarityFromPayload(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (typeof msg.isDark === 'boolean') return msg.isDark ? 'dark' : 'light';
    for (const field of [msg.themeType, msg.mode, msg.colorScheme]) {
      const v = String(field || '').trim().toLowerCase();
      if (!v) continue;
      if (v === 'dark' || v.includes('dark') || v.includes('night') || v.includes('black')) return 'dark';
      if (v === 'light' || v.includes('light') || v.includes('day') || v.includes('white')) return 'light';
    }
    const name = String(msg.theme || '').trim().toLowerCase();
    if (name) {
      if (
        /(?:^|[\s_-])(dark|night|onyx|mocha|macchiato|frappe|dracula|nord|abyss|monokai)(?:$|[\s_-])/i.test(name) ||
        name === 'claude-warm'
      ) {
        return 'dark';
      }
      if (
        /(?:^|[\s_-])(light|day|white|latte|dawn|morandi|meadow|absolutely)(?:$|[\s_-])/i.test(name) ||
        name === 'vintage-deep' ||
        name.includes('purewhite')
      ) {
        return 'light';
      }
    }
    return null;
  }

  function clearInlineHostThemeVars(keepSet = null) {
    const rootStyle = document.documentElement?.style;
    if (!rootStyle || typeof rootStyle.removeProperty !== 'function') return;
    const keysToCheck = new Set([...HOST_THEME_VAR_KEYS, ...appliedHostVarKeys]);
    for (const k of keysToCheck) {
      if (!keepSet || !keepSet.has(k)) {
        rootStyle.removeProperty(k);
        appliedHostVarKeys.delete(k);
      }
    }
  }

  function applyThemeMode(mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    const prevGuard = isApplyingTheme;
    isApplyingTheme = true;
    try {
      const root = document.documentElement;
      if (root.dataset.theme !== mode) {
        root.dataset.theme = mode;
      }
      if (root.style && root.style.colorScheme !== mode) {
        root.style.colorScheme = mode;
      }
    } finally {
      isApplyingTheme = prevGuard;
    }
  }

  function probeBackgroundLuminance(withFallback) {
    const probe = document.createElement('span');
    probe.style.cssText = withFallback
      ? 'position:absolute;visibility:hidden;pointer-events:none;color:var(--background, #fafafa)'
      : 'position:absolute;visibility:hidden;pointer-events:none;color:var(--background)';
    document.documentElement.appendChild(probe);
    let c = '';
    try {
      c = getComputedStyle(probe)?.color || '';
    } finally {
      probe.remove();
    }
    return parseCssColorLuminance(c);
  }

  function syncHostScheme(explicitMode = null, preserveKeys = null) {
    if (isApplyingTheme) return;
    const forced = explicitMode === 'dark' || explicitMode === 'light' ? explicitMode : null;
    if (forced) lastExplicitThemeMode = forced;

    const root = document.documentElement;
    const rootCs = typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
    const hasGetProp = typeof rootCs?.getPropertyValue === 'function';

    if (!hasGetProp) {
      if (forced) {
        applyThemeMode(forced);
        return;
      }
      const lum = probeBackgroundLuminance(true);
      if (lum !== null) applyThemeMode(lum < 0.5 ? 'dark' : 'light');
      return;
    }

    const rawBg = (
      rootCs.getPropertyValue('--background') ||
      root.style?.getPropertyValue?.('--background') ||
      ''
    ).trim();

    if (rawBg) {
      const lum = probeBackgroundLuminance(false) ?? parseCssColorLuminance(rawBg);
      if (forced) {
        if (lum !== null && ((forced === 'dark' && lum >= 0.5) || (forced === 'light' && lum < 0.5))) {
          isApplyingTheme = true;
          try {
            clearInlineHostThemeVars(preserveKeys);
          } finally {
            isApplyingTheme = false;
          }
        }
        applyThemeMode(forced);
        return;
      }
      if (lum !== null) {
        lastExplicitThemeMode = null;
        applyThemeMode(lum < 0.5 ? 'dark' : 'light');
        return;
      }
    }

    if (forced || lastExplicitThemeMode) {
      applyThemeMode(forced || lastExplicitThemeMode);
      return;
    }

    const cls = `${root.classList?.toString?.() || ''} ${document.body?.classList?.toString?.() || ''}`;
    if (/\b(dark|theme-dark|dark-theme)\b/.test(cls)) {
      applyThemeMode('dark');
      return;
    }
    if (/\b(light|theme-light|light-theme)\b/.test(cls)) {
      applyThemeMode('light');
      return;
    }

    const sysDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
    applyThemeMode(sysDark ? 'dark' : 'light');
  }

  syncHostScheme();
  new MutationObserver(() => syncHostScheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class']
  });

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
    if (mode === 'table') {
      return `${sym}${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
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
    return `${Math.floor(h / 24)}d`;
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

  function fmtCountdown(resetSec) {
    if (!resetSec || !Number.isFinite(resetSec)) return '--';
    const diff = Math.max(0, Math.floor(resetSec - Date.now() / 1000));
    if (diff === 0) return isEn() ? 'Resetting' : '即将重置';
    return logic.fmtDurSec(diff, isEn());
  }

  function itemRowKey(it) {
    return `${it?.cid || ''}:${it?.stepIdx ?? ''}:${it?.gIdx ?? ''}:${it?.reqId || ''}`;
  }

  function buildPoolWindowsParam() {
    const out = [];
    const groups = quotaResp?.quota?.groups || [];
    for (const g of groups) {
      const bWk = g.buckets?.find((b) => b.window === 'weekly' && b.resetSec);
      if (bWk) {
        out.push({ key: `${g.poolKey}:weekly`, pool: g.poolKey, sinceSec: bWk.resetSec - 7 * 86400 });
      }
      const b5h = g.buckets?.find((b) => b.window === '5h' && b.resetSec);
      if (b5h) {
        out.push({ key: `${g.poolKey}:5h`, pool: g.poolKey, sinceSec: b5h.resetSec - 5 * 3600 });
      }
    }
    return out;
  }

  function setZoneHtml(el, html) {
    if (!el) return false;
    if (el._agPrevHtml === html) return false;
    el._agPrevHtml = html;
    el.innerHTML = html;
    return true;
  }

  function createDrawerDraftFromConfig() {
    const th = diagConfig?.thresholds || {};
    return {
      fxManualRate: diagConfig?.fxManualRate ? String(diagConfig.fxManualRate) : '',
      maxIntervalSec: String(th.maxIntervalSec ?? 300),
      minContextTok: String(th.minContextTok ?? 16000),
      minCacheRate: String(Math.round(Number(th.minCacheRate ?? 0.5) * 100)),
      maxDropPct: String(Math.round(Number(th.maxDropPct ?? 0.3) * 100))
    };
  }

  function openSettingsDrawer() {
    settingsDrawerOpen = true;
    if (!drawerDraft) drawerDraft = createDrawerDraftFromConfig();
  }

  function closeSettingsDrawer() {
    settingsDrawerOpen = false;
    drawerDraft = null;
  }

  // ---- Static Chrome Sync ----
  function renderTopChrome() {
    const en = isEn();
    document.documentElement.lang = en ? 'en' : 'zh-CN';
    document.title = en ? 'Quota & Diagnostics' : '额度与诊断';

    $('ag-diag-brand-title').textContent = en ? 'Quota & Request Diagnostics' : '额度与请求诊断';
    $('ag-diag-brand-sub').textContent = en
      ? 'Read-only local SQLite · Zero-CDP quota forecast · Cache-drop & compaction cost'
      : '只读扫描本地会话库 · 免 CDP 配额预测 · 掉缓存与压缩损耗估算';
    $('ag-diag-local-title').textContent = en ? 'Local Request Diagnostics' : '本地请求诊断';
    $('ag-diag-th-time').textContent = en ? 'Time' : '时间';
    $('ag-diag-th-sess').textContent = en ? 'Session / Model' : '会话 / 模型';
    $('ag-diag-th-tok').textContent = en ? 'In / Cache / Out' : '新入 / 缓读 / 输出';
    $('ag-diag-th-hit').textContent = en ? 'Hit · Δt' : '命中率 · 间隔';
    $('ag-diag-th-cost').textContent = en ? 'Cost' : '单次费用';
    $('ag-diag-footer-disclaimer').textContent = en
      ? 'Offline public API reference estimates only, not actual billing · Read-only local SQLite scan'
      : '按公开 API 标价离线估算，仅供排查参考，非实际账单扣费 · 仅只读本地会话库';

    const tierBadge = $('ag-diag-tier-badge');
    const tier = quotaResp?.quota?.tier || '';
    if (tier) {
      tierBadge.textContent = tier;
      tierBadge.hidden = false;
    } else {
      tierBadge.hidden = true;
    }

    const rateVal = Number(fxState?.rate || 7.25).toFixed(2);
    const fxPill = $('ag-diag-fx-pill');
    fxPill.textContent =
      fxState?.mode === 'manual'
        ? en
          ? `Fixed ¥${rateVal}`
          : `固定 ¥${rateVal}`
        : fxState?.stale
          ? en
            ? `Cached ¥${rateVal}`
            : `缓存 ¥${rateVal}`
          : `$1 ≈ ¥${rateVal}`;
    fxPill.title = en
      ? 'Click to open FX, cache-drop rules & plugin updates'
      : '点击展开汇率、掉缓存规则与插件更新设置';
    fxPill.classList.toggle('active', settingsDrawerOpen);
    fxPill.setAttribute('aria-expanded', settingsDrawerOpen ? 'true' : 'false');

    const busy = quotaLoading || diagLoading;
    const refreshBtn = $('ag-diag-refresh-all');
    refreshBtn.classList.toggle('spinning', busy);
    refreshBtn.setAttribute('aria-label', en ? 'Refresh' : '刷新');
    refreshBtn.title = en
      ? 'Refresh live quotas and request logs (Shift+Click to rebuild SQLite index)'
      : '刷新实时额度与请求明细（Shift+点击强制重扫索引）';

    const updatePill = $('ag-diag-update-pill');
    const isDismissed =
      Boolean(updateState.latestVersion) && updateState.latestVersion === (updateState.dismissedVersion || diagConfig?.dismissedUpdateVersion);
    const hasNewVer = Boolean(updateState.updateAvailable && updateState.latestVersion && !isDismissed);
    if (updatePill) {
      updatePill.hidden = !hasNewVer;
      if (hasNewVer) {
        updatePill.innerHTML =
          `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><polyline points="5 12 12 5 19 12"/></svg>` +
          `<span>${esc(en ? `Update v${updateState.latestVersion}` : `新版 v${updateState.latestVersion}`)}</span>`;
        updatePill.title = en ? 'Click to view changelog and hot-update' : '点击查看更新日志并热更新';
      } else {
        updatePill.innerHTML = '';
      }
    }

    document.querySelectorAll('#ag-diag-curr-sw .diag-seg-btn').forEach((btn) => {
      const active = btn.getAttribute('data-diag-cur') === currency;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const rangeLabels = {
      '1h': '1h',
      today: en ? 'Today' : '今天',
      '7d': en ? '7D' : '7天',
      '30d': en ? '30D' : '30天',
      all: en ? 'All' : '全部'
    };
    document.querySelectorAll('#ag-diag-range-sw .diag-seg-btn').forEach((btn) => {
      const k = btn.getAttribute('data-drange');
      if (rangeLabels[k]) btn.textContent = rangeLabels[k];
      const active = !queryState.sinceSec && queryState.rangePreset === k;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const copyBtn = $('ag-diag-copy-report');
    if (copyBtn) {
      const copied = Date.now() < reportCopiedUntilMs;
      copyBtn.textContent = copied ? (en ? 'Copied ✓' : '已复制 ✓') : en ? 'Copy Report' : '复制报告';
      copyBtn.title = en ? 'Copy anonymized Markdown summary' : '复制脱敏 Markdown 诊断摘要';
    }
    const copyJsonBtn = $('ag-diag-copy-json');
    if (copyJsonBtn) {
      const jsonCopied = Date.now() < jsonCopiedUntilMs;
      copyJsonBtn.textContent = jsonCopied ? 'JSON ✓' : 'JSON';
      copyJsonBtn.title = en ? 'Copy anonymized JSON diagnostic summary' : '复制脱敏 JSON 诊断摘要';
    }

    const statusLabels = {
      all: en ? 'All' : '全部',
      cache_drop: en ? 'Cache Drop' : '掉缓存',
      compaction: en ? 'Compact' : '压缩',
      post_compaction: en ? 'Rebuild' : '压缩重建'
    };
    document.querySelectorAll('#ag-diag-status-sw .diag-seg-btn').forEach((btn) => {
      const k = btn.getAttribute('data-dst');
      if (statusLabels[k]) btn.textContent = statusLabels[k];
      const active = queryState.status === k;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const searchEl = $('ag-diag-search');
    if (searchEl) {
      searchEl.placeholder = en ? 'Search session, project, model, or reqId…' : '搜索会话标题、项目、模型或 reqId…';
      searchEl.setAttribute('aria-label', en ? 'Search request diagnostics' : '搜索请求明细');
    }
    const resetBtn = $('ag-diag-reset-all');
    if (resetBtn) resetBtn.textContent = en ? 'Reset' : '重置筛选';

    const curSessBtn = $('ag-diag-cur-sess-btn');
    const hostCid = currentHostConversationId();
    if (curSessBtn) {
      curSessBtn.hidden = !hostCid;
      if (hostCid) {
        const active = queryState.sessionId === hostCid;
        curSessBtn.classList.toggle('active', active);
        curSessBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        curSessBtn.textContent = en ? 'Current Chat' : '仅看当前会话';
      }
    }
  }

  // ---- Render Builders ----
  function buildQuotaZoneHtml() {
    const en = isEn();
    const groups = quotaResp?.quota?.groups || [];
    const bankedResets = quotaResp?.quota?.bankedResets || [];
    const bankedTotal = bankedResets.reduce((acc, r) => acc + (Number(r?.remainingCount) || 0), 0);
    const qSource = quotaResp?.source || quotaResp?.quota?.source || '';
    const sourceBadge =
      groups.length > 0 && qSource && qSource !== 'none'
        ? `<span class="diag-source-chip diag-num">${esc(qSource === 'agy-cli' ? 'agy CLI' : qSource === 'cdp' ? 'CDP' : qSource)}</span>`
        : '';
    const bankedBadge =
      bankedTotal > 0
        ? `<span class="diag-banked-chip diag-num" title="${esc(
            en
              ? `${bankedTotal} banked quota reset credit(s) available`
              : `当前有 ${bankedTotal} 次储备配额重置券可用`
          )}">${esc(en ? `Banked ×${bankedTotal}` : `储备重置券 ×${bankedTotal}`)}</span>`
        : '';

    const headerHtml =
      `<div class="diag-sec-bar">` +
      `  <div class="diag-sec-left">` +
      `    <h2 class="diag-sec-title">${en ? 'Model Pool Quotas' : '实时模型池额度'}</h2>` +
      sourceBadge +
      bankedBadge +
      `    <span class="diag-sec-sub">${
        en
          ? 'Tick = remaining time % (bar past tick = on track) · click row to filter'
          : '竖线 = 剩余时间比例（彩条过线即够用）· 点击进度条筛选该周期'
      }</span>` +
      `  </div>` +
      `</div>`;

    if (groups.length === 0) {
      if (quotaNoticeDismissed && !quotaLoading) {
        return (
          `<div class="diag-sec-bar">` +
          `  <div class="diag-sec-left">` +
          `    <h2 class="diag-sec-title">${en ? 'Model Pool Quotas' : '实时模型池额度'}</h2>` +
          `    <button type="button" id="ag-diag-quota-show-notice" class="diag-mini-btn">${en ? 'Show status' : '展开配额说明'}</button>` +
          `  </div>` +
          `</div>`
        );
      }
      let msg;
      if (quotaLoading) {
        msg = en ? 'Reading official quota (`agy usage` / CDP)…' : '正在读取官方模型池额度（agy CLI / CDP）…';
      } else if (quotaResp?.reason === 'cli_not_logged_in') {
        msg = en
          ? 'Antigravity CLI is not signed in. Sign in to Antigravity or enable CDP to display live quotas; local SQLite diagnostics below remain active.'
          : '检测到 `agy` CLI 尚未登录，暂无法读取实时配额；下方本地请求诊断与计价完全正常。';
      } else if (quotaResp?.status === 'no_cdp') {
        msg = en
          ? 'Neither `agy` CLI nor CDP DevToolsActivePort was detected. Local request diagnostics below work normally.'
          : '未检测到 `agy` CLI 或 CDP 调试端口，暂无法读取实时配额；下方本地请求诊断与计价完全正常。';
      } else if (quotaResp?.status === 'unavailable') {
        msg = en
          ? 'Quota service unavailable right now. Local request diagnostics below remain active.'
          : '实时配额接口暂未就绪，下方本地请求诊断与计价不受影响。';
      } else {
        msg = en ? 'Waiting for quota sync…' : '等待同步实时额度…';
      }
      return (
        `${headerHtml}<div class="diag-card diag-notice-card">` +
        `<div class="diag-muted-note">${esc(msg)}</div>` +
        (!quotaLoading
          ? `<button type="button" id="ag-diag-quota-hide-notice" class="diag-mini-btn">${en ? 'Dismiss' : '收起提示'}</button>`
          : '') +
        `</div>`
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const cardsHtml = groups
      .map((g) => {
        const poolTitle = g.poolKey === 'Claude' ? 'Claude & GPT' : g.poolKey;
        const b5h = g.buckets.find((b) => b.window === '5h');
        const bWk = g.buckets.find((b) => b.window === 'weekly');
        const extraBuckets = g.buckets.filter((b) => b && b.window !== '5h' && b.window !== 'weekly');
        const weekCost = poolWindowMap.get(`${g.poolKey}:weekly`) || poolWindowMap.get(g.poolKey);
        const fiveHCost = poolWindowMap.get(`${g.poolKey}:5h`);
        const isWeeklyExhausted = Boolean(bWk && bWk.remainingFraction !== null && bWk.remainingFraction <= 0);
        const wkUsedFrac = bWk && bWk.remainingFraction !== null ? Math.max(0, 1 - bWk.remainingFraction) : 0;

        const renderBar = (b, label, winSec, isWeekly) => {
          if (!b || b.remainingFraction === null) return '';
          const pct = Math.round(b.remainingFraction * 100);
          const locked = !isWeekly && isWeeklyExhausted;
          const lvl = locked ? 'locked' : pct <= 10 ? 'crit' : pct <= 25 ? 'warn' : 'ok';
          const pctText = locked ? '--' : `${pct}%`;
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
          const effectiveWinSec = Number(winSec) || Number(b.windowSec) || 7 * 86400;
          const winStartSec = b.resetSec && effectiveWinSec > 0 ? b.resetSec - effectiveWinSec : 0;
          const pinKey = `${g.poolKey}:${b.window}`;
          const isPinned = !locked && queryState.pinnedWindowKey === pinKey;

          const paceInfo = computeQuotaPace({
            remainingFraction: b.remainingFraction,
            resetSec: b.resetSec,
            windowSec: effectiveWinSec,
            nowSec,
            blockedByWeekly: locked
          });
          const markerPct = paceInfo?.markerPct;
          const forecast = formatQuotaForecast(paceInfo, { isWeekly, en });

          const tipParts = [];
          if (b.description) tipParts.push(b.description);
          if (locked) {
            tipParts.push(
              en
                ? 'Weekly quota for this pool is 0%; even if 5h resets, usage remains paused until weekly reset.'
                : '该模型池本周总额度已用完；即使 5h 到点重置也需等下方周限额重置后恢复'
            );
          } else {
            if (winStartSec > 0) {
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

          const clickable = !locked && winStartSec > 0;
          const clickAttrs = clickable
            ? `role="button" tabindex="0" aria-pressed="${isPinned ? 'true' : 'false'}" data-pin-pool="${esc(g.poolKey)}" data-pin-since="${winStartSec}" data-pin-key="${esc(pinKey)}" data-pin-lbl="${esc(`${poolTitle} · ${label}`)}"`
            : '';
          const pinChip = clickable
            ? `<span class="diag-q-pin-chip">${isPinned ? (en ? 'Filtered ×' : '筛选中 ×') : en ? 'Filter' : '筛选此周期'}</span>`
            : '';

          const fillWidth = locked ? 0 : calcBarFillPct(pct);
          const showMarker = !locked && markerPct !== null && markerPct !== undefined && pct > 0;

          return (
            `<div class="diag-q-row ${isPinned ? 'active' : ''} ${locked ? 'diag-q-row--locked' : ''}" ${clickAttrs} title="${esc(tipParts.join(' | '))}">` +
            `  <div class="diag-q-top">` +
            `    <span class="diag-q-left">` +
            `      <span class="diag-q-lbl">${esc(label)}</span>` +
            pinChip +
            `    </span>` +
            `    <span class="diag-q-right diag-num">` +
            `      <strong class="diag-q-pct" data-lvl="${lvl}">${pctText}</strong>` +
            `      <span class="diag-q-cd">${esc(resetRight)}</span>` +
            `    </span>` +
            `  </div>` +
            `  <div class="diag-q-track" data-empty="${fillWidth === 0 ? '1' : '0'}" data-locked="${locked ? '1' : '0'}">` +
            `    <div class="diag-q-track-clip"><div class="diag-q-fill" data-lvl="${lvl}" style="width:${fillWidth}%"></div></div>` +
            (showMarker ? `<span class="diag-q-marker" style="left:${markerPct}%"></span>` : '') +
            `  </div>` +
            (forecast
              ? `<div class="diag-q-forecast">` +
                `  <span class="diag-q-fbadge" data-lvl="${esc(forecast.level)}">${esc(forecast.badge)}</span>` +
                `  <span class="diag-q-ftext" data-lvl="${esc(forecast.level)}">${esc(forecast.text)}</span>` +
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
              ? `<span class="diag-q-bitem"><span class="diag-q-blbl">Used this week</span><span class="diag-q-bval diag-num">${esc(usedStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bstate-done">Weekly quota used up, awaiting reset</span>`
              : `<span class="diag-q-bitem"><span class="diag-q-blbl">本周已用</span><span class="diag-q-bval diag-num">${esc(usedStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bstate-done">本周额度已用完，等待重置</span>`;
            budgetTitle = en
              ? `Spent ${fmtCost(weekCost.costUsd, { mode: 'exact' })} API-equiv across ${weekCost.calls} calls in this depleted week`
              : `本周已消耗等效 API 价值：${fmtCost(weekCost.costUsd, { mode: 'exact' })}（共 ${weekCost.calls} 次请求，周额度已用尽）`;
          } else if (wkUsedFrac >= 0.05 && weekCost.costUsd > 0) {
            const estTotalUsd = weekCost.costUsd / wkUsedFrac;
            const estRemainUsd = Math.max(0, estTotalUsd - weekCost.costUsd);
            const remStr = fmtCost(estRemainUsd, { mode: 'cell' });
            const totalStr = fmtCost(estTotalUsd, { mode: 'cell' });
            budgetHtml = en
              ? `<span class="diag-q-bitem"><span class="diag-q-blbl">Used</span><span class="diag-q-bval diag-num">${esc(usedStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bitem"><span class="diag-q-blbl">Est. left</span><span class="diag-q-bval diag-num">≈ ${esc(remStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bitem"><span class="diag-q-blbl">Est. week</span><span class="diag-q-bval--muted diag-num">≈ ${esc(totalStr)}</span></span>`
              : `<span class="diag-q-bitem"><span class="diag-q-blbl">本周已用</span><span class="diag-q-bval diag-num">${esc(usedStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bitem"><span class="diag-q-blbl">预计剩余</span><span class="diag-q-bval diag-num">≈ ${esc(remStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bitem"><span class="diag-q-blbl">预计总额</span><span class="diag-q-bval--muted diag-num">≈ ${esc(totalStr)}</span></span>`;
            budgetTitle = en
              ? `Used this week: ${fmtCost(weekCost.costUsd, { mode: 'exact' })} (${(wkUsedFrac * 100).toFixed(1)}% of quota) | Est. remaining: ~${fmtCost(estRemainUsd, { mode: 'exact' })} | Est. full-week total: ~${fmtCost(estTotalUsd, { mode: 'exact' })}`
              : `本周已消耗：${fmtCost(weekCost.costUsd, { mode: 'exact' })}（共 ${weekCost.calls} 次，已耗 ${(wkUsedFrac * 100).toFixed(1)}%） | 预计剩余可用：≈ ${fmtCost(estRemainUsd, { mode: 'exact' })} | 预计整周总额度：≈ ${fmtCost(estTotalUsd, { mode: 'exact' })}`;
          } else {
            budgetHtml = en
              ? `<span class="diag-q-bitem"><span class="diag-q-blbl">Used this week</span><span class="diag-q-bval diag-num">${esc(usedStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bstate-done">Est. total shown once ≥5% used</span>`
              : `<span class="diag-q-bitem"><span class="diag-q-blbl">本周已用</span><span class="diag-q-bval diag-num">${esc(usedStr)}</span></span><span class="diag-q-bdivider"></span><span class="diag-q-bstate-done">消耗满 5% 后估算剩余与总额</span>`;
            budgetTitle = en
              ? `Used this week: ${fmtCost(weekCost.costUsd, { mode: 'exact' })} (${weekCost.calls} calls)`
              : `本周已消耗：${fmtCost(weekCost.costUsd, { mode: 'exact' })}（共 ${weekCost.calls} 次请求）`;
          }
        } else {
          budgetHtml = `<span class="diag-q-bstate-done">${
            en ? 'No local calls recorded this week yet' : '本周暂无本地调用记录'
          }</span>`;
        }

        const callsChip =
          weekCost && weekCost.calls > 0
            ? `<span class="diag-q-calls diag-num">${en ? `${weekCost.calls} calls this week` : `本周 ${weekCost.calls} 次调用`}</span>`
            : '';

        const bars = [
          renderBar(b5h, en ? '5h Limit' : '5h 限额', 5 * 3600, false),
          renderBar(bWk, en ? 'Weekly Limit' : '周限额', 7 * 86400, true),
          ...extraBuckets.map((eb) =>
            renderBar(eb, eb.name || eb.bucketId || eb.window || (en ? 'Quota' : '附加额度'), eb.windowSec || 0, false)
          )
        ].filter(Boolean);

        return (
          `<div class="diag-card diag-q-card" title="${esc(g.description || '')}">` +
          `  <div class="diag-q-head">` +
          `    <div class="diag-q-title-wrap">` +
          `      <span class="diag-pool-dot" data-pool="${esc(g.poolKey)}"></span>` +
          `      <span class="diag-q-name">${esc(poolTitle)}</span>` +
          `    </div>` +
          callsChip +
          `  </div>` +
          `  <div class="diag-q-budget-bar" title="${esc(budgetTitle)}">${budgetHtml}</div>` +
          bars.join('<div class="diag-q-sep"></div>') +
          `</div>`
        );
      })
      .join('');

    return `${headerHtml}<div class="diag-q-grid">${cardsHtml}</div>`;
  }

  function buildSettingsDrawerHtml() {
    if (!settingsDrawerOpen) return '';
    const en = isEn();
    const draft = drawerDraft || createDrawerDraftFromConfig();
    const rateNow = Number(fxState?.rate || 7.25).toFixed(2);
    const fxModeHint =
      fxState?.mode === 'manual'
        ? en
          ? `Fixed manually at ¥${rateNow}`
          : `已手动固定 $1 = ¥${rateNow}`
        : fxState?.stale
          ? en
            ? `Using cached rate $1 ≈ ¥${rateNow}`
            : `离线缓存 $1 ≈ ¥${rateNow}`
          : en
            ? `Auto-updated (24h): $1 ≈ ¥${rateNow}`
            : `24h 自动汇率：当前 $1 ≈ ¥${rateNow}`;

    const SPIN_SVG =
      '<svg class="diag-btn-spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/></svg>';
    const fmtCheckedHint = (iso) => {
      if (!iso) return '';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return '';
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      return `${en ? ' · Last checked ' : ' · 上次检查 '}${stamp}`;
    };

    const updBusy = Boolean(updateState.checking || updateState.upgrading || updateState.hotReloading);
    const verLabel = updateState.currentVersion ? `v${updateState.currentVersion}` : 'v--';
    let updTone = 'muted';
    let updStatusText = en ? 'Not checked yet' : '尚未检查更新';
    if (updateState.hotReloading) {
      updTone = 'primary';
      updStatusText = en ? 'Reloading new version…' : '正在热重启加载新版本…';
    } else if (updateState.upgrading) {
      updTone = 'primary';
      updStatusText = en ? 'Downloading & installing…' : '正在下载并校验安装包…';
    } else if (updateState.checking) {
      updTone = 'primary';
      updStatusText = en ? 'Checking GitHub Releases…' : '正在检查 GitHub Releases…';
    } else if (updateState.incompatibleNode && updateState.latestVersion) {
      updTone = 'warn';
      updStatusText = en
        ? `v${updateState.latestVersion} requires Node ≥ ${updateState.minNodeVersion || '22.13.0'}`
        : `新版 v${updateState.latestVersion} 需 Node ≥ ${updateState.minNodeVersion || '22.13.0'}`;
    } else if (updateState.updateAvailable && updateState.latestVersion) {
      updTone = 'primary';
      updStatusText = en ? `New version v${updateState.latestVersion} available` : `发现新版 v${updateState.latestVersion}`;
    } else if (updateState.error) {
      updTone = 'err';
      updStatusText = en ? `Update failed: ${updateState.error}` : `检查/更新失败：${updateState.error}`;
    } else if (updateState.checkedAt) {
      updTone = 'ok';
      updStatusText = (en ? 'Up to date' : '已是最新版本') + fmtCheckedHint(updateState.checkedAt);
    }
    const updNotes = Array.isArray(updateState.changelog) ? updateState.changelog.slice(0, 4) : [];
    const showApplyBtn = Boolean(updateState.updateAvailable && !updateState.incompatibleNode);
    const curDismissed = updateState.dismissedVersion || diagConfig?.dismissedUpdateVersion || '';
    const isThisDismissed = Boolean(updateState.latestVersion && updateState.latestVersion === curDismissed);
    const safeReleaseHref = safeHttpUrl(updateState.releaseUrl);
    const notesHtml =
      updateState.updateAvailable && updNotes.length > 0
        ? `<ul class="diag-upd-notes">${updNotes.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`
        : '';
    const checkBtnInner = updateState.checking
      ? `${SPIN_SVG}<span>${en ? 'Checking…' : '检查中…'}</span>`
      : `<span>${en ? 'Check Update' : '检查更新'}</span>`;
    const applyBtnInner = updateState.hotReloading
      ? `${SPIN_SVG}<span>${en ? 'Reloading…' : '重载中…'}</span>`
      : updateState.upgrading
        ? `${SPIN_SVG}<span>${en ? 'Updating…' : '更新中…'}</span>`
        : `<span>${en ? 'Hot Update' : '立即热更新'}</span>`;

    return (
      `<div class="diag-card diag-drawer">` +
      `  <div class="diag-drawer-fx-bar">` +
      `    <span class="diag-drawer-fx-lbl">${en ? 'Manual USD→CNY Rate' : '手动固定汇率 (留空则 24h 自动)'}</span>` +
      `    <input id="ag-diag-cfg-fx" class="diag-input diag-num" type="number" step="0.01" min="1" max="30" placeholder="${rateNow}" value="${esc(draft.fxManualRate)}" />` +
      `    <button type="button" id="ag-diag-fx-now" class="diag-btn">${en ? 'Fetch Live' : '立即更新汇率'}</button>` +
      `    <span class="diag-drawer-fx-note diag-num">${esc(fxModeHint)}</span>` +
      `  </div>` +
      `  <div class="diag-drawer-th-grid">` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Short-Interval Cap (s)' : '短间隔上限 (秒)'}</span>` +
      `      <input id="ag-diag-cfg-int" class="diag-input diag-num" type="number" min="30" max="3600" value="${esc(draft.maxIntervalSec)}" />` +
      `    </label>` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Min Context (tokens)' : '最小上下文 (tokens)'}</span>` +
      `      <input id="ag-diag-cfg-ctx" class="diag-input diag-num" type="number" min="1000" max="500000" step="1000" value="${esc(draft.minContextTok)}" />` +
      `    </label>` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Low Cache Hit (%)' : '低命中红线 (%)'}</span>` +
      `      <input id="ag-diag-cfg-hit" class="diag-input diag-num" type="number" min="5" max="95" value="${esc(draft.minCacheRate)}" />` +
      `    </label>` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Sudden Drop (%)' : '骤降幅度 (%)'}</span>` +
      `      <input id="ag-diag-cfg-drop" class="diag-input diag-num" type="number" min="5" max="95" value="${esc(draft.maxDropPct)}" />` +
      `    </label>` +
      `  </div>` +
      `  <div class="diag-drawer-upd-bar">` +
      `    <div class="diag-upd-row">` +
      `      <div class="diag-upd-meta">` +
      `        <span class="diag-upd-ver diag-num">${esc(verLabel)}</span>` +
      `        <span class="diag-upd-status" data-tone="${updTone}">${esc(updStatusText)}</span>` +
      `      </div>` +
      `      <div class="diag-upd-actions">` +
      `        <button type="button" id="ag-diag-upd-check" class="diag-btn" ${updBusy ? 'disabled' : ''}>${checkBtnInner}</button>` +
      (showApplyBtn
        ? `<button type="button" id="ag-diag-upd-apply" class="diag-primary-btn" ${updBusy ? 'disabled' : ''}>${applyBtnInner}</button>`
        : '') +
      (updateState.updateAvailable && updateState.latestVersion
        ? `<button type="button" id="ag-diag-upd-dismiss" class="diag-btn">${isThisDismissed ? (en ? 'Show Badge' : '恢复提醒') : en ? 'Ignore Version' : '忽略此版本'}</button>`
        : '') +
      (updateState.updateAvailable && safeReleaseHref
        ? `<a class="diag-btn diag-link-btn" href="${esc(safeReleaseHref)}" target="_blank" rel="noopener noreferrer">${en ? 'Notes' : '发行说明'}</a>`
        : '') +
      `      </div>` +
      `    </div>` +
      notesHtml +
      `  </div>` +
      `  <div class="diag-drawer-actions">` +
      `    <div class="diag-drawer-toggles">` +
      `      <label class="diag-check-lbl">` +
      `        <input id="ag-diag-dedupe-cb" type="checkbox" ${queryState.dedupeForks ? 'checked' : ''} />` +
      `        <span>${en ? 'Fold Fork Duplicates' : '折叠分支重复调用'}</span>` +
      `      </label>` +
      `      <label class="diag-check-lbl">` +
      `        <input id="ag-diag-autoupd-cb" type="checkbox" ${diagConfig?.autoUpdate ? 'checked' : ''} />` +
      `        <span>${en ? 'Auto-update silently' : '有新版时静默自动更新'}</span>` +
      `      </label>` +
      `    </div>` +
      `    <button type="button" id="ag-diag-cfg-close" class="diag-btn">${en ? 'Close' : '收起'}</button>` +
      `    <button type="button" id="ag-diag-cfg-save" class="diag-primary-btn">${en ? 'Save & Re-evaluate' : '保存并重新诊断'}</button>` +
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
      `<div class="diag-kpi-grid">` +
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isAllActive ? 'active' : ''}" data-kpi-status="all" aria-pressed="${isAllActive ? 'true' : 'false'}" title="${
        en
          ? `In ${fmtCompact(sum.inTok)} · Cache ${fmtCompact(sum.cacheRead)} · Out ${fmtCompact(sum.outTok)} (click to show all)`
          : `新入 ${fmtCompact(sum.inTok)} · 缓读 ${fmtCompact(sum.cacheRead)} · 输出 ${fmtCompact(sum.outTok)}（点击查看全部请求）`
      }">` +
      `    <div class="diag-kpi-top">` +
      `      <span class="diag-kpi-lbl">${en ? 'Total Calls' : '全部调用'}</span>` +
      `      <span class="diag-kpi-chip">${isAllActive ? (en ? 'Active' : '当前') : en ? 'Show All' : '全部'}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-val-row">` +
      `      <span class="diag-kpi-val-main-wrap"><span class="diag-kpi-main diag-num">${sum.totalCalls}</span>${en ? '' : '<span class="diag-kpi-unit">次</span>'}</span>` +
      `      <span class="diag-kpi-extra diag-num">${esc(fmtCost(sum.totalCostUsd, { mode: 'cell' }))}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-sub diag-num">${en ? 'In' : '入'} ${fmtKpiTok(sum.inTok)} · ${en ? 'Hit' : '缓'} ${fmtKpiTok(sum.cacheRead)} · ${en ? 'Out' : '出'} ${fmtKpiTok(sum.outTok)}</div>` +
      `  </button>` +
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isCompActive ? 'active' : ''}" data-kpi-status="compaction" aria-pressed="${isCompActive ? 'true' : 'false'}" title="${
        en
          ? `Compacted ${fmtCompact(sum.compactionTok)} · Rebuilds ${sum.postCompactionCalls} (click to filter)`
          : `累计压缩 ${fmtCompact(sum.compactionTok)} · 触发重建 ${sum.postCompactionCalls} 次（点击筛选）`
      }">` +
      `    <div class="diag-kpi-top">` +
      `      <span class="diag-kpi-lbl">${en ? 'Compactions' : '上下文压缩'}</span>` +
      `      <span class="diag-kpi-chip">${isCompActive ? (en ? 'Selected ×' : '已选 ×') : en ? 'Filter' : '筛选'}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-val-row">` +
      `      <span class="diag-kpi-val-main-wrap"><span class="diag-kpi-main diag-num">${sum.compactionCalls}</span>${en ? '' : '<span class="diag-kpi-unit">次</span>'}</span>` +
      `      <span class="diag-kpi-extra diag-num">${esc(fmtCost(sum.compactionCostUsd, { mode: 'cell' }))}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-sub diag-num">${en ? 'Compacted' : '压缩'} ${fmtKpiTok(sum.compactionTok)} · ${en ? 'Rebuilds' : '重建'} ${sum.postCompactionCalls}${en ? '' : ' 次'}</div>` +
      `  </button>` +
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isDropActive ? 'active' : ''}" data-kpi-status="cache_drop" aria-pressed="${isDropActive ? 'true' : 'false'}" title="${
        en
          ? `Abnormal cache drops within short intervals · missed ${fmtCompact(sum.cacheDropLostTok)} tokens (click to filter)`
          : `同模型短间隔内缓存命中异常骤降 · 失效缓存约 ${fmtCompact(sum.cacheDropLostTok)} tokens（点击筛选）`
      }">` +
      `    <div class="diag-kpi-top">` +
      `      <span class="diag-kpi-lbl">${en ? 'Cache Drops' : '掉缓存'}</span>` +
      `      <span class="diag-kpi-chip">${isDropActive ? (en ? 'Selected ×' : '已选 ×') : en ? 'Filter' : '筛选'}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-val-row">` +
      `      <span class="diag-kpi-val-main-wrap"><span class="diag-kpi-main diag-num" data-tone="${sum.cacheDropCalls > 0 ? 'err' : 'ok'}">${sum.cacheDropCalls}</span>${en ? '' : '<span class="diag-kpi-unit">次</span>'}</span>` +
      `      <span class="diag-kpi-extra diag-num" data-tone="${sum.cacheDropCalls > 0 ? 'err' : 'ok'}">${dropExtraText}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-sub diag-num">${en ? 'Missed' : '失效缓存'} ${fmtKpiTok(sum.cacheDropLostTok)}</div>` +
      `  </button>` +
      `  <div class="diag-kpi-card">` +
      `    <div class="diag-kpi-top">` +
      `      <span class="diag-kpi-lbl">${en ? 'Avg Cache Hit' : '缓存命中率'}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-val-row">` +
      `      <span class="diag-kpi-main diag-num">${hitPctStr}</span>` +
      `    </div>` +
      `    <div class="diag-kpi-sub diag-num">${esc(srcParts.join(' · '))}</div>` +
      `  </div>` +
      `</div>`
    );
  }

  function renderStatusBadgeHtml(item) {
    const en = isEn();
    switch (item.diagStatus) {
      case 'compaction':
        return `<span class="diag-tag diag-tag--comp" title="${
          en ? `Context compaction step (${item.durSec || 0}s)` : `上下文压缩调用（耗时 ${item.durSec || 0}s）`
        }">${en ? 'Compact' : '压缩'}</span>`;
      case 'post_compaction':
        return `<span class="diag-tag diag-tag--post" title="${
          en ? 'First turn after compaction (expected cache rebuild)' : '压缩后首轮缓存重建（正常重置，不标红）'
        }">${en ? 'Rebuild' : '压缩重建'}</span>`;
      case 'cache_drop': {
        const prevStr = item.prevCacheRate !== null ? `${Math.round(item.prevCacheRate * 100)}%` : '--';
        const curStr = item.cacheRate !== null ? `${Math.round(item.cacheRate * 100)}%` : '--';
        const wasteStr = fmtCost(item.wasteUsd, { mode: 'exact' });
        return `<span class="diag-tag diag-tag--drop" title="${
          en
            ? `Cache dropped ${prevStr} → ${curStr} within ${fmtDeltaSec(item.deltaSec)}; est. extra cost ${wasteStr}`
            : `${fmtDeltaSec(item.deltaSec)} 内缓存从 ${prevStr} 跌至 ${curStr}；预计多消耗 ${wasteStr}`
        }">${en ? 'Drop' : '掉缓存'}</span>`;
      }
      default:
        return '';
    }
  }

  function buildDetailRowHtml(it, key) {
    const en = isEn();
    const advice = classifyDropAdvice(it, en);
    const reqId = String(it.reqId || '').trim();
    const ctxChange =
      it.prevCtxTok !== null && it.prevCtxTok !== undefined
        ? `${fmtCompact(it.prevCtxTok)} → ${fmtCompact(it.ctxTok)}`
        : fmtCompact(it.ctxTok);
    const ctxUtil = it.ctxUtilPct !== null && it.ctxUtilPct !== undefined ? ` (${it.ctxUtilPct}%${it.ctxLimitTok ? ` / ${fmtCompact(it.ctxLimitTok)}` : ''})` : '';
    const durPart = it.durSec ? ` · ${it.durSec}s` : '';
    const costBreak =
      `${en ? 'In' : '新入'} ${fmtCost(it.inCostUsd, { mode: 'exact' })} · ` +
      `${en ? 'Cache' : '缓读'} ${fmtCost(it.cacheCostUsd, { mode: 'exact' })} · ` +
      `${en ? 'Out' : '输出'} ${fmtCost(it.outCostUsd, { mode: 'exact' })}`;

    return (
      `<tr class="diag-detail-row">` +
      `  <td colspan="5">` +
      `    <div class="diag-detail-box">` +
      `      <div class="diag-detail-grid">` +
      `        <div class="diag-detail-kv">` +
      `          <span class="diag-detail-k">${en ? 'Model & Step' : '模型与步号'}</span>` +
      `          <span class="diag-detail-v diag-num">${esc(`${it.model} · #${it.stepIdx} · ${fmtTimeShort(it.ts)}${durPart}`)}</span>` +
      `        </div>` +
      `        <div class="diag-detail-kv">` +
      `          <span class="diag-detail-k">${en ? 'Context Window' : '上下文变化 / 占比'}</span>` +
      `          <span class="diag-detail-v diag-num">${esc(`${ctxChange}${ctxUtil}`)}</span>` +
      `        </div>` +
      `        <div class="diag-detail-kv">` +
      `          <span class="diag-detail-k">${en ? 'Output Breakdown' : '思考 / 正文输出'}</span>` +
      `          <span class="diag-detail-v diag-num">${esc(`${en ? 'Think' : '思考'} ${fmtCompact(it.thinkTok)} · ${en ? 'Resp' : '正文'} ${fmtCompact(it.respTok)}`)}</span>` +
      `        </div>` +
      `        <div class="diag-detail-kv">` +
      `          <span class="diag-detail-k">${en ? 'Cost Split' : '费用拆解'}</span>` +
      `          <span class="diag-detail-v diag-num">${esc(costBreak)}</span>` +
      `        </div>` +
      (reqId
        ? `<div class="diag-detail-kv">` +
          `  <span class="diag-detail-k">Request ID</span>` +
          `  <span class="diag-detail-v diag-num diag-detail-req-line">` +
          `    <span class="diag-detail-req-id">${esc(reqId)}</span>` +
          `    <button type="button" class="diag-mini-btn" data-copy-req="${esc(reqId)}" data-copy-key="${esc(key)}">${
            reqCopiedKey === key ? (en ? 'Copied' : '已复制') : en ? 'Copy' : '复制'
          }</button>` +
          `  </span>` +
          `</div>`
        : '') +
      `      </div>` +
      (advice
        ? `<div class="diag-advice-box" data-tone="${it.diagStatus === 'cache_drop' ? 'warn' : 'info'}">${esc(advice)}</div>`
        : '') +
      `    </div>` +
      `  </td>` +
      `</tr>`
    );
  }

  function hasAnyNarrowFilter() {
    return Boolean(
      queryState.pinnedWindowLabel ||
        queryState.sessionId ||
        queryState.status !== 'all' ||
        queryState.project !== 'all' ||
        queryState.model !== 'all' ||
        queryState.source !== 'all' ||
        queryState.search
    );
  }

  function buildTableRowsHtml(items) {
    const en = isEn();
    if (!items || items.length === 0) {
      if (diagLoading) {
        return `<tr><td colspan="5" class="diag-empty">${
          en ? 'Scanning Desktop + CLI + WSL2 databases…' : '正在扫描桌面端 + CLI + WSL2 会话库…'
        }</td></tr>`;
      }
      if (diagError) {
        return `<tr><td colspan="5" class="diag-empty">${esc(diagError)}</td></tr>`;
      }
      const scannedDbs = Number(diagData?.scanStats?.scannedDbs ?? -1);
      if (scannedDbs === 0) {
        return `<tr><td colspan="5" class="diag-empty">${
          en
            ? 'No local Antigravity conversation databases found on this machine.'
            : '本机暂未扫描到 Antigravity 会话库（请先在客户端发起一次对话，或检查 WSL2 运行状态）。'
        }</td></tr>`;
      }
      if (!hasAnyNarrowFilter() && !queryState.sinceSec && queryState.rangePreset === '1h') {
        return (
          `<tr><td colspan="5" class="diag-empty">` +
          `  <div class="diag-empty-wrap">` +
          `    <span>${en ? 'No requests recorded in the last 1 hour.' : '近 1 小时内暂无调用记录，可切换更宽时间范围查看：'}</span>` +
          `    <div class="diag-empty-actions">` +
          `      <button type="button" class="diag-btn" data-drange="today">${en ? 'Today' : '切到今天'}</button>` +
          `      <button type="button" class="diag-btn" data-drange="7d">${en ? 'Last 7 Days' : '切到 7 天'}</button>` +
          `      <button type="button" class="diag-btn" data-drange="all">${en ? 'All Time' : '查看全部'}</button>` +
          `    </div>` +
          `  </div>` +
          `</td></tr>`
        );
      }
      return (
        `<tr><td colspan="5" class="diag-empty">` +
        `  <div class="diag-empty-wrap">` +
        `    <span>${en ? 'No matching requests under current filters.' : '当前筛选条件下暂无请求记录。'}</span>` +
        (hasAnyNarrowFilter()
          ? `<div class="diag-empty-actions"><button type="button" class="diag-btn" id="ag-diag-empty-reset">${en ? 'Reset Filters' : '重置全部筛选'}</button></div>`
          : '') +
        `  </div>` +
        `</td></tr>`
      );
    }

    return items
      .map((it) => {
        const key = itemRowKey(it);
        const isExpanded = Boolean(expandedRowKey && expandedRowKey === key);
        const rateStr = it.cacheRate !== null ? `${(it.cacheRate * 100).toFixed(1)}%` : '--';
        const isDrop = it.diagStatus === 'cache_drop';
        const isComp = it.kind === 'compaction';
        const rowCls = [
          'diag-row-clickable',
          isDrop ? 'diag-row-drop' : isComp ? 'diag-row-comp' : '',
          isExpanded ? 'diag-row-expanded' : ''
        ]
          .filter(Boolean)
          .join(' ');
        const nonDesktopBadge =
          it.source === 'cli'
            ? '<span class="diag-src-tag">CLI</span>'
            : it.source === 'wsl'
              ? '<span class="diag-src-tag">WSL2</span>'
              : '';
        const badgeHtml = renderStatusBadgeHtml(it);
        const compactModel = shortModelName(it.model);
        const cacheAndDelta =
          it.deltaSec !== null && it.deltaSec !== undefined ? `${rateStr} · ${fmtDeltaCompact(it.deltaSec)}` : rateStr;
        const dropSubHtml =
          isDrop && it.prevCacheRate !== null
            ? `<span class="diag-num">${Math.round(it.prevCacheRate * 100)}%→${Math.round((it.cacheRate || 0) * 100)}%</span>${
                it.wasteUsd > 0
                  ? ` · ${en ? 'extra ' : '多花 '}<span class="diag-num">${esc(fmtCost(it.wasteUsd, { mode: 'table' }))}</span>`
                  : ''
              }`
            : '';

        const mainRow =
          `<tr class="${rowCls}" data-row-key="${esc(key)}" title="${esc(`#${it.stepIdx} · ${it.model} · ${fmtTimeShort(it.ts)} · ${fmtCost(it.costUsd, { mode: 'exact' })}`)}">` +
          `  <td class="diag-num diag-td-time">` +
          `    <div>${esc(fmtTimeCompact(it.ts))}</div>` +
          (nonDesktopBadge ? `<div class="diag-sub-meta">${nonDesktopBadge}</div>` : '') +
          `  </td>` +
          `  <td>` +
          `    <div class="diag-sess-top">` +
          `      <button type="button" class="diag-sess-link" data-pick-sess="${esc(it.cid)}" data-pick-title="${esc(it.title)}" title="${esc(it.title)}">${esc(it.title)}</button>` +
          badgeHtml +
          `    </div>` +
          `    <div class="diag-sub-meta diag-ellipsis" title="${esc(`${it.model} · ${it.projectName}`)}">${esc(`${compactModel} · ${it.projectName}`)}</div>` +
          `    <div class="diag-narrow-tok diag-num">${fmtCompact(it.inTok)} / ${fmtCompact(it.cacheRead)} / ${fmtCompact(it.outTok)}</div>` +
          `    <div class="diag-narrow-hit diag-num ${isDrop ? 'diag-lowcache' : ''}">${esc(cacheAndDelta)}${
            dropSubHtml ? ` · ${dropSubHtml}` : ''
          }</div>` +
          `  </td>` +
          `  <td class="diag-ta-num diag-num diag-td-tok" title="${
            en
              ? `Ctx ${fmtCompact(it.ctxTok)} · Think ${fmtCompact(it.thinkTok)} · Resp ${fmtCompact(it.respTok)}${it.durSec ? ` · ${it.durSec}s` : ''}`
              : `上下文 ${fmtCompact(it.ctxTok)} · 思考 ${fmtCompact(it.thinkTok)} · 正文 ${fmtCompact(it.respTok)}${it.durSec ? ` · 耗时 ${it.durSec}s` : ''}`
          }"><span>${fmtCompact(it.inTok)}</span><span class="diag-tok-sep">/</span><span class="diag-tok-cache">${fmtCompact(it.cacheRead)}</span><span class="diag-tok-sep">/</span><span class="diag-tok-out">${fmtCompact(it.outTok)}</span></td>` +
          `  <td class="diag-ta-num diag-td-hit">` +
          `    <div class="diag-num ${isDrop ? 'diag-lowcache' : ''}">${esc(cacheAndDelta)}</div>` +
          (dropSubHtml ? `<div class="diag-waste">${dropSubHtml}</div>` : '') +
          `  </td>` +
          `  <td class="diag-ta-num diag-num diag-td-cost" style="font-weight:600;">${esc(fmtCost(it.costUsd, { mode: 'table' }))}</td>` +
          `</tr>`;
        return isExpanded ? mainRow + buildDetailRowHtml(it, key) : mainRow;
      })
      .join('');
  }

  function buildFooterZoneHtml(pag) {
    const en = isEn();
    const curPageSize = ALLOWED_PAGE_SIZES.includes(Number(pag.pageSize)) ? Number(pag.pageSize) : queryState.pageSize;
    return (
      `<div class="diag-foot-left">` +
      `  <span class="diag-num">${en ? `${pag.totalItems} items` : `共 ${pag.totalItems} 条`}</span>` +
      `  <span>·</span>` +
      `  <span>${en ? 'Per page' : '每页'}</span>` +
      `  <select id="ag-diag-pagesize-sel" class="diag-select diag-num diag-pagesize-sel" aria-label="${en ? 'Items per page' : '每页条数'}">` +
      ALLOWED_PAGE_SIZES.map(
        (n) => `<option value="${n}" ${curPageSize === n ? 'selected' : ''}>${en ? `${n}` : `${n} 条`}</option>`
      ).join('') +
      `  </select>` +
      `</div>` +
      `<div class="diag-foot-right">` +
      `  <button type="button" id="ag-diag-prev-pg" class="diag-btn" ${pag.page <= 1 ? 'disabled' : ''}>${en ? 'Prev' : '上一页'}</button>` +
      `  <span>${en ? 'Page' : '第'}</span>` +
      `  <input id="ag-diag-page-input" class="diag-input diag-num diag-page-input" type="number" min="1" max="${pag.totalPages}" value="${pag.page}" aria-label="${en ? 'Page number' : '页码'}" />` +
      `  <span class="diag-num">/ ${pag.totalPages}${en ? '' : ' 页'}</span>` +
      `  <button type="button" id="ag-diag-page-go" class="diag-btn">${en ? 'Go' : '跳转'}</button>` +
      `  <button type="button" id="ag-diag-next-pg" class="diag-btn" ${pag.page >= pag.totalPages ? 'disabled' : ''}>${en ? 'Next' : '下一页'}</button>` +
      `</div>`
    );
  }

  function renderAll() {
    renderTopChrome();
    const en = isEn();
    const sum = diagData?.summary;
    const pag = diagData?.pagination || { page: 1, pageSize: queryState.pageSize, totalItems: 0, totalPages: 1 };
    const items = diagData?.items || [];
    const facets = diagData?.facets || { models: [], pools: [], projects: [] };

    setZoneHtml($('ag-diag-quota-zone'), buildQuotaZoneHtml());
    setZoneHtml($('ag-diag-drawer-zone'), buildSettingsDrawerHtml());
    setZoneHtml($('ag-diag-banner-zone'), diagError ? `<div class="diag-banner">${esc(diagError)}</div>` : '');
    setZoneHtml($('ag-diag-kpi-zone'), buildKpiZoneHtml(sum));

    $('ag-diag-total-meta').textContent = en ? `${pag.totalItems} items` : `共 ${pag.totalItems} 条记录`;
    if (diagData?.scanStats) {
      $('ag-diag-perf-meta').textContent = en
        ? `${diagData.scanStats.scannedDbs} DBs`
        : `已扫 ${diagData.scanStats.scannedDbs} 库`;
    }

    const searchEl = $('ag-diag-search');
    if (searchEl && document.activeElement !== searchEl && searchEl.value !== queryState.search) {
      searchEl.value = queryState.search;
    }
    const searchClear = $('ag-diag-search-clear');
    if (searchClear) searchClear.hidden = !queryState.search;

    const projSel = $('ag-diag-project-sel');
    if (projSel) {
      const projList = Array.isArray(facets.projects) ? facets.projects : [];
      const showProj = projList.length > 1 || queryState.project !== 'all';
      projSel.hidden = !showProj;
      if (showProj) {
        const projHtml =
          `<option value="all">${en ? 'All Projects' : '全部项目'}</option>` +
          projList
            .map(
              (p) =>
                `<option value="${esc(p.key)}" ${queryState.project === p.key ? 'selected' : ''}>${esc(p.name)} (${p.count})</option>`
            )
            .join('');
        setZoneHtml(projSel, projHtml);
        const hasKey = projList.some((p) => p.key === queryState.project);
        if (projSel.value !== queryState.project) {
          projSel.value = hasKey ? queryState.project : 'all';
        }
      }
    }

    const modelSel = $('ag-diag-model-sel');
    if (modelSel) {
      const modelHtml =
        `<option value="all">${en ? 'All Models' : '全部模型'}</option>` +
        facets.models.map((m) => `<option value="${esc(m)}" ${queryState.model === m ? 'selected' : ''}>${esc(m)}</option>`).join('');
      setZoneHtml(modelSel, modelHtml);
      if (modelSel.value !== queryState.model) {
        modelSel.value = facets.models.includes(queryState.model) ? queryState.model : 'all';
      }
    }

    const srcSel = $('ag-diag-src-sel');
    if (srcSel) {
      const showSrc = (sum?.bySource?.cli || 0) + (sum?.bySource?.wsl || 0) > 0 || queryState.source !== 'all';
      srcSel.hidden = !showSrc;
      if (showSrc) {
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

    const sortSel = $('ag-diag-sort-sel');
    if (sortSel) {
      const sortHtml = [
        ['time_desc', en ? 'Sort: Latest' : '按时间降序'],
        ['waste_desc', en ? 'Sort: Extra Waste' : '按掉缓存多花'],
        ['cost_desc', en ? 'Sort: Cost High→Low' : '按单次费用降序'],
        ['cache_asc', en ? 'Sort: Lowest Hit' : '按命中率升序']
      ]
        .map(([k, lbl]) => `<option value="${k}" ${queryState.sortBy === k ? 'selected' : ''}>${lbl}</option>`)
        .join('');
      setZoneHtml(sortSel, sortHtml);
      if (sortSel.value !== queryState.sortBy) sortSel.value = queryState.sortBy;
    }

    $('ag-diag-reset-all').hidden = !hasAnyNarrowFilter();

    const hasPinPills = Boolean(queryState.pinnedWindowLabel || queryState.sessionId);
    const pinsZone = $('ag-diag-pins-zone');
    pinsZone.hidden = !hasPinPills;
    if (hasPinPills) {
      const pinsHtml =
        (queryState.pinnedWindowLabel
          ? `<button type="button" class="diag-filter-pill" id="ag-diag-clear-pin">${esc(queryState.pinnedWindowLabel)} ×</button>`
          : '') +
        (queryState.sessionId
          ? `<button type="button" class="diag-filter-pill" id="ag-diag-clear-sess">${esc(
              queryState.sessionTitle || queryState.sessionId.slice(0, 8)
            )} ×</button>`
          : '');
      setZoneHtml(pinsZone, pinsHtml);
    } else {
      setZoneHtml(pinsZone, '');
    }

    setZoneHtml($('ag-diag-tbody'), buildTableRowsHtml(items));
    setZoneHtml($('ag-diag-foot-zone'), buildFooterZoneHtml(pag));
  }

  function clearThemeSwitchingClass() {
    if (themeSwitchRaf1) {
      cancelAnimationFrame(themeSwitchRaf1);
      themeSwitchRaf1 = 0;
    }
    if (themeSwitchRaf2) {
      cancelAnimationFrame(themeSwitchRaf2);
      themeSwitchRaf2 = 0;
    }
    if (themeSwitchFallbackTimer) {
      clearTimeout(themeSwitchFallbackTimer);
      themeSwitchFallbackTimer = 0;
    }
    document.documentElement?.classList.remove('diag-theme-switching');
  }

  function suppressThemeTransitionBriefly(ms = 220) {
    const root = document.documentElement;
    if (!root) return;
    clearThemeSwitchingClass();
    root.classList.add('diag-theme-switching');
    themeSwitchFallbackTimer = setTimeout(clearThemeSwitchingClass, ms);
    themeSwitchRaf1 = requestAnimationFrame(() => {
      themeSwitchRaf1 = 0;
      themeSwitchRaf2 = requestAnimationFrame(() => {
        themeSwitchRaf2 = 0;
        setTimeout(clearThemeSwitchingClass, 60);
      });
    });
  }

  function applyHostTheme(hostTheme, explicitModeHint = null) {
    if (!hostTheme || typeof hostTheme !== 'object') return;
    const rawVars = hostTheme.vars || hostTheme.cssVariables;
    const hasVarsObj = Boolean(rawVars && typeof rawVars === 'object');
    const entries = hasVarsObj
      ? Object.entries(rawVars)
          .filter(([k, v]) => /^--[a-z0-9-]+$/i.test(k) && v != null && String(v).trim() !== '' && !/[;{}]|url\s*\(|expression\s*\(/i.test(String(v)))
          .sort(([a], [b]) => a.localeCompare(b))
      : [];
    const incomingKeys = new Set(entries.map(([k]) => k));
    const explicitMode = explicitModeHint || inferThemePolarityFromPayload(hostTheme);
    const sig = JSON.stringify([explicitMode || '', entries]);
    if (sig === lastAppliedHostThemeSig && appliedHostVarKeys.size === incomingKeys.size) {
      syncHostScheme(explicitMode);
      return;
    }

    suppressThemeTransitionBriefly(220);
    const legacyEl = document.getElementById('ag-diag-host-theme-fallback');
    if (legacyEl) legacyEl.remove();

    const docStyle = document.documentElement.style;
    const isFullReplace = !hasVarsObj || entries.length === 0 || incomingKeys.has('--background');
    isApplyingTheme = true;
    try {
      if (isFullReplace) {
        clearInlineHostThemeVars(entries.length > 0 ? incomingKeys : null);
      }
      for (const [k, v] of entries) {
        const val = String(v).trim();
        if (docStyle.getPropertyValue(k).trim() !== val) {
          docStyle.setProperty(k, val);
        }
        appliedHostVarKeys.add(k);
      }
    } finally {
      isApplyingTheme = false;
    }

    lastAppliedHostThemeSig = sig;
    syncHostScheme(explicitMode, isFullReplace ? null : incomingKeys);
  }

  function applyUpdatePayload(u) {
    if (!u || typeof u !== 'object') return;
    updateState = {
      ...updateState,
      ...u,
      checking: Boolean(u.checking),
      upgrading: Boolean(u.upgrading),
      hotReloading: Boolean(updateState.hotReloading || u.hotReloading)
    };
  }

  // ---- API Fetchers ----
  async function fetchHealthAndFx() {
    try {
      const [hRes, fxRes, updRes] = await Promise.all([
        apiFetch('/api/health', { method: 'GET' }),
        apiFetch('/api/fx', { method: 'GET' }),
        apiFetch('/api/update', { method: 'GET' })
      ]);
      if (hRes.ok) {
        const h = await hRes.json();
        if (h?.uiLang === 'en' || h?.uiLang === 'zh-CN') lang = h.uiLang;
        if (h?.version) updateState.currentVersion = h.version;
        if (h?.updateSummary?.dismissedVersion !== undefined) {
          updateState.dismissedVersion = h.updateSummary.dismissedVersion;
        }
        if (Number(h?.themeSeq) > 0) lastThemeSeq = Number(h.themeSeq);
        if (h?.hostTheme) applyHostTheme(h.hostTheme);
      }
      if (fxRes.ok) {
        const fxJson = await fxRes.json();
        if (fxJson?.fx) fxState = fxJson.fx;
        if (fxJson?.config) {
          diagConfig = fxJson.config;
          if (!window.localStorage.getItem(CURRENCY_STORAGE_KEY) && fxJson.config.currency) {
            currency = fxJson.config.currency === 'CNY' ? 'CNY' : 'USD';
            writeStoredCurrency(currency);
          }
        }
      }
      if (updRes.ok) {
        const updJson = await updRes.json();
        applyUpdatePayload(updJson);
      }
    } catch {}
    renderAll();
  }

  function pollHotReloadReady(prevPid) {
    const started = Date.now();
    const timer = setInterval(async () => {
      if (Date.now() - started > 12000) {
        clearInterval(timer);
        updateState.hotReloading = false;
        renderAll();
        return;
      }
      try {
        const res = await apiFetch('/api/health', { method: 'GET' });
        if (!res.ok) return;
        const h = await res.json();
        if (h?.ok && (!prevPid || Number(h.pid) !== Number(prevPid) || h.version !== updateState.currentVersion)) {
          clearInterval(timer);
          window.location.reload();
        }
      } catch {}
    }, 600);
  }

  async function fetchQuota(force = false, { auto = false } = {}) {
    if (quotaLoading) return;
    quotaLoading = true;
    renderAll();
    try {
      const res = await apiFetch('/api/quota', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: Boolean(force) })
      });
      if (res.ok) {
        const next = await res.json();
        quotaResp = next;
        if (next?.status === 'ready') {
          quotaFailStreak = 0;
          nextAutoQuotaRetryAtMs = 0;
        } else if (auto || force) {
          quotaFailStreak += 1;
          const delays = [60000, 180000, 600000];
          nextAutoQuotaRetryAtMs = Date.now() + delays[Math.min(delays.length - 1, quotaFailStreak - 1)];
        }
        if (poolWindowMap.size === 0 && next?.quota?.groups?.length && !diagLoading) {
          void fetchQuery(false);
        }
      }
    } catch {
      if (auto || force) {
        quotaFailStreak += 1;
        const delays = [60000, 180000, 600000];
        nextAutoQuotaRetryAtMs = Date.now() + delays[Math.min(delays.length - 1, quotaFailStreak - 1)];
      }
    } finally {
      quotaLoading = false;
      renderAll();
    }
  }

  async function fetchQuery(force = false) {
    const seq = ++fetchSeq;
    const poolWindowsParam = buildPoolWindowsParam();
    diagLoading = true;
    diagError = '';
    renderAll();
    try {
      const res = await apiFetch('/api/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...queryState,
          poolWindows: poolWindowsParam,
          force
        })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (seq !== fetchSeq) return;
      diagData = json;
      if (json?.pagination?.page && json.pagination.page !== queryState.page) {
        queryState.page = json.pagination.page;
      }
      if (poolWindowsParam.length > 0 && json?.poolWindowStats && typeof json.poolWindowStats === 'object') {
        poolWindowMap.clear();
        for (const [winKey, st] of Object.entries(json.poolWindowStats)) {
          poolWindowMap.set(winKey, {
            costUsd: Number(st?.costUsd) || 0,
            calls: Number(st?.calls) || 0
          });
        }
        poolBackfillAttempted = false;
      } else if (buildPoolWindowsParam().length === 0) {
        poolWindowMap.clear();
      } else if (poolWindowsParam.length === 0 && buildPoolWindowsParam().length > 0 && !poolBackfillAttempted) {
        poolBackfillAttempted = true;
        void fetchQuery(false);
      }
      if (json?.fx) fxState = json.fx;
      if (json?.config) diagConfig = json.config;
      diagError = '';
    } catch (err) {
      if (seq !== fetchSeq) return;
      diagError = String(err?.message || err || 'Failed to load diagnostics');
    } finally {
      if (seq === fetchSeq) {
        diagLoading = false;
        renderAll();
      }
    }
  }

  async function toggleCurrency(nextCur) {
    currency = nextCur === 'CNY' ? 'CNY' : 'USD';
    writeStoredCurrency(currency);
    renderAll();
    try {
      const res = await apiFetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currency })
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.fx) fxState = json.fx;
        if (json?.config) diagConfig = json.config;
        renderAll();
      }
    } catch {}
  }

  function jumpToPageInput() {
    const input = $('ag-diag-page-input');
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
    document.querySelector('.diag-req-sec')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    void fetchQuery(false);
  }

  function resetAllFilters() {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    queryState.rangePreset = '1h';
    queryState.sinceSec = 0;
    queryState.untilSec = 0;
    queryState.pinnedWindowLabel = '';
    queryState.pinnedWindowKey = '';
    queryState.source = 'all';
    queryState.pool = 'all';
    queryState.project = 'all';
    queryState.model = 'all';
    queryState.status = 'all';
    queryState.sessionId = '';
    queryState.sessionTitle = '';
    queryState.search = '';
    queryState.page = 1;
    expandedRowKey = '';
    const searchEl = $('ag-diag-search');
    if (searchEl) searchEl.value = '';
    void fetchQuery(false);
  }

  function activatePinRow(pinRow) {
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
    void fetchQuery(false);
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.('copy');
    ta.remove();
    return Boolean(ok);
  }

  // ---- Single Delegated Event Listeners ----
  document.addEventListener('click', async (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;

    const curBtn = target.closest('[data-diag-cur]');
    if (curBtn) {
      void toggleCurrency(curBtn.getAttribute('data-diag-cur'));
      return;
    }

    if (target.closest('#ag-diag-update-pill')) {
      openSettingsDrawer();
      renderAll();
      $('ag-diag-drawer-zone')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }

    if (target.closest('#ag-diag-fx-pill')) {
      if (settingsDrawerOpen) closeSettingsDrawer();
      else openSettingsDrawer();
      renderAll();
      return;
    }

    if (target.closest('#ag-diag-refresh-all')) {
      quotaFailStreak = 0;
      nextAutoQuotaRetryAtMs = 0;
      void fetchQuota(true);
      void fetchQuery(ev.shiftKey ? 'hard' : true);
      return;
    }

    if (target.closest('#ag-diag-quota-hide-notice')) {
      quotaNoticeDismissed = true;
      renderAll();
      return;
    }

    if (target.closest('#ag-diag-quota-show-notice')) {
      quotaNoticeDismissed = false;
      renderAll();
      return;
    }

    const copyReportTarget = target.closest('#ag-diag-copy-report, #ag-diag-copy-json');
    if (copyReportTarget) {
      const isJson = copyReportTarget.id === 'ag-diag-copy-json';
      const rangeLbl = queryState.pinnedWindowLabel || queryState.rangePreset || 'all';
      const reportArgs = {
        summary: diagData?.summary,
        quotaResp,
        items: diagData?.items || [],
        currency,
        fxRate: fxState?.rate || 7.25,
        rangeLabel: rangeLbl,
        en: isEn()
      };
      const payloadText = isJson ? buildDiagnosticJsonReport(reportArgs) : buildDiagnosticMarkdownReport(reportArgs);
      try {
        await copyTextToClipboard(payloadText);
        if (isJson) jsonCopiedUntilMs = Date.now() + 1800;
        else reportCopiedUntilMs = Date.now() + 1800;
        renderTopChrome();
        setTimeout(() => renderTopChrome(), 1850);
      } catch {}
      return;
    }

    const copyReqBtn = target.closest('[data-copy-req]');
    if (copyReqBtn) {
      const req = copyReqBtn.getAttribute('data-copy-req') || '';
      const key = copyReqBtn.getAttribute('data-copy-key') || '';
      if (req) {
        try {
          await copyTextToClipboard(req);
          reqCopiedKey = key;
          renderAll();
          setTimeout(() => {
            if (reqCopiedKey === key) {
              reqCopiedKey = '';
              renderAll();
            }
          }, 1500);
        } catch {}
      }
      return;
    }

    const pinRow = target.closest('[data-pin-pool]');
    if (pinRow) {
      activatePinRow(pinRow);
      return;
    }

    if (target.closest('#ag-diag-clear-pin')) {
      queryState.pool = 'all';
      queryState.sinceSec = 0;
      queryState.pinnedWindowLabel = '';
      queryState.pinnedWindowKey = '';
      queryState.page = 1;
      void fetchQuery(false);
      return;
    }

    if (target.closest('#ag-diag-clear-sess')) {
      queryState.sessionId = '';
      queryState.sessionTitle = '';
      queryState.page = 1;
      void fetchQuery(false);
      return;
    }

    if (target.closest('#ag-diag-cur-sess-btn')) {
      const hostCid = currentHostConversationId();
      if (!hostCid) return;
      queryState.sessionId = queryState.sessionId === hostCid ? '' : hostCid;
      queryState.sessionTitle = queryState.sessionId ? (isEn() ? 'Current Chat' : '当前会话') : '';
      queryState.page = 1;
      void fetchQuery(false);
      return;
    }

    if (target.closest('#ag-diag-reset-all') || target.closest('#ag-diag-empty-reset')) {
      resetAllFilters();
      return;
    }

    const kpiBtn = target.closest('[data-kpi-status]');
    if (kpiBtn) {
      const st = kpiBtn.getAttribute('data-kpi-status') || 'all';
      queryState.status = st === 'all' ? 'all' : queryState.status === st ? 'all' : st;
      queryState.page = 1;
      void fetchQuery(false);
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
      void fetchQuery(false);
      return;
    }

    const statusBtn = target.closest('[data-dst]');
    if (statusBtn) {
      const st = statusBtn.getAttribute('data-dst') || 'all';
      if (queryState.status === st) return;
      queryState.status = st;
      queryState.page = 1;
      void fetchQuery(false);
      return;
    }

    if (target.closest('#ag-diag-search-clear')) {
      if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      queryState.search = '';
      queryState.page = 1;
      const searchEl = $('ag-diag-search');
      if (searchEl) {
        searchEl.value = '';
        searchEl.focus();
      }
      void fetchQuery(false);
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
      void fetchQuery(false);
      return;
    }

    const dataRow = target.closest('tr[data-row-key]');
    if (dataRow && !target.closest('button, a, input, select')) {
      const key = dataRow.getAttribute('data-row-key') || '';
      expandedRowKey = expandedRowKey === key ? '' : key;
      renderAll();
      return;
    }

    if (target.closest('#ag-diag-prev-pg')) {
      if (queryState.page > 1) {
        queryState.page -= 1;
        document.querySelector('.diag-req-sec')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        void fetchQuery(false);
      }
      return;
    }

    if (target.closest('#ag-diag-next-pg')) {
      const total = diagData?.pagination?.totalPages || 1;
      if (queryState.page < total) {
        queryState.page += 1;
        document.querySelector('.diag-req-sec')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        void fetchQuery(false);
      }
      return;
    }

    if (target.closest('#ag-diag-page-go')) {
      jumpToPageInput();
      return;
    }

    if (target.closest('#ag-diag-cfg-close')) {
      closeSettingsDrawer();
      renderAll();
      return;
    }

    if (target.closest('#ag-diag-fx-now')) {
      try {
        const res = await apiFetch('/api/fx/refresh', { method: 'POST' });
        if (res.ok) {
          const json = await res.json();
          if (json?.fx) fxState = json.fx;
          renderAll();
        }
      } catch {}
      return;
    }

    if (target.closest('#ag-diag-upd-dismiss')) {
      const curDismissed = updateState.dismissedVersion || diagConfig?.dismissedUpdateVersion || '';
      const nextDismiss = updateState.latestVersion && curDismissed === updateState.latestVersion ? '' : updateState.latestVersion || '';
      try {
        const res = await apiFetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dismissedUpdateVersion: nextDismiss })
        });
        if (res.ok) {
          const json = await res.json();
          if (json?.config) diagConfig = json.config;
          updateState.dismissedVersion = json?.config?.dismissedUpdateVersion ?? nextDismiss;
          renderAll();
        }
      } catch {}
      return;
    }

    if (target.closest('#ag-diag-upd-check')) {
      updateState.checking = true;
      updateState.error = '';
      renderAll();
      try {
        const res = await apiFetch('/api/update/check', { method: 'POST' });
        const json = await res.json();
        applyUpdatePayload(json);
      } catch (err) {
        updateState.error = String(err?.message || err || 'check_failed');
      } finally {
        updateState.checking = false;
        renderAll();
      }
      return;
    }

    if (target.closest('#ag-diag-upd-apply')) {
      updateState.upgrading = true;
      updateState.error = '';
      renderAll();
      let prevPid = 0;
      try {
        const hRes = await apiFetch('/api/health', { method: 'GET' });
        if (hRes.ok) prevPid = Number((await hRes.json())?.pid) || 0;
      } catch {}
      try {
        const res = await apiFetch('/api/update/upgrade', { method: 'POST' });
        const json = await res.json();
        if (json?.status) applyUpdatePayload(json.status);
        if (!json?.ok) {
          updateState.error = String(json?.error || json?.reason || 'upgrade_failed');
        } else if (json?.upgraded) {
          updateState.updateAvailable = false;
          if (json.toVersion) updateState.currentVersion = json.toVersion;
          if (json.hotReloading) {
            updateState.hotReloading = true;
            updateState.upgrading = false;
            renderAll();
            setTimeout(() => pollHotReloadReady(prevPid), 900);
            return;
          }
        }
      } catch (err) {
        updateState.error = String(err?.message || err || 'upgrade_failed');
      } finally {
        updateState.upgrading = false;
        renderAll();
      }
      return;
    }

    if (target.closest('#ag-diag-cfg-save')) {
      const rawFx = ($('ag-diag-cfg-fx')?.value ?? drawerDraft?.fxManualRate ?? '').trim();
      const fxManualRate = rawFx ? Number(rawFx) : null;
      const maxIntervalSec = Number($('ag-diag-cfg-int')?.value || drawerDraft?.maxIntervalSec || 300);
      const minContextTok = Number($('ag-diag-cfg-ctx')?.value || drawerDraft?.minContextTok || 16000);
      const minCacheRate = Number($('ag-diag-cfg-hit')?.value || drawerDraft?.minCacheRate || 50) / 100;
      const maxDropPct = Number($('ag-diag-cfg-drop')?.value || drawerDraft?.maxDropPct || 30) / 100;
      try {
        const res = await apiFetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fxManualRate,
            thresholds: { maxIntervalSec, minContextTok, minCacheRate, maxDropPct }
          })
        });
        if (res.ok) {
          const json = await res.json();
          if (json?.config) diagConfig = json.config;
          if (json?.fx) fxState = json.fx;
        }
        closeSettingsDrawer();
        void fetchQuery(false);
      } catch (err) {
        diagError = String(err?.message || err);
        renderAll();
      }
    }
  });

  document.addEventListener('change', async (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.id === 'ag-diag-project-sel') {
      queryState.project = target.value || 'all';
      queryState.page = 1;
      void fetchQuery(false);
    } else if (target.id === 'ag-diag-model-sel') {
      queryState.model = target.value || 'all';
      queryState.page = 1;
      void fetchQuery(false);
    } else if (target.id === 'ag-diag-src-sel') {
      queryState.source = target.value || 'all';
      queryState.page = 1;
      void fetchQuery(false);
    } else if (target.id === 'ag-diag-sort-sel') {
      queryState.sortBy = target.value || 'time_desc';
      queryState.page = 1;
      void fetchQuery(false);
    } else if (target.id === 'ag-diag-pagesize-sel') {
      const nextSize = Number(target.value);
      if (ALLOWED_PAGE_SIZES.includes(nextSize) && nextSize !== queryState.pageSize) {
        queryState.pageSize = nextSize;
        writeStoredPageSize(nextSize);
        queryState.page = 1;
        void fetchQuery(false);
      }
    } else if (target.id === 'ag-diag-dedupe-cb' && target instanceof HTMLInputElement) {
      queryState.dedupeForks = Boolean(target.checked);
      queryState.page = 1;
      void fetchQuery(false);
    } else if (target.id === 'ag-diag-autoupd-cb' && target instanceof HTMLInputElement) {
      const autoUpdate = Boolean(target.checked);
      diagConfig = { ...diagConfig, autoUpdate };
      updateState.autoUpdate = autoUpdate;
      try {
        const res = await apiFetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoUpdate })
        });
        if (res.ok) {
          const json = await res.json();
          if (json?.config) diagConfig = json.config;
        }
      } catch {}
    }
  });

  document.addEventListener('input', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id === 'ag-diag-search') {
      queryState.search = target.value || '';
      const clearBtn = $('ag-diag-search-clear');
      if (clearBtn) clearBtn.hidden = !queryState.search;
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = null;
        queryState.page = 1;
        void fetchQuery(false);
      }, 160);
      return;
    }
    if (settingsDrawerOpen) {
      if (!drawerDraft) drawerDraft = createDrawerDraftFromConfig();
      if (target.id === 'ag-diag-cfg-fx') drawerDraft.fxManualRate = target.value;
      else if (target.id === 'ag-diag-cfg-int') drawerDraft.maxIntervalSec = target.value;
      else if (target.id === 'ag-diag-cfg-ctx') drawerDraft.minContextTok = target.value;
      else if (target.id === 'ag-diag-cfg-hit') drawerDraft.minCacheRate = target.value;
      else if (target.id === 'ag-diag-cfg-drop') drawerDraft.maxDropPct = target.value;
    }
  });

  document.addEventListener('keydown', (ev) => {
    const target = ev.target;
    if (ev.key === 'Escape' && settingsDrawerOpen) {
      closeSettingsDrawer();
      renderAll();
      return;
    }
    if (target instanceof HTMLElement) {
      const pinRow = target.closest('[data-pin-pool]');
      if (pinRow && (ev.key === 'Enter' || ev.key === ' ')) {
        ev.preventDefault();
        activatePinRow(pinRow);
        return;
      }
    }
    if (target instanceof HTMLInputElement && target.id === 'ag-diag-page-input' && ev.key === 'Enter') {
      ev.preventDefault();
      jumpToPageInput();
    }
  });

  document.addEventListener('focusin', (ev) => {
    const target = ev.target;
    if (target instanceof HTMLInputElement && target.id === 'ag-diag-page-input') {
      try {
        target.select();
      } catch {}
    }
  });

  // Sync host theme & [ EN | 中文 ] language via /api/theme only on focus / visibility / fallback
  async function syncHostThemeAndLang({ force = false } = {}) {
    if (themeSyncInFlight) {
      if (force) pendingForceThemeSync = true;
      return;
    }
    const now = Date.now();
    if (!force && now - lastThemeProbeAt < 1500) return;
    lastThemeProbeAt = now;
    themeSyncInFlight = true;
    try {
      const res = await apiFetch('/api/theme', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          since: force ? 0 : lastThemeSeq,
          force: Boolean(force)
        })
      });
      if (!res.ok) return;
      const t = await res.json();
      if (t && Number(t.seq) > 0) lastThemeSeq = Number(t.seq);
      if (t && !t.unchanged) {
        if (t.hostTheme) applyHostTheme(t.hostTheme);
        if ((t.uiLang === 'en' || t.uiLang === 'zh-CN') && t.uiLang !== lang) {
          lang = t.uiLang;
          renderAll();
        }
      }
    } catch {} finally {
      themeSyncInFlight = false;
      if (pendingForceThemeSync) {
        pendingForceThemeSync = false;
        void syncHostThemeAndLang({ force: true });
      }
    }
  }

  function requestDirectHostTheme() {
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'ag-sidecar-theme-request' }, '*');
        window.parent.postMessage({ type: 'chuanban-diag:request-theme' }, '*');
      } catch {}
    }
  }

  window.addEventListener('message', (ev) => {
    if (window.parent && window.parent !== window && ev.source && ev.source !== window.parent && ev.source !== window) {
      return;
    }
    const data = ev?.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'chuanban-diag:update-status') {
      if (data.payload && typeof data.payload === 'object') {
        applyUpdatePayload(data.payload);
        renderAll();
      }
      return;
    }

    const body = data.payload && typeof data.payload === 'object' ? data.payload : data;
    const isNativeThemeMsg =
      data.type === 'ag-sidecar-theme' ||
      data.type === 'theme-change' ||
      ('cssVariables' in body && ('themeType' in body || 'theme' in body));

    if (data.type === 'chuanban-diag:theme-sync' || isNativeThemeMsg) {
      lastDirectSyncAt = Date.now();
      const explicitMode = inferThemePolarityFromPayload(body) || inferThemePolarityFromPayload(data);
      const hasVars = Boolean(body.vars || body.cssVariables);
      if (hasVars) {
        applyHostTheme(body, explicitMode);
      } else if (explicitMode) {
        suppressThemeTransitionBriefly(220);
        syncHostScheme(explicitMode);
      }
      if ((body.uiLang === 'en' || body.uiLang === 'zh-CN') && body.uiLang !== lang) {
        lang = body.uiLang;
        renderAll();
      }
      if (data.type === 'theme-change' && !hasVars) {
        const receivedAt = Date.now();
        requestDirectHostTheme();
        if (themeRecheckTimer) clearTimeout(themeRecheckTimer);
        themeRecheckTimer = setTimeout(() => {
          themeRecheckTimer = null;
          if (lastDirectSyncAt >= receivedAt) return;
          void syncHostThemeAndLang({ force: true });
        }, 180);
      }
    }
  });

  window.addEventListener('focus', () => void syncHostThemeAndLang({ force: false }));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      requestDirectHostTheme();
      void syncHostThemeAndLang({ force: false });
    }
  });

  requestDirectHostTheme();

  setInterval(() => {
    if (document.hidden) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const groups = quotaResp?.quota?.groups || [];
    const expired = groups.some((g) => (g.buckets || []).some((b) => b?.resetSec > 86400 && b.resetSec <= nowSec));
    if (expired) {
      if (quotaFailStreak < 3 && Date.now() >= nextAutoQuotaRetryAtMs) {
        void fetchQuota(true, { auto: true });
      }
      return;
    }
    if (groups.length > 0) {
      setZoneHtml($('ag-diag-quota-zone'), buildQuotaZoneHtml());
    }
  }, 30000);

  renderAll();
  void (async () => {
    await fetchHealthAndFx();
    const quotaJob = fetchQuota(false);
    await Promise.race([quotaJob, new Promise((r) => setTimeout(r, 1200))]);
    await fetchQuery(false);
  })();
})();
