// Overnight brief: what happened to your stocks during the US session (your night in Singapore).
// Built at 6:45am SGT on weekdays by the cron, or on demand. Pure logic here; the Worker supplies data.

import { attention } from './lib.js';

const etParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
}).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
const etDate = (ms) => { const p = etParts(ms); return `${p.year}-${p.month}-${p.day}`; };

// The US trading day the brief covers: today (ET) if the regular session has closed, otherwise the previous weekday.
export function sessionDate(now = Date.now()) {
  let ms = now;
  for (let i = 0; i < 8; i++) {
    const p = etParts(ms), wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
    const closed = i > 0 || Number(p.hour) >= 16;
    if (wd >= 1 && wd <= 5 && closed) return etDate(ms);
    ms -= 864e5;
  }
  return etDate(now);
}
const nextWeekday = (d) => { const x = new Date(d + 'T12:00:00Z'); do x.setUTCDate(x.getUTCDate() + 1); while ([0, 6].includes(x.getUTCDay())); return x.toISOString().slice(0, 10); };

const fresh = (x, since, session) => (x.ts ? x.ts > since : x.date >= session);
const pct = (n) => (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(1) + '%';
const STL = { critical: 'Critical', pressure: 'Under pressure', watch: 'Watch', strong: 'Strong', stable: 'Stable' };

// stocks: stored analyses (t:T) with .quote replaced by a fresh quote where possible
// prev: the previous brief (for status and grade changes); market: [{t, dp}]
export function buildBrief({ stocks, prev, market = [], now = Date.now(), funds = {} }) {
  const session = sessionDate(now), next = nextWeekday(session);
  const since = prev?.ts || now - 24 * 3600e3;
  const snap = {}, lines = [];
  for (const s of stocks) {
    if (!s || s.pending) continue;
    const f = funds[s.t];
    snap[s.t] = { status: s.status, grade: f?.grade || null };
    const was = prev?.snap?.[s.t];
    const dp = typeof s.quote?.dp === 'number' ? s.quote.dp : null;
    const items = (s.items || []).filter((x) => fresh(x, since, session));
    const stories = items.filter((x) => x.kind === 'news' && x.impact !== 'low' && x.about !== false)
      .sort((a, b) => attention(b, now) - attention(a, now)).slice(0, 2)
      .map((x) => ({ title: x.title, source: x.source, url: x.url, tone: x.tone, impact: x.impact }));
    const filings = items.filter((x) => x.kind === 'filing').slice(0, 2).map((x) => ({ title: x.title, url: x.url, tone: x.tone, impact: x.impact }));
    const insiders = items.filter((x) => x.kind === 'insider').slice(0, 2).map((x) => ({ title: x.title, url: x.url, tone: x.tone }));
    const reported = (s.items || []).find((x) => x.kind === 'earnings' && x.date >= session);
    const ne = s.earnings?.next?.date;
    const upcoming = ne && (ne === next || ne === session) && !reported ? { date: ne, hour: s.earnings.next.hour || '' } : null;
    const statusChanged = was && was.status !== s.status ? { from: was.status, to: s.status } : null;
    const gradeChanged = was?.grade && f?.grade && was.grade !== f.grade ? { from: was.grade, to: f.grade } : null;
    const weight = (dp != null ? Math.min(Math.abs(dp), 10) : 0) + (statusChanged ? 4 : 0) + (gradeChanged ? 3 : 0) + (s.status === 'critical' ? 6 : 0)
      + stories.filter((x) => x.impact === 'high').length * 3 + stories.length + filings.length * 2 + (reported ? 5 : 0) + (upcoming ? 3 : 0) + insiders.length;
    const notable = weight >= 3 || statusChanged || reported || upcoming || filings.some((x) => x.impact === 'high');
    lines.push({ t: s.t, name: s.name || '', dp, price: s.quote?.c ?? null, status: s.status, statusChanged, grade: f?.grade || null, gradeChanged,
      stories, filings, insiders, reported: reported ? { title: reported.title, tone: reported.tone } : null, upcoming, weight, notable: !!notable });
  }
  lines.sort((a, b) => b.weight - a.weight);

  // "Things to know": the strongest few facts, one line each.
  const things = [];
  for (const l of lines) {
    if (l.reported) things.push(`${l.t} reported earnings: ${l.reported.title}`);
    if (l.statusChanged) things.push(`${l.t} is now ${STL[l.statusChanged.to]} (was ${STL[l.statusChanged.from]})`);
    if (l.dp != null && Math.abs(l.dp) >= 3) things.push(`${l.t} ${l.dp > 0 ? 'rose' : 'fell'} ${Math.abs(l.dp).toFixed(1)}%`);
    if (l.stories[0]?.impact === 'high') things.push(`${l.t}: ${l.stories[0].title}`);
    if (l.filings.some((x) => x.impact === 'high')) things.push(`${l.t} filed: ${l.filings.find((x) => x.impact === 'high').title}`);
    if (l.upcoming) things.push(`${l.t} reports earnings ${l.upcoming.date === next ? 'in the next US session' : 'today'}${l.upcoming.hour === 'bmo' ? ' (before the open)' : l.upcoming.hour === 'amc' ? ' (after the close)' : ''}`);
    if (l.gradeChanged) things.push(`${l.t} fundamentals grade moved ${l.gradeChanged.from} → ${l.gradeChanged.to}`);
  }
  const mk = market.filter((m) => typeof m.dp === 'number');
  const closed = market.length && market.every((m) => m.stale);
  return {
    ts: now, session, next, closed: !!closed, market: mk, lines, snap,
    things: [...new Set(things)].slice(0, 5),
    quiet: lines.filter((l) => !l.notable).map((l) => l.t),
    plain: plainSummary(mk, lines, closed)
  };
}

// A rule-based paragraph, used when the AI summary isn't available.
export function plainSummary(market, lines, closed) {
  if (closed) return 'The US market was closed, so there is no new session to report.';
  const spy = market.find((m) => m.t === 'SPY'), qqq = market.find((m) => m.t === 'QQQ');
  let s = spy ? `The S&P 500 (SPY) ${spy.dp >= 0 ? 'rose' : 'fell'} ${Math.abs(spy.dp).toFixed(1)}%` : '';
  if (qqq) s += (s ? ' and the Nasdaq 100 (QQQ) ' : 'The Nasdaq 100 (QQQ) ') + `${qqq.dp >= 0 ? 'rose' : 'fell'} ${Math.abs(qqq.dp).toFixed(1)}%`;
  if (s) s += '. ';
  const moved = lines.filter((l) => l.dp != null).sort((a, b) => Math.abs(b.dp) - Math.abs(a.dp));
  if (moved.length) {
    const up = moved.filter((l) => l.dp > 0).length;
    s += `${up} of your ${moved.length} stocks rose. Biggest move: ${moved[0].t} ${pct(moved[0].dp)}.`;
  }
  const n = lines.filter((l) => l.notable).length;
  s += n ? ` ${n} stock${n > 1 ? 's' : ''} had something worth reading.` : ' Nothing notable on your stocks.';
  return s.trim();
}

// Facts for the AI writer: short lines only, so it can't wander.
export function factsFor(b) {
  const f = [];
  b.market.forEach((m) => f.push(`${m.t} ${pct(m.dp)}`));
  b.lines.slice(0, 10).forEach((l) => {
    const bits = [l.dp != null ? pct(l.dp) : null, l.statusChanged ? `status ${STL[l.statusChanged.from]} -> ${STL[l.statusChanged.to]}` : `status ${STL[l.status] || l.status}`,
      l.reported ? `earnings: ${l.reported.title}` : null, l.upcoming ? 'earnings due next session' : null,
      ...l.stories.map((x) => `news (${x.tone}): ${x.title}`), ...l.filings.map((x) => `filing: ${x.title}`)].filter(Boolean);
    f.push(`${l.t}: ${bits.join('; ')}`);
  });
  return f.join('\n');
}
