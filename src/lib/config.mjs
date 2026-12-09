import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DIAG_CONFIG = {
  currency: 'USD',
  autoUpdate: false,
  dismissedUpdateVersion: '',
  fxManualRate: null,
  fxFallbackRate: 7.25,
  thresholds: {
    maxIntervalSec: 300,
    minContextTok: 16000,
    minCacheRate: 0.5,
    maxDropPct: 0.3
  }
};

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeDiagConfig(raw = {}) {
  const base = DEFAULT_DIAG_CONFIG;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const th = src.thresholds && typeof src.thresholds === 'object' ? src.thresholds : {};

  let fxManualRate = null;
  if (src.fxManualRate !== null && src.fxManualRate !== undefined && src.fxManualRate !== '') {
    const m = Number(src.fxManualRate);
    if (Number.isFinite(m) && m >= 1 && m <= 30) {
      fxManualRate = Math.round(m * 10000) / 10000;
    }
  }

  return {
    currency: String(src.currency || base.currency).toUpperCase() === 'CNY' ? 'CNY' : 'USD',
    autoUpdate: Boolean(src.autoUpdate),
    dismissedUpdateVersion:
      typeof src.dismissedUpdateVersion === 'string' ? src.dismissedUpdateVersion.trim().slice(0, 40) : '',
    fxManualRate,
    fxFallbackRate: Math.round(clampNum(src.fxFallbackRate, 1, 30, base.fxFallbackRate) * 10000) / 10000,
    thresholds: {
      maxIntervalSec: Math.round(clampNum(th.maxIntervalSec, 30, 3600, base.thresholds.maxIntervalSec)),
      minContextTok: Math.round(clampNum(th.minContextTok, 1000, 500000, base.thresholds.minContextTok)),
      minCacheRate: Math.round(clampNum(th.minCacheRate, 0.05, 0.95, base.thresholds.minCacheRate) * 1000) / 1000,
      maxDropPct: Math.round(clampNum(th.maxDropPct, 0.05, 0.95, base.thresholds.maxDropPct) * 1000) / 1000
    }
  };
}

export function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, filePath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

export function loadDiagConfig(dataDir) {
  const cfgPath = path.join(dataDir, 'diag-config.json');
  try {
    if (!fs.existsSync(cfgPath)) return normalizeDiagConfig(DEFAULT_DIAG_CONFIG);
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    return normalizeDiagConfig(parsed);
  } catch {
    return normalizeDiagConfig(DEFAULT_DIAG_CONFIG);
  }
}

export function saveDiagConfig(dataDir, patch = {}) {
  const current = loadDiagConfig(dataDir);
  const merged = normalizeDiagConfig({
    ...current,
    ...(patch && typeof patch === 'object' ? patch : {}),
    thresholds: {
      ...current.thresholds,
      ...(patch?.thresholds && typeof patch.thresholds === 'object' ? patch.thresholds : {})
    }
  });
  const cfgPath = path.join(dataDir, 'diag-config.json');
  atomicWriteJson(cfgPath, merged);
  return merged;
}

export function readHostUiLang(themePatchConfigPath) {
  const candidates = themePatchConfigPath
    ? [themePatchConfigPath]
    : [
        path.join(os.homedir(), '.gemini', 'antigravity', 'theme-patch', 'user', 'config.json'),
        path.join(os.homedir(), '.gemini', 'antigravity-insiders', 'theme-patch', 'user', 'config.json')
      ];
  for (const target of candidates) {
    try {
      if (!fs.existsSync(target)) continue;
      const cfg = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
      if (cfg?.modules?.i18n === false) return 'en';
      if (cfg?.uiLang === 'en' || cfg?.uiLang === 'zh-CN') return cfg.uiLang;
      const loc = String(cfg?.installedLocale || '').trim().toLowerCase();
      if (loc === 'none' || loc === 'en' || loc.startsWith('en-')) return 'en';
      if (loc.startsWith('zh')) return 'zh-CN';
    } catch {}
  }
  try {
    const sysLoc = String(Intl.DateTimeFormat().resolvedOptions().locale || '').toLowerCase();
    return sysLoc.startsWith('zh') ? 'zh-CN' : 'en';
  } catch {
    return 'zh-CN';
  }
}
