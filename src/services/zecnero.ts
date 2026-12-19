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
/** A price held back by the jump guard, and how many fetches in a row gave it. */
let pending: { price: number; runs: number } | null = null;
/** The tickers array (or error) last evaluated, so the refreshers of one cycle,
 * which share one cached fetch, count as one fetch for the jump guard. */
let lastSeen: unknown = null;

// eslint-disable-next-line no-underscore-dangle, @typescript-eslint/naming-convention
export function _clearZmrForTests(): void {
  lastGood = null;
  freshLastRun = false;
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

const median3 = (a: number, b: number, c: number): number => [a, b, c].sort((x, y) => x - y)[1];

/**
 * Why a ticker can't be used as a fresh price, or `null` when it can. The
 * one thin market is ZMR's only source, so each guard closes a way for one
 * actor (or an upstream bug) to set the price:
 *
 * - no finite, positive last price (unlisted, halted, junk);
 * - under `config.zmrMinVolumeUsdt` traded in 24 h: the last price is old
 *   (the ticker has no timestamp to say how old) or a few cheap self-trades
 *   could set it;
 * - an empty or crossed side of the book: nothing to check the price against;
 * - a spread over `config.zmrMaxSpreadRatio` of mid: whoever controls a wide
 *   book controls any band derived from it;
 * - a last price more than 2x away from the bid/ask (a junk print);
 * - a last price outside the ticker's own 24 h low/high, when given;
 * - a served price (median of last, bid, ask) outside the absolute bounds
 *   `config.zmrMinPriceUsdt`/`zmrMaxPriceUsdt` (e.g. a 1e12 API bug).
 *
 * The jump guard against the last accepted price is in `getZmrQuote`.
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
  const price = median3(last, bid, ask);
  if (!(price > config.zmrMinPriceUsdt && price < config.zmrMaxPriceUsdt)) return 'price out of bounds';
  return null;
}

/** The quote of a ticker `rejectReason` passed. */
function toQuote(t: NoirTradeTicker): ZmrQuote {
  return {
    price: median3(num(t.last_price), num(t.bid), num(t.ask)),
    volume: num(t.target_volume),
    high: num(t.high) || 0,
    low: num(t.low) || 0,
  };
}

/** Drops the last accepted quote once it is older than `config.zmrLastGoodMaxAgeMs`. */
function expireLastGood(): void {
  if (lastGood && Date.now() - lastGood.at > config.zmrLastGoodMaxAgeMs) lastGood = null;
}

/**
 * True when a candidate price must be held back: it is more than
 * `config.zmrMaxJumpRatio` away from the last accepted price and has not yet
 * persisted, within `config.zmrJumpConfirmRatio` of where it first appeared,
 * for `config.zmrJumpConfirmRuns` consecutive fetches.
 */
function holdBackJump(price: number): boolean {
  if (!lastGood || Math.abs(price / lastGood.quote.price - 1) <= config.zmrMaxJumpRatio) {
    pending = null;
    return false;
  }
  if (pending && Math.abs(price / pending.price - 1) <= config.zmrJumpConfirmRatio) {
    pending.runs += 1;
  } else {
    pending = { price, runs: 1 };
  }
  if (pending.runs >= config.zmrJumpConfirmRuns) {
    pending = null;
    return false;
  }
  return true;
}

/**
 * The ZMR/USDT quote to serve this cycle: a fresh one when NoirTrade gives a
 * usable ticker, otherwise the last accepted one while it is younger than
 * `config.zmrLastGoodMaxAgeMs`, otherwise `null`. A fresh price that jumps
 * too far from the last accepted one is held back (see `holdBackJump`) and
 * the last accepted one is served meanwhile. Never throws.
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
      log.error('NoirTrade error');
      log.error(e);
    }
    return lastGood?.quote ?? null;
  }
  // The refreshers of one cycle share one cached response: judge it once.
  if (tickers === lastSeen) return lastGood?.quote ?? null;
  lastSeen = tickers;
  freshLastRun = false;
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
      if (holdBackJump(quote.price)) {
        log.error(`NoirTrade ${ZMR_PAIR} not used yet: ${quote.price} is too far from ${lastGood?.quote.price}`
          + ` (${pending?.runs}/${config.zmrJumpConfirmRuns})`);
      } else {
        lastGood = { at: Date.now(), quote };
        freshLastRun = true;
      }
    }
  } catch (e) {
    pending = null;
    log.error('NoirTrade error');
    log.error(e);
  }
  return lastGood?.quote ?? null;
}

/**
 * True when the last NoirTrade fetch priced nothing fresh (outage, junk,
 * stale or held-back ticker), so callers can raise `errors.noirtrade` even
 * while a last-known-good price is still being served.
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
