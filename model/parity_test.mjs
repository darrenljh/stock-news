// Checks that src/sentiment.js reproduces scikit-learn's probabilities for the parity sample.
// Run after training:  node model/parity_test.mjs
import { readFileSync } from 'fs';
import { predict } from '../src/sentiment.js';

const model = JSON.parse(readFileSync(new URL('../src/model.json', import.meta.url)));
const sample = JSON.parse(readFileSync(new URL('./parity_sample.json', import.meta.url)));
let worst = 0, bad = 0;
for (const { text, p } of sample) {
  const q = predict(model, text);
  for (const c of model.classes) { const d = Math.abs(q[c] - p[c]); worst = Math.max(worst, d); if (d > 1e-3) bad++; }
}
console.log(`Parity: ${sample.length} sentences, max probability difference ${worst.toExponential(2)}, ${bad} over 1e-3`);
process.exit(bad ? 1 : 0);
