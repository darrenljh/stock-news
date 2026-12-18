// Stock News sentence model: TF-IDF + logistic regression, trained offline (model/train.py),
// exported to src/model.json and run here in plain JavaScript. No GPU, no API, no limits.
// The preprocessing below MUST match model/preprocess.py exactly; model/parity_test checks it.

const NEGATORS = new Set(['not', 'no', 'never', 'without', 'cannot', 'none', 'nor', 'neither']);
const PUNCT = new Set(['.', ',', ';', ':', '!', '?']);

export function tokens(text) {
  let s = String(text || '').normalize('NFKC').replace(/[\u2018\u2019\u02bc]/g, "'").toLowerCase();
  s = s.replace(/won't/g, 'will not').replace(/can't/g, 'can not').replace(/n't\b/g, ' not');
  s = s.replace(/\$[a-z]{1,5}\b/g, ' __ticker__ ');
  s = s.replace(/\d[\d,]*(?:\.\d+)?/g, ' __num__ ');
  const raw = s.match(/__[a-z]+__|[a-z]+(?:'[a-z]+)?|[%$.,;:!?]/g) || [];
  const out = [];
  let neg = false;
  for (const t of raw) {
    if (PUNCT.has(t)) { neg = false; continue; }
    if (NEGATORS.has(t)) { out.push(t); neg = true; continue; }
    out.push(neg ? t + '_neg' : t);
  }
  return out;
}

export function features(text) {
  const t = tokens(text), f = [...t];
  for (let i = 0; i + 1 < t.length; i++) f.push(t[i] + ' ' + t[i + 1]);
  return f;
}

// Class probabilities for one sentence: { negative, neutral, positive }
export function predict(model, text) {
  const counts = new Map();
  for (const f of features(text)) { const j = model.vocab[f]; if (j !== undefined) counts.set(j, (counts.get(j) || 0) + 1); }
  const x = new Map();
  let norm = 0;
  for (const [j, c] of counts) { const v = (1 + Math.log(c)) * model.idf[j]; x.set(j, v); norm += v * v; }
  norm = Math.sqrt(norm) || 1;
  const logits = model.classes.map((_, k) => { let z = model.intercept[k]; const w = model.coef[k]; for (const [j, v] of x) z += w[j] * (v / norm); return z; });
  const m = Math.max(...logits), e = logits.map((z) => Math.exp(z - m)), sum = e.reduce((a, b) => a + b, 0);
  const p = {};
  model.classes.forEach((c, k) => { p[c] = e[k] / sum; });
  return p;
}

// Split text into sentences without breaking on common abbreviations.
export function sentences(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
    .replace(/\b(Inc|Corp|Co|Ltd|Mr|Ms|Dr|St|vs|No|U\.S|U\.K|e\.g|i\.e|approx|est)\./g, '$1<dot>');
  return s.split(/(?<=[.!?])\s+(?=[A-Z0-9"\u201c(])/).map((x) => x.replace(/<dot>/g, '.').trim()).filter((x) => x.length > 12);
}

// Score a whole article sentence by sentence.
// Headline sentences weigh 2, summary 1.5, body 1; body sentences that don't mention the company weigh 0.3.
// Returns score -100..100 (P(positive) - P(negative), confidence-weighted), a tone, and sentence counts.
export function scoreArticle(model, { title = '', summary = '', body = '' }, names = []) {
  const keys = names.filter((n) => n && n.length > 1).map((n) => n.toLowerCase());
  const parts = [];
  sentences(title).forEach((s) => parts.push([s, 2]));
  sentences(summary).slice(0, 6).forEach((s) => parts.push([s, 1.5]));
  sentences(body).slice(0, 60).forEach((s, i) => {
    const about = !keys.length || keys.some((k) => s.toLowerCase().includes(k));
    parts.push([s, about || i < 2 ? 1 : 0.3]);
  });
  if (!parts.length && title) parts.push([title, 2]);
  let num = 0, den = 0, pos = 0, neg = 0;
  for (const [s, w0] of parts) {
    const p = predict(model, s);
    const conf = Math.max(p.positive, p.negative, p.neutral);
    const w = w0 * (0.5 + conf);
    num += w * (p.positive - p.negative); den += w;
    if (p.positive > 0.6) pos++; if (p.negative > 0.6) neg++;
  }
  const score = den ? Math.round((100 * num) / den) : 0;
  const tone = score >= 20 ? 'positive' : score <= -20 ? 'negative' : pos && neg ? 'mixed' : 'neutral';
  return { score, tone, sentences: parts.length, pos, neg };
}
