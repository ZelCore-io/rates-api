# zelcore-rates-api

A Service that supplies rates and market conversion for ZelCore assets to other currencies

## Requirements

Requires node version 10.0 and above

## Installation

Install npm dependencies with command:

```bash
npm install
```

## Usage

Start the service with command:

```bash
npm start
```

After the service has been started, you should be able to browse to it on port 3333.
Example: http://localhost:3333/rates

`npm start` runs the service once with `ts-node`. If the process crashes it
exits, so the supervisor (pm2, Docker, systemd) must restart it. For local
development with reload on file changes, use:

```bash
npm run dev
```

Do not run `npm run dev` (nodemon) in production: on a crash nodemon prints
"app crashed - waiting for file changes" and keeps running, so pm2 sees a
live process and never restarts it.

### pm2

```bash
pm2 start npm --name rates-api -- start
```

pm2 restarts the service whenever it exits. Health check: `GET /health`
returns `{"status":"ok"}` once the first data refresh has finished and the
server is listening.

## Docker

```bash
docker run -e API_KEY=yourApiKey -p 4444:3333 zelcash/rates-api
```

## bStocks (Binance tokenized equities)

`GET /v2/rates` emits one synthetic `crypto` entry per Binance bStock — a
tokenized US equity on BNB Smart Chain (e.g. `bstock-tslab` for Tesla). Prices
come straight from Binance's public Spot API (no API key required):

- Universe: the intersection of Binance's tokenised-asset list
  (`GET https://www.binance.com/bapi/asset/v2/public/asset/asset/get-tokenised-asset`,
  filtered to assets with a BSC contract) with Spot symbols currently in
  `TRADING` status — about 56 of the ~66 listed assets qualify today.
- Quote currency: **USDT**, not USDC — verified live, no USDC pairs exist for
  these symbols.
- `rates.usd` = `<CODE>USDT` last price; `rates.btc` = that price divided by
  `BTCUSDT` from the same ticker batch (same venue, no cross-venue basis).
  `change24h`/`change7d` come from Binance's 24h ticker and 7d rolling-window
  ticker respectively.
- `provider` is always the literal string `"coingecko"`, never `"binance"`.
  The ZelCore client keys its market store on `${provider}-${id}` and the
  sibling `api` repo advertises each bStock's `coinInfo.coingeckoID` as
  `bstock-<code>`; the two literals only meet if the provider here is exactly
  `"coingecko"`. This is a cross-repo contract — do not change it in
  isolation.
- Binance does **not** omit a halted symbol (e.g. during a stock split) from
  its ticker response — it returns the symbol present with
  `lastPrice: "0.00000000"`. Prices are therefore accepted only when finite
  and strictly positive; a halted/zero-priced symbol keeps serving its last
  known-good price rather than a stale zero or a dropped entry, per the
  bStocks partner guide's "display-only during halts is acceptable" allowance.
- Toggle via `config.bStocksEnabled` (`config/index.ts`).

## Zecnero (ZMR, NoirTrade)

Zecnero is on no aggregator yet. `services/zecnero.ts` prices it from
NoirTrade's public `GET https://noirtrade.com/api/v1/tickers` (`ZMR_USDT`, no
API key). It is a single thin market, so treat the price as indicative.

- `/v2/rates`: one entry `{ provider: "coingecko", id: "zecnero" }`, the same
  cross-repo contract as bStocks (ZelCore's coininfo gives zecnero
  `coingeckoID: "zecnero"`). The price is the median of last, bid and ask.
  `rates.usd` = that price x CoinGecko's Tether USD price; `rates.btc` = that
  divided by CoinGecko's Bitcoin USD price. NoirTrade's own BTC/USDT book is
  not used. `volume` is the 24h USDT volume in USD (same Tether price). The
  ticker has no market cap or supply, so `market` and `supply` are 0.
  `change24h` and `change7d` come from our own price history (below).
- v1 `/rates`: `ZMR` in BTC (price x the `USDT` BTC rate); v1 markets: `ZMR`
  with its 24h volume in USD, converted as on `/v2/rates`, and `change` /
  `change7d` as on `/v2/rates`.
- A ticker is used only with a positive last price, at least
  `config.zmrMinVolumeUsdt` (250 USDT) traded in 24h, both sides of the book
  quoted and not crossed, a spread of at most `config.zmrMaxSpreadRatio` (30%)
  of mid, a last price within 2x of the bid/ask and inside the 24h low/high
  (a missing or `"0"` high/low is skipped), and a price between
  `config.zmrMinPriceUsdt` and `config.zmrMaxPriceUsdt` (0 and 100). These
  catch junk data and upstream bugs; whoever controls the top of the book
  passes them with their own orders and trades.
- Anchor: each price is compared with the median of the last 30 accepted
  prices (`config.zmrAnchorSamples`). A rejected ticker, an outage or a
  held-back price adds nothing to it. Within `config.zmrMaxJumpRatio` (50%) of
  the anchor, the price is served at once. Otherwise it is held back until 15
  of the last 29 fetches (`config.zmrJumpConfirmRuns`, a majority; about 15
  minutes) held back a price within 10% of it. Fetches in between don't restart
  the count. The confirming run then replaces the anchor's samples, so the new
  level is served at once from then on.
  A ticker rejected only because its last price is over 2x from the bid/ask,
  with an otherwise sane book (two-sided, not crossed, spread at most 30%,
  enough volume), still counts its book mid toward that confirmation. The mid
  is never served at once, only once 15 of the last 29 fetches agree on it.
  Meanwhile, or when a ticker fails, the last accepted quote is served for up
  to `config.zmrLastGoodMaxAgeMs` (24 h) and `errors.noirtrade` is set. After
  that ZMR is removed from `/rates`, `/markets` and `/v2/rates`.
- Cold start: with nothing accepted yet (after a restart, or once the last
  accepted quote expired), the first price is served only after
  `config.zmrColdStartRuns` (5) consistent fetches of the last 9, so ZMR is
  absent for about 5 minutes after a deploy. The anchor is then filled to 30
  samples with the median of those fetches. A restart with our own stored
  samples from the last 30 minutes (`config.zmrWarmStartMaxAgeMs`) skips this:
  the anchor starts from their median ZMR/USDT price and the first fetch in
  band of it is served at once. A first price far from it then needs the jump
  rule (15 of the last 29 fetches), not the cold-start rule.
- Residual risk: someone who controls this thin book can still move the price.
  To move the anchor by up to 1.5x they need more accepted prints at the new
  level than the anchor holds other samples: 16, also right after a cold start
  or a confirmed jump, and more if other traders' prices are accepted in
  between. Exactly half moves it halfway. Making the other fetches fail (for
  example by cancelling the bid) adds nothing to the anchor but doesn't undo
  the prints either, so those prints can be spread over any length of time.
  Each further 1.5x step takes another 16. A larger jump needs a majority of
  fetches: 15 of the last 29 (about 15 of 29 minutes) at the new level.
  Keeping a pump up once honest prices return takes the same: over half of all
  fetches, for as long as the pump lasts. Once the attacker stops, the honest
  level is confirmed within 15 fetches whose ticker is usable or whose book is
  sane, even if nobody trades and the last price is still the pump print.
  Fetches whose book is one-sided, crossed or wider than 30%, or with under
  250 USDT traded in 24 h, count for nothing; while those last, the pump is
  served, for up to 24 h.
- The refresher reads the quote once per cycle and hands it to v1 rates, v1
  markets and v2 rates. The tickers response, or a failure, is cached for 60 s
  (`config.noirTradeCacheMs`); one try, no retries, and a 5 s bound on the
  whole request.

### ZMR price history (24h and 7d change)

`services/zmrHistory.ts` keeps ZMR's price history in a local SQLite file
(better-sqlite3, WAL mode), one per server:

- Path: `config.ratesHistoryDbFile`, default `data/rates-history.sqlite` in the
  checkout (`data/` is gitignored, so `git pull` deploys keep it). Override
  with the `RATES_HISTORY_DB` env var. Keep the file (and its `-wal`/`-shm`
  files) across deploys; deleting it only loses history.
- `price_samples(coin, ts, usd, usdt, btc, source)`: one accepted price per 10 min
  (`source = 'rates-api'`, only fresh prices, never a last-known-good one),
  kept 8 days. When the last 24h has a gap over 1h or does not reach back 24h
  (a fresh install, downtime), it is prefilled from NoirTrade's public
  `GET /api/v1/historical_trades?ticker_id=ZMR_USDT&limit=500` (at most 500
  trades, about 2 days; fetched at most every 30 min): trades more than
  `config.zmrMaxJumpRatio` (50%) off the median of all fetched trades are
  dropped, the rest are bucketed to 10 min, median price per bucket,
  `source = 'noirtrade-trades'`, `btc` null, and never overwrite a bucket
  that already has a sample.
- `price_hourly(coin, hour_ts, open_usd, usd, btc, samples, source)`: each
  closed hour rolled up from the samples (`usd` is the close), kept 365 days.
- `change24h` = (price / sample nearest 24h ago - 1) x 100, using a sample
  within 1h of 24h ago; 0 when there is none. `change7d` likewise with the
  sample within 3h of 7 days ago, else the nearest hourly close; left out of
  the row until then. A reference under half or over twice the current price
  is treated as missing (`MAX_CHANGE_FACTOR`), so one stray print can't show
  as an absurd change.
- Rows read back are validated (price within the absolute bounds, timestamp
  in the window, known source). A corrupt file (SQLITE_CORRUPT,
  SQLITE_NOTADB or a failed quick_check) is moved aside as
  `<file>.corrupt-<ms>` (the newest 3 are kept) and a new one is created; any
  other open error (busy, locked, no access) leaves the file alone and keeps
  history in memory only.
- better-sqlite3 is an `optionalDependencies` entry (exact pin): it is a
  native module, normally a prebuilt binary downloaded from its GitHub
  release, else built with python/make/g++. If that fails, `npm install`
  still succeeds without it; history is then kept in memory only (lost on
  restart, refilled from the trades prefill, no change7d for 7 days) and the
  service still serves rates. The startup log says so.

## Update Documentation

To update typedoc documentation please run.
```bash
npx typedoc
```

## Example .env file

```bash
# API keys for external services
COIN_GECKO_KEY='YOUR_COINGECKO_API_KEY'           # CoinGecko API key (placeholder)
CRYPTO_COMPARE_KEY='YOUR_CRYPTOCOMPARE_API_KEY'   # CryptoCompare API key (placeholder)
LIVE_COIN_WATCH_KEY='YOUR_LIVECOINWATCH_API_KEY'  # LiveCoinWatch API key (placeholder)

# Environment settings
NODE_ENV=development            # Node environment (can be 'development', 'production', or 'test')
BASE_URL=http://localhost:3333  # Base URL for the local development server
```

# Swagger docs at /docs