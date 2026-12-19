import path from 'path';

export const config = {
  server: {
    port: 3333,
  },
  cryptoCompareApiKey: '',
  liveCoinWatchApiKey: '',
  coinGeckoApiKey: '',
  coinGeckoUrl: 'https://pro-api.coingecko.com/api/v3/',
  bitPayUrl: 'https://bitpay.com/',
  cryptoCompareUrl: 'https://min-api.cryptocompare.com/',
  liveCoinWatchUrl: 'https://api.livecoinwatch.com/',
  zelCoinsUrl: 'https://raw.githubusercontent.com/ZelCore-io/Zelcore/master/coins.json',
  zelCoinInfoUrl: 'https://raw.githubusercontent.com/ZelCore-io/Zelcore/master/coininfo.json',
  binanceApiUrl: 'https://api.binance.com/',
  binanceAssetUrl: 'https://www.binance.com/',
  // Env kill switch: disabling in production should not require a code
  // change + redeploy. Defaults to enabled when unset.
  bStocksEnabled: (process.env.BSTOCKS_ENABLED ?? '').toLowerCase() !== 'false',
  // How long a failed Binance request (tokenised-asset list / trading-symbol
  // set) is negatively-cached before retrying, so an outage doesn't re-spend
  // the full AxiosWrapper retry budget on every 30s refresh cycle.
  binanceFailureCacheMs: 60 * 1000,
  // How long a bStock's last-known-good price is served after Binance stops
  // pricing it fresh. The outage this exists for (a stock split halt,
  // exchange maintenance) is naturally multi-day, so this is deliberately far
  // longer than the ticker windows themselves.
  bstocksLastGoodMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  // /v2/prices/history is public and each cache miss spends the shared
  // CoinGecko Pro key that the rates refresher depends on, so its upstream
  // use is capped on its own budget (see services/priceHistory.ts). Against
  // the Analyst plan (500 calls/min, 500k credits/month), per process:
  // - any 60 s window: at most 80 calls (burst 20 + 60 refill), <=16%;
  // - 5000/day is the daily bucket's refill rate, and the bucket holds 5000,
  //   so any rolling 24 h after an idle spell can reach ~10,000 calls;
  //   sustained abuse settles at 5000/day, ~150k/month.
  priceHistory: {
    upstreamPerMinute: 60,
    upstreamBurst: 20,
    upstreamPerDay: 5000,
    maxConcurrentUpstream: 4,
    upstreamTimeoutMs: 15 * 1000,
    // Day-cache bounds. A day entry's size is its point count + 1, so
    // cacheMaxSize caps points + entries together. Measured cost is ~360 B
    // per entry plus ~85 B per point; the worst fill is every entry at the
    // cap with the remaining size as points: 150k x 360 B + 550k x 85 B
    // = ~101 MB (96 MiB). All-hourly (25 per day) is ~28k days, ~67 MB;
    // all-daily (2 per day) hits the entry cap first, ~67 MB.
    cacheMaxSize: 700_000,
    cacheMaxEntries: 150_000,
    notFoundCacheMs: 10 * 60 * 1000,
    emptyDayCacheMs: 60 * 60 * 1000,
    defaultCooldownMs: 60 * 1000,
    maxCooldownMs: 60 * 60 * 1000,
  },
  // /v2/blockbook/api/v3 serves the CoinGecko v3 subset Blockbook's fiat
  // downloader calls (see services/blockbookMirror.ts). It is public and
  // unauthenticated, so each upstream gets its own budget, separate from
  // priceHistory's, per process.
  //
  // Expected load, worst case. Two rates-api hosts share one CoinGecko key
  // (the other domains are mirrors of them), each with its own cache; two
  // explorers per coin, never inside one another's cache window. Each
  // explorer polls every periodSeconds (60 s bitcoin, 900 s the others) with
  // one simple/price plus market_chart days=1 and days=90 (usd), and once a
  // day, after 01:00 UTC, asks for the daily series in its ~46 quote
  // currencies. Caches: simple/price 5 min, days=1 15 min, days=90 6 h.
  // - bitcoin: 288 + 96 + 4 = ~390 calls a day per host, ~780 for both;
  // - 15 other CoinGecko coins at 900 s: price and days=1 can miss on every
  //   poll (2 x 96 each), days=90 at most 4 per host = ~390 a day each,
  //   ~5,850 for all;
  // - daily series: (16 CoinGecko coins + the frozen pre-`since` history of
  //   2 fallback coins) x 46 currencies = ~830 a day per host, ~1,660 for
  //   both, the same for the one-time backfill (days=max is the same call);
  // - fallback coins (groestlcoin, bitcoin-gold) cost no CoinGecko call but
  //   those daily histories: bitcoin's price is shared with the bitcoin
  //   explorer's.
  // That is ~8.3k a day, ~250k a month for the key. If all of it reaches one
  // host it is ~7.1k a day there. Budget on the Analyst plan (500/min, ~500k
  // credits a month, shared with the rates refresher and priceHistory, up to
  // ~150k), per process:
  // - CoinGecko Pro: 7,800/day (~10% headroom over one host taking it all;
  //   the bucket also refills 1/11.1 s, so a day's worth is never spendable in
  //   a burst), 100/min with burst 40: the 01:00 UTC wave of ~600 daily series
  //   clears in ~6 minutes, and any 60 s window is at most 140 calls, <=28% of
  //   the plan. The ids are an allowlist and every answer is cached, so abuse
  //   (varying vs on charts) can't go past these caps; both hosts sustained at
  //   the cap are 470k credits a month;
  // - CoinPaprika free (no key, 20k calls/month): 600/day (burst 30). The three
  //   fallback coins cost ~145 a day each in the worst case (ticker 15 min,
  //   not shorter than Blockbook's 900 s poll: 96; hourly 30 min: 48; daily:
  //   1), 435 in total, ~13k a month.
  // A spent budget, a full concurrency slot or a cooldown after an upstream
  // 429 answers 429 + Retry-After: Blockbook only backs off on 429.
  blockbookMirror: {
    // The only ids the mirror serves (the explorers' coins); anything else is
    // a 404 before any upstream call, so no caller can spend the budget on
    // ids the explorers don't need. Each must also be a CoinGecko id ZelCore
    // lists (`isSupportedId`, checked by the tests).
    coins: [
      'bitcoin', 'groestlcoin', 'litecoin', 'zcash', 'digibyte', 'dogecoin', 'dash', 'vertcoin', 'ravencoin', 'ethereum-classic', 'bitcoin-cash', 'bitcoin-gold', 'clore-ai', 'zcoin', 'zclassic', 'zero', 'bitcoinz', 'komodo',
    ] as string[],
    coinGecko: { perMinute: 100, burst: 40, perDay: 7_800 },
    coinPaprika: { perDay: 600, burst: 30 },
    // Per provider.
    // 26 explorers hit the cold caches together after 01:00 UTC and Blockbook
    // waits 60 s on any 429, so 4 slots would stretch the daily wave to hours.
    maxConcurrentUpstream: 8,
    // CoinPaprika request timeout. CoinGecko calls reuse the zero-retry
    // price-history client and its priceHistory.upstreamTimeoutMs.
    upstreamTimeoutMs: 15 * 1000,
    // Full daily series per (id, vs), bounded by total point count (an
    // entry's size is its point count + 1, ~85 B per point): ~220 MB. The 13
    // coins' full histories (~50k points per currency, bitcoin 4.9k, clore-ai
    // under 1k) in 46 currencies are ~2.3M points; a smaller cap would evict
    // series that are asked again within the day and be re-bought from
    // CoinGecko.
    dailySeriesMaxPoints: 2_600_000,
    // Pass-through market_chart (days 1 or 90) responses, by point count.
    chartCacheMaxPoints: 200_000,
    notFoundCacheMs: 10 * 60 * 1000,
    // After a failed supported_vs_currencies refresh the last good (or
    // static) list is served this long before CoinGecko is asked again.
    supportedVsRetryMs: 5 * 60 * 1000,
    defaultCooldownMs: 60 * 1000,
    maxCooldownMs: 60 * 60 * 1000,
    maxIds: 10,
    maxVsCurrencies: 60,
    // Coins CoinGecko stopped tracking. Their history up to the day before
    // `since` (UTC date) still comes from CoinGecko; from `since` on, and for
    // current and intraday prices, from CoinPaprika's USD quote converted
    // through Bitcoin's price. groestlcoin: CoinGecko's last weeks miss 17
    // days that CoinPaprika has, so the cut-over is before them.
    fallbacks: {
      groestlcoin: { coinpaprikaId: 'grs-groestlcoin', since: '2026-07-20' },
      // CoinGecko's price froze at $0.2338 on 2026-07-27 (13:25 UTC); the
      // 07-27 point is its last, so CoinPaprika (live) takes over on that day.
      'bitcoin-gold': { coinpaprikaId: 'btg-bitcoin-gold', since: '2026-07-27' },
      // CoinGecko's komodo series drifted from the market (1-5x XT, the only
      // exchange with volume) from 2026-08-02 and stopped on 2026-11-04, so
      // its 1-day chart is empty. CoinPaprika tracks XT.
      komodo: { coinpaprikaId: 'kmd-komodo', since: '2026-08-02' },
    } as Record<string, { coinpaprikaId: string; since: string }>,
  },
  coinPaprikaUrl: 'https://api.coinpaprika.com/v1/',
  // Zecnero (ZMR) is on no aggregator yet; its only market we price from is
  // NoirTrade's ZMR/USDT (public tickers, no key). See services/zecnero.ts.
  noirTradeUrl: 'https://noirtrade.com/api/v1/',
  // serviceRefresher reads the ZMR quote once at the start of each cycle (about
  // 30 s plus fetch time) and hands it to v1 rates, v1 markets and v2 rates,
  // so all three price ZMR from the same ticker. Tickers are fetched at most
  // this often; a cycle that reuses the cached response is not a new fetch.
  noirTradeCacheMs: 60 * 1000,
  // One try, no retries, and a total bound on the request (not just an idle
  // timer): an outage or a trickling upstream costs a cycle at most this long.
  noirTradeTimeoutMs: 5 * 1000,
  // How long the last accepted ZMR price is served after NoirTrade stops
  // giving a usable one (outage, junk print, no trade in 24 h). A thin new
  // market can go quiet for a while, but a stale price must not outlive a day.
  zmrLastGoodMaxAgeMs: 24 * 60 * 60 * 1000,
  // Guards for ZMR's single thin market (see rejectReason in
  // services/zecnero.ts). Prices are in USDT, taken as ~USD.
  // These catch junk data and upstream bugs, not a determined manipulator,
  // whose own orders and trades pass them; the anchor below slows that.
  // At least this much USDT traded in 24 h, so a dead market's old last
  // price is not served.
  zmrMinVolumeUsdt: 250,
  // Widest accepted spread, as (ask - bid) / mid.
  zmrMaxSpreadRatio: 0.3,
  // Absolute sanity bounds: the price must be > min and < max.
  zmrMinPriceUsdt: 0,
  zmrMaxPriceUsdt: 100,
  // Anchor: the median of the last this-many accepted prices. A fetch that
  // gave nothing usable (rejected ticker, outage, held-back jump) adds nothing.
  zmrAnchorSamples: 30,
  // A price more than this ratio away from the anchor is held back (the last
  // accepted one is served) until zmrJumpConfirmRuns of the last
  // 2 * zmrJumpConfirmRuns - 1 fetches (15 of 29, ~15 min at one fetch a
  // minute) held back a price within zmrJumpConfirmRatio of it. The
  // confirming run then replaces the anchor samples.
  zmrMaxJumpRatio: 0.5,
  zmrJumpConfirmRatio: 0.1,
  zmrJumpConfirmRuns: 15,
  // With nothing accepted yet (after a start, or once the last accepted price
  // expired), this many consistent fetches (of the last 2 * zmrColdStartRuns - 1)
  // before the first price is served.
  zmrColdStartRuns: 5,
  // ZMR price history for its 24 h and 7 d change (see services/zmrHistory.ts).
  // A local SQLite file, gitignored, one per server. The default sits in the
  // checkout's data/ dir, which `git pull` deploys leave alone; keep it (and
  // its -wal/-shm files) across deploys. RATES_HISTORY_DB overrides it.
  ratesHistoryDbFile: process.env.RATES_HISTORY_DB || path.join(__dirname, '..', 'data', 'rates-history.sqlite'),
  // One accepted price is stored per this period, and NoirTrade trades are
  // bucketed into periods this long when prefilling.
  zmrHistorySampleMs: 10 * 60 * 1000,
  // Samples older than this are pruned (7 d change plus a day of slack).
  zmrHistoryMaxAgeMs: 8 * 24 * 60 * 60 * 1000,
  // The reference price for a change is the sample closest to 24 h (7 d) ago,
  // and only within this distance of it; otherwise that change is not given.
  zmrChange24hToleranceMs: 60 * 60 * 1000,
  zmrChange7dToleranceMs: 3 * 60 * 60 * 1000,
  // After a restart, the anchor starts from our own samples this recent, so
  // ZMR is served on the first in-band fetch instead of after a cold start.
  zmrWarmStartMaxAgeMs: 30 * 60 * 1000,
  // The history is prefilled from NoirTrade's trades while it has a gap of
  // more than this in the last 24 h or does not reach back 24 h.
  zmrHistoryMaxGapMs: 60 * 60 * 1000,
  // historical_trades is fetched at most this often (success or failure).
  noirTradeTradesCacheMs: 30 * 60 * 1000,
};

export default config;
