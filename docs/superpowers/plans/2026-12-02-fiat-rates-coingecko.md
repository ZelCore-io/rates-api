# Fiat Rates from CoinGecko Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve market-accurate fiat rates (units per 1 BTC) in `/v2/rates` and v1 `/rates`. Today they come from BitPay and run about 1% low.

**Architecture:** A pure function `buildFiatRates` merges BitPay's list with CoinGecko's `/exchange_rates`. It uses CoinGecko's value for each code CoinGecko has and BitPay's rate times a USD-anchored factor for the rest. It falls back to the rescaled or raw BitPay list when CoinGecko can't serve. A new cached CoinGecko provider method fetches `/exchange_rates`, and both rate services call the pure function.

**Tech Stack:** TypeScript, Node, axios via `AxiosWrapper`, `lru-cache`, jest + ts-jest.

**Spec:** `docs/superpowers/specs/2026-12-02-fiat-rates-coingecko-design.md`

## Global Constraints

- Work in the worktree on branch `fix/fiat-rates-coingecko` (off `origin/master`). No lockfile: run `npm install` once before the first test run.
- Output keeps BitPay's codes, order and names exactly. Never add or drop a code.
- `BTC` stays exactly `1`.
- Factor = CoinGecko BTC/USD ÷ BitPay USD rate. Applied only if finite and within `0.95 ≤ factor ≤ 1.05`; otherwise the factor is `1` (no correction).
- A CoinGecko per-code value is used only if it is finite, `> 0`, and within ±5% (`|cg / rescaled − 1| ≤ 0.05`) of that code's rescaled BitPay rate. Otherwise the code gets the rescaled BitPay rate.
- CoinGecko codes are lowercase; match BitPay codes with `code.toLowerCase()`.
- When the result's source is not `coingecko` and BitPay's list is non-empty, set error flag `coingeckoFiat: true` (v2: `errors.coingeckoFiat`; v1: `errors.errors.coingeckoFiat`).
- Leave the BitPay-down paths as they are today (v2 empty `fiat`, v1 `USD 22000` placeholder), apart from the function running over them.
- No absolute local paths in committed files or commit messages. No AI attribution or co-author trailers in commits.
- Never `git add -A`; stage named files only.

## Review Focus

1. CoinGecko `/exchange_rates` returns `null`/`0`/a string for one code: that code alone falls back to rescaled BitPay. Pinned by `buildFiatRates` test "ignores non-numeric and non-positive CoinGecko values" (Task 2).
2. A BitPay code that only differs by case or suffix (`ETH_arb`, `USDC_sol`): no CoinGecko match, so it gets the rescaled BitPay rate. Pinned by "rescales codes CoinGecko does not list" (Task 2).
3. BitPay list has no `USD` row: there's no factor, so every code uses either raw BitPay or a CoinGecko value that passes the ±5% check. Pinned by "applies no factor when BitPay has no USD row" (Task 2).
4. Existing test mocks of `CoinGecko.getInstance()` have no `getBtcExchangeRates`: the services must catch that and still return data. Pinned by running the existing `zelcoreRatesV2.spec.ts` / `zelcoreRates.spec.ts` unchanged (Task 3).
5. CoinGecko's markets USD row disagrees wildly (bad quote, e.g. 2× market): the factor falls outside the band and the list stays raw. Pinned by "skips the factor outside 0.95–1.05" (Task 2).

---

### Task 1: CoinGecko `/exchange_rates` provider method

**Files:**
- Modify: `src/services/providers/coinGecko.ts` (add one public method next to `getSimplePrice`)
- Test: `tests/coinGeckoExchangeRates.spec.ts` (new)

**Interfaces:**
- Produces: `CoinGecko.getInstance().getBtcExchangeRates(): Promise<Record<string, number>>`. Keys are CoinGecko's lowercase codes, values are `rates[code].value` (units per 1 BTC). Throws on HTTP or network failure, or when the body has no `rates` object.

- [ ] **Step 1: Write the failing test.** Mock `AxiosWrapper` the way `tests/cryptoCompareProvider.spec.ts` does. Tests:
  - `it('maps exchange_rates to code → value')`: response `{ rates: { usd: { name: 'US Dollar', unit: '$', value: 59943.2, type: 'fiat' }, eth: { name: 'Ether', unit: 'ETH', value: 35.683, type: 'crypto' } } }` → `expect(result).toEqual({ usd: 59943.2, eth: 35.683 })`; the request endpoint is `'exchange_rates'`.
  - `it('serves a second call from cache')`: two calls → the wrapper's `get` is called once.
  - `it('throws when the body has no rates')`: response `{}` → `rejects.toThrow()`.
- [ ] **Step 2: Run it and check it fails.** `npx jest coinGeckoExchangeRates`: FAIL, `getBtcExchangeRates is not a function`.
- [ ] **Step 3: Implement `public async getBtcExchangeRates(): Promise<Record<string, number>>`.** Use the private `get('exchange_rates')` (the retrying `axiosWrapper`, not `historyClient`) and the instance `cache` under key `'exchange_rates'`, the same way the other cached methods use it. Add a TSDoc comment in the file's style.
- [ ] **Step 4: Run it and check it passes.** `npx jest coinGeckoExchangeRates`: PASS.
- [ ] **Step 5: Commit.**
  ```bash
  git add src/services/providers/coinGecko.ts tests/coinGeckoExchangeRates.spec.ts
  git commit -m "feat(coingecko): fetch BTC exchange rates for fiat"
  ```

### Task 2: `buildFiatRates` pure function

**Files:**
- Create: `src/services/fiatRates.ts`
- Test: `tests/fiatRates.spec.ts`

**Interfaces:**
- Consumes: `ICurrencyRate` from `src/types.ts`.
- Produces:
  ```ts
  export type FiatRatesSource = 'coingecko' | 'bitpay-rescaled' | 'bitpay';
  export interface FiatRatesResult { fiat: ICurrencyRate[]; source: FiatRatesSource }
  export function buildFiatRates(
    bitpay: ICurrencyRate[],
    coingeckoRates: Record<string, number> | null,
    coingeckoBtcUsd: number | null,
  ): FiatRatesResult;
  ```
  - Anchor = `coingeckoRates?.usd` if it is a finite number > 0, else `coingeckoBtcUsd`.
  - `source` is `'coingecko'` when `coingeckoRates` is non-null and the factor was applied, `'bitpay-rescaled'` when only `coingeckoBtcUsd` gave the factor, and `'bitpay'` when no factor was applied.
  - Returns new objects and does not mutate `bitpay`.

- [ ] **Step 1: Write the failing tests.** Fixture `BP = [{code:'BTC',name:'Bitcoin',rate:1},{code:'USD',name:'US Dollar',rate:59388.6},{code:'EUR',name:'Eurozone Euro',rate:54663.6},{code:'QAR',name:'Qatari Riyal',rate:216000},{code:'ETH_arb',name:'Ether (Arbitrum)',rate:35.3}]`, `CG = { usd: 59943.2, eur: 55165.6, eth: 35.683 }`, `k = 59943.2 / 59388.6`.
  - `it('uses CoinGecko values for codes it lists')`: `buildFiatRates(BP, CG, null)` → USD `59943.2`, EUR `55165.6`, `source === 'coingecko'`.
  - `it('rescales codes CoinGecko does not list')`: QAR `toBeCloseTo(216000 * k, 6)`, ETH_arb `toBeCloseTo(35.3 * k, 9)`.
  - `it('keeps BTC at 1 and BitPay codes, order and names')`: `fiat.map(r => r.code)` equals BP's codes; names equal; BTC rate `1`.
  - `it('rescales everything from the markets BTC/USD when exchange_rates is missing')`: `buildFiatRates(BP, null, 59943.2)` → USD `toBeCloseTo(59943.2, 6)`, EUR `toBeCloseTo(54663.6 * k, 6)`, `source === 'bitpay-rescaled'`.
  - `it('returns BitPay unchanged with no CoinGecko data')`: `buildFiatRates(BP, null, null)` → `fiat` deep-equals `BP`, `source === 'bitpay'`.
  - `it('skips the factor outside 0.95–1.05')`: `buildFiatRates(BP, null, 59388.6 * 2)` → `fiat` equals `BP`, `source === 'bitpay'`. Also `buildFiatRates(BP, { usd: 59388.6 * 0.9, eur: 55165.6 }, null)` → USD `59388.6`, EUR `55165.6` (within 5% of raw BitPay 54663.6), `source === 'bitpay'`.
  - `it('rejects a CoinGecko value more than 5% from rescaled BitPay')`: `CG` with `eur: 55165.6 * 1.2` → EUR `toBeCloseTo(54663.6 * k, 6)`.
  - `it('ignores non-numeric and non-positive CoinGecko values')`: `eur` set to `0`, then `NaN`, then `null as never` → EUR is the rescaled BitPay rate each time.
  - `it('applies no factor when BitPay has no USD row')`: BP without USD, `CG` as above → QAR `216000`, EUR `55165.6`, `source === 'bitpay'`.
  - `it('returns an empty list for an empty BitPay list')`: `buildFiatRates([], CG, 59943.2)` → `{ fiat: [], source: 'bitpay' }`.
  - `it('does not mutate its input')`: deep-copy BP before the call and compare after.
- [ ] **Step 2: Run them and check they fail.** `npx jest fiatRates`: FAIL, cannot find module `../src/services/fiatRates`.
- [ ] **Step 3: Implement `buildFiatRates` in `src/services/fiatRates.ts`** following the Global Constraints rules. Top-of-file TSDoc should say why: BitPay quotes BTC ~1% under market in every currency, and wallets multiply these rates by each coin's BTC price.
- [ ] **Step 4: Run them and check they pass.** `npx jest fiatRates`: PASS.
- [ ] **Step 5: Commit.**
  ```bash
  git add src/services/fiatRates.ts tests/fiatRates.spec.ts
  git commit -m "feat: build fiat rates from CoinGecko with BitPay fallback"
  ```

### Task 3: Use it in `/v2/rates` and v1 `/rates`, and commit the spec

**Files:**
- Modify: `src/services/zelcoreRatesV2.ts` (`getAll`: fiat assembly)
- Modify: `src/services/zelcoreRates.ts` (`getAll`: `rates[0]`)
- Test: `tests/zelcoreRatesV2.spec.ts`, `tests/zelcoreRates.spec.ts` (add cases)
- Add: `docs/superpowers/specs/2026-12-02-fiat-rates-coingecko-design.md`, `docs/superpowers/plans/2026-12-02-fiat-rates-coingecko.md`

**Interfaces:**
- Consumes: `getBtcExchangeRates()` (Task 1), `buildFiatRates` (Task 2).
- Produces: no new exports. Response shapes are unchanged apart from the optional `coingeckoFiat` error flag.

- [ ] **Step 1: Write the failing tests.**
  - v2 `it('serves CoinGecko fiat rates over BitPay')`: BitPay returns the Task 2 `BP`; CoinGecko mock has `getBtcExchangeRates` resolving `CG` and `getExchangeRates` rejecting → `result.fiat` USD `59943.2`, no `errors.coingeckoFiat`.
  - v2 `it('rescales BitPay by the markets BTC/USD when exchange_rates fails')`: `getBtcExchangeRates` rejects; `getExchangeRates` resolves a `bitcoin` row (btc call `current_price: 1`, usd call `current_price: 59943.2`) → USD `toBeCloseTo(59943.2, 6)`, `errors.coingeckoFiat === true`.
  - v2 `it('keeps raw BitPay when CoinGecko is down')`: both reject → `fiat` equals `BP`, `errors.coingeckoFiat === true`.
  - v1 `it('serves CoinGecko fiat rates over BitPay')`: same as the v2 case, asserted on `rates[0]`.
  - v1 `it('keeps raw BitPay when exchange_rates fails')`: `rates[0]` equals `BP`, `rates[2].errors.coingeckoFiat === true`. v1 has no USD markets row; it passes `null` as `coingeckoBtcUsd`.
- [ ] **Step 2: Run them and check they fail.** `npx jest zelcoreRates`: the new cases FAIL and the existing cases still PASS.
- [ ] **Step 3: Wire up v2.** In `getAll`, keep `bitpayRates` in a local variable instead of pushing straight into `fiat`. After the CoinGecko markets block (where `bitcoinUsd` is computed), fetch `getBtcExchangeRates()` in its own try/catch (catch → `null`, `log.error`), call `buildFiatRates(bitpayRates, cgRates, bitcoinUsd ?? null)`, push the result into `fiat`, and set `errors.coingeckoFiat = true` per the Global Constraints. Update the function's TSDoc ("fiat rates from CoinGecko, BitPay as fallback").
- [ ] **Step 4: Wire up v1.** Same pattern: `rates[0] = buildFiatRates(bitpayData, cgRates, null).fiat`, flag on `errors.errors.coingeckoFiat`. Update the TSDoc.
- [ ] **Step 5: Run the full suite, type check and lint.**
  - `npx jest`: all PASS. The `productionCompare*` specs may hit the network; if they fail, check whether the same failure happens on `origin/master` and report it rather than changing them.
  - `npx tsc --noEmit`: no errors.
  - `npx eslint src tests --ext .ts`: no errors. Don't run `npm run lint`, because it applies `--fix` across the repo.
- [ ] **Step 6: Check the diff for local paths, then commit.**
  ```bash
  git diff --cached | grep -nE '/Users/|/Volumes/' && echo "REMOVE LOCAL PATHS" || true
  git add src/services/zelcoreRatesV2.ts src/services/zelcoreRates.ts tests/zelcoreRatesV2.spec.ts tests/zelcoreRates.spec.ts docs/superpowers/specs/2026-12-02-fiat-rates-coingecko-design.md docs/superpowers/plans/2026-12-02-fiat-rates-coingecko.md
  git commit -m "fix: serve fiat rates from CoinGecko, BitPay as fallback"
  ```

### After the tasks

Push the branch and open a PR to `master` (`gh pr create --repo ZelCore-io/rates-api`) with the evidence table (BitPay vs CoinGecko ratios from 2026-12-02) and the customer report as the why. The owner deploys. After deploying, check that `viprates.zelcore.io/v2/rates` gives USD within 0.1% of Coinbase spot, and that the fiat list still has 195 codes.
