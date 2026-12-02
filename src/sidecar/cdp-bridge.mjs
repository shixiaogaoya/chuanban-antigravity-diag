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
}
