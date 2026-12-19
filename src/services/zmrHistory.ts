import fs from 'fs';
import path from 'path';
import type BetterSqlite3 from 'better-sqlite3';
import config from '../../config';
import * as log from '../lib/log';
import { NOIRTRADE_TRADES_LIMIT, NoirTrade } from './providers/noirTrade';

/**
 * ZMR price history, for its 24 h and 7 d change.
 *
 * No aggregator lists ZMR, so nobody gives us its change: we keep our own
 * history in a local SQLite file (`config.ratesHistoryDbFile`, gitignored, one
 * per server) and survive restarts with it. Two tables, both keyed by coin so
 * other coins can use them later:
 *
 * - `price_samples`: one accepted price per `config.zmrHistorySampleMs`
 *   (source `rates-api`), plus NoirTrade trades bucketed to the same cadence
 *   (source `noirtrade-trades`) to fill what we did not see ourselves. Kept
 *   `config.zmrHistoryMaxAgeMs` (~8 days). The 24 h and 7 d changes read it.
 * - `price_hourly`: each closed hour rolled up from the samples (open and
 *   close USD, last BTC, sample count). Kept 365 days. A 7 d lookup that the
 *   samples can't answer falls back to it.
 *
 * The samples are mirrored in memory (about 1,200 rows), so building a row
 * never touches the disk. Writes are synchronous but tiny and happen on the
 * background refresher, never in a request handler. better-sqlite3 is a
 * native module: when it can't load or the file can't be opened, history
 * stays in memory only and everything else keeps working.
 */
export const HISTORY_COIN = 'zecnero';
const ZMR_PAIR = 'ZMR_USDT';
const HOUR_MS = 60 * 60 * 1000;
const YEAR_MS = 365 * 24 * HOUR_MS;
/** We ask NoirTrade for `NOIRTRADE_TRADES_LIMIT` trades; the limit may count
 * per side, so buy and sell together are capped at twice that. */
const MAX_TRADES = 2 * NOIRTRADE_TRADES_LIMIT;
/**
 * A change whose reference price is more than this factor away from the
 * current price (under price / 2 or over price * 2) is not given: one stray
 * print must not show as a +1e10 % or -99 % change in the wallet.
 */
export const MAX_CHANGE_FACTOR = 2;
/** At most this many quarantined files (`<file>.corrupt-<ms>`) are kept. */
const KEEP_QUARANTINED = 3;

export type SampleSource = 'rates-api' | 'noirtrade-trades';

export interface PriceSample {
  /** Epoch ms. */
  ts: number;
  usd: number;
  /** The ZMR/USDT price `usd` came from; `null` on rows stored before it was kept. */
  usdt: number | null;
  /** `null` for prefilled trades: NoirTrade gives no BTC price. */
  btc: number | null;
  source: SampleSource;
}

export interface ZmrChanges {
  /** Percent, like CoinGecko's `price_change_percentage_24h`; 0 when unknown. */
  change24h: number;
  /** Percent; absent until 7 days of history exist. */
  change7d?: number;
}

let db: BetterSqlite3.Database | null = null;
/** `hourlyNear`'s query, prepared once per open file. */
let hourlyStmt: BetterSqlite3.Statement | null = null;
let samples: PriceSample[] = [];
/** Time of the newest own (`rates-api`) sample; -Infinity when none. */
let lastOwnTs = -Infinity;
/** Start of each hour whose samples changed and that may need rolling up. */
let dirtyHours = new Set<number>();
let lastPrune = 0;
let lastPrefillAttempt = 0;
let prefilling: Promise<number> | null = null;
/** Set by `openZmrHistory`: prefills only run once history was started. */
let started = false;

export function closeZmrHistory(): void {
  try {
    db?.close();
  } catch (e) {
    log.error(e);
  }
  db = null;
  hourlyStmt = null;
}

// eslint-disable-next-line no-underscore-dangle, @typescript-eslint/naming-convention
export function _resetZmrHistoryForTests(): void {
  closeZmrHistory();
  samples = [];
  lastOwnTs = -Infinity;
  dirtyHours = new Set();
  lastPrune = 0;
  lastPrefillAttempt = 0;
  prefilling = null;
  started = false;
}

/** The in-memory samples, oldest first. */
export function getSamples(): readonly PriceSample[] {
  return samples;
}

const hourOf = (ts: number): number => Math.floor(ts / HOUR_MS) * HOUR_MS;

const median = (xs: number[]): number => {
  const s = [...xs].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** A finite number from a decimal string or a number; NaN for anything else. */
const num = (v: unknown): number => {
  if (typeof v !== 'string' && typeof v !== 'number') return NaN;
  if (typeof v === 'string' && v.trim() === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

const validUsd = (usd: unknown): usd is number => typeof usd === 'number'
  && Number.isFinite(usd) && usd > config.zmrMinPriceUsdt && usd < config.zmrMaxPriceUsdt;

/**
 * A row read back from the file as a sample, or `null` when it is junk: the
 * file is local but treated as untrusted (hand edits, a bad write, another
 * version of the schema).
 */
export function toSample(row: unknown, now: number): PriceSample | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const {
    ts, usd, usdt, btc, source,
  } = r;
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return null;
  if (ts < now - config.zmrHistoryMaxAgeMs || ts > now + 5 * 60 * 1000) return null;
  if (!validUsd(usd)) return null;
  if (usdt !== null && usdt !== undefined && !validUsd(usdt)) return null;
  if (btc !== null && !(typeof btc === 'number' && Number.isFinite(btc) && btc > 0)) return null;
  if (source !== 'rates-api' && source !== 'noirtrade-trades') return null;
  return {
    ts, usd, usdt: (usdt ?? null) as number | null, btc: btc as number | null, source,
  };
}

/** A file whose `quick_check` fails: corrupt, so it is moved aside. */
class QuickCheckError extends Error {}

/** True for an open error that means the file itself is unusable (not busy, locked or unreadable). */
const isCorrupt = (e: unknown): boolean => {
  if (e instanceof QuickCheckError) return true;
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB');
};

function initSchema(d: BetterSqlite3.Database): void {
  d.pragma('journal_mode = WAL');
  d.pragma('synchronous = NORMAL');
  const check = d.pragma('quick_check', { simple: true });
  if (check !== 'ok') throw new QuickCheckError(`quick_check: ${String(check)}`);
  d.exec(`
    CREATE TABLE IF NOT EXISTS price_samples (
      coin TEXT NOT NULL,
      ts INTEGER NOT NULL,
      usd REAL NOT NULL,
      usdt REAL,
      btc REAL,
      source TEXT NOT NULL,
      PRIMARY KEY (coin, ts)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS price_hourly (
      coin TEXT NOT NULL,
      hour_ts INTEGER NOT NULL,
      open_usd REAL NOT NULL,
      usd REAL NOT NULL,
      btc REAL,
      samples INTEGER NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY (coin, hour_ts)
    ) WITHOUT ROWID;
  `);
  // Files created before the usdt column existed get it (NULL on old rows).
  const cols = d.prepare('PRAGMA table_info(price_samples)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'usdt')) d.exec('ALTER TABLE price_samples ADD COLUMN usdt REAL');
}

/**
 * Moves a corrupt file aside (with its -wal/-shm), so a fresh one is created,
 * and deletes all but the newest `KEEP_QUARANTINED` files moved aside before.
 */
function quarantine(file: string, now: number): void {
  const suffixes = ['', '-wal', '-shm'];
  suffixes.forEach((suffix) => {
    try {
      if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, `${file}.corrupt-${now}${suffix}`);
    } catch (e) {
      log.error(`ZMR history: could not move ${file}${suffix} aside`);
      log.error(e);
    }
  });
  try {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.corrupt-`;
    const stamps = [...new Set(fs.readdirSync(dir)
      .filter((f) => f.startsWith(prefix))
      .map((f) => /^\d+/.exec(f.slice(prefix.length))?.[0])
      .filter((x): x is string => x !== undefined))]
      .sort((a, b) => Number(b) - Number(a));
    stamps.slice(KEEP_QUARANTINED).forEach((stamp) => suffixes.forEach((suffix) => {
      fs.rmSync(path.join(dir, `${prefix}${stamp}${suffix}`), { force: true });
    }));
  } catch (e) {
    log.error('ZMR history: could not clean up old quarantined files');
    log.error(e);
  }
}

function loadDriver(): typeof BetterSqlite3 | null {
  try {
    // An optionalDependencies entry, so it may be missing: required here, guarded.
    // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires, import/no-extraneous-dependencies
    return require('better-sqlite3') as typeof BetterSqlite3;
  } catch (e) {
    log.error('ZMR history: better-sqlite3 failed to load (run npm install on this server); keeping history in memory only');
    log.error(e);
    return null;
  }
}

/** Runs a write, logging (never throwing) on failure. */
function write(work: (d: BetterSqlite3.Database) => void): void {
  if (!db) return;
  try {
    work(db);
  } catch (e) {
    log.error('ZMR history: write failed');
    log.error(e);
  }
}

/** Drops samples older than `config.zmrHistoryMaxAgeMs` and hourly rows older than a year. */
export function prune(now: number = Date.now()): void {
  lastPrune = now;
  const cutoff = now - config.zmrHistoryMaxAgeMs;
  samples = samples.filter((s) => s.ts >= cutoff);
  write((d) => {
    d.prepare('DELETE FROM price_samples WHERE coin = ? AND ts < ?').run(HISTORY_COIN, cutoff);
    d.prepare('DELETE FROM price_hourly WHERE coin = ? AND hour_ts < ?').run(HISTORY_COIN, now - YEAR_MS);
  });
}

/**
 * Rolls each dirty hour that has closed up into `price_hourly`, recomputed
 * from its samples, so a late prefill into an hour updates it.
 */
export function rollUp(now: number = Date.now()): void {
  const closed = [...dirtyHours].filter((h) => h + HOUR_MS <= now);
  if (!closed.length) return;
  const rows = closed.map((hour) => {
    const inHour = samples.filter((s) => s.ts >= hour && s.ts < hour + HOUR_MS);
    if (!inHour.length) return null;
    const btcs = inHour.filter((s) => s.btc !== null);
    return {
      hour,
      open: inHour[0].usd,
      close: inHour[inHour.length - 1].usd,
      btc: btcs.length ? btcs[btcs.length - 1].btc : null,
      count: inHour.length,
      source: inHour.some((s) => s.source === 'rates-api') ? 'rates-api' : 'noirtrade-trades',
    };
  });
  if (db) {
    write((d) => {
      const upsert = d.prepare(`INSERT INTO price_hourly (coin, hour_ts, open_usd, usd, btc, samples, source)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (coin, hour_ts) DO UPDATE SET open_usd = excluded.open_usd, usd = excluded.usd,
          btc = excluded.btc, samples = excluded.samples, source = excluded.source`);
      d.transaction(() => {
        rows.forEach((r) => {
          if (r) upsert.run(HISTORY_COIN, r.hour, r.open, r.close, r.btc, r.count, r.source);
        });
      })();
    });
  }
  closed.forEach((h) => dirtyHours.delete(h));
}

function insert(batch: PriceSample[], replace: boolean): void {
  write((d) => {
    const stmt = d.prepare(`INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO price_samples (coin, ts, usd, usdt, btc, source) VALUES (?, ?, ?, ?, ?, ?)`);
    d.transaction(() => batch.forEach((s) => stmt.run(HISTORY_COIN, s.ts, s.usd, s.usdt, s.btc, s.source)))();
  });
}

function addToMemory(batch: PriceSample[]): void {
  const byTs = new Map(samples.map((s) => [s.ts, s]));
  batch.forEach((s) => {
    byTs.set(s.ts, s);
    dirtyHours.add(hourOf(s.ts));
  });
  samples = [...byTs.values()].sort((a, b) => a.ts - b.ts);
}

/**
 * Opens (or creates) the history file and loads the last
 * `config.zmrHistoryMaxAgeMs` of samples into memory. A corrupt file
 * (SQLITE_CORRUPT, SQLITE_NOTADB or a failed quick_check) is moved aside as
 * `<file>.corrupt-<ms>` and a new one is created. Any other error (busy,
 * locked, no access) leaves the file alone. Never throws: on any failure
 * history stays in memory only.
 */
export function openZmrHistory(file: string = config.ratesHistoryDbFile, now: number = Date.now()): void {
  closeZmrHistory();
  started = true;
  const Database = loadDriver();
  if (!Database) return;
  const open = (): BetterSqlite3.Database => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const d = new Database(file);
    try {
      initSchema(d);
      return d;
    } catch (e) {
      d.close();
      throw e;
    }
  };
  try {
    try {
      db = open();
    } catch (e) {
      if (!isCorrupt(e)) throw e;
      log.error(`ZMR history: ${file} is corrupt, starting a new one`);
      log.error(e);
      quarantine(file, now);
      db = open();
    }
    hourlyStmt = db.prepare(`SELECT usd FROM price_hourly WHERE coin = ? AND hour_ts BETWEEN ? AND ?
      ORDER BY ABS(hour_ts + ? - ?) LIMIT 1`);
    const rows = db.prepare('SELECT ts, usd, usdt, btc, source FROM price_samples WHERE coin = ? ORDER BY ts').all(HISTORY_COIN);
    const loaded = rows.map((r) => toSample(r, now)).filter((s): s is PriceSample => s !== null);
    if (loaded.length < rows.length) log.error(`ZMR history: ignored ${rows.length - loaded.length} invalid or expired rows`);
    const byTs = new Map<number, PriceSample>();
    [...samples, ...loaded].forEach((s) => byTs.set(s.ts, s));
    samples = [...byTs.values()].sort((a, b) => a.ts - b.ts);
    samples.forEach((s) => {
      dirtyHours.add(hourOf(s.ts));
      if (s.source === 'rates-api') lastOwnTs = Math.max(lastOwnTs, s.ts);
    });
    log.info(`ZMR history: loaded ${loaded.length} samples from ${file}`);
    prune(now);
    rollUp(now);
  } catch (e) {
    log.error('ZMR history: could not open the history file; keeping history in memory only');
    log.error(e);
    closeZmrHistory();
  }
}

/**
 * Stores an accepted ZMR price, at most one per `config.zmrHistorySampleMs`.
 * Call it only for fresh prices, never for a last-known-good one served
 * during an outage, which would flatten the history. Never throws.
 *
 * @param usdt - The ZMR/USDT price `usd` came from (the warm anchor is in
 *   USDT); `usd` by default, i.e. USDT taken as USD.
 */
export function recordZmrSample(usd: number, btc: number | null, now: number = Date.now(), usdt: number = usd): void {
  if (!validUsd(usd)) return;
  if (now - lastOwnTs < config.zmrHistorySampleMs) return;
  const sample: PriceSample = {
    ts: now,
    usd,
    usdt: validUsd(usdt) ? usdt : null,
    btc: btc !== null && Number.isFinite(btc) && btc > 0 ? btc : null,
    source: 'rates-api',
  };
  lastOwnTs = Math.max(lastOwnTs, now);
  addToMemory([sample]);
  insert([sample], true);
  if (now - lastPrune > HOUR_MS) prune(now);
  rollUp(now);
}

/**
 * NoirTrade's trades as samples: valid trades (ZMR/USDT price within the
 * absolute bounds, timestamp in the history window and not in the future)
 * bucketed into `config.zmrHistorySampleMs` periods, each the median price of
 * its trades at the bucket start. Only closed buckets. USDT is taken as USD.
 * A trade more than `config.zmrMaxJumpRatio` off the median of all of them
 * is dropped first: on a thin book one stray print would otherwise be a
 * whole bucket, and the reference of a change.
 */
export function bucketTrades(body: unknown, now: number = Date.now()): PriceSample[] {
  if (!body || typeof body !== 'object') return [];
  const { buy, sell } = body as { buy?: unknown; sell?: unknown };
  const all = [...(Array.isArray(buy) ? buy : []), ...(Array.isArray(sell) ? sell : [])].slice(0, MAX_TRADES);
  const step = config.zmrHistorySampleMs;
  const valid: { price: number; bucket: number }[] = [];
  all.forEach((t) => {
    if (!t || typeof t !== 'object') return;
    const price = num((t as Record<string, unknown>).price);
    const ts = num((t as Record<string, unknown>).trade_timestamp);
    if (!validUsd(price) || !Number.isSafeInteger(ts)) return;
    if (ts < now - config.zmrHistoryMaxAgeMs || ts > now) return;
    const bucket = Math.floor(ts / step) * step;
    if (bucket + step > now) return;
    valid.push({ price, bucket });
  });
  if (!valid.length) return [];
  const mid = median(valid.map((t) => t.price));
  const buckets = new Map<number, number[]>();
  valid.forEach(({ price, bucket }) => {
    if (Math.abs(price / mid - 1) > config.zmrMaxJumpRatio) return;
    const prices = buckets.get(bucket) ?? [];
    prices.push(price);
    buckets.set(bucket, prices);
  });
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([ts, prices]) => ({
      ts, usd: median(prices), usdt: median(prices), btc: null, source: 'noirtrade-trades' as const,
    }));
}

/**
 * True when the samples of the last 24 h have a gap over
 * `config.zmrHistoryMaxGapMs` or don't reach back to 24 h ago.
 */
export function needsPrefill(now: number = Date.now()): boolean {
  const from = now - 24 * HOUR_MS;
  const times = samples.filter((s) => s.ts >= from - config.zmrChange24hToleranceMs).map((s) => s.ts);
  if (!times.length || times[0] > from) return true;
  return [...times, now].some((t, i, a) => i > 0 && t - a[i - 1] > config.zmrHistoryMaxGapMs);
}

/**
 * Fills the history from NoirTrade's trades: each bucket with no sample of
 * ours (or an earlier prefill) in it is added. Returns how many were added.
 * Never throws.
 */
export async function prefillFromTrades(now: number = Date.now()): Promise<number> {
  try {
    const body = await NoirTrade.getInstance().getHistoricalTrades(ZMR_PAIR);
    const step = config.zmrHistorySampleMs;
    const taken = new Set(samples.map((s) => Math.floor(s.ts / step) * step));
    const fresh = bucketTrades(body, now).filter((s) => !taken.has(s.ts));
    if (fresh.length) {
      addToMemory(fresh);
      insert(fresh, false);
      rollUp(now);
      log.info(`ZMR history: prefilled ${fresh.length} samples from NoirTrade trades`);
    }
    return fresh.length;
  } catch (e) {
    log.error('NoirTrade historical_trades error');
    log.error(e);
    return 0;
  }
}

/**
 * Starts a prefill in the background when history was opened, `needsPrefill`, and none ran in
 * the last `config.noirTradeTradesCacheMs`. Returns it (for tests), or `null`.
 */
export function maybePrefill(now: number = Date.now()): Promise<number> | null {
  if (!started || prefilling || !needsPrefill(now) || now - lastPrefillAttempt < config.noirTradeTradesCacheMs) return null;
  lastPrefillAttempt = now;
  prefilling = prefillFromTrades(now).finally(() => { prefilling = null; });
  return prefilling;
}

/** The sample closest to `target`, within `tolerance` of it; `null` if none. */
export function sampleNear(target: number, tolerance: number): PriceSample | null {
  let best: PriceSample | null = null;
  samples.forEach((s) => {
    const d = Math.abs(s.ts - target);
    if (d <= tolerance && (!best || d < Math.abs(best.ts - target))) best = s;
  });
  return best;
}

/** The close of the hourly row whose close is nearest `target`, within `tolerance`. */
function hourlyNear(target: number, tolerance: number): number | null {
  if (!hourlyStmt) return null;
  try {
    // An hour's close price is at the end of that hour.
    const row = hourlyStmt.get(HISTORY_COIN, target - tolerance - HOUR_MS, target + tolerance - HOUR_MS, HOUR_MS, target) as { usd: unknown } | undefined;
    return row && validUsd(row.usd) ? row.usd : null;
  } catch (e) {
    log.error(e);
    return null;
  }
}

/** Percent change from `past` to `current`. */
export const changePct = (current: number, past: number): number => (current / past - 1) * 100;

/** A reference price within `MAX_CHANGE_FACTOR` of the current one (bounds included). */
const sane = (current: number, past: number): boolean => past >= current / MAX_CHANGE_FACTOR
  && past <= current * MAX_CHANGE_FACTOR;

/**
 * ZMR's 24 h and 7 d change for a current USD price, from the history: the
 * sample closest to 24 h ago (within `config.zmrChange24hToleranceMs`) and to
 * 7 d ago (within `config.zmrChange7dToleranceMs`, else the hourly table).
 * A change with no reference price, or one more than `MAX_CHANGE_FACTOR` away
 * from the current price, is 0 (24 h) or absent (7 d).
 */
export function zmrChanges(currentUsd: number, now: number = Date.now()): ZmrChanges {
  const out: ZmrChanges = { change24h: 0 };
  if (!validUsd(currentUsd)) return out;
  const day = sampleNear(now - 24 * HOUR_MS, config.zmrChange24hToleranceMs);
  if (day && sane(currentUsd, day.usd)) out.change24h = changePct(currentUsd, day.usd);
  const weekTarget = now - 7 * 24 * HOUR_MS;
  const week = sampleNear(weekTarget, config.zmrChange7dToleranceMs)?.usd
    ?? hourlyNear(weekTarget, config.zmrChange7dToleranceMs);
  if (week !== null && sane(currentUsd, week)) out.change7d = changePct(currentUsd, week);
  return out;
}

/**
 * The ZMR/USDT price to warm the anchor with after a restart: the median of
 * our own samples from the last `config.zmrWarmStartMaxAgeMs`, with the
 * newest one's time; `null` when there are none (a cold start then applies).
 * It is in USDT, like the anchor, not USD.
 */
export function warmStart(now: number = Date.now()): { price: number; at: number } | null {
  const recent = samples.filter((s): s is PriceSample & { usdt: number } => s.source === 'rates-api'
    && s.usdt !== null && now - s.ts <= config.zmrWarmStartMaxAgeMs && s.ts <= now);
  if (!recent.length) return null;
  return { price: median(recent.map((s) => s.usdt)), at: recent[recent.length - 1].ts };
}
