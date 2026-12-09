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
  const direct =
    b.remainingFraction !== undefined
      ? b.remainingFraction
      : b.remaining_fraction !== undefined
        ? b.remaining_fraction
        : null;
  if (direct !== null && direct !== undefined && direct !== '') {
    const n = Number(direct);
    if (Number.isFinite(n)) return Math.max(0, Math.min(1, n));
  }
  return null;
}

export function readResetSec(rt) {
  if (!rt) return null;
  let sec = null;
  if (typeof rt === 'number' && Number.isFinite(rt)) {
    sec = rt > 1e12 ? Math.floor(rt / 1000) : Math.floor(rt);
  } else if (typeof rt === 'string') {
    const s = rt.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      sec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    } else {
      const ms = Date.parse(s);
      sec = Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    }
  } else if (typeof rt === 'object') {
    const raw = Number(rt.seconds ?? rt.resetSec);
    if (Number.isFinite(raw) && raw > 0) sec = Math.floor(raw);
  }
  // Antigravity returns epoch 0 (1970-01-01T00:00:00Z) when a full bucket has not started its timer yet
  if (!sec || !Number.isFinite(sec) || sec <= 86400) return null;
  return sec;
}

export function mapGroupToPoolKey(displayName, description = '', buckets = []) {
  const bucketIds = Array.isArray(buckets)
    ? buckets.map((b) => String(b?.bucketId || b?.id || '')).join(' ')
    : '';
  const low = `${displayName || ''} ${description || ''} ${bucketIds}`.toLowerCase();
  if (low.includes('claude') || low.includes('3p-') || low.includes('gpt') || low.includes('oss')) {
    return 'Claude';
  }
  if (low.includes('argon') && !low.includes('gemini')) {
    return 'Argon';
  }
  if (low.includes('gemini') || low.includes('orchestrator')) {
    return 'Gemini';
  }
  return String(displayName || 'Other').trim() || 'Other';
}

export function normalizeQuotaGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  return rawGroups
    .filter((g) => g && typeof g === 'object')
    .map((g) => {
      const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
      const displayName = String(g.displayName || g.name || '').trim() || 'Quota';
      const description = String(g.description || '').trim();
      const buckets = rawBuckets.map((b) => {
        const bid = String(b?.bucketId || b?.id || '').trim();
        const bName = String(b?.displayName || b?.name || '').trim();
        const bDesc = String(b?.description || '').trim();
        const winRaw = String(b?.window || '').toLowerCase();
        const hay = `${winRaw} ${bid} ${bName}`.toLowerCase();
        const win = /5h|five.?hour|5.?hour/.test(hay)
          ? '5h'
          : /week|7d/.test(hay)
            ? 'weekly'
            : winRaw || 'other';
        const windowSec = win === '5h' ? 5 * 3600 : win === 'weekly' ? 7 * 86400 : 0;
        return {
          bucketId: bid,
          name: bName,
          description: bDesc,
          window: win,
          windowSec,
          remainingFraction: readBucketFraction(b),
          resetSec: readResetSec(b?.resetTime ?? b?.reset_time ?? b?.resetSec)
        };
      });
      return {
        displayName,
        description,
        poolKey: mapGroupToPoolKey(displayName, description, rawBuckets),
        buckets
      };
    });
}

export function normalizeBankedResets(rawBanked) {
  if (!Array.isArray(rawBanked)) return [];
  return rawBanked
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      resetId: String(r?.resetId || r?.reset_id || '').trim(),
      remainingCount: Math.max(0, Number(r?.remainingCount ?? r?.remaining_count ?? 1) || 0),
      expiresSec: readResetSec(
        r?.expiresAt ?? r?.expires_at ?? r?.expirationTime ?? r?.expiration_time ?? r?.expiresSec
      )
    }))
    .filter((r) => r.remainingCount > 0 || r.resetId);
}

export function hasExpiredQuotaBucket(quotaState, nowSec = Math.floor(Date.now() / 1000)) {
  const groups = quotaState?.groups || [];
  for (const g of groups) {
    for (const b of g.buckets || []) {
      if (b?.resetSec > 86400 && b.resetSec <= nowSec) return true;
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
    const respObj = summary?.response || summary || {};
    const groups = Array.isArray(respObj.groups) ? respObj.groups : [];
    const description = String(respObj.description || '').trim();
    const rawBanked = Array.isArray(respObj.bankedResets)
      ? respObj.bankedResets
      : Array.isArray(respObj.banked_resets)
        ? respObj.banked_resets
        : [];

    const rawGroups = groups.map((g) => ({
      displayName: String(g?.displayName || ''),
      description: String(g?.description || ''),
      buckets: Array.isArray(g?.buckets)
        ? g.buckets.map((b) => ({
            bucketId: String(b?.bucketId || ''),
            window: String(b?.window || ''),
            displayName: String(b?.displayName || ''),
            description: String(b?.description || ''),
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

    const bankedResets = rawBanked.map((r) => ({
      resetId: String(r?.resetId || r?.reset_id || ''),
      remainingCount: Number(r?.remainingCount ?? r?.remaining_count ?? 1) || 0,
      expiresAt: r?.expiresAt ?? r?.expires_at ?? r?.expirationTime ?? r?.expiration_time ?? null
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

    return { ok: true, tier, description, rawGroups, bankedResets };
  } catch (err) {
    return { ok: false, reason: 'error', error: err?.message || String(err) };
  }
})()`;
}

export function loadCachedQuota(dataDir) {
  const cachePath = path.join(dataDir, 'quota-cache.json');
  try {
    if (!fs.existsSync(cachePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8').replace(/^\uFEFF/, ''));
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
