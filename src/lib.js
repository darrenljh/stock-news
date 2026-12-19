// Pure logic for Stock News: tone, impact, de-duplication, SEC parsing, scoring and status.
// No network calls here, so it can be tested on its own.

export const IW = { high: 3, medium: 2, low: 1 };
export const TV = { positive: 1, negative: -1, mixed: 0, neutral: 0 };

/* ---------------- tone (finance word lists, no AI) ---------------- */
// Phrases are checked first, then single words. Scores are summed; a "not"/"no" just before a word flips it.
const PHRASES = [
  ['beats estimates', 2], ['beat estimates', 2], ['tops estimates', 2], ['above estimates', 2], ['raises guidance', 3],
  ['raised guidance', 3], ['raises outlook', 3], ['raises forecast', 3], ['record revenue', 2], ['record quarter', 2],
  ['price target raised', 2], ['raises price target', 2], ['buyback', 1], ['share repurchase', 1], ['dividend increase', 2],
  ['misses estimates', -2], ['missed estimates', -2], ['below estimates', -2], ['cuts guidance', -3], ['lowers guidance', -3],
  ['cut guidance', -3], ['lowered guidance', -3], ['cuts outlook', -3], ['lowers outlook', -3], ['withdraws guidance', -3],
  ['price target cut', -2], ['cuts price target', -2], ['lowers price target', -2], ['export restrictions', -2],
  ['export curbs', -2], ['class action', -2], ['going concern', -3], ['sell-off', -2], ['profit warning', -3]
];
const POS = 'beat beats surge surges surged soar soars soared jump jumps jumped rally rallies rallied gain gains gained rise rises rose climb climbs climbed record upgrade upgrades upgraded outperform outperforms bullish strong stronger strength growth grows grew expand expands expanded expansion boost boosts boosted win wins won approval approved approves launch launches partnership deal profit profitable rebound rebounds recover recovers recovery breakthrough exceed exceeds exceeded optimistic upbeat robust accelerate accelerates momentum'.split(' ');
const NEG = 'miss misses missed plunge plunges plunged fall falls fell drop drops dropped slide slides slid sink sinks sank tumble tumbles tumbled slump slumps slumped decline declines declined downgrade downgrades downgraded underperform bearish weak weaker weakness cut cuts loss losses lawsuit sue sues sued probe probes investigation investigating recall recalls layoff layoffs warn warns warning delay delays delayed ban bans banned curbs restriction restrictions tariff tariffs fraud bankruptcy bankrupt default halt halts halted resign resigns resigned ousted fine fined penalty subpoena antitrust breach hack hacked shortfall slowdown concern concerns risk risks volatile crash crashes pessimistic dilution offering'.split(' ');
const POSS = new Set(POS), NEGS = new Set(NEG);

export function toneOf(headline = '', summary = '') {
  const score = (txt) => {
    let t = ' ' + String(txt).toLowerCase().replace(/[^a-z0-9\-\s]/g, ' ').replace(/\s+/g, ' ') + ' ';
    let s = 0;
    for (const [p, v] of PHRASES) if (t.includes(' ' + p + ' ')) { s += v; t = t.split(' ' + p + ' ').join(' '); }
    const w = t.trim().split(' ');
    for (let i = 0; i < w.length; i++) {
      const neg = i > 0 && /^(not|no|never|without)$/.test(w[i - 1]) ? -1 : 1;
      if (POSS.has(w[i])) s += neg; else if (NEGS.has(w[i])) s -= neg;
    }
    return s;
  };
  const s = score(headline) * 2 + score(summary);
  const tone = s >= 2 ? 'positive' : s <= -2 ? 'negative' : s === 0 ? 'neutral' : 'mixed';
  return { tone, raw: s };
}

/* ---------------- impact ---------------- */
const HIGH_KW = /\b(earnings|results|guidance|outlook|forecast|downgrad\w*|upgrad\w*|acqui\w*|merger|buyout|takeover|lawsuit|sued|probe|investigat\w*|sec|doj|ftc|antitrust|recall|fda|export|ban|tariffs?|ceo|cfo|resign\w*|layoffs?|buyback|split|bankrupt\w*|default|halt\w*|beats?|miss(es|ed)?|plunge\w*|surge\w*|soar\w*|tumble\w*|record)\b/i;
export function shortName(name = '') {
  return String(name).replace(/[,.]/g, '').replace(/\b(inc|corp|corporation|co|ltd|plc|holdings?|group|company|class [a-c]|the)\b/gi, '').trim().split(/\s+/)[0] || '';
}
export function impactOf(headline, ticker, name) {
  const h = String(headline || '');
  const sn = shortName(name);
  const mentions = new RegExp('\\b' + ticker.replace('.', '\\.') + '\\b').test(h) || (sn.length > 2 && h.toLowerCase().includes(sn.toLowerCase()));
  const hot = HIGH_KW.test(h);
  return mentions && hot ? 'high' : mentions || hot ? 'medium' : 'low';
}

/* ---------------- de-duplication ---------------- */
const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3));
export function dedupe(items) {
  const out = [];
  for (const it of items) {
    const w = words(it.title);
    const dup = out.find((o) => { const ow = o._w; let n = 0; w.forEach((x) => ow.has(x) && n++); const u = w.size + ow.size - n; return u && n / u >= 0.5; });
    if (dup) {
      dup.also = [...new Set([...(dup.also || []), it.source])].filter((s) => s && s !== dup.source);
      if ((IW[it.impact] || 1) > (IW[dup.impact] || 1)) dup.impact = it.impact;
    } else out.push({ ...it, _w: w });
  }
  return out.map(({ _w, ...r }) => r);
}

/* ---------------- SEC EDGAR ---------------- */
// 8-K item numbers -> what they mean, how big, which way.
export const ITEMS = {
  '1.01': ['Signed a material agreement', 'medium', 'neutral'],
  '1.02': ['Ended a material agreement', 'medium', 'negative'],
  '1.03': ['Bankruptcy or receivership', 'high', 'negative'],
  '1.05': ['Disclosed a cybersecurity incident', 'high', 'negative'],
  '2.01': ['Completed an acquisition or sale of assets', 'medium', 'neutral'],
  '2.02': ['Released quarterly results', 'high', 'neutral'],
  '2.03': ['Took on a new debt obligation', 'medium', 'neutral'],
  '2.04': ['Debt repayment accelerated', 'high', 'negative'],
  '2.05': ['Announced restructuring or exit costs', 'medium', 'negative'],
  '2.06': ['Recorded a material impairment', 'high', 'negative'],
  '3.01': ['Received a delisting notice', 'high', 'negative'],
  '3.02': ['Sold unregistered shares', 'medium', 'negative'],
  '4.01': ['Changed auditor', 'medium', 'negative'],
  '4.02': ['Said past financials can no longer be relied on', 'high', 'negative'],
  '5.01': ['Change in control', 'high', 'neutral'],
  '5.02': ['Director or officer change', 'medium', 'neutral'],
  '5.03': ['Changed bylaws or fiscal year', 'low', 'neutral'],
  '5.07': ['Shareholder vote results', 'low', 'neutral'],
  '7.01': ['Regulation FD disclosure', 'low', 'neutral'],
  '8.01': ['Other material event', 'low', 'neutral']
};
const FORMS = {
  '10-Q': ['Filed quarterly report (10-Q)', 'medium', 'neutral'],
  '10-K': ['Filed annual report (10-K)', 'medium', 'neutral'],
  'S-1': ['Filed to sell new shares (S-1)', 'medium', 'negative'],
  'S-3': ['Filed a shelf registration to sell securities (S-3)', 'medium', 'negative'],
  '424B5': ['Priced a securities offering', 'medium', 'negative'],
  'SC 13D': ['An investor disclosed an activist stake (13D)', 'high', 'neutral'],
  'SCHEDULE 13D': ['An investor disclosed an activist stake (13D)', 'high', 'neutral'],
  'SC 13G': ['An investor disclosed a 5%+ stake (13G)', 'low', 'neutral'],
  'SCHEDULE 13G': ['An investor disclosed a 5%+ stake (13G)', 'low', 'neutral']
};
export const secUrl = (cik, acc, doc) => `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${String(acc).replace(/-/g, '')}/${doc}`;

// From data.sec.gov/submissions JSON -> filing items for the last `days` days, plus Form 4 references.
export function parseSubmissions(j, cik, sinceISO) {
  const r = j?.filings?.recent || {};
  const out = [], form4 = [], list = [];
  const n = (r.form || []).length;
  for (let i = 0; i < n && i < 400; i++) {
    const form = r.form[i], date = r.filingDate[i];
    if (date < sinceISO) break;
    const url = secUrl(cik, r.accessionNumber[i], r.primaryDocument[i]);
    if (form === '4') { form4.push({ acc: r.accessionNumber[i], doc: r.primaryDocument[i], date }); continue; }
    if (form === '8-K') {
      const its = String(r.items?.[i] || '').split(',').map((s) => s.trim()).filter((s) => ITEMS[s]);
      if (!its.length) continue;
      const best = its.map((s) => ITEMS[s]).sort((a, b) => IW[b[1]] - IW[a[1]])[0];
      const tone = its.some((s) => ITEMS[s][2] === 'negative') ? 'negative' : 'neutral';
      const title = its.map((s) => ITEMS[s][0]).join('; ');
      out.push({ kind: 'filing', form, title, source: 'SEC 8-K', url, date, tone, impact: best[1], why: '8-K item ' + its.join(', ') });
      list.push({ form, date, title, url });
    } else if (FORMS[form]) {
      const [title, impact, tone] = FORMS[form];
      out.push({ kind: 'filing', form, title, source: 'SEC ' + form, url, date, tone, impact, why: 'Form ' + form });
      list.push({ form, date, title, url });
    }
  }
  return { items: out, form4, list, name: j?.name || '' };
}

// Raw Form 4 XML -> open-market buys/sells only (codes P and S). Grants, option exercises and tax withholding are skipped.
export function parseForm4(xml, url, date) {
  const tag = (s, t) => (s.match(new RegExp(`<${t}>\\s*(?:<value>)?\\s*([^<]*)`, 'i')) || [])[1]?.trim() || '';
  const owner = tag(xml, 'rptOwnerName');
  const role = tag(xml, 'officerTitle') || (/<isDirector>\s*(1|true)/i.test(xml) ? 'Director' : /<isTenPercentOwner>\s*(1|true)/i.test(xml) ? '10% owner' : 'Insider');
  const blocks = xml.match(/<nonDerivativeTransaction>[\s\S]*?<\/nonDerivativeTransaction>/gi) || [];
  let buy = 0, sell = 0, bv = 0, sv = 0;
  for (const b of blocks) {
    const code = tag(b, 'transactionCode');
    const sh = parseFloat(tag(b, 'transactionShares')) || 0, px = parseFloat(tag(b, 'transactionPricePerShare')) || 0;
    if (code === 'P') { buy += sh; bv += sh * px; } else if (code === 'S') { sell += sh; sv += sh * px; }
  }
  if (!buy && !sell) return null;
  const isBuy = bv >= sv, val = isBuy ? bv : sv, sh = isBuy ? buy : sell;
  const money = val >= 1e6 ? '$' + (val / 1e6).toFixed(1) + 'M' : val >= 1e3 ? '$' + Math.round(val / 1e3) + 'K' : '$' + Math.round(val);
  const nm = owner.replace(/\s+/g, ' ').split(' ').map((w) => w[0] + w.slice(1).toLowerCase()).join(' ');
  return {
    kind: 'insider', title: `${role} ${nm} ${isBuy ? 'bought' : 'sold'} ${Math.round(sh).toLocaleString('en-US')} shares (${money})`,
    source: 'SEC Form 4', url, date, tone: isBuy ? 'positive' : 'negative',
    impact: isBuy ? (val >= 1e6 ? 'high' : 'medium') : (val >= 5e6 ? 'medium' : 'low'),
    why: isBuy ? 'Open-market buys by insiders are rare and tend to signal confidence.' : 'Insider sales are common (often pre-planned), so they weigh less.',
    value: val, buy: isBuy
  };
}

/* ---------------- scoring and status ---------------- */
const pd = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null; };
export const ageDays = (iso, now = Date.now()) => { const d = pd(iso); if (d == null) return 3; const t = new Date(now); return Math.max(0, Math.round((Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - d) / 864e5)); };
export const daysUntil = (iso, now = Date.now()) => { const d = pd(iso); if (d == null) return null; const t = new Date(now); return Math.round((d - Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())) / 864e5); };
export const fresh = (it, now, hl = 3) => 0.5 ** (ageDays(it.date, now) / hl);
export const attention = (it, now, hl = 3) => (IW[it.impact] || 1) * fresh(it, now, hl) * (it.tone === 'negative' ? 1.5 : 1);

export function toneIndex(items, now, hl = 3) {
  let s = 0, w = 0;
  for (const it of items) { const wt = (IW[it.impact] || 1) * fresh(it, now, hl); s += (TV[it.tone] || 0) * wt; w += wt; }
  return w ? Math.round((100 * s) / w) : 0;
}

export function statusOf({ items, quote, nextEarnings, filingRisk }, now = Date.now()) {
  const sgn = (n) => (n > 0 ? '+' + n : String(n));
  const i = toneIndex(items, now);
  const chg = typeof quote?.dp === 'number' ? quote.dp : null;
  const hiNeg = items.filter((x) => x.tone === 'negative' && x.impact === 'high' && ageDays(x.date, now) <= 3).length;
  const hi = items.filter((x) => x.impact === 'high' && ageDays(x.date, now) <= 3).length;
  const div = chg != null && Math.abs(chg) >= 1.5 && Math.abs(i) >= 25 && Math.sign(chg) !== Math.sign(i);
  const ne = nextEarnings ? daysUntil(nextEarnings, now) : null;
  let status, why;
  if (i <= -50 && hiNeg) { status = 'critical'; why = `Very negative news (${sgn(i)}), ${hiNeg} big bad stor${hiNeg > 1 ? 'ies' : 'y'} in 3 days`; }
  else if (filingRisk >= 3) { status = 'critical'; why = 'A filing flagged a serious event (see Filings)'; }
  else if (i <= -20) { status = 'pressure'; why = `News is mostly negative (${sgn(i)})`; }
  else if (div) { status = 'watch'; why = `Price ${chg > 0 ? 'up' : 'down'} ${Math.abs(chg).toFixed(1)}% against ${i > 0 ? 'good' : 'bad'} news`; }
  else if (ne != null && ne >= 0 && ne <= 2) { status = 'watch'; why = `Earnings ${ne === 0 ? 'today' : ne === 1 ? 'tomorrow' : 'in 2 days'}`; }
  else if (hi && i < 20) { status = 'watch'; why = 'Big story in the last 3 days, mixed reaction'; }
  else if (i >= 20) { status = 'strong'; why = `News is mostly positive (${sgn(i)})`; }
  else { status = 'stable'; why = items.length ? 'Quiet week, nothing notable' : 'No news found this week'; }
  return { status, why, index: i };
}

// Serious filings only (bankruptcy, non-reliance, delisting, cyber, impairment, debt acceleration) push a stock to Critical.
export function filingRisk(items, now) {
  return items.filter((x) => x.kind === 'filing' && x.impact === 'high' && x.tone === 'negative' && ageDays(x.date, now) <= 7).length * 3;
}

/* ---------------- sizing rules (applied after labelling, whatever labelled it) ---------------- */
// Listicles and opinion pieces ("3 stocks to buy", "Is it too late to buy...?") rarely move a stock.
export const LISTICLE = /\b(\d+\s+(top\s+)?(stocks?|reasons?|things|ways|etfs?)|stocks? to (buy|watch|own|sell)|stocks? that (explain|moved|are moving)|and more stocks|should you (buy|sell)|is it (time|too late)|top \d+|better buy|millionaire|buy and hold|forever|dividend stocks?|no-brainer|smartest)\b|^forget\b/i;
const QUESTION = /\?\s*$|^(is|are|should|can|will|could|what|why|how)\b/i;
export const LEVEL = ['', 'low', 'medium', 'high'];
export function sizeItem(it) {
  if (it.kind !== 'news') return it;
  let lvl = IW[it.impact] || 1;
  const soft = it.type === 'opinion' || it.format === 'opinion' || it.format === 'roundup';
  if (soft || QUESTION.test(it.title || '')) lvl = Math.min(lvl, 2);
  if (LISTICLE.test(it.title || '')) lvl = 1;
  if (it.about === false) lvl = 1;
  if (!soft && it.about !== false && (it.also || []).length >= 2) lvl = Math.min(3, lvl + 1); // widely covered hard news matters more
  it.impact = LEVEL[lvl];
  return it;
}
// AI importance 1-5 -> size
export const impFromScore = (n) => (n >= 4 ? 'high' : n === 3 ? 'medium' : 'low');
