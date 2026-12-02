import { buildFiatRates } from '../src/services/fiatRates';
import type { ICurrencyRate } from '../src/types';

// BitPay and CoinGecko quotes captured on 2026-12-02: BitPay ran ~0.93% under
// CoinGecko in every currency.
const BP: ICurrencyRate[] = [
  { code: 'BTC', name: 'Bitcoin', rate: 1 },
  { code: 'USD', name: 'US Dollar', rate: 59388.6 },
  { code: 'EUR', name: 'Eurozone Euro', rate: 54663.6 },
  { code: 'QAR', name: 'Qatari Riyal', rate: 216000 },
  { code: 'ETH_arb', name: 'Ether (Arbitrum)', rate: 35.3 },
];
const CG: Record<string, number> = { usd: 59943.2, eur: 55165.6, eth: 35.683 };
const k = 59943.2 / 59388.6;

const rateOf = (fiat: ICurrencyRate[], code: string) => fiat.find((r) => r.code === code)?.rate;

describe('buildFiatRates', () => {
  it('uses CoinGecko values for codes it lists', () => {
    const { fiat, source } = buildFiatRates(BP, CG, null);
    expect(rateOf(fiat, 'USD')).toBe(59943.2);
    expect(rateOf(fiat, 'EUR')).toBe(55165.6);
    expect(source).toBe('coingecko');
  });

  it('rescales codes CoinGecko does not list', () => {
    const { fiat } = buildFiatRates(BP, CG, null);
    expect(rateOf(fiat, 'QAR')).toBeCloseTo(216000 * k, 6);
    expect(rateOf(fiat, 'ETH_arb')).toBeCloseTo(35.3 * k, 9);
  });

  it('keeps BTC at 1 and BitPay codes, order and names', () => {
    const { fiat } = buildFiatRates(BP, CG, null);
    expect(fiat.map((r) => r.code)).toEqual(BP.map((r) => r.code));
    expect(fiat.map((r) => r.name)).toEqual(BP.map((r) => r.name));
    expect(rateOf(fiat, 'BTC')).toBe(1);
  });

  it('rescales everything from the markets BTC/USD when exchange_rates is missing', () => {
    const { fiat, source } = buildFiatRates(BP, null, 59943.2);
    expect(rateOf(fiat, 'USD')).toBeCloseTo(59943.2, 6);
    expect(rateOf(fiat, 'EUR')).toBeCloseTo(54663.6 * k, 6);
    expect(rateOf(fiat, 'BTC')).toBe(1);
    expect(source).toBe('bitpay-rescaled');
  });

  it('returns BitPay unchanged with no CoinGecko data', () => {
    const { fiat, source } = buildFiatRates(BP, null, null);
    expect(fiat).toEqual(BP);
    expect(source).toBe('bitpay');
  });

  it('skips the factor outside 0.95–1.05', () => {
    const doubled = buildFiatRates(BP, null, 59388.6 * 2);
    expect(doubled.fiat).toEqual(BP);
    expect(doubled.source).toBe('bitpay');

    const lowUsd = buildFiatRates(BP, { usd: 59388.6 * 0.9, eur: 55165.6 }, null);
    expect(rateOf(lowUsd.fiat, 'USD')).toBe(59388.6);
    expect(rateOf(lowUsd.fiat, 'EUR')).toBe(55165.6);
    expect(lowUsd.source).toBe('bitpay');
  });

  it('rejects a CoinGecko value more than 5% from rescaled BitPay', () => {
    const { fiat } = buildFiatRates(BP, { ...CG, eur: 55165.6 * 1.2 }, null);
    expect(rateOf(fiat, 'EUR')).toBeCloseTo(54663.6 * k, 6);
  });

  it('ignores non-numeric and non-positive CoinGecko values', () => {
    [0, NaN, null as never, '55165.6' as never].forEach((bad) => {
      const { fiat } = buildFiatRates(BP, { ...CG, eur: bad }, null);
      expect(rateOf(fiat, 'EUR')).toBeCloseTo(54663.6 * k, 6);
    });
  });

  it('applies no factor when BitPay has no USD row', () => {
    const noUsd = BP.filter((r) => r.code !== 'USD');
    const { fiat, source } = buildFiatRates(noUsd, CG, null);
    expect(rateOf(fiat, 'QAR')).toBe(216000);
    expect(rateOf(fiat, 'EUR')).toBe(55165.6);
    expect(source).toBe('bitpay');
  });

  it('returns an empty list for an empty BitPay list', () => {
    expect(buildFiatRates([], CG, 59943.2)).toEqual({ fiat: [], source: 'bitpay' });
  });

  it('does not mutate its input', () => {
    const before = JSON.parse(JSON.stringify(BP));
    buildFiatRates(BP, CG, null);
    expect(BP).toEqual(before);
  });
});
