/* eslint-disable no-underscore-dangle */
import http from 'http';
import type { AddressInfo } from 'net';
import type { AxiosResponse } from 'axios';
import { AxiosWrapper } from '../src/lib/axios';
import { NoirTrade } from '../src/services/providers/noirTrade';
import type { NoirTradeTicker } from '../src/services/providers/noirTrade';
import {
  _clearZmrForTests, getZmrQuote, hasZmrQuote, isZmrDegraded, rejectReason, zmrMarket, zmrRow,
} from '../src/services/zecnero';
import config from '../config';
import { _resetZmrHistoryForTests } from '../src/services/zmrHistory';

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
    _resetZmrHistoryForTests();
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

  /** Serves `row` on zmrColdStartRuns fetches, enough to clear a cold start. */
  const warm = async (row: unknown = ticker()) => {
    let quote = null;
    for (let i = 0; i < config.zmrColdStartRuns; i += 1) {
      serve(row);
      // eslint-disable-next-line no-await-in-loop
      quote = await nextFetch();
    }
    return quote;
  };

  it('reads ZMR_USDT from the public tickers with a generic User-Agent, a 1 MB cap and a total time bound', async () => {
    const quote = await warm(ticker());
    expect(quote).toEqual({
      price: 0.6, volume: 2736.7193959999977, high: 0.809998, low: 0.31,
    });
    expect(isZmrDegraded()).toBe(false);
    expect(hasZmrQuote()).toBe(true);
    expect(get).toHaveBeenCalledWith('tickers', {
      headers: { 'User-Agent': 'rates-api/1.0' },
      maxContentLength: 1024 * 1024,
      maxBodyLength: 1024 * 1024,
      signal: expect.any(AbortSignal),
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
    expect((await warm(ticker({ last_price: '0.65', bid: '0.6', ask: '0.62' })))?.price).toBe(0.62);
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
    await getZmrQuote();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('skips null and non-object elements', async () => {
    let quote = null;
    for (let i = 0; i < config.zmrColdStartRuns; i += 1) {
      serve(null, 5, 'x', ticker());
      // eslint-disable-next-line no-await-in-loop
      quote = await nextFetch();
    }
    expect(quote?.price).toBe(0.6);
  });

  it('serves the last good quote on a junk ticker or an outage, flagged degraded', async () => {
    await warm();

    serve(ticker({ last_price: '0' }));
    expect((await nextFetch())?.price).toBe(0.6);
    expect(isZmrDegraded()).toBe(true);

    get.mockRejectedValueOnce(new Error('down'));
    expect((await nextFetch())?.price).toBe(0.6);
    expect(isZmrDegraded()).toBe(true);
  });

  it('drops the last good quote once it is older than zmrLastGoodMaxAgeMs (24 h), then needs a cold start again', async () => {
    expect(config.zmrLastGoodMaxAgeMs).toBe(24 * 60 * 60 * 1000);
    jest.useFakeTimers({ now: 1_000_000 });
    await warm();

    jest.setSystemTime(1_000_000 + config.zmrLastGoodMaxAgeMs + 1);
    expect(hasZmrQuote()).toBe(false);
    get.mockRejectedValueOnce(new Error('down'));
    expect(await nextFetch()).toBeNull();
    serve(ticker());
    expect(await nextFetch()).toBeNull();
    expect((await warm())?.price).toBe(0.6);
  });

  it('returns null with nothing ever accepted', async () => {
    serve(btcTicker());
    expect(await getZmrQuote()).toBeNull();
    expect(isZmrDegraded()).toBe(true);
    expect(hasZmrQuote()).toBe(false);
  });

  describe('cold start', () => {
    it(`serves nothing until zmrColdStartRuns (${config.zmrColdStartRuns}) consistent fetches`, async () => {
      expect(config.zmrColdStartRuns).toBe(5);
      for (let i = 1; i < config.zmrColdStartRuns; i += 1) {
        serve(ticker());
        // eslint-disable-next-line no-await-in-loop
        expect(await nextFetch()).toBeNull();
        expect(isZmrDegraded()).toBe(true);
        expect(hasZmrQuote()).toBe(false);
      }
      serve(ticker());
      expect((await nextFetch())?.price).toBe(0.6);
      expect(isZmrDegraded()).toBe(false);
    });

    describe('needs zmrColdStartRuns of the last 2 * zmrColdStartRuns - 1 fetches', () => {
      const at = (p: string) => ticker({
        last_price: p, bid: p, ask: p, high: '', low: '',
      });
      const fetches = async (p: string | Error, n: number) => {
        let quote;
        for (let i = 0; i < n; i += 1) {
          if (p instanceof Error) get.mockRejectedValueOnce(new Error(p.message));
          else serve(at(p));
          // eslint-disable-next-line no-await-in-loop
          quote = await nextFetch();
        }
        return quote;
      };

      it('counts only prices within zmrJumpConfirmRatio; other fetches in between do not restart it', async () => {
        expect(await fetches('5', config.zmrColdStartRuns - 1)).toBeNull();
        expect(await fetches('0.6', config.zmrColdStartRuns - 1)).toBeNull(); // 4 and 4
        serve(ticker({ last_price: '0' }));
        expect(await nextFetch()).toBeNull();
        expect(await fetches(new Error('down'), 1)).toBeNull();
        expect(hasZmrQuote()).toBe(false);
        // 5 of the last 9 fetches at 0.6: 5,5,0.6,0.6,0.6,0.6,rejected,outage,0.6
        expect((await fetches('0.6', 1))?.price).toBe(0.6);
      });

      it('lets fetches older than the last 2 * zmrColdStartRuns - 1 drop out', async () => {
        expect(await fetches('0.6', config.zmrColdStartRuns - 1)).toBeNull();
        expect(await fetches(new Error('down'), config.zmrColdStartRuns)).toBeNull();
        expect(await fetches('0.6', config.zmrColdStartRuns - 1)).toBeNull();
        expect((await fetches('0.6', 1))?.price).toBe(0.6);
      });
    });
  });

  describe('jump guard against the anchor (median of the last zmrAnchorSamples accepted prices)', () => {
    const at = (p: number) => ticker({
      last_price: String(p), bid: String(p), ask: String(p), high: '', low: '',
    });
    let now = 1_000_000;
    /** One fetch a minute, as in production (noirTradeCacheMs). */
    const step = async (row: unknown) => {
      now += 60_000;
      jest.setSystemTime(now);
      // A new error object per fetch, as a real failed request gives.
      if (row instanceof Error) get.mockRejectedValueOnce(new Error(row.message));
      else serve(row);
      return (await nextFetch())?.price;
    };
    const steps = async (row: unknown, n: number) => {
      let price;
      for (let i = 0; i < n; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        price = await step(row);
      }
      return price;
    };

    beforeEach(async () => {
      now = 1_000_000;
      jest.useFakeTimers({ now });
      expect(await steps(at(0.65), config.zmrColdStartRuns)).toBe(0.65);
    });

    /** A ticker an attacker leaves behind after one print at `p`: the bid
     * is cancelled, so the spread is too wide and the fetch is rejected. */
    const cancelled = (p: number) => ticker({
      last_price: String(p), bid: String(p / 2), ask: String(p), high: '', low: '',
    });

    it('config: 30 accepted samples, ±50%, 15 of the last 29 fetches within ±10%', () => {
      expect(config.zmrAnchorSamples).toBe(30);
      expect(config.zmrMaxJumpRatio).toBe(0.5);
      expect(config.zmrJumpConfirmRatio).toBe(0.1);
      expect(config.zmrJumpConfirmRuns).toBe(15);
    });

    it('accepts moves within zmrMaxJumpRatio of the anchor at once', async () => {
      expect(await step(at(0.9))).toBe(0.9);
      expect(isZmrDegraded()).toBe(false);
      expect(await step(at(0.4))).toBe(0.4);
    });

    it('five +49% hops from 0.65 do not reach 2x', async () => {
      const served: number[] = [];
      let p = 0.65;
      for (let i = 0; i < 5; i += 1) {
        p *= 1.49;
        // eslint-disable-next-line no-await-in-loop
        served.push((await step(at(p))) as number);
      }
      expect(Math.max(...served)).toBeLessThan(2 * 0.65);
      expect(served[0]).toBeCloseTo(0.65 * 1.49); // the first hop is in band
      expect(served.slice(1).every((s) => s === served[0])).toBe(true); // the rest are held
    });

    it('five +49% hops from a full set of samples do not reach 2x either', async () => {
      await steps(at(0.65), 30);
      let p = 0.65;
      let top = 0;
      for (let i = 0; i < 5; i += 1) {
        p *= 1.49;
        // eslint-disable-next-line no-await-in-loop
        top = Math.max(top, (await step(at(p))) as number);
      }
      expect(top).toBeLessThan(2 * 0.65);
    });

    it('five -49% hops from 0.65 do not reach half', async () => {
      let p = 0.65;
      let bottom = Infinity;
      for (let i = 0; i < 5; i += 1) {
        p *= 0.51;
        // eslint-disable-next-line no-await-in-loop
        bottom = Math.min(bottom, (await step(at(p))) as number);
      }
      expect(bottom).toBeGreaterThan(0.65 / 2);
    });

    it('accepts a sustained move after zmrJumpConfirmRuns fetches, then follows it', async () => {
      for (let i = 1; i < config.zmrJumpConfirmRuns; i += 1) {
        // Wobbles within ±10% of the first price of the run.
        // eslint-disable-next-line no-await-in-loop
        expect(await step(at(i % 2 ? 2 : 2.15))).toBe(0.65);
        expect(isZmrDegraded()).toBe(true);
      }
      expect(await step(at(2.1))).toBe(2.1);
      expect(isZmrDegraded()).toBe(false);
      // The confirming run is the new anchor: the new level is in band at
      // once, fetch after fetch, with no second confirmation.
      for (const p of [2.05, 2.2, 1.9, 2.3, 2]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await step(at(p))).toBe(p);
        expect(isZmrDegraded()).toBe(false);
      }
      expect(await step(at(0.65))).toBe(2); // and a fall back is a jump now
    });

    it('restarts the count when the jump does not hold within zmrJumpConfirmRatio', async () => {
      await steps(at(2), config.zmrJumpConfirmRuns - 1);
      expect(await step(at(3))).toBe(0.65); // > 10% from 2: a new run, count 1
      expect(await steps(at(3), config.zmrJumpConfirmRuns - 2)).toBe(0.65);
      expect(await step(at(3))).toBe(3);
    });

    it('does not restart the count on a rejected ticker, an outage or an in-band price', async () => {
      await steps(at(2), config.zmrJumpConfirmRuns - 1);
      expect(await step(new Error('down'))).toBe(0.65);
      expect(await step(ticker({ last_price: '0' }))).toBe(0.65);
      expect(await step(at(0.7))).toBe(0.7);
      expect(await step(at(2))).toBe(2); // 15 of the last 18 fetches
    });

    it('never confirms a level that holds under half of the last 29 fetches', async () => {
      // One fetch in three at 2, the rest rejected: at most 10 of any 29.
      for (let i = 0; i < 90; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect(await step(i % 3 ? cancelled(2) : at(2))).toBe(0.65);
      }
    });

    it('counts a cycle\'s shared fetch once, not once per refresher', async () => {
      await steps(at(2), config.zmrJumpConfirmRuns - 1);
      expect(await getZmrQuote()).toMatchObject({ price: 0.65 });
      expect(await getZmrQuote()).toMatchObject({ price: 0.65 });
      expect(await step(at(2))).toBe(2);
    });

    it('keeps the anchor through a long outage: an outage adds no samples', async () => {
      await steps(new Error('down'), 45);
      expect(await step(at(0.65 * 1.49))).toBeCloseTo(0.65 * 1.49);
      expect(await step(at(0.65 * 1.49 * 1.49))).toBeCloseTo(0.65 * 1.49);
    });

    it('keeps the anchor through a gap with no fetches at all', async () => {
      now += 45 * 60_000;
      expect(await step(at(0.65 * 1.49))).toBeCloseTo(0.65 * 1.49);
      expect(await step(at(0.65 * 1.49 * 1.49))).toBeCloseTo(0.65 * 1.49);
    });

    it('moves the anchor only once a price is over half the accepted samples', async () => {
      await steps(at(0.65), 30); // 30 samples at 0.65
      expect(await steps(at(0.95), 15)).toBe(0.95);
      expect(await step(at(1.5))).toBe(0.95); // median still 0.65: held
      expect(await steps(at(0.95), 1)).toBe(0.95); // 16 of 30 at 0.95
      expect(await step(at(1.4))).toBe(1.4);
    });

    // Re-review 2, I1-r2: rejected fetches used to add the served (pumped)
    // price to the anchor, so one accepted print per step ratcheted it.
    it('a +49% print, 20 rejected tickers, then a second +49% hop: the hop is held', async () => {
      const p1 = 0.65 * 1.49;
      expect(await step(at(p1))).toBeCloseTo(p1);
      expect(await steps(cancelled(p1), 20)).toBeCloseTo(p1);
      expect(await step(at(p1 * 1.49))).toBeCloseTo(p1);
      expect(isZmrDegraded()).toBe(true);
    });

    it('the re-review probe (one in-band print, then cancel, repeated) stays at 1.49x after 600 minutes', async () => {
      await steps(at(0.65), 30); // a full set of samples at 0.65
      let served = 0.65;
      let top = 0;
      for (let minute = 0; minute < 600; minute += 1) {
        // Every 17 minutes, one print at 1.49x the price served; the bid is
        // cancelled straight after, so every other fetch is rejected.
        const row = minute % 17 ? cancelled(served) : at(served * 1.49);
        // eslint-disable-next-line no-await-in-loop
        served = (await step(row)) as number;
        top = Math.max(top, served);
      }
      expect(served).toBeCloseTo(0.65 * 1.49);
      expect(top).toBeCloseTo(0.65 * 1.49);
    });

    it('with every other fetch rejected, takes 16 accepted prints at +49% to move the anchor', async () => {
      await steps(at(0.65), 30);
      const p1 = 0.65 * 1.49;
      for (let i = 0; i < 15; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await step(at(p1));
        // eslint-disable-next-line no-await-in-loop
        await steps(cancelled(p1), 5);
      }
      expect(await step(at(p1 * 1.49))).toBeCloseTo(p1); // 15 of 30: held
      expect(await step(at(p1))).toBeCloseTo(p1); // the 16th print
      expect(await step(at(p1 * 1.49))).toBeCloseTo(p1 * 1.49);
    });

    /** The smart attacker of re-review 3 (P1): prints at 1.49x the anchor,
     * one level per step, cancelling the bid in between. Each step must take
     * 16 prints: after 15 the next hop is still held, after 16 it is in band. */
    const ratchet = async (from: number, stepsToRun: number) => {
      let level = from * 1.49;
      for (let k = 0; k < stepsToRun; k += 1) {
        for (let i = 1; i <= 15; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          expect(await step(at(level))).toBeCloseTo(level); // in band: served
          // eslint-disable-next-line no-await-in-loop
          await step(cancelled(level));
        }
        // eslint-disable-next-line no-await-in-loop
        expect(await step(at(level * 1.49))).toBeCloseTo(level); // 15 of 30: held
        // eslint-disable-next-line no-await-in-loop
        expect(await step(at(level))).toBeCloseTo(level); // the 16th print
        level *= 1.49;
      }
      // The next level is in band now: the anchor moved on the 16th print.
      expect(await step(at(level))).toBeCloseTo(level);
    };

    it('from a full anchor, the 16th print at 1.49x the anchor moves it, and again 16 prints later', async () => {
      await steps(at(0.65), 30);
      await ratchet(0.65, 2);
    });

    it('right after a cold start, each 1.5x step also takes 16 prints (the anchor is padded)', async () => {
      // beforeEach confirmed 0.65 from 5 cold-start fetches only.
      await ratchet(0.65, 2);
    });

    describe('an honest price coming back after a pump', () => {
      // The pump is confirmed: the anchor is 2, 3x the honest 0.65.
      beforeEach(async () => {
        expect(await steps(at(2), config.zmrJumpConfirmRuns)).toBe(2);
      });

      it('wins within 15 fetches when nothing interferes', async () => {
        expect(await steps(at(0.65), config.zmrJumpConfirmRuns - 1)).toBe(2);
        expect(await step(at(0.65))).toBe(0.65);
        expect(await step(at(0.7))).toBe(0.7); // and is the anchor from then on
      });

      // Re-review 3, P8: nobody trades after the attacker stops, so the last
      // price stays at the pump print, over 2x the honest book, and every
      // ticker is rejected. The book mid still counts toward the honest level.
      it('wins within 15 fetches on an honest book alone, the last price still at the pump print', async () => {
        const honestBook = ticker({
          last_price: '2', bid: '0.62', ask: '0.70', high: '', low: '',
        });
        expect(rejectReason(honestBook)).toBe('last price far from book');
        expect(await steps(honestBook, config.zmrJumpConfirmRuns - 1)).toBe(2);
        expect(isZmrDegraded()).toBe(true);
        expect(await step(honestBook)).toBeCloseTo(0.66);
        expect(isZmrDegraded()).toBe(false);
        expect(await step(at(0.65))).toBe(0.65); // the honest level is the anchor
      });

      it('never serves a book mid at once, even within the band of the anchor', async () => {
        const book = ticker({
          last_price: '5', bid: '1.9', ask: '2.1', high: '', low: '',
        });
        expect(await step(book)).toBe(2);
        expect(isZmrDegraded()).toBe(true);
      });

      it('is not held off by an attacker print every 14 fetches', async () => {
        // With a reset on every in-band print, one print per 14 fetches would
        // keep the pump forever. Counting 15 of the last 29 ends it.
        let served = 2;
        for (let i = 1; i <= 2 * config.zmrJumpConfirmRuns - 1 && served !== 0.65; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          served = (await step(i % 14 ? at(0.65) : at(2))) as number;
        }
        expect(served).toBe(0.65);
      });

      it('is held off only while the attacker fills over half the fetches, then wins within 15', async () => {
        // Two attacker fetches (an in-band print, then a junk ticker with the
        // bid pulled, rejected) for every honest one: 10 of 29 is no majority.
        const junk = ticker({
          last_price: '0.7', bid: '0.3', ask: '0.7', high: '', low: '',
        });
        for (let i = 0; i < 300; i += 1) {
          const row = [at(2), junk, at(0.65)][i % 3];
          // eslint-disable-next-line no-await-in-loop
          expect(await step(row)).toBe(2);
        }
        let n = 0;
        let served;
        do {
          n += 1;
          // eslint-disable-next-line no-await-in-loop
          served = await step(at(0.65));
        } while (served !== 0.65 && n < 100);
        expect(n).toBeLessThanOrEqual(config.zmrJumpConfirmRuns);
      });
    });
  });

  // The review's attack: self-trade at 50 USDT/ZMR (about 70x) with a
  // 1-tick book around it.
  describe('review scenario: a self-trade at 50 USDT', () => {
    const attack = (volume: string) => ticker({
      last_price: '50', bid: '49.99', ask: '50.01', high: '50', target_volume: volume,
    });

    it('is rejected with only 25 USDT of volume', async () => {
      await warm();
      serve(attack('25'));
      expect((await nextFetch())?.price).toBe(0.6);
      expect(rejectReason(attack('25'))).toBe('too little volume in 24h');
    });

    it('with enough volume, is held back for zmrJumpConfirmRuns - 1 fetches', async () => {
      await warm();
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

    it('treats a "0" 24h high/low as not given', () => {
      expect(rejectReason(ticker({ high: '0', low: '0' }))).toBeNull();
    });
  });

  // A hostile or broken upstream that sends a byte every second never trips
  // axios's idle `timeout`; the AbortSignal bounds the whole request.
  it('cuts a trickling upstream at noirTradeTimeoutMs', async () => {
    get.mockRestore();
    const timers: NodeJS.Timeout[] = [];
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('[');
      timers.push(setInterval(() => res.write(' '), 1000));
    });
    await new Promise<void>((resolve) => { server.listen(0, 'localhost', resolve); });
    const { port } = server.address() as AddressInfo;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nt = NoirTrade.getInstance() as any;
    const original = nt.client;
    nt.client = new AxiosWrapper(`http://localhost:${port}/`, 0, config.noirTradeTimeoutMs);
    const started = Date.now();
    try {
      await expect(nt.getTickers()).rejects.toThrow();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(config.noirTradeTimeoutMs - 100);
      expect(elapsed).toBeLessThan(config.noirTradeTimeoutMs + 1500);
    } finally {
      nt.client = original;
      timers.forEach(clearInterval);
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
    }
  }, 15_000);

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
