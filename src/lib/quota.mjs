import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './config.mjs';

export const QUOTA_TTL_MS = 60000;

export function readBucketFraction(b) {
  if (!b || typeof b !== 'object') return null;
  const rem = b.remaining;
  if (rem && typeof rem === 'object') {
    if (rem.case === 'remainingFraction' && typeof rem.value === 'number') {
      return Math.max(0, Math.min(1, rem.value));
    }
    if (rem.case === 'remainingPercent' && typeof rem.value === 'number') {
      return Math.max(0, Math.min(1, rem.value / 100));
    }
    if (rem.case === 'isExhausted' && rem.value) return 0;
    if (typeof rem.value === 'number') return Math.max(0, Math.min(1, rem.value));
  }
  if (typeof b.remainingFraction === 'number') {
    return Math.max(0, Math.min(1, b.remainingFraction));
  }
  return null;
}

export function readResetSec(rt) {
  if (!rt) return null;
  if (typeof rt === 'number' && Number.isFinite(rt)) {
    return rt > 1e12 ? Math.floor(rt / 1000) : Math.floor(rt);
  }
  if (typeof rt === 'string') {
    const s = rt.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    }
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  if (typeof rt === 'object') {
    const sec = Number(rt.seconds ?? rt.resetSec);
    if (Number.isFinite(sec) && sec > 0) return Math.floor(sec);
  }
  return null;
}

export function mapGroupToPoolKey(displayName) {
  const low = String(displayName || '').toLowerCase();
  if (low.includes('argon')) return 'Argon';
  if (low.includes('claude') || low.includes('gpt') || low.includes('oss')) return 'Claude';
  return 'Gemini';
}

export function normalizeQuotaGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  return rawGroups
    .filter((g) => g && typeof g === 'object')
    .map((g) => {
      const displayName = String(g.displayName || '').trim() || 'Quota';
      const buckets = Array.isArray(g.buckets)
        ? g.buckets.map((b) => {
            const bid = String(b?.bucketId || '').trim();
            const winRaw = String(b?.window || '').toLowerCase();
            const hay = `${winRaw} ${bid} ${b?.displayName || ''}`.toLowerCase();
            const win = /5h|five.?hour|5.?hour/.test(hay) ? '5h' : /week|7d/.test(hay) ? 'weekly' : winRaw || 'other';
            return {
              bucketId: bid,
              window: win,
              remainingFraction: readBucketFraction(b),
              resetSec: readResetSec(b?.resetTime ?? b?.resetSec)
            };
          })
        : [];
      return {
        displayName,
        poolKey: mapGroupToPoolKey(displayName),
        buckets
      };
    });
}

export function hasExpiredQuotaBucket(quotaState, nowSec = Math.floor(Date.now() / 1000)) {
  const groups = quotaState?.groups || [];
  for (const g of groups) {
    for (const b of g.buckets || []) {
      if (b?.resetSec > 0 && b.resetSec <= nowSec) return true;
    }
  }
  return false;
}

export function buildHostQuotaExpression(useForce = false) {
  const forceArg = useForce ? 'true' : 'false';
  return `(async () => {
  try {
    const rootEl =
      document.getElementById('root') ||
      document.getElementById('react-app') ||
      document.body?.firstElementChild ||
      null;
    if (!rootEl) return { ok: false, reason: 'no_root' };

    let rootFiber = null;
    for (const k of Object.keys(rootEl)) {
      if (k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')) {
        const cand = rootEl[k];
        if (cand && typeof cand === 'object') {
          rootFiber = cand.current || cand;
          break;
        }
      }
    }
    if (!rootFiber) return { ok: false, reason: 'no_fiber' };

    let cloudCodeService = null;
    let authService = null;
    let fiberUserStatus = null;
    const visited = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
    const queue = [rootFiber];
    let head = 0;
    let steps = 0;
    const startMs = performance?.now ? performance.now() : Date.now();

    const inspectBag = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 2) return;
      if (!cloudCodeService && typeof obj.retrieveUserQuotaSummary === 'function') {
        cloudCodeService = obj;
      }
      if (
        !authService &&
        (typeof obj._lsClient === 'object' ||
          typeof obj.getUserStatus === 'function' ||
          typeof obj.getAuthState === 'function')
      ) {
        authService = obj;
      }
      if (obj.core && typeof obj.core === 'object') {
        if (!cloudCodeService && typeof obj.core.retrieveUserQuotaSummary === 'function') {
          cloudCodeService = obj.core;
        } else if (
          !cloudCodeService &&
          obj.core.cloudCodeService &&
          typeof obj.core.cloudCodeService.retrieveUserQuotaSummary === 'function'
        ) {
          cloudCodeService = obj.core.cloudCodeService;
        }
        if (!authService && obj.core.authService && typeof obj.core.authService === 'object') {
          authService = obj.core.authService;
        }
      }
      if (!cloudCodeService && obj.cloudCodeService && typeof obj.cloudCodeService.retrieveUserQuotaSummary === 'function') {
        cloudCodeService = obj.cloudCodeService;
      }
      if (!authService && obj.authService && typeof obj.authService === 'object') {
        authService = obj.authService;
      }
      if (!fiberUserStatus && obj.userStatus && typeof obj.userStatus === 'object') {
        fiberUserStatus = obj.userStatus;
      }
      if (depth < 2 && obj.value && typeof obj.value === 'object') inspectBag(obj.value, depth + 1);
      if (depth < 2 && obj.services && typeof obj.services === 'object') inspectBag(obj.services, depth + 1);
    };

    while (head < queue.length && steps < 6000) {
      if ((steps & 127) === 127) {
        const elapsed = (performance?.now ? performance.now() : Date.now()) - startMs;
        if (elapsed > 60) break;
      }
      const node = queue[head++];
      if (!node || typeof node !== 'object') continue;
      if (visited) {
        if (visited.has(node)) continue;
        visited.add(node);
      }
      steps += 1;
      try {
        inspectBag(node.memoizedProps, 0);
        inspectBag(node.pendingProps, 0);
        if (!cloudCodeService && !authService) inspectBag(node.stateNode, 0);
      } catch {}
      if (cloudCodeService && authService) break;
      if (node.child) queue.push(node.child);
      if (node.sibling) queue.push(node.sibling);
      if (node.alternate && (!visited || !visited.has(node.alternate))) queue.push(node.alternate);
    }

    if (!cloudCodeService) return { ok: false, reason: 'no_service' };

    const summary = await cloudCodeService.retrieveUserQuotaSummary(${forceArg});
    const groups = Array.isArray(summary?.response?.groups)
      ? summary.response.groups
      : Array.isArray(summary?.groups)
        ? summary.groups
        : [];

    const rawGroups = groups.map((g) => ({
      displayName: String(g?.displayName || ''),
      buckets: Array.isArray(g?.buckets)
        ? g.buckets.map((b) => ({
            bucketId: String(b?.bucketId || ''),
            window: String(b?.window || ''),
            displayName: String(b?.displayName || ''),
            remaining: b?.remaining && typeof b.remaining === 'object'
              ? { case: String(b.remaining.case || ''), value: b.remaining.value }
              : null,
            remainingFraction: typeof b?.remainingFraction === 'number' ? b.remainingFraction : null,
            resetTime: b?.resetTime && typeof b.resetTime === 'object'
              ? { seconds: String(b.resetTime.seconds ?? '') }
              : b?.resetTime ?? null
          }))
        : []
    }));

    let tier = '';
    try {
      const ls = authService?._lsClient;
      const st =
        (ls && typeof ls.getUserStatus === 'function' ? await ls.getUserStatus({}) : null) ||
        (typeof authService?.getUserStatus === 'function' ? await authService.getUserStatus() : null) ||
        fiberUserStatus;
      const u = st?.userStatus || st;
      tier = String(u?.userTier?.name || u?.userTier?.id || u?.tierLabel || u?.planName || '').trim();
    } catch {}

    return { ok: true, tier, rawGroups };
  } catch (err) {
    return { ok: false, reason: 'error', error: err?.message || String(err) };
  }
})()`;
}

export function loadCachedQuota(dataDir) {
  const cachePath = path.join(dataDir, 'quota-cache.json');
  try {
    if (!fs.existsSync(cachePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.groups)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveCachedQuota(dataDir, quotaState) {
  if (!quotaState || !Array.isArray(quotaState.groups)) return;
  const cachePath = path.join(dataDir, 'quota-cache.json');
  try {
    atomicWriteJson(cachePath, quotaState);
  } catch {}
}
