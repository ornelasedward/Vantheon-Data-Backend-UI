import { buildIndex, fixtureIndex, resolveIn, type Resolution, type UniverseIndex } from '@/lib/resolve';
import { cached, type CacheStore } from '../cache/store';
import { keys } from '../cache/keys';
import { UpstreamError } from '../errors';
import type { Asset, AssetsProvider } from '../providers/fixture';

export type { Resolution };

// The list changes rarely; a failed refresh keeps serving the last-good list (cached()).
export const ASSETS_TTL = 86_400;
// Past the TTL the old list is served for up to an hour while one background refresh runs.
export const ASSETS_GRACE = 3_600;
const WARN_EVERY_MS = 60_000;

export type UniverseService = ReturnType<typeof createUniverseService>;

// Which symbol a chat message is about, resolved against the provider's tradable equity list.
// No provider (no keys), or a failed load with no last-good: the fixture index, with today's behaviour
// (an unknown ticker is "no symbol", since without the list we can't say it doesn't exist).
export function createUniverseService(
  provider: AssetsProvider | null,
  store: CacheStore,
  log?: { warn(obj: object, msg: string): void },
  now: () => number = Date.now,
) {
  let loaded: { assets: Asset[]; index: UniverseIndex } | null = null;
  let warnedAt = -Infinity;
  const onRefreshError = (key: string, err: unknown) =>
    log?.warn({ key, err: (err as Error).message }, 'background refresh failed, serving previous value');

  // The index for the cached list, rebuilt only when the cached array changes.
  async function current(): Promise<UniverseIndex | null> {
    if (!provider) return null;
    try {
      const { value } = await cached(store, keys.assets('us_equity'), ASSETS_TTL, () => provider.listAssets(), {
        graceSeconds: ASSETS_GRACE,
        now,
        onRefreshError,
      });
      if (loaded?.assets !== value) loaded = { assets: value, index: buildIndex(value) };
      return loaded.index;
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      // One warning per minute while the list is down, not one per message.
      if (now() - warnedAt >= WARN_EVERY_MS) {
        warnedAt = now();
        log?.warn({ provider: provider.name, err: err.message }, 'asset list unavailable, resolving fixtures only');
      }
      return null;
    }
  }

  return {
    async resolve(message: string): Promise<Resolution> {
      const index = await current();
      if (index) return resolveIn(index, message);
      const found = resolveIn(fixtureIndex(), message);
      return found?.kind === 'unknown' ? null : found;
    },
    // Display name from the last loaded list; undefined until it has loaded.
    nameOf: (symbol: string): string | undefined => loaded?.index.bySymbol.get(symbol),
    // Startup warm-up, fire-and-forget: a failure is logged and the first message loads the list.
    async warm(): Promise<void> {
      try {
        await current();
      } catch (err) {
        log?.warn({ err: (err as Error).message }, 'asset list warm-up failed');
      }
    },
  };
}
