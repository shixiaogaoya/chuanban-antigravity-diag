import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let wslUncBackoffUntil = 0;
let cachedRunningWsl = { ok: false, distros: new Set(), probedAt: 0, promise: null };
let cachedRegWsl = { distros: [], probedAt: 0, promise: null };
let cachedWslDirs = { sig: '', dirs: [], probedAt: 0, ttlMs: 30000 };
let sqliteUriSupported = null;
let tmpSeq = 0;
let lastStaleSweepMs = 0;

export function isUncPath(p) {
  return typeof p === 'string' && (p.startsWith('\\\\') || p.startsWith('//'));
}

function parseWslRunningStdout(rawOut, exitCode = 0) {
  const buf = Buffer.isBuffer(rawOut) ? rawOut : Buffer.from(String(rawOut || ''), 'utf8');
  const text = (buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8')).replace(/^\uFEFF/, '');
  const running = new Set();
  if (exitCode === 0) {
    for (const line of text.split(/\r?\n/)) {
      const name = line.replace(/\0/g, '').trim();
      if (name && !/^docker-desktop/i.test(name) && /^[A-Za-z0-9._-]+$/.test(name)) {
        running.add(name.toLowerCase());
      }
    }
  }
  return running;
}

function parseWslLxssRegistryStdout(outText) {
  const distros = [];
  const out = String(outText || '');
  if (!out) return distros;
  const defMatch = out.match(/^\s*DefaultDistribution\s+REG_SZ\s+(\{[^\r\n]+\})/im);
  const defaultGuid = defMatch ? defMatch[1].trim().toLowerCase() : '';
  const byGuid = new Map();
  const blocks = out.split(/\r?\n(?=\s*HKEY_CURRENT_USER\\)/i);
  for (const blk of blocks) {
    const hdrMatch = blk.match(/\\Lxss\\(\{[^\\\r\n]+\})\s*$/im);
    if (!hdrMatch) continue;
    const guid = hdrMatch[1].trim().toLowerCase();
    const nameMatch = blk.match(/^\s*DistributionName\s+REG_SZ\s+([^\r\n]+)/im);
    if (!nameMatch) continue;
    const name = nameMatch[1].trim();
    if (!name || /^docker-desktop/i.test(name) || !/^[A-Za-z0-9._-]+$/.test(name)) continue;
    byGuid.set(guid, name);
  }
  if (defaultGuid && byGuid.has(defaultGuid)) {
    distros.push(byGuid.get(defaultGuid));
  } else {
    for (const name of byGuid.values()) {
      if (!distros.includes(name)) distros.push(name);
    }
  }
  return distros;
}

function queryRunningWslDistrosAsync() {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, distros: new Set() });
  const now = Date.now();
  if (now - cachedRunningWsl.probedAt < 30000 && cachedRunningWsl.probedAt > 0) {
    return Promise.resolve(cachedRunningWsl);
  }
  if (cachedRunningWsl.promise) return cachedRunningWsl.promise;
  const p = new Promise((resolve) => {
    execFile(
      'wsl.exe',
      ['--list', '--running', '--quiet'],
      {
        windowsHide: true,
        timeout: 1200,
        encoding: 'buffer',
        maxBuffer: 256 * 1024,
        env: { ...process.env, WSL_UTF8: '1' }
      },
      (err, stdout) => {
        const ts = Date.now();
        if (err && err.killed) {
          cachedRunningWsl = { ok: false, distros: new Set(), probedAt: ts, promise: null };
        } else if (err && typeof err.code !== 'number') {
          cachedRunningWsl = { ok: false, distros: new Set(), probedAt: ts, promise: null };
        } else {
          const code = err && typeof err.code === 'number' ? err.code : 0;
          cachedRunningWsl = {
            ok: code === 0,
            distros: parseWslRunningStdout(stdout, code),
            probedAt: ts,
            promise: null
          };
        }
        resolve(cachedRunningWsl);
      }
    );
  });
  cachedRunningWsl.promise = p;
  return p;
}

function queryWslRegistryDistrosAsync() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const now = Date.now();
  if (now - cachedRegWsl.probedAt < 60000 && cachedRegWsl.probedAt > 0) {
    return Promise.resolve(cachedRegWsl.distros);
  }
  if (cachedRegWsl.promise) return cachedRegWsl.promise;
  const p = new Promise((resolve) => {
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', '/s'],
      {
        windowsHide: true,
        encoding: 'buffer',
        timeout: 1500,
        maxBuffer: 512 * 1024
      },
      (err, stdout) => {
        const outStr = Buffer.isBuffer(stdout) ? stdout.toString('latin1') : String(stdout || '');
        const distros = !err && outStr ? parseWslLxssRegistryStdout(outStr) : cachedRegWsl.distros;
        cachedRegWsl = { distros, probedAt: Date.now(), promise: null };
        resolve(distros);
      }
    );
  });
  cachedRegWsl.promise = p;
  return p;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/**
 * Discover WSL2 conversation directories ONLY for already-running distros.
 * Never touches UNC paths for stopped distros (zero cold-wake guarantee).
 */
export async function discoverWslSourceEntries() {
  if (process.platform !== 'win32') return [];
  const now = Date.now();
  if (now < wslUncBackoffUntil) return [];

  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const wslStatePaths = [
    path.join(appData, 'Antigravity', 'wsl_state.json'),
    path.join(appData, 'Antigravity - Insiders', 'wsl_state.json')
  ];
  const envDistro = String(process.env.ANTIGRAVITY_WSL_DISTRO || '').trim();
  const validEnvDistro = envDistro && !/^docker-desktop/i.test(envDistro) && /^[A-Za-z0-9._-]+$/.test(envDistro)
    ? envDistro
    : '';

  let hasWslConfig = Boolean(validEnvDistro);
  let persistedDistro = '';
  for (const p of wslStatePaths) {
    if (fs.existsSync(p)) {
      hasWslConfig = true;
      const st = readJsonSafe(p);
      const d = String(st?.distro || st?.distroName || st?.defaultDistro || '').trim();
      if (d && !/^docker-desktop/i.test(d) && /^[A-Za-z0-9._-]+$/.test(d)) {
        persistedDistro = d;
        break;
      }
    }
  }
  if (!hasWslConfig) return [];

  const runningRes = await queryRunningWslDistrosAsync();
  if (!runningRes.ok || runningRes.distros.size === 0) {
    return [];
  }

  let candidateDistros = [];
  if (validEnvDistro || persistedDistro) {
    candidateDistros = [validEnvDistro || persistedDistro];
  } else {
    candidateDistros = await queryWslRegistryDistrosAsync();
  }

  candidateDistros = candidateDistros.filter((d) => runningRes.distros.has(d.toLowerCase()));
  if (candidateDistros.length === 0) return [];

  const sig = `${candidateDistros.join(',')}|${[...runningRes.distros].sort().join(',')}`;
  if (cachedWslDirs.sig === sig && now - cachedWslDirs.probedAt < cachedWslDirs.ttlMs) {
    return cachedWslDirs.dirs;
  }

  const results = [];
  const t0 = Date.now();
  const checkSlow = () => {
    if (Date.now() - t0 > 2500) {
      wslUncBackoffUntil = Date.now() + 45000;
      return true;
    }
    return false;
  };

  const seenConvDirs = new Set();
  const subTargets = [
    ['.gemini', 'antigravity'],
    ['.gemini', 'antigravity-cli']
  ];

  try {
    outer: for (const distro of candidateDistros) {
      for (const uncHost of ['wsl.localhost', 'wsl$']) {
        const distroRoot = `\\\\${uncHost}\\${distro}`;
        if (!fs.existsSync(distroRoot)) {
          if (checkSlow()) break outer;
          continue;
        }
        const roots = [];
        const homeRoot = path.join(distroRoot, 'home');
        if (fs.existsSync(homeRoot)) {
          try {
            for (const u of fs.readdirSync(homeRoot)) {
              roots.push(path.join(homeRoot, u));
            }
          } catch {}
        }
        roots.push(path.join(distroRoot, 'root'));

        let matchedDistro = false;
        for (const userHome of roots) {
          for (const sub of subTargets) {
            const baseDir = path.join(userHome, ...sub);
            const convDir = path.join(baseDir, 'conversations');
            if (fs.existsSync(convDir) && !seenConvDirs.has(convDir)) {
              seenConvDirs.add(convDir);
              matchedDistro = true;
              results.push({
                source: 'wsl',
                label: `wsl:${distro}`,
                conversationsDir: convDir,
                summariesDbPath: path.join(baseDir, 'conversation_summaries.db')
              });
            }
          }
        }
        if (checkSlow()) break outer;
        if (matchedDistro) break;
      }
    }
  } catch {
    wslUncBackoffUntil = Date.now() + 45000;
  }

  cachedWslDirs = {
    sig,
    dirs: results,
    probedAt: Date.now(),
    ttlMs: results.length > 0 ? 60000 : 30000
  };
  return results;
}

export async function discoverConversationSources(homeDir = os.homedir()) {
  const sources = [];
  const seenDirs = new Set();
  const candidates = [
    { source: 'desktop', label: 'desktop', baseDir: path.join(homeDir, '.gemini', 'antigravity') },
    { source: 'desktop', label: 'desktop-insiders', baseDir: path.join(homeDir, '.gemini', 'antigravity-insiders') },
    { source: 'cli', label: 'cli', baseDir: path.join(homeDir, '.gemini', 'antigravity-cli') }
  ];

  const hostHome = String(process.env.ANTIGRAVITY_HOST_HOME || '').trim();
  if (homeDir === os.homedir() && hostHome && fs.existsSync(hostHome)) {
    candidates.push(
      { source: 'desktop', label: 'host-desktop', baseDir: path.join(hostHome, '.gemini', 'antigravity') },
      { source: 'desktop', label: 'host-insiders', baseDir: path.join(hostHome, '.gemini', 'antigravity-insiders') },
      { source: 'cli', label: 'host-cli', baseDir: path.join(hostHome, '.gemini', 'antigravity-cli') }
    );
  }

  for (const item of candidates) {
    const convDir = path.join(item.baseDir, 'conversations');
    const resolved = path.resolve(convDir);
    if (seenDirs.has(resolved)) continue;
    if (fs.existsSync(convDir)) {
      seenDirs.add(resolved);
      sources.push({
        source: item.source,
        label: item.label,
        conversationsDir: convDir,
        summariesDbPath: path.join(item.baseDir, 'conversation_summaries.db')
      });
    }
  }

  const wslSources = await discoverWslSourceEntries();
  for (const ws of wslSources) {
    const resolved = path.resolve(ws.conversationsDir);
    if (!seenDirs.has(resolved)) {
      seenDirs.add(resolved);
      sources.push(ws);
    }
  }
  return sources;
}

export function getDbFileSig(dbPath) {
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const walSt = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walPart = walSt ? `${walSt.mtimeMs}:${walSt.size}` : '0:0';
    return {
      mtimeMs: st.mtimeMs,
      size: st.size,
      walSize: walSt?.size || 0,
      sig: `${st.mtimeMs}:${st.size}|${walPart}`
    };
  } catch {
    return null;
  }
}

function canUseSqliteFileUri() {
  if (sqliteUriSupported !== null) return sqliteUriSupported;
  let probeDb = null;
  try {
    probeDb = new DatabaseSync('file::memory:?cache=shared', { readOnly: false });
    sqliteUriSupported = true;
  } catch {
    sqliteUriSupported = false;
  } finally {
    try {
      probeDb?.close();
    } catch {}
  }
  return sqliteUriSupported;
}

function buildSqliteImmutableUncUri(uncDbPath) {
  let normalized = String(uncDbPath || '').replace(/\\/g, '/');
  if (normalized.startsWith('//?/UNC/')) {
    normalized = '//' + normalized.slice(8);
  }
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded}?immutable=1`;
}

function sweepStaleTmpFiles() {
  const now = Date.now();
  if (now - lastStaleSweepMs < 120000) return;
  lastStaleSweepMs = now;
  try {
    const tmpDir = os.tmpdir();
    for (const name of fs.readdirSync(tmpDir)) {
      if (!name.startsWith('ag-diag-wsl-')) continue;
      const full = path.join(tmpDir, name);
      try {
        const st = fs.statSync(full, { throwIfNoEntry: false });
        if (st && now - st.mtimeMs > 600000) {
          fs.unlinkSync(full);
        }
      } catch {}
    }
  } catch {}
}

export function withReadOnlyDb(dbPath, timeoutMs, fn) {
  if (!isUncPath(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: timeoutMs });
    try {
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {}
    }
  }

  const walPath = `${dbPath}-wal`;
  let hasActiveWal = false;
  try {
    const wst = fs.statSync(walPath, { throwIfNoEntry: false });
    hasActiveWal = Boolean(wst && wst.size > 0);
  } catch {}

  if (!hasActiveWal && canUseSqliteFileUri()) {
    let immDb = null;
    try {
      immDb = new DatabaseSync(buildSqliteImmutableUncUri(dbPath), { readOnly: true, timeout: timeoutMs });
      const out = fn(immDb);
      immDb.close();
      immDb = null;
      return out;
    } catch {
      try {
        immDb?.close();
      } catch {}
    }
  }

  sweepStaleTmpFiles();
  tmpSeq = (tmpSeq + 1) % 1000000;
  const tmpBase = path.join(os.tmpdir(), `ag-diag-wsl-${process.pid}-${tmpSeq}.db`);
  let tmpDb = null;
  try {
    fs.copyFileSync(dbPath, tmpBase);
    if (hasActiveWal) {
      try {
        fs.copyFileSync(walPath, `${tmpBase}-wal`);
      } catch (walErr) {
        if (walErr?.code === 'ENOENT') {
          fs.copyFileSync(dbPath, tmpBase);
        }
      }
    }
    tmpDb = new DatabaseSync(tmpBase, { readOnly: true, timeout: timeoutMs });
    return fn(tmpDb);
  } finally {
    try {
      tmpDb?.close();
    } catch {}
    for (const sfx of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(`${tmpBase}${sfx}`)) fs.unlinkSync(`${tmpBase}${sfx}`);
      } catch {}
    }
  }
}
