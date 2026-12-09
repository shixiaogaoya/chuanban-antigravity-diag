import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidecar', 'index.html'), 'utf8');
const logicJs = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'diag-logic.js'), 'utf8');
const appJs = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidecar', 'app.js'), 'utf8');

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function createDomHarness() {
  class MiniStyle {
    constructor() {
      this._props = new Map();
      this.colorScheme = '';
      this.cssText = '';
    }
    setProperty(k, v) {
      const val = String(v ?? '').trim();
      if (!val) this._props.delete(k);
      else this._props.set(k, val);
    }
    getPropertyValue(k) {
      if (this._props.has(k)) return this._props.get(k);
      if (this.cssText) {
        const m = this.cssText.match(new RegExp(`${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+)`));
        if (m) return m[1].trim();
      }
      return '';
    }
    removeProperty(k) {
      this._props.delete(k);
    }
  }

  class MiniClassList {
    constructor(el) {
      this._el = el;
    }
    _read() {
      return new Set(
        String(this._el._attrs.get('class') || '')
          .split(/\s+/)
          .filter(Boolean)
      );
    }
    _write(set) {
      const val = [...set].join(' ');
      if (val) this._el._attrs.set('class', val);
      else this._el._attrs.delete('class');
    }
    add(...cls) {
      const s = this._read();
      for (const c of cls) if (c) s.add(c);
      this._write(s);
    }
    remove(...cls) {
      const s = this._read();
      for (const c of cls) s.delete(c);
      this._write(s);
    }
    toggle(c, force) {
      const s = this._read();
      const shouldAdd = force !== undefined ? Boolean(force) : !s.has(c);
      if (shouldAdd) s.add(c);
      else s.delete(c);
      this._write(s);
      return shouldAdd;
    }
    contains(c) {
      return this._read().has(c);
    }
    toString() {
      return [...this._read()].join(' ');
    }
  }

  function matchSimplePart(el, part) {
    if (!el || el.nodeType !== 1) return false;
    let rem = part.trim();
    if (!rem) return false;
    const tagMatch = rem.match(/^([a-z0-9_-]+)/i);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      rem = rem.slice(tagMatch[1].length);
    }
    while (rem.length > 0) {
      if (rem[0] === '#') {
        const m = rem.match(/^#([a-z0-9_-]+)/i);
        if (!m || el.id !== m[1]) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '.') {
        const m = rem.match(/^\.([a-z0-9_-]+)/i);
        if (!m || !el.classList.contains(m[1])) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '[') {
        const m = rem.match(/^\[([a-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/i);
        if (!m) return false;
        const attrName = m[1];
        if (!el._attrs.has(attrName)) return false;
        const expected = m[2] ?? m[3] ?? m[4];
        if (expected !== undefined && el._attrs.get(attrName) !== expected) return false;
        rem = rem.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchSingleSelector(el, selector) {
    const parts = selector.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    if (!matchSimplePart(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchSimplePart(cur, parts[i])) {
        cur = cur.parentElement;
      }
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function matchesSelector(el, selectorList) {
    return String(selectorList || '')
      .split(',')
      .some((sel) => sel.trim() && matchSingleSelector(el, sel));
  }

  class Element {
    constructor(tagName = 'div') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this._attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.style = new MiniStyle();
      this.classList = new MiniClassList(this);
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => this._attrs.get(`data-${String(prop)}`),
          set: (_t, prop, val) => {
            this._attrs.set(`data-${String(prop)}`, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            this._attrs.delete(`data-${String(prop)}`);
            return true;
          }
        }
      );
      this._text = '';
      this._rawHtml = '';
      this._value = '';
      this.checked = false;
      this.disabled = false;
    }
    get id() {
      return this._attrs.get('id') || '';
    }
    set id(v) {
      this._attrs.set('id', String(v || ''));
    }
    get className() {
      return this._attrs.get('class') || '';
    }
    set className(v) {
      this._attrs.set('class', String(v || ''));
    }
    get hidden() {
      return this._attrs.has('hidden');
    }
    set hidden(v) {
      if (v) this._attrs.set('hidden', '');
      else this._attrs.delete('hidden');
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this._value = String(v ?? '');
      this._attrs.set('value', this._value);
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._rawHtml = '';
      this._text = String(v ?? '');
    }
    get innerHTML() {
      return this._rawHtml;
    }
    set innerHTML(html) {
      this._rawHtml = String(html || '');
      this._text = '';
      this.children = [];
      parseHtmlInto(this, this._rawHtml);
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    setAttribute(k, v) {
      const val = String(v ?? '');
      this._attrs.set(k, val);
      if (k === 'value') this._value = val;
      if (k === 'checked') this.checked = true;
      if (k === 'disabled') this.disabled = true;
    }
    removeAttribute(k) {
      this._attrs.delete(k);
      if (k === 'checked') this.checked = false;
      if (k === 'disabled') this.disabled = false;
    }
    appendChild(child) {
      if (child) {
        child.parentElement = this;
        this.children.push(child);
      }
      return child;
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matchesSelector(ch, selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    scrollIntoView() {}
    select() {}
  }

  class HTMLElement extends Element {}
  class HTMLInputElement extends HTMLElement {}

  function createElement(tag) {
    const t = String(tag || 'div').toLowerCase();
    if (t === 'input' || t === 'textarea' || t === 'select') return new HTMLInputElement(t);
    return new HTMLElement(t);
  }

  function parseHtmlInto(rootNode, html) {
    const stack = [rootNode];
    const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      if (m[4]) {
        stack[stack.length - 1]._text += decodeEntities(m[4]);
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      if (isClose) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = createElement(tag);
      const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1];
        if (k === '/') continue;
        const val = am[2] !== undefined ? decodeEntities(am[2]) : am[3] !== undefined ? decodeEntities(am[3]) : am[4] !== undefined ? decodeEntities(am[4]) : '';
        el.setAttribute(k, val);
      }
      stack[stack.length - 1].appendChild(el);
      const selfClosing = VOID_TAGS.has(tag) || /\/\s*$/.test(attrStr);
      if (!selfClosing) {
        stack.push(el);
      }
    }
  }

  const documentElement = createElement('html');
  const body = createElement('body');
  documentElement.appendChild(body);
  const bodyMatch = indexHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  body.innerHTML = bodyMatch ? bodyMatch[1] : '';

  const docListeners = new Map();
  const winListeners = new Map();
  const addL = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const dispatchL = async (map, type, ev) => {
    const list = [...(map.get(type) || [])];
    for (const fn of list) {
      await fn(ev);
    }
  };

  const document = {
    documentElement,
    body,
    lang: 'zh-CN',
    title: '额度与诊断',
    hidden: false,
    activeElement: null,
    createElement,
    getElementById(id) {
      const targetId = String(id || '');
      const stack = [documentElement];
      while (stack.length > 0) {
        const cur = stack.shift();
        if (cur.id === targetId) return cur;
        if (cur.children.length > 0) stack.unshift(...cur.children);
      }
      return null;
    },
    querySelectorAll(sel) {
      return documentElement.querySelectorAll(sel);
    },
    querySelector(sel) {
      return documentElement.querySelector(sel);
    },
    addEventListener(type, fn) {
      addL(docListeners, type, fn);
    },
    dispatchEvent(type, ev) {
      return dispatchL(docListeners, type, ev);
    }
  };

  const store = new Map();
  const copiedTexts = [];
  const timers = new Set();
  const intervals = new Set();

  const windowObj = {
    document,
    Element,
    HTMLElement,
    HTMLInputElement,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(String(text));
        }
      }
    },
    matchMedia: () => ({ matches: false }),
    location: { reload: () => {} },
    parent: null,
    sidecar: null,
    addEventListener(type, fn) {
      addL(winListeners, type, fn);
    },
    dispatchMessage(data) {
      return dispatchL(winListeners, 'message', { data, source: windowObj });
    },
    requestAnimationFrame(fn) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(Date.now());
      }, 0);
      timers.add(id);
      return id;
    },
    cancelAnimationFrame(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    getComputedStyle(el) {
      return {
        color: el?.style?.getPropertyValue('color') || '',
        getPropertyValue: (k) => el?.style?.getPropertyValue(k) || ''
      };
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    }
  };
  windowObj.window = windowObj;
  windowObj.parent = windowObj;

  return {
    document,
    window: windowObj,
    copiedTexts,
    trackTimer: (fn, ms, ...args) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(...args);
      }, ms);
      timers.add(id);
      return id;
    },
    clearTrackedTimer: (id) => {
      timers.delete(id);
      clearTimeout(id);
    },
    trackInterval: (fn, ms, ...args) => {
      const id = setInterval(fn, ms, ...args);
      intervals.add(id);
      return id;
    },
    clearTrackedInterval: (id) => {
      intervals.delete(id);
      clearInterval(id);
    },
    cleanup() {
      for (const id of timers) clearTimeout(id);
      for (const id of intervals) clearInterval(id);
      timers.clear();
      intervals.clear();
    }
  };
}

function mountApp(mockApi) {
  const dom = createDomHarness();
  const { window: win, document: doc } = dom;
  win.sidecar = {
    conversationId: 'cid-current-1',
    fetch: mockApi
  };

  const sandbox = {
    window: win,
    document: doc,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    MutationObserver: win.MutationObserver,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle,
    fetch: mockApi,
    setTimeout: dom.trackTimer,
    clearTimeout: dom.clearTrackedTimer,
    setInterval: dom.trackInterval,
    clearInterval: dom.clearTrackedInterval,
    Date,
    Math,
    JSON,
    URL,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Intl,
    encodeURIComponent,
    decodeURIComponent,
    console
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(logicJs, ctx);
  win.__agDiagLogic = ctx.__agDiagLogic;
  vm.runInContext(appJs, ctx);
  return dom;
}

test('frontend DOM harness: theme sync var cleanup, poolWindow backfill, drawerDraft preservation, row expansion, JSON/MD export, and dismiss', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const queryCalls = [];
  const configWrites = [];
  let serverConfig = {
    currency: 'USD',
    autoUpdate: false,
    dismissedUpdateVersion: '',
    fxManualRate: null,
    fxFallbackRate: 7.25,
    thresholds: { maxIntervalSec: 300, minContextTok: 16000, minCacheRate: 0.5, maxDropPct: 0.3 }
  };

  const dom = mountApp(async (urlPath, opts = {}) => {
    const body = opts?.body ? JSON.parse(opts.body) : {};
    const makeRes = (data) => ({ ok: true, status: 200, json: async () => data });

    if (urlPath === '/api/health') {
      return makeRes({
        ok: true,
        version: '3.0.1',
        uiLang: 'zh-CN',
        updateSummary: {
          currentVersion: '3.0.1',
          latestVersion: '3.2.0',
          updateAvailable: true,
          dismissedVersion: serverConfig.dismissedUpdateVersion,
          checking: false,
          upgrading: false
        }
      });
    }
    if (urlPath === '/api/update') {
      return makeRes({
        ok: true,
        currentVersion: '3.0.1',
        latestVersion: '3.2.0',
        updateAvailable: true,
        dismissedVersion: serverConfig.dismissedUpdateVersion,
        changelog: ['Faster diagnostics']
      });
    }
    if (urlPath === '/api/fx') {
      return makeRes({ fx: { rate: 7.24, mode: 'auto', source: 'open.er-api', updatedAtMs: Date.now(), stale: false } });
    }
    if (urlPath === '/api/config') {
      if (body.dismissedUpdateVersion !== undefined) serverConfig.dismissedUpdateVersion = body.dismissedUpdateVersion;
      if (body.currency) serverConfig.currency = body.currency;
      configWrites.push(body);
      return makeRes({ ok: true, config: serverConfig });
    }
    if (urlPath === '/api/quota') {
      // Simulate slow quota (>1200ms) so initial /api/query runs with empty poolWindows and must backfill!
      await new Promise((r) => setTimeout(r, 1320));
      return makeRes({
        status: 'ready',
        source: 'agy-cli',
        quota: {
          updatedAtSec: nowSec,
          tier: 'Pro',
          bankedResets: [{ remainingCount: 2, expiresSec: nowSec + 86400 }],
          groups: [
            {
              displayName: 'Gemini Models',
              poolKey: 'Gemini',
              buckets: [
                { bucketId: 'g-5h', window: '5h', remainingFraction: 0.8, resetSec: nowSec + 3600 },
                { bucketId: 'g-wk', window: 'weekly', remainingFraction: 0.7, resetSec: nowSec + 3 * 86400 }
              ]
            }
          ]
        }
      });
    }
    if (urlPath === '/api/query') {
      queryCalls.push(body);
      const pw = {};
      for (const w of body.poolWindows || []) {
        pw[w.key] = { costUsd: 1.5, calls: 6 };
      }
      return makeRes({
        summary: {
          totalCalls: 1,
          compactionCalls: 0,
          cacheDropCalls: 1,
          cacheDropWasteUsd: 0.42,
          cacheDropLostTok: 40000,
          totalCostUsd: 0.5,
          inTok: 42000,
          cacheRead: 2000,
          outTok: 500,
          avgCacheRate: 0.045,
          bySource: { desktop: 1, cli: 0, wsl: 0 }
        },
        poolWindowStats: pw,
        facets: { models: ['Gemini 4 Carbon (High)'], pools: ['Gemini'], projects: [{ key: '/w/app', name: 'app' }] },
        pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        scanStats: { scannedDbs: 1, failedDbs: 0 },
        items: [
          {
            kind: 'regular',
            ts: nowSec - 60,
            stepIdx: 3,
            gIdx: 1,
            model: 'Gemini 4 Carbon (High)',
            pool: 'Gemini',
            reqId: 'req-dom-1',
            cid: 'cid-current-1',
            title: 'Dom Test Session',
            projectName: 'app',
            projectKey: '/w/app',
            source: 'desktop',
            inTok: 42000,
            cacheRead: 2000,
            outTok: 500,
            thinkTok: 200,
            respTok: 300,
            ctxTok: 44000,
            ctxLimitTok: 1000000,
            ctxUtilPct: 4.4,
            prevCtxTok: 44000,
            cacheRate: 0.045,
            prevCacheRate: 0.9,
            deltaSec: 65,
            diagStatus: 'cache_drop',
            dropHintCode: 'prefix_reset',
            lostCacheTok: 40000,
            wasteUsd: 0.42,
            inCostUsd: 0.45,
            cacheCostUsd: 0.01,
            outCostUsd: 0.04,
            costUsd: 0.5
          }
        ],
        config: serverConfig
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });

  try {
    // Wait for slow quota (1320ms) + automatic backfill /api/query
    await new Promise((r) => setTimeout(r, 1550));
    assert.ok(queryCalls.length >= 2, `Expected follow-up /api/query backfill after late quota, got ${queryCalls.length}`);
    assert.equal(queryCalls[0].poolWindows.length, 0);
    assert.ok(queryCalls[1].poolWindows.some((w) => w.key === 'Gemini:weekly'));

    // 1. Theme sync: apply custom var then switch to oklch light without --primary -> stale --primary must clear
    await dom.window.dispatchMessage({
      type: 'ag-sidecar-theme',
      payload: {
        theme: 'custom-dark',
        themeType: 'dark',
        cssVariables: { '--background': '#1b1a18', '--primary': '#d97757' }
      }
    });
    assert.equal(dom.document.documentElement.dataset.theme, 'dark');
    assert.equal(dom.document.documentElement.style.getPropertyValue('--primary'), '#d97757');

    await dom.window.dispatchMessage({
      type: 'theme-change',
      theme: 'oklch-light',
      cssVariables: { '--background': 'oklch(0.96 0.01 90)', '--foreground': 'oklch(0.2 0.01 90)' }
    });
    assert.equal(dom.document.documentElement.dataset.theme, 'light');
    assert.equal(dom.document.documentElement.style.getPropertyValue('--primary'), '');

    // 2. Click cache_drop row -> expands detail row with advice box
    const dropRow = dom.document.querySelector('tr.diag-row-drop');
    assert.ok(dropRow, 'Drop row must render in tbody');
    await dom.document.dispatchEvent('click', { target: dropRow });
    const detailRow = dom.document.querySelector('tr.diag-detail-row');
    const adviceBox = dom.document.querySelector('.diag-advice-box');
    assert.ok(detailRow && adviceBox, 'Clicking data row must expand detail & advice');
    assert.match(adviceBox.textContent, /前缀/);

    // 3. Copy Markdown & JSON reports
    await dom.document.dispatchEvent('click', { target: dom.document.getElementById('ag-diag-copy-report') });
    assert.match(dom.copiedTexts.at(-1), /## Antigravity 额度与请求诊断报告/);

    await dom.document.dispatchEvent('click', { target: dom.document.getElementById('ag-diag-copy-json') });
    const parsedJson = JSON.parse(dom.copiedTexts.at(-1));
    assert.equal(parsedJson.schemaVersion, 1);
    assert.equal(parsedJson.topCacheDrops.length, 1);
    assert.equal('projectKey' in parsedJson.topCacheDrops[0], false);

    // 4. Open settings drawer, enter unsaved FX draft, trigger live update re-render -> draft survives!
    await dom.document.dispatchEvent('click', { target: dom.document.getElementById('ag-diag-fx-pill') });
    const fxInput = dom.document.getElementById('ag-diag-cfg-fx');
    assert.ok(fxInput, 'Settings drawer FX input must render');
    fxInput.value = '7.89';
    await dom.document.dispatchEvent('input', { target: fxInput });
    await dom.window.dispatchMessage({
      type: 'chuanban-diag:update-status',
      payload: { updateAvailable: true, latestVersion: '3.2.0', checking: false, checkedAt: new Date().toISOString() }
    });
    assert.equal(dom.document.getElementById('ag-diag-cfg-fx')?.value, '7.89');

    // 5. Dismiss update version -> persists config & hides top update pill
    const dismissBtn = dom.document.getElementById('ag-diag-upd-dismiss');
    assert.ok(dismissBtn);
    await dom.document.dispatchEvent('click', { target: dismissBtn });
    assert.equal(configWrites.at(-1)?.dismissedUpdateVersion, '3.2.0');
    assert.equal(dom.document.getElementById('ag-diag-update-pill').hidden, true);
  } finally {
    dom.cleanup();
  }
});
