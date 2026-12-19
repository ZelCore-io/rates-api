// Explicit factories rather than automocks, matching zelcoreRatesV2.spec.ts:
// loading the real provider modules builds an AxiosWrapper at import time,
// which these tests don't need.
// NoirTrade (ZMR) is covered by tests/zecnero.spec.ts; keep it off the network here.
jest.mock('../src/services/zecnero', () => ({
  ...jest.requireActual('../src/services/zecnero'),
  getZmrQuote: jest.fn(async () => null),
  isZmrDegraded: jest.fn(() => false),
}));
jest.mock('../src/services/providers', () => ({
  __esModule: true,
  CoinGecko: { getInstance: jest.fn() },
  BitPay: { getInstance: jest.fn() },
  CryptoCompare: { getInstance: jest.fn() },
  LiveCoinWatch: { getInstance: jest.fn() },
}));

// eslint-disable-next-line import/first
import {
  CoinGecko, BitPay, CryptoCompare, LiveCoinWatch,
} from '../src/services/providers';
// eslint-disable-next-line import/first
import { getAll } from '../src/services/zelcoreRates';
// eslint-disable-next-line import/first
import { getZmrQuote, isZmrDegraded } from '../src/services/zecnero';

const MockedCoinGecko = CoinGecko as jest.Mocked<typeof CoinGecko>;
const MockedBitPay = BitPay as jest.Mocked<typeof BitPay>;
const MockedCryptoCompare = CryptoCompare as jest.Mocked<typeof CryptoCompare>;
const MockedLiveCoinWatch = LiveCoinWatch as jest.Mocked<typeof LiveCoinWatch>;

beforeEach(() => {
  MockedBitPay.getInstance.mockReturnValue({
    getFiatRates: jest.fn().mockRejectedValue(new Error('down')),
  } as never);
  MockedCoinGecko.getInstance.mockReturnValue({
    getExchangeRates: jest.fn().mockRejectedValue(new Error('down')),
  } as never);
  MockedCryptoCompare.getInstance.mockReturnValue({
    getMarketData: jest.fn().mockRejectedValue(new Error('down')),
  } as never);
  MockedLiveCoinWatch.getInstance.mockReturnValue({
    getExchangeRates: jest.fn().mockRejectedValue(new Error('down')),
  } as never);
});

afterEach(() => jest.clearAllMocks());

// The markets and v2 refreshers already ask CryptoCompare for this ticker
// list as 'BTC,USD'. Asking for the same pair makes this a cache hit instead
// of a second upstream request per TTL against a quota-bound key.
it('shares the BTC,USD CryptoCompare request with the other refreshers', async () => {
  const getMarketData = jest.fn().mockResolvedValue({
    QTUM: { BTC: { PRICE: 0.00003 }, USD: { PRICE: 2.5 } },
    XEM: { USD: { PRICE: 0.01 } },
  });
  MockedCryptoCompare.getInstance.mockReturnValue({ getMarketData } as never);

  const result = await getAll();

  expect(getMarketData).toHaveBeenCalledTimes(1);
  expect(getMarketData).toHaveBeenCalledWith(expect.anything(), 'BTC,USD');
  expect(result[1].QTUM).toBe(0.00003);
  expect(result[1]).not.toHaveProperty('XEM');
  expect(result[2].errors).not.toHaveProperty('cryptocompare');
});

it('keeps CoinGecko ONG and GLINK prices when CryptoCompare is down', async () => {
  MockedCoinGecko.getInstance.mockReturnValue({
    getExchangeRates: jest.fn().mockResolvedValue([
      { symbol: 'ong', current_price: 9.7e-7 },
      { symbol: 'glink', current_price: 1.27e-8 },
    ]),
  } as never);

  const result = await getAll();

  expect(result[2].errors.cryptocompare).toBe(true);
  expect(result[1].ONG).toBe(9.7e-7);
  expect(result[1].GLINK).toBe(1.27e-8);
});

it('still prefers the CryptoCompare ONGAS and TENT prices when they exist', async () => {
  MockedCoinGecko.getInstance.mockReturnValue({
    getExchangeRates: jest.fn().mockResolvedValue([
      { symbol: 'ong', current_price: 9.7e-7 },
      { symbol: 'glink', current_price: 1.27e-8 },
    ]),
  } as never);
  MockedCryptoCompare.getInstance.mockReturnValue({
    getMarketData: jest.fn().mockResolvedValue({
      ONGAS: { BTC: { PRICE: 9.8e-7 }, USD: { PRICE: 0.08 } },
      TENT: { BTC: { PRICE: 1.3e-8 }, USD: { PRICE: 0.001 } },
    }),
  } as never);

  const result = await getAll();

  expect(result[1].ONG).toBe(9.8e-7);
  expect(result[1].GLINK).toBe(1.3e-8);
});

describe('fiat rates', () => {
  const BP = [
    { code: 'BTC', name: 'Bitcoin', rate: 1 },
    { code: 'USD', name: 'US Dollar', rate: 59388.6 },
    { code: 'EUR', name: 'Eurozone Euro', rate: 54663.6 },
  ];

  beforeEach(() => {
    MockedBitPay.getInstance.mockReturnValue({ getFiatRates: jest.fn().mockResolvedValue(BP) } as never);
  });

  it('serves CoinGecko fiat rates over BitPay', async () => {
    MockedCoinGecko.getInstance.mockReturnValue({
      getExchangeRates: jest.fn().mockRejectedValue(new Error('down')),
      getBtcExchangeRates: jest.fn().mockResolvedValue({ usd: 59943.2, eur: 55165.6 }),
    } as never);

    const result = await getAll();

    expect(result[0].find((r) => r.code === 'USD')?.rate).toBe(59943.2);
    expect(result[2].errors).not.toHaveProperty('coingeckoFiat');
  });

  it('keeps raw BitPay when exchange_rates fails', async () => {
    MockedCoinGecko.getInstance.mockReturnValue({
      getExchangeRates: jest.fn().mockRejectedValue(new Error('down')),
      getBtcExchangeRates: jest.fn().mockRejectedValue(new Error('down')),
    } as never);

    const result = await getAll();

    expect(result[0]).toEqual(BP);
    expect(result[2].errors.coingeckoFiat).toBe(true);
  });
});

describe('Zecnero (NoirTrade) rate', () => {
  const quote = {
    price: 0.6, volume: 2736, high: 0.81, low: 0.31,
  };

  it('serves ZMR as its USDT price times the USDT rate in BTC', async () => {
    MockedCoinGecko.getInstance.mockReturnValue({
      getExchangeRates: jest.fn().mockResolvedValue([{ symbol: 'usdt', current_price: 0.00001 }]),
      getBtcExchangeRates: jest.fn().mockRejectedValue(new Error('down')),
    } as never);
    (getZmrQuote as jest.Mock).mockResolvedValueOnce(quote);

    const result = await getAll();

    expect(result[1].ZMR).toBeCloseTo(0.000006);
    expect(result[2].errors).not.toHaveProperty('noirtrade');
  });

  it('uses a quote passed in without fetching one, and a passed null leaves ZMR out', async () => {
    MockedCoinGecko.getInstance.mockReturnValue({
      getExchangeRates: jest.fn().mockResolvedValue([{ symbol: 'usdt', current_price: 0.00001 }]),
      getBtcExchangeRates: jest.fn().mockRejectedValue(new Error('down')),
    } as never);
    (getZmrQuote as jest.Mock).mockClear();
    expect((await getAll(quote))[1].ZMR).toBeCloseTo(0.000006);
    expect((await getAll(null))[1]).not.toHaveProperty('ZMR');
    expect(getZmrQuote).not.toHaveBeenCalled();
  });

  it('leaves ZMR out without a USDT rate', async () => {
    (getZmrQuote as jest.Mock).mockResolvedValueOnce(quote);
    const result = await getAll();
    expect(result[1]).not.toHaveProperty('ZMR');
  });

  it('leaves ZMR out without a quote and flags errors.noirtrade when degraded', async () => {
    (isZmrDegraded as jest.Mock).mockReturnValueOnce(true);
    const result = await getAll();
    expect(result[1]).not.toHaveProperty('ZMR');
    expect(result[2].errors.noirtrade).toBe(true);
  });
});
