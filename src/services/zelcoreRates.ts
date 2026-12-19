import { coinAggregatorIDs } from './coinAggregatorIDs';
import * as log from '../lib/log';
import { CoinGecko, CryptoCompare, BitPay, LiveCoinWatch } from './providers';
import { buildFiatRates } from './fiatRates';
import { getZmrQuote, isZmrDegraded, ZMR_SYMBOL } from './zecnero';
import type { ZmrQuote } from './zecnero';
import {
  ICurrencyRate,
  RatesData,
  CodeRates,
  CoinGeckoPrice,
  LiveCoinWatchMarket,
} from '../types';

/**
 * Fetches exchange rates and price data from various providers and aggregates them.
 *
 * This function retrieves fiat rates from CoinGecko (BitPay as fallback, see `buildFiatRates`)
 * and cryptocurrency prices from CoinGecko,
 * CryptoCompare, and LiveCoinWatch. It handles errors gracefully and returns an aggregated
 * `RatesData` object containing the data and any errors that occurred.
 *
 * @async
 * @param zmrQuote - This cycle's ZMR quote from `getZmrQuote()` (serviceRefresher
 *   reads it once per cycle); fetched here when omitted.
 * @returns {Promise<RatesData>} The aggregated rates data.
 *
 * @example
 * ```typescript
 * import { getAll } from './zelcoreRates';
 *
 * async function fetchRates() {
 *   const rates = await getAll();
 *   console.log('Rates Data:', rates);
 * }
 *
 * fetchRates();
 * ```
 */
export async function getAll(zmrQuote?: ZmrQuote | null): Promise<RatesData> {
  const rates: RatesData = [[], {}, { errors: {} }];
  const efg: CodeRates = {};
  let bitpayData: ICurrencyRate[] = [{ code: 'USD', name: 'US Dollar', rate: 22000 }];
  const errors: { errors: Record<string, any> } = { errors: {} };

  // Fetch fiat rates from BitPay
  try {
    const bitpay = await BitPay.getInstance().getFiatRates();

    if (!bitpay[1]?.code) {
      throw new Error('BitPay did not return expected data');
    }
    bitpayData = bitpay;
  } catch (e) {
    log.error('BitPay error');
    log.error(e);
    errors.errors.bitpay = true;
  }

  // Fetch cryptocurrency prices from CoinGecko
  try {
    const coingecko = await CoinGecko.getInstance().getExchangeRates(coinAggregatorIDs.coingecko);

    coingecko.forEach((value: CoinGeckoPrice) => {
      efg[value.symbol.toUpperCase()] = value.current_price;
    });
  } catch (e) {
    log.error('CoinGecko error');
    log.error(e);
    errors.errors.coingecko = true;
  }

  // Fetch cryptocurrency prices from CryptoCompare
  try {
    // Same ticker list and quote pair as the markets and v2 refreshers, so all
    // three share one cached response and this provider costs one request per
    // TTL instead of two. Only the BTC leg is read here.
    const cryptocompare = await CryptoCompare.getInstance().getMarketData(coinAggregatorIDs.cryptoCompare, 'BTC,USD');

    const coinsCC = Object.keys(cryptocompare);
    coinsCC.forEach((coin) => {
      const btc = cryptocompare[coin].BTC;
      if (!btc) return;
      efg[coin] = btc.PRICE;
    });
  } catch (e) {
    log.error('CryptoCompare error');
    log.error(e);
    errors.errors.cryptocompare = true;
  }

  // Fetch cryptocurrency prices from LiveCoinWatch
  try {
    const livecoinwatch = await LiveCoinWatch.getInstance().getExchangeRates(coinAggregatorIDs.livecoinwatch);

    Object.values(livecoinwatch).forEach((coin: LiveCoinWatchMarket) => {
      efg[coin.code] = coin.rate;
    });
  } catch (e) {
    log.error('LiveCoinWatch error');
    log.error(e);
    errors.errors.livecoinwatch = true;
  }

  // Handle assets with zero value or no usable API
  efg.TESTZEL = 0;
  efg.DIBI = 0;
  efg.POR = 0;
  efg.GUNTHY = 0;
  efg.BXY = 0.00001249;
  efg.FISH = 0;
  efg.GCBEST = efg.USDT;
  efg.GCHD = efg.USDT;
  efg.GCLOWE = efg.USDT;
  efg.GCSTAR = efg.USDT;
  efg.GCTGT = efg.USDT;
  efg.GCSWAL = efg.USDT;
  // ONGAS and TENT come from CryptoCompare only; fall back to CoinGecko's
  // ONG/GLINK rows rather than blanking them whenever that provider is down.
  efg.ONG = efg.ONGAS ?? efg.ONG;
  efg.SAI = efg.DAI;
  efg.WBNB = efg.BNB;
  efg.ARN = efg.ARNX;
  efg.ZEL = efg.FLUX;
  efg['FLUX-KDA'] = efg.FLUX;
  efg['FLUX-ETH'] = efg.FLUX;
  efg['FLUX-BNB'] = efg.FLUX;
  efg['FLUX-TRX'] = efg.FLUX;
  efg['FLUX-BSC'] = efg.FLUX;
  efg['FLUX-SOL'] = efg.FLUX;
  efg['FLUX-AVAX'] = efg.FLUX;
  efg['FLUX-ERG'] = efg.FLUX;
  efg['FLUX-ERGO'] = efg.FLUX;
  efg['FLUX-ALGO'] = efg.FLUX;
  efg['FLUX-MATIC'] = efg.FLUX;
  efg['FLUX-POL'] = efg.FLUX;
  efg['FLUX-BASE'] = efg.FLUX;
  efg['AVAX-C'] = efg.AVAX;
  efg['AVAX-P'] = efg.AVAX;
  efg['AVAX-X'] = efg.AVAX;
  efg.TESTWND = 0;
  efg.TESTBTC = 0;
  efg.TESTETH = 0;
  efg.MSRM = (efg.SRM || 0) * 1000000;
  efg.WSOL = efg.SOL;
  efg.WETH = efg.ETH;
  efg.WMATIC = efg.MATIC;
  efg.POL = efg.MATIC;
  efg.kFRAX = efg.FRAX;
  efg.GLINK = efg.TENT ?? efg.GLINK;
  efg.BABE = (efg.KDA || 0) / 4.2;
  efg.KDX = (efg.KDA || 0) / 28;
  efg.SKDX = (efg.KDA || 0) / 28;
  efg.MOK = (efg.KDA || 0) / 125;
  efg.zUSD = efg.USDC;
  efg.TUSDOLD = efg.TUSD;
  efg['USDC.E'] = efg.USDC;

  // Zecnero: NoirTrade's ZMR/USDT price, crossed to BTC through the USDT
  // rate above (see services/zecnero.ts). Left out without either.
  const zmr = zmrQuote !== undefined ? zmrQuote : await getZmrQuote();
  if (zmr && efg.USDT) efg[ZMR_SYMBOL] = zmr.price * efg.USDT;
  if (isZmrDegraded()) errors.errors.noirtrade = true;

  // Fiat rates: CoinGecko's exchange_rates over BitPay, which quotes BTC ~1%
  // under market. v1 has no CoinGecko USD markets row, so without
  // exchange_rates BitPay is served as is.
  let cgFiatRates: Record<string, number> | null = null;
  try {
    cgFiatRates = await CoinGecko.getInstance().getBtcExchangeRates();
  } catch (e) {
    log.error('CoinGecko exchange_rates error');
    log.error(e);
  }
  const fiatRates = buildFiatRates(bitpayData, cgFiatRates, null);
  if (fiatRates.source !== 'coingecko' && bitpayData.length > 0) {
    errors.errors.coingeckoFiat = true;
  }

  rates[0] = fiatRates.fiat;
  rates[1] = efg;
  rates[2] = errors;

  return rates;
}

export default {
  getAll,
};
