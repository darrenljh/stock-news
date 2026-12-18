// Labels news items with tone and importance, cheapest-accurate first:
//   A. Cloudflare Workers AI (an LLM reads each headline + summary) while the daily free allocation lasts
//   B. FinBERT on Hugging Face (a model trained on financial sentiment), when A is used up or fails
//   C. Finance word lists, if both are unavailable
// Labels are cached per stock (one KV key), so each headline is only ever labelled once.

import { toneOf, impactOf, impFromScore } from './lib.js';

const AI_MODELS = ['@cf/meta/llama-3.1-8b-instruct-fast', '@cf/meta/llama-3.1-8b-instruct', '@cf/zai-org/glm-4.7-flash', '@cf/meta/llama-3.2-3b-instruct'];
const HF_URL = 'https://router.huggingface.co/hf-inference/models/ProsusAI/finbert';
const TYPES = ['earnings', 'guidance', 'analyst', 'legal', 'regulation', 'deal', 'product', 'management', 'macro', 'opinion', 'other'];
const TONES = ['positive', 'negative', 'neutral', 'mixed'];
let goodModel = null; // remembered per Worker instance

const today = () => new Date().toISOString().slice(0, 10);
const text = (it) => (it.title + (it.summary ? ' — ' + it.summary : '')).replace(/\s+/g, ' ').slice(0, 300);

async function aiBatch(env, batch, t, name) {
  const list = batch.map((it, i) => `${i + 1}. ${text(it)}`).join('\n');
  const messages = [
    { role: 'system', content: `You are a financial news analyst. You label news for its likely effect on the stock ${t} (${name || t}). Reply with ONLY a JSON array, no other text.` },
    { role: 'user', content: `Label each item. Return [{"i":1,"tone":"positive|negative|neutral|mixed","importance":1-5,"type":"${TYPES.join('|')}","about":true|false}, ...] with one object per item.
importance: 5 = could move ${t} several percent (earnings surprise, guidance change, major lawsuit or regulatory action, M&A, CEO exit); 4 = significant; 3 = notable; 2 = minor; 1 = trivial or only a passing mention.
about = false if ${t} is only mentioned in passing or the piece is about the market or another company.
tone is the likely effect on ${t}'s shareholders, not the general mood.

${list}` }
  ];
  const models = goodModel ? [goodModel] : [env.AI_MODEL, ...AI_MODELS].filter(Boolean);
  let lastErr;
  for (const m of models) {
    try {
      const r = await env.AI.run(m, { messages, max_tokens: 60 + batch.length * 45, temperature: 0 });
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
  if (!news.length) return { ai: 0, finbert: 0, words: 0, cached: 0 };
  const cacheKey = 'lbl:' + t;
  const cache = (await env.PULSE.get(cacheKey, 'json')) || {};
  let changed = false;
  const stats = { ai: 0, finbert: 0, words: 0, cached: 0, you: 0 };
  const apply = (it, l) => {
    it.tone = l.tone; it.src = l.src; if (l.type) it.type = l.type; if (l.about === false) it.about = false;
    it.impact = l.imp ? impFromScore(l.imp) : impactOf(it.title, t, name);
  };
  let need = [];
  for (const it of news) { const l = cache[it.url]; if (l) { apply(it, l); stats[l.src === 'you' ? 'you' : 'cached']++; } else need.push(it); }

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
          const l = { tone: TONES.includes(o.tone) ? o.tone : 'neutral', imp: Math.max(1, Math.min(5, Math.round(Number(o.importance) || 2))), type: TYPES.includes(o.type) ? o.type : 'other', about: o.about !== false, src: 'ai' };
          apply(it, l); cache[it.url] = l; stats.ai++; changed = true;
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
        batch.forEach((it, i) => { const l = { tone: res[i]?.tone || 'neutral', src: 'finbert' }; apply(it, l); cache[it.url] = l; stats.finbert++; changed = true; it._done = 1; });
      }
    } catch (e) {}
    need = need.filter((x) => !x._done);
    news.forEach((x) => delete x._done);
  }

  // C. Word lists for the rest (not cached, so a better labeller can try again later)
  for (const it of need) { const { tone } = toneOf(it.title, it.summary); apply(it, { tone, src: 'words' }); stats.words++; }

  if (changed) {
    const keys = Object.keys(cache);
    if (keys.length > 1500) keys.slice(0, keys.length - 1500).forEach((k) => delete cache[k]);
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
