import type { AxiosResponse } from 'axios';

const axiosResponse = <T>(data: T): AxiosResponse<T> => ({
  data,
  status: 200,
  statusText: 'OK',
  headers: {},
  config: {} as AxiosResponse<T>['config'],
});

/** The provider is a singleton holding its own cache, so isolate per test. */
async function loadIsolated() {
  jest.resetModules();
  const { AxiosWrapper } = await import('../src/lib/axios');
  const getSpy = jest.spyOn(AxiosWrapper.prototype, 'get');
  const { CoinGecko } = await import('../src/services/providers/coinGecko');
  return { CoinGecko, getSpy };
}

const EXCHANGE_RATES = {
  rates: {
    usd: {
      name: 'US Dollar', unit: '$', value: 59943.2, type: 'fiat',
    },
    eth: {
      name: 'Ether', unit: 'ETH', value: 35.683, type: 'crypto',
    },
  },
};

describe('CoinGecko getBtcExchangeRates', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('maps exchange_rates to code → value', async () => {
    const { CoinGecko, getSpy } = await loadIsolated();
    getSpy.mockResolvedValue(axiosResponse(EXCHANGE_RATES));

    const result = await CoinGecko.getInstance().getBtcExchangeRates();

    expect(result).toEqual({ usd: 59943.2, eth: 35.683 });
    expect(getSpy.mock.calls[0][0]).toBe('exchange_rates');
  });

  it('serves a second call from cache', async () => {
    const { CoinGecko, getSpy } = await loadIsolated();
    getSpy.mockResolvedValue(axiosResponse(EXCHANGE_RATES));
    const cg = CoinGecko.getInstance();

    await cg.getBtcExchangeRates();
    await cg.getBtcExchangeRates();

    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it('throws when the body has no rates', async () => {
    const { CoinGecko, getSpy } = await loadIsolated();
    getSpy.mockResolvedValue(axiosResponse({}));

    await expect(CoinGecko.getInstance().getBtcExchangeRates()).rejects.toThrow();
  });
});
