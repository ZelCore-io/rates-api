import config from '../../config';
import * as log from '../lib/log';
import { NoirTrade } from './providers/noirTrade';
import type { NoirTradeTicker } from './providers/noirTrade';
import type { CryptoPrice, ICurrencyData } from '../types';
import {
  maybePrefill, openZmrHistory, recordZmrSample, warmStart, zmrChanges,
} from './zmrHistory';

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
/** The last `config.zmrAnchorSamples` accepted prices, oldest first. Only
 * accepted prices: a fetch that gave nothing usable adds nothing. */
let history: number[] = [];
/** One entry per recent fetch, newest last, at most
 * `2 * config.zmrJumpConfirmRuns - 1`: the price held back on that fetch
 * (cold start, a jump off the anchor, or the book mid of a ticker whose last
 * price is far from the book), or `null` when it held nothing back
 * (accepted, rejected or an outage). */
let recent: (number | null)[] = [];
/** The tickers array (or error) last evaluated, so the refreshers of one cycle,
 * which share one cached fetch, count as one fetch for the guards. */
let lastSeen: unknown = null;
/** When the anchor samples came from the stored history at startup (see
 * `startZmrHistory`): the newest stored sample's time. */
let warmAt: number | null = null;

// eslint-disable-next-line no-underscore-dangle, @typescript-eslint/naming-convention
export function _clearZmrForTests(): void {
  lastGood = null;
  freshLastRun = false;
  history = [];
  recent = [];
  lastSeen = null;
  warmAt = null;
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

/** Notes what one fetch held back (`null`: nothing) for the confirmation count. */
function note(held: number | null): void {
  recent.push(held);
  recent = recent.slice(-(2 * config.zmrJumpConfirmRuns - 1));
}

/**
 * The slow reference a fresh price is judged against: the median of the last
 * `config.zmrAnchorSamples` accepted prices, or `null` on a cold start
 * (nothing accepted, or the last accepted price expired). Each accepted price
 * is one sample, so moving the anchor takes over half the samples: a run of
 * +49% hops can't ratchet it, and fetches that give nothing usable (rejected
 * tickers, outages, held-back jumps) leave it where it is.
 */
function anchor(): number | null {
  if (!history.length) return null;
  const warm = warmAt !== null && Date.now() - warmAt <= config.zmrWarmStartMaxAgeMs;
  return lastGood || warm ? median(history) : null;
}

/**
 * Starts the anchor from a price we accepted before a restart, `at` ms
 * epoch, padded to `config.zmrAnchorSamples` like a confirmed cold start. It
 * counts only while `at` is under `config.zmrWarmStartMaxAgeMs` old; the
 * first fetch in band of it is then served at once, and every other guard
 * applies as before.
 */
export function warmZmrAnchor(price: number, at: number): void {
  if (lastGood || !(price > config.zmrMinPriceUsdt && price < config.zmrMaxPriceUsdt)) return;
  history = Array<number>(config.zmrAnchorSamples).fill(price);
  warmAt = at;
}

/**
 * Opens the ZMR price history (see services/zmrHistory.ts), warms the anchor
 * from it when its last samples are recent, and starts a prefill from
 * NoirTrade's trades when it has gaps. Call once at startup. Never throws.
 *
 * @param file - The SQLite file; `config.ratesHistoryDbFile` by default.
 */
export function startZmrHistory(file?: string, now: number = Date.now()): void {
  openZmrHistory(file, now);
  const warm = warmStart(now);
  if (warm) {
    warmZmrAnchor(warm.price, warm.at);
    log.info(`ZMR anchor warmed from stored history: ${warm.price}`);
  }
  maybePrefill(now);
}

/**
 * True when a fresh price can be served now. A price within
 * `config.zmrMaxJumpRatio` of the anchor is, and joins the anchor samples.
 * Any other price (or any price on a cold start) is held back until it is
 * confirmed: `need` of the last `2 * need - 1` fetches (a majority) held back
 * a price within `config.zmrJumpConfirmRatio` of it, where `need` is
 * `config.zmrJumpConfirmRuns` (`config.zmrColdStartRuns` on a cold start).
 * Fetches in between (accepted, rejected, outages, other prices) don't restart
 * the count, so a single print can't hold a level off; but no level is
 * confirmed without a majority of the recent fetches. The confirming run
 * replaces the anchor samples, so the new level is in band from then on. On a
 * cold start the run is padded to `config.zmrAnchorSamples` with its median,
 * so the next move costs as much as from a full set of samples.
 *
 * @param direct - false for a book mid (see `bookMid`): it is always held
 * back and only ever served through a confirmation, never at once.
 */
function accept(price: number, direct = true): boolean {
  const ref = anchor();
  if (direct && ref !== null && Math.abs(price / ref - 1) <= config.zmrMaxJumpRatio) {
    note(null);
    history.push(price);
    history = history.slice(-config.zmrAnchorSamples);
    return true;
  }
  note(price);
  const need = ref === null ? config.zmrColdStartRuns : config.zmrJumpConfirmRuns;
  const run = recent.slice(-(2 * need - 1)).filter(
    (p): p is number => p !== null && Math.abs(p / price - 1) <= config.zmrJumpConfirmRatio,
  );
  if (run.length < need) {
    log.error(`NoirTrade ${ZMR_PAIR} not used yet: ${price} vs anchor ${ref ?? 'none (cold start)'}`
      + ` (${run.length}/${need} of the last ${2 * need - 1} fetches)`);
    return false;
  }
  history = ref === null
    ? [...Array<number>(Math.max(0, config.zmrAnchorSamples - run.length)).fill(median(run)), ...run]
    : run;
  recent = [];
  return true;
}

/**
 * The book mid of a ticker rejected only because its last price is far from
 * the book, when that book is otherwise sane (two-sided, not crossed, spread
 * within `config.zmrMaxSpreadRatio`, enough volume: `rejectReason` checks all
 * of that first) and the mid is within the absolute bounds; `null` otherwise.
 *
 * After a pump, the last trade can stay at the pump print while honest makers
 * re-quote far below it. The mid lets that honest book alone count toward
 * confirming its level, so the pump does not outlive the attacker until
 * someone trades. It is never served at once (see `accept`): whoever controls
 * the top of the book already sets the served price with bid = ask.
 */
function bookMid(t: NoirTradeTicker, reason: string): number | null {
  if (reason !== 'last price far from book') return null;
  const mid = (num(t.bid) + num(t.ask)) / 2;
  return mid > config.zmrMinPriceUsdt && mid < config.zmrMaxPriceUsdt ? mid : null;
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
      note(null);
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
  // Fill history gaps from NoirTrade's trades, in the background.
  maybePrefill(now);
  try {
    const t = (tickers as unknown[]).find(
      (x): x is NoirTradeTicker => x !== null && typeof x === 'object' && (x as NoirTradeTicker).ticker_id === ZMR_PAIR,
    );
    const reason = rejectReason(t);
    const mid = reason && t ? bookMid(t, reason) : null;
    if (mid !== null && t) {
      log.error(`NoirTrade ${ZMR_PAIR} last price not used: ${reason}; counting the book mid ${mid}`);
      if (accept(mid, false)) {
        lastGood = { at: now, quote: { ...toQuote(t), price: mid } };
        freshLastRun = true;
      }
    } else if (reason || !t) {
      note(null);
      log.error(`NoirTrade ${ZMR_PAIR} not used: ${reason}`);
    } else {
      const quote = toQuote(t);
      if (accept(quote.price)) {
        lastGood = { at: now, quote };
        freshLastRun = true;
      }
    }
  } catch (e) {
    note(null);
    log.error('NoirTrade error');
    log.error(e);
  }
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
  // The ticker has no change fields: they come from our own price history.
  // Only a fresh price joins it; a last-known-good one would flatten it.
  const { change24h, change7d } = zmrChanges(usd);
  if (!isZmrDegraded()) recordZmrSample(usd, usd / bitcoinUsd, Date.now(), quote.price);
  // `rank` is left out, as on the bStock rows: rank 0 would sort first.
  // `change7d` is left out until 7 days of history exist.
  return {
    id: ZMR_ID,
    provider: 'coingecko',
    rates: { btc: usd / bitcoinUsd, usd },
    supply: 0,
    volume: quote.volume * usdt,
    change24h,
    ...(change7d !== undefined ? { change7d } : {}),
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
  const usdt = usdPerUsdt(tetherUsd);
  // Same changes as the /v2/rates row (see zmrRow); read-only here.
  const { change24h, change7d } = zmrChanges(quote.price * usdt);
  return {
    supply: 0, volume: quote.volume * usdt, change: change24h, market: 0, ...(change7d !== undefined ? { change7d } : {}),
  };
}
