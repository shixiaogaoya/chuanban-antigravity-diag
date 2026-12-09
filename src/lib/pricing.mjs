import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SLUG_LABELS = {
  'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-pro-orchestrator-g1-pro': 'Orchestrator (Argon)',
  'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)',
  'gemini-pro-orchestrator-carbon': 'Orchestrator (Carbon)',
  'gemini-flash-worker-agy': 'Gemini 4 Hydrogen (Orchestrator)',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
  'gemini-4-hydrogen-medium': 'Gemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh': 'Gemini 4 Hydrogen (Extra High)',
  'gemini-4-hydrogen-sonar': 'Gemini 4 Hydrogen (Sonar)',
  'gemini-4-hydrogen-tiered-high': 'Gemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-tiered-xhigh': 'Gemini 4 Hydrogen (Extra High)',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-argon-b': 'Gemini 4 Argon (High)',
  'gemini-4-argon-low': 'Gemini 4 Argon (Low)',
  'gemini-4-argon-medium': 'Gemini 4 Argon (Medium)',
  'gemini-4-argon-high': 'Gemini 4 Argon (High)',
  'gemini-4-argon-trial': 'Gemini 4 Argon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-carbon-low': 'Gemini 4 Carbon (Low)',
  'gemini-4-carbon-medium': 'Gemini 4 Carbon (Medium)',
  'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-neon-low': 'Gemini 4 Neon (Low)',
  'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
  'gemini-4-neon-high': 'Gemini 4 Neon (High)',
  'gemini-4-neon-xhigh': 'Gemini 4 Neon (XHigh)',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-n': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-low': 'Gemini 3.8 Flash (Low)',
  'gemini-3.8-flash-medium': 'Gemini 3.8 Flash (Medium)',
  'gemini-3.8-flash-high': 'Gemini 3.8 Flash (High)',
  'gemini-3.8-flash-tiered': 'Gemini 3.8 Flash',
  'gemini-3.7-flash': 'Gemini 3.7 Flash',
  'gemini-3.5-flash': 'Gemini 3.5 Flash',
  'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
  'gemini-3-pro': 'Gemini 3 Pro',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high': 'Claude Sonnet 5.5 (High)',
  'claude-opus-4-6': 'Claude Opus 4.6',
  'claude-opus-4-6-thinking': 'Claude Opus 4.6 (Thinking)',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-opus-5-5-low': 'Claude Opus 5.5 (Low)',
  'claude-opus-5-5-medium': 'Claude Opus 5.5 (Medium)',
  'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
  'claude-opus-5-5-max': 'Claude Opus 5.5 (Max)',
  'gpt-oss-120b-medium': 'GPT-OSS 120B (Medium)',
  'gpt-oss-120b-maas': 'GPT-OSS 120B',
  'gpt-oss-20b-maas': 'GPT-OSS 20B'
};

export const DEFAULT_ENUM_MAP = {
  342: { slug: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
  1198: { slug: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
  1319: { slug: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Medium)' },
  1322: { slug: 'gemini-3.8-flash-tiered', label: 'Gemini 3.8 Flash' },
  1401: { slug: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  1402: { slug: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  1404: { slug: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  1405: { slug: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  1417: { slug: 'gemini-4-argon', label: 'Gemini 4 Argon (High)' },
  1418: { slug: 'gemini-4-argon', label: 'Gemini 4 Argon (Medium)' },
  1419: { slug: 'gemini-4-argon', label: 'Gemini 4 Argon (Low)' },
  1427: { slug: 'gemini-4-carbon', label: 'Gemini 4 Carbon (High)' },
  1437: { slug: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Medium)' },
  1438: { slug: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Low)' },
  1525: { slug: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (High)' },
  1526: { slug: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Medium)' },
  1528: { slug: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Extra High)' },
  1530: { slug: 'gemini-4-hydrogen-tiered-high', label: 'Gemini 4 Hydrogen (High)' },
  1531: { slug: 'gemini-4-hydrogen-tiered-xhigh', label: 'Gemini 4 Hydrogen (Extra High)' },
  1532: { slug: 'gemini-4-neon', label: 'Gemini 4 Neon (High)' },
  1533: { slug: 'gemini-4-neon', label: 'Gemini 4 Neon (Medium)' },
  1535: { slug: 'gemini-4-neon', label: 'Gemini 4 Neon (XHigh)' },
  1667: { slug: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  1669: { slug: 'gemini-flash-worker-agy', label: 'Gemini 4 Hydrogen (Orchestrator)' }
};

export function normalizeModelLabel({ label = '', slug = '', modelEnum = '', enumId = 0 } = {}, dynamicEnumMap = null) {
  const trimmedLabel = String(label || '').trim();
  if (trimmedLabel) return trimmedLabel;
  const trimmedSlug = String(slug || '').trim();
  if (trimmedSlug && SLUG_LABELS[trimmedSlug]) return SLUG_LABELS[trimmedSlug];
  if (trimmedSlug) return trimmedSlug;
  const mapped =
    (dynamicEnumMap && enumId ? dynamicEnumMap.get(enumId) || dynamicEnumMap[enumId] : null) ||
    (enumId ? DEFAULT_ENUM_MAP[enumId] : null);
  if (mapped) {
    if (mapped.label) return mapped.label;
    if (mapped.slug && SLUG_LABELS[mapped.slug]) return SLUG_LABELS[mapped.slug];
    if (mapped.slug) return mapped.slug;
  }
  if (modelEnum) return String(modelEnum).trim();
  return `model-${enumId || 'unknown'}`;
}

export function formatOrchestratorModelLabel(label) {
  const trimmed = String(label || '').trim();
  if (!trimmed || /orchestrator/i.test(trimmed)) return trimmed;
  let core = trimmed.replace(/^Gemini\s+4\s+/i, '');
  const parenMatch = core.match(/^(.+?)\s*\(([^()]+)\)$/);
  if (parenMatch) {
    core = `${parenMatch[1].trim()} · ${parenMatch[2].trim()}`;
  }
  return `Orchestrator (${core})`;
}

export function classifyModelPool({ label = '', slug = '', modelEnum = '', usedClaude = '', apiProvider = 0 } = {}) {
  const combined = `${label} ${slug} ${modelEnum}`.toLowerCase();
  if (combined.includes('argon')) return 'Argon';
  if (combined.includes('claude') || combined.includes('gpt') || combined.includes('opus') || combined.includes('sonnet') || combined.includes('haiku')) {
    return 'Claude';
  }
  if (combined.includes('gemini') || combined.includes('orchestrator')) return 'Gemini';
  if (apiProvider === 26 || apiProvider === 31 || apiProvider === 32) return 'Claude';
  if (String(usedClaude).toLowerCase() === 'true') return 'Claude';
  return 'Gemini';
}

export function parseCustomPricingEntries(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    const keyNorm = String(k || '').trim().toLowerCase();
    if (!keyNorm || !v) continue;
    const inR = Number(Array.isArray(v) ? v[0] : v.in ?? v.input);
    const cacheR = Number(Array.isArray(v) ? v[1] : v.cache ?? v.cacheRead);
    const outR = Number(Array.isArray(v) ? v[2] : v.out ?? v.output);
    if (Number.isFinite(inR) && Number.isFinite(outR)) {
      out.push({
        keyNorm,
        rate: {
          in: Math.max(0, inR),
          cache: Number.isFinite(cacheR) ? Math.max(0, cacheR) : Math.max(0, inR * 0.1),
          out: Math.max(0, outR),
          approx: Boolean(v.approx),
          custom: true
        }
      });
    }
  }
  return out;
}

export function loadChuanbanTokenPricing(userConfigPath) {
  const candidates = userConfigPath
    ? [userConfigPath]
    : [
        path.join(os.homedir(), '.gemini', 'antigravity', 'theme-patch', 'user', 'config.json'),
        path.join(os.homedir(), '.gemini', 'antigravity-insiders', 'theme-patch', 'user', 'config.json')
      ];
  for (const target of candidates) {
    try {
      if (!fs.existsSync(target)) continue;
      const rawText = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '');
      const cfg = JSON.parse(rawText);
      if (cfg && typeof cfg === 'object') {
        return parseCustomPricingEntries(cfg?.tokenPricing);
      }
    } catch {}
  }
  return [];
}

/**
 * Return nominal context window size in tokens for a model/pool, or null when unknown.
 */
export function getModelContextWindow(modelName, poolName = '') {
  const s = String(modelName || '').trim().toLowerCase();
  const p = String(poolName || '').trim();
  if (s.includes('gpt-oss')) return 128000;
  if (
    s.includes('claude') ||
    s.includes('opus') ||
    s.includes('sonnet') ||
    s.includes('haiku') ||
    p === 'Claude'
  ) {
    return 200000;
  }
  if (
    s.includes('gemini') ||
    s.includes('hydrogen') ||
    s.includes('carbon') ||
    s.includes('neon') ||
    s.includes('argon') ||
    s.includes('orchestrator')
  ) {
    return 1000000;
  }
  return null;
}

export function resolveModelPricing(modelName, poolName = '', customEntries = []) {
  const mRaw = String(modelName || '').trim();
  const pRaw = String(poolName || '').trim();
  const s = mRaw.toLowerCase();

  for (const entry of customEntries || []) {
    if (s === entry.keyNorm || s.includes(entry.keyNorm)) {
      return entry.rate;
    }
  }

  if (s.includes('opus 5') || s.includes('opus-5')) {
    return { in: 4.0, cache: 0.2, out: 20.0, approx: false };
  }
  if (s.includes('opus')) {
    return { in: 5.0, cache: 0.5, out: 25.0, approx: false };
  }
  if (s.includes('sonnet 5') || s.includes('sonnet-5')) {
    return { in: 2.0, cache: 0.1, out: 10.0, approx: false };
  }
  if (s.includes('sonnet')) {
    return { in: 3.0, cache: 0.3, out: 15.0, approx: false };
  }
  if (s.includes('haiku 5') || s.includes('haiku-5')) {
    return { in: 0.1, cache: 0.01, out: 0.5, approx: false };
  }
  if (s.includes('haiku')) {
    return { in: 1.0, cache: 0.1, out: 5.0, approx: false };
  }
  if (s.includes('gpt-oss 120b') || s.includes('gpt-oss-120b')) {
    return { in: 0.15, cache: 0.04, out: 0.6, approx: false };
  }
  if (s.includes('gpt-oss 20b') || s.includes('gpt-oss-20b') || s.includes('gpt-oss')) {
    return { in: 0.075, cache: 0.02, out: 0.3, approx: false };
  }

  // Gemini 4 published standard rates (USD per 1M tokens, aligned with theme-patch 2026-12-01 baseline).
  const orchestrated = s.includes('orchestrator');
  if (s.includes('hydrogen')) {
    return { in: 1.5, cache: 0.075, out: 7.5, approx: orchestrated };
  }
  if (s.includes('carbon') || s.includes('argon')) {
    return { in: 4.0, cache: 0.2, out: 20.0, approx: orchestrated };
  }
  if (s.includes('neon')) {
    return { in: 3.0, cache: 0.15, out: 15.0, approx: orchestrated };
  }

  if (s.includes('3.8 flash') || s.includes('3.8-flash')) {
    return { in: 0.75, cache: 0.075, out: 3.75, approx: false };
  }
  if (s.includes('3.7 flash') || s.includes('3.7-flash') || s.includes('3.6 flash')) {
    return { in: 0.75, cache: 0.075, out: 3.75, approx: true };
  }
  if (s.includes('flash lite') || s.includes('flash-lite')) {
    return { in: 0.3, cache: 0.03, out: 2.5, approx: false };
  }
  if (s.includes('flash')) {
    return { in: 0.3, cache: 0.03, out: 2.5, approx: false };
  }
  if (s.includes('2.5 pro') || s.includes('2.5-pro')) {
    return { in: 1.25, cache: 0.125, out: 10.0, approx: false };
  }
  if (s.includes('3 pro') || s.includes('3.1 pro') || s.includes('3-pro') || s.includes('3.1-pro')) {
    return { in: 2.0, cache: 0.2, out: 12.0, approx: false };
  }
  if (orchestrated || s.includes('gemini 4') || s.includes('gemini-4')) {
    return { in: 2.0, cache: 0.2, out: 12.0, approx: true };
  }
  if (pRaw === 'Claude') {
    return { in: 2.0, cache: 0.1, out: 10.0, approx: true };
  }
  return { in: 2.0, cache: 0.2, out: 12.0, approx: true };
}

export function estimateCallCost({ inTok = 0, cacheRead = 0, outTok = 0, model = '', pool = '' }, customEntries = []) {
  const rate = resolveModelPricing(model, pool, customEntries);
  const inCostUsd = (Math.max(0, inTok) / 1e6) * rate.in;
  const cacheCostUsd = (Math.max(0, cacheRead) / 1e6) * rate.cache;
  const outCostUsd = (Math.max(0, outTok) / 1e6) * rate.out;
  return {
    inCostUsd,
    cacheCostUsd,
    outCostUsd,
    costUsd: inCostUsd + cacheCostUsd + outCostUsd,
    approx: Boolean(rate.approx),
    rate
  };
}

export function estimateCacheWasteUsd(lostCacheTok, rate) {
  if (!rate || !Number.isFinite(lostCacheTok) || lostCacheTok <= 0) return 0;
  const deltaPerMillion = Math.max(0, Number(rate.in || 0) - Number(rate.cache || 0));
  return (lostCacheTok / 1e6) * deltaPerMillion;
}
