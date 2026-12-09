import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson } from './config.mjs';
import { execFileAsync, parseWindowsProxyServer, resolveProxyUrl } from './net-proxy.mjs';
import { MIN_NODE_VERSION, REPO_NAME, REPO_OWNER, REPO_URL, VERSION } from './version.mjs';

export { parseWindowsProxyServer, resolveProxyUrl };

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_ERROR_BACKOFF_MS = 60 * 60 * 1000;
export const UPDATE_MANUAL_COOLDOWN_MS = 2000;
export const UPDATE_LOCK_TTL_MS = 10 * 60 * 1000;
export const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_LATEST_JSON_URL = `${REPO_URL}/releases/latest/download/latest.json`;
export const DEFAULT_API_RELEASE_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;

function parseSemverParts(versionStr) {
  const m = String(versionStr || '')
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : []
  };
}

export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const nx = Number(x);
      const ny = Number(y);
      if (nx !== ny) return nx > ny ? 1 : -1;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

export function isLoopbackOriginUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    return (
      u.protocol === 'http:' &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export function isAllowedUpdateUrl(urlStr, { allowLoopbackOrigin = '' } = {}) {
  let u;
  try {
    u = new URL(String(urlStr || '').trim());
  } catch {
    return false;
  }
  if (allowLoopbackOrigin && isLoopbackOriginUrl(allowLoopbackOrigin) && u.origin === allowLoopbackOrigin) {
    return true;
  }
  if (u.protocol !== 'https:') return false;
  const repoPrefix = `/${REPO_OWNER}/${REPO_NAME}/`.toLowerCase();
  const pathLower = u.pathname.toLowerCase();
  if (u.hostname === 'github.com' && (pathLower === repoPrefix.slice(0, -1) || pathLower.startsWith(repoPrefix))) {
    return true;
  }
  if (u.hostname === 'api.github.com' && pathLower.startsWith(`/repos/${REPO_OWNER}/${REPO_NAME}/`.toLowerCase())) {
    return true;
  }
  if (u.hostname === 'codeload.github.com' && pathLower.startsWith(repoPrefix)) {
    return true;
  }
  if (u.hostname === 'objects.githubusercontent.com' || u.hostname === 'release-assets.githubusercontent.com') {
    return true;
  }
  return false;
}

async function fetchWithSafeRedirects(urlStr, opts = {}, { allowLoopbackOrigin = '', maxRedirects = 5 } = {}) {
  let currentUrl = urlStr;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowedUpdateUrl(currentUrl, { allowLoopbackOrigin })) {
      throw Object.assign(new Error('blocked_redirect_url'), { code: 'BLOCKED_URL' });
    }
    const res = await fetch(currentUrl, { ...opts, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {}
      if (!loc) return res;
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw Object.assign(new Error('too_many_redirects'), { code: 'TOO_MANY_REDIRECTS' });
}

export async function fetchTextWithProxy(urlStr, { timeoutMs = 5500, allowLoopbackOrigin = '', signal = null } = {}) {
  if (!isAllowedUpdateUrl(urlStr, { allowLoopbackOrigin })) {
    return { ok: false, aborted: false, status: 0, text: '', error: 'blocked_update_url' };
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, status: 0, text: '', error: 'aborted' };
  }
  const isLoopback = isLoopbackOriginUrl(urlStr);
  const proxyUrl = isLoopback ? '' : await resolveProxyUrl();
  if (signal?.aborted) {
    return { ok: false, aborted: true, status: 0, text: '', error: 'aborted' };
  }
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const maxTimeSec = Math.max(3, Math.ceil(timeoutMs / 1000));
  const args = [
    '-sSL',
    '--connect-timeout',
    '3',
    '--max-time',
    String(maxTimeSec),
    '--max-filesize',
    '524288',
    '-A',
    `chuanban-diag/${VERSION}`,
    '-w',
    '\n__HTTP_CODE__:%{http_code}'
  ];
  if (!isLoopback) {
    args.push('--proto', '=https');
  }
  if (new URL(urlStr).hostname === 'api.github.com') {
    args.push('-H', 'Accept: application/vnd.github+json');
  }
  if (isLoopback) args.push('--noproxy', '*');
  else if (proxyUrl) args.push('--proxy', proxyUrl);
  args.push(urlStr);

  const cr = await execFileAsync(curlBin, args, { timeout: timeoutMs + 1500, signal });
  if (cr.aborted || signal?.aborted) {
    return { ok: false, aborted: true, status: 0, text: '', error: 'aborted' };
  }
  const marker = '\n__HTTP_CODE__:';
  const idx = cr.stdout.lastIndexOf(marker);
  if (idx !== -1) {
    const body = cr.stdout.slice(0, idx);
    const status = parseInt(cr.stdout.slice(idx + marker.length).trim(), 10) || 0;
    if (status >= 200 && status < 300) {
      return { ok: true, aborted: false, status, text: body, error: '' };
    }
    if (status > 0) {
      return { ok: false, aborted: false, status, text: body, error: `HTTP ${status}` };
    }
  }
  if (!isLoopback && proxyUrl && cr.code !== 'ENOENT') {
    return { ok: false, aborted: false, status: 0, text: '', error: cr.stderr.trim() || `curl_${cr.code}` };
  }

  try {
    const reqSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs);
    const res = await fetchWithSafeRedirects(
      urlStr,
      {
        headers: {
          'User-Agent': `chuanban-diag/${VERSION}`,
          ...(new URL(urlStr).hostname === 'api.github.com' ? { Accept: 'application/vnd.github+json' } : {})
        },
        signal: reqSignal
      },
      { allowLoopbackOrigin }
    );
    const text = await res.text();
    if (!res.ok) return { ok: false, aborted: false, status: res.status, text, error: `HTTP ${res.status}` };
    if (Buffer.byteLength(text, 'utf8') > 524288) {
      return { ok: false, aborted: false, status: res.status, text: '', error: 'response_too_large' };
    }
    return { ok: true, aborted: false, status: res.status, text, error: '' };
  } catch (err) {
    const aborted = Boolean(signal?.aborted);
    return { ok: false, aborted, status: 0, text: '', error: aborted ? 'aborted' : err?.message || String(err) };
  }
}

export async function downloadFileWithProxy(urlStr, destPath, { timeoutMs = 45000, allowLoopbackOrigin = '' } = {}) {
  if (!isAllowedUpdateUrl(urlStr, { allowLoopbackOrigin })) {
    return { ok: false, error: 'blocked_download_url' };
  }
  const deadlineMs = Date.now() + timeoutMs;
  const isLoopback = isLoopbackOriginUrl(urlStr);
  const proxyUrl = isLoopback ? '' : await resolveProxyUrl();
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const curlBudgetMs = Math.max(5000, Math.min(25000, deadlineMs - Date.now()));
  const maxTimeSec = Math.max(5, Math.ceil(curlBudgetMs / 1000));
  const args = [
    '-fsSL',
    '--connect-timeout',
    '8',
    '--max-time',
    String(maxTimeSec),
    '--max-filesize',
    String(MAX_BUNDLE_BYTES),
    '-A',
    `chuanban-diag/${VERSION}`,
    '-o',
    destPath
  ];
  if (!isLoopback) {
    args.push('--proto', '=https');
  }
  if (isLoopback) args.push('--noproxy', '*');
  else if (proxyUrl) args.push('--proxy', proxyUrl);
  args.push(urlStr);

  const cr = await execFileAsync(curlBin, args, { timeout: curlBudgetMs + 2000 });
  if (cr.ok && fs.existsSync(destPath)) {
    const st = fs.statSync(destPath);
    if (st.size > 0 && st.size <= MAX_BUNDLE_BYTES) {
      return { ok: true, bytes: st.size, error: '' };
    }
  }
  if (!isLoopback && proxyUrl && cr.code !== 'ENOENT') {
    return { ok: false, error: cr.stderr.trim() || `download_failed_${cr.code}` };
  }

  const remainingMs = deadlineMs - Date.now();
  if (remainingMs < 1500) {
    return { ok: false, error: cr.stderr.trim() || 'download_timeout' };
  }

  let fd = null;
  let reader = null;
  try {
    const res = await fetchWithSafeRedirects(
      urlStr,
      {
        headers: { 'User-Agent': `chuanban-diag/${VERSION}` },
        signal: AbortSignal.timeout(remainingMs)
      },
      { allowLoopbackOrigin }
    );
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen > MAX_BUNDLE_BYTES) {
      try {
        await res.body?.cancel();
      } catch {}
      return { ok: false, error: 'invalid_bundle_size' };
    }
    if (!res.body) {
      return { ok: false, error: 'empty_response_body' };
    }
    fd = fs.openSync(destPath, 'w');
    reader = res.body.getReader();
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BUNDLE_BYTES) {
        try {
          await reader.cancel();
        } catch {}
        fs.closeSync(fd);
        fd = null;
        try {
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        } catch {}
        return { ok: false, error: 'invalid_bundle_size' };
      }
      fs.writeSync(fd, value);
    }
    fs.closeSync(fd);
    fd = null;
    if (totalBytes === 0) {
      try {
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
      } catch {}
      return { ok: false, error: 'invalid_bundle_size' };
    }
    return { ok: true, bytes: totalBytes, error: '' };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    try {
      reader?.releaseLock();
    } catch {}
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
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

function getUpdatePaths(dataDir) {
  return {
    checkFile: path.join(dataDir, 'update-check.json'),
    lastResultFile: path.join(dataDir, 'last-upgrade-result.json'),
    lockFile: path.join(dataDir, 'upgrade.lock')
  };
}

function acquireUpgradeLock(lockFile, targetVersion = '') {
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const tryCreate = () => {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), targetVersion }), 'utf8');
      fs.closeSync(fd);
    };
    try {
      tryCreate();
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      const existing = readJsonSafe(lockFile, null);
      const st = fs.existsSync(lockFile) ? fs.statSync(lockFile) : null;
      const stale = !st || Date.now() - st.mtimeMs > UPDATE_LOCK_TTL_MS || !isPidAlive(Number(existing?.pid));
      if (!stale) return false;
      try {
        fs.unlinkSync(lockFile);
      } catch {}
      tryCreate();
      return true;
    }
  } catch {
    return false;
  }
}

function releaseUpgradeLock(lockFile) {
  try {
    if (!fs.existsSync(lockFile)) return;
    const existing = readJsonSafe(lockFile, null);
    if (!existing || Number(existing.pid) === process.pid) {
      fs.unlinkSync(lockFile);
    }
  } catch {}
}

function normalizeChangelog(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6);
  }
  return String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•]\s+/, '').trim())
    .filter((l) => l && !l.startsWith('#'))
    .slice(0, 6);
}

export function readUpdateStatus({
  dataDir,
  currentVersion = VERSION,
  config = null,
  checking = false,
  upgrading = false
} = {}) {
  const { checkFile, lastResultFile } = getUpdatePaths(dataDir);
  const cached = readJsonSafe(checkFile, {}) || {};
  const lastUpgrade = readJsonSafe(lastResultFile, null);
  const latestVersion = String(cached.latestVersion || '').replace(/^v/i, '').trim();
  const minNodeVersion = String(cached.minNodeVersion || MIN_NODE_VERSION).trim();
  const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
  const incompatibleNode = Boolean(updateAvailable && minNodeVersion && compareSemver(process.version, minNodeVersion) < 0);

  return {
    currentVersion,
    latestVersion,
    tag: String(cached.tag || (latestVersion ? `v${latestVersion}` : '')),
    updateAvailable,
    incompatibleNode,
    minNodeVersion,
    noRelease: Boolean(cached.noRelease),
    checking: Boolean(checking),
    upgrading: Boolean(upgrading),
    checkedAt: cached.checkedAt || null,
    source: cached.source || '',
    changelog: Array.isArray(cached.changelog) ? cached.changelog : [],
    bundleFile: String(cached.bundleFile || ''),
    bundleUrl: String(cached.bundleUrl || ''),
    bundleBytes: Number(cached.bundleBytes) || 0,
    sha256: String(cached.sha256 || ''),
    releaseUrl: String(cached.releaseUrl || `${REPO_URL}/releases`),
    autoUpdate: Boolean(config?.autoUpdate),
    dismissedVersion: String(config?.dismissedUpdateVersion || ''),
    error: String(cached.error || ''),
    lastUpgrade
  };
}

function parseSha256Text(txt) {
  const m = String(txt || '').match(/\b([0-9a-f]{64})\b/i);
  return m ? m[1].toLowerCase() : '';
}

function parseLatestJsonChannel(res, allowLoopbackOrigin) {
  if (!res || res.aborted) return { candidate: null, err: '', is404: false };
  if (!res.ok) {
    return { candidate: null, err: res.status === 404 ? '' : res.error || 'latest_json_fetch_failed', is404: res.status === 404 };
  }
  try {
    const j = JSON.parse(res.text);
    const ver = String(j?.version || j?.tag || '').replace(/^v/i, '').trim();
    const bUrl = String(j?.bundleUrl || '').trim();
    const sha256 = parseSha256Text(j?.sha256 || '');
    if (!ver || !bUrl || !isAllowedUpdateUrl(bUrl, { allowLoopbackOrigin })) {
      return { candidate: null, err: 'invalid_latest_json', is404: false };
    }
    if (!sha256) {
      return { candidate: null, err: 'missing_sha256', is404: false };
    }
    const relUrl =
      j?.releaseUrl && isAllowedUpdateUrl(j.releaseUrl, { allowLoopbackOrigin })
        ? String(j.releaseUrl)
        : `${REPO_URL}/releases/tag/v${ver}`;
    return {
      candidate: {
        source: 'github-latest-json',
        latestVersion: ver,
        tag: String(j?.tag || `v${ver}`),
        minNodeVersion: String(j?.minNodeVersion || MIN_NODE_VERSION),
        bundleFile: String(j?.bundleFile || `chuanban-diag-v${ver}.tar.gz`),
        bundleUrl: bUrl,
        sha256,
        bundleBytes: Number(j?.bundleBytes) || 0,
        releaseUrl: relUrl,
        changelog: normalizeChangelog(j?.changelog),
        noRelease: false,
        error: ''
      },
      err: '',
      is404: false
    };
  } catch {
    return { candidate: null, err: 'invalid_latest_json', is404: false };
  }
}

function parseApiReleaseChannel(res, allowLoopbackOrigin) {
  if (!res || res.aborted) return { candidate: null, shaUrl: '', err: '', is404: false };
  if (!res.ok) {
    return {
      candidate: null,
      shaUrl: '',
      err: res.status === 404 ? '' : res.error || 'github_api_fetch_failed',
      is404: res.status === 404
    };
  }
  try {
    const rel = JSON.parse(res.text);
    const ver = String(rel?.tag_name || rel?.name || '').replace(/^v/i, '').trim();
    const assets = Array.isArray(rel?.assets) ? rel.assets : [];
    const tgzAsset =
      assets.find((a) => /^chuanban-diag-.*\.tar\.gz$/i.test(String(a?.name || ''))) ||
      assets.find((a) => /\.tar\.gz$/i.test(String(a?.name || '')));
    const shaAsset = assets.find((a) => /\.sha256$/i.test(String(a?.name || '')));
    const rawBundleUrl = tgzAsset?.browser_download_url || rel?.tarball_url || '';
    if (!ver || !rawBundleUrl || !isAllowedUpdateUrl(rawBundleUrl, { allowLoopbackOrigin })) {
      return { candidate: null, shaUrl: '', err: 'invalid_github_api_json', is404: false };
    }
    const shaUrl =
      shaAsset?.browser_download_url && isAllowedUpdateUrl(shaAsset.browser_download_url, { allowLoopbackOrigin })
        ? String(shaAsset.browser_download_url)
        : '';
    const digestMatch = String(tgzAsset?.digest || '').match(/^sha256:([0-9a-f]{64})$/i);
    const assetSha256 = digestMatch ? digestMatch[1].toLowerCase() : '';
    return {
      candidate: {
        source: 'github-releases-api',
        latestVersion: ver,
        tag: String(rel?.tag_name || `v${ver}`),
        minNodeVersion: MIN_NODE_VERSION,
        bundleFile: String(tgzAsset?.name || `chuanban-diag-v${ver}.tar.gz`),
        bundleUrl: rawBundleUrl,
        sha256: assetSha256,
        bundleBytes: Number(tgzAsset?.size) || 0,
        releaseUrl:
          rel?.html_url && isAllowedUpdateUrl(rel.html_url, { allowLoopbackOrigin })
            ? String(rel.html_url)
            : `${REPO_URL}/releases/tag/v${ver}`,
        changelog: normalizeChangelog(rel?.body || ''),
        noRelease: false,
        error: ''
      },
      shaUrl,
      err: '',
      is404: false
    };
  } catch {
    return { candidate: null, shaUrl: '', err: 'invalid_github_api_json', is404: false };
  }
}

export async function checkForUpdate({
  dataDir,
  currentVersion = VERSION,
  config = null,
  force = false,
  skipCooldown = false,
  latestJsonUrl = DEFAULT_LATEST_JSON_URL,
  apiReleaseUrl = DEFAULT_API_RELEASE_URL,
  allowLoopbackOrigin = ''
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const { checkFile } = getUpdatePaths(dataDir);
  const prev = readJsonSafe(checkFile, {}) || {};
  const now = Date.now();
  const prevCheckedMs = prev.checkedAt ? Date.parse(prev.checkedAt) : 0;

  if (!skipCooldown && Number.isFinite(prevCheckedMs) && prevCheckedMs > 0) {
    if (force && now - prevCheckedMs < UPDATE_MANUAL_COOLDOWN_MS) {
      return { ok: true, cached: true, ...readUpdateStatus({ dataDir, currentVersion, config }) };
    }
    if (!force) {
      const ttl = prev.error ? UPDATE_ERROR_BACKOFF_MS : UPDATE_CHECK_INTERVAL_MS;
      if (now - prevCheckedMs < ttl) {
        return { ok: !prev.error, cached: true, ...readUpdateStatus({ dataDir, currentVersion, config }) };
      }
    }
  }

  let candidate = null;
  let lastError = '';
  let saw404Only = false;

  if (latestJsonUrl && apiReleaseUrl) {
    const ch1Ac = new AbortController();
    const ch2Ac = new AbortController();
    const resolved = await new Promise((resolve) => {
      let r1 = null;
      let r2 = null;
      let done = false;
      let graceTimer = 0;
      const finish = (val) => {
        if (done) return;
        done = true;
        if (graceTimer) clearTimeout(graceTimer);
        resolve(val);
      };
      const tryBothDone = () => {
        if (r1 && r2) {
          finish({ r1, r2, shortCircuitedNoRelease: Boolean(r2.is404 && !r1.candidate) });
        }
      };

      fetchTextWithProxy(latestJsonUrl, { timeoutMs: 5500, allowLoopbackOrigin, signal: ch1Ac.signal })
        .then((res) => {
          r1 = parseLatestJsonChannel(res, allowLoopbackOrigin);
          if (r1.candidate) {
            ch2Ac.abort();
            finish({ r1, r2 });
            return;
          }
          tryBothDone();
        })
        .catch(() => {
          r1 = { candidate: null, err: 'latest_json_fetch_failed', is404: false };
          tryBothDone();
        });

      fetchTextWithProxy(apiReleaseUrl, { timeoutMs: 5500, allowLoopbackOrigin, signal: ch2Ac.signal })
        .then((res) => {
          r2 = parseApiReleaseChannel(res, allowLoopbackOrigin);
          if (r2.is404 && !(r1 && r1.candidate)) {
            if (!r1) {
              if (!graceTimer) {
                graceTimer = setTimeout(() => {
                  ch1Ac.abort();
                  finish({ r1, r2, shortCircuitedNoRelease: true });
                }, 180);
              }
            } else {
              finish({ r1, r2, shortCircuitedNoRelease: true });
            }
            return;
          }
          if (r2.candidate && !r1 && !graceTimer && (r2.candidate.sha256 || r2.shaUrl)) {
            graceTimer = setTimeout(() => {
              ch1Ac.abort();
              finish({ r1, r2 });
            }, 250);
          }
          tryBothDone();
        })
        .catch(() => {
          r2 = { candidate: null, shaUrl: '', err: 'github_api_fetch_failed', is404: false };
          tryBothDone();
        });
    });

    if (resolved.r1?.candidate) {
      candidate = resolved.r1.candidate;
    } else if (resolved.shortCircuitedNoRelease) {
      saw404Only = true;
    } else if (resolved.r2?.candidate) {
      candidate = resolved.r2.candidate;
      if (!candidate.sha256 && resolved.r2.shaUrl) {
        const shaRes = await fetchTextWithProxy(resolved.r2.shaUrl, { timeoutMs: 4500, allowLoopbackOrigin });
        if (shaRes.ok) candidate.sha256 = parseSha256Text(shaRes.text);
      }
    } else {
      saw404Only = Boolean((resolved.r1?.is404 || resolved.r2?.is404) && !resolved.r1?.err && !resolved.r2?.err);
      lastError = resolved.r1?.err || resolved.r2?.err || '';
    }
  } else if (latestJsonUrl) {
    const r1 = parseLatestJsonChannel(
      await fetchTextWithProxy(latestJsonUrl, { timeoutMs: 5500, allowLoopbackOrigin }),
      allowLoopbackOrigin
    );
    if (r1.candidate) candidate = r1.candidate;
    else if (r1.is404) saw404Only = true;
    else lastError = r1.err;
  } else if (apiReleaseUrl) {
    const r2 = parseApiReleaseChannel(
      await fetchTextWithProxy(apiReleaseUrl, { timeoutMs: 5500, allowLoopbackOrigin }),
      allowLoopbackOrigin
    );
    if (r2.candidate) {
      candidate = r2.candidate;
      if (!candidate.sha256 && r2.shaUrl) {
        const shaRes = await fetchTextWithProxy(r2.shaUrl, { timeoutMs: 4500, allowLoopbackOrigin });
        if (shaRes.ok) candidate.sha256 = parseSha256Text(shaRes.text);
      }
    } else if (r2.is404) saw404Only = true;
    else lastError = r2.err;
  }

  const checkedAt = new Date().toISOString();
  if (candidate) {
    atomicWriteJson(checkFile, { checkedAt, ...candidate });
    return { ok: true, cached: false, ...readUpdateStatus({ dataDir, currentVersion, config }) };
  }

  if (saw404Only && !lastError) {
    atomicWriteJson(checkFile, {
      checkedAt,
      source: 'github-releases',
      latestVersion: '',
      tag: '',
      minNodeVersion: MIN_NODE_VERSION,
      bundleFile: '',
      bundleUrl: '',
      sha256: '',
      bundleBytes: 0,
      releaseUrl: `${REPO_URL}/releases`,
      changelog: [],
      noRelease: true,
      error: ''
    });
    return { ok: true, cached: false, ...readUpdateStatus({ dataDir, currentVersion, config }) };
  }

  const errMsg = String(lastError || 'update_check_failed').slice(0, 160);
  atomicWriteJson(checkFile, {
    ...prev,
    checkedAt,
    error: errMsg
  });
  return { ok: false, cached: false, ...readUpdateStatus({ dataDir, currentVersion, config }) };
}

function isSafeArchiveEntry(entry) {
  const s = String(entry || '').trim();
  if (!s) return true;
  if (s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:/.test(s)) return false;
  const parts = s.split(/[\\/]/);
  return !parts.includes('..');
}

function findUnsafeExtractedEntry(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) {
      return full;
    }
    if (st.isDirectory()) {
      const hit = findUnsafeExtractedEntry(full);
      if (hit) return hit;
    }
  }
  return '';
}

function findExtractedPackageRoot(extractDir) {
  const hasFiles = (dir) =>
    fs.existsSync(path.join(dir, 'install.mjs')) &&
    fs.existsSync(path.join(dir, 'plugin', 'plugin.json')) &&
    fs.existsSync(path.join(dir, 'src', 'sidecar', 'server.mjs'));

  if (hasFiles(extractDir)) return extractDir;
  for (const entry of fs.readdirSync(extractDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(extractDir, entry.name);
    if (hasFiles(sub)) return sub;
  }
  return '';
}

function resolveTargetHome(homeDir = os.homedir(), targetDir = '') {
  if (targetDir) {
    const m = String(targetDir).match(/^(.*)[/\\]\.gemini[/\\]antigravity[/\\]theme-patch[/\\]user[/\\]?$/i);
    if (m && m[1]) return path.resolve(m[1]);
  }
  return path.resolve(homeDir || os.homedir());
}

export async function performUpgrade({
  dataDir,
  homeDir = os.homedir(),
  currentVersion = VERSION,
  config = null,
  targetDir = '',
  legacyUi = false,
  inProcessSidecar = false,
  allowReinstall = false,
  latestJsonUrl = DEFAULT_LATEST_JSON_URL,
  apiReleaseUrl = DEFAULT_API_RELEASE_URL,
  allowLoopbackOrigin = ''
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const { lastResultFile, lockFile } = getUpdatePaths(dataDir);
  if (!acquireUpgradeLock(lockFile, '')) {
    return { ok: false, upgraded: false, reason: 'already_upgrading', error: 'upgrade_already_in_progress' };
  }

  let workTmp = '';
  let backupDir = '';
  const resolvedHome = resolveTargetHome(homeDir, targetDir);
  const pluginDir = path.join(resolvedHome, '.gemini', 'config', 'plugins', 'chuanban-diag');

  try {
    const chk = await checkForUpdate({
      dataDir,
      currentVersion,
      config,
      force: true,
      skipCooldown: true,
      latestJsonUrl,
      apiReleaseUrl,
      allowLoopbackOrigin
    });
    if (!chk.ok && !chk.bundleUrl) {
      const failRes = { ok: false, fromVersion: currentVersion, toVersion: '', upgradedAt: new Date().toISOString(), error: chk.error || 'check_failed' };
      atomicWriteJson(lastResultFile, failRes);
      return { ok: false, upgraded: false, reason: 'check_failed', error: failRes.error };
    }
    if (!chk.latestVersion || !chk.bundleUrl) {
      return { ok: true, upgraded: false, reason: 'no_release', status: chk };
    }
    if (!allowReinstall && compareSemver(chk.latestVersion, currentVersion) <= 0) {
      return { ok: true, upgraded: false, reason: 'already_up_to_date', status: chk };
    }
    if (chk.incompatibleNode) {
      const err = `requires_node_${chk.minNodeVersion}`;
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'incompatible_node', error: err };
    }
    if (!isAllowedUpdateUrl(chk.bundleUrl, { allowLoopbackOrigin })) {
      return { ok: false, upgraded: false, reason: 'blocked_url', error: 'blocked_download_url' };
    }

    const expectedSha = /^[0-9a-f]{64}$/i.test(String(chk.sha256 || '')) ? String(chk.sha256).toLowerCase() : '';
    if (!expectedSha) {
      const err = 'missing_sha256';
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'missing_sha256', error: err };
    }

    const rawWorkTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chuanban-diag-upg-'));
    try {
      workTmp = fs.realpathSync(rawWorkTmp);
    } catch {
      workTmp = rawWorkTmp;
    }
    const archivePath = path.join(workTmp, 'bundle.tar.gz');
    const extractDir = path.join(workTmp, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });

    const dl = await downloadFileWithProxy(chk.bundleUrl, archivePath, { allowLoopbackOrigin });
    if (!dl.ok) {
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: dl.error || 'download_failed' });
      return { ok: false, upgraded: false, reason: 'download_failed', error: dl.error || 'download_failed' };
    }

    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex').toLowerCase();
    if (actualSha !== expectedSha) {
      const err = 'sha256_mismatch';
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'sha256_mismatch', error: err };
    }

    const listRes = await execFileAsync('tar', ['-tzf', archivePath], { timeout: 15000 });
    const entries = listRes.ok ? listRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0) : [];
    if (!listRes.ok || entries.length === 0 || entries.some((e) => !isSafeArchiveEntry(e))) {
      const err = 'unsafe_tar_entry';
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'unsafe_archive', error: err };
    }

    const tarRes = await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir], { timeout: 25000 });
    if (!tarRes.ok) {
      const err = 'tar_extract_failed';
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'extract_failed', error: err };
    }

    if (findUnsafeExtractedEntry(extractDir)) {
      const err = 'unsafe_tar_symlink';
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'unsafe_archive', error: err };
    }

    const pkgRoot = findExtractedPackageRoot(extractDir);
    if (!pkgRoot) {
      const err = 'invalid_bundle_structure';
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'invalid_bundle', error: err };
    }

    const extractedPluginJson = readJsonSafe(path.join(pkgRoot, 'plugin', 'plugin.json'), null);
    if (!extractedPluginJson || !extractedPluginJson.name) {
      const err = 'invalid_extracted_manifest';
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'invalid_manifest', error: err };
    }

    if (fs.existsSync(pluginDir)) {
      backupDir = path.join(workTmp, 'backup-prev-plugin');
      fs.cpSync(pluginDir, backupDir, { recursive: true });
    }

    const installScript = path.join(pkgRoot, 'install.mjs');
    const installArgs = [
      installScript,
      'install',
      '--json',
      ...(inProcessSidecar ? ['--no-stop'] : []),
      '--home',
      resolvedHome,
      ...(targetDir ? ['--target-dir', targetDir] : []),
      ...(legacyUi ? ['--legacy-ui'] : [])
    ];
    const inst = await execFileAsync(process.execPath, installArgs, { timeout: 30000 });
    let installOutput = null;
    try {
      installOutput = inst.stdout ? JSON.parse(inst.stdout) : null;
    } catch {}

    if (!inst.ok || !installOutput?.ok) {
      if (backupDir && fs.existsSync(backupDir)) {
        try {
          if (fs.existsSync(pluginDir)) {
            fs.rmSync(pluginDir, { recursive: true, force: true });
          }
          fs.cpSync(backupDir, pluginDir, { recursive: true, force: true });
        } catch {}
      }
      const err = `install_failed: ${inst.stderr.trim() || String(inst.code)}`.slice(0, 160);
      atomicWriteJson(lastResultFile, { ok: false, fromVersion: currentVersion, toVersion: chk.latestVersion, upgradedAt: new Date().toISOString(), error: err });
      return { ok: false, upgraded: false, reason: 'install_failed', error: err };
    }

    const toVersion = String(extractedPluginJson.version || chk.latestVersion).replace(/^v/i, '').trim();
    const okRes = {
      ok: true,
      fromVersion: currentVersion,
      toVersion,
      upgradedAt: new Date().toISOString(),
      error: ''
    };
    atomicWriteJson(lastResultFile, okRes);
    return {
      ok: true,
      upgraded: true,
      fromVersion: currentVersion,
      toVersion,
      hotReloading: Boolean(inProcessSidecar),
      installOutput,
      status: readUpdateStatus({ dataDir, currentVersion: toVersion, config })
    };
  } finally {
    if (backupDir && fs.existsSync(backupDir)) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {}
    }
    if (workTmp && fs.existsSync(workTmp)) {
      try {
        fs.rmSync(workTmp, { recursive: true, force: true });
      } catch {}
    }
    releaseUpgradeLock(lockFile);
  }
}
