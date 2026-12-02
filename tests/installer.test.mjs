import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  JS_END_MARKER,
  JS_START_MARKER,
  CSS_END_MARKER,
  CSS_START_MARKER,
  isSemverAtLeast,
  parseCliArgs,
  patchAntigravityConfig,
  removeMarkerBlock,
  resolveDefaultPaths,
  runInstall,
  runStatus,
  runUninstall,
  unpatchAntigravityConfig,
  upsertMarkerBlock
} from '../install.mjs';

test('upserts and removes marker blocks idempotently without touching existing blocks', () => {
  const existing = '/* __AG_CUSTOM_CONTEXT_MENU_START__ */\nconsole.log(1);\n/* __AG_CUSTOM_CONTEXT_MENU_END__ */\n';
  const once = upsertMarkerBlock(existing, JS_START_MARKER, JS_END_MARKER, 'console.log("v1");');
  assert.ok(once.includes('__AG_CUSTOM_CONTEXT_MENU_START__'));
  assert.ok(once.includes('console.log("v1");'));

  const twice = upsertMarkerBlock(once, JS_START_MARKER, JS_END_MARKER, "const s = '$'; console.log(\"v2\");");
  assert.equal(twice.match(/__AG_PLUGIN_DIAG_START__/g)?.length, 1);
  assert.ok(twice.includes("const s = '$';"));
  assert.ok(twice.includes('console.log("v2");'));
  assert.ok(!twice.includes('console.log("v1");'));

  const cleaned = removeMarkerBlock(twice, JS_START_MARKER, JS_END_MARKER);
  assert.ok(!cleaned.includes('__AG_PLUGIN_DIAG_START__'));
  assert.ok(cleaned.includes('console.log(1);'));
});

test('patches and unpatches config.json preserving unrelated plugins, sidecars, and userSettings', () => {
  const orig = {
    plugins: { cloudflare: { installedFrom: { version: '1.0.4' } } },
    sidecars: { 'swarm/swarm_board': { projectId: 'abc' } },
    userSettings: { themeMode: 'THEME_MODE_DARK' }
  };

  const patched = patchAntigravityConfig(orig);
  assert.equal(patched.plugins.cloudflare.installedFrom.version, '1.0.4');
  assert.equal(patched.plugins['chuanban-diag'].enabled, true);
  assert.equal(patched.sidecars['swarm/swarm_board'].projectId, 'abc');
  assert.equal(patched.sidecars['chuanban-diag/diag_server'].enabled, true);
  assert.equal(patched.userSettings.themeMode, 'THEME_MODE_DARK');

  const unpatched = unpatchAntigravityConfig(patched);
  assert.deepEqual(unpatched, orig);
});

test('parses community plugin CLI flags and derives host .gemini paths from --target-dir', () => {
  const a = parseCliArgs([
    'install',
    '--json',
    '--legacy-ui',
    '--target-dir',
    '/tmp/host-user/.gemini/antigravity/theme-patch/user',
    '--purge'
  ]);
  assert.deepEqual(a, {
    command: 'install',
    json: true,
    purge: true,
    legacyUi: true,
    noStop: false,
    force: false,
    help: false,
    targetDir: '/tmp/host-user/.gemini/antigravity/theme-patch/user',
    homeDir: ''
  });

  const b = parseCliArgs(['upgrade', '--no-stop', '--force', '--json']);
  assert.equal(b.command, 'upgrade');
  assert.equal(b.noStop, true);
  assert.equal(b.force, true);
  assert.equal(b.json, true);

  const wslTarget = '/tmp/winhome/.gemini/antigravity/theme-patch/user';
  const derived = resolveDefaultPaths('/home/wsluser', { targetDir: wslTarget });
  assert.equal(derived.homeDir, path.resolve('/tmp/winhome'));
  assert.equal(derived.configPath, path.join(path.resolve('/tmp/winhome'), '.gemini', 'config', 'config.json'));
  assert.equal(derived.pluginDir, path.join(path.resolve('/tmp/winhome'), '.gemini', 'config', 'plugins', 'chuanban-diag'));
  assert.equal(derived.userLayerDir, path.resolve(wslTarget));

  assert.equal(isSemverAtLeast('6.2.1', '6.2.0'), true);
  assert.equal(isSemverAtLeast('6.2.0', '6.2.0'), true);
  assert.equal(isSemverAtLeast('6.1.7', '6.2.0'), false);
});

test('installs native Web UI on theme-patch v6.2.x (cleaning stale markers), standalone, and legacy v6.1.x', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-inst-'));
  try {
    // Case A: theme-patch v6.2.1 with stale v1.0.0 user markers -> cleans markers & deploys native Web UI
    const homeA = path.join(tmp, 'homeA');
    const pathsA = resolveDefaultPaths(homeA);
    fs.mkdirSync(path.join(homeA, '.gemini', 'antigravity', 'theme-patch', 'core'), { recursive: true });
    fs.mkdirSync(pathsA.userLayerDir, { recursive: true });
    fs.writeFileSync(
      path.join(homeA, '.gemini', 'antigravity', 'theme-patch', 'core', 'manifest.json'),
      JSON.stringify({ version: '6.2.1' })
    );
    fs.writeFileSync(
      path.join(pathsA.userLayerDir, 'custom.js'),
      `${JS_START_MARKER}\nconsole.log('old');\n${JS_END_MARKER}\n/* other */\n`
    );
    fs.writeFileSync(
      path.join(pathsA.userLayerDir, 'custom.css'),
      `${CSS_START_MARKER}\n.old{}\n${CSS_END_MARKER}\n`
    );

    const resA = await runInstall(pathsA, { waitMs: 0 });
    assert.equal(resA.ok, true);
    assert.equal(resA.uiMode, 'native-sidecar');
    assert.equal(resA.themePatchVersion, '6.2.1');
    assert.equal(resA.legacyUserLayerCleaned, true);
    assert.equal(resA.userLayerUpdated, false);
    const stA = runStatus(pathsA);
    assert.equal(stA.webUiInstalled, true);
    assert.equal(stA.hasWebUiManifest, true);
    assert.equal(stA.customJsInjected, false);
    assert.equal(stA.customCssInjected, false);
    assert.ok(fs.readFileSync(path.join(pathsA.userLayerDir, 'custom.js'), 'utf8').includes('/* other */'));

    // Case B: standalone Antigravity without theme-patch
    const homeB = path.join(tmp, 'homeB');
    const pathsB = resolveDefaultPaths(homeB);
    const resB = await runInstall(pathsB, { waitMs: 0 });
    assert.equal(resB.ok, true);
    assert.equal(resB.uiMode, 'native-sidecar');
    assert.equal(runStatus(pathsB).webUiInstalled, true);

    // Case C: legacy theme-patch v6.1.7 -> injects user/custom.{js,css} fallback
    const homeC = path.join(tmp, 'homeC');
    const pathsC = resolveDefaultPaths(homeC);
    fs.mkdirSync(path.join(homeC, '.gemini', 'antigravity', 'theme-patch', 'core'), { recursive: true });
    fs.mkdirSync(pathsC.userLayerDir, { recursive: true });
    fs.writeFileSync(
      path.join(homeC, '.gemini', 'antigravity', 'theme-patch', 'core', 'manifest.json'),
      JSON.stringify({ version: '6.1.7' })
    );
    const resC = await runInstall(pathsC, { waitMs: 0 });
    assert.equal(resC.uiMode, 'legacy-modal');
    assert.equal(resC.userLayerUpdated, true);
    const stC = runStatus(pathsC);
    assert.equal(stC.customJsInjected, true);
    assert.equal(stC.customCssInjected, true);
    assert.equal(stC.webUiInstalled, true);

    runUninstall(pathsA, { purge: true });
    assert.equal(fs.existsSync(pathsA.pluginDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
