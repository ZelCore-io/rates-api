import * as http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import routes from '../src/routes';
import { mergeDeep } from '../src/lib/objects';
import { checkContracts, foundContracts } from '../src/services/newContracts';
import { cgContractMap } from '../src/services/coinAggregatorIDs';
import { CoinGeckoToken } from '../src/types';

jest.mock('../src/lib/log');

// Keys that reach Object.prototype (or Object itself) when used as a property name.
const DANGEROUS = ['__proto__', 'constructor', 'prototype'];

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

  it('rejects a body whose contracts is not an array of {address: string}', async () => {
    const bad = [
      '{"contracts": {"length": 1, "0": {"address": "__proto__"}}}',
      '{"contracts": [{"address": {"toString": 1}}]}',
      '{"contracts": "x"}',
      '{}',
    ];
    for (const body of bad) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request('POST', '/v2/check-contracts', body);
      expect(res.status).toBe(400);
    }
    expect(polluted()).toBe(false);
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
