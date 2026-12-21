# Stock News: your stock health board

Stock News watches the stocks you hold and colours each one by health:

- **Critical**: very bad news, or a serious SEC filing.
- **Under pressure**: news is mostly negative.
- **Watch**: something is in play.
- **Strong**: news is mostly positive.
- **Stable**: quiet.

It pulls data from two sources:

- **Finnhub**: news, live prices and earnings.
- **SEC EDGAR**: filings and insider trades.

Stock News uses **no AI**. Tone is scored with finance word lists, and every item links to its source.

It runs as one small Cloudflare Worker. The Worker serves the app, stores your board, and refreshes stocks every 5 minutes.

---

## What you need (all free)

1. **Finnhub API key**: sign up at <https://finnhub.io> and copy your key. The free plan is for personal use and allows 60 calls a minute.
2. **Cloudflare account**: <https://dash.cloudflare.com/sign-up>
3. **Node.js** on a computer: <https://nodejs.org>, the LTS version. You only need it to deploy, not to use the app.

## Deploy from GitHub (no terminal, about 5 minutes)

1. Go to **dash.cloudflare.com**, then **Workers & Pages → Create → Import a repository**.
2. Connect GitHub, pick **stock-news**, and click **Deploy**. Leave the default settings. The storage is created automatically.
3. Open the new Worker, go to **Settings → Variables and Secrets**, and add three **Secrets**:
   - `FINNHUB_KEY`: your free key from finnhub.io
   - `SEC_USER_AGENT`: e.g. `StockNews yourname@email.com` (the SEC requires a contact email)
   - `APP_PASSCODE`: any passcode
4. Open the Worker's `*.workers.dev` address on your phone, enter the passcode, and add it to your home screen.

Every push to `main` redeploys automatically.

## Deploy from a terminal (alternative)

```bash
npm install
npx wrangler login
npx wrangler secret put FINNHUB_KEY
npx wrangler secret put SEC_USER_AGENT
npx wrangler secret put APP_PASSCODE
npx wrangler deploy
```

## Using it

- **+**: search by company name ("nvidia", "grab") or ticker. A new stock is scanned straight away.
- **Tap a box**: opens the score gauge, the reason for its status, and these tabs:
  - **This week**: news, filings, insider trades and earnings, merged and ranked.
  - **Filings**: SEC filings from the last 30 days.
  - **Insiders**: open-market buys and sells.
  - **Earnings**: next date, and the last 4 quarters against estimates.
  - **Sources**: every link used.
- **Refresh** in a stock's view: re-fetches it now.
- **Automatic refresh**: Cloudflare refreshes the stalest stock every 5 minutes. With 12 stocks, each one updates about once an hour. To go faster, raise `BATCH` in `wrangler.toml`; Cloudflare's paid Workers plan is recommended above 1.

## Who labels each story

1. **Cloudflare Workers AI** (an LLM, free daily allowance): reads headline + summary, returns tone, importance 1–5, type and whether it's really about the company. Capped by `AI_DAILY_CALLS` (8 headlines per call).
2. **FinBERT** on Hugging Face, once the AI allowance is used up. Needs a free Hugging Face token saved as the secret `HF_TOKEN`.
3. **Our own model** (`model/train.py`): TF-IDF + logistic regression trained on Financial PhraseBank plus your labels, exported to `src/model.json` and run inside the Worker. It reads stories sentence by sentence, using full text for SEC press releases (8-K EX-99) and newswire releases, and gives every story a score from −100 to +100.
4. **Word lists**, only until a model has been trained.

### Retraining the model

```powershell
python model/train.py --data path\to\phrasebank.csv --labels stock-news-labels.json --use-ai
node model/parity_test.mjs
```

Get `stock-news-labels.json` from the app (? → Download your labels) or `GET /api/export`. Your corrections become a real-headline test set; `--use-ai` adds AI-labelled headlines to training.

Labels are cached per stock, so each headline is labelled once. Tap a story and mark Good / Neutral / Bad to correct it: your label sticks and is saved for training a custom model later.

## Time ranges

Each stock has 7D / 1M / 3M / 1Y. Longer ranges are built on demand from Finnhub's 1-year news history plus SEC filings, show a weekly (or 4-weekly) tone trend and the biggest stories, and are cached for 6 hours.

## How the score works

Each item from the last 7 days gets a **tone** and a **size**.

| Size | When | Weight |
|---|---|---|
| Big | The headline names the company *and* involves earnings, guidance, ratings, deals, lawsuits, regulators and similar | 3× |
| Medium | Either one of those | 2× |
| Minor | Everything else | 1× |

Older items count less: an item's weight halves every 3 days.

- **Score**: the weighted average of tone, from −100 (all bad) to +100 (all good).
- **SEC 8-K filings**: tone and size come from the item number. For example, item 4.02 (past results can't be relied on) and 1.05 (cyber incident) are big and bad.
- **Insider trades**: open-market buys are good news and sales mildly bad. Grants, option exercises and tax withholding are ignored.
- **Earnings**: a report in the last week counts as a big item, good if EPS beat the estimate.

The status rules are in `statusOf()` in `src/lib.js`, so you can tune them.

**Limitation:** word-list tone is approximate (research puts this method around 55–65% accurate), so always check the source.

## Files

| File | What it does |
|---|---|
| `src/worker.js` | Server: routes, data fetching, the 5-minute schedule |
| `src/lib.js` | Scoring, tone word lists, merging duplicate stories, SEC parsing |
| `src/app.html` | The app you see |
| `wrangler.toml` | Cloudflare settings |

## Notes and limits

- **Personal use only:** the free Finnhub key is for your own personal use. Showing this data to other people needs a commercial licence from Finnhub.
- **SEC fair-access rules:** the SEC allows up to 10 requests a second and requires the contact email you set. Stock News stays well under the limit.
- **Your own data:** your board and the passcode live only in your Cloudflare account.
- **If something fails:** the error shows at the bottom of that stock's view. A message like "Finnhub rate limit reached" clears within a minute.

## Fundamentals grade (from Stockworthy)

`src/fundamentals.js` ports the Stockworthy scoring model. 14 metrics from Finnhub's free basic financials (`/stock/metric`) are mapped to 0–100 by piecewise-linear bands, averaged into five categories (valuation, profitability, growth, financial health, dividend & momentum), and combined with weights that are renormalised over the categories that have data. Grades: A+ ≥90, A ≥82, B ≥73, C ≥63, D ≥52, F below. 60 or more is "Stockworthy".

Stockworthy rules carried over:
- Missing data is left out, not penalised.
- Negative P/E, P/B, PEG or negative equity score a low fallback (12).
- Non-payers get N/A for dividend metrics. Yields under 0.5% count as non-payers too.
- Valuation is ranked against up to 8 industry peers (`/stock/peers`) when at least 5 have data. Otherwise it uses fixed bands.
- The grade is never averaged with news tone. Instead it is compared with it in a 2×2: confirmed strength, confirmed weakness, bargain or warning, hype risk. That needs at least 5 news stories in the week.

The P/E band is the one documented in Stockworthy. The other bands are starting values, so replace them with the ones in Stockworthy's `app/scoring/metrics.py` if they differ.

Grades are updated once a day per stock: every third 5-minute cron run regrades the stalest stock. That is kept separate from the news refresh so no single run comes near the free plan's 50-subrequest limit. You can also tap "Grade now".

## Overnight brief

A second cron, `45 22 * * 1-5` (6:45am Singapore, Tuesday–Saturday), builds a summary of the US session you slept through. It includes:
- SPY, QQQ and DIA moves
- each stock's move
- status and grade changes since the last brief
- big stories, filings and insider trades
- earnings reported, or due in the next session

Workers AI writes a 3-sentence summary from those facts only. It uses one call from the same daily budget as labelling. If AI isn't available, a rule-based summary is used instead. The last 14 briefs are kept (`GET /api/brief?d=YYYY-MM-DD`).

Since 6 Dec 2026 Nasdaq and NYSE Arca also trade overnight (9pm–4am New York, about 10am–5pm Singapore). The header clock shows that session as "Overnight".
