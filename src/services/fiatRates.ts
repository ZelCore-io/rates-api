import { ICurrencyRate } from '../types';

/**
 * Builds the `fiat` list served to wallets: how many units of each currency
 * one BTC buys. Wallets multiply these rates by each coin's BTC price, so any
 * bias here moves every price, balance and portfolio total.
 *
 * BitPay lists the most currencies (~195) but quotes BTC about 1% under market
 * in every one of them (0.65–1.0% below CoinGecko on 2026-12-02). So:
 *
 * - codes CoinGecko's `exchange_rates` lists take CoinGecko's value;
 * - the rest take BitPay's rate times a factor anchoring BitPay to
 *   CoinGecko's BTC/USD;
 * - without any CoinGecko price, BitPay is served unchanged.
 *
 * BitPay's codes, order and names are kept as they are: the refresher merges
 * this list into the served payload by position.
 */

export type FiatRatesSource = 'coingecko' | 'bitpay-rescaled' | 'bitpay';

export interface FiatRatesResult {
  fiat: ICurrencyRate[];
  source: FiatRatesSource;
}

/** A factor outside this band means a bad quote, not a BitPay spread. */
const FACTOR_MIN = 0.95;
const FACTOR_MAX = 1.05;
/** Largest gap allowed between a CoinGecko rate and rescaled BitPay's. */
const MAX_CODE_DEVIATION = 0.05;

const isPositive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * @param bitpay - BitPay's list (units per BTC), possibly empty.
 * @param coingeckoRates - CoinGecko `exchange_rates` as `{lowercase code: units per BTC}`, or `null` when it failed.
 * @param coingeckoBtcUsd - CoinGecko's Bitcoin USD price from the markets rows, or `null`; used when `coingeckoRates` has no USD.
 * @returns The list to serve and which source priced it.
 */
export function buildFiatRates(
  bitpay: ICurrencyRate[],
  coingeckoRates: Record<string, number> | null,
  coingeckoBtcUsd: number | null,
): FiatRatesResult {
  const cgUsd = coingeckoRates?.usd;
  const anchor = isPositive(cgUsd) ? cgUsd : coingeckoBtcUsd;
  const bitpayUsd = bitpay.find((r) => r.code === 'USD')?.rate;

  let factor = 1;
  let source: FiatRatesSource = 'bitpay';
  if (isPositive(anchor) && isPositive(bitpayUsd)) {
    const candidate = anchor / bitpayUsd;
    if (candidate >= FACTOR_MIN && candidate <= FACTOR_MAX) {
      factor = candidate;
      source = coingeckoRates ? 'coingecko' : 'bitpay-rescaled';
    }
  }

  const fiat = bitpay.map((row) => {
    if (row.code === 'BTC') return { ...row };
    const rescaled = row.rate * factor;
    const cg = coingeckoRates?.[row.code.toLowerCase()];
    const rate = isPositive(cg) && Math.abs(cg / rescaled - 1) <= MAX_CODE_DEVIATION ? cg : rescaled;
    return { ...row, rate };
  });

  return { fiat, source };
}
