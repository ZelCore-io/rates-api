import { Request, Response } from 'express';
import zlib from 'zlib';
import * as log from '../lib/log';
import { mergeDeep, replaceCryptoByKey } from '../lib/objects';
import zelcoreRates from './zelcoreRates';
import zelcoreMarketsUSD from './zelcoreMarketsUSD';
import zelcoreRatesV2 from './zelcoreRatesV2';
import { getLatestCoinInfo } from './coinAggregatorIDs';
import { getBstockHistory as getBstockHistoryData } from './bstocks';
import { getPriceHistory as getPriceHistoryData, parsePriceHistoryParams, PriceHistoryError } from './priceHistory';
import * as blockbookMirror from './blockbookMirror';
import { checkContracts, foundContracts } from './newContracts';
import { getZmrQuote, hasZmrQuote, ZMR_ID, ZMR_SYMBOL } from './zecnero';
import {
  PricesResponse, FoundContractStore, MarketsData, RatesData, ContractWithType,
} from '../types';

/**
 * Stores exchange rates data.
 *
 * Structure:
 * - `rates[0]`: BTC to fiat exchange rates.
 * - `rates[1]`: Alternative coins to fiat exchange rates.
 * - `rates[2]`: Errors object.
 */
let rates: RatesData = [[], {}, { errors: {} }]; // btc to fiat, alts to fiat, errors

/**
 * Stores market data in USD.
 *
 * Structure:
 * - `marketsUSD[0]`: BTC to USD market data.
 * - `marketsUSD[1]`: Errors object.
 */
let marketsUSD: MarketsData = [{}, { errors: {} }]; // btc to usd, alts to usd, errors

/**
 * Stores version 2 of the rates data.
 */
const ratesV2: PricesResponse = {} as PricesResponse;

/**
 * Handles the GET request to retrieve exchange rates.
 *
 * @param req - The Express request object.
 * @param res - The Express response object.
 *
 * @example
 * ```typescript
 * app.get('/rates', getRates);
 * ```
 */
export async function getRates(req: Request, res: Response): Promise<void> {
  try {
    res.json(rates);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Handles the GET request to retrieve version 2 of the exchange rates.
 *
 * @param req - The Express request object.
 * @param res - The Express response object.
 *
 * @example
 * ```typescript
 * app.get('/rates/v2', getRatesV2);
 * ```
 */
export async function getRatesV2(req: Request, res: Response): Promise<void> {
  try {
    res.json(ratesV2);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Handles the GET request to retrieve compressed version of the exchange rates (version 2).
 *
 * @param req - The Express request object.
 * @param res - The Express response object.
 *
 * @example
 * ```typescript
 * app.get('/rates/v2/compressed', getRatesV2Compressed);
 * ```
 */
export async function getRatesV2Compressed(req: Request, res: Response): Promise<void> {
  try {
    const compressed = zlib.gzipSync(JSON.stringify(ratesV2));
    res.json(compressed);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Retrieves the current rates and market data.
 *
 * @returns An object containing `rates` and `marketsUSD`.
 *
 * @example
 * ```typescript
 * const data = getData();
 * console.log(data.rates, data.marketsUSD);
 * ```
 */
export function getData() {
  return {
    rates,
    marketsUSD,
  };
}

/**
 * Handles the GET request to retrieve market data in USD.
 *
 * @param req - The Express request object.
 * @param res - The Express response object.
 *
 * @example
 * ```typescript
 * app.get('/markets/usd', getMarketsUsd);
 * ```
 */
export async function getMarketsUsd(req: Request, res: Response): Promise<void> {
  try {
    res.json(marketsUSD);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Retrieves the found contracts.
 *
 * @returns The `foundContracts` object.
 *
 * @example
 * ```typescript
 * const contracts = getFoundContracts();
 * ```
 */
export function getFoundContracts(): FoundContractStore {
  return foundContracts;
}

/**
 * Handles the request to check for new contracts.
 *
 * @param req - The Express request object containing `contracts` in the body.
 * @param res - The Express response object.
 *
 * @example
 * ```typescript
 * app.post('/contracts/check', checkContractsV2);
 * ```
 */
export async function checkContractsV2(req: Request, res: Response): Promise<void> {
  try {
    const contracts = req.body?.contracts;
    if (!Array.isArray(contracts)) {
      res.status(400).json({ error: 'contracts must be an array' });
      return;
    }
    // Wallets can send entries without an address (a saved token with no
    // contract), so skip those and still count the rest of the batch.
    // Unsafe addresses such as "__proto__" are skipped in checkContracts.
    const usable = contracts.filter(
      (c): c is ContractWithType => c !== null && typeof c === 'object' && typeof c.address === 'string',
    );
    const success = checkContracts(usable);
    res.json({ success });
  } catch (error) {
    log.error(error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
  }
}

/**
 * Delays execution for a specified number of milliseconds.
 *
 * @param ms - The number of milliseconds to delay.
 * @returns A promise that resolves after the specified delay.
 *
 * @example
 * ```typescript
 * await delay(1000); // Waits for 1 second
 * ```
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Periodically refreshes coin information and aggregator IDs.
 *
 * This function logs the start of the refresh process, calls `getLatestCoinInfo`,
 * and sets a timeout to call itself again after 1 hour. If an error occurs, it
 * logs the error and retries after 30 minutes.
 *
 * @example
 * ```typescript
 * dataRefresher();
 * ```
 */
export async function dataRefresher(): Promise<void> {
  try {
    log.info('Refreshing Coin Info and Aggregator IDs');
    await getLatestCoinInfo();
    log.info('Refreshment finished');
    setTimeout(() => {
      dataRefresher();
    }, 60 * 60 * 1000); // 1 hour
  } catch (error) {
    log.error('Error in dataRefresher');
    log.error(error);
    setTimeout(() => {
      dataRefresher();
    }, 30 * 60 * 1000); // 30 minutes
  }
}

/**
 * Periodically refreshes market data and exchange rates.
 *
 * Fetches data from `zelcoreRates`, `zelcoreMarketsUSD`, and `zelcoreRatesV2`,
 * merges the fetched data with existing data, and handles errors.
 * Sets a delay before calling itself again.
 *
 * @example
 * ```typescript
 * serviceRefresher();
 * ```
 */
export async function serviceRefresher(): Promise<void> {
  try {
    log.info('Refreshing Markets and Rates');
    // One ZMR quote per cycle, so v1 rates, markets and v2 rates all serve the
    // same NoirTrade ticker. getZmrQuote never throws.
    const zmrQuote = await getZmrQuote();
    const ratesFetched = await zelcoreRates.getAll(zmrQuote);
    const marketsUSDFetched = await zelcoreMarketsUSD.getAll(zmrQuote);
    const ratesV2Fetched = await zelcoreRatesV2.getAll(zmrQuote);

    if (ratesFetched && ratesFetched[0]?.length > 20 && ratesFetched[1]) {
      if (Object.keys(ratesFetched[1]).length > 300) {
        rates = mergeDeep(rates, ratesFetched);
        rates[2] = ratesFetched[2]; // replace errors
      }
    }

    if (marketsUSDFetched && marketsUSDFetched[0]) {
      log.info(Object.keys(marketsUSDFetched[0]));
      log.info(Object.keys(marketsUSDFetched[0]).length);
      if (Object.keys(marketsUSDFetched[0]).length > 300) {
        marketsUSD = mergeDeep(marketsUSD, marketsUSDFetched);
        marketsUSD[1] = marketsUSDFetched[1]; // replace errors
      }
    }

    // Count only real-provider rows. The floor was calibrated before bStocks
    // existed, and ~56 synthetic bStock entries would otherwise mask a
    // degraded provider response that the floor is meant to reject — pushing
    // an under-strength payload past the guard and truncating /v2/rates.
    const providerCryptoCount = ratesV2Fetched
      ? ratesV2Fetched.crypto.filter((c) => !c.id.startsWith('bstock-')).length
      : 0;
    if (ratesV2Fetched && ratesV2Fetched.fiat.length > 20 && providerCryptoCount > 300) {
      ratesV2.fiat = mergeDeep(ratesV2.fiat, ratesV2Fetched.fiat);
      // Carry forward only the rows belonging to providers that errored THIS
      // cycle, then key-merge with the fresh fetch last so fresh data always
      // wins. Without this, a provider whose block failed (CryptoCompare,
      // LiveCoinWatch) simply vanishes from /v2/rates the moment the
      // remaining providers alone still clear the >300 floor -- there is no
      // positional stale tail to fall back on any more (replaceCryptoByKey
      // rebuilds from `source` alone). `ratesV2.crypto` is genuinely
      // undefined on the first cycle, hence the `??`.
      const failedProviders = new Set(Object.keys(ratesV2Fetched.errors ?? {}));
      const carried = (ratesV2.crypto ?? []).filter((c) => failedProviders.has(c.provider));
      ratesV2.crypto = replaceCryptoByKey([...carried, ...ratesV2Fetched.crypto]);
      ratesV2.errors = ratesV2Fetched.errors;
    }

    // ZMR fails closed: once NoirTrade has no quote left to serve (the
    // last-known-good one expired), drop it from the stored responses.
    // mergeDeep only adds and overwrites keys, and the v2 carry-forward
    // re-adds the old coingecko/zecnero row whenever CoinGecko errors, so
    // without this the last value would be served until a restart.
    if (!hasZmrQuote()) {
      delete rates[1][ZMR_SYMBOL];
      delete marketsUSD[0][ZMR_SYMBOL];
      if (ratesV2.crypto) {
        ratesV2.crypto = ratesV2.crypto.filter((c) => !(c.provider === 'coingecko' && c.id === ZMR_ID));
      }
    }

    log.info('Refreshment finished');
    await delay(30 * 1000); // Wait 30 seconds
    serviceRefresher();
  } catch (error) {
    log.error(error);
    await delay(30 * 1000); // Wait 30 seconds
    serviceRefresher();
  }
}

/**
 * Handles the GET request for one bStock's USD price history, shaped like
 * CoinGecko's `market_chart` response.
 *
 * `days` is clamped to 1–1000, with `max` (CoinGecko's whole-history
 * convention, which the wallet forwards verbatim) mapping to the 1000-candle
 * cap; any other non-numeric value falls back to the default of 30. An
 * unknown code is a 404; a valid code with no data is a 502 so the wallet's
 * error path runs instead of caching an empty chart as truth.
 *
 * @param req - The Express request object (`params.code`, `query.days`).
 * @param res - The Express response object.
 *
 * @example
 * ```typescript
 * app.get('/v2/bstocks/history/:code', getBstockHistory);
 * ```
 */
export async function getBstockHistory(req: Request, res: Response): Promise<void> {
  try {
    const code = String(req.params.code || '');
    const daysParam = String(req.query.days ?? 30);
    const daysRaw = daysParam.toLowerCase() === 'max' ? 1000 : Number(daysParam);
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.trunc(daysRaw), 1), 1000) : 30;
    const history = await getBstockHistoryData(code, days);
    if (!history) {
      res.status(404).json({ error: 'Unknown bStock' });
      return;
    }
    if (!history.prices.length) {
      res.status(502).json({ error: 'bStock history temporarily unavailable' });
      return;
    }
    res.json(history);
  } catch (error) {
    log.error(error);
    res.status(500).json({ error: 'Internal error' });
  }
}

/**
 * Handles the GET request for one coin's fiat price history between two unix
 * timestamps, for wallet tax exports. Answers
 * `{prices: [[epochMs, price], ...], granularity: 'daily' | 'hourly' | 'mixed', segments}`.
 *
 * 400 on invalid parameters; 404 for an id ZelCore doesn't carry or
 * CoinGecko doesn't know; 502 on an upstream outage; 503 + `Retry-After`
 * when the price-history upstream budget is spent or CoinGecko rate-limited
 * us. Ranges crossing the 90-day line come back `granularity: 'mixed'` with
 * a daily and an hourly `segments` entry.
 *
 * @param req - The Express request object (`params.geckoId`, `query.vs`, `query.from`, `query.to`).
 * @param res - The Express response object.
 *
 * @example
 * ```typescript
 * app.get('/v2/prices/history/:geckoId', getPriceHistory);
 * ```
 */
export async function getPriceHistory(req: Request, res: Response): Promise<void> {
  try {
    const {
      geckoId, vs, from, to,
    } = parsePriceHistoryParams(req.params.geckoId, req.query.vs, req.query.from, req.query.to);
    res.json(await getPriceHistoryData(geckoId, vs, from, to));
  } catch (error) {
    if (error instanceof PriceHistoryError) {
      if (error.retryAfterS) res.set('Retry-After', String(error.retryAfterS));
      res.status(error.status).json({ error: error.message });
      return;
    }
    log.error(error);
    res.status(500).json({ error: 'Internal error' });
  }
}

/** What a Blockbook-mirror 502 is logged with; filled once the parameters are validated. */
interface MirrorLogContext {
  id: string;
  vs: string;
}

/**
 * Sends a Blockbook-mirror result, or its MirrorError as `{error}` with the
 * status and `Retry-After` it carries. Every 502 is logged as one line:
 * route, id, vs and the internal reason.
 */
async function sendMirror(res: Response, route: string, work: (ctx: MirrorLogContext) => Promise<unknown>): Promise<void> {
  const ctx: MirrorLogContext = { id: '-', vs: '-' };
  try {
    res.json(await work(ctx));
  } catch (error) {
    if (error instanceof blockbookMirror.MirrorError) {
      if (error.status === 502) log.warn(`Blockbook mirror 502: ${route} id=${ctx.id} vs=${ctx.vs} reason=${error.reason ?? error.message}`);
      if (error.retryAfterS) res.set('Retry-After', String(error.retryAfterS));
      res.status(error.status).json({ error: error.message });
      return;
    }
    log.error(error);
    res.status(500).json({ error: 'Internal error' });
  }
}

/**
 * Handles the Blockbook mirror's `simple/supported_vs_currencies`: a JSON
 * array of lowercase quote currency codes. Always 200 (falls back to the last
 * good or a static list).
 *
 * @param req - The Express request object.
 * @param res - The Express response object.
 */
export async function getBlockbookSupportedVs(req: Request, res: Response): Promise<void> {
  await sendMirror(res, 'simple/supported_vs_currencies', () => blockbookMirror.getSupportedVsCurrencies());
}

/**
 * Handles the Blockbook mirror's `simple/price?ids=a,b&vs_currencies=x,y`:
 * `{id: {vs: price}}`. 400 on bad or unsupported parameters, 404
 * `{"error":"coin not found"}` for an id the mirror doesn't serve, 429 +
 * `Retry-After` when an upstream budget is spent, 502 on upstream failure.
 *
 * @param req - The Express request object (`query.ids`, `query.vs_currencies`).
 * @param res - The Express response object.
 */
export async function getBlockbookSimplePrice(req: Request, res: Response): Promise<void> {
  await sendMirror(res, 'simple/price', (ctx) => {
    const { ids, vs } = blockbookMirror.parseSimplePriceParams(req.query.ids, req.query.vs_currencies);
    ctx.id = ids.join(',');
    ctx.vs = vs.join(',');
    return blockbookMirror.getSimplePrice(ids, vs);
  });
}

/**
 * Handles the Blockbook mirror's
 * `coins/:id/market_chart?vs_currency=x&days=N|max[&interval=daily]`:
 * `{prices: [[epochMs, price], ...]}`. Errors as for `getBlockbookSimplePrice`.
 *
 * @param req - The Express request object (`params.id`, `query.vs_currency`, `query.days`, `query.interval`).
 * @param res - The Express response object.
 */
export async function getBlockbookMarketChart(req: Request, res: Response): Promise<void> {
  await sendMirror(res, 'market_chart', (ctx) => {
    const params = blockbookMirror.parseMarketChartParams(req.params.id, req.query.vs_currency, req.query.days, req.query.interval);
    ctx.id = params.id;
    ctx.vs = params.vs;
    return blockbookMirror.getMarketChart(params);
  });
}

export default {
  getRates,
  getMarketsUsd,
  dataRefresher,
  serviceRefresher,
  getData,
  getRatesV2,
  getRatesV2Compressed,
  getFoundContracts,
  checkContractsV2,
  getBstockHistory,
  getPriceHistory,
  getBlockbookSupportedVs,
  getBlockbookSimplePrice,
  getBlockbookMarketChart,
};
