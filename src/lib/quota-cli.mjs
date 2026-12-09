/**
 * Official Antigravity CLI (`agy usage --json`) quota reader (Zero-CDP path).
 *
 * - Uses `execFile` with fixed argv (`['usage', '--json']`) and zero shell interpolation.
 * - Rejects `%` / `"` in Windows `.cmd`/`.bat` paths before invoking `cmd.exe /d /s /c`.
 * - Enforces 60s TTL cache, 15s min force interval, 5s min failure backoff, and in-flight deduplication.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeBankedResets, normalizeQuotaGroups } from './quota.mjs';

export const CLI_QUOTA_CACHE_TTL_MS = 60_000;
export const CLI_MIN_FORCE_INTERVAL_MS = 15_000;
export const CLI_MIN_FAIL_INTERVAL_MS = 5_000;
export const CLI_EXEC_TIMEOUT_MS = 12_000;

let cachedSnapshot = null;
let cachedAtMs = 0;
let lastSuccessAttemptAtMs = 0;
let lastFailAtMs = 0;
let lastFailErrorCode = 'cli_error';
let lastFailError = '';
let inFlightPromise = null;
let resolvedBinaryCache = null;

export function resetCliQuotaCacheForTests() {
  cachedSnapshot = null;
  cachedAtMs = 0;
  lastSuccessAttemptAtMs = 0;
  lastFailAtMs = 0;
  lastFailErrorCode = 'cli_error';
  lastFailError = '';
  inFlightPromise = null;
  resolvedBinaryCache = null;
}

export function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') {
      if (!/\.(exe|cmd|bat)$/i.test(p)) return false;
      if (/\.(cmd|bat)$/i.test(p) && /[%"]/.test(p)) return false;
      return true;
    }
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary() {
  if (resolvedBinaryCache && (resolvedBinaryCache.bare || isExecutableFile(resolvedBinaryCache.cmd))) {
    return resolvedBinaryCache;
  }
  const home = os.homedir();
  const candidates = [];

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
      path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'bin', 'agy.exe'),
      path.join(home, '.local', 'bin', 'agy.exe'),
      path.join(appData, 'npm', 'agy.cmd')
    );
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      '/usr/bin/agy',
      path.join(home, '.npm-global', 'bin', 'agy'),
      path.join(home, '.bun', 'bin', 'agy'),
      path.join(home, '.volta', 'bin', 'agy'),
      path.join(home, '.asdf', 'shims', 'agy')
    );
  }

  const pathEnv = String(process.env.PATH || process.env.Path || '');
  const sep = process.platform === 'win32' ? ';' : ':';
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  for (const dir of pathEnv.split(sep)) {
    const d = dir.trim().replace(/^"+|"+$/g, '');
    if (!d) continue;
    for (const n of names) {
      candidates.push(path.join(d, n));
    }
  }

  for (const cand of candidates) {
    if (isExecutableFile(cand)) {
      resolvedBinaryCache = { cmd: cand, bare: false };
      return resolvedBinaryCache;
    }
  }

  resolvedBinaryCache = { cmd: process.platform === 'win32' ? 'agy.exe' : 'agy', bare: true };
  return resolvedBinaryCache;
}

function tryParseJsonFromOutput(trimmed) {
  try {
    return JSON.parse(trimmed);
  } catch {}
  const lastBrace = trimmed.lastIndexOf('}');
  if (lastBrace < 0) return null;
  for (let idx = trimmed.indexOf('{'); idx >= 0 && idx < lastBrace; idx = trimmed.indexOf('{', idx + 1)) {
    try {
      return JSON.parse(trimmed.slice(idx, lastBrace + 1));
    } catch {}
  }
  return null;
}

export function parseUsageJsonPayload(stdoutText) {
  const trimmed = String(stdoutText || '').trim();
  if (!trimmed) {
    throw Object.assign(new Error('Empty response from agy usage'), { code: 'cli_empty' });
  }
  const parsed = tryParseJsonFromOutput(trimmed);
  if (!parsed || typeof parsed !== 'object') {
    throw Object.assign(new Error('Invalid JSON output from agy usage'), { code: 'cli_parse_error' });
  }

  if (parsed?.status && String(parsed.status).toUpperCase() !== 'SUCCESS') {
    const msg = parsed?.error || parsed?.response || `agy usage returned status ${parsed.status}`;
    throw Object.assign(new Error(String(msg)), { code: 'cli_status_error' });
  }

  const data = parsed?.command?.data || parsed?.data || parsed;
  const groups = normalizeQuotaGroups(Array.isArray(data?.groups) ? data.groups : []);
  const bankedResets = normalizeBankedResets(data?.banked_resets || data?.bankedResets || []);

  return {
    description: String(data?.description || ''),
    groups,
    bankedResets
  };
}

export function runAgyUsageSubprocess({ execFileImpl = execFile, resolveBinaryImpl = resolveAgyBinary } = {}) {
  const bin = resolveBinaryImpl();
  return new Promise((resolve, reject) => {
    const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin.cmd);
    const execCmd = isWinBatch ? process.env.ComSpec || 'cmd.exe' : bin.cmd;
    const execArgs = isWinBatch ? ['/d', '/s', '/c', `""${bin.cmd}" usage --json"`] : ['usage', '--json'];

    const env = { ...process.env, NO_COLOR: '1' };
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const home = os.homedir();
      const extraPaths = [
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.bun', 'bin')
      ];
      const existing = String(env.PATH || '');
      const missing = extraPaths.filter((p) => !existing.split(':').includes(p));
      if (missing.length > 0) {
        env.PATH = [...missing, existing].filter(Boolean).join(':');
      }
    }

    let timedOut = false;
    let killTimer = null;
    const child = execFileImpl(
      execCmd,
      execArgs,
      {
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
        env
      },
      (err, stdout, stderr) => {
        if (killTimer) clearTimeout(killTimer);
        if (err) {
          const stderrStr = String(stderr || '').trim();
          const stdoutStr = String(stdout || '').trim();
          let stdoutIsJson = false;
          if (stdoutStr.startsWith('{') && stdoutStr.endsWith('}')) {
            try {
              const p = JSON.parse(stdoutStr);
              if (p && typeof p === 'object') stdoutIsJson = true;
            } catch {}
          }
          const outputLower = (stdoutIsJson ? stderrStr : `${stderrStr} ${stdoutStr}`).toLowerCase();
          const combinedLower = `${err.message || ''} ${outputLower}`.toLowerCase();

          if (err.code === 'ENOENT') {
            resolvedBinaryCache = null;
            return reject(Object.assign(new Error('agy CLI not found'), { code: 'cli_not_found' }));
          }
          if (timedOut || err.killed || err.signal === 'SIGTERM' || combinedLower.includes('timed out')) {
            return reject(Object.assign(new Error('agy usage timed out'), { code: 'cli_timeout' }));
          }
          if (
            outputLower.includes('unknown command') ||
            outputLower.includes('unknown subcommand') ||
            outputLower.includes('unrecognized subcommand') ||
            outputLower.includes('unrecognized option') ||
            outputLower.includes('unknown flag') ||
            outputLower.includes('unexpected argument') ||
            outputLower.includes('flag provided but not defined')
          ) {
            return reject(
              Object.assign(new Error('agy CLI version does not support `agy usage --json` (requires >= 1.5.22)'), {
                code: 'cli_outdated'
              })
            );
          }
          if (
            /not logged in|please (?:log ?in|sign in)|unauthenticated|not signed in|authentication required/i.test(
              outputLower
            )
          ) {
            return reject(Object.assign(new Error('agy CLI is not signed in'), { code: 'cli_not_logged_in' }));
          }
          return reject(
            Object.assign(new Error(stderrStr || err.message || 'agy usage failed'), { code: 'cli_error' })
          );
        }
        try {
          const parsed = parseUsageJsonPayload(stdout);
          resolve({
            ...parsed,
            binaryPath: bin.cmd
          });
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );

    killTimer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child?.pid) {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          });
          killer.unref();
        } catch {}
      }
      try {
        child?.kill?.('SIGTERM');
      } catch {}
    }, CLI_EXEC_TIMEOUT_MS);
    if (typeof killTimer.unref === 'function') killTimer.unref();
  });
}

export function getCachedCliQuotaStatus(nowMs = Date.now()) {
  if (!cachedSnapshot) {
    return {
      ok: true,
      hasData: false,
      source: 'agy-cli',
      fetchedAtMs: 0,
      cooldownRemainingSec: 0,
      quota: null
    };
  }
  const ageMs = nowMs - cachedAtMs;
  const cooldownRemainingSec = Math.max(
    0,
    Math.ceil((CLI_MIN_FORCE_INTERVAL_MS - (nowMs - lastSuccessAttemptAtMs)) / 1000)
  );
  return {
    ok: true,
    hasData: true,
    fromCache: true,
    stale: ageMs > CLI_QUOTA_CACHE_TTL_MS,
    source: 'agy-cli',
    fetchedAtMs: cachedAtMs,
    cooldownRemainingSec,
    quota: cachedSnapshot
  };
}

export async function fetchOfficialQuotaCli({
  force = false,
  execFileImpl = execFile,
  resolveBinaryImpl = resolveAgyBinary,
  nowMs = Date.now()
} = {}) {
  if (inFlightPromise) {
    return inFlightPromise;
  }

  if (cachedSnapshot && !force && nowMs - cachedAtMs < CLI_QUOTA_CACHE_TTL_MS) {
    return {
      ok: true,
      hasData: true,
      fromCache: true,
      source: 'agy-cli',
      fetchedAtMs: cachedAtMs,
      cooldownRemainingSec: Math.max(
        0,
        Math.ceil((CLI_MIN_FORCE_INTERVAL_MS - (nowMs - lastSuccessAttemptAtMs)) / 1000)
      ),
      quota: cachedSnapshot
    };
  }

  if (cachedSnapshot && lastSuccessAttemptAtMs > 0 && nowMs - lastSuccessAttemptAtMs < CLI_MIN_FORCE_INTERVAL_MS) {
    return {
      ok: true,
      hasData: true,
      fromCache: true,
      throttled: true,
      source: 'agy-cli',
      fetchedAtMs: cachedAtMs,
      cooldownRemainingSec: Math.max(
        1,
        Math.ceil((CLI_MIN_FORCE_INTERVAL_MS - (nowMs - lastSuccessAttemptAtMs)) / 1000)
      ),
      quota: cachedSnapshot
    };
  }

  if (lastFailAtMs > 0 && nowMs - lastFailAtMs < CLI_MIN_FAIL_INTERVAL_MS) {
    return {
      ok: false,
      hasData: Boolean(cachedSnapshot),
      throttled: true,
      errorCode: lastFailErrorCode,
      error: lastFailError || 'Failed to query quota via agy CLI',
      source: 'agy-cli',
      fetchedAtMs: cachedAtMs,
      cooldownRemainingSec: Math.max(1, Math.ceil((CLI_MIN_FAIL_INTERVAL_MS - (nowMs - lastFailAtMs)) / 1000)),
      quota: cachedSnapshot
    };
  }

  inFlightPromise = (async () => {
    try {
      const data = await runAgyUsageSubprocess({ execFileImpl, resolveBinaryImpl });
      const finishedAt = Date.now();
      cachedSnapshot = data;
      cachedAtMs = finishedAt;
      lastSuccessAttemptAtMs = finishedAt;
      lastFailAtMs = 0;
      lastFailError = '';
      return {
        ok: true,
        hasData: true,
        fromCache: false,
        source: 'agy-cli',
        fetchedAtMs: cachedAtMs,
        cooldownRemainingSec: Math.ceil(CLI_MIN_FORCE_INTERVAL_MS / 1000),
        quota: cachedSnapshot
      };
    } catch (err) {
      lastFailAtMs = Date.now();
      lastFailErrorCode = err?.code || 'cli_error';
      lastFailError = err?.message || 'Failed to query quota via agy CLI';
      return {
        ok: false,
        hasData: Boolean(cachedSnapshot),
        errorCode: lastFailErrorCode,
        error: lastFailError,
        source: 'agy-cli',
        fetchedAtMs: cachedAtMs,
        cooldownRemainingSec: Math.ceil(CLI_MIN_FAIL_INTERVAL_MS / 1000),
        quota: cachedSnapshot
      };
    } finally {
      inFlightPromise = null;
    }
  })();

  return inFlightPromise;
}
