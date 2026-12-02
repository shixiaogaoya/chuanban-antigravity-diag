(() => {
  'use strict';

  const logic = window.__agDiagLogic;
  const { computeQuotaPace, formatQuotaForecast, shortModelName, calcBarFillPct } = logic;

  const CURRENCY_STORAGE_KEY = 'ag-diag-currency-v1';
  const PAGESIZE_STORAGE_KEY = 'ag-diag-pagesize-v2';
  const ALLOWED_PAGE_SIZES = [20, 50, 100, 200];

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
      .replace(/"/g, '&quot;');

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
    fxManualRate: null,
    fxFallbackRate: 7.25,
    thresholds: { maxIntervalSec: 300, minContextTok: 16000, minCacheRate: 0.5, maxDropPct: 0.3 }
  };
  let updateState = {
    currentVersion: '2.1.0',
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
    releaseUrl: 'https://github.com/shixiaogaoya/chuanban-antigravity-diag/releases',
    autoUpdate: false,
    error: ''
  };

  let quotaResp = { status: 'idle', reason: '', cdpConnected: false, quota: null };
  let quotaLoading = false;
  let diagLoading = false;
  let diagError = '';
  let diagData = null;
  let settingsDrawerOpen = false;
  const poolWindowMap = new Map();

  let fetchSeq = 0;
  let searchTimer = null;
  let lastThemeSeq = 0;
  let themeSyncInFlight = false;
  let pendingForceThemeSync = false;
  let lastThemeProbeAt = 0;
  let lastAppliedHostThemeSig = '';
  let hadCustomFontSans = false;
  let themeRecheckTimer = null;
  let themeSwitchRaf1 = 0;
  let themeSwitchRaf2 = 0;
  let themeSwitchFallbackTimer = 0;
  let directHostSyncActive = false;
  let lastDirectSyncAt = 0;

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

  const isEn = () => lang === 'en';

  // ---- Host Theme Luminance Sync ----
  function syncHostScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #fafafa)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const next = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== next) {
      document.documentElement.dataset.theme = next;
    }
  }
  syncHostScheme();
  new MutationObserver(syncHostScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style']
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

  // ---- Static Chrome Sync ----
  function renderTopChrome() {
    const en = isEn();
    document.documentElement.lang = en ? 'en' : 'zh-CN';
    document.title = en ? 'Quota & Diagnostics' : '额度与诊断';

    $('ag-diag-brand-title').textContent = en ? 'Quota & Request Diagnostics' : '额度与请求诊断';
    $('ag-diag-brand-sub').textContent = en
      ? 'Read-only local SQLite · Quota pace prediction · Cache-drop & compaction cost'
      : '只读扫描本地会话库 · 配额耗尽预测 · 掉缓存与压缩损耗估算';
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

    const busy = quotaLoading || diagLoading;
    const refreshBtn = $('ag-diag-refresh-all');
    refreshBtn.classList.toggle('spinning', busy);
    refreshBtn.setAttribute('aria-label', en ? 'Refresh' : '刷新');
    refreshBtn.title = en
      ? 'Refresh live quotas and request logs (Shift+Click to rebuild SQLite index)'
      : '刷新实时额度与请求明细（Shift+点击强制重扫索引）';

    const updatePill = $('ag-diag-update-pill');
    const hasNewVer = Boolean(updateState.updateAvailable && updateState.latestVersion);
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
      btn.classList.toggle('active', btn.getAttribute('data-diag-cur') === currency);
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
      btn.classList.toggle('active', !queryState.sinceSec && queryState.rangePreset === k);
    });

    const statusLabels = {
      all: en ? 'All' : '全部',
      cache_drop: en ? 'Cache Drop' : '掉缓存',
      compaction: en ? 'Compact' : '压缩',
      post_compaction: en ? 'Rebuild' : '压缩重建'
    };
    document.querySelectorAll('#ag-diag-status-sw .diag-seg-btn').forEach((btn) => {
      const k = btn.getAttribute('data-dst');
      if (statusLabels[k]) btn.textContent = statusLabels[k];
      btn.classList.toggle('active', queryState.status === k);
    });

    const searchEl = $('ag-diag-search');
    if (searchEl) {
      searchEl.placeholder = en ? 'Search session, project, model, or reqId…' : '搜索会话标题、项目、模型或 reqId…';
    }
    const resetBtn = $('ag-diag-reset-all');
    if (resetBtn) resetBtn.textContent = en ? 'Reset' : '重置筛选';
  }

  // ---- Render Builders ----
  function buildQuotaZoneHtml() {
    const en = isEn();
    const groups = quotaResp?.quota?.groups || [];
    const headerHtml =
      `<div class="diag-sec-bar">` +
      `  <div class="diag-sec-left">` +
      `    <h2 class="diag-sec-title">${en ? 'Model Pool Quotas' : '实时模型池额度'}</h2>` +
      `    <span class="diag-sec-sub">${
        en
          ? 'Tick = remaining time % (bar past tick = on track) · click row to filter'
          : '竖线 = 剩余时间比例（彩条过线即够用）· 点击进度条筛选该周期'
      }</span>` +
      `  </div>` +
      `</div>`;

    if (groups.length === 0) {
      let msg;
      if (quotaLoading) {
        msg = en ? 'Reading host quota service via CDP…' : '正在通过本地 CDP 读取宿主实时配额…';
      } else if (quotaResp?.status === 'no_cdp') {
        msg = en
          ? 'Live host quota requires CDP (relaunch Antigravity with DevToolsActivePort enabled). Local request diagnostics below work normally.'
          : '未检测到 DevToolsActivePort，暂无法读取实时模型配额；下方本地请求诊断与计价完全正常（如需实时配额，请使用带 CDP 端口启动客户端）。';
      } else if (quotaResp?.status === 'unavailable') {
        msg = en
          ? 'Host quota service unavailable right now. Local request diagnostics below remain active.'
          : '宿主内部额度接口暂未就绪，下方本地请求诊断与计价不受影响。';
      } else {
        msg = en ? 'Waiting for quota sync…' : '等待同步实时额度…';
      }
      return `${headerHtml}<div class="diag-card"><div class="diag-muted-note">${esc(msg)}</div></div>`;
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
          const winStartSec = b.resetSec ? b.resetSec - winSec : 0;
          const pinKey = `${g.poolKey}:${b.window}`;
          const isPinned = !locked && queryState.pinnedWindowKey === pinKey;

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
            !locked && winStartSec > 0
              ? `data-pin-pool="${esc(g.poolKey)}" data-pin-since="${winStartSec}" data-pin-key="${esc(pinKey)}" data-pin-lbl="${esc(`${poolTitle} · ${label}`)}"`
              : '';
          const pinChip =
            !locked && winStartSec > 0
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

        const bar5hHtml = renderBar(b5h, en ? '5h Limit' : '5h 限额', 5 * 3600, false);
        const barWkHtml = renderBar(bWk, en ? 'Weekly Limit' : '周限额', 7 * 86400, true);

        return (
          `<div class="diag-card diag-q-card">` +
          `  <div class="diag-q-head">` +
          `    <div class="diag-q-title-wrap">` +
          `      <span class="diag-pool-dot" data-pool="${esc(g.poolKey)}"></span>` +
          `      <span class="diag-q-name">${esc(poolTitle)}</span>` +
          `    </div>` +
          callsChip +
          `  </div>` +
          `  <div class="diag-q-budget-bar" title="${esc(budgetTitle)}">${budgetHtml}</div>` +
          bar5hHtml +
          (bar5hHtml && barWkHtml ? `<div class="diag-q-sep"></div>` : '') +
          barWkHtml +
          `</div>`
        );
      })
      .join('');

    return `${headerHtml}<div class="diag-q-grid">${cardsHtml}</div>`;
  }

  function buildSettingsDrawerHtml() {
    if (!settingsDrawerOpen) return '';
    const en = isEn();
    const th = diagConfig?.thresholds || {};
    const manualVal = diagConfig?.fxManualRate ? String(diagConfig.fxManualRate) : '';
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
    const verLabel = `v${updateState.currentVersion || '2.1.0'}`;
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
      `    <input id="ag-diag-cfg-fx" class="diag-input diag-num" type="number" step="0.01" min="1" max="30" placeholder="${rateNow}" value="${esc(manualVal)}" />` +
      `    <button type="button" id="ag-diag-fx-now" class="diag-btn">${en ? 'Fetch Live' : '立即更新汇率'}</button>` +
      `    <span class="diag-drawer-fx-note diag-num">${esc(fxModeHint)}</span>` +
      `  </div>` +
      `  <div class="diag-drawer-th-grid">` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Short-Interval Cap (s)' : '短间隔上限 (秒)'}</span>` +
      `      <input id="ag-diag-cfg-int" class="diag-input diag-num" type="number" min="30" max="3600" value="${Number(th.maxIntervalSec || 300)}" />` +
      `    </label>` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Min Context (tokens)' : '最小上下文 (tokens)'}</span>` +
      `      <input id="ag-diag-cfg-ctx" class="diag-input diag-num" type="number" min="1000" max="500000" step="1000" value="${Number(th.minContextTok || 16000)}" />` +
      `    </label>` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Low Cache Hit (%)' : '低命中红线 (%)'}</span>` +
      `      <input id="ag-diag-cfg-hit" class="diag-input diag-num" type="number" min="5" max="95" value="${Math.round(Number(th.minCacheRate ?? 0.5) * 100)}" />` +
      `    </label>` +
      `    <label class="diag-field">` +
      `      <span>${en ? 'Sudden Drop (%)' : '骤降幅度 (%)'}</span>` +
      `      <input id="ag-diag-cfg-drop" class="diag-input diag-num" type="number" min="5" max="95" value="${Math.round(Number(th.maxDropPct ?? 0.3) * 100)}" />` +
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
      (updateState.updateAvailable && updateState.releaseUrl
        ? `<a class="diag-btn diag-link-btn" href="${esc(updateState.releaseUrl)}" target="_blank" rel="noopener noreferrer">${en ? 'Notes' : '发行说明'}</a>`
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
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isAllActive ? 'active' : ''}" data-kpi-status="all" title="${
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
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isCompActive ? 'active' : ''}" data-kpi-status="compaction" title="${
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
      `  <button type="button" class="diag-kpi-card diag-kpi-btn ${isDropActive ? 'active' : ''}" data-kpi-status="cache_drop" title="${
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

  function buildTableRowsHtml(items) {
    const en = isEn();
    if (!items || items.length === 0) {
      return `<tr><td colspan="5" class="diag-empty">${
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
        const rowCls = isDrop ? 'diag-row-drop' : isComp ? 'diag-row-comp' : '';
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

        return (
          `<tr class="${rowCls}" title="${esc(`#${it.stepIdx} · ${it.model} · ${fmtTimeShort(it.ts)} · ${fmtCost(it.costUsd, { mode: 'exact' })}`)}">` +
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
          `  </td>` +
          `  <td class="diag-ta-num diag-num diag-td-tok" title="${
            en
              ? `Ctx ${fmtCompact(it.ctxTok)} · Think ${fmtCompact(it.thinkTok)} · Resp ${fmtCompact(it.respTok)}${it.durSec ? ` · ${it.durSec}s` : ''}`
              : `上下文 ${fmtCompact(it.ctxTok)} · 思考 ${fmtCompact(it.thinkTok)} · 正文 ${fmtCompact(it.respTok)}${it.durSec ? ` · 耗时 ${it.durSec}s` : ''}`
          }"><span>${fmtCompact(it.inTok)}</span><span class="diag-tok-sep">/</span><span class="diag-tok-cache">${fmtCompact(it.cacheRead)}</span><span class="diag-tok-sep">/</span><span class="diag-tok-out">${fmtCompact(it.outTok)}</span></td>` +
          `  <td class="diag-ta-num">` +
          `    <div class="diag-num ${isDrop ? 'diag-lowcache' : ''}">${esc(cacheAndDelta)}</div>` +
          (dropSubHtml ? `<div class="diag-waste">${dropSubHtml}</div>` : '') +
          `  </td>` +
          `  <td class="diag-ta-num diag-num" style="font-weight:600;">${esc(fmtCost(it.costUsd, { mode: 'table' }))}</td>` +
          `</tr>`
        );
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
      `  <select id="ag-diag-pagesize-sel" class="diag-select diag-num diag-pagesize-sel">` +
      ALLOWED_PAGE_SIZES.map(
        (n) => `<option value="${n}" ${curPageSize === n ? 'selected' : ''}>${en ? `${n}` : `${n} 条`}</option>`
      ).join('') +
      `  </select>` +
      `</div>` +
      `<div class="diag-foot-right">` +
      `  <button type="button" id="ag-diag-prev-pg" class="diag-btn" ${pag.page <= 1 ? 'disabled' : ''}>${en ? 'Prev' : '上一页'}</button>` +
      `  <span>${en ? 'Page' : '第'}</span>` +
      `  <input id="ag-diag-page-input" class="diag-input diag-num diag-page-input" type="number" min="1" max="${pag.totalPages}" value="${pag.page}" />` +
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
    const facets = diagData?.facets || { models: [], pools: [] };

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

    const hasNarrowFilter = Boolean(
      queryState.pinnedWindowLabel ||
        queryState.sessionId ||
        queryState.status !== 'all' ||
        queryState.model !== 'all' ||
        queryState.source !== 'all' ||
        queryState.search
    );
    $('ag-diag-reset-all').hidden = !hasNarrowFilter;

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

  function suppressThemeTransitionBriefly() {
    const root = document.documentElement;
    if (!root) return;
    clearThemeSwitchingClass();
    root.classList.add('diag-theme-switching');
    themeSwitchFallbackTimer = setTimeout(clearThemeSwitchingClass, 60);
    themeSwitchRaf1 = requestAnimationFrame(() => {
      themeSwitchRaf1 = 0;
      themeSwitchRaf2 = requestAnimationFrame(clearThemeSwitchingClass);
    });
  }

  function applyHostTheme(hostTheme) {
    if (!hostTheme || typeof hostTheme !== 'object') return;
    const vars = hostTheme.vars && typeof hostTheme.vars === 'object' ? hostTheme.vars : {};
    const entries = Object.entries(vars)
      .filter(([k, v]) => /^--[a-z0-9-]+$/i.test(k) && v && !/[;{}]/.test(String(v)))
      .sort(([a], [b]) => a.localeCompare(b));
    const expectedBg = String(vars['--background'] || '').trim();
    const docStyle = document.documentElement.style;
    const currentInlineBg = docStyle.getPropertyValue('--background').trim();
    const sig = JSON.stringify([Boolean(hostTheme.isDark), entries]);
    if (sig === lastAppliedHostThemeSig && (!expectedBg || currentInlineBg === expectedBg)) {
      syncHostScheme();
      return;
    }
    const prevScheme = document.documentElement.dataset.theme || '';
    const nextSchemeHint = typeof hostTheme.isDark === 'boolean' ? (hostTheme.isDark ? 'dark' : 'light') : '';
    if ((expectedBg && currentInlineBg !== expectedBg) || (nextSchemeHint && nextSchemeHint !== prevScheme)) {
      suppressThemeTransitionBriefly();
    }
    const legacyEl = document.getElementById('ag-diag-host-theme-fallback');
    if (legacyEl) legacyEl.remove();

    for (const [k, v] of entries) {
      const val = String(v).trim();
      if (docStyle.getPropertyValue(k).trim() !== val) {
        docStyle.setProperty(k, val);
      }
    }
    if (vars['--font-sans']) {
      hadCustomFontSans = true;
    } else if (hadCustomFontSans) {
      docStyle.removeProperty('--font-sans');
      hadCustomFontSans = false;
    }
    lastAppliedHostThemeSig = sig;
    if (!expectedBg && typeof hostTheme.isDark === 'boolean') {
      const next = hostTheme.isDark ? 'dark' : 'light';
      if (document.documentElement.dataset.theme !== next) {
        document.documentElement.dataset.theme = next;
      }
    }
    syncHostScheme();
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

  async function fetchQuota(force = false) {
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
        if (poolWindowMap.size === 0 && next?.quota?.groups?.length && !diagLoading) {
          void fetchQuery(false);
        }
      }
    } catch {} finally {
      quotaLoading = false;
      renderAll();
    }
  }

  async function fetchQuery(force = false) {
    const seq = ++fetchSeq;
    diagLoading = true;
    diagError = '';
    renderAll();
    try {
      const res = await apiFetch('/api/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...queryState,
          poolWindows: buildPoolWindowsParam(),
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
      if (json?.poolWindowStats && typeof json.poolWindowStats === 'object') {
        for (const [winKey, st] of Object.entries(json.poolWindowStats)) {
          poolWindowMap.set(winKey, {
            costUsd: Number(st?.costUsd) || 0,
            calls: Number(st?.calls) || 0
          });
        }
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
    const searchEl = $('ag-diag-search');
    if (searchEl) searchEl.value = '';
    void fetchQuery(false);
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
      settingsDrawerOpen = true;
      renderAll();
      $('ag-diag-drawer-zone')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }

    if (target.closest('#ag-diag-fx-pill')) {
      settingsDrawerOpen = !settingsDrawerOpen;
      renderAll();
      return;
    }

    if (target.closest('#ag-diag-refresh-all')) {
      void fetchQuota(true);
      void fetchQuery(ev.shiftKey ? 'hard' : true);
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
      void fetchQuery(false);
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

    if (target.closest('#ag-diag-reset-all')) {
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
      settingsDrawerOpen = false;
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
      const rawFx = $('ag-diag-cfg-fx')?.value?.trim();
      const fxManualRate = rawFx ? Number(rawFx) : null;
      const maxIntervalSec = Number($('ag-diag-cfg-int')?.value || 300);
      const minContextTok = Number($('ag-diag-cfg-ctx')?.value || 16000);
      const minCacheRate = Number($('ag-diag-cfg-hit')?.value || 50) / 100;
      const maxDropPct = Number($('ag-diag-cfg-drop')?.value || 30) / 100;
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
        settingsDrawerOpen = false;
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
    if (target.id === 'ag-diag-model-sel') {
      queryState.model = target.value || 'all';
      queryState.page = 1;
      void fetchQuery(false);
    } else if (target.id === 'ag-diag-src-sel') {
      queryState.source = target.value || 'all';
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
    }
  });

  document.addEventListener('keydown', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id === 'ag-diag-page-input' && ev.key === 'Enter') {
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

  // Sync host theme, preset, contrast & [ EN | 中文 ] language via cached /api/theme
  async function syncHostThemeAndLang({ force = false } = {}) {
    if (themeSyncInFlight) {
      if (force) pendingForceThemeSync = true;
      return;
    }
    const now = Date.now();
    if (!force && now - lastThemeProbeAt < 250) return;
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

  // Direct host -> iframe same-frame theme sync + fallback HTTP check
  function requestDirectHostTheme() {
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'chuanban-diag:request-theme' }, '*');
      } catch {}
    }
  }

  window.addEventListener('message', (ev) => {
    const data = ev?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'chuanban-diag:update-status' && (ev.source === window.parent || ev.source === window)) {
      if (data.payload && typeof data.payload === 'object') {
        applyUpdatePayload(data.payload);
        renderAll();
      }
      return;
    }
    if (data.type === 'chuanban-diag:theme-sync' && (ev.source === window.parent || ev.source === window)) {
      directHostSyncActive = true;
      lastDirectSyncAt = Date.now();
      const snap = data.payload;
      if (snap && typeof snap === 'object') {
        applyHostTheme(snap);
        if ((snap.uiLang === 'en' || snap.uiLang === 'zh-CN') && snap.uiLang !== lang) {
          lang = snap.uiLang;
          renderAll();
        }
      }
      return;
    }
    if (data.type === 'theme-change') {
      const receivedAt = Date.now();
      suppressThemeTransitionBriefly();
      requestDirectHostTheme();
      if (themeRecheckTimer) clearTimeout(themeRecheckTimer);
      requestAnimationFrame(syncHostScheme);
      themeRecheckTimer = setTimeout(() => {
        themeRecheckTimer = null;
        if (lastDirectSyncAt >= receivedAt) return;
        void syncHostThemeAndLang({ force: true });
      }, 180);
    }
  });

  window.addEventListener('focus', () => void syncHostThemeAndLang({ force: false }));
  document.addEventListener('pointerenter', () => void syncHostThemeAndLang({ force: false }));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      requestDirectHostTheme();
      void syncHostThemeAndLang({ force: false });
    }
  });

  setInterval(() => {
    if (document.hidden) return;
    if (directHostSyncActive && Date.now() - lastDirectSyncAt < 3800) return;
    void syncHostThemeAndLang({ force: false });
  }, 900);

  requestDirectHostTheme();

  setInterval(() => {
    if (document.hidden) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const groups = quotaResp?.quota?.groups || [];
    const expired = groups.some((g) => (g.buckets || []).some((b) => b?.resetSec > 0 && b.resetSec <= nowSec));
    if (expired) {
      void fetchQuota(true);
      return;
    }
    if (groups.length > 0) {
      setZoneHtml($('ag-diag-quota-zone'), buildQuotaZoneHtml());
    }
  }, 30000);

  renderAll();
  void (async () => {
    await fetchHealthAndFx();
    await Promise.all([fetchQuota(false), fetchQuery(false)]);
  })();
})();
