import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { VERSION as INSTALLED_VERSION, resolveDefaultPaths, runInstall } from '../install.mjs';
import { buildReleaseBundle } from '../scripts/build-release.mjs';
import {
  checkForUpdate,
  compareSemver,
  isAllowedUpdateUrl,
  parseWindowsProxyServer,
  performUpgrade,
  readUpdateStatus
} from '../src/lib/updater.mjs';
import { VERSION } from '../src/lib/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function buildUnsafeTraversalTarGz(entryName) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(entryName, 0, Math.min(99, Buffer.byteLength(entryName)), 'utf8');
  hdr.write('0000644\0', 100, 'ascii');
  hdr.write('0000000\0', 108, 'ascii');
  hdr.write('0000000\0', 116, 'ascii');
  hdr.write('00000000000\0', 124, 'ascii');
  hdr.write('00000000000\0', 136, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr.write('0', 156, 'ascii');
  hdr.write('ustar\0', 257, 'ascii');
  hdr.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return zlib.gzipSync(Buffer.concat([hdr, Buffer.alloc(1024, 0)]));
}

test('version constants stay synchronized across package.json, plugin.json, diag_server, install.mjs, and version.mjs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin', 'plugin.json'), 'utf8'));
  const sidecarPkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'plugin', 'sidecars', 'diag_server', 'package.json'), 'utf8')
  );
  assert.equal(pkg.version, VERSION);
  assert.equal(plugin.version, VERSION);
  assert.equal(sidecarPkg.version, VERSION);
  assert.equal(INSTALLED_VERSION, VERSION);
});

test('compareSemver, isAllowedUpdateUrl, and parseWindowsProxyServer handle edge cases strictly', () => {
  assert.equal(compareSemver('3.0.0', '2.1.0'), 1);
  assert.equal(compareSemver('v3.0.0', '3.0.0'), 0);
  assert.equal(compareSemver('3.0.0-beta.1', '3.0.0'), -1);
  assert.equal(compareSemver('3.0.0-beta.2', '3.0.0-beta.1'), 1);

  assert.equal(
    isAllowedUpdateUrl('https://github.com/shixiaogaoya/chuanban-antigravity-diag/releases/latest/download/latest.json'),
    true
  );
  assert.equal(
    isAllowedUpdateUrl('https://api.github.com/repos/shixiaogaoya/chuanban-antigravity-diag/releases/latest'),
    true
  );
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/github-production-release-asset/123'), true);
  assert.equal(isAllowedUpdateUrl('https://github.com/evil/other-repo/releases/latest'), false);
  assert.equal(isAllowedUpdateUrl('http://github.com/shixiaogaoya/chuanban-antigravity-diag'), false);
  assert.equal(
    isAllowedUpdateUrl('http://127.0.0.1:4321/latest.json', { allowLoopbackOrigin: 'http://127.0.0.1:4321' }),
    true
  );
  assert.equal(
    isAllowedUpdateUrl('http://127.0.0.1:9999/latest.json', { allowLoopbackOrigin: 'http://127.0.0.1:4321' }),
    false
  );

  assert.equal(parseWindowsProxyServer('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:7891'), '');
});

test('loopback update check, mandatory sha256, unsafe archive rejection, hot upgrade, and clean rollback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-upd-'));
  const relDir = path.join(tmp, 'release');
  const badRelDir = path.join(tmp, 'bad-release');
  const unsafeRelDir = path.join(tmp, 'unsafe-release');
  const homeDir = path.join(tmp, 'home');
  const paths = resolveDefaultPaths(homeDir);
  const dataDir = path.join(paths.sidecarDataDir, 'diag_server', 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  await runInstall(paths, { waitMs: 0 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(paths.pluginDir, 'plugin.json'), 'utf8')).version, VERSION);

  let mode = 'good';
  let serverOrigin = '';
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (mode === '404') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    if (urlPath === '/latest.json') {
      if (mode === 'missing_sha') {
        const m = JSON.parse(fs.readFileSync(path.join(relDir, 'latest.json'), 'utf8'));
        m.sha256 = '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(m));
        return;
      }
      if (mode === 'unsafe_tar') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(fs.readFileSync(path.join(unsafeRelDir, 'latest.json')));
        return;
      }
      const m = JSON.parse(fs.readFileSync(path.join(relDir, 'latest.json'), 'utf8'));
      if (mode === 'bad_sha') {
        m.sha256 = '0'.repeat(64);
      } else if (mode === 'bad_install') {
        const badM = JSON.parse(fs.readFileSync(path.join(badRelDir, 'latest.json'), 'utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(badM));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(m));
      return;
    }
    const baseDir = mode === 'bad_install' ? badRelDir : mode === 'unsafe_tar' ? unsafeRelDir : relDir;
    const filePath = path.join(baseDir, path.basename(urlPath));
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(fs.readFileSync(filePath));
      return;
    }
    res.writeHead(404);
    res.end('Missing');
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    serverOrigin = `http://127.0.0.1:${addr.port}`;
    const latestUrl = `${serverOrigin}/latest.json`;
    const api404Url = `${serverOrigin}/api-missing`;

    const built = buildReleaseBundle({
      outDir: relDir,
      version: '3.9.9',
      notes: '- Added Zero-CDP quota engine\n- Added mandatory SHA-256 verification',
      baseDownloadUrl: serverOrigin,
      releaseUrl: `${serverOrigin}/release-notes`
    });
    assert.ok(fs.existsSync(built.bundlePath));
    assert.equal(built.changelog.length, 2);

    // Unsafe traversal tar fixture (v4.1.0)
    fs.mkdirSync(unsafeRelDir, { recursive: true });
    const unsafeGz = buildUnsafeTraversalTarGz('../evil.txt');
    const unsafeBundle = path.join(unsafeRelDir, 'chuanban-diag-v4.1.0.tar.gz');
    fs.writeFileSync(unsafeBundle, unsafeGz);
    const unsafeSha = crypto.createHash('sha256').update(unsafeGz).digest('hex');
    fs.writeFileSync(
      path.join(unsafeRelDir, 'latest.json'),
      JSON.stringify({
        version: '4.1.0',
        tag: 'v4.1.0',
        minNodeVersion: '22.13.0',
        bundleFile: 'chuanban-diag-v4.1.0.tar.gz',
        bundleUrl: `${serverOrigin}/chuanban-diag-v4.1.0.tar.gz`,
        sha256: unsafeSha,
        bundleBytes: unsafeGz.length,
        releaseUrl: `${serverOrigin}/unsafe`
      })
    );

    // Prepare failing install archive (v4.0.0) to verify backup rollback
    fs.mkdirSync(badRelDir, { recursive: true });
    const badStage = path.join(tmp, 'bad-stage', 'chuanban-diag');
    fs.mkdirSync(path.join(badStage, 'plugin'), { recursive: true });
    fs.mkdirSync(path.join(badStage, 'src', 'sidecar'), { recursive: true });
    fs.writeFileSync(path.join(badStage, 'plugin', 'plugin.json'), JSON.stringify({ name: 'chuanban-diag', version: '4.0.0' }));
    fs.writeFileSync(path.join(badStage, 'src', 'sidecar', 'server.mjs'), '// stub');
    fs.writeFileSync(path.join(badStage, 'install.mjs'), 'console.error("boom"); process.exit(2);\n');
    const badBundle = path.join(badRelDir, 'chuanban-diag-v4.0.0.tar.gz');
    execFileSync('tar', ['-czf', badBundle, '-C', path.join(tmp, 'bad-stage'), 'chuanban-diag']);
    const badBuf = fs.readFileSync(badBundle);
    const badSha = crypto.createHash('sha256').update(badBuf).digest('hex');
    fs.writeFileSync(
      path.join(badRelDir, 'latest.json'),
      JSON.stringify({
        version: '4.0.0',
        tag: 'v4.0.0',
        minNodeVersion: '22.13.0',
        bundleFile: 'chuanban-diag-v4.0.0.tar.gz',
        bundleUrl: `${serverOrigin}/chuanban-diag-v4.0.0.tar.gz`,
        sha256: badSha,
        bundleBytes: badBuf.length,
        releaseUrl: `${serverOrigin}/bad`
      })
    );

    // 1. 404 returns clean non-error status
    mode = '404';
    const r404 = await checkForUpdate({
      dataDir,
      currentVersion: VERSION,
      force: true,
      skipCooldown: true,
      latestJsonUrl: latestUrl,
      apiReleaseUrl: api404Url,
      allowLoopbackOrigin: serverOrigin
    });
    assert.equal(r404.ok, true);
    assert.equal(r404.noRelease, true);
    assert.equal(r404.updateAvailable, false);
    assert.equal(r404.error, '');

    // 2. Empty sha256 in latest.json is strictly rejected
    mode = 'missing_sha';
    const rMissingSha = await performUpgrade({
      dataDir,
      homeDir,
      currentVersion: VERSION,
      inProcessSidecar: true,
      latestJsonUrl: latestUrl,
      apiReleaseUrl: '',
      allowLoopbackOrigin: serverOrigin
    });
    assert.equal(rMissingSha.ok, false);

    // 3. Unsafe tar entry (../evil.txt) is rejected before extraction
    mode = 'unsafe_tar';
    const rUnsafe = await performUpgrade({
      dataDir,
      homeDir,
      currentVersion: VERSION,
      inProcessSidecar: true,
      latestJsonUrl: latestUrl,
      apiReleaseUrl: '',
      allowLoopbackOrigin: serverOrigin
    });
    assert.equal(rUnsafe.ok, false);
    assert.equal(rUnsafe.reason, 'unsafe_archive');

    // 4. SHA-256 mismatch aborts upgrade cleanly without altering installed VERSION
    mode = 'bad_sha';
    const rBadSha = await performUpgrade({
      dataDir,
      homeDir,
      currentVersion: VERSION,
      inProcessSidecar: true,
      latestJsonUrl: latestUrl,
      apiReleaseUrl: '',
      allowLoopbackOrigin: serverOrigin
    });
    assert.equal(rBadSha.ok, false);
    assert.equal(rBadSha.reason, 'sha256_mismatch');
    assert.equal(JSON.parse(fs.readFileSync(path.join(paths.pluginDir, 'plugin.json'), 'utf8')).version, VERSION);

    // 5. Valid hot upgrade (VERSION -> 3.9.9) updates pluginDir with zero .bak-* siblings under plugins/
    mode = 'good';
    const chkGood = await checkForUpdate({
      dataDir,
      currentVersion: VERSION,
      force: true,
      skipCooldown: true,
      latestJsonUrl: latestUrl,
      apiReleaseUrl: '',
      allowLoopbackOrigin: serverOrigin
    });
    assert.equal(chkGood.ok, true);
    assert.equal(chkGood.updateAvailable, true);
    assert.equal(chkGood.latestVersion, '3.9.9');

    const rGood = await performUpgrade({
      dataDir,
      homeDir,
      currentVersion: VERSION,
      inProcessSidecar: true,
      latestJsonUrl: latestUrl,
      apiReleaseUrl: '',
      allowLoopbackOrigin: serverOrigin
    });
    assert.equal(rGood.ok, true, JSON.stringify(rGood));
    assert.equal(rGood.upgraded, true);
    assert.equal(rGood.hotReloading, true);
    assert.equal(rGood.toVersion, '3.9.9');
    assert.equal(JSON.parse(fs.readFileSync(path.join(paths.pluginDir, 'plugin.json'), 'utf8')).version, '3.9.9');
    assert.equal(fs.existsSync(path.join(dataDir, 'upgrade.lock')), false);
    const pluginSiblings = fs.readdirSync(path.dirname(paths.pluginDir));
    assert.equal(pluginSiblings.some((n) => n.includes('.bak-')), false);
    const stAfter = readUpdateStatus({ dataDir, currentVersion: '3.9.9' });
    assert.equal(stAfter.updateAvailable, false);
    assert.equal(stAfter.lastUpgrade?.ok, true);
    assert.equal(stAfter.lastUpgrade?.toVersion, '3.9.9');

    // 6. Failing installer rolls back & keeps 3.9.9 intact
    mode = 'bad_install';
    const rFailInst = await performUpgrade({
      dataDir,
      homeDir,
      currentVersion: '3.9.9',
      inProcessSidecar: true,
      latestJsonUrl: latestUrl,
      apiReleaseUrl: '',
      allowLoopbackOrigin: serverOrigin
    });
    assert.equal(rFailInst.ok, false);
    assert.equal(rFailInst.reason, 'install_failed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(paths.pluginDir, 'plugin.json'), 'utf8')).version, '3.9.9');
    assert.equal(fs.existsSync(path.join(dataDir, 'upgrade.lock')), false);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('concurrent dual-channel check short-circuits immediately when API returns 404 even if channel 1 stalls', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-race-'));
  const slowTimers = new Set();
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/api-404') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const timer = setTimeout(() => {
      slowTimers.delete(timer);
      if (!res.destroyed) {
        res.writeHead(404);
        res.end('Slow');
      }
    }, 3000);
    slowTimers.add(timer);
    req.on('close', () => {
      clearTimeout(timer);
      slowTimers.delete(timer);
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const t0 = performance.now();
    const res = await checkForUpdate({
      dataDir: tmp,
      currentVersion: VERSION,
      force: true,
      skipCooldown: true,
      latestJsonUrl: `${origin}/slow-latest.json`,
      apiReleaseUrl: `${origin}/api-404`,
      allowLoopbackOrigin: origin
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.noRelease, true);
    assert.equal(res.updateAvailable, false);
    assert.ok(elapsedMs < 700, `Expected short-circuit under 700ms, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    for (const t of slowTimers) clearTimeout(t);
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GitHub API asset digest shortcuts sha256 and short-circuits slower channel 1', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-digest-'));
  const digestHex = 'a'.repeat(64);
  const slowTimers = new Set();
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/api-release') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v3.9.9',
          html_url: `http://127.0.0.1:${server.address().port}/rel`,
          body: '- Faster release checks',
          assets: [
            {
              name: 'chuanban-diag-v3.9.9.tar.gz',
              size: 12345,
              digest: `sha256:${digestHex}`,
              browser_download_url: `http://127.0.0.1:${server.address().port}/chuanban-diag-v3.9.9.tar.gz`
            }
          ]
        })
      );
      return;
    }
    const timer = setTimeout(() => {
      slowTimers.delete(timer);
      if (!res.destroyed) {
        res.writeHead(404);
        res.end('Slow');
      }
    }, 3000);
    slowTimers.add(timer);
    req.on('close', () => {
      clearTimeout(timer);
      slowTimers.delete(timer);
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const t0 = performance.now();
    const res = await checkForUpdate({
      dataDir: tmp,
      currentVersion: VERSION,
      force: true,
      skipCooldown: true,
      latestJsonUrl: `${origin}/slow-latest.json`,
      apiReleaseUrl: `${origin}/api-release`,
      allowLoopbackOrigin: origin
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.updateAvailable, true);
    assert.equal(res.latestVersion, '3.9.9');
    assert.equal(res.sha256, digestHex);
    assert.ok(elapsedMs < 750, `Expected digest grace short-circuit under 750ms, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    for (const t of slowTimers) clearTimeout(t);
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
