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

    const srgbTransfer = (lin) => {
      const c = Math.max(0, Math.min(1, lin));
      return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    };
    const parseLum = (raw) => {
      const s = String(raw || '').trim();
      if (!s || s === 'transparent') return null;
      if (/^#[0-9a-fA-F]{3,8}$/.test(s)) {
        let r, g, b, a = 1;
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
        } else return null;
        return a <= 0 ? null : 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const mRgb = /^rgba?\\(\\s*([\\d.]+%?)\\s*[,\\s]\\s*([\\d.]+%?)\\s*[,\\s]\\s*([\\d.]+%?)(?:\\s*[,/]\\s*([\\d.]+%?))?/i.exec(s);
      if (mRgb) {
        if (mRgb[4] !== undefined) {
          const av = mRgb[4].endsWith('%') ? parseFloat(mRgb[4]) / 100 : Number(mRgb[4]);
          if (Number.isFinite(av) && av <= 0) return null;
        }
        const to01 = (v) => Math.max(0, Math.min(1, v.endsWith('%') ? parseFloat(v) / 100 : Number(v) / 255));
        const lum = 0.2126 * to01(mRgb[1]) + 0.7152 * to01(mRgb[2]) + 0.0722 * to01(mRgb[3]);
        return Number.isFinite(lum) ? lum : null;
      }
      const mColor = /^color\\(\\s*[a-z0-9-]+\\s+([\\d.]+%?)\\s+([\\d.]+%?)\\s+([\\d.]+%?)/i.exec(s);
      if (mColor) {
        const to01 = (v) => Math.max(0, Math.min(1, v.endsWith('%') ? parseFloat(v) / 100 : Number(v)));
        const lum = 0.2126 * to01(mColor[1]) + 0.7152 * to01(mColor[2]) + 0.0722 * to01(mColor[3]);
        return Number.isFinite(lum) ? lum : null;
      }
      const mOklch = /^oklch\\(\\s*([\\d.]+%?)\\s+([\\d.]+%?)\\s+([-\\d.]+)(deg|rad|turn|grad)?/i.exec(s);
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
      const mOklab = /^oklab\\(\\s*([\\d.]+%?)/i.exec(s);
      if (mOklab) {
        const L = mOklab[1].endsWith('%') ? parseFloat(mOklab[1]) / 100 : Number(mOklab[1]);
        return Number.isFinite(L) ? Math.max(0, Math.min(1, L)) : null;
      }
      const mLab = /^(?:lab|lch)\\(\\s*([\\d.]+%?)/i.exec(s);
      if (mLab) {
        const L = parseFloat(mLab[1]);
        return Number.isFinite(L) ? Math.max(0, Math.min(1, L / 100)) : null;
      }
      return null;
    };

    let isDark = null;
    const bgColor = (bcs && bcs.backgroundColor) || (hcs && hcs.backgroundColor) || '';
    const lum = parseLum(bgColor) ?? parseLum(vars['--background'] || '');
    if (lum !== null) {
      isDark = lum < 0.5;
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

function escapeInlineJsonLiteral(val) {
  return JSON.stringify(JSON.stringify(val))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export class CdpDiagBridge {
  constructor({ onRpc, onLog, getPortFiles, hostProbeTimeoutMs } = {}) {
    this.onRpc = onRpc;
    this.onLog = typeof onLog === 'function' ? onLog : () => {};
    this.getPortFiles = typeof getPortFiles === 'function' ? getPortFiles : getPortFileCandidates;
    this.hostProbeTimeoutMs = Number(hostProbeTimeoutMs) > 0 ? Number(hostProbeTimeoutMs) : 6000;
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
      if (!v || /[;{}]|url\s*\(|expression\s*\(/i.test(v)) continue;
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
      for (const pf of this.getPortFiles()) {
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

      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        finish(false);
        return;
      }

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

      const cleanupSession = () => {
        for (const cb of pending.values()) cb(null);
        pending.clear();
        if (this.sessions.get(target.id) === session) {
          this.sessions.delete(target.id);
        }
      };

      const detachNonHost = (backoffMs = 15000) => {
        this.skippedTargets.set(target.id, Date.now() + backoffMs);
        cleanupSession();
        try {
          ws.close();
        } catch {}
        finish(false);
      };

      const timer = setTimeout(() => {
        if (!session.hostConfirmed) {
          detachNonHost(5000);
        }
      }, this.hostProbeTimeoutMs);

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
            const safeLiteral = escapeInlineJsonLiteral(reply);
            await send('Runtime.evaluate', {
              expression: `if (typeof window.__ag_on_diag_rpc === 'function') { window.__ag_on_diag_rpc(${JSON.stringify(reqId)}, JSON.parse(${safeLiteral})); }`,
              returnByValue: false
            });
          })();
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timer);
        cleanupSession();
        finish(false);
      });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        cleanupSession();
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
    const safeLiteral = escapeInlineJsonLiteral(statusPayload);
    const expr = `if (typeof window.__ag_diag_on_update_status === 'function') { window.__ag_diag_on_update_status(JSON.parse(${safeLiteral})); }`;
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
