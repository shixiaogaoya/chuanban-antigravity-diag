import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  JS_END_MARKER,
  JS_START_MARKER,
  parseCliArgs,
  patchAntigravityConfig,
  removeMarkerBlock,
  resolveDefaultPaths,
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
  const a = parseCliArgs(['install', '--json', '--target-dir', '/tmp/host-user/.gemini/antigravity/theme-patch/user', '--purge']);
  assert.deepEqual(a, {
    command: 'install',
    json: true,
    purge: true,
    help: false,
    targetDir: '/tmp/host-user/.gemini/antigravity/theme-patch/user',
    homeDir: ''
  });

  const b = parseCliArgs(['--target-dir=/opt/u', '--home=/opt/home', 'uninstall']);
  assert.equal(b.command, 'uninstall');
  assert.equal(b.targetDir, '/opt/u');
  assert.equal(b.homeDir, '/opt/home');

  assert.throws(() => parseCliArgs(['install', '--target-dir']), /Missing value/);

  const wslTarget = '/tmp/winhome/.gemini/antigravity/theme-patch/user';
  const derived = resolveDefaultPaths('/home/wsluser', { targetDir: wslTarget });
  assert.equal(derived.homeDir, path.resolve('/tmp/winhome'));
  assert.equal(derived.configPath, path.join(path.resolve('/tmp/winhome'), '.gemini', 'config', 'config.json'));
  assert.equal(derived.pluginDir, path.join(path.resolve('/tmp/winhome'), '.gemini', 'config', 'plugins', 'chuanban-diag'));
  assert.equal(derived.userLayerDir, path.resolve(wslTarget));

  const explicitHome = resolveDefaultPaths('/home/wsluser', {
    targetDir: '/custom/user-layer',
    homeDir: '/explicit/home'
  });
  assert.equal(explicitHome.homeDir, path.resolve('/explicit/home'));
  assert.equal(explicitHome.userLayerDir, path.resolve('/custom/user-layer'));
});
