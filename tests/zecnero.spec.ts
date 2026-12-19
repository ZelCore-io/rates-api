/* eslint-disable no-underscore-dangle */
import type { AxiosResponse } from 'axios';
import { AxiosWrapper } from '../src/lib/axios';
import { NoirTrade } from '../src/services/providers/noirTrade';
import type { NoirTradeTicker } from '../src/services/providers/noirTrade';
import {
  _clearZmrForTests, getZmrQuote, isZmrDegraded, rejectReason, zmrMarket, zmrRow,
} from '../src/services/zecnero';
import config from '../config';

const axiosResponse = <T>(data: T): AxiosResponse<T> => ({
  data,
  status: 200,
  statusText: 'OK',
  headers: {},
  config: {} as AxiosResponse<T>['config'],
});

// Shape of a live ZMR_USDT row from GET /api/v1/tickers (2026-12-19).
const ticker = (over: Partial<NoirTradeTicker> = {}): NoirTradeTicker => ({
  ticker_id: 'ZMR_USDT',
  base_currency: 'ZMR',
  target_currency: 'USDT',
  last_price: '0.6',
  base_volume: '4422.008253000002',
  target_volume: '2736.7193959999977',
  bid: '0.600000',
  ask: '0.619842',
  high: '0.809998',
  low: '0.31',
  ...over,
});

// NoirTrade's own BTC book: thin and far off the market; must never be used.
const btcTicker = (): NoirTradeTicker => ticker({
  ticker_id: 'BTC_USDT', base_currency: 'BTC', last_price: '44200.000001', bid: '42682.995001', ask: '47400.000001',
});

describe('zecnero (NoirTrade ZMR/USDT)', () => {
  let get: jest.SpyInstance;

  beforeEach(() => {
    _clearZmrForTests();
    NoirTrade.getInstance()._clearCacheForTests();
    get = jest.spyOn(AxiosWrapper.prototype, 'get');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('rejectReason', () => {
    it('accepts a live ticker', () => {
      expect(rejectReason(ticker())).toBeNull();
    });
    it.each([
      ['missing', undefined],
      ['no last price', ticker({ last_price: '0' })],
      ['no last price', ticker({ last_price: 'abc' })],
      ['too little volume in 24h', ticker({ target_volume: '0' })],
      ['too little volume in 24h', ticker({ target_volume: '24.99' })],
      ['one-sided book', ticker({ ask: '0' })],
      ['one-sided book', ticker({ bid: '0' })],
      ['last price far from book', ticker({ last_price: '5' })],
      ['last price far from book', ticker({ last_price: '0.1' })],
    ])('rejects: %s', (reason, t) => {
      expect(rejectReason(t)).toBe(reason);
    });
  });

  it('reads ZMR_USDT from the public tickers with a generic User-Agent', async () => {
    get.mockResolvedValue(axiosResponse([btcTicker(), ticker()]));
    const quote = await getZmrQuote();
    expect(quote).toEqual({
      last: 0.6, volume: 2736.7193959999977, high: 0.809998, low: 0.31,
    });
    expect(isZmrDegraded()).toBe(false);
    expect(get).toHaveBeenCalledWith('tickers', { headers: { 'User-Agent': 'rates-api/1.0' } });
  });

  it('shares one tickers request across the refreshers of a cycle', async () => {
    get.mockResolvedValue(axiosResponse([ticker()]));
    await getZmrQuote();
    await getZmrQuote();
    await getZmrQuote();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('serves the last good quote on a junk ticker or an outage, flagged degraded', async () => {
    get.mockResolvedValueOnce(axiosResponse([ticker()]));
    await getZmrQuote();

    NoirTrade.getInstance()._clearCacheForTests();
    get.mockResolvedValueOnce(axiosResponse([ticker({ last_price: '0' })]));
    expect((await getZmrQuote())?.last).toBe(0.6);
    expect(isZmrDegraded()).toBe(true);

    NoirTrade.getInstance()._clearCacheForTests();
    get.mockRejectedValueOnce(new Error('down'));
    expect((await getZmrQuote())?.last).toBe(0.6);
    expect(isZmrDegraded()).toBe(true);
  });

  it('drops the last good quote once it is older than zmrLastGoodMaxAgeMs', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    get.mockResolvedValueOnce(axiosResponse([ticker()]));
    await getZmrQuote();

    jest.setSystemTime(1_000_000 + config.zmrLastGoodMaxAgeMs + 1);
    NoirTrade.getInstance()._clearCacheForTests();
    get.mockRejectedValueOnce(new Error('down'));
    expect(await getZmrQuote()).toBeNull();
  });

  it('returns null with nothing ever accepted', async () => {
    get.mockResolvedValue(axiosResponse([btcTicker()]));
    expect(await getZmrQuote()).toBeNull();
    expect(isZmrDegraded()).toBe(true);
  });

  describe('zmrRow', () => {
    const quote = {
      last: 0.6, volume: 2736.72, high: 0.81, low: 0.31,
    };

    it('builds the coingecko-zecnero row, BTC leg from the given Bitcoin price', () => {
      const row = zmrRow(quote, 100_000, 1)!;
      expect(row).toMatchObject({
        id: 'zecnero', provider: 'coingecko', supply: 0, market: 0, change24h: 0, volume: 2736.72,
      });
      expect(row.rates.usd).toBeCloseTo(0.6);
      expect(row.rates.btc).toBeCloseTo(0.000006);
      expect(row).not.toHaveProperty('rank');
    });

    it('applies the USDT/USD price and treats a missing one as 1', () => {
      expect(zmrRow(quote, 100_000, 0.99)!.rates.usd).toBeCloseTo(0.594);
      expect(zmrRow(quote, 100_000, undefined)!.rates.usd).toBeCloseTo(0.6);
    });

    it('returns null without a quote or a Bitcoin price', () => {
      expect(zmrRow(null, 100_000, 1)).toBeNull();
      expect(zmrRow(quote, undefined, 1)).toBeNull();
      expect(zmrRow(quote, 0, 1)).toBeNull();
    });
  });

  it('zmrMarket carries the 24h volume', () => {
    expect(zmrMarket({
      last: 0.6, volume: 10, high: 1, low: 0.5,
    })).toEqual({
      supply: 0, volume: 10, change: 0, market: 0,
    });
    expect(zmrMarket(null)).toBeNull();
  });
});
