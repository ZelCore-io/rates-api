# Fiat rates from CoinGecko, BitPay as fallback

Date: 2026-12-02. Size: small change.

## Why

A customer reported that ZelCore showed BTC at $58,262 when the market was about $58,850. Wallets
compute every fiat price as `fiat[code].rate` (fiat units per 1 BTC) × `crypto[coin].rates.btc`.
The `fiat` list comes from BitPay, which quotes BTC about 1% below market in every currency it
lists. On 2026-12-02 BitPay was 0.65–1.0% below CoinGecko's `/exchange_rates` for every currency
(USD 0.9907, EUR 0.9909, GBP 0.9907, ETH 0.9893, BRL 0.9930). So every coin, balance and portfolio
total in ZelCore desktop, mobile and the extension reads about 1% low.

## Goals

- Fiat rates in `/v2/rates` and v1 `/rates` match market: USD within ~0.1% of CoinGecko's BTC/USD.
- Keep all 195 currency codes BitPay lists today, in the same order, with the same names.
- If CoinGecko can't serve, prices keep flowing from BitPay: corrected if we have any CoinGecko
  BTC price, raw if we don't.

## Non-goals

- No wallet change. Clients keep reading the same fields.
- No new currency codes. CoinGecko codes that BitPay doesn't list (sats, bits, xdr, …) are not added.
- No change to the `crypto` rows, the markets endpoints or the Blockbook fiat route.
- BitPay being down stays as today (see "Left as is").

## Anti-goals

- A currency someone picked showing $0 or vanishing from the list.
- A bad CoinGecko quote distorting every price.

## Approaches

1. Rescale BitPay's list by one factor (CoinGecko BTC/USD ÷ BitPay BTC/USD). Keeps all codes, but
   currencies where BitPay's forex is off (BRL, MXN, EGP, ILS) stay up to ~0.3% off.
2. Replace the list with CoinGecko's `/exchange_rates`. Only 97 codes; ~100 currencies would show $0.
3. **Chosen (owner, 2026-12-02):** CoinGecko's rate for each code it has, BitPay rescaled by the
   factor for the rest, BitPay as fallback when CoinGecko can't serve.

## Design

A new pure function (e.g. `src/services/fiatRates.ts`) takes BitPay's list, CoinGecko's
exchange rates (or null) and CoinGecko's BTC/USD from the markets rows (or null), and returns the
list plus which source was used. Both `zelcoreRatesV2.getAll()` and `zelcoreRates` call it.

- **Source of CoinGecko rates:** `GET /exchange_rates` on the pro API, through the existing
  `CoinGecko` provider and its 1-minute cache. One extra call per minute.
- **Per code**, in BitPay's order:
  - `BTC` stays 1.
  - CoinGecko lists the code (case-insensitive): use CoinGecko's `value`.
  - Otherwise: BitPay's rate × factor, where factor = CoinGecko USD ÷ BitPay USD.
- **Fallbacks:**
  - `/exchange_rates` fails: factor = CoinGecko `bitcoin` USD price from the markets rows ÷ BitPay
    USD, applied to every code.
  - Neither CoinGecko source: BitPay unchanged (today's behaviour).
  - Each fallback logs and sets an error flag (e.g. `errors.coingeckoFiat = true`).
- **Sanity checks:** use the factor only if it lies in 0.95–1.05; outside that, skip the
  correction. Use a CoinGecko per-code value only if it is a finite positive number within ±5% of
  BitPay's rescaled rate; otherwise use the rescaled BitPay rate for that code.

## Left as is (pre-existing)

When BitPay fails, `fiat` is empty and `apiServices.serviceRefresher` skips the whole `/v2/rates`
update for that cycle (the `fiat.length > 20` guard), so the last good payload keeps being served.
Building a CoinGecko-only list there is unsafe because `mergeDeep` merges `fiat` by position.

## Left to the builder

File and function names, the exact error-flag key, how v1 gets the CoinGecko BTC/USD price, and
test layout (jest, following `tests/zelcoreRatesV2.spec.ts`).
