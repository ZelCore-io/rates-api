/* eslint-disable no-underscore-dangle */
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type { AxiosResponse } from 'axios';
import { AxiosWrapper } from '../src/lib/axios';
import { NoirTrade } from '../src/services/providers/noirTrade';
import type { NoirTradeTicker } from '../src/services/providers/noirTrade';
import {
  MAX_CHANGE_FACTOR, _resetZmrHistoryForTests, bucketTrades, changePct, closeZmrHistory, getSamples, maybePrefill, needsPrefill,
  openZmrHistory, prefillFromTrades, prune, recordZmrSample, sampleNear, toSample, warmStart, zmrChanges,
} from '../src/services/zmrHistory';
import {
  _clearZmrForTests, getZmrQuote, hasZmrQuote, startZmrHistory, zmrMarket, zmrRow,
} from '../src/services/zecnero';
import config from '../config';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

const axiosResponse = <T>(data: T): AxiosResponse<T> => ({
  data, status: 200, statusText: 'OK', headers: {}, config: {} as AxiosResponse<T>['config'],
});

const ticker = (over: Partial<NoirTradeTicker> = {}): NoirTradeTicker => ({
  ticker_id: 'ZMR_USDT',
  base_currency: 'ZMR',
  target_currency: 'USDT',
  last_price: '0.6',
  base_volume: '4422.0',
  target_volume: '2736.72',
  bid: '0.600000',
  ask: '0.619842',
  high: '0.809998',
  low: '0.31',
  ...over,
});

const trade = (price: string, ts: number) => ({
  trade_id: ts, price, base_volume: '1', target_volume: price, trade_timestamp: String(ts), type: 'buy',
});

describe('zmrHistory', () => {
  let dir: string;
  let file: string;
  let get: jest.SpyInstance;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zmr-history-'));
    file = path.join(dir, 'data', 'rates-history.sqlite');
    _resetZmrHistoryForTests();
    _clearZmrForTests();
    NoirTrade.getInstance()._clearCacheForTests();
    get = jest.spyOn(AxiosWrapper.prototype, 'get');
  });

  afterEach(() => {
    _resetZmrHistoryForTests();
    jest.restoreAllMocks();
    jest.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Records an own sample at each of `points` ([ms before NOW, usd]), oldest first. */
  const seed = (points: [number, number][]) => points.forEach(([ago, usd]) => recordZmrSample(usd, usd / 100_000, NOW - ago));

  describe('change math', () => {
    it('is (current / past - 1) * 100, in percent like CoinGecko', () => {
      expect(changePct(0.66, 0.6)).toBeCloseTo(10);
      expect(changePct(0.3, 0.6)).toBeCloseTo(-50);
    });

    it('gives change24h from the sample nearest 24 h ago and no change7d without a week of history', () => {
      seed([[DAY + 40 * MIN, 0.5], [DAY - 10 * MIN, 0.6], [HOUR, 0.65]]);
      const c = zmrChanges(0.66, NOW);
      expect(c.change24h).toBeCloseTo(10); // 0.6 is 10 min off 24 h ago, 0.5 is 40 min off
      expect(c).not.toHaveProperty('change7d');
    });

    it('gives change7d from the sample nearest 7 d ago', () => {
      seed([[7 * DAY + 2 * HOUR, 0.3], [DAY, 0.6]]);
      const c = zmrChanges(0.6, NOW);
      expect(c.change24h).toBeCloseTo(0);
      expect(c.change7d).toBeCloseTo(100);
    });

    it('keeps change24h 0 and omits change7d when nothing is within tolerance', () => {
      seed([[DAY + 61 * MIN, 0.5], [7 * DAY + 3 * HOUR + MIN, 0.3]]);
      expect(zmrChanges(0.6, NOW)).toEqual({ change24h: 0 });
    });

    it(`treats a reference over ${MAX_CHANGE_FACTOR}x away from the price as missing`, () => {
      seed([[7 * DAY, 99], [DAY, 0.000000001]]);
      expect(zmrChanges(0.6, NOW)).toEqual({ change24h: 0 });
      _resetZmrHistoryForTests();
      seed([[7 * DAY, 0.000000001], [DAY, 99]]);
      expect(zmrChanges(0.6, NOW)).toEqual({ change24h: 0 });
      _resetZmrHistoryForTests();
      seed([[7 * DAY, 1.2], [DAY, 0.3]]); // exactly 2x and 1/2x: still given
      const c = zmrChanges(0.6, NOW);
      expect(c.change24h).toBeCloseTo(100);
      expect(c.change7d).toBeCloseTo(-50);
    });

    it('ignores a junk current price', () => {
      seed([[DAY, 0.5]]);
      expect(zmrChanges(Number.NaN, NOW)).toEqual({ change24h: 0 });
      expect(zmrChanges(1e12, NOW)).toEqual({ change24h: 0 });
    });
  });

  describe('sample selection', () => {
    it('picks the closest sample within the tolerance, on either side', () => {
      seed([[DAY + 40 * MIN, 0.4], [DAY - 15 * MIN, 0.5]]);
      expect(sampleNear(NOW - DAY, HOUR)?.usd).toBe(0.5);
      expect(sampleNear(NOW - DAY, 10 * MIN)).toBeNull();
    });

    it('stores at most one own sample per sample period', () => {
      recordZmrSample(0.5, null, NOW);
      recordZmrSample(0.9, null, NOW + 5 * MIN);
      recordZmrSample(0.6, null, NOW + config.zmrHistorySampleMs);
      expect(getSamples().map((s) => s.usd)).toEqual([0.5, 0.6]);
    });

    it('refuses an out-of-bounds price', () => {
      recordZmrSample(0, null, NOW);
      recordZmrSample(1000, null, NOW);
      expect(getSamples()).toHaveLength(0);
    });
  });

  describe('pruning', () => {
    it('drops samples past ~8 days and hourly rows past a year', () => {
      openZmrHistory(file, NOW - 9 * DAY);
      recordZmrSample(0.4, null, NOW - 9 * DAY);
      recordZmrSample(0.5, null, NOW - 2 * DAY);
      const raw = new Database(file);
      raw.prepare(`INSERT INTO price_hourly (coin, hour_ts, open_usd, usd, btc, samples, source)
        VALUES ('zecnero', ?, 0.1, 0.1, NULL, 1, 'rates-api')`).run(NOW - 366 * DAY);
      prune(NOW);
      expect(getSamples().map((s) => s.usd)).toEqual([0.5]);
      expect(raw.prepare('SELECT COUNT(*) n FROM price_samples').get()).toEqual({ n: 1 });
      const hours = raw.prepare('SELECT hour_ts FROM price_hourly ORDER BY hour_ts').all() as { hour_ts: number }[];
      // The 9-day-old hour is kept (a year of hourly rows), the 366-day-old one is not.
      expect(hours.map((h) => h.hour_ts)).toEqual([NOW - 9 * DAY]);
      raw.close();
    });
  });

  describe('persistence', () => {
    it('round-trips samples through the SQLite file and rolls closed hours up', () => {
      openZmrHistory(file, NOW - 3 * HOUR);
      recordZmrSample(0.5, 0.000005, NOW - 3 * HOUR);
      recordZmrSample(0.55, 0.0000055, NOW - 2 * HOUR - 30 * MIN);
      recordZmrSample(0.6, 0.000006, NOW);
      closeZmrHistory();
      _resetZmrHistoryForTests();
      openZmrHistory(file, NOW);
      expect(getSamples()).toEqual([
        {
          ts: NOW - 3 * HOUR, usd: 0.5, usdt: 0.5, btc: 0.000005, source: 'rates-api',
        },
        {
          ts: NOW - 2 * HOUR - 30 * MIN, usd: 0.55, usdt: 0.55, btc: 0.0000055, source: 'rates-api',
        },
        {
          ts: NOW, usd: 0.6, usdt: 0.6, btc: 0.000006, source: 'rates-api',
        },
      ]);
      const raw = new Database(file, { readonly: true });
      expect(raw.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(raw.prepare('SELECT hour_ts, open_usd, usd, samples, source FROM price_hourly ORDER BY hour_ts').all()).toEqual([
        {
          hour_ts: NOW - 3 * HOUR, open_usd: 0.5, usd: 0.55, samples: 2, source: 'rates-api',
        },
      ]);
      raw.close();
    });

    it('reads change7d from the hourly table once the samples are pruned', () => {
      openZmrHistory(file, NOW);
      const raw = new Database(file);
      // The hour starting 7 d 1 h ago closes exactly 7 d ago.
      raw.prepare(`INSERT INTO price_hourly (coin, hour_ts, open_usd, usd, btc, samples, source)
        VALUES ('zecnero', ?, 0.2, 0.4, NULL, 6, 'rates-api')`).run(NOW - 7 * DAY - HOUR);
      raw.close();
      expect(zmrChanges(0.6, NOW).change7d).toBeCloseTo(50);
    });

    it('omits change7d when the hourly close 7 d ago is an outlier', () => {
      openZmrHistory(file, NOW);
      const raw = new Database(file);
      raw.prepare(`INSERT INTO price_hourly (coin, hour_ts, open_usd, usd, btc, samples, source)
        VALUES ('zecnero', ?, 99, 99, NULL, 1, 'noirtrade-trades')`).run(NOW - 7 * DAY - HOUR);
      raw.close();
      expect(zmrChanges(0.6, NOW)).toEqual({ change24h: 0 });
    });

    it('adds the usdt column to a file created before it existed, and warms only from rows that have it', () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const old = new Database(file);
      old.exec(`CREATE TABLE price_samples (coin TEXT NOT NULL, ts INTEGER NOT NULL, usd REAL NOT NULL, btc REAL,
        source TEXT NOT NULL, PRIMARY KEY (coin, ts)) WITHOUT ROWID`);
      old.prepare("INSERT INTO price_samples VALUES ('zecnero', ?, 0.6, NULL, 'rates-api')").run(NOW - 10 * MIN);
      old.close();
      openZmrHistory(file, NOW);
      expect(getSamples()).toEqual([{
        ts: NOW - 10 * MIN, usd: 0.6, usdt: null, btc: null, source: 'rates-api',
      }]);
      expect(warmStart(NOW)).toBeNull(); // no USDT price: a cold start
      recordZmrSample(1.2, null, NOW, 0.6);
      _resetZmrHistoryForTests();
      openZmrHistory(file, NOW);
      expect(getSamples().map((s) => s.usdt)).toEqual([null, 0.6]);
    });

    it('drops junk rows read back from the file', () => {
      openZmrHistory(file, NOW);
      recordZmrSample(0.5, null, NOW - HOUR);
      const raw = new Database(file);
      const ins = raw.prepare('INSERT INTO price_samples (coin, ts, usd, btc, source) VALUES (?, ?, ?, ?, ?)');
      ins.run('zecnero', NOW - 2 * HOUR, -1, null, 'rates-api');
      ins.run('zecnero', NOW - 3 * HOUR, 0.5, null, 'someone-else');
      ins.run('zecnero', NOW + DAY, 0.5, null, 'rates-api');
      ins.run('zecnero', NOW - 4 * HOUR, 'abc', null, 'rates-api');
      ins.run('bitcoin', NOW - 5 * HOUR, 0.5, null, 'rates-api');
      raw.close();
      _resetZmrHistoryForTests();
      openZmrHistory(file, NOW);
      expect(getSamples().map((s) => s.ts)).toEqual([NOW - HOUR]);
      expect(toSample({
        ts: 1.5, usd: 0.5, btc: null, source: 'rates-api',
      }, NOW)).toBeNull();
      expect(toSample(null, NOW)).toBeNull();
    });

    it('starts empty on a missing file and creates it', () => {
      openZmrHistory(file, NOW);
      expect(getSamples()).toHaveLength(0);
      expect(fs.existsSync(file)).toBe(true);
    });

    it('moves a corrupt file aside and starts a new one', () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'this is not a database'.repeat(100));
      openZmrHistory(file, NOW);
      expect(getSamples()).toHaveLength(0);
      expect(fs.readdirSync(path.dirname(file)).some((f) => f.startsWith('rates-history.sqlite.corrupt-'))).toBe(true);
      recordZmrSample(0.5, null, NOW);
      _resetZmrHistoryForTests();
      openZmrHistory(file, NOW);
      expect(getSamples()).toHaveLength(1);
    });

    it('keeps only the newest few quarantined files', () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      [1, 2, 3, 4].forEach((n) => {
        fs.writeFileSync(`${file}.corrupt-${NOW - n * HOUR}`, 'old');
        fs.writeFileSync(`${file}.corrupt-${NOW - n * HOUR}-wal`, 'old');
      });
      fs.writeFileSync(file, 'this is not a database'.repeat(100));
      openZmrHistory(file, NOW);
      expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-')).sort()).toEqual([
        `rates-history.sqlite.corrupt-${NOW - 2 * HOUR}`, `rates-history.sqlite.corrupt-${NOW - 2 * HOUR}-wal`,
        `rates-history.sqlite.corrupt-${NOW - HOUR}`, `rates-history.sqlite.corrupt-${NOW - HOUR}-wal`,
        `rates-history.sqlite.corrupt-${NOW}`,
      ].sort());
    });

    it('leaves the file alone on an error that is not corruption, and keeps history in memory', () => {
      fs.mkdirSync(file, { recursive: true }); // a directory where the file should be: SQLITE_CANTOPEN
      fs.writeFileSync(path.join(file, 'keep'), 'x');
      openZmrHistory(file, NOW);
      expect(fs.statSync(file).isDirectory()).toBe(true);
      expect(fs.existsSync(path.join(file, 'keep'))).toBe(true);
      expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-'))).toEqual([]);
      recordZmrSample(0.5, null, NOW);
      expect(getSamples()).toHaveLength(1);
    });

    it('keeps history in memory when the file cannot be opened', () => {
      const blocker = path.join(dir, 'not-a-dir');
      fs.writeFileSync(blocker, 'x'); // a file where the data dir should be
      openZmrHistory(path.join(blocker, 'rates-history.sqlite'), NOW);
      recordZmrSample(0.5, null, NOW);
      expect(getSamples()).toHaveLength(1);
    });

    it('keeps history in memory when better-sqlite3 fails to load', () => {
      jest.isolateModules(() => {
        jest.doMock('better-sqlite3', () => { throw new Error('native module missing'); });
        // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
        const h = require('../src/services/zmrHistory') as typeof import('../src/services/zmrHistory');
        expect(() => h.openZmrHistory(file, NOW)).not.toThrow();
        h.recordZmrSample(0.5, null, NOW - DAY);
        expect(h.zmrChanges(0.6, NOW).change24h).toBeCloseTo(20);
        expect(fs.existsSync(file)).toBe(false);
      });
      jest.dontMock('better-sqlite3');
    });
  });

  describe('NoirTrade trades prefill', () => {
    it('buckets valid trades into sample periods (median per bucket) and drops junk', () => {
      const step = config.zmrHistorySampleMs;
      const b0 = Math.floor((NOW - DAY) / step) * step;
      const body = {
        buy: [
          trade('0.5', b0 + MIN), trade('0.7', b0 + 2 * MIN), trade('0.6', b0 + 3 * MIN),
          trade('0.4', b0 + step + MIN),
          trade('abc', b0 + 2 * step), trade('-1', b0 + 2 * step), trade('500', b0 + 2 * step),
          { price: '0.5', trade_timestamp: 'soon' }, null, 'x', trade('0.5', NOW + HOUR),
          trade('0.5', NOW - 9 * DAY), trade('0.5', NOW + MIN), // too old; bucket still open
        ],
        sell: [trade('0.8', b0 + step + 2 * MIN)],
      };
      expect(bucketTrades(body, NOW + 5 * MIN)).toEqual([
        {
          ts: b0, usd: 0.6, usdt: 0.6, btc: null, source: 'noirtrade-trades',
        },
        {
          ts: b0 + step, usd: 0.6000000000000001, usdt: 0.6000000000000001, btc: null, source: 'noirtrade-trades',
        },
      ]);
      expect(bucketTrades(null, NOW)).toEqual([]);
      expect(bucketTrades({ buy: 'x' }, NOW)).toEqual([]);
    });

    it('fills gaps without overwriting our own samples, and change24h then reads them', async () => {
      openZmrHistory(file, NOW);
      const step = config.zmrHistorySampleMs;
      const own = Math.floor((NOW - DAY) / step) * step + MIN;
      recordZmrSample(0.9, null, own);
      get.mockResolvedValueOnce(axiosResponse({
        buy: [trade('0.3', own + MIN), trade('0.5', NOW - DAY - 3 * step)],
        sell: [],
      }));
      expect(await prefillFromTrades(NOW)).toBe(1);
      expect(get).toHaveBeenCalledWith('historical_trades', expect.objectContaining({
        params: { ticker_id: 'ZMR_USDT', limit: 500 },
        headers: { 'User-Agent': 'rates-api/1.0' },
      }));
      expect(getSamples().map((s) => [s.usd, s.source])).toEqual([[0.5, 'noirtrade-trades'], [0.9, 'rates-api']]);
      const raw = new Database(file, { readonly: true });
      expect(raw.prepare('SELECT source, COUNT(*) n FROM price_samples GROUP BY source ORDER BY source').all())
        .toEqual([{ source: 'noirtrade-trades', n: 1 }, { source: 'rates-api', n: 1 }]);
      raw.close();
    });

    it('drops an in-bounds outlier trade before bucketing', () => {
      const step = config.zmrHistorySampleMs;
      const b0 = Math.floor((NOW - DAY) / step) * step;
      const body = {
        buy: [trade('0.6', b0 - step + MIN), trade('0.000000001', b0 + MIN), trade('0.62', b0 + step + MIN)],
        sell: [trade('99', b0 + 2 * step + MIN), trade('0.58', b0 + 3 * step + MIN), trade('0.95', b0 + 3 * step + 2 * MIN)],
      };
      // Median of all six is 0.61; 1e-9, 99 and 0.95 (+56%) are past zmrMaxJumpRatio of it.
      expect(bucketTrades(body, NOW).map((s) => [s.ts, s.usd])).toEqual([
        [b0 - step, 0.6], [b0 + step, 0.62], [b0 + 3 * step, 0.58],
      ]);
    });

    it('a 1e-9 or a 99 print about 24 h ago does not reach change24h or the hourly table', async () => {
      openZmrHistory(file, NOW);
      const step = config.zmrHistorySampleMs;
      const b0 = Math.floor((NOW - DAY) / step) * step;
      const fill = [];
      for (let t = NOW - 2 * DAY; t < NOW - DAY - HOUR; t += step) fill.push(trade('0.6', t));
      get.mockResolvedValueOnce(axiosResponse({
        buy: [...fill, trade('0.000000001', b0 + MIN), trade('0.59', b0 - 2 * step + MIN)],
        sell: [trade('99', b0 + step + MIN), trade('0.61', b0 + 3 * step + MIN)],
      }));
      expect(await prefillFromTrades(NOW)).toBeGreaterThan(0);
      expect(getSamples().every((s) => s.usd > 0.5 && s.usd < 0.7)).toBe(true);
      const c = zmrChanges(0.6, NOW);
      expect(Math.abs(c.change24h)).toBeLessThan(5);
      const raw = new Database(file, { readonly: true });
      const hourly = raw.prepare('SELECT open_usd, usd FROM price_hourly').all() as { open_usd: number; usd: number }[];
      raw.close();
      expect(hourly.length).toBeGreaterThan(0);
      expect(hourly.every((h) => h.open_usd > 0.5 && h.open_usd < 0.7 && h.usd > 0.5 && h.usd < 0.7)).toBe(true);
    });

    it('survives an outage or a junk body', async () => {
      get.mockRejectedValueOnce(new Error('down'));
      expect(await prefillFromTrades(NOW)).toBe(0);
      NoirTrade.getInstance()._clearCacheForTests();
      get.mockResolvedValueOnce(axiosResponse('<html>'));
      expect(await prefillFromTrades(NOW)).toBe(0);
      expect(getSamples()).toHaveLength(0);
    });

    it('needsPrefill: empty, short or gappy history needs it; full 24 h does not', () => {
      expect(needsPrefill(NOW)).toBe(true);
      for (let t = NOW - DAY - 30 * MIN; t <= NOW; t += config.zmrHistorySampleMs) recordZmrSample(0.5, null, t);
      expect(needsPrefill(NOW)).toBe(false);
      expect(needsPrefill(NOW + 2 * HOUR)).toBe(true); // a gap since the last sample
    });

    it('maybePrefill only runs once history is opened, and at most once per cache period', async () => {
      expect(maybePrefill(NOW)).toBeNull();
      openZmrHistory(file, NOW);
      get.mockResolvedValue(axiosResponse({ buy: [], sell: [] }));
      const run = maybePrefill(NOW);
      expect(run).not.toBeNull();
      await run;
      expect(maybePrefill(NOW + MIN)).toBeNull();
      expect(maybePrefill(NOW + config.noirTradeTradesCacheMs)).not.toBeNull();
    });
  });

  describe('warm cold start', () => {
    it('serves ZMR on the first in-band fetch after a restart with recent samples', async () => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      openZmrHistory(file, NOW - 20 * MIN);
      recordZmrSample(0.61, null, NOW - 20 * MIN);
      recordZmrSample(0.6, null, NOW - 10 * MIN);
      _resetZmrHistoryForTests();
      get.mockImplementation(async (url: string) => (url === 'tickers'
        ? axiosResponse([ticker()])
        : axiosResponse({ buy: [], sell: [] })));
      startZmrHistory(file, NOW);
      expect(warmStart(NOW)?.price).toBeCloseTo(0.605);
      const quote = await getZmrQuote();
      expect(quote?.price).toBeCloseTo(0.6);
      expect(hasZmrQuote()).toBe(true);
    });

    it('warms the anchor with the stored USDT price, not the USD one', () => {
      recordZmrSample(1.2, null, NOW - 20 * MIN, 0.6); // USDT at 2 USD
      recordZmrSample(1.22, null, NOW - 10 * MIN, 0.61);
      expect(warmStart(NOW)?.price).toBeCloseTo(0.605);
    });

    it('zmrRow stores the ticker USDT price alongside the USD one', async () => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      get.mockImplementation(async (url: string) => (url === 'tickers'
        ? axiosResponse([ticker()])
        : axiosResponse({ buy: [], sell: [] })));
      recordZmrSample(0.6, null, NOW - 10 * MIN);
      startZmrHistory(file, NOW);
      const quote = await getZmrQuote();
      expect(quote).not.toBeNull();
      zmrRow(quote, 100_000, 2);
      const own = getSamples().find((s) => s.ts === NOW)!;
      expect(own.usd).toBeCloseTo(2 * quote!.price);
      expect(own.usdt).toBeCloseTo(quote!.price);
    });

    it('keeps the junk guards: a far-off price is still held back', async () => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      openZmrHistory(file, NOW - 10 * MIN);
      recordZmrSample(0.2, null, NOW - 10 * MIN);
      _resetZmrHistoryForTests();
      get.mockImplementation(async (url: string) => (url === 'tickers'
        ? axiosResponse([ticker()])
        : axiosResponse({ buy: [], sell: [] })));
      startZmrHistory(file, NOW);
      expect(await getZmrQuote()).toBeNull();
    });

    it('does not warm from samples older than the warm window (cold start applies)', async () => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      openZmrHistory(file, NOW - HOUR);
      recordZmrSample(0.6, null, NOW - HOUR);
      _resetZmrHistoryForTests();
      get.mockImplementation(async (url: string) => (url === 'tickers'
        ? axiosResponse([ticker()])
        : axiosResponse({ buy: [], sell: [] })));
      startZmrHistory(file, NOW);
      expect(getSamples()).toHaveLength(1);
      expect(warmStart(NOW)).toBeNull();
      expect(await getZmrQuote()).toBeNull();
    });
  });

  describe('rows', () => {
    it('zmrRow and zmrMarket carry the history changes; zmrRow records fresh prices only', async () => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
      openZmrHistory(file, NOW);
      seed([[7 * DAY, 0.4], [DAY, 0.5]]);
      const quote = {
        price: 0.6, volume: 10, high: 0, low: 0,
      };
      // No fetch yet: degraded, so nothing is recorded.
      const row = zmrRow(quote, 100_000, 1)!;
      expect(row.change24h).toBeCloseTo(20);
      expect(row.change7d).toBeCloseTo(50);
      expect(getSamples()).toHaveLength(2);
      const market = zmrMarket(quote, 1)!;
      expect(market.change).toBeCloseTo(20);
      expect(market.change7d).toBeCloseTo(50);
    });
  });
});
