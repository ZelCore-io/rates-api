import { coinAggregatorIDs } from './coinAggregatorIDs';
import * as log from '../lib/log';
import { CoinGecko, CryptoCompare, LiveCoinWatch } from './providers';
import { getZmrQuote, isZmrDegraded, zmrMarket, ZMR_SYMBOL } from './zecnero';
import type { ZmrQuote } from './zecnero';
import { MarketsData, IErrorObject, CoinGeckoPrice, LiveCoinWatchMarket, CurrencyMap } from '../types';

/**
 * Fetches market data from multiple providers and aggregates it.
 *
 * This function retrieves market data from CryptoCompare, CoinGecko, and LiveCoinWatch,
 * processes it, and returns an aggregated `MarketsData` object.
 *
 * @async
 * @param zmrQuote - This cycle's ZMR quote from `getZmrQuote()` (serviceRefresher
 *   reads it once per cycle); fetched here when omitted.
 * @returns {Promise<MarketsData>} The aggregated market data.
 *
 * @example
 * ```typescript
 * const marketData = await getAll();
 * console.log(marketData);
 * ```
 */
export async function getAll(zmrQuote?: ZmrQuote | null): Promise<MarketsData> {
  const markets: MarketsData = [{}, { errors: {} }];
  const cmk: CurrencyMap = {};
  const errors: IErrorObject = { errors: {} };
  // CoinGecko's Tether USD price, to convert ZMR's USDT volume to USD the
  // same way /v2/rates does.
  let tetherUsd: number | undefined;

  // Fetch results from CryptoCompare
  try {
    // Same ticker list and same quote pair as zelcoreRatesV2's refresh, so
    // the provider's cache serves whichever runs second instead of spending
    // a second request per window. Only the USD leg is read here.
    const cryptocompare = await CryptoCompare.getInstance().getMarketData(coinAggregatorIDs.cryptoCompare, 'BTC,USD');
    const coinsCC = Object.keys(cryptocompare);
    coinsCC.forEach((coin) => {
      const usd = cryptocompare[coin].USD;
      if (!usd) return;
      cmk[coin] = {
        supply: usd.SUPPLY,
        volume: usd.TOTALVOLUME24HTO,
        change: usd.CHANGEPCT24HOUR,
        market: usd.MKTCAP,
      };
    });
  } catch (e) {
    log.error('CryptoCompare error');
    log.error(e);
    errors.errors.cryptocompare = true;
  }

  // Fetch results from CoinGecko
  try {
    const coingecko = await CoinGecko.getInstance().getExchangeRates(coinAggregatorIDs.coingecko, 'usd');

    tetherUsd = coingecko.find((coin) => coin.id === 'tether')?.current_price;
    coingecko.forEach((coin: CoinGeckoPrice) => {
      if (!cmk[coin.symbol.toUpperCase()]) {
        cmk[coin.symbol.toUpperCase()] = {
          rank: coin.market_cap_rank,
          total_supply: coin.total_supply,
          supply: coin.circulating_supply,
          volume: coin.total_volume,
          change: coin.price_change_percentage_24h,
          change7d: coin.price_change_percentage_7d_in_currency,
          market: coin.market_cap,
        };
      }
    });
  } catch (e) {
    log.error('CoinGecko error');
    log.error(e);
    errors.errors.coingecko = true;
  }

  // Fetch results from LiveCoinWatch
  try {
    const livecoinwatch = await LiveCoinWatch.getInstance().getExchangeRates(coinAggregatorIDs.livecoinwatch, 'USD');

    Object.values(livecoinwatch).forEach((coin: LiveCoinWatchMarket) => {
      const supply = coin.circulatingSupply || 0;
      const rate = coin.rate || 0;
      const volume = coin.volume || 0;
      cmk[coin.code] = {
        rank: coin.rank,
        total_supply: coin.totalSupply,
        supply,
        volume,
        // `delta` is a ratio to the period's opening rate: 1.02 is +2%.
        change: coin.delta.day ? (coin.delta.day - 1) * 100 : 0,
        change7d: coin.delta.week ? (coin.delta.week - 1) * 100 : 0,
        market: coin.cap ? coin.cap : supply * rate,
      };
    });
  } catch (e) {
    log.error('LiveCoinWatch error');
    log.error(e);
    errors.errors.livecoinwatch = true;
  }

  // Map wrapped assets and Flux tokens to their equivalents
  // ONGAS and TENT come from CryptoCompare only; fall back to CoinGecko's
  // ONG/GLINK rows rather than blanking them whenever that provider is down.
  cmk.ONG = cmk.ONGAS ?? cmk.ONG;
  cmk.SAI = cmk.DAI;
  cmk.WBNB = cmk.BNB;
  cmk.ARN = cmk.ARNX;
  cmk.ZEL = cmk.FLUX;
  cmk['FLUX-KDA'] = cmk.FLUX;
  cmk['FLUX-ETH'] = cmk.FLUX;
  cmk['FLUX-BNB'] = cmk.FLUX;
  cmk['FLUX-TRX'] = cmk.FLUX;
  cmk['FLUX-BSC'] = cmk.FLUX;
  cmk['FLUX-SOL'] = cmk.FLUX;
  cmk['FLUX-AVAX'] = cmk.FLUX;
  cmk['FLUX-ERG'] = cmk.FLUX;
  cmk['FLUX-ERGO'] = cmk.FLUX;
  cmk['FLUX-ALGO'] = cmk.FLUX;
  cmk['FLUX-MATIC'] = cmk.FLUX;
  cmk['FLUX-POL'] = cmk.FLUX;
  cmk['FLUX-BASE'] = cmk.FLUX;
  cmk['AVAX-C'] = cmk.AVAX;
  cmk['AVAX-P'] = cmk.AVAX;
  cmk['AVAX-X'] = cmk.AVAX;
  cmk.MSRM = cmk.SRM;
  cmk.WSOL = cmk.SOL;
  cmk.WETH = cmk.ETH;
  cmk.WMATIC = cmk.MATIC;
  cmk.POL = cmk.MATIC;
  cmk.kFRAX = cmk.FRAX;
  cmk.GLINK = cmk.TENT ?? cmk.GLINK;
  cmk.zUSD = cmk.USDC;
  cmk.TUSDOLD = cmk.TUSD;
  cmk.BABE = {
    total_supply: 1720082,
    supply: 22001,
    volume: 0,
    market: 0,
    rank: 0,
    change: cmk.KDA ? cmk.KDA.change : 0,
  };
  cmk['USDC.E'] = cmk.USDC;

  // Zecnero: 24 h volume from NoirTrade's ZMR/USDT (see services/zecnero.ts).
  const zmr = zmrMarket(zmrQuote !== undefined ? zmrQuote : await getZmrQuote(), tetherUsd);
  if (zmr) cmk[ZMR_SYMBOL] = zmr;
  if (isZmrDegraded()) errors.errors.noirtrade = true;

  markets[0] = cmk;
  markets[1] = errors;

  return markets;
}

export default {
  getAll,
};
