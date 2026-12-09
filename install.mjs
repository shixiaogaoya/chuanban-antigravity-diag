import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkForUpdate, performUpgrade } from './src/lib/updater.mjs';
import { VERSION } from './src/lib/version.mjs';

export { VERSION };
export const JS_START_MARKER = '/* __AG_PLUGIN_DIAG_START__ */';
export const JS_END_MARKER = '/* __AG_PLUGIN_DIAG_END__ */';
export const CSS_START_MARKER = '/* __AG_PLUGIN_DIAG_START__ */';
export const CSS_END_MARKER = '/* __AG_PLUGIN_DIAG_END__ */';
export const PLUGIN_ID = 'chuanban-diag';
export const SIDECAR_KEY = 'chuanban-diag/diag_server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isSemverAtLeast(versionStr, minVersionStr) {
  const parse = (s) => {
    const m = String(s || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = parse(versionStr);
  const b = parse(minVersionStr);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

export function detectThemePatchVersion(userLayerDir) {
  if (!userLayerDir) return '';
  const manifestPath = path.join(path.dirname(path.resolve(userLayerDir)), 'core', 'manifest.json');
  try {
    if (!fs.existsSync(manifestPath)) return '';
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    return String(parsed?.version || '').trim();
  } catch {
    return '';
  }
}

export function upsertMarkerBlock(existingText, startMarker, endMarker, payloadText) {
  const block = `${startMarker}\n${String(payloadText || '').trimEnd()}\n${endMarker}`;
  const src = String(existingText || '');
  const re = new RegExp(`${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`, 'g');
  if (re.test(src)) {
    return src.replace(re, () => block);
  }
  const trimmed = src.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function removeMarkerBlock(existingText, startMarker, endMarker) {
  const src = String(existingText || '');
  const re = new RegExp(`\\n*${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n*`, 'g');
  const next = src.replace(re, '\n\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return next ? `${next}\n` : '';
}

export function patchAntigravityConfig(configObj = {}) {
  const next = configObj && typeof configObj === 'object' && !Array.isArray(configObj) ? structuredClone(configObj) : {};
  next.plugins = next.plugins && typeof next.plugins === 'object' && !Array.isArray(next.plugins) ? next.plugins : {};
  next.sidecars = next.sidecars && typeof next.sidecars === 'object' && !Array.isArray(next.sidecars) ? next.sidecars : {};

  next.plugins[PLUGIN_ID] = {
    ...(next.plugins[PLUGIN_ID] && typeof next.plugins[PLUGIN_ID] === 'object' ? next.plugins[PLUGIN_ID] : {}),
    enabled: true
  };
  next.sidecars[SIDECAR_KEY] = {
    ...(next.sidecars[SIDECAR_KEY] && typeof next.sidecars[SIDECAR_KEY] === 'object' ? next.sidecars[SIDECAR_KEY] : {}),
    enabled: true
  };
  return next;
}

export function unpatchAntigravityConfig(configObj = {}) {
  const next = configObj && typeof configObj === 'object' && !Array.isArray(configObj) ? structuredClone(configObj) : {};
  if (next.plugins && typeof next.plugins === 'object') {
    delete next.plugins[PLUGIN_ID];
  }
  if (next.sidecars && typeof next.sidecars === 'object') {
    delete next.sidecars[SIDECAR_KEY];
  }
  return next;
}

function atomicWriteText(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, filePath);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

export function parseCliArgs(argv = []) {
  const tokens = Array.isArray(argv) ? argv : [];
  let command = '';
  let json = false;
  let purge = false;
  let legacyUi = false;
  let noStop = false;
  let force = false;
  let help = false;
  let targetDir = '';
  let homeDir = '';

  for (let i = 0; i < tokens.length; i += 1) {
    const arg = String(tokens[i] ?? '');
    if (!arg) continue;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--purge') {
      purge = true;
    } else if (arg === '--legacy-ui') {
      legacyUi = true;
    } else if (arg === '--no-stop') {
      noStop = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--target-dir') {
      const next = tokens[++i];
      if (!next || String(next).startsWith('--')) {
        throw new Error('Missing value for --target-dir');
      }
      targetDir = String(next);
    } else if (arg.startsWith('--target-dir=')) {
      const val = arg.slice('--target-dir='.length);
      if (!val) throw new Error('Missing value for --target-dir');
      targetDir = val;
    } else if (arg === '--home') {
      const next = tokens[++i];
      if (!next || String(next).startsWith('--')) {
        throw new Error('Missing value for --home');
      }
      homeDir = String(next);
    } else if (arg.startsWith('--home=')) {
      const val = arg.slice('--home='.length);
      if (!val) throw new Error('Missing value for --home');
      homeDir = val;
    } else if (!arg.startsWith('-') && !command) {
      command = arg;
    }
  }

  return {
    command: command || 'status',
    json,
    purge,
    legacyUi,
    noStop,
    force,
    help,
    targetDir,
    homeDir
  };
}

export function resolveDefaultPaths(homeDir = os.homedir(), options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const explicitTargetDir = opts.targetDir ? String(opts.targetDir).trim() : '';
  const explicitHomeDir = opts.homeDir ? String(opts.homeDir).trim() : '';

  let baseHome = explicitHomeDir ? path.resolve(explicitHomeDir) : path.resolve(homeDir);
  if (!explicitHomeDir && explicitTargetDir) {
    const m = explicitTargetDir.match(/^(.*)[/\\]\.gemini[/\\]antigravity[/\\]theme-patch[/\\]user[/\\]?$/i);
    if (m && m[1]) {
      baseHome = path.resolve(m[1]);
    }
  }

  const userLayerDir = explicitTargetDir
    ? path.resolve(explicitTargetDir)
    : path.join(baseHome, '.gemini', 'antigravity', 'theme-patch', 'user');

  return {
    homeDir: baseHome,
    configPath: path.join(baseHome, '.gemini', 'config', 'config.json'),
    pluginDir: path.join(baseHome, '.gemini', 'config', 'plugins', PLUGIN_ID),
    sidecarDataDir: path.join(baseHome, '.gemini', 'antigravity', 'sidecar_data', PLUGIN_ID),
    userLayerDir
  };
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

function readConfigJsonSafe(configPath) {
  if (!fs.existsSync(configPath)) return {};
  const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    const backupPath = `${configPath}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(configPath, backupPath);
    } catch {}
    throw new Error(`Invalid JSON in ${configPath} (backed up to ${path.basename(backupPath)}): ${err?.message || err}`);
  }
}

function readRuntimeStatus(sidecarDataDir) {
  const rtPath = path.join(sidecarDataDir, 'diag_server', 'data', 'runtime.json');
  try {
    if (!fs.existsSync(rtPath)) return null;
    const data = JSON.parse(fs.readFileSync(rtPath, 'utf8').replace(/^\uFEFF/, ''));
    return {
      ...data,
      alive: isPidAlive(Number(data?.pid))
    };
  } catch {
    return null;
  }
}

function stopRunningSidecar(sidecarDataDir) {
  const rt = readRuntimeStatus(sidecarDataDir);
  if (rt?.alive && Number(rt.pid) > 0) {
    try {
      process.kill(Number(rt.pid), 'SIGTERM');
      return Number(rt.pid);
    } catch {}
  }
  return 0;
}

async function waitForPidExit(pid, timeoutMs = 1500) {
  if (!pid || !Number.isFinite(pid)) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

function copyDirFiles(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiles(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

export async function runInstall(paths, { legacyUi: _legacyUi = false, waitMs = 2500, stopSidecar = true } = {}) {
  const userCustomJs = path.join(paths.userLayerDir, 'custom.js');
  const userCustomCss = path.join(paths.userLayerDir, 'custom.css');
  const hasUserLayer = fs.existsSync(paths.userLayerDir);
  const themePatchVersion = hasUserLayer ? detectThemePatchVersion(paths.userLayerDir) : '';

  // 1. Deploy native Sidecar Web UI bundle into ~/.gemini/config/plugins/chuanban-diag/
  if (stopSidecar) {
    const stoppedPid = stopRunningSidecar(paths.sidecarDataDir);
    if (stoppedPid > 0) {
      await waitForPidExit(stoppedPid, 1500);
    }
  }
  const pluginSrc = path.join(__dirname, 'plugin');
  const sidecarSrc = path.join(__dirname, 'src', 'sidecar');
  const libSrc = path.join(__dirname, 'src', 'lib');
  const webUiSrc = path.join(__dirname, 'src', 'ui', 'sidecar');
  const diagServerDst = path.join(paths.pluginDir, 'sidecars', 'diag_server');
  const libDst = path.join(diagServerDst, 'lib');
  const webUiDst = path.join(diagServerDst, 'ui');

  fs.mkdirSync(diagServerDst, { recursive: true });
  fs.mkdirSync(path.join(paths.pluginDir, 'assets'), { recursive: true });

  // Clean previous code subtrees/modules so removed files never linger across upgrades
  if (fs.existsSync(libDst)) {
    fs.rmSync(libDst, { recursive: true, force: true });
  }
  if (fs.existsSync(webUiDst)) {
    fs.rmSync(webUiDst, { recursive: true, force: true });
  }
  for (const entry of fs.readdirSync(diagServerDst, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) {
      fs.unlinkSync(path.join(diagServerDst, entry.name));
    }
  }
  fs.mkdirSync(webUiDst, { recursive: true });

  fs.copyFileSync(path.join(pluginSrc, 'plugin.json'), path.join(paths.pluginDir, 'plugin.json'));
  fs.copyFileSync(path.join(pluginSrc, 'assets', 'logo.svg'), path.join(paths.pluginDir, 'assets', 'logo.svg'));
  fs.copyFileSync(
    path.join(pluginSrc, 'sidecars', 'diag_server', 'sidecar.json'),
    path.join(diagServerDst, 'sidecar.json')
  );
  fs.copyFileSync(
    path.join(pluginSrc, 'sidecars', 'diag_server', 'package.json'),
    path.join(diagServerDst, 'package.json')
  );

  copyDirFiles(sidecarSrc, diagServerDst);
  copyDirFiles(libSrc, libDst);
  copyDirFiles(webUiSrc, webUiDst);
  fs.copyFileSync(path.join(__dirname, 'src', 'ui', 'diag-logic.js'), path.join(webUiDst, 'diag-logic.js'));
  fs.copyFileSync(path.join(pluginSrc, 'assets', 'logo.svg'), path.join(webUiDst, 'logo.svg'));

  // 2. Patch ~/.gemini/config/config.json (preserving all existing keys)
  const existingCfg = readConfigJsonSafe(paths.configPath);
  const patchedCfg = patchAntigravityConfig(existingCfg);
  atomicWriteText(paths.configPath, JSON.stringify(patchedCfg, null, 2) + '\n');

  // 3. Clean any stale v1.x/legacy marker blocks from theme-patch user/custom.{js,css}
  let legacyUserLayerCleaned = false;
  if (hasUserLayer) {
    if (fs.existsSync(userCustomJs)) {
      const curJs = fs.readFileSync(userCustomJs, 'utf8');
      if (curJs.includes(JS_START_MARKER)) {
        atomicWriteText(userCustomJs, removeMarkerBlock(curJs, JS_START_MARKER, JS_END_MARKER));
        legacyUserLayerCleaned = true;
      }
    }
    if (fs.existsSync(userCustomCss)) {
      const curCss = fs.readFileSync(userCustomCss, 'utf8');
      if (curCss.includes(CSS_START_MARKER)) {
        atomicWriteText(userCustomCss, removeMarkerBlock(curCss, CSS_START_MARKER, CSS_END_MARKER));
        legacyUserLayerCleaned = true;
      }
    }
  }

  // 4. Wait briefly to see if Antigravity hot-started the sidecar
  if (stopSidecar && waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  const runtime = readRuntimeStatus(paths.sidecarDataDir);
  const uiMode = 'native-sidecar';
  const result = {
    ok: true,
    action: 'install',
    version: VERSION,
    uiMode,
    themePatchVersion: themePatchVersion || null,
    pluginDir: paths.pluginDir,
    configPatched: true,
    userLayerUpdated: false,
    legacyUserLayerCleaned,
    sidecarRunning: Boolean(runtime?.alive),
    runtime,
    restartRecommended: !runtime?.alive || !runtime?.hasWebUi
  };
  return result;
}

export function runUninstall(paths, { purge = false } = {}) {
  stopRunningSidecar(paths.sidecarDataDir);

  const userCustomJs = path.join(paths.userLayerDir, 'custom.js');
  const userCustomCss = path.join(paths.userLayerDir, 'custom.css');
  if (fs.existsSync(userCustomJs)) {
    const nextJs = removeMarkerBlock(fs.readFileSync(userCustomJs, 'utf8'), JS_START_MARKER, JS_END_MARKER);
    atomicWriteText(userCustomJs, nextJs);
  }
  if (fs.existsSync(userCustomCss)) {
    const nextCss = removeMarkerBlock(fs.readFileSync(userCustomCss, 'utf8'), CSS_START_MARKER, CSS_END_MARKER);
    atomicWriteText(userCustomCss, nextCss);
  }

  if (fs.existsSync(paths.configPath)) {
    const cfg = readConfigJsonSafe(paths.configPath);
    atomicWriteText(paths.configPath, JSON.stringify(unpatchAntigravityConfig(cfg), null, 2) + '\n');
  }

  if (fs.existsSync(paths.pluginDir)) {
    fs.rmSync(paths.pluginDir, { recursive: true, force: true });
  }
  if (purge && fs.existsSync(paths.sidecarDataDir)) {
    fs.rmSync(paths.sidecarDataDir, { recursive: true, force: true });
  }

  return { ok: true, action: 'uninstall', purged: purge };
}

export function runStatus(paths) {
  const userCustomJs = path.join(paths.userLayerDir, 'custom.js');
  const userCustomCss = path.join(paths.userLayerDir, 'custom.css');
  const jsText = fs.existsSync(userCustomJs) ? fs.readFileSync(userCustomJs, 'utf8') : '';
  const cssText = fs.existsSync(userCustomCss) ? fs.readFileSync(userCustomCss, 'utf8') : '';
  let cfg = {};
  try {
    cfg = readConfigJsonSafe(paths.configPath);
  } catch {}
  const runtime = readRuntimeStatus(paths.sidecarDataDir);
  const diagServerDir = path.join(paths.pluginDir, 'sidecars', 'diag_server');
  const sidecarJsonPath = path.join(diagServerDir, 'sidecar.json');
  let hasWebUiManifest = false;
  try {
    if (fs.existsSync(sidecarJsonPath)) {
      hasWebUiManifest = Boolean(JSON.parse(fs.readFileSync(sidecarJsonPath, 'utf8').replace(/^\uFEFF/, ''))?.has_web_ui);
    }
  } catch {}
  const webUiInstalled =
    fs.existsSync(path.join(diagServerDir, 'ui', 'index.html')) &&
    fs.existsSync(path.join(diagServerDir, 'ui', 'app.js')) &&
    fs.existsSync(path.join(diagServerDir, 'ui', 'diag-logic.js'));
  const themePatchVersion = fs.existsSync(paths.userLayerDir) ? detectThemePatchVersion(paths.userLayerDir) : '';
  const customJsInjected = jsText.includes(JS_START_MARKER) && jsText.includes(JS_END_MARKER);
  const customCssInjected = cssText.includes(CSS_START_MARKER) && cssText.includes(CSS_END_MARKER);

  return {
    version: VERSION,
    uiMode: customJsInjected ? 'legacy-modal' : 'native-sidecar',
    themePatchVersion: themePatchVersion || null,
    pluginInstalled: fs.existsSync(path.join(paths.pluginDir, 'plugin.json')),
    sidecarFilesInstalled: fs.existsSync(path.join(diagServerDir, 'server.mjs')),
    webUiInstalled,
    hasWebUiManifest,
    configPluginEnabled: cfg?.plugins?.[PLUGIN_ID]?.enabled === true,
    configSidecarEnabled: cfg?.sidecars?.[SIDECAR_KEY]?.enabled === true,
    customJsInjected,
    customCssInjected,
    sidecarAlive: Boolean(runtime?.alive),
    runtime
  };
}

export function sameFilePath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const ra = norm(a);
  const rb = norm(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const isMain = sameFilePath(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  const usage =
    'Usage: node install.mjs <install|uninstall|status|check-update|upgrade> [--json] [--purge] [--legacy-ui] [--no-stop] [--force] [--target-dir <path>] [--home <path>]';
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err?.message || String(err));
    console.error(usage);
    process.exit(1);
  }
  if (parsed.help) {
    console.log(usage);
    process.exit(0);
  }
  const paths = resolveDefaultPaths(os.homedir(), {
    targetDir: parsed.targetDir,
    homeDir: parsed.homeDir
  });
  const sidecarDataSubdir = path.join(paths.sidecarDataDir, 'diag_server', 'data');
  if (parsed.command === 'install') {
    const out = await runInstall(paths, {
      legacyUi: parsed.legacyUi,
      stopSidecar: !parsed.noStop,
      waitMs: parsed.noStop ? 0 : 2500
    });
    console.log(JSON.stringify(out, null, 2));
  } else if (parsed.command === 'uninstall') {
    const out = runUninstall(paths, { purge: parsed.purge });
    console.log(JSON.stringify(out, null, 2));
  } else if (parsed.command === 'status') {
    const out = runStatus(paths);
    console.log(JSON.stringify(out, null, 2));
  } else if (parsed.command === 'check-update') {
    const out = await checkForUpdate({
      dataDir: sidecarDataSubdir,
      currentVersion: VERSION,
      force: parsed.force,
      skipCooldown: parsed.force
    });
    console.log(JSON.stringify(out, null, 2));
  } else if (parsed.command === 'upgrade') {
    const out = await performUpgrade({
      dataDir: sidecarDataSubdir,
      homeDir: paths.homeDir,
      currentVersion: VERSION,
      targetDir: parsed.targetDir,
      legacyUi: parsed.legacyUi,
      inProcessSidecar: false,
      allowReinstall: parsed.force
    });
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exitCode = 1;
  } else {
    console.error(usage);
    process.exit(1);
  }
}
