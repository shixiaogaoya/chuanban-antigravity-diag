import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const libBase = fs.existsSync(new URL('./lib/quota.mjs', import.meta.url)) ? './lib' : '../lib';
const { buildHostQuotaExpression } = await import(`${libBase}/quota.mjs`);

const ALLOWED_ORIGINS = ['http://127.0.0.1', 'http://localhost', 'https://', 'file://', 'vscode-file://'];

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

  async fetchHostTheme({ timeoutMs = 2000 } = {}) {
    const session = this.getFirstHostSession();
    if (!session) return null;
    try {
      const resp = await session.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            try {
              const cs = getComputedStyle(document.body || document.documentElement);
              const keys = ['--background','--foreground','--card','--card-border','--border','--muted','--muted-foreground','--secondary','--primary','--primary-foreground','--error','--font-sans'];
              const vars = {};
              for (const k of keys) {
                const v = cs.getPropertyValue(k).trim();
                if (v) vars[k] = v;
              }
              const isDark = document.body?.classList?.contains('dark') || document.body?.classList?.contains('dark-theme') || false;
              return { isDark, vars };
            } catch { return null; }
          })()`,
          returnByValue: true
        },
        timeoutMs
      );
      return resp?.result?.result?.value || null;
    } catch {
      return null;
    }
  }
}
