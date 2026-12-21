// Labels news items with tone and importance, cheapest-accurate first:
//   A. Cloudflare Workers AI (an LLM reads each headline + summary) while the daily free allocation lasts
//   B. FinBERT on Hugging Face (a model trained on financial sentiment), when A is used up or fails
//   C. Our own sentence model (TF-IDF + logistic regression, trained in model/train.py), run in the Worker
//   D. Finance word lists, only if no model file has been trained yet
// Labels are cached per stock (one KV key), so each headline is only ever labelled once.

import { toneOf, impactOf, impFromScore, shortName } from './lib.js';
import MODEL from './model.json';
import { scoreArticle } from './sentiment.js';

const hasModel = () => !!(MODEL && MODEL.vocab && MODEL.coef);
export const modelInfo = () => (hasModel() ? { metrics: MODEL.metrics, trained_on: MODEL.trained_on } : null);

// Stronger free models first; the Llama models are the fallback.
const AI_MODELS = ['@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/meta/llama-3.1-8b-instruct-fast', '@cf/meta/llama-3.1-8b-instruct'];
const LV = 2; // label version: AI labels from older prompts get re-done
const FORMATS = ['news', 'analysis', 'opinion', 'roundup'];
const HF_URL = 'https://router.huggingface.co/hf-inference/models/ProsusAI/finbert';
const TYPES = ['earnings', 'guidance', 'analyst', 'legal', 'regulation', 'deal', 'product', 'management', 'macro', 'opinion', 'other'];
const TONES = ['positive', 'negative', 'neutral', 'mixed'];
let goodModel = null; // remembered per Worker instance

const today = () => new Date().toISOString().slice(0, 10);
const text = (it) => (it.title + (it.body ? ' — ' + it.body.slice(0, 700) : it.summary ? ' — ' + it.summary : '')).replace(/\s+/g, ' ').slice(0, it.body ? 900 : 300);
const sampleText = (it) => (it.title + (it.summary ? ' — ' + it.summary : '')).replace(/\s+/g, ' ').slice(0, 220);

/* ---------- full text, only from public sources ---------- */
const WIRES = /globe ?newswire|pr ?newswire|business ?wire|accesswire|newsfile/i;
async function pageText(url, ua) {
  const r = await fetch(url, { headers: { 'User-Agent': ua || 'StockNews/1.0', Accept: 'text/html' }, redirect: 'follow', cf: { cacheTtl: 86400 } });
  if (!r.ok || !/html|text/.test(r.headers.get('content-type') || '')) return '';
  if (typeof HTMLRewriter !== 'undefined') {
    let out = '', buf = '';
    await new HTMLRewriter().on('p, li, td', { text(t) { if (out.length < 15000) { buf += t.text; if (t.lastInTextNode) { out += buf + ' '; buf = ''; } } } }).transform(r).text();
    return out.replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  }
  const html = (await r.text()).slice(0, 400000);
  return html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 15000);
}
// SEC 8-K: read the attached press release (EX-99.x) from the filing folder.
async function secExhibit(env, url) {
  const dir = url.slice(0, url.lastIndexOf('/'));
  const r = await fetch(dir + '/index.json', { headers: { 'User-Agent': env.SEC_USER_AGENT } });
  if (!r.ok) return '';
  const j = await r.json();
  const f = (j?.directory?.item || []).map((x) => x.name).find((n) => /(ex-?99|exhibit-?99|ex99)[^/]*\.htm/i.test(n));
  return f ? pageText(dir + '/' + f, env.SEC_USER_AGENT) : '';
}
async function addFullText(env, items, budget = 4) {
  let n = 0;
  for (const it of items) {
    if (n >= budget || it.body) continue;
    const wire = it.kind === 'news' && WIRES.test(it.source || '');
    const sec8k = it.kind === 'filing' && it.form === '8-K' && env.SEC_USER_AGENT;
    if (!wire && !sec8k) continue;
    n++;
    try { const b = wire ? await pageText(it.url) : await secExhibit(env, it.url); if (b && b.length > 200) { it.body = b.slice(0, 12000); it.full = true; } } catch (e) {}
  }
}

async function aiBatch(env, batch, t, name) {
  const list = batch.map((it, i) => `${i + 1}. ${text(it)}`).join('\n');
  const messages = [
    { role: 'system', content: `You are a strict financial news editor. You label news for its effect on the stock ${t} (${name || t}). Most stories are minor. Reply with ONLY a JSON array, no other text.` },
    { role: 'user', content: `For each item return {"i":n,"subject":"main company or MARKET","format":"news|analysis|opinion|roundup","tone":"positive|negative|neutral|mixed","importance":1-5,"type":"${TYPES.join('|')}"}.

subject: the ONE company the story is mainly about (ticker or name), or MARKET for market-wide stories.
format: news = reports a NEW concrete event; analysis = explains or previews; opinion = commentary, "should you buy", "forget X", price calls; roundup = covers several stocks or "stocks that moved today".
importance (be strict, most stories are 1-2):
 5 = new concrete event at ${t} itself that could move it several percent: its own results, its own guidance change, lawsuit or regulator action against it, M&A involving it, CEO change.
 4 = significant new event directly involving ${t} (major customer win or loss, export ban affecting it, big analyst rating change).
 3 = relevant analysis or a moderate event involving ${t}.
 2 = ${t} is one of several companies discussed, or general commentary.
 1 = ${t} only mentioned in passing, or the story is about another company or the market.
Analysis is at most 3; opinion and roundups at most 2.
type: "guidance" ONLY when the company itself changes its forecast; "earnings" ONLY for ${t}'s own results; otherwise analyst, opinion, macro and so on.
tone: the likely effect on ${t}'s shareholders specifically (neutral if the story is not about ${t}).

Examples for a stock ACME:
"Forget ACME: Why Globex Has More Upside" -> {"subject":"Globex","format":"opinion","tone":"neutral","importance":1,"type":"opinion"}
"ACME, Initech and More Stocks That Explain Today's Market" -> {"subject":"MARKET","format":"roundup","tone":"neutral","importance":1,"type":"macro"}
"ACME cuts full-year revenue forecast, shares slide" -> {"subject":"ACME","format":"news","tone":"negative","importance":5,"type":"guidance"}

Items:
${list}` }
  ];
  const models = goodModel ? [goodModel] : [env.AI_MODEL, ...AI_MODELS].filter(Boolean);
  let lastErr;
  for (const m of models) {
    try {
      const r = await env.AI.run(m, { messages, max_tokens: 80 + batch.length * 70, temperature: 0 });
      const out = typeof r === 'string' ? r : r?.response ?? r?.result?.response ?? JSON.stringify(r);
      const raw = typeof out === 'string' ? out : JSON.stringify(out);
      const a = raw.indexOf('['), b = raw.lastIndexOf(']');
      const arr = JSON.parse(raw.slice(a, b + 1));
      goodModel = m;
      return arr;
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message || e);
      if (/allocation|quota|neuron|limit|3036|429|exceeded/i.test(msg)) throw Object.assign(new Error('AI daily allocation used up'), { quota: true });
      if (/model|not found|5007|unknown|no such|paid/i.test(msg)) continue; // try the next model
      if (/JSON|Unexpected|position/i.test(msg)) continue;
      throw e;
    }
  }
  throw lastErr || new Error('No AI model available');
}

async function finbert(env, batch) {
  if (!env.HF_TOKEN) throw new Error('HF_TOKEN not set');
  const r = await fetch(env.HF_URL || HF_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.HF_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ inputs: batch.map(text), options: { wait_for_model: true } })
  });
  if (!r.ok) throw new Error('FinBERT ' + r.status);
  const j = await r.json();
  const rows = Array.isArray(j[0]) ? j : [j];
  return rows.map((scores) => {
    const top = [...(scores || [])].sort((a, b) => b.score - a.score)[0] || {};
    const lab = String(top.label || '').toLowerCase();
    return { tone: TONES.includes(lab) ? lab : 'neutral', conf: top.score };
  });
}

// Mutates news items in place: sets tone, impact, type, about, src.
export async function labelAll(env, items, t, name, { maxAiBatches = 6 } = {}) {
  const news = items.filter((x) => x.kind === 'news');
  const cacheKey = 'lbl:' + t;
  const cache = (await env.PULSE.get(cacheKey, 'json')) || {};
  let changed = false;
  const stats = { ai: 0, finbert: 0, words: 0, cached: 0, you: 0 };
  const names = [t, name, shortName(name)];
  const apply = (it, l) => {
    it.tone = l.tone; it.src = l.src; if (l.type) it.type = l.type; if (l.about === false) it.about = false;
    if (l.ms !== undefined) it.mscore = l.ms; if (l.full) it.full = true; if (l.format) it.format = l.format; if (l.subj) it.subj = l.subj;
    it.impact = l.imp ? impFromScore(l.imp) : impactOf(it.title, t, name);
  };
  const remember = (it, l) => { cache[it.url] = { ...l, x: sampleText(it), ...(it.full ? { full: 1 } : {}) }; changed = true; };
  await addFullText(env, news.filter((it) => !cache[it.url]).concat(items.filter((x) => x.kind === 'filing' && x.impact !== 'low' && !cache[x.url])));
  // Our model scores every new item (cheap), so each story also gets a continuous score -100..100.
  if (hasModel()) for (const it of items) if ((it.kind === 'news' || (it.kind === 'filing' && it.body)) && !cache[it.url]) { const r = scoreArticle(MODEL, it, names); it.mscore = r.score; it._m = r; }
  for (const it of items) {
    if (it.kind !== 'filing') continue;
    const c = cache[it.url];
    if (c) { it.tone = c.tone; it.src = c.src; it.mscore = c.ms; it.full = !!c.full; it.why = (it.why ? it.why + '. ' : '') + 'Press release read in full.'; continue; }
    if (it._m && it.body) { it.tone = it._m.tone; it.src = 'model'; it.why = (it.why ? it.why + '. ' : '') + 'Press release read in full.'; remember(it, { tone: it._m.tone, src: 'model', ms: it._m.score }); }
  }
  let need = [];
  for (const it of news) { const l = cache[it.url]; if (l && !(l.src === 'ai' && l.v !== LV)) { apply(it, l); stats[l.src === 'you' ? 'you' : 'cached']++; } else need.push(it); }

  // A. Workers AI, within today's budget
  const dayKey = 'ai:' + today();
  const day = (await env.PULSE.get(dayKey, 'json')) || { calls: 0, off: false };
  const limit = Number(env.AI_DAILY_CALLS) || 60;
  let used = 0;
  if (env.AI && !day.off && need.length) {
    while (need.length && used < maxAiBatches && day.calls + used < limit) {
      const batch = need.slice(0, 8);
      try {
        const arr = await aiBatch(env, batch, t, name);
        used++;
        batch.forEach((it, i) => {
          const o = arr.find((x) => Number(x?.i) === i + 1) || arr[i] || {};
          const subj = String(o.subject || '').toLowerCase().trim();
          const sn = (shortName(name) || '').toLowerCase();
          const about = !subj || subj === t.toLowerCase() || (sn.length > 2 && subj.includes(sn)) || (name && subj.includes(String(name).toLowerCase()));
          const format = FORMATS.includes(o.format) ? o.format : 'news';
          let imp = Math.max(1, Math.min(5, Math.round(Number(o.importance) || 2)));
          if (!about) imp = 1; else if (format === 'opinion' || format === 'roundup') imp = Math.min(imp, 2); else if (format === 'analysis') imp = Math.min(imp, 3);
          let type = TYPES.includes(o.type) ? o.type : 'other';
          if (type === 'guidance' && format !== 'news') type = 'analyst';
          if (format === 'opinion') type = 'opinion';
          const tone = !about ? 'neutral' : TONES.includes(o.tone) ? o.tone : 'neutral';
          const l = { tone, imp, type, about, format, subj: o.subject ? String(o.subject).slice(0, 40) : undefined, src: 'ai', v: LV };
          if (it.mscore !== undefined) l.ms = it.mscore;
          apply(it, l); remember(it, l); stats.ai++;
        });
        need = need.slice(8);
      } catch (e) {
        if (e.quota) day.off = true;
        else used++;
        break;
      }
    }
    if (used || day.off) { day.calls += used; await env.PULSE.put(dayKey, JSON.stringify(day), { expirationTtl: 60 * 60 * 48 }); }
  }

  // B. FinBERT for whatever is left
  if (need.length && env.HF_TOKEN) {
    try {
      for (let k = 0; k < need.length && k < 160; k += 16) {
        const batch = need.slice(k, k + 16);
        const res = await finbert(env, batch);
        batch.forEach((it, i) => { const l = { tone: res[i]?.tone || 'neutral', src: 'finbert', ...(it.mscore !== undefined ? { ms: it.mscore } : {}) }; apply(it, l); remember(it, l); stats.finbert++; it._done = 1; });
      }
    } catch (e) {}
    need = need.filter((x) => !x._done);
    news.forEach((x) => delete x._done);
  }

  // C. Our own model (cached), else D. word lists (not cached, so a better labeller can try later)
  stats.model = 0;
  for (const it of need) {
    if (it._m) { const l = { tone: it._m.tone, src: 'model', ms: it._m.score }; apply(it, l); remember(it, l); stats.model++; }
    else { const { tone } = toneOf(it.title, it.summary); apply(it, { tone, src: 'words' }); stats.words++; }
  }
  for (const it of items) { delete it._m; delete it.body; }

  if (changed) {
    const keys = Object.keys(cache);
    if (keys.length > 800) keys.slice(0, keys.length - 800).forEach((k) => delete cache[k]);
    await env.PULSE.put(cacheKey, JSON.stringify(cache));
  }
  return stats;
}

// Your correction overrides any label and sticks.
export async function correctLabel(env, t, url, tone) {
  const cacheKey = 'lbl:' + t;
  const cache = (await env.PULSE.get(cacheKey, 'json')) || {};
  cache[url] = { ...(cache[url] || {}), tone, src: 'you' };
  await env.PULSE.put(cacheKey, JSON.stringify(cache));
  const fb = (await env.PULSE.get('fb:' + t, 'json')) || [];
  fb.push({ url, tone, at: Date.now() });
  await env.PULSE.put('fb:' + t, JSON.stringify(fb.slice(-500)));
}

// Short free-text AI writing (used by the overnight brief). Shares the same daily budget as labelling.
// Returns { text, model } or null when AI is off, used up, or failing.
export async function aiText(env, system, user, max_tokens = 220) {
  if (!env.AI) return null;
  const dayKey = 'ai:' + today();
  const day = (await env.PULSE.get(dayKey, 'json')) || { calls: 0, off: false };
  if (day.off || day.calls >= (Number(env.AI_DAILY_CALLS) || 60)) return null;
  for (const m of [env.AI_MODEL, ...AI_MODELS].filter(Boolean)) {
    try {
      const r = await env.AI.run(m, { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens, temperature: 0.2 });
      const text = String(typeof r === 'string' ? r : r?.response ?? r?.result?.response ?? '').trim();
      if (!text) continue;
      day.calls++; await env.PULSE.put(dayKey, JSON.stringify(day), { expirationTtl: 60 * 60 * 48 });
      return { text: text.slice(0, 900), model: m.split('/').pop() };
    } catch (e) {
      const msg = String(e?.message || e);
      if (/allocation|quota|neuron|limit|3036|429|exceeded/i.test(msg)) { day.off = true; await env.PULSE.put(dayKey, JSON.stringify(day), { expirationTtl: 60 * 60 * 48 }); return null; }
    }
  }
  return null;
}
