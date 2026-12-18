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

## Deploy (about 10 minutes)

Unzip this folder, open a terminal inside it, and run these one at a time:

```bash
npm install
npx wrangler login                      # opens your browser to sign in to Cloudflare
npx wrangler kv namespace create PULSE  # prints an id
```

Open `wrangler.toml` and replace `PASTE_YOUR_KV_ID_HERE` with that id. Then set your three secrets. Each command asks you to paste a value:

```bash
npx wrangler secret put FINNHUB_KEY      # your Finnhub key
npx wrangler secret put SEC_USER_AGENT   # e.g.  StockNews yourname@email.com   (SEC requires a contact email)
npx wrangler secret put APP_PASSCODE     # any passcode; the app asks for it once per device
npx wrangler deploy
```

`deploy` prints your app's address, like `https://stock-news.<your-name>.workers.dev`. Open it on your phone and enter your passcode.

To get it on your home screen, open it in Safari, tap **Share**, then **Add to Home Screen**.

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
