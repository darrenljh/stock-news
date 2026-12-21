// Stock News server: a Cloudflare Worker that
//  - serves the Stock News web app at /
//  - keeps your watchlist and each stock's analysis in Workers KV
//  - refreshes stocks on a schedule from Finnhub (news, quotes, earnings) and SEC EDGAR (filings, insider trades)
//  - grades each company's fundamentals (Stockworthy model) once a day and compares it with the news
//  - builds an overnight brief of the US session at 6:45am Singapore time on weekdays

import APP from './app.html';
import { impactOf, dedupe, parseSubmissions, parseForm4, statusOf, filingRisk, attention, ageDays, sizeItem, toneIndex, IW, TV } from './lib.js';
import { labelAll, correctLabel, modelInfo, aiText } from './labels.js';
import { rawFromFinnhub, peerScore, grade, quadrant } from './fundamentals.js';
import { buildBrief, factsFor } from './brief.js';

const FH = 'https://finnhub.io/api/v1';
const DAYS = 7;
const iso = (d) => d.toISOString().slice(0, 10);
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const cleanT = (t) => String(t || '').toUpperCase().replace(/[^A-Z.\-]/g, '').slice(0, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- data sources ---------------- */
async function fh(env, path, params = {}) {
  const u = new URL(FH + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { 'X-Finnhub-Token': env.FINNHUB_KEY } });
  if (r.status === 429) throw new Error('Finnhub rate limit reached');
  if (!r.ok) throw new Error('Finnhub ' + path + ' failed (' + r.status + ')');
  return r.json();
}
async function sec(env, url, asText = false) {
  const r = await fetch(url, { headers: { 'User-Agent': env.SEC_USER_AGENT, 'Accept-Encoding': 'gzip, deflate' } });
  if (!r.ok) throw new Error('SEC request failed (' + r.status + ')');
  return asText ? r.text() : r.json();
}
async function cikFor(env, t) {
  const key = 'cik:' + t;
  const hit = await env.PULSE.get(key);
  if (hit) return hit === 'none' ? null : hit;
  let cik = null;
  try {
    const atom = await sec(env, `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(t.replace('.', '-'))}&type=&dateb=&owner=include&count=1&output=atom`, true);
    const m = atom.match(/<cik>\s*(\d+)\s*<\/cik>/i) || atom.match(/CIK=(\d{6,10})/);
    if (m) cik = m[1].padStart(10, '0');
  } catch (e) {}
  await env.PULSE.put(key, cik || 'none', { expirationTtl: cik ? 60 * 60 * 24 * 30 : 60 * 60 * 24 });
  return cik;
}

/* ---------------- news ---------------- */
function newsItems(news, t, name, now, max) {
  const out = [];
  for (const n of (Array.isArray(news) ? news : []).slice(0, max)) {
    if (!n.headline || !/^https:\/\//.test(n.url || '')) continue;
    const summary = String(n.summary || '').replace(/\s+/g, ' ').trim();
    out.push({
      kind: 'news', title: n.headline.slice(0, 160), source: n.source || 'News', url: n.url, ts: n.datetime ? n.datetime * 1000 : undefined,
      date: iso(new Date((n.datetime || now / 1000) * 1000)), tone: 'neutral', impact: impactOf(n.headline, t, name),
      summary: summary.slice(0, 300), why: summary ? (summary.split(/(?<=[.!?])\s/)[0] || summary).slice(0, 200) : ''
    });
  }
  return out;
}
const finish = (items, now, hl, n) => dedupe(items).map(sizeItem).map(({ summary, ...r }) => r).sort((a, b) => attention(b, now, hl) - attention(a, now, hl)).slice(0, n);

/* ---------------- one stock ---------------- */
async function refresh(env, t, nameHint) {
  const now = Date.now(), to = new Date(now), from = new Date(now - DAYS * 864e5);
  const prev = (await env.PULSE.get('t:' + t, 'json')) || {};
  const errors = [], items = [];
  let quote = prev.quote || null, name = prev.name || nameHint || '', earnings = prev.earnings || {}, filings = [], insiders = [];

  try { const q = await fh(env, '/quote', { symbol: t }); if (q && q.c) quote = { c: q.c, d: q.d, dp: q.dp, t: q.t }; } catch (e) { errors.push(e.message); }
  if (!name) { try { const p = await fh(env, '/stock/profile2', { symbol: t }); name = p?.name || ''; } catch (e) {} }

  try {
    const news = await fh(env, '/company-news', { symbol: t, from: iso(from), to: iso(to) });
    items.push(...newsItems(news, t, name, now, 60));
  } catch (e) { errors.push(e.message); }

  // Earnings: next date, a report in the last week (from the calendar), and the last 4 quarters vs estimates.
  try {
    const cal = await fh(env, '/calendar/earnings', { symbol: t, from: iso(from), to: iso(new Date(now + 90 * 864e5)) });
    const rows = (cal?.earningsCalendar || []).filter((r) => r.symbol === t).sort((a, b) => a.date.localeCompare(b.date));
    const next = rows.find((r) => r.date >= iso(to) && r.epsActual == null);
    earnings.next = next ? { date: next.date, hour: next.hour || '', epsEstimate: next.epsEstimate ?? null } : null;
    const rec = rows.filter((r) => r.date <= iso(to) && r.epsActual != null && r.epsEstimate != null).pop();
    if (rec) {
      const beat = rec.epsActual >= rec.epsEstimate, sp = rec.epsEstimate ? ((rec.epsActual - rec.epsEstimate) / Math.abs(rec.epsEstimate)) * 100 : null;
      items.push({
        kind: 'earnings', title: `Reported EPS $${rec.epsActual} vs $${rec.epsEstimate} expected (${beat ? 'beat' : 'miss'}${sp != null ? ', ' + (sp > 0 ? '+' : '') + sp.toFixed(1) + '%' : ''})`,
        source: 'Finnhub earnings data', url: '', date: rec.date, tone: beat ? 'positive' : 'negative', impact: 'high',
        why: rec.revenueActual != null && rec.revenueEstimate != null ? `Revenue $${(rec.revenueActual / 1e9).toFixed(2)}B vs $${(rec.revenueEstimate / 1e9).toFixed(2)}B expected.` : `Q${rec.quarter} ${rec.year}.`
      });
    }
  } catch (e) { errors.push(e.message); }
  try {
    const h = await fh(env, '/stock/earnings', { symbol: t });
    earnings.history = (Array.isArray(h) ? h : []).slice(0, 4).map((r) => ({ period: r.period, actual: r.actual, estimate: r.estimate, surprisePercent: r.surprisePercent }));
  } catch (e) { errors.push(e.message); }

  // SEC EDGAR: filings and insider trades.
  let cik = prev.cik || null;
  if (env.SEC_USER_AGENT) {
    try {
      cik = cik || (await cikFor(env, t));
      if (cik) {
        const sub = await sec(env, `https://data.sec.gov/submissions/CIK${cik}.json`);
        const p = parseSubmissions(sub, cik, iso(new Date(now - 30 * 864e5)));
        if (!name && p.name) name = p.name;
        filings = p.list.slice(0, 12);
        items.push(...p.items.filter((x) => ageDays(x.date, now) <= DAYS));
        for (const f of p.form4.filter((x) => ageDays(x.date, now) <= DAYS).slice(0, 6)) {
          try {
            const raw = f.doc.replace(/^xsl[^/]*\//i, '');
            const url = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${f.acc.replace(/-/g, '')}/${raw}`;
            await sleep(150);
            const tx = parseForm4(await sec(env, url, true), url.replace(raw, f.doc), f.date);
            if (tx) insiders.push(tx);
          } catch (e) {}
        }
        items.push(...insiders);
      }
    } catch (e) { errors.push('SEC: ' + e.message); }
  } else errors.push('SEC_USER_AGENT is not set, so filings are skipped');

  let labelStats = null;
  try { labelStats = await labelAll(env, items, t, name); } catch (e) { errors.push('Labelling: ' + e.message); }
  const merged = finish(items, now, 3, 25);
  const st = statusOf({ items: merged, quote, nextEarnings: earnings.next?.date, filingRisk: filingRisk(merged, now) }, now);
  const top = merged[0];
  const data = {
    t, name, cik, quote, earnings, filings, items: merged, ...st,
    tag: top ? top.title.replace(/\s+/g, ' ').slice(0, 70) : '',
    updated: now, errors: errors.slice(0, 5), labels: labelStats,
    hist: [...(prev.hist || []), { ts: now, i: st.index }].slice(-40)
  };
  await env.PULSE.put('t:' + t, JSON.stringify(data));
  return data;
}

/* ---------------- longer ranges (1M / 3M / 1Y), on demand, cached 6 hours ---------------- */
async function rangeView(env, t, days, force) {
  const key = 'rng:' + t + ':' + days, now = Date.now();
  const hit = await env.PULSE.get(key, 'json');
  if (hit && !force && now - hit.ts < 6 * 3600e3) return hit;
  const cur = (await env.PULSE.get('t:' + t, 'json')) || {};
  const name = cur.name || '';
  const items = [], errors = [];
  const step = days <= 31 ? days : 30;
  for (let end = now, n = 0; end > now - days * 864e5 && items.length < 240 && n < 13; end -= step * 864e5, n++) {
    const start = Math.max(now - days * 864e5, end - step * 864e5);
    try { items.push(...newsItems(await fh(env, '/company-news', { symbol: t, from: iso(new Date(start)), to: iso(new Date(end)) }), t, name, now, 80)); }
    catch (e) { errors.push(e.message); break; }
  }
  if (cur.cik && env.SEC_USER_AGENT) {
    try {
      const sub = await sec(env, `https://data.sec.gov/submissions/CIK${cur.cik}.json`);
      items.push(...parseSubmissions(sub, cur.cik, iso(new Date(now - days * 864e5))).items);
    } catch (e) { errors.push('SEC: ' + e.message); }
  }
  let labels = null;
  try { labels = await labelAll(env, items, t, name, { maxAiBatches: 3 }); } catch (e) { errors.push('Labelling: ' + e.message); }
  const hl = Math.max(7, days / 4);
  const all = finish(items, now, hl, 400);
  const index = toneIndex(all, now, hl);
  // Trend: weekly buckets up to 3 months, 4-week buckets for a year
  const bdays = days <= 90 ? 7 : 28, nb = Math.ceil(days / bdays), buckets = [];
  for (let b = nb - 1; b >= 0; b--) {
    const hi = now - b * bdays * 864e5, lo = hi - bdays * 864e5;
    const inB = all.filter((x) => { const d = Date.parse(x.date); return d > lo - 864e5 && d <= hi; });
    let s = 0, w = 0; inB.forEach((x) => { const wt = IW[x.impact] || 1; s += (TV[x.tone] || 0) * wt; w += wt; });
    buckets.push({ end: iso(new Date(hi)), n: inB.length, idx: w ? Math.round((100 * s) / w) : null });
  }
  const counts = { positive: 0, negative: 0, neutral: 0, mixed: 0 };
  all.forEach((x) => { counts[x.tone] = (counts[x.tone] || 0) + 1; });
  const out = { t, days, ts: now, index, buckets, counts, total: all.length, top: all.slice(0, 20), labels, errors: errors.slice(0, 3) };
  await env.PULSE.put(key, JSON.stringify(out), { expirationTtl: 6 * 3600 });
  return out;
}

/* ---------------- fundamentals (Stockworthy grade), once a day per stock ---------------- */
// Uses about 3 Finnhub calls, plus up to 9 more once a week for industry peers.
// Kept out of refresh() so one request never gets near Cloudflare's 50-subrequest limit on the free plan.
async function fundUpdate(env, t, force) {
  const key = 'fund:' + t, now = Date.now();
  const hit = await env.PULSE.get(key, 'json');
  if (hit && !force && now - hit.ts < 20 * 3600e3) return hit;
  const cur = (await env.PULSE.get('t:' + t, 'json')) || {};
  let profile = {};
  try { profile = (await fh(env, '/stock/profile2', { symbol: t })) || {}; } catch (e) {}
  const met = await fh(env, '/stock/metric', { symbol: t, metric: 'all' });
  const raw = rawFromFinnhub(met?.metric, cur.quote?.c ?? null);
  const filled = Object.values(raw).filter((v) => v != null).length;
  const base = { ts: now, t, industry: profile.finnhubIndustry || '', currency: profile.currency || '' };
  if (!profile.finnhubIndustry && filled < 5) {
    const out = { ...base, etf: true, note: 'Funds and ETFs have no company financials, so they are not graded.' };
    await env.PULSE.put(key, JSON.stringify(out));
    return out;
  }
  // Industry peers for relative valuation (Stockworthy v3), refreshed weekly.
  let peerData = await env.PULSE.get('peers:' + t, 'json');
  if (!peerData || now - peerData.ts > 7 * 864e5) {
    peerData = { ts: now, list: [], pe: [], pb: [], peg: [] };
    try {
      const list = ((await fh(env, '/stock/peers', { symbol: t })) || []).filter((x) => x && x !== t && !/[.:]/.test(x)).slice(0, 8);
      for (const p of list) {
        await sleep(120);
        try {
          const m = (await fh(env, '/stock/metric', { symbol: p, metric: 'all' }))?.metric || {};
          const r = rawFromFinnhub(m, null);
          peerData.list.push(p); peerData.pe.push(r.pe); peerData.pb.push(r.pb); peerData.peg.push(r.peg);
        } catch (e) { if (/rate limit/i.test(e.message)) break; }
      }
    } catch (e) {}
    await env.PULSE.put('peers:' + t, JSON.stringify(peerData), { expirationTtl: 14 * 86400 });
  }
  const peers = {};
  for (const k of ['pe', 'pb', 'peg']) { const ps = peerScore(raw[k], peerData[k]); if (ps) peers[k] = ps; }
  const g = grade(raw, { peers });
  const out = { ...base, raw, peers: peerData.list, ...g, hist: [...(hit?.hist || []), { ts: now, c: g.composite, g: g.grade }].slice(-60) };
  await env.PULSE.put(key, JSON.stringify(out));
  return out;
}
const newsCount = (s) => (s.items || []).filter((x) => x.kind === 'news' && x.about !== false).length;
const withFund = (s, f) => (f ? { ...s, fund: f, quad: f.etf ? null : quadrant(f, s.index, newsCount(s)) } : s);

/* ---------------- overnight brief ---------------- */
const MARKET = ['SPY', 'QQQ', 'DIA'];
async function makeBrief(env, now = Date.now()) {
  const w = await getWatch(env);
  const prev = await env.PULSE.get('brief:latest', 'json');
  const market = [];
  for (const m of MARKET) {
    try { const q = await fh(env, '/quote', { symbol: m }); if (q?.c) market.push({ t: m, dp: q.dp, c: q.c, stale: q.t && now / 1000 - q.t > 30 * 3600 }); } catch (e) {}
  }
  const stocks = [], funds = {};
  for (const [i, t] of w.entries()) {
    const s = await env.PULSE.get('t:' + t, 'json');
    if (!s) continue;
    if (i < 25) { try { await sleep(80); const q = await fh(env, '/quote', { symbol: t }); if (q?.c) s.quote = { c: q.c, d: q.d, dp: q.dp, t: q.t }; } catch (e) {} }
    stocks.push(s);
    const f = await env.PULSE.get('fund:' + t, 'json');
    if (f && !f.etf) funds[t] = f;
  }
  const b = buildBrief({ stocks, prev, market, now, funds });
  if (!b.closed && b.lines.length) {
    const ai = await aiText(env,
      'You write a short morning brief for an investor in Singapore who slept through the US trading session. Use ONLY the facts given. 3 sentences, plain English, no bullet points, no advice, no predictions, no opinions about whether to buy or sell. Mention the biggest movers and any earnings or status changes.',
      'Facts from the US session ' + b.session + ':\n' + factsFor(b));
    if (ai) { b.summary = ai.text; b.by = ai.model; }
  }
  if (!b.summary) { b.summary = b.plain; b.by = 'rules'; }
  await env.PULSE.put('brief:latest', JSON.stringify(b));
  await env.PULSE.put('brief:' + b.session, JSON.stringify(b), { expirationTtl: 21 * 86400 });
  const idx = ((await env.PULSE.get('briefs', 'json')) || []).filter((d) => d !== b.session);
  await env.PULSE.put('briefs', JSON.stringify([b.session, ...idx].slice(0, 14)));
  return b;
}

/* ---------------- watchlist ---------------- */
const getWatch = async (env) => (await env.PULSE.get('watch', 'json')) || [];
const setWatch = (env, w) => env.PULSE.put('watch', JSON.stringify(w));

async function board(env) {
  const w = await getWatch(env);
  const rows = await Promise.all(w.map(async (t) => {
    const s = await env.PULSE.get('t:' + t, 'json');
    return s ? withFund(s, await env.PULSE.get('fund:' + t, 'json')) : { t, pending: true };
  }));
  return { watch: w, stocks: rows, now: Date.now(), model: modelInfo(), brief: await env.PULSE.get('brief:latest', 'json') };
}

/* ---------------- HTTP ---------------- */
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    if (p === '/' || p === '/index.html') return new Response(APP, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    if (!p.startsWith('/api/')) return new Response('Not found', { status: 404 });
    if (env.APP_PASSCODE && req.headers.get('x-pulse-key') !== env.APP_PASSCODE) return json({ error: 'passcode' }, 401);
    if (!env.FINNHUB_KEY) return json({ error: 'FINNHUB_KEY is not set on the server' }, 500);
    try {
      if (p === '/api/board' && req.method === 'GET') return json(await board(env));
      if (p === '/api/search' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
        if (!q) return json({ results: [] });
        const r = await fh(env, '/search', { q, exchange: 'US' });
        const ok = /^(Common Stock|ETP|ADR|ETF|REIT|Closed-End Fund)$/i;
        const res = (r?.result || []).filter((x) => x.symbol && !/[:^]/.test(x.symbol) && (!x.type || ok.test(x.type))).slice(0, 8).map((x) => ({ t: x.symbol, n: x.description }));
        return json({ results: res });
      }
      if (p === '/api/watch' && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        const t = cleanT(body.t);
        if (!t) return json({ error: 'No ticker' }, 400);
        const w = await getWatch(env);
        if (!w.includes(t)) { if (w.length >= 40) return json({ error: 'Board is full (40 stocks)' }, 400); w.push(t); await setWatch(env, w); }
        const data = await refresh(env, t, String(body.n || '').slice(0, 80));
        return json({ ok: true, stock: withFund(data, await env.PULSE.get('fund:' + t, 'json')) });
      }
      const del = p.match(/^\/api\/watch\/([A-Za-z.\-]{1,8})$/);
      if (del && req.method === 'DELETE') {
        const t = cleanT(del[1]);
        await setWatch(env, (await getWatch(env)).filter((x) => x !== t));
        await env.PULSE.delete('t:' + t); await env.PULSE.delete('fund:' + t);
        return json({ ok: true });
      }
      const rg = p.match(/^\/api\/range\/([A-Za-z.\-]{1,8})$/);
      if (rg && req.method === 'GET') {
        const days = [30, 90, 365].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30;
        return json(await rangeView(env, cleanT(rg[1]), days, url.searchParams.get('fresh') === '1'));
      }
      if (p === '/api/export' && req.method === 'GET') {
        // Labelled headlines for training the model: your corrections + AI labels.
        const rows = [];
        for (const t of await getWatch(env)) {
          const c = (await env.PULSE.get('lbl:' + t, 'json')) || {};
          for (const [u, l] of Object.entries(c)) if (l.x && ['you', 'ai', 'finbert', 'model'].includes(l.src)) rows.push({ t, url: u, x: l.x, tone: l.tone, src: l.src, imp: l.imp ?? null });
        }
        return new Response(JSON.stringify({ exported: new Date().toISOString(), rows }), { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="stock-news-labels.json"' } });
      }
      if (p === '/api/feedback' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        const t = cleanT(b.t), tone = ['positive', 'negative', 'neutral'].includes(b.tone) ? b.tone : null;
        if (!t || !tone || !/^https:\/\//.test(b.url || '')) return json({ error: 'Bad feedback' }, 400);
        await correctLabel(env, t, b.url, tone);
        const cur = await env.PULSE.get('t:' + t, 'json');
        if (cur) {
          const now = Date.now();
          cur.items = (cur.items || []).map((x) => (x.url === b.url ? { ...x, tone, src: 'you' } : x));
          Object.assign(cur, statusOf({ items: cur.items, quote: cur.quote, nextEarnings: cur.earnings?.next?.date, filingRisk: filingRisk(cur.items, now) }, now));
          await env.PULSE.put('t:' + t, JSON.stringify(cur));
        }
        for (const d of [30, 90, 365]) await env.PULSE.delete('rng:' + t + ':' + d);
        return json({ ok: true, stock: cur ? withFund(cur, await env.PULSE.get('fund:' + t, 'json')) : cur });
      }
      const rf = p.match(/^\/api\/refresh\/([A-Za-z.\-]{1,8})$/);
      if (rf && req.method === 'POST') {
        const t = cleanT(rf[1]);
        const cur = await env.PULSE.get('t:' + t, 'json');
        if (cur && Date.now() - cur.updated < 60e3) return json({ ok: true, stock: cur, note: 'Updated less than a minute ago' });
        return json({ ok: true, stock: withFund(await refresh(env, t), await env.PULSE.get('fund:' + t, 'json')) });
      }
      const fd = p.match(/^\/api\/fund\/([A-Za-z.\-]{1,8})$/);
      if (fd && req.method === 'POST') {
        const t = cleanT(fd[1]);
        const f = await fundUpdate(env, t, url.searchParams.get('fresh') === '1');
        const cur = await env.PULSE.get('t:' + t, 'json');
        return json({ ok: true, fund: f, stock: cur ? withFund(cur, f) : null });
      }
      if (p === '/api/brief' && req.method === 'GET') {
        const d = url.searchParams.get('d');
        const b = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? await env.PULSE.get('brief:' + d, 'json') : await env.PULSE.get('brief:latest', 'json');
        return json({ brief: b, dates: (await env.PULSE.get('briefs', 'json')) || [] });
      }
      if (p === '/api/brief' && req.method === 'POST') {
        const cur = await env.PULSE.get('brief:latest', 'json');
        if (cur && Date.now() - cur.ts < 120e3) return json({ brief: cur, note: 'Built less than 2 minutes ago' });
        return json({ brief: await makeBrief(env) });
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) { return json({ error: e.message || 'Server error' }, 500); }
  },

  // Cron.
  //  "45 22 * * 1-5" (6:45am SGT, Tue-Sat): build the overnight brief.
  //  "*/5 * * * *": refresh the stalest few stocks; every third run instead updates one stock's fundamentals.
  async scheduled(event, env, ctx) {
    const w = await getWatch(env);
    if (!w.length || !env.FINNHUB_KEY) return;
    if (event?.cron === '45 22 * * 1-5') { try { await makeBrief(env, event.scheduledTime || Date.now()); } catch (e) {} return; }
    const slot = Math.floor((event?.scheduledTime || Date.now()) / 300e3);
    if (slot % 3 === 0) {
      const ages = await Promise.all(w.map(async (t) => [t, (await env.PULSE.get('fund:' + t, 'json'))?.ts || 0]));
      ages.sort((a, b) => a[1] - b[1]);
      if (Date.now() - ages[0][1] > 20 * 3600e3) { try { await fundUpdate(env, ages[0][0]); } catch (e) {} return; }
    }
    const ages = await Promise.all(w.map(async (t) => [t, (await env.PULSE.get('t:' + t, 'json'))?.updated || 0]));
    ages.sort((a, b) => a[1] - b[1]);
    const n = Math.max(1, Math.min(5, Number(env.BATCH) || 1));
    for (const [t] of ages.slice(0, n)) { try { await refresh(env, t); } catch (e) {} }
  }
};
