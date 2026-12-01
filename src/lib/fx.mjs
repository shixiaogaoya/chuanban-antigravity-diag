import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './config.mjs';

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

function isValidCnyRate(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 4 && val <= 12;
}

export function readFxCache(dataDir) {
  const cachePath = path.join(dataDir, 'fx-rate.json');
  try {
    if (!fs.existsSync(cachePath)) return null;
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || !isValidCnyRate(Number(raw.rate))) return null;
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
  { force = false, nowMs = Date.now(), fetchImpl = globalThis.fetch } = {}
) {
  const fallbackRate = isValidCnyRate(Number(config?.fxFallbackRate)) ? Number(config.fxFallbackRate) : 7.25;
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

  let lastError = '';
  if (typeof fetchImpl === 'function') {
    for (const provider of FX_PROVIDERS) {
      try {
        const res = await fetchImpl(provider.url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(6000)
        });
        if (!res || !res.ok) {
          lastError = `${provider.name}: HTTP ${res?.status || 'error'}`;
          continue;
        }
        const json = await res.json();
        const rate = Number(provider.extract(json));
        if (!isValidCnyRate(rate)) {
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

  if (cached && isValidCnyRate(cached.rate)) {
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
}
