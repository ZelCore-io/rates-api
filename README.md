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
  ticker has no 24h change, market cap or supply, so `change24h`, `market` and
  `supply` are 0.
- v1 `/rates`: `ZMR` in BTC (price x the `USDT` BTC rate); v1 markets: `ZMR`
  with its 24h volume in USD, converted as on `/v2/rates`.
- A ticker is used only with a positive last price, at least
  `config.zmrMinVolumeUsdt` (250 USDT) traded in 24h, both sides of the book
  quoted and not crossed, a spread of at most `config.zmrMaxSpreadRatio` (30%)
  of mid, a last price within 2x of the bid/ask and inside the 24h low/high,
  and a price between `config.zmrMinPriceUsdt` and `config.zmrMaxPriceUsdt`
  (0 and 100). A price more than `config.zmrMaxJumpRatio` (50%) from the last
  accepted one is held back until it repeats, within 10% of itself, on 3
  consecutive fetches. Meanwhile, or when a ticker fails, the last accepted
  quote is served for up to `config.zmrLastGoodMaxAgeMs` (3 days) and
  `errors.noirtrade` is set. After that ZMR is removed from `/rates`,
  `/markets` and `/v2/rates`.
- The tickers response, or a failure, is cached for 60 s
  (`config.noirTradeCacheMs`); one try with a 5 s timeout, no retries.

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