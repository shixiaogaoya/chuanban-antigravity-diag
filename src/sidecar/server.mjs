import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpDiagBridge } from './cdp-bridge.mjs';

const libBase = fs.existsSync(new URL('./lib/config.mjs', import.meta.url)) ? './lib' : '../lib';
const [
  { atomicWriteJson, loadDiagConfig, readHostUiLang, saveDiagConfig },
  { queryDiagnosticsDataset },
  { getFxRate },
  { collectAllConversations, flushDiskCacheSync },
  { loadChuanbanTokenPricing },
  { QUOTA_TTL_MS, hasExpiredQuotaBucket, loadCachedQuota, normalizeBankedResets, normalizeQuotaGroups, saveCachedQuota },
  { fetchOfficialQuotaCli },
  { checkForUpdate, performUpgrade, readUpdateStatus, resolveProxyUrl },
  { VERSION }
] = await Promise.all([
  import(`${libBase}/config.mjs`),
  import(`${libBase}/diagnostics.mjs`),
  import(`${libBase}/fx.mjs`),
  import(`${libBase}/parser.mjs`),
  import(`${libBase}/pricing.mjs`),
  import(`${libBase}/quota.mjs`),
  import(`${libBase}/quota-cli.mjs`),
  import(`${libBase}/updater.mjs`),
  import(`${libBase}/version.mjs`)
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'sidecar_data',
  'chuanban-diag',
  'diag_server',
  'data'
);

const dataDir = path.resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || DEFAULT_DATA_DIR);
fs.mkdirSync(dataDir, { recursive: true });

function parseFlagValue(argv, flagName) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === flagName) {
      return argv[i + 1] ?? '';
    }
    if (token.startsWith(`${flagName}=`)) {
      return token.slice(flagName.length + 1);
    }
  }
  return '';
}

const rawArgv = process.argv.slice(2);
const args = new Set(rawArgv);
const isStandalone = args.has('--standalone');
const mockFilePath = parseFlagValue(rawArgv, '--mock-file');
const standalonePortArg = parseFlagValue(rawArgv, '--port');
const lockPath = path.join(dataDir, 'runtime.lock');
const runtimePath = path.join(dataDir, 'runtime.json');

const hasSidecarSdkEnv = Boolean(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN
);

function resolveUiAssetPath(fileName) {
  const installedUiDir = path.join(__dirname, 'ui');
  if (fs.existsSync(installedUiDir)) {
    return path.join(installedUiDir, fileName);
  }
  if (fileName === 'diag-logic.js') {
    return path.resolve(__dirname, '../ui/diag-logic.js');
  }
  if (fileName === 'logo.svg') {
    return path.resolve(__dirname, '../../plugin/assets/logo.svg');
  }
  return path.resolve(__dirname, '../ui/sidecar', fileName);
}

function readUiAsset(fileName) {
  return fs.readFileSync(resolveUiAssetPath(fileName), 'utf8');
}

const STATIC_UI_ROUTES = {
  '/diag-logic.js': { file: 'diag-logic.js', type: 'application/javascript; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/logo.svg': { file: 'logo.svg', type: 'image/svg+xml; charset=utf-8' }
};

let mockFixture = null;
if (isStandalone && mockFilePath) {
  mockFixture = JSON.parse(fs.readFileSync(path.resolve(mockFilePath), 'utf8'));
}

let cachedDataset = null;
let cachedDatasetAtMs = 0;
let inflightDatasetPromise = null;
let inflightForceDatasetPromise = null;

let quotaCache = loadCachedQuota(dataDir);
let quotaFetchedAtMs = quotaCache?.updatedAtSec ? quotaCache.updatedAtSec * 1000 : 0;
let inflightQuotaPromise = null;
let updateCheckInFlight = false;
let updateUpgradeInFlight = false;
let scheduleGracefulRestartFn = null;

async function getDataset(force = false) {
  const now = Date.now();
  if (!force && cachedDataset && now - cachedDatasetAtMs < 15000) {
    return cachedDataset;
  }
  if (force) {
    if (inflightForceDatasetPromise) {
      return inflightForceDatasetPromise;
    }
    const job = (async () => {
      if (inflightDatasetPromise) {
        try {
          await inflightDatasetPromise;
        } catch {}
      }
      const res = await collectAllConversations({ dataDir, force });
      cachedDataset = res;
      cachedDatasetAtMs = Date.now();
      return res;
    })().finally(() => {
      if (inflightForceDatasetPromise === job) {
        inflightForceDatasetPromise = null;
      }
    });
    inflightForceDatasetPromise = job;
    return job;
  }
  if (inflightForceDatasetPromise) {
    return inflightForceDatasetPromise;
  }
  if (inflightDatasetPromise) {
    return inflightDatasetPromise;
  }
  const job = collectAllConversations({ dataDir, force: false })
    .then((res) => {
      cachedDataset = res;
      cachedDatasetAtMs = Date.now();
      return res;
    })
    .finally(() => {
      if (inflightDatasetPromise === job) {
        inflightDatasetPromise = null;
      }
    });
  inflightDatasetPromise = job;
  return job;
}

async function getQuota({ force = false, bridgeInstance = null } = {}) {
  if (mockFixture?.quota) {
    return mockFixture.quota;
  }
  const nowMs = Date.now();
  const expired = hasExpiredQuotaBucket(quotaCache);
  const needsFetch =
    Boolean(force) ||
    expired ||
    !quotaCache?.groups?.length ||
    nowMs - quotaFetchedAtMs >= QUOTA_TTL_MS;

  if (!needsFetch) {
    return {
      status: 'ready',
      source: quotaCache?.source || 'cache',
      reason: '',
      cdpConnected: bridgeInstance ? bridgeInstance.getConnectedCount() > 0 : false,
      quota: quotaCache
    };
  }

  if (inflightQuotaPromise) {
    return inflightQuotaPromise;
  }

  const useForce = Boolean(force || expired);
  const job = (async () => {
    const cdpConnected = Boolean(bridgeInstance && bridgeInstance.getConnectedCount() > 0);
    let cdpReason = '';

    if (cdpConnected) {
      const res = await bridgeInstance.fetchHostQuota({ force: useForce });
      if (res?.ok) {
        const groups = normalizeQuotaGroups(res.rawGroups);
        if (groups.length > 0) {
          quotaCache = {
            updatedAtSec: Math.floor(Date.now() / 1000),
            tier: String(res.tier || '').trim(),
            source: 'cdp',
            description: String(res.description || '').trim(),
            groups,
            bankedResets: normalizeBankedResets(res.bankedResets)
          };
          quotaFetchedAtMs = Date.now();
          saveCachedQuota(dataDir, quotaCache);
          return {
            status: 'ready',
            source: 'cdp',
            reason: '',
            cdpConnected: true,
            quota: quotaCache
          };
        }
      }
      cdpReason = String(res?.reason || res?.error || '');
    }

    const cliRes = await fetchOfficialQuotaCli({ force: useForce });
    if (cliRes?.ok && cliRes.quota?.groups?.length > 0) {
      quotaCache = {
        updatedAtSec: Math.floor((cliRes.fetchedAtMs || Date.now()) / 1000),
        tier: String(quotaCache?.tier || '').trim(),
        source: 'agy-cli',
        description: String(cliRes.quota.description || '').trim(),
        groups: cliRes.quota.groups,
        bankedResets: Array.isArray(cliRes.quota.bankedResets) ? cliRes.quota.bankedResets : []
      };
      quotaFetchedAtMs = Date.now();
      saveCachedQuota(dataDir, quotaCache);
      return {
        status: 'ready',
        source: 'agy-cli',
        reason: '',
        cdpConnected,
        quota: quotaCache
      };
    }

    const reason = String(cliRes?.errorCode || cdpReason || 'unavailable');
    const status = quotaCache?.groups?.length
      ? 'stale'
      : reason === 'cli_not_found' && !cdpConnected
        ? 'no_cdp'
        : 'unavailable';
    return {
      status,
      source: quotaCache?.source || 'none',
      reason,
      error: String(cliRes?.error || ''),
      cdpConnected,
      quota: quotaCache
    };
  })().finally(() => {
    if (inflightQuotaPromise === job) {
      inflightQuotaPromise = null;
    }
  });

  inflightQuotaPromise = job;
  return job;
}

let lastServedThemeKey = '';
let serverThemeSeq = 0;

async function buildThemePayload(params = {}, bridgeInstance = null) {
  if (mockFixture?.theme) {
    const force = params?.force === true || params?.force === '1' || params?.force === 'true';
    const since = Number(params?.since) || 0;
    const seq = Number(mockFixture.theme.seq) || 1;
    if (!force && since > 0 && since === seq) {
      return { ok: true, seq, unchanged: true };
    }
    return { ok: true, seq, unchanged: false, ...mockFixture.theme };
  }
  const force = params?.force === true || params?.force === '1' || params?.force === 'true';
  const since = Number(params?.since) || 0;
  if (bridgeInstance) {
    const cachedBefore = bridgeInstance.getCachedHostTheme();
    if (force || !cachedBefore.hostTheme) {
      await bridgeInstance.fetchHostTheme({ force });
    }
  }
  const cached = bridgeInstance
    ? bridgeInstance.getCachedHostTheme()
    : { seq: 0, hostTheme: null, uiLang: '' };
  const uiLang = cached.uiLang || readHostUiLang();
  const themeKey = `${cached.seq}:${uiLang}:${cached.hostTheme ? 1 : 0}`;
  if (themeKey !== lastServedThemeKey) {
    lastServedThemeKey = themeKey;
    serverThemeSeq += 1;
  }
  const seq = serverThemeSeq || 1;
  if (!force && since > 0 && since === seq) {
    return { ok: true, seq, unchanged: true };
  }
  return {
    ok: true,
    seq,
    unchanged: false,
    uiLang,
    hostTheme: cached.hostTheme
  };
}

async function buildHealthPayload(bridgeInstance = null) {
  if (mockFixture?.health) {
    return mockFixture.health;
  }
  const config = loadDiagConfig(dataDir);
  const hostTheme = bridgeInstance ? await bridgeInstance.fetchHostTheme({ force: false }) : null;
  const cached = bridgeInstance
    ? bridgeInstance.getCachedHostTheme()
    : { seq: 0, hostTheme: null, uiLang: '' };
  const uiLang = cached.uiLang || readHostUiLang();
  const effectiveTheme = cached.hostTheme || hostTheme;
  const themeKey = `${cached.seq}:${uiLang}:${effectiveTheme ? 1 : 0}`;
  if (themeKey !== lastServedThemeKey) {
    lastServedThemeKey = themeKey;
    serverThemeSeq += 1;
  }
  const updSt = readUpdateStatus({
    dataDir,
    currentVersion: VERSION,
    config,
    checking: updateCheckInFlight,
    upgrading: updateUpgradeInFlight
  });
  return {
    ok: true,
    version: VERSION,
    pid: process.pid,
    uiLang,
    connectedTargets: bridgeInstance ? bridgeInstance.getConnectedCount() : 0,
    hasWebUi: hasSidecarSdkEnv || isStandalone,
    hostTheme: effectiveTheme,
    themeSeq: serverThemeSeq || 1,
    updateSummary: {
      updateAvailable: Boolean(updSt.updateAvailable),
      latestVersion: String(updSt.latestVersion || ''),
      upgrading: Boolean(updSt.upgrading),
      dismissedVersion: String(updSt.dismissedVersion || '')
    },
    dataDir,
    config
  };
}

async function handleRpc(method, params = {}, bridgeInstance = null) {
  const config = mockFixture?.config ? mockFixture.config : loadDiagConfig(dataDir);

  if (method === 'ping' || method === 'health') {
    return buildHealthPayload(bridgeInstance);
  }

  if (method === 'getUpdateStatus') {
    if (mockFixture?.update) {
      return { ok: true, currentVersion: VERSION, ...mockFixture.update, autoUpdate: Boolean(config.autoUpdate) };
    }
    return {
      ok: true,
      ...readUpdateStatus({
        dataDir,
        currentVersion: VERSION,
        config,
        checking: updateCheckInFlight,
        upgrading: updateUpgradeInFlight
      })
    };
  }

  if (method === 'checkUpdate') {
    if (mockFixture?.update) {
      return { ok: true, currentVersion: VERSION, ...mockFixture.update, autoUpdate: Boolean(config.autoUpdate) };
    }
    if (updateCheckInFlight) {
      return {
        ok: true,
        ...readUpdateStatus({
          dataDir,
          currentVersion: VERSION,
          config,
          checking: true,
          upgrading: updateUpgradeInFlight
        })
      };
    }
    updateCheckInFlight = true;
    void bridgeInstance?.broadcastUpdateStatus({
      ...readUpdateStatus({
        dataDir,
        currentVersion: VERSION,
        config,
        checking: true,
        upgrading: updateUpgradeInFlight
      })
    });
    try {
      const res = await checkForUpdate({ dataDir, currentVersion: VERSION, config, force: true });
      void bridgeInstance?.broadcastUpdateStatus(res);
      return res;
    } finally {
      updateCheckInFlight = false;
    }
  }

  if (method === 'performUpgrade') {
    if (mockFixture?.updateUpgrade) {
      return mockFixture.updateUpgrade;
    }
    if (updateUpgradeInFlight) {
      return { ok: false, upgraded: false, reason: 'already_upgrading' };
    }
    updateUpgradeInFlight = true;
    void bridgeInstance?.broadcastUpdateStatus({
      ...readUpdateStatus({
        dataDir,
        currentVersion: VERSION,
        config,
        checking: false,
        upgrading: true
      })
    });
    try {
      const res = await performUpgrade({
        dataDir,
        currentVersion: VERSION,
        config,
        inProcessSidecar: hasSidecarSdkEnv
      });
      const pushStatus =
        res?.status ||
        readUpdateStatus({
          dataDir,
          currentVersion: res?.toVersion || VERSION,
          config,
          checking: false,
          upgrading: false
        });
      void bridgeInstance?.broadcastUpdateStatus({
        ...pushStatus,
        ...(res && !res.ok && res.error ? { error: res.error } : {})
      });
      if (res?.ok && res?.upgraded && hasSidecarSdkEnv && typeof scheduleGracefulRestartFn === 'function') {
        scheduleGracefulRestartFn();
      }
      return res;
    } finally {
      updateUpgradeInFlight = false;
    }
  }

  if (method === 'getTheme') {
    return buildThemePayload(params, bridgeInstance);
  }

  if (method === 'getFx') {
    const fx = mockFixture?.fx ? mockFixture.fx : await getFxRate(dataDir, config, { force: false });
    return { fx, config };
  }

  if (method === 'refreshFx') {
    const fx = mockFixture?.fx ? mockFixture.fx : await getFxRate(dataDir, config, { force: true });
    return { fx, config };
  }

  if (method === 'updateConfig') {
    if (mockFixture) {
      mockFixture.config = {
        ...config,
        ...(params && typeof params === 'object' ? params : {}),
        thresholds: {
          ...(config.thresholds || {}),
          ...(params?.thresholds && typeof params.thresholds === 'object' ? params.thresholds : {})
        }
      };
      const fx = mockFixture.fx || (await getFxRate(dataDir, mockFixture.config, { force: false }));
      return { config: mockFixture.config, fx };
    }
    const next = saveDiagConfig(dataDir, params || {});
    const fx = await getFxRate(dataDir, next, { force: false });
    return { config: next, fx };
  }

  if (method === 'getQuota') {
    const force = params?.force === true || params?.force === '1' || params?.force === 'true';
    return getQuota({ force, bridgeInstance });
  }

  if (method === 'query') {
    if (mockFixture?.query || Array.isArray(mockFixture?.conversations)) {
      const customPricing = mockFixture.customPricing || [];
      if (Array.isArray(mockFixture.conversations)) {
        const diag = queryDiagnosticsDataset(mockFixture.conversations, params, {
          pricingCustomEntries: customPricing,
          thresholds: config.thresholds
        });
        return {
          version: VERSION,
          config,
          fx: mockFixture.fx,
          scanStats: mockFixture.scanStats || mockFixture.query?.scanStats || { sourceDirs: [], scannedDbs: mockFixture.conversations.length, failedDbs: 0 },
          ...diag
        };
      }
      return {
        ...mockFixture.query,
        version: VERSION,
        config,
        fx: mockFixture.fx || mockFixture.query.fx
      };
    }

    const customPricing = loadChuanbanTokenPricing();
    const force = params?.force === 'hard' ? 'hard' : params?.force === true || params?.force === '1' || params?.force === 'true';
    const [dataset, fx] = await Promise.all([
      getDataset(force),
      getFxRate(dataDir, config, { force: false, nonBlocking: true })
    ]);
    const diag = queryDiagnosticsDataset(dataset.conversations, params, {
      pricingCustomEntries: customPricing,
      thresholds: config.thresholds
    });
    return {
      version: VERSION,
      config,
      fx,
      scanStats: dataset.stats,
      ...diag
    };
  }

  throw new Error(`Unknown RPC method: ${method}`);
}

async function runSmokeScan() {
  const t0 = Date.now();
  const out = await handleRpc('query', { rangePreset: 'all', pageSize: 20, page: 1 });
  const sampleComp = out.items.find((x) => x.kind === 'compaction') || null;
  const sampleDrop = out.items.find((x) => x.diagStatus === 'cache_drop') || null;
  console.log(
    JSON.stringify(
      {
        ok: true,
        version: VERSION,
        elapsedMs: Date.now() - t0,
        dataDir,
        scanStats: out.scanStats,
        fx: out.fx,
        summary: out.summary,
        sampleCompaction: sampleComp,
        sampleCacheDrop: sampleDrop
      },
      null,
      2
    )
  );
}

async function runSelfTest() {
  const bridge = new CdpDiagBridge({
    onRpc: (method, params) => handleRpc(method, params, bridge),
    onLog: (m) => console.error('[diag-self-test]', m)
  });
  bridge.start(1000);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && bridge.getConnectedCount() === 0) {
    await new Promise((r) => setTimeout(r, 250));
  }
  const connected = bridge.getConnectedCount();
  const [scan, quotaRes] = await Promise.all([
    handleRpc('query', { rangePreset: '30d', pageSize: 10, page: 1 }, bridge),
    bridge.fetchHostQuota({ force: false })
  ]);
  const normalizedQuota = quotaRes?.ok ? normalizeQuotaGroups(quotaRes.rawGroups) : [];
  bridge.stop();
  console.log(
    JSON.stringify(
      {
        ok: true,
        version: VERSION,
        connectedHostTargets: connected,
        scannedDbs: scan.scanStats.scannedDbs,
        failedDbs: scan.scanStats.failedDbs,
        totalCalls: scan.summary.totalCalls,
        compactionCalls: scan.summary.compactionCalls,
        cacheDropCalls: scan.summary.cacheDropCalls,
        quotaOk: Boolean(quotaRes?.ok && normalizedQuota.length > 0),
        quotaReason: quotaRes?.reason || '',
        quotaGroupsCount: normalizedQuota.length,
        fx: scan.fx
      },
      null,
      2
    )
  );
}

function isPidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireLock() {
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (isPidAlive(Number(existing?.pid))) {
        return false;
      }
      fs.unlinkSync(lockPath);
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch {
      return false;
    }
  }
}

function releaseLock() {
  try {
    if (fs.existsSync(lockPath)) {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (Number(cur?.pid) === process.pid) fs.unlinkSync(lockPath);
    }
  } catch {}
}

function coerceJsonParam(val) {
  if (typeof val !== 'string') return val;
  if (val.startsWith('[') || val.startsWith('{')) {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

function normalizeHttpQueryParams(raw = {}) {
  const out = { ...(raw && typeof raw === 'object' ? raw : {}) };
  if (out.page !== undefined) out.page = Number(out.page) || 1;
  if (out.pageSize !== undefined) out.pageSize = Number(out.pageSize) || 20;
  if (out.sinceSec !== undefined) out.sinceSec = Number(out.sinceSec) || 0;
  if (out.untilSec !== undefined) out.untilSec = Number(out.untilSec) || 0;
  if (out.dedupeForks === 'false' || out.dedupeForks === '0') out.dedupeForks = false;
  if (out.dedupeForks === 'true' || out.dedupeForks === '1') out.dedupeForks = true;
  if (out.poolWindows !== undefined) out.poolWindows = coerceJsonParam(out.poolWindows);
  return out;
}

if (args.has('--smoke-scan')) {
  await runSmokeScan();
  process.exit(0);
}

if (args.has('--self-test')) {
  await runSelfTest();
  process.exit(0);
}

const MAX_STANDALONE_BODY_BYTES = 256 * 1024;

function isAllowedStandaloneApiRequest(req) {
  const hostHdr = String(req.headers.host || '').trim();
  const hostOk = !hostHdr || /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(hostHdr);
  const originHdr = String(req.headers.origin || '').trim();
  const originOk = !originHdr || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(originHdr);
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  const siteOk = fetchSite !== 'cross-site';
  return hostOk && originOk && siteOk;
}

function readStandaloneBody(req, maxBytes = MAX_STANDALONE_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const doneOk = (text) => {
      if (!settled) {
        settled = true;
        resolve(text);
      }
    };
    const doneErr = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        doneErr(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => doneOk(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => doneErr(err));
    req.on('aborted', () => doneErr(Object.assign(new Error('Request aborted'), { statusCode: 400 })));
  });
}

if (isStandalone) {
  const port = standalonePortArg ? Number(standalonePortArg) || 0 : 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/pane' || pathname === '/global' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readUiAsset('index.html'));
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('/* standalone noop preload */');
      return;
    }

    if (req.method === 'GET' && STATIC_UI_ROUTES[pathname]) {
      const meta = STATIC_UI_ROUTES[pathname];
      res.writeHead(200, { 'Content-Type': meta.type });
      res.end(readUiAsset(meta.file));
      return;
    }

    if (pathname.startsWith('/api/') && !isAllowedStandaloneApiRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Forbidden cross-origin request' }));
      return;
    }

    let body = '';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        body = await readStandaloneBody(req);
      } catch (err) {
        const status = Number(err?.statusCode) || 400;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err?.message || 'Bad request body' }));
        return;
      }
    }

    const params = Object.fromEntries(url.searchParams.entries());
    if (body && body.trim()) {
      try {
        const parsedBody = JSON.parse(body);
        if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Invalid JSON body object' }));
          return;
        }
        Object.assign(params, parsedBody);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        return;
      }
    }

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('health', params)));
        return;
      }
      if (pathname === '/api/update' && (req.method === 'GET' || req.method === 'POST')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('getUpdateStatus', params)));
        return;
      }
      if (pathname === '/api/update/check' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('checkUpdate', params)));
        return;
      }
      if (pathname === '/api/update/upgrade' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('performUpgrade', params)));
        return;
      }
      if (pathname === '/api/theme' && (req.method === 'GET' || req.method === 'POST')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('getTheme', params)));
        return;
      }
      if (pathname === '/api/fx' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('getFx', params)));
        return;
      }
      if (pathname === '/api/fx/refresh' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('refreshFx', params)));
        return;
      }
      if (pathname === '/api/config' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('updateConfig', params)));
        return;
      }
      if (pathname === '/api/quota' && (req.method === 'GET' || req.method === 'POST')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('getQuota', normalizeHttpQueryParams(params))));
        return;
      }
      if (pathname === '/api/query' && (req.method === 'GET' || req.method === 'POST')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(await handleRpc('query', normalizeHttpQueryParams(params))));
        return;
      }
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || String(err) }));
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    console.log(`[chuanban-diag standalone] listening on http://127.0.0.1:${addr.port}`);
  });
} else {
  if (!hasSidecarSdkEnv && !acquireLock()) {
    console.error('[chuanban-diag] another sidecar instance is already active; exiting.');
    process.exit(0);
  }

  const startedAt = Date.now();
  const bridge = new CdpDiagBridge({
    onRpc: (method, params) => handleRpc(method, params, bridge),
    onLog: (m) => console.log(`[chuanban-diag] ${m}`)
  });
  bridge.start(2500);

  let sidecarApp = null;
  if (hasSidecarSdkEnv) {
    const { SidecarApp, Response } = await import('sidecar_sdk');
    sidecarApp = new SidecarApp();

    const serveHtml = () => new Response(readUiAsset('index.html'), { contentType: 'text/html; charset=utf-8' });
    sidecarApp.page('/', serveHtml);
    sidecarApp.page('/pane', serveHtml);
    sidecarApp.page('/global', serveHtml);

    for (const [route, meta] of Object.entries(STATIC_UI_ROUTES)) {
      sidecarApp.api(route, () => new Response(readUiAsset(meta.file), { contentType: meta.type }), 'GET');
    }

    sidecarApp.api('/api/health', () => handleRpc('health', {}, bridge), 'GET');
    sidecarApp.api('/api/update', () => handleRpc('getUpdateStatus', {}, bridge), 'GET');
    sidecarApp.api('/api/update', () => handleRpc('getUpdateStatus', {}, bridge), 'POST');
    sidecarApp.api('/api/update/check', (data) => handleRpc('checkUpdate', data || {}, bridge), 'POST');
    sidecarApp.api('/api/update/upgrade', (data) => handleRpc('performUpgrade', data || {}, bridge), 'POST');
    sidecarApp.api('/api/theme', (data) => handleRpc('getTheme', data || {}, bridge), 'GET');
    sidecarApp.api('/api/theme', (data) => handleRpc('getTheme', data || {}, bridge), 'POST');
    sidecarApp.api('/api/fx', () => handleRpc('getFx', {}, bridge), 'GET');
    sidecarApp.api('/api/fx/refresh', () => handleRpc('refreshFx', {}, bridge), 'POST');
    sidecarApp.api('/api/config', (data) => handleRpc('updateConfig', data || {}, bridge), 'POST');
    sidecarApp.api('/api/quota', (data) => handleRpc('getQuota', normalizeHttpQueryParams(data), bridge), 'GET');
    sidecarApp.api('/api/quota', (data) => handleRpc('getQuota', normalizeHttpQueryParams(data), bridge), 'POST');
    sidecarApp.api('/api/query', (data) => handleRpc('query', normalizeHttpQueryParams(data), bridge), 'GET');
    sidecarApp.api('/api/query', (data) => handleRpc('query', normalizeHttpQueryParams(data), bridge), 'POST');

    await sidecarApp.run();
  }

  const writeHeartbeat = () => {
    try {
      atomicWriteJson(runtimePath, {
        pid: process.pid,
        version: VERSION,
        startedAt,
        heartbeatAt: Date.now(),
        dataDir,
        hasWebUi: hasSidecarSdkEnv,
        webPort: Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) || 0,
        connectedTargets: bridge.getConnectedCount()
      });
    } catch {}
  };

  writeHeartbeat();
  const hbTimer = setInterval(writeHeartbeat, 5000);
  if (typeof hbTimer.unref === 'function') hbTimer.unref();

  // Warm up FX + dataset + proxy cache shortly after boot without contending with startup
  setTimeout(() => {
    void resolveProxyUrl().catch(() => {});
    void handleRpc('getFx', {}, bridge).catch(() => {});
    void getDataset(false).catch(() => {});
  }, 5000).unref?.();

  // Self-retire when sidecar ESM/UI files change on disk so Antigravity respawns fresh code
  const watchedPaths = [
    path.join(__dirname, 'server.mjs'),
    path.join(__dirname, 'cdp-bridge.mjs'),
    ...[
      'config.mjs',
      'diagnostics.mjs',
      'fx.mjs',
      'net-proxy.mjs',
      'parser.mjs',
      'pricing.mjs',
      'proto.mjs',
      'quota.mjs',
      'quota-cli.mjs',
      'sources.mjs',
      'updater.mjs',
      'version.mjs'
    ].map((f) => path.join(__dirname, fs.existsSync(path.join(__dirname, 'lib')) ? 'lib' : '../lib', f))
  ];
  const readCodeSig = () =>
    watchedPaths
      .map((p) => {
        try {
          const st = fs.statSync(p);
          return `${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch {
          return 'missing';
        }
      })
      .join('|');
  const bootCodeSig = readCodeSig();

  let updBootTimer = null;
  let updPollTimer = null;

  const shutdown = async () => {
    clearInterval(hbTimer);
    clearInterval(watchTimer);
    if (updBootTimer) clearTimeout(updBootTimer);
    if (updPollTimer) clearInterval(updPollTimer);
    flushDiskCacheSync(dataDir);
    bridge.stop();
    if (sidecarApp) {
      try {
        await sidecarApp.close();
      } catch {}
    }
    releaseLock();
    process.exit(0);
  };

  scheduleGracefulRestartFn = () => {
    setTimeout(() => void shutdown(), 700).unref?.();
  };

  const runScheduledUpdateCheck = async () => {
    if (updateCheckInFlight || updateUpgradeInFlight) return;
    const curCfg = loadDiagConfig(dataDir);
    updateCheckInFlight = true;
    let st;
    try {
      st = await checkForUpdate({ dataDir, currentVersion: VERSION, config: curCfg, force: false });
      void bridge.broadcastUpdateStatus(st);
    } finally {
      updateCheckInFlight = false;
    }
    if (st?.ok && st?.updateAvailable && !st?.incompatibleNode && curCfg.autoUpdate && !updateUpgradeInFlight) {
      updateUpgradeInFlight = true;
      void bridge.broadcastUpdateStatus({ ...st, upgrading: true });
      try {
        const upg = await performUpgrade({
          dataDir,
          currentVersion: VERSION,
          config: curCfg,
          inProcessSidecar: hasSidecarSdkEnv
        });
        if (upg?.status) void bridge.broadcastUpdateStatus(upg.status);
        if (upg?.ok && upg?.upgraded && hasSidecarSdkEnv) {
          scheduleGracefulRestartFn();
        }
      } finally {
        updateUpgradeInFlight = false;
      }
    }
  };
  updBootTimer = setTimeout(() => {
    void runScheduledUpdateCheck().catch(() => {});
  }, 30000);
  updBootTimer.unref?.();
  updPollTimer = setInterval(() => {
    void runScheduledUpdateCheck().catch(() => {});
  }, 6 * 60 * 60 * 1000);
  updPollTimer.unref?.();

  const watchTimer = setInterval(() => {
    if (updateUpgradeInFlight) return;
    const curSig = readCodeSig();
    if (curSig !== bootCodeSig && fs.existsSync(watchedPaths[0])) {
      const settled = watchedPaths.every((p) => {
        try {
          if (!fs.existsSync(p)) return true;
          return Date.now() - fs.statSync(p).mtimeMs >= 250;
        } catch {
          return false;
        }
      });
      if (settled) void shutdown();
    }
  }, 3000);
  if (typeof watchTimer.unref === 'function') watchTimer.unref();

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.on('exit', releaseLock);
}
