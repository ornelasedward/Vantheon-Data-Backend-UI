import { describe, expect, it } from 'vitest';
import { MemoryCacheStore } from '../cache/store';
import { UpstreamError } from '../errors';
import { fakeAlpaca } from '../providers/__fixtures__/alpaca/fake';
import { createAlpacaAssetsProvider } from '../providers/alpaca';
import type { AssetsProvider } from '../providers/fixture';
import { createUniverseService } from './universe';

const TRADING_URL = 'https://paper-api.example.test';

// The universe over the fake Alpaca asset list, with one clock for the cache store.
function setup() {
  const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
  const fake = fakeAlpaca();
  const provider = createAlpacaAssetsProvider({ keyId: 'key-id', secretKey: 'secret', baseUrl: TRADING_URL, fetch: fake.fetch });
  const universe = createUniverseService(provider, new MemoryCacheStore(() => clock.t), undefined, () => clock.t);
  const assetCalls = () => fake.requests.filter((r) => r.url.pathname === '/v2/assets');
  return { clock, fake, universe, assetCalls };
}

const failing: AssetsProvider = {
  name: 'alpaca',
  listAssets: async () => {
    throw new UpstreamError('alpaca /v2/assets: HTTP 401', 'alpaca');
  },
};

describe('universe service', () => {
  it('resolves from the asset list with display names', async () => {
    const { universe } = setup();
    expect(await universe.resolve('how is AMD doing')).toEqual({ kind: 'symbol', symbol: 'AMD', name: 'Advanced Micro Devices, Inc.' });
    expect(await universe.resolve('how is costco doing')).toMatchObject({ symbol: 'COST', name: 'Costco Wholesale Corporation' });
    expect(universe.nameOf('PLTR')).toBe('Palantir Technologies Inc.');
  });
  it('loads the list once within 24 h, again after', async () => {
    const { clock, universe, assetCalls } = setup();
    await universe.resolve('AMD');
    clock.t += 23 * 3_600_000;
    await universe.resolve('$PLTR');
    expect(assetCalls()).toHaveLength(1);
    clock.t += 2 * 3_600_000;
    await universe.resolve('$PLTR');
    expect(assetCalls()).toHaveLength(2);
  });
  it('shares one request between concurrent cold resolves', async () => {
    const { universe, assetCalls } = setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => universe.resolve('AMD')));
    expect(results.every((r) => r?.kind === 'symbol' && r.symbol === 'AMD')).toBe(true);
    expect(assetCalls()).toHaveLength(1);
  });
  it('asks the Trading API host with the APCA headers and no feed', async () => {
    const { universe, assetCalls } = setup();
    await universe.warm();
    const [req] = assetCalls();
    expect(req.url.origin).toBe(TRADING_URL);
    expect(Object.fromEntries(req.url.searchParams)).toEqual({ status: 'active', asset_class: 'us_equity' });
    expect(req.headers).toEqual({ 'APCA-API-KEY-ID': 'key-id', 'APCA-API-SECRET-KEY': 'secret' });
  });
  it('never resolves OTC or non-tradable rows', async () => {
    const { universe } = setup();
    expect(await universe.resolve('OTCX')).toEqual({ kind: 'unknown', token: 'OTCX' });
    expect(await universe.resolve('$HALT')).toEqual({ kind: 'unknown', token: 'HALT' });
  });
  it('falls back to the fixtures when the list fails with no last-good, warning once a minute', async () => {
    const warnings: string[] = [];
    let t = 0;
    const universe = createUniverseService(failing, new MemoryCacheStore(() => t), { warn: (_o, msg) => warnings.push(msg) }, () => t);
    expect(await universe.resolve('NVDA')).toMatchObject({ kind: 'symbol', symbol: 'NVDA' });
    expect(await universe.resolve('how is AMD doing')).toBeNull();
    expect(await universe.resolve('AMD')).toBeNull();
    expect(warnings).toEqual(['asset list unavailable, resolving fixtures only']);
    t += 60_000;
    await universe.resolve('AMD');
    expect(warnings).toHaveLength(2);
    await expect(universe.warm()).resolves.toBeUndefined();
  });
  it('keeps the last-good list when a refresh fails', async () => {
    let fail = false;
    const { fake } = setup();
    const provider = createAlpacaAssetsProvider({ keyId: 'k', secretKey: 's', baseUrl: TRADING_URL, fetch: fake.fetch });
    const flaky: AssetsProvider = { name: 'alpaca', listAssets: () => (fail ? failing.listAssets() : provider.listAssets()) };
    let t = 0;
    const universe = createUniverseService(flaky, new MemoryCacheStore(() => t), undefined, () => t);
    expect(await universe.resolve('AMD')).toMatchObject({ symbol: 'AMD' });
    fail = true;
    t += 25 * 3_600_000;
    expect(await universe.resolve('AMD')).toMatchObject({ symbol: 'AMD' });
  });
  it('resolves the fixtures only without a provider (no keys)', async () => {
    const universe = createUniverseService(null, new MemoryCacheStore());
    expect(await universe.resolve('how is NVDA doing?')).toMatchObject({ kind: 'symbol', symbol: 'NVDA', name: 'NVIDIA Corp.' });
    expect(await universe.resolve('what about bitcoin')).toMatchObject({ symbol: 'BTC' });
    expect(await universe.resolve('AMD')).toBeNull();
    expect(universe.nameOf('NVDA')).toBeUndefined();
  });
});
