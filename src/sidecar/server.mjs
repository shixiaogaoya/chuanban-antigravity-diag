import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdpDiagBridge } from './cdp-bridge.mjs';

const libBase = fs.existsSync(new URL('./lib/config.mjs', import.meta.url)) ? './lib' : '../lib';
const [
  { atomicWriteJson, loadDiagConfig, saveDiagConfig },
  { queryDiagnosticsDataset },
  { getFxRate },
  { collectAllConversations, flushDiskCacheSync },
  { loadChuanbanTokenPricing }
] = await Promise.all([
  import(`${libBase}/config.mjs`),
  import(`${libBase}/diagnostics.mjs`),
  import(`${libBase}/fx.mjs`),
  import(`${libBase}/parser.mjs`),
  import(`${libBase}/pricing.mjs`)
]);

const VERSION = '1.0.0';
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

const args = new Set(process.argv.slice(2));
const lockPath = path.join(dataDir, 'runtime.lock');
const runtimePath = path.join(dataDir, 'runtime.json');

let cachedDataset = null;
let cachedDatasetAtMs = 0;
let inflightDatasetPromise = null;

async function getDataset(force = false) {
  const now = Date.now();
  if (!force && cachedDataset && now - cachedDatasetAtMs < 15000) {
    return cachedDataset;
  }
  if (!force && inflightDatasetPromise) {
    return inflightDatasetPromise;
  }
  const job = collectAllConversations({ dataDir, force })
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
  if (!force) {
    inflightDatasetPromise = job;
  }
  return job;
}

async function handleRpc(method, params = {}) {
  const config = loadDiagConfig(dataDir);
  const customPricing = loadChuanbanTokenPricing();

  if (method === 'ping') {
    return {
      version: VERSION,
      pid: process.pid,
      dataDir,
      config
    };
  }

  if (method === 'getFx') {
    const fx = await getFxRate(dataDir, config, { force: false });
    return { fx, config };
  }

  if (method === 'refreshFx') {
    const fx = await getFxRate(dataDir, config, { force: true });
    return { fx, config };
  }

  if (method === 'updateConfig') {
    const next = saveDiagConfig(dataDir, params || {});
    const fx = await getFxRate(dataDir, next, { force: false });
    return { config: next, fx };
  }

  if (method === 'query') {
    const force = params?.force === 'hard' ? 'hard' : Boolean(params?.force);
    const [dataset, fx] = await Promise.all([getDataset(force), getFxRate(dataDir, config, { force: false })]);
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
    onRpc: handleRpc,
    onLog: (m) => console.error('[diag-self-test]', m)
  });
  bridge.start(1000);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && bridge.getConnectedCount() === 0) {
    await new Promise((r) => setTimeout(r, 250));
  }
  const connected = bridge.getConnectedCount();
  const scan = await handleRpc('query', { rangePreset: '30d', pageSize: 10, page: 1 });
  bridge.stop();
  console.log(
    JSON.stringify(
      {
        ok: true,
        connectedHostTargets: connected,
        scannedDbs: scan.scanStats.scannedDbs,
        totalCalls: scan.summary.totalCalls,
        compactionCalls: scan.summary.compactionCalls,
        cacheDropCalls: scan.summary.cacheDropCalls,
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

if (args.has('--smoke-scan')) {
  await runSmokeScan();
  process.exit(0);
}

if (args.has('--self-test')) {
  await runSelfTest();
  process.exit(0);
}

if (!acquireLock()) {
  console.error('[chuanban-diag] another sidecar instance is already active; exiting.');
  process.exit(0);
}

const startedAt = Date.now();
const bridge = new CdpDiagBridge({
  onRpc: handleRpc,
  onLog: (m) => console.log(`[chuanban-diag] ${m}`)
});
bridge.start(2500);

const writeHeartbeat = () => {
  try {
    atomicWriteJson(runtimePath, {
      pid: process.pid,
      version: VERSION,
      startedAt,
      heartbeatAt: Date.now(),
      dataDir,
      connectedTargets: bridge.getConnectedCount()
    });
  } catch {}
};

writeHeartbeat();
const hbTimer = setInterval(writeHeartbeat, 5000);
if (typeof hbTimer.unref === 'function') hbTimer.unref();

// Warm up FX + dataset shortly after boot without contending with startup
setTimeout(() => {
  void handleRpc('getFx').catch(() => {});
  void getDataset(false).catch(() => {});
}, 5000).unref?.();

const shutdown = () => {
  clearInterval(hbTimer);
  flushDiskCacheSync(dataDir);
  bridge.stop();
  releaseLock();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', releaseLock);
