import { AxiosWrapper } from '../../lib/axios';
import config from '../../../config';

/**
 * One row of NoirTrade's public `GET /api/v1/tickers` (CoinGecko-style
 * exchange ticker). Every number is a decimal string; `high`/`low`/volumes
 * cover the last 24 h. There is no timestamp and no 24 h change field.
 * Upstream data is untrusted: services/zecnero.ts checks every field's type.
 */
export interface NoirTradeTicker {
  ticker_id: string;
  base_currency: string;
  target_currency: string;
  last_price: string;
  base_volume: string;
  target_volume: string;
  bid: string;
  ask: string;
  high: string;
  low: string;
}

/**
 * One trade from NoirTrade's public `GET /api/v1/historical_trades`. Prices
 * and volumes are decimal strings; `trade_timestamp` is a millisecond epoch
 * string. Untrusted: services/zmrHistory.ts checks every field.
 */
export interface NoirTradeTrade {
  trade_id: number;
  price: string;
  base_volume: string;
  target_volume: string;
  trade_timestamp: string;
  type: string;
}

/** `historical_trades` answers `{ buy: [...], sell: [...] }`. */
export interface NoirTradeTrades {
  buy: unknown[];
  sell: unknown[];
}

/** `historical_trades` returns at most this many trades, so we ask for no more. */
export const NOIRTRADE_TRADES_LIMIT = 500;

/** The tickers body is ~10 KB; refuse anything past 1 MB instead of buffering it. */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Singleton client for NoirTrade's public market data (no API key).
 *
 * Used for Zecnero (ZMR), which no aggregator lists yet. Only the public
 * tickers endpoint is called; the HMAC trading API is never touched. The
 * response, or the failure, is cached for `config.noirTradeCacheMs` so the
 * three refreshers that run back to back each cycle share one request, and
 * an outage costs a cycle one `config.noirTradeTimeoutMs` timeout at most
 * (no retries, and the timeout bounds the whole request).
 *
 * @example
 * ```typescript
 * const tickers = await NoirTrade.getInstance().getTickers();
 * const zmr = tickers.find((t) => t.ticker_id === 'ZMR_USDT');
 * ```
 */
export class NoirTrade {
  private static instance: NoirTrade;

  private readonly client: AxiosWrapper;

  private cache: { at: number; data: NoirTradeTicker[] } | { at: number; error: unknown } | null = null;

  private tradesCache: { at: number; data: NoirTradeTrades } | { at: number; error: unknown } | null = null;

  constructor() {
    if (NoirTrade.instance) {
      throw new Error('Use NoirTrade.getInstance()');
    }
    NoirTrade.instance = this;
    this.client = new AxiosWrapper(config.noirTradeUrl, 0, config.noirTradeTimeoutMs);
  }

  /** Returns the singleton instance. */
  public static getInstance(): NoirTrade {
    return NoirTrade.instance || new NoirTrade();
  }

  /**
   * All NoirTrade spot tickers. Within the cache period every call returns
   * the same array, or rethrows the same error.
   *
   * @throws The underlying Axios error, or an Error when the body is not an array.
   */
  public async getTickers(): Promise<NoirTradeTicker[]> {
    const { cache } = this;
    if (cache && Date.now() - cache.at < config.noirTradeCacheMs) {
      if ('error' in cache) throw cache.error;
      return cache.data;
    }
    try {
      const response = await this.client.get('tickers', {
        headers: { 'User-Agent': 'rates-api/1.0' },
        maxContentLength: MAX_BODY_BYTES,
        maxBodyLength: MAX_BODY_BYTES,
        // axios's `timeout` is an idle timer in Node: an upstream trickling a
        // byte every few seconds would never trip it. This bounds the whole
        // request.
        signal: AbortSignal.timeout(config.noirTradeTimeoutMs),
      });
      if (!Array.isArray(response.data)) {
        throw new Error('NoirTrade tickers: unexpected response');
      }
      this.cache = { at: Date.now(), data: response.data };
      return response.data;
    } catch (error) {
      this.cache = { at: Date.now(), error };
      throw error;
    }
  }

  /**
   * The latest trades of one market (NoirTrade returns at most 500, about two
   * days of ZMR/USDT in December 2026; `start_time` is ignored, so older
   * trades can't be paged). Cached, success or failure, for
   * `config.noirTradeTradesCacheMs`: it is only needed to prefill the ZMR
   * price history (see services/zmrHistory.ts), never on every cycle.
   *
   * @throws The underlying Axios error, or an Error when the body is not `{ buy, sell }` arrays.
   */
  public async getHistoricalTrades(tickerId: string): Promise<NoirTradeTrades> {
    const { tradesCache } = this;
    if (tradesCache && Date.now() - tradesCache.at < config.noirTradeTradesCacheMs) {
      if ('error' in tradesCache) throw tradesCache.error;
      return tradesCache.data;
    }
    try {
      const response = await this.client.get('historical_trades', {
        params: { ticker_id: tickerId, limit: NOIRTRADE_TRADES_LIMIT },
        headers: { 'User-Agent': 'rates-api/1.0' },
        maxContentLength: MAX_BODY_BYTES,
        maxBodyLength: MAX_BODY_BYTES,
        signal: AbortSignal.timeout(config.noirTradeTimeoutMs),
      });
      const body = response.data as Partial<NoirTradeTrades> | null;
      if (!body || typeof body !== 'object' || !Array.isArray(body.buy) || !Array.isArray(body.sell)) {
        throw new Error('NoirTrade historical_trades: unexpected response');
      }
      const data = { buy: body.buy, sell: body.sell };
      this.tradesCache = { at: Date.now(), data };
      return data;
    } catch (error) {
      this.tradesCache = { at: Date.now(), error };
      throw error;
    }
  }

  /** Drops the cached tickers and trades. Test-only. */
  // eslint-disable-next-line no-underscore-dangle, @typescript-eslint/naming-convention
  public _clearCacheForTests(): void {
    this.cache = null;
    this.tradesCache = null;
  }
}

export default NoirTrade;
