import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const libBase = fs.existsSync(new URL('./lib/quota.mjs', import.meta.url)) ? './lib' : '../lib';
const { buildHostQuotaExpression } = await import(`${libBase}/quota.mjs`);

const ALLOWED_ORIGINS = ['http://127.0.0.1', 'http://localhost', 'https://', 'file://', 'vscode-file://'];

export const HOST_THEME_KEYS = [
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
  '--error',
  '--warning',
  '--success',
  '--sidebar',
  '--content',
  '--font-sans',
  '--vscode-font-family',
  '--editor-font-family'
];

export const HOST_THEME_SNAPSHOT_EXPR = `(() => {
  try {
    const docEl = document.documentElement;
    const body = document.body;
    const bcs = body ? getComputedStyle(body) : null;
    const hcs = docEl ? getComputedStyle(docEl) : null;
    const keys = ${JSON.stringify(HOST_THEME_KEYS)};
    const vars = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = (bcs ? bcs.getPropertyValue(k).trim() : '') || (hcs ? hcs.getPropertyValue(k).trim() : '');
      if (v) vars[k] = v;
    }
    if (!vars['--accent'] && vars['--primary']) vars['--accent'] = vars['--primary'];
    let isDark = null;
    const bgColor = (bcs && bcs.backgroundColor) || (hcs && hcs.backgroundColor) || '';
    const nums = (bgColor.match(/[\\d.]+/g) || []).map(Number);
    const hasAlphaZero = nums.length >= 4 && nums[3] === 0;
    if (nums.length >= 3 && !hasAlphaZero) {
      const scale = bgColor.startsWith('color(') ? 1 : 255;
      const r = nums[0] / scale;
      const g = nums[1] / scale;
      const b = nums[2] / scale;
      isDark = 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5;
    }
    if (isDark === null && docEl) {
      const modeAttr = docEl.getAttribute('data-ag-theme-mode');
      if (modeAttr === 'dark' || modeAttr === 'light') {
        isDark = modeAttr === 'dark';
      }
    }
    if (isDark === null && body && body.classList) {
      isDark =
        body.classList.contains('dark') ||
        body.classList.contains('dark-theme') ||
        body.classList.contains('theme-dark');
    }
    const rawLang = docEl ? docEl.getAttribute('data-ag-lang') || '' : '';
    const uiLang = rawLang === 'en' || rawLang === 'zh-CN' ? rawLang : '';
    return { isDark: Boolean(isDark), uiLang, vars };
  } catch {
    return null;
  }
})()`;

export const HOST_THEME_WATCHER_INSTALL_EXPR = `(() => {
  try {
    const prev = window.__ag_diag_theme_watcher_v1;
    if (prev && typeof prev.stop === 'function') {
      try { prev.stop(); } catch {}
    }
    const WATCH_STYLE_IDS = new Set(['ag-v620-bridge-vars', 'ag-user-theme-vars']);
    const DIAG_IFRAME_SEL = 'iframe[src^="plugin://chuanban-diag--"]';
    const observedStyles = new WeakSet();
    let rafId = 0;
    let tRafFallback = 0;
    let tSettle = 0;
    let forceBroadcast = false;
    let lastSig = '';
    let stopped = false;

    const readSnap = () => ${HOST_THEME_SNAPSHOT_EXPR};

    const isDiagFrameSource = (src) => {
      if (!src) return false;
      try {
        const frames = document.querySelectorAll(DIAG_IFRAME_SEL);
        for (let i = 0; i < frames.length; i++) {
          if (frames[i].contentWindow === src) return true;
        }
      } catch {}
      return false;
    };

    const broadcastToDiagFrames = (snap) => {
      try {
        const frames = document.querySelectorAll(DIAG_IFRAME_SEL);
        for (let i = 0; i < frames.length; i++) {
          const cw = frames[i].contentWindow;
          if (cw) {
            cw.postMessage({ type: 'chuanban-diag:theme-sync', payload: snap }, '*');
          }
        }
      } catch {}
    };

    const pushNow = (force = false) => {
      if (stopped) return;
      const snap = readSnap();
      if (!snap) return;
      const sig = JSON.stringify(snap);
      const changed = sig !== lastSig;
      if (changed) {
        lastSig = sig;
        if (typeof window.__agDiagTheme === 'function') {
          try { window.__agDiagTheme(sig); } catch {}
        }
      }
      if (changed || force) {
        broadcastToDiagFrames(snap);
      }
    };

    const flushPush = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (tRafFallback) {
        clearTimeout(tRafFallback);
        tRafFallback = 0;
      }
      const doForce = forceBroadcast;
      forceBroadcast = false;
      pushNow(doForce);
    };

    const schedulePush = (force = false) => {
      if (stopped) return;
      if (force) forceBroadcast = true;
      if (!rafId && !tRafFallback) {
        rafId = requestAnimationFrame(flushPush);
        tRafFallback = setTimeout(flushPush, 32);
      }
      if (tSettle) clearTimeout(tSettle);
      tSettle = setTimeout(() => {
        tSettle = 0;
        pushNow(false);
      }, 140);
    };

    const onFrameMessage = (ev) => {
      if (stopped) return;
      if (ev?.data?.type === 'chuanban-diag:request-theme' && isDiagFrameSource(ev.source)) {
        schedulePush(true);
      }
    };
    window.addEventListener('message', onFrameMessage);

    const obsStyle = new MutationObserver(() => schedulePush(false));
    const observeBridgeStyleNode = (node) => {
      if (!node || node.nodeType !== 1 || !WATCH_STYLE_IDS.has(node.id)) return;
      if (observedStyles.has(node)) return;
      observedStyles.add(node);
      try {
        obsStyle.observe(node, { childList: true, characterData: true, subtree: true });
      } catch {}
    };

    const obsHtml = new MutationObserver(() => schedulePush(false));
    if (document.documentElement) {
      obsHtml.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [
          'style',
          'class',
          'data-ag-preset',
          'data-ag-dark-preset',
          'data-ag-theme-mode',
          'data-ag-v7-theme',
          'data-ag-v7-mode',
          'data-ag-lang',
          'data-ag-disabled'
        ]
      });
    }

    const obsBody = new MutationObserver(() => schedulePush(false));
    if (document.body) {
      obsBody.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-agy-theme', 'data-agy-font']
      });
    }

    const obsHead = new MutationObserver((muts) => {
      let hit = false;
      for (let i = 0; i < muts.length; i++) {
        const added = muts[i].addedNodes;
        for (let j = 0; j < added.length; j++) {
          const n = added[j];
          if (n && n.nodeType === 1 && WATCH_STYLE_IDS.has(n.id)) {
            observeBridgeStyleNode(n);
            hit = true;
          }
        }
        const removed = muts[i].removedNodes;
        for (let j = 0; j < removed.length; j++) {
          const n = removed[j];
          if (n && n.nodeType === 1 && WATCH_STYLE_IDS.has(n.id)) {
            hit = true;
          }
        }
      }
      if (hit) schedulePush(false);
    });
    if (document.head) {
      obsHead.observe(document.head, { childList: true });
      for (const id of WATCH_STYLE_IDS) {
        observeBridgeStyleNode(document.getElementById(id));
      }
    }

    window.__ag_diag_theme_watcher_v1 = {
      stop() {
        stopped = true;
        if (rafId) cancelAnimationFrame(rafId);
        if (tRafFallback) clearTimeout(tRafFallback);
        if (tSettle) clearTimeout(tSettle);
        window.removeEventListener('message', onFrameMessage);
        obsHtml.disconnect();
        obsBody.disconnect();
        obsHead.disconnect();
        obsStyle.disconnect();
      }
    };

    pushNow(true);
  } catch {}
})()`;

export const HOST_APPEARANCE_ROW_INSTALL_EXPR = `(() => {
  try {
    const prev = window.__ag_diag_appearance_row_v1;
    if (prev && typeof prev.stop === 'function') {
      try { prev.stop(); } catch {}
    }

    const STYLE_ID = 'ag-diag-host-upd-style';
    const ROW_ATTR = 'data-ag-diag-update-row';
    const DRAWER_ATTR = 'data-ag-diag-update-drawer';
    const DIAG_IFRAME_SEL = 'iframe[src^="plugin://chuanban-diag--"]';

    const pendingMap = (window.__ag_diag_host_rpc_pending_v1 = window.__ag_diag_host_rpc_pending_v1 || new Map());
    if (!window.__ag_on_diag_rpc || !window.__ag_on_diag_rpc.__agDiagMux) {
      const prevHandler = typeof window.__ag_on_diag_rpc === 'function' ? window.__ag_on_diag_rpc : null;
      const mux = function (reqId, reply) {
        const entry = pendingMap.get(String(reqId || ''));
        if (entry) {
          pendingMap.delete(String(reqId || ''));
          clearTimeout(entry.timer);
          if (reply && reply.ok) entry.resolve(reply.data);
          else entry.reject(new Error(reply?.error || 'diag_rpc_failed'));
          return;
        }
        if (prevHandler) {
          try { prevHandler(reqId, reply); } catch {}
        }
      };
      mux.__agDiagMux = true;
      window.__ag_on_diag_rpc = mux;
    }

    const callDiagRpc = (method, params = {}, timeoutMs = 20000) =>
      new Promise((resolve, reject) => {
        if (typeof window.__agDiagRpc !== 'function') {
          reject(new Error('diag_rpc_unavailable'));
          return;
        }
        const reqId = 'host_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        const timer = setTimeout(() => {
          pendingMap.delete(reqId);
          reject(new Error('diag_rpc_timeout'));
        }, timeoutMs);
        pendingMap.set(reqId, { resolve, reject, timer });
        try {
          window.__agDiagRpc(JSON.stringify({ reqId, method, params }));
        } catch (err) {
          clearTimeout(timer);
          pendingMap.delete(reqId);
          reject(err);
        }
      });

    if (!document.getElementById(STYLE_ID) && document.head) {
      const stEl = document.createElement('style');
      stEl.id = STYLE_ID;
      stEl.textContent = [
        '@keyframes ag-diag-host-spin { to { transform: rotate(360deg); } }',
        '.ag-diag-host-spin { animation: ag-diag-host-spin 0.8s linear infinite; display: inline-block; flex-shrink: 0; vertical-align: -1px; }',
        ':where([data-ag-diag-update-row="1"]) { border-top: 1px solid color-mix(in srgb, var(--border, rgba(128,128,128,0.22)) 65%, transparent); }',
        ':where([data-ag-diag-update-row="1"] .ag-patch-update-btn) { display: inline-flex; align-items: center; gap: 5px; }',
        ':where([data-ag-diag-update-row="1"]:not(.styled-by-patch)) .ag-patch-update-label { font-size: 13px; font-weight: 500; color: var(--foreground, #fafafa); }',
        ':where([data-ag-diag-update-row="1"] .ag-patch-ver-badge) { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }',
        ':where([data-ag-diag-update-row="1"] .ag-patch-update-btn) { font-size: 12px; padding: 4px 10px; border-radius: 7px; border: 1px solid var(--border, rgba(128,128,128,0.28)); background: transparent; color: var(--foreground, inherit); cursor: pointer; }',
        ':where([data-ag-diag-update-row="1"] .ag-patch-update-btn--primary) { background: var(--primary, #2F71E3); border-color: var(--primary, #2F71E3); color: var(--primary-foreground, #fff); }'
      ].join('\\n');
      document.head.appendChild(stEl);
    }

    const SPIN_SVG =
      '<svg class="ag-diag-host-spin" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/></svg>';

    let stopped = false;
    let currentStatus = null;
    let changelogOpen = false;
    let checkTimer = 0;
    let activeCard = null;
    let cardObserver = null;

    const isEn = () => document.documentElement?.getAttribute('data-ag-lang') === 'en';

    const fmtChecked = (iso, en) => {
      if (!iso) return en ? 'Not checked yet' : '尚未检查';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return en ? 'Not checked yet' : '尚未检查';
      const d = new Date(ms);
      const p = (n) => String(n).padStart(2, '0');
      const stamp = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
      return (en ? 'Last checked: ' : '上次检查: ') + stamp;
    };

    const fmtBytes = (bytes) => {
      const n = Number(bytes) || 0;
      if (!n) return '';
      if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
      return Math.max(1, Math.round(n / 1024)) + ' KB';
    };

    const forwardToDiagFrames = (st) => {
      try {
        const frames = document.querySelectorAll(DIAG_IFRAME_SEL);
        for (let i = 0; i < frames.length; i++) {
          const cw = frames[i].contentWindow;
          if (cw) cw.postMessage({ type: 'chuanban-diag:update-status', payload: st }, '*');
        }
      } catch {}
    };

    const findAnchorOnSettingsCard = () => {
      const patchRow = document.querySelector('[data-ag-patch-update-row="1"]');
      if (patchRow && patchRow.parentElement) {
        const card = patchRow.parentElement;
        const patchDrawer = card.querySelector('[data-ag-patch-update-drawer="1"]');
        const baseCls = String(patchRow.className || '').replace(/\\bag-patch-update-row--stacked\\b/g, '').trim() ||
          'py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center';
        return { card, afterEl: patchDrawer || patchRow, baseCls };
      }
      const modal = document.querySelector('.settings-modal-container, [role="dialog"]');
      if (!modal) return null;
      const langRow = modal.querySelector('[data-ag-lang-row="1"], [data-ag-sys-follow-row="1"]');
      if (langRow && langRow.parentElement) {
        return {
          card: langRow.parentElement,
          afterEl: langRow.parentElement.lastElementChild,
          baseCls: String(langRow.className || 'py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center')
        };
      }
      const grp = modal.querySelector('[data-ag-theme-toggle-group="1"]');
      if (grp) {
        let row = grp.parentElement;
        while (row && row.parentElement && row.parentElement !== modal && !row.parentElement.className?.includes('rounded')) {
          row = row.parentElement;
        }
        if (row && row.parentElement) {
          return {
            card: row.parentElement,
            afterEl: row.parentElement.lastElementChild,
            baseCls: 'py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center'
          };
        }
      }
      return null;
    };

    const triggerCheck = async () => {
      if (currentStatus?.checking || currentStatus?.upgrading) return;
      currentStatus = { ...(currentStatus || {}), checking: true, error: '' };
      renderAppearanceRow();
      try {
        const next = await callDiagRpc('checkUpdate', {}, 20000);
        if (next && typeof next === 'object') {
          currentStatus = { ...next, checking: false, upgrading: false };
          forwardToDiagFrames(currentStatus);
        }
      } catch (err) {
        currentStatus = { ...(currentStatus || {}), checking: false, error: err?.message || String(err) };
      }
      renderAppearanceRow();
    };

    const triggerUpgrade = async () => {
      if (currentStatus?.checking || currentStatus?.upgrading) return;
      currentStatus = { ...(currentStatus || {}), upgrading: true, error: '' };
      renderAppearanceRow();
      try {
        const res = await callDiagRpc('performUpgrade', {}, 60000);
        if (res?.status && typeof res.status === 'object') {
          currentStatus = { ...res.status, upgrading: false, checking: false };
        } else {
          currentStatus = { ...(currentStatus || {}), upgrading: false, checking: false };
        }
        if (res && !res.ok) {
          currentStatus.error = res.error || res.reason || 'upgrade_failed';
        } else if (res?.upgraded && res.toVersion) {
          currentStatus.currentVersion = res.toVersion;
          currentStatus.updateAvailable = false;
        }
        forwardToDiagFrames(currentStatus);
      } catch (err) {
        currentStatus = { ...(currentStatus || {}), upgrading: false, error: err?.message || String(err) };
      }
      renderAppearanceRow();
    };

    const renderAppearanceRow = () => {
      if (stopped) return;
      const found = findAnchorOnSettingsCard();
      if (!found || !found.card) {
        if (cardObserver) {
          cardObserver.disconnect();
          cardObserver = null;
          activeCard = null;
        }
        return;
      }
      const { card, afterEl, baseCls } = found;
      if (activeCard !== card) {
        if (cardObserver) cardObserver.disconnect();
        activeCard = card;
        cardObserver = new MutationObserver(scheduleSync);
        cardObserver.observe(card, { childList: true });
      }
      if (!currentStatus) {
        callDiagRpc('getUpdateStatus', {}, 5000)
          .then((st) => {
            if (st && typeof st === 'object') {
              currentStatus = st;
              renderAppearanceRow();
            }
          })
          .catch(() => {});
      }

      let row = card.querySelector('[' + ROW_ATTR + '="1"]');
      let drawer = card.querySelector('[' + DRAWER_ATTR + '="1"]');
      if (!row) {
        row = document.createElement('div');
        row.setAttribute(ROW_ATTR, '1');
        row.setAttribute('data-ag-plugin-ui', '1');
        row.setAttribute('data-ag-no-i18n', '1');
      }
      if (!drawer) {
        drawer = document.createElement('div');
        drawer.setAttribute(DRAWER_ATTR, '1');
        drawer.setAttribute('data-ag-plugin-ui', '1');
        drawer.setAttribute('data-ag-no-i18n', '1');
      }

      if (afterEl && afterEl.parentElement === card) {
        if (afterEl.nextSibling !== row) card.insertBefore(row, afterEl.nextSibling);
      } else if (row.parentElement !== card) {
        card.appendChild(row);
      }
      if (drawer.parentElement !== card || row.nextSibling !== drawer) {
        card.insertBefore(drawer, row.nextSibling);
      }

      const st = currentStatus || { currentVersion: '2.1.0', latestVersion: '', updateAvailable: false, checkedAt: null, changelog: [] };
      const en = isEn();
      const curVer = String(st.currentVersion || '2.1.0').replace(/^v/i, '');
      const latVer = String(st.latestVersion || curVer).replace(/^v/i, '');
      const hasActiveUpdate = Boolean(st.updateAvailable && st.latestVersion && !st.incompatibleNode);
      const clItems = Array.isArray(st.changelog) ? st.changelog : [];
      const hasChangelog = clItems.length > 0;

      const sig = JSON.stringify({
        en,
        curVer,
        latVer,
        avail: hasActiveUpdate,
        incompat: Boolean(st.incompatibleNode),
        chk: Boolean(st.checking),
        upg: Boolean(st.upgrading),
        err: st.error || '',
        cat: st.checkedAt || '',
        clLen: clItems.length,
        open: changelogOpen
      });
      if (row.getAttribute('data-ag-diag-update-sig') === sig) return;
      row.setAttribute('data-ag-diag-update-sig', sig);

      row.className = hasActiveUpdate ? baseCls + ' ag-patch-update-row--stacked' : baseCls;
      row.innerHTML = '';
      drawer.innerHTML = '';
      drawer.hidden = !(hasActiveUpdate && hasChangelog && changelogOpen);

      const titleText = en ? 'Quota & Diagnostics' : '额度与诊断插件';
      const busy = Boolean(st.checking || st.upgrading);

      const makeCheckBtn = (ghost) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ag-patch-update-btn' + (ghost ? ' ag-patch-update-btn--ghost' : '');
        btn.disabled = busy;
        btn.innerHTML = st.checking
          ? SPIN_SVG + '<span>' + (en ? 'Checking…' : '检查中…') + '</span>'
          : '<span>' + (en ? 'Check Update' : '检查更新') + '</span>';
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void triggerCheck();
        });
        return btn;
      };

      if (hasActiveUpdate) {
        const head = document.createElement('div');
        head.className = 'ag-patch-update-head';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'ag-patch-update-title-wrap';
        const lbl = document.createElement('span');
        lbl.className = 'ag-patch-update-label';
        lbl.textContent = titleText;
        const badge = document.createElement('span');
        badge.className = 'ag-patch-ver-badge is-available';
        badge.textContent = 'v' + curVer + ' → v' + latVer;
        titleWrap.appendChild(lbl);
        titleWrap.appendChild(badge);
        head.appendChild(titleWrap);

        const desc = document.createElement('div');
        desc.className = 'ag-patch-update-desc';
        const parts = [];
        const sz = fmtBytes(st.bundleBytes);
        if (sz) parts.push(sz);
        parts.push('GitHub Releases');
        parts.push(en ? 'No client restart needed' : '支持免重启热更新');
        desc.textContent = parts.join(' · ');

        const actions = document.createElement('div');
        actions.className = 'ag-patch-update-actions';

        const upgBtn = document.createElement('button');
        upgBtn.type = 'button';
        upgBtn.className = 'ag-patch-update-btn ag-patch-update-btn--primary';
        upgBtn.disabled = busy;
        upgBtn.innerHTML = st.upgrading
          ? SPIN_SVG + '<span>' + (en ? 'Updating…' : '更新中…') + '</span>'
          : '<span>' + (en ? 'Hot Update' : '立即热更新') + '</span>';
        upgBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void triggerUpgrade();
        });
        actions.appendChild(upgBtn);

        if (hasChangelog) {
          const clBtn = document.createElement('button');
          clBtn.type = 'button';
          clBtn.className = 'ag-patch-update-btn';
          clBtn.textContent = changelogOpen ? (en ? 'Hide Notes' : '收起日志') : en ? 'Changelog' : '更新日志';
          clBtn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            changelogOpen = !changelogOpen;
            row.removeAttribute('data-ag-diag-update-sig');
            renderAppearanceRow();
          });
          actions.appendChild(clBtn);
        }

        if (st.releaseUrl) {
          const relBtn = document.createElement('button');
          relBtn.type = 'button';
          relBtn.className = 'ag-patch-update-btn';
          relBtn.textContent = en ? 'Release Page' : '发行说明';
          relBtn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            try { window.open(st.releaseUrl, '_blank', 'noopener,noreferrer'); } catch {}
          });
          actions.appendChild(relBtn);
        }

        actions.appendChild(makeCheckBtn(true));
        row.appendChild(head);
        row.appendChild(desc);
        row.appendChild(actions);

        if (st.error) {
          const errLine = document.createElement('div');
          errLine.className = 'ag-patch-update-error';
          errLine.textContent = (en ? 'Update failed: ' : '更新失败: ') + st.error;
          row.appendChild(errLine);
        }

        if (hasChangelog && changelogOpen) {
          drawer.hidden = false;
          const ul = document.createElement('ul');
          ul.className = 'ag-patch-update-cl-list';
          for (const item of clItems.slice(0, 6)) {
            const li = document.createElement('li');
            li.textContent = item;
            ul.appendChild(li);
          }
          drawer.appendChild(ul);
        }
      } else {
        const leftCol = document.createElement('div');
        leftCol.className = 'ag-patch-update-left flex-1 flex flex-col gap-0.5';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'ag-patch-update-title-wrap';
        const lbl = document.createElement('span');
        lbl.className = 'ag-patch-update-label';
        lbl.textContent = titleText;
        const badge = document.createElement('span');
        badge.className = 'ag-patch-ver-badge ' + (st.incompatibleNode ? 'is-ignored' : 'is-ok');
        badge.textContent = st.incompatibleNode
          ? 'v' + curVer + ' → v' + latVer + (en ? ' · Node too old' : ' · 需升级 Node')
          : 'v' + curVer + ' · ' + (en ? 'Up to date' : '已是最新');
        titleWrap.appendChild(lbl);
        titleWrap.appendChild(badge);
        leftCol.appendChild(titleWrap);

        const desc = document.createElement('div');
        desc.className = 'ag-patch-update-desc';
        desc.textContent = st.checking
          ? en ? 'Checking GitHub Releases…' : '正在检查 GitHub Releases…'
          : st.incompatibleNode
            ? (en ? 'Requires Node >= ' : '需 Node >= ') + (st.minNodeVersion || '22.13.0')
            : fmtChecked(st.checkedAt, en);
        leftCol.appendChild(desc);

        if (st.error) {
          const errLine = document.createElement('div');
          errLine.className = 'ag-patch-update-error';
          errLine.textContent = (en ? 'Check failed: ' : '检查失败: ') + st.error;
          leftCol.appendChild(errLine);
        }

        const rightCol = document.createElement('div');
        rightCol.className = 'ag-patch-update-right shrink-0 flex items-center gap-1.5';
        rightCol.appendChild(makeCheckBtn(false));

        row.appendChild(leftCol);
        row.appendChild(rightCol);
      }
    };

    const scheduleSync = () => {
      if (stopped) return;
      if (checkTimer) clearTimeout(checkTimer);
      requestAnimationFrame(renderAppearanceRow);
      checkTimer = setTimeout(() => {
        checkTimer = 0;
        renderAppearanceRow();
      }, 90);
    };

    const onClickSync = () => {
      if (stopped) return;
      if (activeCard || document.querySelector('.settings-modal-container, [role="dialog"]')) {
        scheduleSync();
        return;
      }
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer = setTimeout(() => {
        checkTimer = 0;
        if (document.querySelector('.settings-modal-container, [role="dialog"]')) {
          renderAppearanceRow();
        }
      }, 120);
    };

    const onKeyDown = (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === ',') scheduleSync();
    };

    const bodyObs = new MutationObserver(scheduleSync);
    if (document.body) {
      bodyObs.observe(document.body, { childList: true });
    }
    document.addEventListener('click', onClickSync, true);
    document.addEventListener('keydown', onKeyDown, true);

    window.__ag_diag_on_update_status = (st) => {
      if (!st || typeof st !== 'object') return;
      currentStatus = { ...(currentStatus || {}), ...st };
      forwardToDiagFrames(currentStatus);
      renderAppearanceRow();
    };

    window.__ag_diag_appearance_row_v1 = {
      refresh: renderAppearanceRow,
      stop() {
        stopped = true;
        if (checkTimer) clearTimeout(checkTimer);
        bodyObs.disconnect();
        if (cardObserver) cardObserver.disconnect();
        document.removeEventListener('click', onClickSync, true);
        document.removeEventListener('keydown', onKeyDown, true);
        document.querySelectorAll('[' + ROW_ATTR + '="1"], [' + DRAWER_ATTR + '="1"]').forEach((el) => el.remove());
        const stEl = document.getElementById(STYLE_ID);
        if (stEl) stEl.remove();
        window.__ag_diag_on_update_status = null;
      }
    };

    scheduleSync();
    callDiagRpc('getUpdateStatus', {}, 5000)
      .then((st) => {
        if (st && typeof st === 'object') window.__ag_diag_on_update_status(st);
      })
      .catch(() => {});
  } catch {}
})()`;

const HOST_PROBE_EXPRESSION = `(function(){
  try {
    var loc = window.location;
    if (loc && loc.protocol === 'vscode-file:') return 'host';
    if (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') return 'host';
    if (
      window.electronNative &&
      ((typeof window.electronNative.setTitleBarOverlay === 'function' &&
        window.nativeStorage &&
        typeof window.nativeStorage.getItems === 'function') ||
        (typeof window.electronNative.getZoomLevel === 'function' &&
          window.electronNative.wcvBrowser &&
          typeof window.electronNative.wcvBrowser.setThemeColor === 'function'))
    ) return 'host';
    if (
      typeof document !== 'undefined' &&
      typeof document.querySelector === 'function' &&
      document.querySelector('link[href*="/jetbox.css"], body[data-agy-theme], body[data-newux-theme], [id="antigravity.agentSidePanelInputBox"]')
    ) return 'host';
    if (
      typeof document === 'undefined' ||
      !document.documentElement ||
      document.readyState === 'loading' ||
      (loc && (loc.protocol === 'chrome-error:' || loc.protocol === 'about:' || loc.protocol === 'data:'))
    ) {
      return 'pending';
    }
    return 'non_host';
  } catch (e) {
    return 'pending';
  }
})()`;

function getPortFileCandidates() {
  const home = os.homedir();
  const candidates = [];
  for (const isInsiders of [false, true]) {
    const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
    if (process.platform === 'darwin') {
      candidates.push(path.join(home, 'Library', 'Application Support', appDirName, 'DevToolsActivePort'));
    } else if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      candidates.push(path.join(appData, appDirName, 'DevToolsActivePort'));
    } else {
      const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
      candidates.push(path.join(xdg, appDirName, 'DevToolsActivePort'));
    }
  }
  return candidates;
}

function readPortFromFile(portFile) {
  try {
    if (!fs.existsSync(portFile)) return null;
    const raw = fs.readFileSync(portFile, 'utf8').trim();
    const lines = raw.split(/\r?\n/);
    const port = parseInt(lines[0], 10);
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function fetchJsonList(port) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: 500 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        done([]);
        return;
      }
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          done(Array.isArray(parsed) ? parsed : []);
        } catch {
          done([]);
        }
      });
      res.on('error', () => done([]));
    });
    req.on('error', () => done([]));
    req.on('timeout', () => {
      req.destroy();
      done([]);
    });
  });
}

function isAllowedTarget(t) {
  if (!t || typeof t !== 'object') return false;
  if (t.type !== 'page') return false;
  const url = String(t.url || '');
  if (!url || url.startsWith('devtools://')) return false;
  if (String(t.title || '').includes('Launchpad')) return false;
  if (!t.webSocketDebuggerUrl) return false;
  return ALLOWED_ORIGINS.some((prefix) => url.startsWith(prefix));
}

export class CdpDiagBridge {
  constructor({ onRpc, onLog } = {}) {
    this.onRpc = onRpc;
    this.onLog = typeof onLog === 'function' ? onLog : () => {};
    this.sessions = new Map();
    this.skippedTargets = new Map();
    this.pollTimer = null;
    this.stopped = false;
    this.polling = false;
    this.latestHostTheme = null;
    this.latestHostUiLang = '';
    this.hostThemeSig = '';
    this.hostThemeSeq = 0;
  }

  applyHostThemeSnapshot(snap) {
    if (!snap || typeof snap !== 'object' || !snap.vars || typeof snap.vars !== 'object') {
      return false;
    }
    const cleanVars = {};
    for (const k of Object.keys(snap.vars).sort()) {
      if (!/^--[a-z0-9-]+$/i.test(k)) continue;
      const v = String(snap.vars[k] ?? '').trim();
      if (!v || /[;{}]/.test(v)) continue;
      cleanVars[k] = v;
    }
    const isDark = Boolean(snap.isDark);
    const uiLang = snap.uiLang === 'en' || snap.uiLang === 'zh-CN' ? snap.uiLang : '';
    const sig = JSON.stringify({ isDark, uiLang, vars: cleanVars });
    if (sig === this.hostThemeSig) {
      return false;
    }
    this.hostThemeSig = sig;
    this.latestHostTheme = { isDark, vars: cleanVars };
    this.latestHostUiLang = uiLang;
    this.hostThemeSeq += 1;
    return true;
  }

  getCachedHostTheme() {
    return {
      seq: this.hostThemeSeq,
      hostTheme: this.latestHostTheme,
      uiLang: this.latestHostUiLang
    };
  }

  getConnectedCount() {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.hostConfirmed && s.ws?.readyState === WebSocket.OPEN) count += 1;
    }
    return count;
  }

  start(intervalMs = 2500) {
    this.stopped = false;
    void this.pollOnce();
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref();
    }
  }

  stop() {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const s of this.sessions.values()) {
      try {
        s.ws?.close();
      } catch {}
    }
    this.sessions.clear();
  }

  async pollOnce() {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      const ports = new Set();
      for (const pf of getPortFileCandidates()) {
        const p = readPortFromFile(pf);
        if (p) ports.add(p);
      }

      const activeIds = new Set();
      const now = Date.now();

      for (const port of ports) {
        const targets = await fetchJsonList(port);
        for (const t of targets) {
          if (!isAllowedTarget(t)) continue;
          const id = String(t.id || '').trim();
          if (!id) continue;
          activeIds.add(id);

          const skipUntil = this.skippedTargets.get(id);
          if (skipUntil && now < skipUntil) continue;
          if (this.sessions.has(id)) continue;

          await this.attachTarget(t);
        }
      }

      for (const [id, s] of this.sessions.entries()) {
        if (!activeIds.has(id)) {
          try {
            s.ws?.close();
          } catch {}
          this.sessions.delete(id);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  attachTarget(target) {
    return new Promise((resolve) => {
      const wsUrl = String(target.webSocketDebuggerUrl || '');
      if (!wsUrl) {
        resolve(false);
        return;
      }

      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };

      const ws = new WebSocket(wsUrl);
      let nextCmdId = 1;
      const pending = new Map();
      const send = (method, params = {}, timeoutMs = 5000) =>
        new Promise((res) => {
          if (ws.readyState !== WebSocket.OPEN) {
            res(null);
            return;
          }
          const id = nextCmdId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            res(null);
          }, timeoutMs);
          pending.set(id, (msg) => {
            clearTimeout(timer);
            res(msg);
          });
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch {
            clearTimeout(timer);
            pending.delete(id);
            res(null);
          }
        });
      const session = {
        id: target.id,
        ws,
        hostConfirmed: false,
        send
      };
      this.sessions.set(target.id, session);

      const detachNonHost = (backoffMs = 15000) => {
        this.skippedTargets.set(target.id, Date.now() + backoffMs);
        if (this.sessions.get(target.id) === session) {
          this.sessions.delete(target.id);
        }
        try {
          ws.close();
        } catch {}
        finish(false);
      };

      const timer = setTimeout(() => {
        if (!session.hostConfirmed) {
          detachNonHost(5000);
        }
      }, 6000);

      ws.addEventListener('open', async () => {
        if (this.stopped || ws.readyState !== WebSocket.OPEN) {
          clearTimeout(timer);
          detachNonHost(1000);
          return;
        }
        await send('Runtime.enable');
        const probeRes = await send('Runtime.evaluate', {
          expression: HOST_PROBE_EXPRESSION,
          returnByValue: true
        });
        const kind = probeRes?.result?.result?.value;
        if (kind !== 'host') {
          clearTimeout(timer);
          detachNonHost(kind === 'pending' ? 2000 : 30000);
          return;
        }

        session.hostConfirmed = true;
        clearTimeout(timer);
        await send('Runtime.addBinding', { name: '__agDiagRpc' });
        await send('Runtime.addBinding', { name: '__agDiagTheme' });
        await send('Runtime.evaluate', {
          expression: HOST_THEME_WATCHER_INSTALL_EXPR,
          returnByValue: false
        });
        await send('Runtime.evaluate', {
          expression: HOST_APPEARANCE_ROW_INSTALL_EXPR,
          returnByValue: false
        });
        await send('Runtime.evaluate', {
          expression:
            "window.__ag_diag_bridge_ready = true; try { window.dispatchEvent(new CustomEvent('ag-diag-bridge-ready')); } catch (e) {}",
          returnByValue: false
        });
        this.onLog(`attached host target ${target.id}`);
        finish(true);
      });

      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.id && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          cb(msg);
          return;
        }
        if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agDiagTheme') {
          if (!session.hostConfirmed) return;
          try {
            const snap = JSON.parse(String(msg.params.payload || 'null'));
            this.applyHostThemeSnapshot(snap);
          } catch {}
          return;
        }
        if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agDiagRpc') {
          if (!session.hostConfirmed) return;
          let req = {};
          try {
            req = JSON.parse(String(msg.params.payload || '{}'));
          } catch {}
          const reqId = String(req?.reqId || '');
          const method = String(req?.method || '');
          const params = req?.params || {};
          void (async () => {
            let reply;
            try {
              const data = await this.onRpc(method, params);
              reply = { ok: true, data };
            } catch (err) {
              reply = { ok: false, error: err?.message || String(err) };
            }
            if (ws.readyState !== WebSocket.OPEN) return;
            const jsonStr = JSON.stringify(reply);
            const safeLiteral = JSON.stringify(jsonStr)
              .replace(/\u2028/g, '\\u2028')
              .replace(/\u2029/g, '\\u2029');
            await send('Runtime.evaluate', {
              expression: `if (typeof window.__ag_on_diag_rpc === 'function') { window.__ag_on_diag_rpc(${JSON.stringify(reqId)}, JSON.parse(${safeLiteral})); }`,
              returnByValue: false
            });
          })();
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timer);
        for (const cb of pending.values()) cb(null);
        pending.clear();
        if (this.sessions.get(target.id) === session) {
          this.sessions.delete(target.id);
        }
        finish(false);
      });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        finish(false);
      });
    });
  }

  getFirstHostSession() {
    for (const s of this.sessions.values()) {
      if (s.hostConfirmed && s.ws?.readyState === WebSocket.OPEN && typeof s.send === 'function') {
        return s;
      }
    }
    return null;
  }

  async fetchHostQuota({ force = false, timeoutMs = 8000 } = {}) {
    let session = this.getFirstHostSession();
    if (!session) {
      await this.pollOnce();
      session = this.getFirstHostSession();
    }
    if (!session) {
      return { ok: false, reason: 'no_cdp_target' };
    }
    try {
      const resp = await session.send(
        'Runtime.evaluate',
        {
          expression: buildHostQuotaExpression(Boolean(force)),
          awaitPromise: true,
          returnByValue: true
        },
        timeoutMs
      );
      if (!resp) {
        return { ok: false, reason: 'eval_timeout' };
      }
      if (resp.result?.exceptionDetails) {
        return {
          ok: false,
          reason: 'eval_exception',
          error:
            resp.result.exceptionDetails.exception?.description ||
            resp.result.exceptionDetails.text ||
            'Runtime.evaluate exception'
        };
      }
      const val = resp.result?.result?.value;
      if (!val || typeof val !== 'object') {
        return { ok: false, reason: 'eval_empty' };
      }
      return val;
    } catch (err) {
      return { ok: false, reason: 'eval_error', error: err?.message || String(err) };
    }
  }

  async fetchHostTheme({ timeoutMs = 2000, force = false } = {}) {
    if (!force && this.latestHostTheme && this.getConnectedCount() > 0) {
      return this.latestHostTheme;
    }
    const session = this.getFirstHostSession();
    if (!session) return this.latestHostTheme;
    try {
      const resp = await session.send(
        'Runtime.evaluate',
        {
          expression: HOST_THEME_SNAPSHOT_EXPR,
          returnByValue: true
        },
        timeoutMs
      );
      const val = resp?.result?.result?.value || null;
      if (val) {
        this.applyHostThemeSnapshot(val);
      }
      return this.latestHostTheme || val;
    } catch {
      return this.latestHostTheme;
    }
  }

  async broadcastUpdateStatus(statusPayload) {
    if (!statusPayload || typeof statusPayload !== 'object') return;
    const jsonLit = JSON.stringify(statusPayload);
    const expr = `if (typeof window.__ag_diag_on_update_status === 'function') { window.__ag_diag_on_update_status(${jsonLit}); }`;
    const tasks = [];
    for (const s of this.sessions.values()) {
      if (s.hostConfirmed && s.ws?.readyState === WebSocket.OPEN && typeof s.send === 'function') {
        tasks.push(s.send('Runtime.evaluate', { expression: expr, returnByValue: false }, 2000).catch(() => {}));
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }
}
