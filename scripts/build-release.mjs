import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameFilePath } from '../install.mjs';
import { MIN_NODE_VERSION, REPO_URL, VERSION } from '../src/lib/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function copyTreeFiltered(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeFiltered(s, d);
    } else if (!entry.name.endsWith('.tmp')) {
      fs.copyFileSync(s, d);
    }
  }
}

export function parseChangelogText(rawNotes) {
  const lines = String(rawNotes || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•]\s+/, '').trim())
    .filter((l) => l && !l.startsWith('#'));
  return lines.slice(0, 8);
}

export function buildReleaseBundle({
  sourceDir = REPO_ROOT,
  outDir = path.join(REPO_ROOT, 'dist-release'),
  version = '',
  notes = '',
  notesFile = '',
  baseDownloadUrl = '',
  releaseUrl = ''
} = {}) {
  const pkgPath = path.join(sourceDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const targetVersion = String(version || pkg.version || VERSION).replace(/^v/i, '').trim();
  if (!targetVersion) {
    throw new Error('Release version is empty');
  }
  if (!version && targetVersion !== VERSION) {
    throw new Error(`Version mismatch: package.json=${pkg.version}, src/lib/version.mjs=${VERSION}`);
  }
  if (!version) {
    const pluginPkg = JSON.parse(fs.readFileSync(path.join(sourceDir, 'plugin', 'plugin.json'), 'utf8'));
    const sidecarPkg = JSON.parse(
      fs.readFileSync(path.join(sourceDir, 'plugin', 'sidecars', 'diag_server', 'package.json'), 'utf8')
    );
    if (pluginPkg.version !== targetVersion || sidecarPkg.version !== targetVersion) {
      throw new Error(
        `Version mismatch: target=${targetVersion}, plugin.json=${pluginPkg.version}, diag_server/package.json=${sidecarPkg.version}`
      );
    }
  }

  const tag = `v${targetVersion}`;
  const absOutDir = path.resolve(outDir);
  fs.mkdirSync(absOutDir, { recursive: true });

  const stageTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chuanban-diag-rel-'));
  try {
    const bundleRootName = 'chuanban-diag';
    const stageRoot = path.join(stageTmp, bundleRootName);
    fs.mkdirSync(stageRoot, { recursive: true });

    for (const fileName of ['install.mjs', 'package.json', 'LICENSE']) {
      const srcFile = path.join(sourceDir, fileName);
      if (fs.existsSync(srcFile)) {
        fs.copyFileSync(srcFile, path.join(stageRoot, fileName));
      }
    }
    copyTreeFiltered(path.join(sourceDir, 'plugin'), path.join(stageRoot, 'plugin'));
    copyTreeFiltered(path.join(sourceDir, 'src'), path.join(stageRoot, 'src'));

    if (version) {
      const stPkg = JSON.parse(fs.readFileSync(path.join(stageRoot, 'package.json'), 'utf8'));
      stPkg.version = targetVersion;
      fs.writeFileSync(path.join(stageRoot, 'package.json'), JSON.stringify(stPkg, null, 2) + '\n', 'utf8');

      const stPluginPath = path.join(stageRoot, 'plugin', 'plugin.json');
      const stPlugin = JSON.parse(fs.readFileSync(stPluginPath, 'utf8'));
      stPlugin.version = targetVersion;
      fs.writeFileSync(stPluginPath, JSON.stringify(stPlugin, null, 2) + '\n', 'utf8');

      const stSidecarPkgPath = path.join(stageRoot, 'plugin', 'sidecars', 'diag_server', 'package.json');
      if (fs.existsSync(stSidecarPkgPath)) {
        const stSidecarPkg = JSON.parse(fs.readFileSync(stSidecarPkgPath, 'utf8'));
        stSidecarPkg.version = targetVersion;
        fs.writeFileSync(stSidecarPkgPath, JSON.stringify(stSidecarPkg, null, 2) + '\n', 'utf8');
      }

      const stVerPath = path.join(stageRoot, 'src', 'lib', 'version.mjs');
      const stVerSrc = fs.readFileSync(stVerPath, 'utf8').replace(/export const VERSION = '[^']+';/, `export const VERSION = '${targetVersion}';`);
      fs.writeFileSync(stVerPath, stVerSrc, 'utf8');
    }

    const bundleFile = `chuanban-diag-${tag}.tar.gz`;
    const bundlePath = path.join(absOutDir, bundleFile);
    if (fs.existsSync(bundlePath)) fs.unlinkSync(bundlePath);

    execFileSync('tar', ['-czf', bundlePath, '-C', stageTmp, bundleRootName], {
      windowsHide: true,
      stdio: 'pipe',
      env: { ...process.env, COPYFILE_DISABLE: '1' }
    });

    const buf = fs.readFileSync(bundlePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const shaFile = `${bundleFile}.sha256`;
    fs.writeFileSync(path.join(absOutDir, shaFile), `${sha256}  ${bundleFile}\n`, 'utf8');

    const rawNotes = notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8') : notes;
    const dlBase = String(baseDownloadUrl || `${REPO_URL}/releases/download/${tag}`).replace(/\/+$/, '');
    const manifest = {
      version: targetVersion,
      tag,
      releasedAt: new Date().toISOString(),
      minNodeVersion: MIN_NODE_VERSION,
      bundleFile,
      bundleUrl: `${dlBase}/${bundleFile}`,
      sha256,
      bundleBytes: buf.length,
      releaseUrl: releaseUrl || `${REPO_URL}/releases/tag/${tag}`,
      changelog: parseChangelogText(rawNotes)
    };
    const manifestPath = path.join(absOutDir, 'latest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    return {
      ...manifest,
      outDir: absOutDir,
      bundlePath,
      shaPath: path.join(absOutDir, shaFile),
      manifestPath
    };
  } finally {
    fs.rmSync(stageTmp, { recursive: true, force: true });
  }
}

function parseCliFlags(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--version') opts.version = argv[++i];
    else if (a === '--source-dir') opts.sourceDir = argv[++i];
    else if (a === '--notes') opts.notes = argv[++i];
    else if (a === '--notes-file') opts.notesFile = argv[++i];
    else if (a === '--base-download-url') opts.baseDownloadUrl = argv[++i];
    else if (a === '--release-url') opts.releaseUrl = argv[++i];
  }
  return opts;
}

const isMain = sameFilePath(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  const res = buildReleaseBundle(parseCliFlags(process.argv.slice(2)));
  console.log(JSON.stringify(res, null, 2));
}
