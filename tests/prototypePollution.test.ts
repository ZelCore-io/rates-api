import * as http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import axios from 'axios';
import routes from '../src/routes';
import { mergeDeep } from '../src/lib/objects';
import { checkContracts, foundContracts } from '../src/services/newContracts';
import { cgContractMap, getLatestCoinInfo } from '../src/services/coinAggregatorIDs';
import { CoinGecko } from '../src/services/providers';
import { CoinGeckoToken } from '../src/types';

jest.mock('../src/lib/log');

// Keys that reach Object.prototype (or Object itself) when used as a property name.
const DANGEROUS = ['__proto__', 'constructor', 'prototype'];
// Typed as string so TypeScript treats them as map keys, not Object members.
const PROTO: string = '__proto__';
const CTOR: string = 'constructor';
const TO_STRING: string = 'toString';

/** Removes anything a failing run left on the shared prototypes. */
function scrub(): void {
  const proto = Object.prototype as Record<string, unknown>;
  const ctor = Object as unknown as Record<string, unknown>;
  delete proto.count;
  delete proto.polluted;
  delete ctor.count;
}

function polluted(): boolean {
  return ({} as Record<string, unknown>).count !== undefined
    || ({} as Record<string, unknown>).polluted !== undefined
    || (Object as unknown as Record<string, unknown>).count !== undefined;
}

afterEach(scrub);

describe('POST /v2/check-contracts cannot pollute Object.prototype', () => {
  const app = express();
  routes(app);
  let server: http.Server;
  let port: number;

  beforeAll((done) => {
    server = app.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      done();
    });
  });
  afterAll((done) => { server.close(() => done()); });

  function request(method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method, path, headers: body ? { 'content-type': 'application/json' } : {},
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it.each(DANGEROUS)('address "%s" leaves Object.prototype alone and /health + /metrics keep working', async (address) => {
    const res = await request('POST', '/v2/check-contracts', JSON.stringify({ contracts: [{ address, type: 'ERC20' }] }));
    expect(res.status).toBe(200);
    expect(polluted()).toBe(false);

    // The incident: prom-client walks label objects with for...in, so an
    // inherited `count` made every metric write throw.
    expect((await request('GET', '/health')).status).toBe(200);
    const metrics = await request('GET', '/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.body).toContain('http_requests_total');
  });

  it('rejects a body whose contracts is not an array', async () => {
    const bad = [
      '{"contracts": {"length": 1, "0": {"address": "__proto__"}}}',
      '{"contracts": "x"}',
      '{"contracts": null}',
      '{}',
    ];
    for (const body of bad) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request('POST', '/v2/check-contracts', body);
      expect(res.status).toBe(400);
    }
    expect(polluted()).toBe(false);
  });

  describe('a mixed batch', () => {
    const token = { id: 'tether', symbol: 'usdt', name: 'Tether', platforms: { ethereum: '0xmixed' } } as CoinGeckoToken;

    beforeAll(() => { cgContractMap['0xmixed'] = token; });
    afterAll(() => {
      delete cgContractMap['0xmixed'];
      delete foundContracts['0xmixed'];
    });

    it('skips entries without a string address or with an unsafe one, and counts the valid ones', async () => {
      const before = foundContracts['0xmixed']?.count ?? 0;
      const body = JSON.stringify({
        contracts: [
          { type: 'cosmos' },
          { address: '0xmixed', type: 'ERC20' },
          null,
          'x',
          7,
          [],
          { address: { toString: 1 } },
          { address: 42 },
          { address: '__proto__' },
          { address: 'constructor' },
          { address: '0xmixed', type: 'ERC20' },
        ],
      });
      const res = await request('POST', '/v2/check-contracts', body);
      expect(res.status).toBe(200);
      expect(res.body).toBe('{"success":true}');
      expect(foundContracts['0xmixed'].count).toBe(before + 2);
      expect(Object.keys(foundContracts)).toEqual(['0xmixed']);
      expect(polluted()).toBe(false);
    });

    it('answers a batch with no usable entry like an empty one', async () => {
      const res = await request('POST', '/v2/check-contracts', '{"contracts": [{"type": "cosmos"}, null]}');
      expect(res.status).toBe(200);
      expect(res.body).toBe('{"success":true}');
    });
  });

  it('answers malformed JSON with 400, not a crash', async () => {
    const res = await request('POST', '/v2/check-contracts', '{"contracts": [');
    expect(res.status).toBe(400);
    expect((await request('GET', '/health')).status).toBe(200);
  });
});

describe('checkContracts', () => {
  const token = { id: 'tether', symbol: 'usdt', name: 'Tether', platforms: { ethereum: '0xdac1' } } as CoinGeckoToken;

  beforeAll(() => { cgContractMap['0xdac1'] = token; });
  afterAll(() => { delete cgContractMap['0xdac1']; });

  it('still counts a known contract', () => {
    expect(checkContracts([{ address: '0xdac1', type: 'ERC20' }])).toBe(true);
    expect(checkContracts([{ address: '0xdac1', type: 'ERC20' }])).toBe(true);
    expect(foundContracts['0xdac1'].count).toBe(2);
    expect(foundContracts['0xdac1'].cg).toBe(token);
  });

  it.each(DANGEROUS)('ignores address "%s"', (address) => {
    checkContracts([{ address, type: 'ERC20' }]);
    expect(polluted()).toBe(false);
    expect(Object.keys(foundContracts)).not.toContain(address);
  });

  // The defences are redundant on purpose. Each test below fails when one of
  // them is removed, even with the others still in place.
  describe('each defence on its own', () => {
    it('isSafeKey: skips an unsafe address even when the contract map holds it as an own key', () => {
      // On a null-prototype map "__proto__" is an ordinary own key, so only
      // isSafeKey in checkContracts stops this lookup.
      cgContractMap[PROTO] = token;
      try {
        expect(Object.prototype.hasOwnProperty.call(cgContractMap, '__proto__')).toBe(true);
        expect(checkContracts([{ address: '__proto__', type: 'ERC20' }])).toBe(true);
        expect(Object.keys(foundContracts)).not.toContain('__proto__');
      } finally {
        delete cgContractMap[PROTO];
      }
    });

    it('own-key lookup: ignores a contract the map only inherits', () => {
      Object.setPrototypeOf(cgContractMap, { '0xinherited': token });
      try {
        checkContracts([{ address: '0xinherited', type: 'ERC20' }]);
        expect(Object.keys(foundContracts)).not.toContain('0xinherited');
      } finally {
        Object.setPrototypeOf(cgContractMap, null);
      }
    });

    it('cgContractMap has no prototype, so an address such as "toString" is not found in it', () => {
      expect(Object.getPrototypeOf(cgContractMap)).toBeNull();
      expect(cgContractMap[TO_STRING]).toBeUndefined();
    });

    it('foundContracts has no prototype, so an address such as "toString" gets its own entry', () => {
      expect(Object.getPrototypeOf(foundContracts)).toBeNull();
      cgContractMap[TO_STRING] = token;
      try {
        checkContracts([{ address: 'toString', type: 'ERC20' }]);
        // With a plain {} store, foundContracts[TO_STRING] is the inherited
        // function, so its count is bumped on Function and nothing is stored.
        expect(Object.prototype.hasOwnProperty.call(foundContracts, 'toString')).toBe(true);
        expect(foundContracts[TO_STRING].count).toBe(1);
      } finally {
        delete cgContractMap[TO_STRING];
        delete foundContracts[TO_STRING];
      }
    });
  });
});

describe('getLatestCoinInfo', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('skips an unsafe contract address from upstream and keeps the rest', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
    const coins = JSON.parse(`[
      {"id": "evil", "symbol": "e", "name": "Evil", "platforms": {"ethereum": "__proto__", "bsc": "constructor"}},
      {"id": "good", "symbol": "g", "name": "Good", "platforms": {"ethereum": "0xupstream"}}
    ]`);
    jest.spyOn(CoinGecko.getInstance(), 'getCoinsList').mockResolvedValue(coins);
    try {
      await getLatestCoinInfo();
      expect(Object.prototype.hasOwnProperty.call(cgContractMap, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(cgContractMap, 'constructor')).toBe(false);
      expect(cgContractMap['0xupstream'].id).toBe('good');
    } finally {
      delete cgContractMap['0xupstream'];
      delete cgContractMap[PROTO];
      delete cgContractMap[CTOR];
    }
  });
});

describe('mergeDeep', () => {
  it('does not merge a "__proto__" key from parsed upstream JSON into Object.prototype', () => {
    const source = JSON.parse('{"a": 1, "__proto__": {"polluted": "yes"}, "constructor": {"prototype": {"polluted": "yes"}}}');
    const out = mergeDeep({}, source);
    expect(out.a).toBe(1);
    expect(polluted()).toBe(false);
  });

  it('still merges ordinary nested keys', () => {
    expect(mergeDeep({ a: { b: 1 } }, { a: { c: 2 }, d: [1, { e: 3 }] })).toEqual({ a: { b: 1, c: 2 }, d: [1, { e: 3 }] });
  });
});
