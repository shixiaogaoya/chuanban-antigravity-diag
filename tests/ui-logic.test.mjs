import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeDiagConfig } from '../src/lib/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logicPath = path.resolve(__dirname, '..', 'src', 'ui', 'diag-logic.js');
const logicSource = fs.readFileSync(logicPath, 'utf8');
const match = logicSource.match(/\/\*\s*DIAG_PURE_LOGIC_START\s*\*\/([\s\S]*?)\/\*\s*DIAG_PURE_LOGIC_END\s*\*\//);
assert.ok(match, 'DIAG_PURE_LOGIC_START / END block must exist in diag-logic.js');

const legacyUiPath = path.resolve(__dirname, '..', 'src', 'ui', 'diag-ui.js');
const legacyUiSource = fs.readFileSync(legacyUiPath, 'utf8');
assert.match(legacyUiSource, /ctx\?\.version/, 'legacy diag-ui.js must bail out cleanly on theme-patch >= v6.2.0');

const {
  computeQuotaPace,
  formatQuotaForecast,
  shortModelName,
  rewriteCurrencyNode,
  calcBarFillPct,
  resolveInitialDiagView
} = new Function(
  `${match[1]}\nreturn { computeQuotaPace, formatQuotaForecast, shortModelName, rewriteCurrencyNode, calcBarFillPct, resolveInitialDiagView };`
)();

test('computes both 5h and weekly quota pace predictions with plain Chinese copy', () => {
  const nowSec = 1796124273;
  const weekSec = 7 * 86400;
  const fiveHSec = 5 * 3600;

  // 1. Live user snapshot: Gemini Weekly 89.7% left, ~6d 20.9h remaining (~3.06h elapsed) -> Fast start warn without multiplier jargon
  const geminiWkBurst = computeQuotaPace({
    remainingFraction: 0.8974372,
    resetSec: 1796718097,
    windowSec: weekSec,
    nowSec
  });
  assert.equal(geminiWkBurst.status, 'exhaust');
  assert.equal(geminiWkBurst.level, 'warn');
  assert.equal(geminiWkBurst.usedPct, 10);
  const geminiWkUi = formatQuotaForecast(geminiWkBurst, { isWeekly: true, en: false });
  assert.equal(geminiWkUi.badge, '近期消耗较快');
  assert.match(geminiWkUi.text, /开局.*已用 10%.*即可够用整周/);
  assert.ok(!geminiWkUi.badge.includes('×') && !geminiWkUi.badge.includes('突发'));

  // 2. Live user snapshot: Gemini 5h 61.1% left, ~1h 57m remaining (~3h 3m elapsed) -> Plenty
  const gemini5h = computeQuotaPace({
    remainingFraction: 0.61113405,
    resetSec: 1796131297,
    windowSec: fiveHSec,
    nowSec
  });
  assert.equal(gemini5h.status, 'healthy');
  assert.equal(gemini5h.level, 'ok');
  assert.ok(gemini5h.projectedAtResetPct >= 30 && gemini5h.projectedAtResetPct <= 45);
  const gemini5hUi = formatQuotaForecast(gemini5h, { isWeekly: false, en: false });
  assert.equal(gemini5hUi.badge, '额度充裕');
  assert.match(gemini5hUi.text, /预计还剩/);

  // 3. Live user snapshot: Claude 5h 51.9% left, ~3h 55m remaining (~1h 5m elapsed) -> 5h exhaust warn/crit
  const claude5h = computeQuotaPace({
    remainingFraction: 0.5185964,
    resetSec: 1796138397,
    windowSec: fiveHSec,
    nowSec
  });
  assert.equal(claude5h.status, 'exhaust');
  const claude5hUi = formatQuotaForecast(claude5h, { isWeekly: false, en: false });
  assert.ok(claude5hUi.badge === '消耗偏快' || claude5hUi.badge === '预计提前用完');
  assert.match(claude5hUi.text, /比重置早/);

  // 4. Mid-week crit projection: 24% left, 3d 23h remaining
  const claudeWk = computeQuotaPace({
    remainingFraction: 0.24,
    resetSec: nowSec + (3 * 86400 + 23 * 3600),
    windowSec: weekSec,
    nowSec
  });
  assert.equal(claudeWk.status, 'exhaust');
  assert.equal(claudeWk.level, 'crit');
  assert.ok(claudeWk.exhaustInSec >= 22 * 3600 && claudeWk.exhaustInSec <= 24 * 3600);
  assert.ok(Math.abs(claudeWk.safePerDayPct - 6.1) <= 0.2);
  const claudeWkUi = formatQuotaForecast(claudeWk, { isWeekly: true, en: false });
  assert.equal(claudeWkUi.badge, '预计提前用完');
  assert.match(claudeWkUi.text, /接下来每天需/);

  // 5. Truly fresh window (<15m elapsed & <1.5% used)
  const fresh = computeQuotaPace({
    remainingFraction: 0.995,
    resetSec: nowSec + (weekSec - 300),
    windowSec: weekSec,
    nowSec
  });
  assert.equal(fresh.status, 'early');
  assert.equal(fresh.level, 'ok');
  assert.equal(formatQuotaForecast(fresh, { isWeekly: true, en: false }).badge, '刚重置');

  // 6. Exhausted, weekly-blocked-5h, resetting & Idle states
  const exhausted = computeQuotaPace({
    remainingFraction: 0,
    resetSec: nowSec + 2 * 86400,
    windowSec: weekSec,
    nowSec
  });
  assert.equal(exhausted.status, 'exhausted');
  assert.equal(exhausted.level, 'crit');
  const wkExUi = formatQuotaForecast(exhausted, { isWeekly: true, en: false });
  assert.equal(wkExUi.badge, '已用完');
  assert.ok(!wkExUi.text.includes('5h'), 'Weekly exhaustion text must not claim 5h will recover usage');

  // When weekly quota is 0%, the 5h bucket is blocked by weekly exhaustion
  const blocked5h = computeQuotaPace({
    remainingFraction: 0.52,
    resetSec: nowSec + 3 * 3600,
    windowSec: fiveHSec,
    nowSec,
    blockedByWeekly: true
  });
  assert.equal(blocked5h.status, 'blocked_by_weekly');
  assert.equal(blocked5h.markerPct, null);
  const blockedUi = formatQuotaForecast(blocked5h, { isWeekly: false, en: false });
  assert.equal(blockedUi.badge, '暂不可用');
  assert.match(blockedUi.text, /周限额/);

  const resetting = computeQuotaPace({
    remainingFraction: 0.4,
    resetSec: nowSec - 10,
    windowSec: fiveHSec,
    nowSec
  });
  assert.equal(resetting.status, 'resetting');
  assert.equal(formatQuotaForecast(resetting, { isWeekly: false, en: false }).badge, '即将重置');

  const idle = computeQuotaPace({
    remainingFraction: 1,
    resetSec: 0,
    windowSec: fiveHSec,
    nowSec
  });
  assert.equal(idle.status, 'idle');
  assert.equal(formatQuotaForecast(idle, { isWeekly: false, en: false }).badge, '未开始');
});

test('shortens model labels cleanly for compact table display', () => {
  assert.equal(shortModelName('Orchestrator (Neon · XHigh)'), 'Orch · Neon · XHigh');
  assert.equal(shortModelName('Gemini 4 Hydrogen (High)'), 'Hydrogen · High');
  assert.equal(shortModelName('Claude Opus 5.5 (Medium)'), 'Opus 5.5 · Medium');
});

test('rewrites USD to CNY idempotently with zero no-op textContent writes', () => {
  let textVal = '$12.34';
  let writes = 0;
  const fakeEl = {
    dataset: {},
    get textContent() {
      return textVal;
    },
    set textContent(v) {
      writes += 1;
      textVal = String(v);
    }
  };

  assert.equal(rewriteCurrencyNode(fakeEl, 'CNY', 7.0), true);
  assert.equal(textVal, '¥86.4');
  assert.equal(fakeEl.dataset.agDiagOrigUsd, '$12.34');
  assert.equal(writes, 1);

  assert.equal(rewriteCurrencyNode(fakeEl, 'CNY', 7.0), false);
  assert.equal(writes, 1);

  assert.equal(rewriteCurrencyNode(fakeEl, 'USD', 7.0), true);
  assert.equal(textVal, '$12.34');
  assert.equal(fakeEl.dataset.agDiagOrigUsd, undefined);
  assert.equal(writes, 2);

  assert.equal(rewriteCurrencyNode(fakeEl, 'USD', 7.0), false);
  assert.equal(writes, 2);
});

test('keeps 0% depleted quota track empty while showing minimal visible bar >=1%', () => {
  assert.equal(calcBarFillPct(0), 0);
  assert.equal(calcBarFillPct(-5), 0);
  assert.equal(calcBarFillPct(1), 2);
  assert.equal(calcBarFillPct(61), 61);
  assert.equal(calcBarFillPct(100), 100);
});

test('defaults to overview tab unless rememberLastTab is explicitly enabled', () => {
  assert.equal(resolveInitialDiagView({ rememberLastTab: false, storedLastTab: 'diag' }), 'overview');
  assert.equal(resolveInitialDiagView({ rememberLastTab: false, storedLastTab: 'overview' }), 'overview');
  assert.equal(resolveInitialDiagView({ rememberLastTab: true, storedLastTab: 'diag' }), 'diag');
  assert.equal(resolveInitialDiagView({ rememberLastTab: true, storedLastTab: 'overview' }), 'overview');

  assert.equal(normalizeDiagConfig({}).rememberLastTab, false);
  assert.equal(normalizeDiagConfig({ rememberLastTab: true }).rememberLastTab, true);
});
