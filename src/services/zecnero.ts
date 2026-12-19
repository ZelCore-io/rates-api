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
  last: number;
  /** 24 h volume in USDT. */
  volume: number;
  high: number;
  low: number;
}

let lastGood: { quote: ZmrQuote; at: number } | null = null;
let freshLastRun = false;

// eslint-disable-next-line no-underscore-dangle, @typescript-eslint/naming-convention
export function _clearZmrForTests(): void {
  lastGood = null;
  freshLastRun = false;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

/**
 * Why a ticker can't be used as a fresh price, or `null` when it can.
 *
 * - no finite, positive last price (unlisted, halted, junk);
 * - under `config.zmrMinVolumeUsdt` traded in 24 h: the last price is old
 *   (the ticker has no timestamp to say how old) or one dust trade could
 *   set it;
 * - an empty side of the book: nothing to check the last price against;
 * - a last price more than 2x away from the bid/ask (a junk print).
 */
export function rejectReason(t: NoirTradeTicker | undefined): string | null {
  if (!t) return 'missing';
  const last = num(t.last_price);
  if (!(last > 0)) return 'no last price';
  if (!(num(t.target_volume) >= config.zmrMinVolumeUsdt)) return 'too little volume in 24h';
  const bid = num(t.bid);
  const ask = num(t.ask);
  if (!(bid > 0) || !(ask > 0)) return 'one-sided book';
  if (last < bid / 2 || last > ask * 2) return 'last price far from book';
  return null;
}

/**
 * The ZMR/USDT quote to serve this cycle: a fresh one when NoirTrade gives a
 * usable ticker, otherwise the last accepted one while it is younger than
 * `config.zmrLastGoodMaxAgeMs`, otherwise `null`. Never throws.
 */
export async function getZmrQuote(): Promise<ZmrQuote | null> {
  freshLastRun = false;
  try {
    const tickers = await NoirTrade.getInstance().getTickers();
    const t = tickers.find((x) => x.ticker_id === ZMR_PAIR);
    const reason = rejectReason(t);
    if (reason || !t) {
      log.error(`NoirTrade ${ZMR_PAIR} not used: ${reason}`);
    } else {
      lastGood = {
        at: Date.now(),
        quote: {
          last: num(t.last_price),
          volume: num(t.target_volume),
          high: num(t.high) || 0,
          low: num(t.low) || 0,
        },
      };
      freshLastRun = true;
    }
  } catch (e) {
    log.error('NoirTrade error');
    log.error(e);
  }
  if (lastGood && Date.now() - lastGood.at > config.zmrLastGoodMaxAgeMs) lastGood = null;
  return lastGood?.quote ?? null;
}

/**
 * True when the last `getZmrQuote()` priced nothing fresh (outage, junk or
 * stale ticker), so callers can raise `errors.noirtrade` even while a
 * last-known-good price is still being served.
 */
export function isZmrDegraded(): boolean {
  return !freshLastRun;
}

/**
 * The /v2/rates row for ZMR, or `null` without a quote or a Bitcoin price.
 *
 * @param quote - From `getZmrQuote()`.
 * @param bitcoinUsd - CoinGecko's Bitcoin USD price.
 * @param tetherUsd - CoinGecko's Tether USD price; 1 when missing.
 */
export function zmrRow(quote: ZmrQuote | null, bitcoinUsd: number | undefined, tetherUsd: number | undefined): CryptoPrice | null {
  if (!quote || !bitcoinUsd || !(bitcoinUsd > 0)) return null;
  const usdt = tetherUsd && tetherUsd > 0 ? tetherUsd : 1;
  const usd = quote.last * usdt;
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
 */
export function zmrMarket(quote: ZmrQuote | null): ICurrencyData | null {
  if (!quote) return null;
  return {
    supply: 0, volume: quote.volume, change: 0, market: 0,
  };
}
