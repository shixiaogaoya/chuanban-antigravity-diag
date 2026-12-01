import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function readRuntimeStatus(sidecarDataDir) {
  const rtPath = path.join(sidecarDataDir, 'diag_server', 'data', 'runtime.json');
  try {
    if (!fs.existsSync(rtPath)) return null;
    const data = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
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
    } catch {}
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

async function runInstall(paths) {
  const userCustomJs = path.join(paths.userLayerDir, 'custom.js');
  const userCustomCss = path.join(paths.userLayerDir, 'custom.css');
  if (!fs.existsSync(paths.userLayerDir)) {
    throw new Error(`Chuanban user layer directory not found: ${paths.userLayerDir}`);
  }

  // 1. Deploy plugin & sidecar bundle into ~/.gemini/config/plugins/chuanban-diag/
  stopRunningSidecar(paths.sidecarDataDir);
  const pluginSrc = path.join(__dirname, 'plugin');
  const sidecarSrc = path.join(__dirname, 'src', 'sidecar');
  const libSrc = path.join(__dirname, 'src', 'lib');
  const diagServerDst = path.join(paths.pluginDir, 'sidecars', 'diag_server');

  fs.mkdirSync(diagServerDst, { recursive: true });
  fs.copyFileSync(path.join(pluginSrc, 'plugin.json'), path.join(paths.pluginDir, 'plugin.json'));
  fs.copyFileSync(
    path.join(pluginSrc, 'sidecars', 'diag_server', 'sidecar.json'),
    path.join(diagServerDst, 'sidecar.json')
  );
  copyDirFiles(sidecarSrc, diagServerDst);
  copyDirFiles(libSrc, path.join(diagServerDst, 'lib'));

  // 2. Patch ~/.gemini/config/config.json (preserving all existing keys)
  let existingCfg = {};
  if (fs.existsSync(paths.configPath)) {
    existingCfg = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
  }
  const patchedCfg = patchAntigravityConfig(existingCfg);
  atomicWriteText(paths.configPath, JSON.stringify(patchedCfg, null, 2) + '\n');

  // 3. Upsert marker blocks into Chuanban user/custom.js & user/custom.css
  const uiJs = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'diag-ui.js'), 'utf8');
  const uiCss = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'diag-ui.css'), 'utf8');

  const curJs = fs.existsSync(userCustomJs) ? fs.readFileSync(userCustomJs, 'utf8') : '';
  const curCss = fs.existsSync(userCustomCss) ? fs.readFileSync(userCustomCss, 'utf8') : '';

  const nextJs = upsertMarkerBlock(curJs, JS_START_MARKER, JS_END_MARKER, uiJs);
  const nextCss = upsertMarkerBlock(curCss, CSS_START_MARKER, CSS_END_MARKER, uiCss);

  // Validate resulting custom.js parses cleanly inside new Function('ctx', 'boot', ...) BEFORE writing
  new Function('ctx', 'boot', nextJs);

  atomicWriteText(userCustomJs, nextJs);
  atomicWriteText(userCustomCss, nextCss);

  // 4. Wait briefly to see if Antigravity hot-started the sidecar
  await new Promise((r) => setTimeout(r, 2500));
  const runtime = readRuntimeStatus(paths.sidecarDataDir);

  console.log(
    JSON.stringify(
      {
        ok: true,
        action: 'install',
        pluginDir: paths.pluginDir,
        configPatched: true,
        userLayerUpdated: true,
        sidecarRunning: Boolean(runtime?.alive),
        runtime,
        restartRecommended: !runtime?.alive
      },
      null,
      2
    )
  );
}

function runUninstall(paths, { purge = false } = {}) {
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
    const cfg = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
    atomicWriteText(paths.configPath, JSON.stringify(unpatchAntigravityConfig(cfg), null, 2) + '\n');
  }

  if (fs.existsSync(paths.pluginDir)) {
    fs.rmSync(paths.pluginDir, { recursive: true, force: true });
  }
  if (purge && fs.existsSync(paths.sidecarDataDir)) {
    fs.rmSync(paths.sidecarDataDir, { recursive: true, force: true });
  }

  console.log(JSON.stringify({ ok: true, action: 'uninstall', purged: purge }, null, 2));
}

function runStatus(paths) {
  const userCustomJs = path.join(paths.userLayerDir, 'custom.js');
  const userCustomCss = path.join(paths.userLayerDir, 'custom.css');
  const jsText = fs.existsSync(userCustomJs) ? fs.readFileSync(userCustomJs, 'utf8') : '';
  const cssText = fs.existsSync(userCustomCss) ? fs.readFileSync(userCustomCss, 'utf8') : '';
  let cfg = {};
  try {
    if (fs.existsSync(paths.configPath)) cfg = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
  } catch {}
  const runtime = readRuntimeStatus(paths.sidecarDataDir);

  console.log(
    JSON.stringify(
      {
        pluginInstalled: fs.existsSync(path.join(paths.pluginDir, 'plugin.json')),
        sidecarFilesInstalled: fs.existsSync(path.join(paths.pluginDir, 'sidecars', 'diag_server', 'server.mjs')),
        configPluginEnabled: cfg?.plugins?.[PLUGIN_ID]?.enabled === true,
        configSidecarEnabled: cfg?.sidecars?.[SIDECAR_KEY]?.enabled === true,
        customJsInjected: jsText.includes(JS_START_MARKER) && jsText.includes(JS_END_MARKER),
        customCssInjected: cssText.includes(CSS_START_MARKER) && cssText.includes(CSS_END_MARKER),
        sidecarAlive: Boolean(runtime?.alive),
        runtime
      },
      null,
      2
    )
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const usage = 'Usage: node install.mjs <install|uninstall|status> [--json] [--purge] [--target-dir <path>] [--home <path>]';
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
  if (parsed.command === 'install') {
    await runInstall(paths);
  } else if (parsed.command === 'uninstall') {
    runUninstall(paths, { purge: parsed.purge });
  } else if (parsed.command === 'status') {
    runStatus(paths);
  } else {
    console.error(usage);
    process.exit(1);
  }
}
