# Stock News sentence model: model card

**What it is:** a supervised text classifier (TF-IDF unigrams + bigrams, sublinear tf → multinomial logistic regression). It labels a sentence as negative, neutral or positive. Articles are scored sentence by sentence and combined into a score from −100 to +100. It is not an LLM.

**Where it runs:** exported to `src/model.json` (≈600 KB, 12,338 features) and run in plain JavaScript inside the Cloudflare Worker (`src/sentiment.js`). The JavaScript copy matches scikit-learn's probabilities to within 3e-6 (`node model/parity_test.mjs`).

**Where it sits in the pipeline:** third, after Cloudflare Workers AI (an LLM) and FinBERT. It scores every story regardless, as `model score`.

## Data

The Financial PhraseBank / FiQA combined CSV (5,842 rows). After exact de-duplication, done before the split: 5,322 rows (neutral 2,878, positive 1,852, negative 592). The split is 80/20 stratified, `random_state=42`, and the test set is untouched until the end. Licence: CC BY-NC-SA 3.0, which covers personal, non-commercial use.

## Preprocessing (shared by Python and JavaScript)

- NFKC normalisation and lowercasing.
- Contractions expanded (`isn't` → `is not`).
- Cashtags → `__ticker__`; numbers → `__num__`; `%` and `$` kept as tokens.
- Negation tagging (`_neg` until the next punctuation).
- No stopword removal, because default lists delete negators.

## Selection

- **Grid search:** 5-fold stratified CV on macro-F1 over C ∈ {1, 3, 10}, min_df ∈ {1, 2} and class_weight ∈ {None, balanced}.
- **Winner:** C=3, min_df=2, balanced.
- **Imbalance handling:** class weighting only, never stacked with resampling.
- **Negative-class decision offset:** missing bad news is the costliest error. So the negative logit is shifted by the offset that maximises CV macro-F1 on training folds. The result is +0.4, which raises CV negative recall from 0.50 to 0.63.

## Results (held-out PhraseBank test, n = 1,065)

| Model | Accuracy | Macro-F1 | Neg. recall | Neg. F1 |
|---|---|---|---|---|
| Stockworthy TF-IDF + LogReg baseline (reference) | 0.72 | 0.665 | 0.55 | 0.52 |
| This model, no offset | 0.764 | 0.691 | 0.517 | 0.502 |
| **This model, +0.4 negative offset (shipped)** | **0.760** | **0.697** | **0.627** | **0.532** |

The Stockworthy row was measured on a different split of similar data, so it is a reference point, not a strict comparison.

## Ablations (5-fold CV macro-F1, no offset)

| Variant | Macro-F1 | Neg. recall |
|---|---|---|
| Baseline | 0.691 | 0.485 |
| Without negation tagging | 0.693 | 0.496 |
| + 5-character prefixes (crude stemming) | 0.697 | 0.492 |
| Dropping the `__ticker__` token | 0.684 | 0.483 |

All differences are within about 0.01, which is noise at this data size, so the simpler baseline features were kept. The negative offset was the only change with a clear effect.

## Known limitations

- **Spurious features:** company names (`shell`, `bhp`) and `__ticker__` rank among the top features. This is spurious-feature overfitting from the FiQA tweets, the same problem Stockworthy saw. A fix would need entity masking or more diverse training data.
- **Domain gap:**
  - PhraseBank is formal single sentences, while live headlines use words like "pop", "soars" and "drags down". Spot checks show weak scores on those.
  - Retraining with `--labels` and `--use-ai` (AI-labelled Finnhub headlines) is the planned fix, and your corrections become a real-headline test set.
- **Entity ambiguity:** a sentence that's bad for a competitor can score as bad. The relevance weighting (sentences that don't mention the company weigh 0.3) only partly helps.
- **Not validated against returns:** this measures the tone of the text, not future price moves.
