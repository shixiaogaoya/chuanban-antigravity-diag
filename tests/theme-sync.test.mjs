import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CdpDiagBridge,
  HOST_APPEARANCE_ROW_INSTALL_EXPR,
  HOST_THEME_KEYS,
  HOST_THEME_SNAPSHOT_EXPR,
  HOST_THEME_WATCHER_INSTALL_EXPR
} from '../src/sidecar/cdp-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('sidecar frontend scripts parse cleanly without syntax errors', () => {
  for (const rel of ['../src/ui/sidecar/app.js', '../src/ui/diag-logic.js', '../src/ui/diag-ui.js']) {
    const code = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
    assert.doesNotThrow(() => new Function(code), `${rel} must parse cleanly`);
  }
});

test('HOST_THEME_SNAPSHOT_EXPR, HOST_THEME_WATCHER_INSTALL_EXPR, and HOST_APPEARANCE_ROW_INSTALL_EXPR compile cleanly', () => {
  assert.ok(HOST_THEME_KEYS.includes('--background'));
  assert.ok(HOST_THEME_KEYS.includes('--font-sans'));
  assert.doesNotThrow(() => new Function(`return (${HOST_THEME_SNAPSHOT_EXPR});`));
  assert.doesNotThrow(() => new Function(`return (${HOST_THEME_WATCHER_INSTALL_EXPR});`));
  assert.doesNotThrow(() => new Function(`return (${HOST_APPEARANCE_ROW_INSTALL_EXPR});`));
  assert.match(HOST_THEME_WATCHER_INSTALL_EXPR, /chuanban-diag:theme-sync/);
  assert.match(HOST_THEME_WATCHER_INSTALL_EXPR, /chuanban-diag:request-theme/);
  assert.match(HOST_THEME_WATCHER_INSTALL_EXPR, /requestAnimationFrame/);
  assert.match(HOST_APPEARANCE_ROW_INSTALL_EXPR, /data-ag-diag-update-row/);
  assert.match(HOST_APPEARANCE_ROW_INSTALL_EXPR, /data-ag-plugin-ui/);
  assert.match(HOST_APPEARANCE_ROW_INSTALL_EXPR, /检查中…/);
  assert.doesNotMatch(HOST_APPEARANCE_ROW_INSTALL_EXPR, /上次检查: 刚刚/);
});

test('CdpDiagBridge.applyHostThemeSnapshot deduplicates identical snapshots and bumps seq on changes', () => {
  const bridge = new CdpDiagBridge();
  const initial = bridge.getCachedHostTheme();
  assert.equal(initial.seq, 0);
  assert.equal(initial.hostTheme, null);
  assert.equal(initial.uiLang, '');

  assert.equal(bridge.applyHostThemeSnapshot(null), false);
  assert.equal(bridge.applyHostThemeSnapshot({ isDark: true }), false);

  const changed1 = bridge.applyHostThemeSnapshot({
    isDark: true,
    uiLang: 'zh-CN',
    vars: {
      '--background': '#242320',
      '--foreground': '#F3F0E4',
      'bad-key': 'ignored',
      '--bad-val': 'red; body {}'
    }
  });
  assert.equal(changed1, true);
  const c1 = bridge.getCachedHostTheme();
  assert.equal(c1.seq, 1);
  assert.equal(c1.uiLang, 'zh-CN');
  assert.equal(c1.hostTheme.isDark, true);
  assert.deepEqual(c1.hostTheme.vars, {
    '--background': '#242320',
    '--foreground': '#F3F0E4'
  });

  // Same values in different property insertion order must not bump seq
  const changedSame = bridge.applyHostThemeSnapshot({
    isDark: true,
    uiLang: 'zh-CN',
    vars: {
      '--foreground': '#F3F0E4',
      '--background': '#242320'
    }
  });
  assert.equal(changedSame, false);
  assert.equal(bridge.getCachedHostTheme().seq, 1);

  // Switching preset/polarity bumps seq
  const changedPreset = bridge.applyHostThemeSnapshot({
    isDark: false,
    uiLang: 'zh-CN',
    vars: {
      '--background': '#FAF9F6',
      '--foreground': '#141614'
    }
  });
  assert.equal(changedPreset, true);
  assert.equal(bridge.getCachedHostTheme().seq, 2);
  assert.equal(bridge.getCachedHostTheme().hostTheme.isDark, false);

  // Switching uiLang alone bumps seq
  const changedLang = bridge.applyHostThemeSnapshot({
    isDark: false,
    uiLang: 'en',
    vars: {
      '--background': '#FAF9F6',
      '--foreground': '#141614'
    }
  });
  assert.equal(changedLang, true);
  assert.equal(bridge.getCachedHostTheme().seq, 3);
  assert.equal(bridge.getCachedHostTheme().uiLang, 'en');
});
