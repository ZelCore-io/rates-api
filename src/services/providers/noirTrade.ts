import { AxiosWrapper } from '../../lib/axios';
import config from '../../../config';

/**
 * One row of NoirTrade's public `GET /api/v1/tickers` (CoinGecko-style
 * exchange ticker). Every number is a decimal string; `high`/`low`/volumes
 * cover the last 24 h. There is no timestamp and no 24 h change field.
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
 * Singleton client for NoirTrade's public market data (no API key).
 *
 * Used for Zecnero (ZMR), which no aggregator lists yet. Only the public
 * tickers endpoint is called; the HMAC trading API is never touched. The
 * response is cached for `config.noirTradeCacheMs` so the three refreshers
 * that run back to back each cycle share one request.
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

  private cache: { at: number; data: NoirTradeTicker[] } | null = null;

  constructor() {
    if (NoirTrade.instance) {
      throw new Error('Use NoirTrade.getInstance()');
    }
    NoirTrade.instance = this;
    this.client = new AxiosWrapper(config.noirTradeUrl, 1, 10 * 1000);
  }

  /** Returns the singleton instance. */
  public static getInstance(): NoirTrade {
    return NoirTrade.instance || new NoirTrade();
  }

  /**
   * All NoirTrade spot tickers.
   *
   * @throws The underlying Axios error, or an Error when the body is not an array.
   */
  public async getTickers(): Promise<NoirTradeTicker[]> {
    if (this.cache && Date.now() - this.cache.at < config.noirTradeCacheMs) {
      return this.cache.data;
    }
    const response = await this.client.get('tickers', { headers: { 'User-Agent': 'rates-api/1.0' } });
    if (!Array.isArray(response.data)) {
      throw new Error('NoirTrade tickers: unexpected response');
    }
    this.cache = { at: Date.now(), data: response.data };
    return response.data;
  }

  /** Drops the cached tickers. Test-only. */
  // eslint-disable-next-line no-underscore-dangle, @typescript-eslint/naming-convention
  public _clearCacheForTests(): void {
    this.cache = null;
  }
}

export default NoirTrade;
