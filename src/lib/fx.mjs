import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './config.mjs';
import { execFileAsync, resolveProxyUrl } from './net-proxy.mjs';

export const FX_TTL_MS = 86400 * 1000;

const FX_PROVIDERS = [
  {
    name: 'open.er-api',
    url: 'https://open.er-api.com/v6/latest/USD',
    extract: (d) => d?.rates?.CNY
  },
  {
    name: 'frankfurter',
    url: 'https://api.frankfurter.dev/v1/latest?from=USD&to=CNY',
    extract: (d) => d?.rates?.CNY
  },
  {
    name: 'currency-api',
    url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
    extract: (d) => d?.usd?.cny
  }
];

const inflightFxByDir = new Map();

function isValidLiveCnyRate(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 4 && val <= 12;
}

function isValidFallbackRate(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 1 && val <= 30;
}

async function fetchJsonViaProxyOrFetch(urlStr, proxyUrl, fetchImpl) {
  if (proxyUrl) {
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const cr = await execFileAsync(
      curlBin,
      ['-sSL', '--connect-timeout', '3', '--max-time', '6', '--proxy', proxyUrl, '-H', 'Accept: application/json', '-w', '\n__HTTP_CODE__:%{http_code}', urlStr],
      { timeout: 7500 }
    );
    const marker = '\n__HTTP_CODE__:';
    const idx = cr.stdout.lastIndexOf(marker);
    if (idx !== -1) {
      const body = cr.stdout.slice(0, idx);
      const status = parseInt(cr.stdout.slice(idx + marker.length).trim(), 10) || 0;
      if (status >= 200 && status < 300) {
        return { ok: true, status, json: JSON.parse(body) };
      }
      return { ok: false, status, error: `HTTP ${status}` };
    }
    if (cr.code !== 'ENOENT') {
      return { ok: false, status: 0, error: cr.stderr.trim() || `curl_${cr.code}` };
    }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, error: 'fetch unavailable' };
  }
  const res = await fetchImpl(urlStr, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6000)
  });
  if (!res || !res.ok) {
    return { ok: false, status: res?.status || 0, error: `HTTP ${res?.status || 'error'}` };
  }
  return { ok: true, status: res.status, json: await res.json() };
}

export function readFxCache(dataDir) {
  const cachePath = path.join(dataDir, 'fx-rate.json');
  try {
    if (!fs.existsSync(cachePath)) return null;
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object' || !isValidLiveCnyRate(Number(raw.rate))) return null;
    return {
      rate: Math.round(Number(raw.rate) * 10000) / 10000,
      updatedAtMs: Number(raw.updatedAtMs) || 0,
      source: String(raw.source || 'cache'),
      stale: Boolean(raw.stale),
      lastError: String(raw.lastError || '')
    };
  } catch {
    return null;
  }
}

export async function getFxRate(
  dataDir,
  config,
  { force = false, nonBlocking = false, nowMs = Date.now(), fetchImpl = globalThis.fetch } = {}
) {
  const rawFb = Number(config?.fxFallbackRate);
  const fallbackRate = isValidFallbackRate(rawFb) ? Math.round(rawFb * 10000) / 10000 : 7.25;
  const manual = Number(config?.fxManualRate);
  if (Number.isFinite(manual) && manual >= 1 && manual <= 30) {
    return {
      rate: Math.round(manual * 10000) / 10000,
      mode: 'manual',
      source: 'manual',
      updatedAtMs: nowMs,
      stale: false,
      lastError: ''
    };
  }

  const cached = readFxCache(dataDir);
  if (!force && cached && cached.updatedAtMs > 0 && nowMs - cached.updatedAtMs < FX_TTL_MS && !cached.stale) {
    return {
      ...cached,
      mode: 'auto',
      stale: false
    };
  }

  const dirKey = dataDir || '__default__';

  if (nonBlocking && !force) {
    if (!inflightFxByDir.has(dirKey)) {
      void getFxRate(dataDir, config, { force: true, nonBlocking: false, nowMs, fetchImpl }).catch(() => {});
    }
    if (cached && isValidLiveCnyRate(cached.rate)) {
      return {
        ...cached,
        mode: 'auto',
        stale: true
      };
    }
    return {
      rate: fallbackRate,
      mode: 'fallback',
      source: 'fallback',
      updatedAtMs: 0,
      stale: true,
      lastError: ''
    };
  }

  if (inflightFxByDir.has(dirKey)) {
    return inflightFxByDir.get(dirKey);
  }

  const job = (async () => {
    let lastError = '';
    const proxyUrl = fetchImpl === globalThis.fetch ? await resolveProxyUrl().catch(() => '') : '';
    if (typeof fetchImpl === 'function' || proxyUrl) {
      for (const provider of FX_PROVIDERS) {
        try {
          const r = await fetchJsonViaProxyOrFetch(provider.url, proxyUrl, fetchImpl);
          if (!r.ok) {
            lastError = `${provider.name}: ${r.error}`;
            continue;
          }
          const rate = Number(provider.extract(r.json));
          if (!isValidLiveCnyRate(rate)) {
            lastError = `${provider.name}: invalid rate`;
            continue;
          }
          const fresh = {
            rate: Math.round(rate * 10000) / 10000,
            updatedAtMs: nowMs,
            source: provider.name,
            stale: false,
            lastError: ''
          };
          try {
            atomicWriteJson(path.join(dataDir, 'fx-rate.json'), fresh);
          } catch {}
          return { ...fresh, mode: 'auto' };
        } catch (err) {
          lastError = `${provider.name}: ${err?.message || String(err)}`;
        }
      }
    } else {
      lastError = 'fetch unavailable';
    }

    if (cached && isValidLiveCnyRate(cached.rate)) {
      return {
        ...cached,
        mode: 'auto',
        stale: true,
        lastError: lastError || cached.lastError
      };
    }

    return {
      rate: fallbackRate,
      mode: 'fallback',
      source: 'fallback',
      updatedAtMs: 0,
      stale: true,
      lastError: lastError || 'offline fallback'
    };
  })().finally(() => {
    if (inflightFxByDir.get(dirKey) === job) {
      inflightFxByDir.delete(dirKey);
    }
  });

  inflightFxByDir.set(dirKey, job);
  return job;
}
