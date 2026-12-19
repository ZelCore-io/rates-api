import config from '../../config';
import * as log from '../lib/log';
import { NoirTrade } from './providers/noirTrade';
import type { NoirTradeTicker } from './providers/noirTrade';
import type { CryptoPrice, ICurrencyData } from '../types';

/**
 * Zecnero (ZMR) pricing from NoirTrade's ZMR/USDT market.
 *
 * ZMR is on no aggregator yet, and this one thin market is its only price
 * source (KpowBIT is not used; Solana/Bitget "ZMR" tokens are unrelated
 * assets). NoirTrade's own BTC/USDT book is just as thin and trades far off
 * the market, so the BTC leg always comes from CoinGecko's rows, never
 * NoirTrade's.
 *
 * The /v2/rates row is `{ provider: 'coingecko', id: 'zecnero' }`: like the
 * bStocks rows, the wallet looks prices up as `coingecko-${coingeckoID}` from
 * coininfo.json, and ZelCore's coininfo gives zecnero `coingeckoID:
 * "zecnero"`. That pairing is a cross-repo contract.
 */
export const ZMR_ID = 'zecnero';
export const ZMR_SYMBOL = 'ZMR';
const ZMR_PAIR = 'ZMR_USDT';

/** The parts of the ZMR/USDT ticker this service serves, as numbers, in USDT. */
export interface ZmrQuote {
  /** The price served: the median of last, bid and ask. */
  price: number;
  /** 24 h volume in USDT. */
  volume: number;
  high: number;
  low: number;
}

let lastGood: { quote: ZmrQuote; at: number } | null = null;
let freshLastRun = false;
/** One price per fetch while a quote is served (the accepted price, or the
 * last accepted one when the fetch gave nothing usable): the anchor window. */
let history: { price: number; at: number }[] = [];
/** A price held back (cold start or a jump off the anchor): the first price
 * of the run and every fetch that has repeated it so far. */
let pending: { first: number; seen: { price: number; at: number }[] } | null = null;
/** The tickers array (or error) last evaluated, so the refreshers of one cycle,
 * which share one cached fetch, count as one fetch for the guards. */
let lastSeen: unknown = null;

// eslint-disable-next-line no-underscore-dangle, @typescript-eslint/naming-convention
export function _clearZmrForTests(): void {
  lastGood = null;
  freshLastRun = false;
  history = [];
  pending = null;
  lastSeen = null;
}

/** A finite number from a decimal string or a number; NaN for anything else
 * (`true`, `[5]`, `null`...), which `Number()` alone would turn into numbers. */
const num = (v: unknown): number => {
  if (typeof v !== 'string' && typeof v !== 'number') return NaN;
  if (typeof v === 'string' && v.trim() === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * Why a ticker can't be used as a fresh price, or `null` when it can. These
 * checks catch junk data and upstream bugs; they do not stop someone who
 * controls the top of this thin book (their own orders and trades satisfy
 * every one of them). Manipulation is slowed by the anchor in `getZmrQuote`.
 *
 * - no finite, positive last price (unlisted, halted, junk);
 * - under `config.zmrMinVolumeUsdt` traded in 24 h: a dead market whose last
 *   price may be old (the ticker has no timestamp to say how old);
 * - an empty or crossed side of the book;
 * - a spread over `config.zmrMaxSpreadRatio` of mid: no usable price band;
 * - a last price more than 2x away from the bid/ask (a junk print);
 * - a last price outside the ticker's own 24 h low/high. A missing, empty or
 *   `"0"` high/low means "not given" and skips that side of the check;
 * - a served price (median of last, bid, ask) outside the absolute bounds
 *   `config.zmrMinPriceUsdt`/`zmrMaxPriceUsdt` (e.g. a 1e12 API bug).
 */
export function rejectReason(t: NoirTradeTicker | undefined): string | null {
  if (!t) return 'missing';
  const last = num(t.last_price);
  if (!(last > 0)) return 'no last price';
  if (!(num(t.target_volume) >= config.zmrMinVolumeUsdt)) return 'too little volume in 24h';
  const bid = num(t.bid);
  const ask = num(t.ask);
  if (!(bid > 0) || !(ask > 0)) return 'one-sided book';
  if (ask < bid) return 'crossed book';
  if ((ask - bid) / ((ask + bid) / 2) > config.zmrMaxSpreadRatio) return 'spread too wide';
  if (last < bid / 2 || last > ask * 2) return 'last price far from book';
  const given = (v: unknown) => v !== undefined && v !== null && v !== '';
  const high = num(t.high);
  const low = num(t.low);
  if ((given(t.high) && Number.isNaN(high)) || (given(t.low) && Number.isNaN(low))) return 'malformed 24h range';
  if ((high > 0 && last > high) || (low > 0 && last < low)) return 'last price outside 24h range';
  const price = median([last, bid, ask]);
  if (!(price > config.zmrMinPriceUsdt && price < config.zmrMaxPriceUsdt)) return 'price out of bounds';
  return null;
}

/** The quote of a ticker `rejectReason` passed. */
function toQuote(t: NoirTradeTicker): ZmrQuote {
  return {
    price: median([num(t.last_price), num(t.bid), num(t.ask)]),
    volume: num(t.target_volume),
    high: num(t.high) || 0,
    low: num(t.low) || 0,
  };
}

/** Drops the last accepted quote once it is older than
 * `config.zmrLastGoodMaxAgeMs`; the next price then needs a cold start. */
function expireLastGood(): void {
  if (lastGood && Date.now() - lastGood.at > config.zmrLastGoodMaxAgeMs) {
    lastGood = null;
    history = [];
  }
}

/** The samples the anchor is taken from: those within `config.zmrAnchorWindowMs`,
 * and always the newest `config.zmrColdStartRuns`, so a gap with no fetches
 * (a stalled refresher) can't empty the window and let the next hops ratchet. */
const inWindow = (now: number) => history.filter(
  (h, i) => now - h.at <= config.zmrAnchorWindowMs || i >= history.length - config.zmrColdStartRuns,
);

/** Adds one fetch's price to the anchor window and drops what fell out of it. */
function record(price: number, at: number): void {
  history = inWindow(at);
  history.push({ price, at });
}

/**
 * The slow reference a fresh price is judged against: the median of the
 * prices served over the last `config.zmrAnchorWindowMs` (one per fetch), or
 * `null` on a cold start (nothing accepted, or the last accepted price expired).
 * Each accepted price moves it by one sample only, so a run of +49% hops can't
 * ratchet it: the price must hold for over half the window to move it.
 */
function anchor(now: number): number | null {
  if (!lastGood) return null;
  const live = inWindow(now);
  return live.length ? median(live.map((h) => h.price)) : lastGood.quote.price;
}

/**
 * True when a fresh price can be served now. A price within
 * `config.zmrMaxJumpRatio` of the anchor is. Any other price (or any price on
 * a cold start) must first persist, each fetch within `config.zmrJumpConfirmRatio`
 * of the run's first price, for `config.zmrJumpConfirmRuns` consecutive fetches
 * (`config.zmrColdStartRuns` on a cold start). A confirmed run becomes the
 * new anchor window.
 */
function accept(price: number, now: number): boolean {
  const ref = anchor(now);
  if (ref !== null && Math.abs(price / ref - 1) <= config.zmrMaxJumpRatio) {
    pending = null;
    record(price, now);
    return true;
  }
  if (pending && Math.abs(price / pending.first - 1) <= config.zmrJumpConfirmRatio) {
    pending.seen.push({ price, at: now });
  } else {
    pending = { first: price, seen: [{ price, at: now }] };
  }
  const need = ref === null ? config.zmrColdStartRuns : config.zmrJumpConfirmRuns;
  if (pending.seen.length < need) {
    log.error(`NoirTrade ${ZMR_PAIR} not used yet: ${price} vs anchor ${ref ?? 'none (cold start)'}`
      + ` (${pending.seen.length}/${need})`);
    return false;
  }
  history = pending.seen;
  pending = null;
  return true;
}

/**
 * The ZMR/USDT quote to serve this cycle: a fresh one when NoirTrade gives a
 * usable ticker that passes the anchor check (see `accept`), otherwise the
 * last accepted one while it is younger than `config.zmrLastGoodMaxAgeMs`,
 * otherwise `null`. Never throws.
 */
export async function getZmrQuote(): Promise<ZmrQuote | null> {
  expireLastGood();
  let tickers: unknown;
  try {
    tickers = await NoirTrade.getInstance().getTickers();
  } catch (e) {
    if (e !== lastSeen) {
      lastSeen = e;
      freshLastRun = false;
      pending = null;
      if (lastGood) record(lastGood.quote.price, Date.now());
      log.error('NoirTrade error');
      log.error(e);
    }
    return lastGood?.quote ?? null;
  }
  // A cycle reusing the cached response is not a new fetch: judge it once.
  if (tickers === lastSeen) return lastGood?.quote ?? null;
  lastSeen = tickers;
  freshLastRun = false;
  const now = Date.now();
  try {
    const t = (tickers as unknown[]).find(
      (x): x is NoirTradeTicker => x !== null && typeof x === 'object' && (x as NoirTradeTicker).ticker_id === ZMR_PAIR,
    );
    const reason = rejectReason(t);
    if (reason || !t) {
      pending = null;
      log.error(`NoirTrade ${ZMR_PAIR} not used: ${reason}`);
    } else {
      const quote = toQuote(t);
      if (accept(quote.price, now)) {
        lastGood = { at: now, quote };
        freshLastRun = true;
      }
    }
  } catch (e) {
    pending = null;
    log.error('NoirTrade error');
    log.error(e);
  }
  // Nothing fresh: the price still served holds the anchor where it is.
  if (!freshLastRun && lastGood) record(lastGood.quote.price, now);
  return lastGood?.quote ?? null;
}

/**
 * True when the last NoirTrade fetch priced nothing fresh (outage, junk,
 * stale or held-back ticker, cold start), so callers can raise
 * `errors.noirtrade` even while a last-known-good price is still being served.
 */
export function isZmrDegraded(): boolean {
  return !freshLastRun;
}

/**
 * True while there is a ZMR quote to serve (fresh, or last-known-good not yet
 * expired). When false, the refresher drops ZMR from the stored rates so v1
 * and v2 clients stop seeing the last value.
 */
export function hasZmrQuote(): boolean {
  expireLastGood();
  return lastGood !== null;
}

/** CoinGecko's Tether USD price, or 1 when it is missing. Both /markets and
 * /v2/rates convert USDT figures to USD with it. */
const usdPerUsdt = (tetherUsd: number | undefined): number => (tetherUsd && tetherUsd > 0 ? tetherUsd : 1);

/**
 * The /v2/rates row for ZMR, or `null` without a quote or a Bitcoin price.
 *
 * @param quote - From `getZmrQuote()`.
 * @param bitcoinUsd - CoinGecko's Bitcoin USD price.
 * @param tetherUsd - CoinGecko's Tether USD price; 1 when missing.
 */
export function zmrRow(quote: ZmrQuote | null, bitcoinUsd: number | undefined, tetherUsd: number | undefined): CryptoPrice | null {
  if (!quote || !bitcoinUsd || !(bitcoinUsd > 0)) return null;
  const usdt = usdPerUsdt(tetherUsd);
  const usd = quote.price * usdt;
  // `rank` is left out, as on the bStock rows: rank 0 would sort first.
  // The ticker has no 24 h change, so change24h stays 0.
  return {
    id: ZMR_ID,
    provider: 'coingecko',
    rates: { btc: usd / bitcoinUsd, usd },
    supply: 0,
    volume: quote.volume * usdt,
    change24h: 0,
    market: 0,
    total_supply: 0,
  };
}

/**
 * The v1 /markets entry for ZMR (USD figures), or `null` without a quote.
 *
 * @param quote - From `getZmrQuote()`.
 * @param tetherUsd - CoinGecko's Tether USD price; 1 when missing.
 */
export function zmrMarket(quote: ZmrQuote | null, tetherUsd: number | undefined): ICurrencyData | null {
  if (!quote) return null;
  return {
    supply: 0, volume: quote.volume * usdPerUsdt(tetherUsd), change: 0, market: 0,
  };
}
