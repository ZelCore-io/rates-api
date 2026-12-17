import { ContractWithType, FoundContractStore } from '../types';
import * as log from '../lib/log';
import { cgContractMap } from './coinAggregatorIDs';
import { isSafeKey } from '../lib/objects';

/**
 * Stores the found contracts with their occurrence count.
 *
 * Keyed by client-supplied addresses, so it has no prototype: a key such as
 * `__proto__` is then an ordinary entry, never a path to Object.prototype.
 */
export const foundContracts: FoundContractStore = Object.create(null);

/**
 * Checks the provided contracts against the CoinGecko contract map and updates the `foundContracts` store.
 *
 * This function iterates over an array of contracts, checks if they exist in the CoinGecko contract map,
 * and updates the `foundContracts` object by incrementing the count or adding a new entry.
 *
 * @param contracts - An array of contracts with their types.
 * @returns `true` if the operation succeeds, `false` otherwise.
 *
 * @example
 * ```typescript
 * import { checkContracts } from './newContracts';
 *
 * const contracts = [
 *   { address: '0x123...', type: 'ERC20' },
 *   { address: '0xabc...', type: 'ERC20' },
 * ];
 *
 * const success = checkContracts(contracts);
 * console.log('Contracts checked:', success);
 * ```
 */
export function checkContracts(contracts: ContractWithType[]): boolean {
  try {
    for (const contract of contracts) {
      const { address } = contract;
      // Own keys only: `cgContractMap['__proto__']` is Object.prototype, and
      // `foundContracts['__proto__'].count += 1` once set Object.prototype.count,
      // which made every prom-client label check throw (2026-12-16 outage).
      const cg = isSafeKey(address) && Object.prototype.hasOwnProperty.call(cgContractMap, address)
        ? cgContractMap[address]
        : undefined;
      if (cg) {
        if (foundContracts[address]) {
          foundContracts[address].count += 1;
        } else {
          foundContracts[address] = { zel: contract, cg, count: 1 };
        }
      }
    }
    return true;
  } catch (error) {
    log.error(error);
    return false;
  }
}
