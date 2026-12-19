/* eslint-disable no-underscore-dangle */
import type { AxiosResponse } from 'axios';
import { AxiosWrapper } from '../src/lib/axios';
import { NoirTrade } from '../src/services/providers/noirTrade';
import type { NoirTradeTicker } from '../src/services/providers/noirTrade';
import {
  _clearZmrForTests, getZmrQuote, hasZmrQuote, isZmrDegraded, rejectReason, zmrMarket, zmrRow,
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

  /** A fresh tickers body per fetch, as a real response would be. */
  const serve = (...rows: unknown[]) => get.mockImplementationOnce(async () => axiosResponse([...rows]));
  /** One refresh cycle on a new fetch: the cache period has passed. */
  const nextFetch = async () => {
    NoirTrade.getInstance()._clearCacheForTests();
    return getZmrQuote();
  };

  describe('rejectReason', () => {
    it('accepts a live ticker', () => {
      expect(rejectReason(ticker())).toBeNull();
    });
    it.each([
      ['missing', undefined],
      ['no last price', ticker({ last_price: '0' })],
      ['no last price', ticker({ last_price: 'abc' })],
      ['no last price', ticker({ last_price: '' })],
      ['no last price', ticker({ last_price: true as unknown as string })],
      ['no last price', ticker({ last_price: [0.6] as unknown as string })],
      ['no last price', ticker({ last_price: null as unknown as string })],
      ['too little volume in 24h', ticker({ target_volume: '0' })],
      ['too little volume in 24h', ticker({ target_volume: '249.99' })],
      ['too little volume in 24h', ticker({ target_volume: { v: 1e6 } as unknown as string })],
      ['one-sided book', ticker({ ask: '0' })],
      ['one-sided book', ticker({ bid: '0' })],
      ['one-sided book', ticker({ bid: true as unknown as string })],
      ['crossed book', ticker({ bid: '0.62', ask: '0.6' })],
      ['spread too wide', ticker({ bid: '0.5', ask: '0.7' })],
      ['spread too wide', ticker({ bid: '0.01', ask: '100' })],
      ['last price far from book', ticker({ last_price: '5', high: '', low: '' })],
      ['last price far from book', ticker({ last_price: '0.1', high: '', low: '' })],
      ['last price outside 24h range', ticker({ last_price: '0.82', bid: '0.8', ask: '0.82' })],
      ['last price outside 24h range', ticker({ last_price: '0.3', bid: '0.3', ask: '0.31' })],
      ['malformed 24h range', ticker({ high: true as unknown as string })],
      ['price out of bounds', ticker({
        last_price: '1e12', bid: '1e12', ask: '1e12', high: '1e12', low: '1e12', target_volume: '1e9',
      })],
      ['price out of bounds', ticker({
        last_price: '100', bid: '100', ask: '101', high: '', low: '',
      })],
    ])('rejects: %s', (reason, t) => {
      expect(rejectReason(t)).toBe(reason);
    });
    it('accepts a ticker without 24h high/low and a number-typed one', () => {
      expect(rejectReason(ticker({ high: '', low: '' }))).toBeNull();
      expect(rejectReason(ticker({ last_price: 0.6 as unknown as string, bid: 0.6 as unknown as string }))).toBeNull();
    });
    it('accepts a spread of exactly zmrMaxSpreadRatio', () => {
      // mid 1, spread 0.3
      expect(rejectReason(ticker({
        last_price: '1', bid: '0.85', ask: '1.15', high: '', low: '',
      }))).toBeNull();
    });
  });

  it('reads ZMR_USDT from the public tickers with a generic User-Agent and a 1 MB cap', async () => {
    serve(btcTicker(), ticker());
    const quote = await getZmrQuote();
    expect(quote).toEqual({
      price: 0.6, volume: 2736.7193959999977, high: 0.809998, low: 0.31,
    });
    expect(isZmrDegraded()).toBe(false);
    expect(hasZmrQuote()).toBe(true);
    expect(get).toHaveBeenCalledWith('tickers', {
      headers: { 'User-Agent': 'rates-api/1.0' }, maxContentLength: 1024 * 1024, maxBodyLength: 1024 * 1024,
    });
  });

  it('builds the client with no retries and a 5 s timeout', () => {
    expect(config.noirTradeTimeoutMs).toBe(5000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = (NoirTrade.getInstance() as any).client as any;
    expect(client.maxRetries).toBe(0);
    expect(client.timeout).toBe(5000);
  });

  it('serves the median of last, bid and ask, not last', async () => {
    serve(ticker({ last_price: '0.65', bid: '0.6', ask: '0.62' }));
    expect((await getZmrQuote())?.price).toBe(0.62);
  });

  it('shares one tickers request across the refreshers of a cycle', async () => {
    serve(ticker());
    await getZmrQuote();
    await getZmrQuote();
    await getZmrQuote();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('three calls after one failure make one upstream request', async () => {
    get.mockRejectedValue(new Error('down'));
    expect(await getZmrQuote()).toBeNull();
    expect(await getZmrQuote()).toBeNull();
    expect(await getZmrQuote()).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
    expect(isZmrDegraded()).toBe(true);
  });

  it('negative-caches a non-array body too, then retries after noirTradeCacheMs', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    get.mockResolvedValueOnce(axiosResponse({ error: 'maintenance' }));
    await getZmrQuote();
    await getZmrQuote();
    await getZmrQuote();
    expect(get).toHaveBeenCalledTimes(1);

    jest.setSystemTime(1_000_000 + config.noirTradeCacheMs);
    serve(ticker());
    expect((await getZmrQuote())?.price).toBe(0.6);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('skips null and non-object elements', async () => {
    serve(null, 5, 'x', ticker());
    expect((await getZmrQuote())?.price).toBe(0.6);
  });

  it('serves the last good quote on a junk ticker or an outage, flagged degraded', async () => {
    serve(ticker());
    await getZmrQuote();

    serve(ticker({ last_price: '0' }));
    expect((await nextFetch())?.price).toBe(0.6);
    expect(isZmrDegraded()).toBe(true);

    get.mockRejectedValueOnce(new Error('down'));
    expect((await nextFetch())?.price).toBe(0.6);
    expect(isZmrDegraded()).toBe(true);
  });

  it('drops the last good quote once it is older than zmrLastGoodMaxAgeMs', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    serve(ticker());
    await getZmrQuote();

    jest.setSystemTime(1_000_000 + config.zmrLastGoodMaxAgeMs + 1);
    expect(hasZmrQuote()).toBe(false);
    get.mockRejectedValueOnce(new Error('down'));
    expect(await nextFetch()).toBeNull();
  });

  it('returns null with nothing ever accepted', async () => {
    serve(btcTicker());
    expect(await getZmrQuote()).toBeNull();
    expect(isZmrDegraded()).toBe(true);
    expect(hasZmrQuote()).toBe(false);
  });

  describe('jump guard against the last accepted price', () => {
    const at = (p: string) => ticker({
      last_price: p, bid: p, ask: p, high: '', low: '',
    });

    it('accepts moves within zmrMaxJumpRatio at once', async () => {
      serve(at('0.6'));
      await getZmrQuote();
      serve(at('0.85'));
      expect((await nextFetch())?.price).toBe(0.85);
      expect(isZmrDegraded()).toBe(false);
    });

    it('holds a big jump back until it persists for zmrJumpConfirmRuns fetches', async () => {
      serve(at('0.6'));
      await getZmrQuote();
      serve(at('2'));
      expect((await nextFetch())?.price).toBe(0.6);
      expect(isZmrDegraded()).toBe(true);
      serve(at('2.1'));
      expect((await nextFetch())?.price).toBe(0.6);
      serve(at('1.95'));
      expect((await nextFetch())?.price).toBe(1.95);
      expect(isZmrDegraded()).toBe(false);
    });

    it('counts a cycle\'s shared fetch once, not once per refresher', async () => {
      serve(at('0.6'));
      await getZmrQuote();
      serve(at('2'));
      await nextFetch();
      expect(await getZmrQuote()).toMatchObject({ price: 0.6 });
      expect(await getZmrQuote()).toMatchObject({ price: 0.6 });
      expect(isZmrDegraded()).toBe(true);
    });

    it('restarts the count when the jump does not hold within zmrJumpConfirmRatio', async () => {
      serve(at('0.6'));
      await getZmrQuote();
      serve(at('2'));
      await nextFetch();
      serve(at('2'));
      await nextFetch();
      serve(at('3')); // > 10% from 2: a new candidate, count 1
      expect((await nextFetch())?.price).toBe(0.6);
      serve(at('3'));
      expect((await nextFetch())?.price).toBe(0.6);
      serve(at('3'));
      expect((await nextFetch())?.price).toBe(3);
    });

    it('restarts the count after a rejected ticker or an outage', async () => {
      serve(at('0.6'));
      await getZmrQuote();
      serve(at('2'));
      await nextFetch();
      serve(at('2'));
      await nextFetch();
      get.mockRejectedValueOnce(new Error('down'));
      await nextFetch();
      serve(at('2'));
      expect((await nextFetch())?.price).toBe(0.6);
    });

    it('takes a jump at once when there is no last good price', async () => {
      serve(at('2'));
      expect((await getZmrQuote())?.price).toBe(2);
    });
  });

  // The review's attack: self-trade at 50 USDT/ZMR (about 70x) with a
  // 1-tick book around it.
  describe('review scenario: a self-trade at 50 USDT', () => {
    const attack = (volume: string) => ticker({
      last_price: '50', bid: '49.99', ask: '50.01', high: '50', target_volume: volume,
    });

    it('is rejected with only 25 USDT of volume', async () => {
      serve(ticker());
      await getZmrQuote();
      serve(attack('25'));
      expect((await nextFetch())?.price).toBe(0.6);
      expect(rejectReason(attack('25'))).toBe('too little volume in 24h');
    });

    it('with enough volume, is held back for zmrJumpConfirmRuns - 1 fetches', async () => {
      serve(ticker());
      await getZmrQuote();
      for (let i = 1; i < config.zmrJumpConfirmRuns; i += 1) {
        serve(attack('300'));
        // eslint-disable-next-line no-await-in-loop
        expect((await nextFetch())?.price).toBe(0.6);
      }
    });

    it('a wide spread around it is rejected outright', () => {
      expect(rejectReason(ticker({
        last_price: '50', bid: '0.01', ask: '100', high: '50', target_volume: '300',
      }))).toBe('spread too wide');
    });
  });

  describe('zmrRow', () => {
    const quote = {
      price: 0.6, volume: 2736.72, high: 0.81, low: 0.31,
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
      expect(zmrRow(quote, 100_000, 0.99)!.volume).toBeCloseTo(2709.3528);
      expect(zmrRow(quote, 100_000, undefined)!.rates.usd).toBeCloseTo(0.6);
    });

    it('returns null without a quote or a Bitcoin price', () => {
      expect(zmrRow(null, 100_000, 1)).toBeNull();
      expect(zmrRow(quote, undefined, 1)).toBeNull();
      expect(zmrRow(quote, 0, 1)).toBeNull();
    });
  });

  it('zmrMarket converts the 24h USDT volume to USD like zmrRow', () => {
    const quote = {
      price: 0.6, volume: 10, high: 1, low: 0.5,
    };
    expect(zmrMarket(quote, 0.99)).toEqual({
      supply: 0, volume: 9.9, change: 0, market: 0,
    });
    expect(zmrMarket(quote, 0.99)!.volume).toBe(zmrRow(quote, 100_000, 0.99)!.volume);
    expect(zmrMarket(quote, undefined)!.volume).toBe(10);
    expect(zmrMarket(null, 1)).toBeNull();
  });
});
