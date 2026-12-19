import { coinAggregatorIDs } from './coinAggregatorIDs';
import * as log from '../lib/log';
import { CoinGecko, BitPay, CryptoCompare, LiveCoinWatch } from './providers';
import { getBstockPrices, isBstocksDegraded, getLastGoodBstockPrices } from './bstocks';
import { getFallbackUsdPrices } from './blockbookMirror';
import { getZmrQuote, isZmrDegraded, zmrRow } from './zecnero';
import type { ZmrQuote } from './zecnero';
import { buildFiatRates } from './fiatRates';
import { PricesResponse, CryptoPrice, ICurrencyRate } from '../types';

/**
 * Resolves after `ms` milliseconds, ignoring the value it's chained onto.
 * Used to bound the bStocks fetch below: a total Binance outage can otherwise
 * cost a single refresh cycle up to ~92s (the AxiosWrapper retry budget spent
 * across `getTokenisedAssets`, `getTradingSymbols`, and both ticker windows),
 * which would stall the refresh of all 364 non-bStock assets behind it.
 *
 * `Promise.race` never cancels the losing branch, so on the normal/healthy
 * path (`getBstockPrices()` wins well under 10s) this timer is still live in
 * the background for whatever remains of the 10s -- `.unref()` keeps it from
 * holding the process open for that tail, since nothing depends on it firing.
 *
 * @param ms - Milliseconds to wait.
 */
function timeout(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref(); });
}

/**
 * CryptoCompare IDs that wallet coininfo.json still points at, mapped to the
 * provider row that now prices the same coin. TENT covers both gemlink and
 * snowgem, which share it.
 */
export const cryptoCompareAliases: Record<string, { provider: string, id: string }> = {
  QSP: { provider: 'livecoinwatch', id: 'QSP' },
  TENT: { provider: 'coingecko', id: 'gemlink' },
};

/**
 * Fetches and aggregates cryptocurrency prices and fiat rates from multiple providers.
 *
 * This function retrieves fiat rates from CoinGecko (BitPay as fallback, see `buildFiatRates`)
 * and cryptocurrency prices from CoinGecko, CryptoCompare, and LiveCoinWatch. It handles errors from each provider and compiles the data
 * into a unified `PricesResponse` object.
 *
 * @async
 * @param zmrQuote - This cycle's ZMR quote from `getZmrQuote()` (serviceRefresher
 *   reads it once per cycle); fetched here when omitted.
 * @returns {Promise<PricesResponse>} An object containing crypto prices, fiat rates, and any errors encountered.
 *
 * @example
 * ```typescript
 * import zelcoreRatesV2 from './zelcoreRatesV2';
 *
 * async function fetchPrices() {
 *   const prices = await zelcoreRatesV2.getAll();
 *   console.log('Prices:', prices);
 * }
 *
 * fetchPrices();
 * ```
 */
export async function getAll(zmrQuote?: ZmrQuote | null): Promise<PricesResponse> {
  const processed: CryptoPrice[] = [];
  const fiat: ICurrencyRate[] = [];
  const errors: Record<string, any> = {};
  let bitpayRates: ICurrencyRate[] = [];

  // Fetch fiat rates from BitPay
  try {
    const rates = await BitPay.getInstance().getFiatRates();
    if (!rates[1]?.code) {
      throw new Error('BitPay did not return expected data');
    }
    bitpayRates = rates;
  } catch (e) {
    log.error('BitPay error');
    log.error(e);
    errors.bitpay = true;
  }

  // Fetch cryptocurrency prices from CoinGecko
  try {
    const coingecko = await CoinGecko.getInstance().getExchangeRates(coinAggregatorIDs.coingecko);
    const coingeckoUsd = await CoinGecko.getInstance().getExchangeRates(coinAggregatorIDs.coingecko, 'usd');
    processed.push(...coingeckoUsd.map((coin) => {
      const btcRate = coingecko.find((c) => c.id === coin.id)?.current_price || 0;
      const usdRate = coin.current_price;
      return {
        id: coin.id,
        provider: 'coingecko',
        rates: {
          btc: btcRate,
          usd: usdRate,
        },
        supply: coin.circulating_supply,
        volume: coin.total_volume,
        change24h: coin.price_change_percentage_24h,
        market: coin.market_cap,
        rank: coin.market_cap_rank,
        total_supply: coin.total_supply,
        change7d: coin.price_change_percentage_7d_in_currency,
      };
    }));
  } catch (e) {
    log.error('CoinGecko error');
    log.error(e);
    errors.coingecko = true;
  }

  // Coins CoinGecko stopped tracking or misprices (the explorers' fallback
  // coins, config.blockbookMirror.fallbacks). Wallets look them up by
  // coingeckoID, so their coingecko row is priced from CoinPaprika, its BTC
  // rate crossed through CoinGecko's Bitcoin price; a coin CoinGecko dropped
  // gets a row again. Without a Bitcoin row or a CoinPaprika price the row
  // stays as CoinGecko gave it.
  const bitcoinUsd = processed.find((c) => c.provider === 'coingecko' && c.id === 'bitcoin')?.rates.usd;
  if (bitcoinUsd) {
    const fallbackPrices = await getFallbackUsdPrices();
    Object.entries(fallbackPrices).forEach(([id, usd]) => {
      const rates = { btc: usd / bitcoinUsd, usd };
      const row = processed.find((c) => c.provider === 'coingecko' && c.id === id);
      if (row) {
        row.rates = rates;
        row.market = row.supply ? row.supply * usd : 0;
      } else {
        processed.push({
          id, provider: 'coingecko', rates, supply: 0, volume: 0, change24h: 0, market: 0,
        });
      }
    });
  }

  // Fiat rates: CoinGecko's exchange_rates where it lists the code, BitPay
  // (which quotes BTC ~1% under market) anchored to CoinGecko's BTC/USD for
  // the rest, raw BitPay when CoinGecko has no price at all.
  let cgFiatRates: Record<string, number> | null = null;
  try {
    cgFiatRates = await CoinGecko.getInstance().getBtcExchangeRates();
  } catch (e) {
    log.error('CoinGecko exchange_rates error');
    log.error(e);
  }
  const fiatRates = buildFiatRates(bitpayRates, cgFiatRates, bitcoinUsd ?? null);
  fiat.push(...fiatRates.fiat);
  if (fiatRates.source !== 'coingecko' && bitpayRates.length > 0) {
    errors.coingeckoFiat = true;
  }

  // Fetch cryptocurrency prices from CryptoCompare
  try {
    // One request for both quote currencies: `tsyms` takes a list and the
    // response is keyed [FROM][TO], so this halves the calls this provider
    // spends per refresh cycle.
    const cryptocompare = await CryptoCompare.getInstance().getMarketData(coinAggregatorIDs.cryptoCompare, 'BTC,USD');

    processed.push(...Object.entries(cryptocompare).flatMap(([id, market]) => {
      const btcMarket = market.BTC;
      const usdMarket = market.USD;
      // A symbol quoted in only one of the two currencies is skipped rather
      // than throwing: reading `.PRICE` off the missing leg used to take the
      // whole provider's rows down with it.
      if (!btcMarket || !usdMarket) return [];
      return [{
        id,
        provider: 'cryptocompare',
        rates: {
          btc: btcMarket.PRICE,
          usd: usdMarket.PRICE,
        },
        supply: usdMarket.SUPPLY,
        volume: usdMarket.VOLUME24HOURTO,
        change24h: usdMarket.CHANGEPCT24HOUR,
        market: usdMarket.MKTCAP,
        total_supply: usdMarket.TOTALVOLUME24H,
      }];
    }));
  } catch (e) {
    log.error('CryptoCompare error');
    log.error(e);
    errors.cryptocompare = true;
  }

  // Fetch cryptocurrency prices from LiveCoinWatch
  try {
    const livecoinwatch = await LiveCoinWatch.getInstance().getExchangeRates(coinAggregatorIDs.livecoinwatch);
    const livecoinwatchUsd = await LiveCoinWatch.getInstance().getExchangeRates(coinAggregatorIDs.livecoinwatch, 'USD');

    processed.push(...livecoinwatchUsd.map((coin) => {
      const btcRate = livecoinwatch.find((c) => c.code === coin.code)?.rate || 0;
      const usdRate = coin.rate || 0;
      const supply = coin.circulatingSupply || 0;
      const volume = coin.volume || 0;
      return {
        id: coin.code,
        provider: 'livecoinwatch',
        rates: {
          btc: btcRate,
          usd: usdRate,
        },
        rank: coin.rank,
        supply,
        volume,
        // `delta` is a ratio to the period's opening rate: 1.02 is +2%.
        change24h: coin.delta.day ? (coin.delta.day - 1) * 100 : 0,
        change7d: coin.delta.week ? (coin.delta.week - 1) * 100 : 0,
        market: coin.cap ? coin.cap : supply * usdRate,
        total_supply: coin.totalSupply,
      };
    }));
  } catch (e) {
    log.error('LiveCoinWatch error');
    log.error(e);
    errors.livecoinwatch = true;
  }

  // Released wallets bundle coininfo.json, where these assets still look up
  // `cryptocompare-<ID>`. CryptoCompare no longer prices them, so serve the
  // row from the provider that does under the ID those wallets ask for.
  Object.entries(cryptoCompareAliases).forEach(([id, source]) => {
    if (processed.some((c) => c.provider === 'cryptocompare' && c.id === id)) return;
    const row = processed.find((c) => c.provider === source.provider && c.id === source.id);
    if (row) processed.push({ ...row, id, provider: 'cryptocompare' });
  });

  // Zecnero from NoirTrade's ZMR/USDT, crossed through CoinGecko's Bitcoin
  // and Tether prices (see services/zecnero.ts). The row is provider
  // 'coingecko', so when CoinGecko errors the carry-forward in apiServices
  // keeps it; a NoirTrade outage is covered by the last-known-good quote.
  const zmr = zmrRow(
    zmrQuote !== undefined ? zmrQuote : await getZmrQuote(),
    bitcoinUsd,
    processed.find((c) => c.provider === 'coingecko' && c.id === 'tether')?.rates.usd,
  );
  if (zmr) processed.push(zmr);
  if (isZmrDegraded()) errors.noirtrade = true;

  // Fetch bStock prices from Binance. Bounded to 10s so a hung/slow Binance
  // outage cannot stall the refresh of every other provider behind it.
  //
  // Losing the race must NOT resolve to []. bStock rows carry
  // provider: 'coingecko' while their failure is reported under
  // errors.binance, so the provider carry-forward in apiServices can never
  // protect them -- an empty result would drop every bStock from /v2/rates
  // and the wallet would show them at $0 with no error banner. Serve the
  // last-known-good snapshot instead, and flag the cycle as degraded, since
  // the timeout branch leaves freshPricedLastRun reflecting a previous run.
  let raceLost = false;
  try {
    const bstocks = await Promise.race([
      getBstockPrices(),
      timeout(10_000).then((): CryptoPrice[] => {
        raceLost = true;
        return getLastGoodBstockPrices();
      }),
    ]);
    processed.push(...bstocks);
    // getBstockPrices() never rejects -- every failure inside it is caught
    // internally -- so a total Binance outage looks identical to a healthy
    // refresh unless we ask it directly whether it degraded this cycle.
    if (raceLost || isBstocksDegraded()) {
      errors.binance = true;
    }
  } catch (e) {
    log.error('bStocks error');
    log.error(e);
    errors.binance = true;
  }

  return {
    crypto: processed,
    fiat,
    errors,
  };
}

export default {
  getAll,
};
