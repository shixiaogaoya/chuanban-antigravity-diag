import { execFile } from 'node:child_process';

const PROXY_CACHE_TTL_MS = 60 * 1000;
let cachedRegProxy = '';
let cachedRegProxyAtMs = 0;

/**
 * Parse Windows Registry ProxyServer string (`host:port` or `http=...;https=...`).
 * Ignores standalone SOCKS proxies since HTTP/HTTPS fetches use HTTP proxy semantics.
 */
export function parseWindowsProxyServer(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return '';
  if (!txt.includes('=')) {
    if (/^socks=/i.test(txt)) return '';
    return /^https?:\/\//i.test(txt) ? txt : `http://${txt}`;
  }
  const map = new Map();
  for (const part of txt.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const proto = part.slice(0, idx).trim().toLowerCase();
    const hostPort = part.slice(idx + 1).trim();
    if (hostPort) map.set(proto, hostPort);
  }
  const chosen = map.get('https') || map.get('http') || '';
  if (!chosen) return '';
  return /^https?:\/\//i.test(chosen) ? chosen : `http://${chosen}`;
}

export function execFileAsync(bin, args, opts = {}) {
  const { signal, ...restOpts } = opts;
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, aborted: true, code: 'ABORT_ERR', stdout: '', stderr: '' });
      return;
    }
    execFile(
      bin,
      args,
      {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        timeout: 10000,
        ...(signal ? { signal } : {}),
        ...restOpts
      },
      (err, stdout, stderr) => {
        const aborted = Boolean(
          signal?.aborted || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
        );
        resolve({
          ok: !err,
          aborted,
          code: aborted ? 'ABORT_ERR' : err ? (typeof err.code === 'number' ? err.code : String(err.code || 'ERR')) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || '')
        });
      }
    );
  });
}

/**
 * Resolve HTTP/HTTPS proxy URL from environment variables or Windows Internet Settings registry.
 */
export async function resolveProxyUrl() {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    '';
  if (String(envProxy).trim()) {
    return String(envProxy).trim();
  }
  if (process.platform !== 'win32') return '';
  const now = Date.now();
  if (cachedRegProxyAtMs > 0 && now - cachedRegProxyAtMs < PROXY_CACHE_TTL_MS) {
    return cachedRegProxy;
  }
  const r = await execFileAsync(
    'reg',
    ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
    { timeout: 2500 }
  );
  let resolved = '';
  if (r.ok && r.stdout) {
    const enabledMatch = r.stdout.match(/ProxyEnable[ \t]+REG_DWORD[ \t]+0x([0-9a-f]+)/i);
    if (enabledMatch && parseInt(enabledMatch[1], 16) === 1) {
      const serverMatch = r.stdout.match(/ProxyServer[ \t]+REG_SZ[ \t]*([^\r\n]*)/i);
      if (serverMatch && serverMatch[1]) {
        resolved = parseWindowsProxyServer(serverMatch[1]);
      }
    }
  }
  cachedRegProxy = resolved;
  cachedRegProxyAtMs = Date.now();
  return resolved;
}
