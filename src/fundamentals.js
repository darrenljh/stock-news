// Fundamentals grade, ported from the Stockworthy scoring model (see MODELLING.md in that project).
//
//   raw metric -> 0-100 sub-score (piecewise-linear bands) -> category score (mean)
//   -> weighted composite (weights renormalised over categories that have data)
//   -> letter grade + "Stockworthy / Not stockworthy" + rule-based verdict
//
// Rules carried over from Stockworthy:
//  - missing data is excluded, not penalised
//  - meaningless values (negative P/E, P/B, PEG, negative equity) score a low fallback (12)
//  - dividend non-payers (and token yields under 0.5%) get N/A for dividend metrics, not a phantom 100
//  - valuation is judged against industry peers when enough peers have data (v3); everything else uses fixed bands
//  - the grade is never blended with news tone; the two are compared in the quadrant instead
//
// The P/E band is the one documented in Stockworthy. The other bands are starting values chosen for this app;
// replace them with the ones in your Stockworthy app/scoring/metrics.py if they differ.
// Pure functions only (no network), so it can be tested on its own.

export const FALLBACK = 12;

// [raw value, score] anchors, raw values ascending. Percentages are in percent (15 = 15%).
export const METRICS = {
  pe:       { cat: 'valuation', label: 'P/E', fmt: 'x', bands: [[5, 98], [10, 95], [15, 85], [20, 72], [25, 58], [30, 45], [40, 28], [60, 10]], invalidBelow: 0 },
  pb:       { cat: 'valuation', label: 'Price / book', fmt: 'x', bands: [[1, 95], [2, 85], [3, 72], [5, 55], [8, 38], [15, 20], [30, 8]], invalidBelow: 0 },
  peg:      { cat: 'valuation', label: 'PEG', fmt: 'x', bands: [[0.5, 95], [1, 85], [1.5, 70], [2, 55], [3, 35], [5, 15]], invalidBelow: 0 },
  roe:      { cat: 'profitability', label: 'Return on equity', fmt: '%', bands: [[0, 10], [5, 30], [10, 55], [15, 72], [20, 85], [30, 95]] },
  netMargin:{ cat: 'profitability', label: 'Net margin', fmt: '%', bands: [[-10, 5], [0, 20], [5, 45], [10, 65], [20, 85], [30, 95]] },
  opMargin: { cat: 'profitability', label: 'Operating margin', fmt: '%', bands: [[-10, 5], [0, 20], [5, 40], [15, 65], [25, 85], [40, 95]] },
  revGrowth:{ cat: 'growth', label: 'Revenue growth (YoY)', fmt: '%', bands: [[-20, 5], [0, 30], [5, 50], [10, 65], [20, 82], [40, 95]] },
  epsGrowth:{ cat: 'growth', label: 'EPS growth (YoY)', fmt: '%', bands: [[-30, 5], [0, 30], [5, 50], [15, 70], [30, 88], [60, 95]] },
  de:       { cat: 'health', label: 'Debt / equity', fmt: 'x', bands: [[0, 95], [0.3, 90], [0.6, 78], [1, 62], [2, 40], [3, 20], [5, 8]], invalidBelow: 0 },
  current:  { cat: 'health', label: 'Current ratio', fmt: 'x', bands: [[0.5, 10], [1, 45], [1.5, 80], [2, 95], [3, 85], [5, 55], [10, 30]] },
  coverage: { cat: 'health', label: 'Interest coverage', fmt: 'x', bands: [[0, 5], [1.5, 25], [3, 50], [6, 72], [10, 88], [20, 96]] },
  divYield: { cat: 'dividend', label: 'Dividend yield', fmt: '%', bands: [[0.5, 40], [1.5, 70], [3, 92], [5, 80], [8, 45], [12, 15]], dividend: true },
  payout:   { cat: 'dividend', label: 'Payout ratio', fmt: '%', bands: [[10, 60], [30, 90], [50, 92], [70, 70], [90, 40], [120, 10]], dividend: true },
  range52:  { cat: 'dividend', label: 'Position in 52-week range', fmt: 'pos', bands: [[0, 15], [0.25, 35], [0.5, 60], [0.75, 80], [1, 92]] }
};

export const CATEGORIES = [
  ['valuation', 'Valuation', 'Am I overpaying?'],
  ['profitability', 'Profitability', 'Is this a genuinely good business?'],
  ['growth', 'Growth', 'Is it getting bigger?'],
  ['health', 'Financial health', 'Can it survive a bad year?'],
  ['dividend', 'Dividend & momentum', 'What does it pay, and where is the price?']
];
export const DEFAULT_WEIGHTS = { valuation: 0.2, profitability: 0.2, growth: 0.2, health: 0.2, dividend: 0.2 };

export function interpolate(x, bands) {
  if (x <= bands[0][0]) return bands[0][1];
  for (let i = 1; i < bands.length; i++) {
    const [x1, y1] = bands[i], [x0, y0] = bands[i - 1];
    if (x <= x1) return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return bands[bands.length - 1][1];
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pick = (m, ...keys) => { for (const k of keys) { const v = num(m?.[k]); if (v != null) return v; } return null; };

// Finnhub /stock/metric?metric=all -> the 14 raw metrics. Values Finnhub can't supply stay null.
export function rawFromFinnhub(metric, price) {
  const m = metric || {};
  const pe = pick(m, 'peTTM', 'peExclExtraTTM', 'peBasicExclExtraTTM', 'peNormalizedAnnual');
  const epsGrowth = pick(m, 'epsGrowthTTMYoy', 'epsGrowthQuarterlyYoy');
  let peg = pick(m, 'pegTTM', 'pegRatio');
  if (peg == null && pe != null && epsGrowth != null) peg = pe > 0 && epsGrowth > 0 ? pe / epsGrowth : -1; // no growth or no earnings -> invalid
  const hi = pick(m, '52WeekHigh'), lo = pick(m, '52WeekLow');
  const range52 = price != null && hi != null && lo != null && hi > lo ? Math.max(0, Math.min(1, (price - lo) / (hi - lo))) : null;
  const zeroish = (v) => (v != null && Math.abs(v) < 1e-9 ? null : v); // yfinance-style -0.0 placeholders
  return {
    pe, pb: pick(m, 'pbQuarterly', 'pbAnnual', 'pb'), peg,
    roe: pick(m, 'roeTTM', 'roeRfy'), netMargin: pick(m, 'netProfitMarginTTM', 'netProfitMarginAnnual'), opMargin: pick(m, 'operatingMarginTTM', 'operatingMarginAnnual'),
    revGrowth: zeroish(pick(m, 'revenueGrowthTTMYoy', 'revenueGrowthQuarterlyYoy')), epsGrowth: zeroish(epsGrowth),
    de: pick(m, 'totalDebt/totalEquityQuarterly', 'totalDebt/totalEquityAnnual', 'longTermDebt/equityQuarterly'),
    current: pick(m, 'currentRatioQuarterly', 'currentRatioAnnual'), coverage: pick(m, 'netInterestCoverageTTM', 'netInterestCoverageAnnual'),
    divYield: pick(m, 'currentDividendYieldTTM', 'dividendYieldIndicatedAnnual'), payout: pick(m, 'payoutRatioTTM', 'payoutRatioAnnual'),
    range52
  };
}

// Valuation against peers: share of peers that are cheaper on that ratio -> score 95 (cheapest) .. 15 (dearest).
export const MIN_PEERS = 5;
export function peerScore(value, peerValues) {
  const v = num(value), ps = (peerValues || []).map(num).filter((x) => x != null && x > 0);
  if (v == null || v <= 0 || ps.length < MIN_PEERS) return null;
  const cheaper = ps.filter((x) => x < v).length + 0.5 * ps.filter((x) => x === v).length;
  const pct = cheaper / ps.length;
  return { score: 95 - 80 * pct, pct, n: ps.length, median: ps.slice().sort((a, b) => a - b)[Math.floor(ps.length / 2)] };
}

export function scoreMetric(key, raw, ctx = {}) {
  const def = METRICS[key], v = num(raw);
  if (v == null) return { key, value: null, score: null, note: 'No data' };
  if (def.dividend && ctx.payer === false) return { key, value: v, score: null, note: v > 0 && key === 'divYield' ? 'Token dividend, not scored' : 'Pays no dividend, not scored' };
  if (def.invalidBelow != null && v <= def.invalidBelow) return { key, value: v, score: FALLBACK, note: key === 'de' ? 'Negative equity' : 'No earnings / not meaningful' };
  const peer = ctx.peers?.[key];
  if (def.cat === 'valuation' && peer) return { key, value: v, score: Math.round(peer.score), note: `${peerWords(peer)} (peer median ${fmt(key, peer.median)})`, mode: 'peers' };
  return { key, value: v, score: Math.round(interpolate(v, def.bands)) };
}

const peerWords = (p) => (p.pct >= 0.99 ? `Pricier than all ${p.n} peers` : p.pct <= 0.01 ? `Cheaper than all ${p.n} peers` : `Cheaper than ${Math.round((1 - p.pct) * 100)}% of ${p.n} peers`);

export function fmt(key, v) {
  if (v == null) return '–';
  const f = METRICS[key]?.fmt;
  if (f === '%') return (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) + '%';
  if (f === 'pos') return Math.round(v * 100) + '% of range';
  return (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)) + '×';
}

export function gradeFor(c) {
  if (c >= 90) return ['A+', 'Exceptional'];
  if (c >= 82) return ['A', 'Strong'];
  if (c >= 73) return ['B', 'Solid'];
  if (c >= 63) return ['C', 'Fair'];
  if (c >= 52) return ['D', 'Weak'];
  return ['F', 'Poor'];
}
export const STOCKWORTHY_AT = 60;

// raw: output of rawFromFinnhub. peers: { pe: peerScore(...), pb: ..., peg: ... } (optional).
export function grade(raw, { peers = {}, weights = DEFAULT_WEIGHTS } = {}) {
  // Yields under 0.5% are token payouts (e.g. Nvidia's 0.03%): treated like non-payers rather than scored as a weak dividend.
  const payer = num(raw.divYield) != null ? raw.divYield >= 0.5 : null;
  const metrics = Object.keys(METRICS).map((k) => ({ ...scoreMetric(k, raw[k], { payer: payer === false ? false : null, peers }), label: METRICS[k].label, cat: METRICS[k].cat, shown: fmt(k, raw[k]) }));
  const cats = CATEGORIES.map(([k, label, q]) => {
    const ms = metrics.filter((m) => m.cat === k && m.score != null);
    return { k, label, q, score: ms.length ? Math.round((ms.reduce((s, m) => s + m.score, 0) / ms.length) * 10) / 10 : null, n: ms.length };
  });
  const scored = cats.filter((c) => c.score != null);
  const wsum = scored.reduce((s, c) => s + (weights[c.k] || 0), 0);
  const composite = wsum ? Math.round(scored.reduce((s, c) => s + c.score * (weights[c.k] || 0), 0) / wsum * 10) / 10 : 0;
  const have = metrics.filter((m) => m.score != null).length;
  const [letter, desc] = gradeFor(composite);
  const strengths = metrics.filter((m) => m.score != null && m.score >= 80).sort((a, b) => b.score - a.score);
  const risks = metrics.filter((m) => m.score != null && m.score <= 40).sort((a, b) => a.score - b.score);
  const out = {
    composite, grade: letter, desc, worthy: composite >= STOCKWORTHY_AT, cats, metrics, have, total: metrics.length,
    incomplete: have < 7, valuationMode: metrics.some((m) => m.mode === 'peers') ? 'peers' : 'fixed',
    strengths: strengths.slice(0, 3).map((m) => m.label), risks: risks.slice(0, 3).map((m) => m.label)
  };
  out.verdict = verdict(out);
  return out;
}

export function verdict(g) {
  if (!g.have) return 'Not enough financial data to grade this stock.';
  const sc = g.cats.filter((c) => c.score != null).sort((a, b) => b.score - a.score);
  const best = sc[0], worst = sc[sc.length - 1];
  let s = `${g.worthy ? 'Stockworthy' : 'Not stockworthy'}: ${g.desc.toLowerCase()} fundamentals (${g.grade}, ${g.composite}).`;
  if (best && worst && best !== worst) s += ` Strongest on ${best.label.toLowerCase()}, weakest on ${worst.label.toLowerCase()}.`;
  if (g.strengths.length) s += ` Strengths: ${g.strengths.join(', ')}.`;
  if (g.risks.length) s += ` Risks: ${g.risks.join(', ')}.`;
  if (g.incomplete) s += ' Based on incomplete data.';
  return s;
}

/* ---------------- corroboration vs divergence (Stockworthy section 4) ---------------- */
// Fundamentals and news tone are never averaged. They are compared.
// News score: this app's 7-day tone index (-100..100) rescaled to 0..100.
export const MIN_ARTICLES = 5;
export function quadrant(fund, toneIdx, newsCount) {
  if (!fund || !fund.have) return null;
  const strong = fund.worthy;
  const sentiment = Math.round((Math.max(-100, Math.min(100, toneIdx || 0)) + 100) / 2);
  const divergence = Math.round(fund.composite - sentiment);
  if (newsCount < MIN_ARTICLES) return { key: 'thin', label: 'Not enough news', text: `Only ${newsCount} news stor${newsCount === 1 ? 'y' : 'ies'} this week, too few to compare with the fundamentals.`, strong, sentiment, divergence: null };
  if (toneIdx > -10 && toneIdx < 10) return { key: strong ? 'quietStrong' : 'quietWeak', label: strong ? 'Strong, news neutral' : 'Weak, news neutral', text: 'The news this week is neither clearly good nor bad, so it neither confirms nor contradicts the grade.', strong, sentiment, divergence };
  const pos = toneIdx >= 10;
  const Q = {
    'true-true': ['confirmed', 'Confirmed strength', 'Good fundamentals and good news agree.'],
    'false-false': ['weakness', 'Confirmed weakness', 'Weak fundamentals and bad news agree.'],
    'true-false': ['bargain', 'Bargain or warning', 'Good fundamentals, bad news. Either the market is too fearful, or it sees trouble the numbers have not shown yet. Read the headlines.'],
    'false-true': ['hype', 'Hype / momentum risk', 'Good news but weak fundamentals. The story may be running ahead of the business.']
  }[strong + '-' + pos];
  return { key: Q[0], label: Q[1], text: Q[2], strong, sentiment, divergence };
}
