# Blueprint: market-data-adapter

**User story.** Whatever the asset (AAPL, BTC, BTC-PERP, EUR/USD), the agent and
the app get prices the same way, and every number says where and when it came
from.

**Risk:** low (read-only). Escalate only if it adds a paid provider or a key.

## Contracts

```ts
type AssetClass = 'equity' | 'crypto' | 'perp' | 'fx' | 'etf' | 'index';
type Instrument = { symbol: string; assetClass: AssetClass; venue?: string; quoteCcy: string; name?: string };

type Quote = {
  instrument: Instrument;
  price: number; change24h?: number; changePct24h?: number;
  bid?: number; ask?: number; volume24h?: number;
  fundingRate?: number; openInterest?: number;   // perps only
  marketOpen?: boolean;                           // equities only
  asOf: string;          // ISO time of the price, not of the request
  source: string;        // provider name
  delayed: boolean;      // true for delayed/EOD data
};

type Candle = { t: string; o: number; h: number; l: number; c: number; v?: number };

interface MarketData {
  resolve(query: string): Promise<Instrument[]>;              // "apple", "btc perp", "eurusd"
  quote(i: Instrument): Promise<Quote>;
  candles(i: Instrument, interval: '1m'|'5m'|'1h'|'1d', limit: number): Promise<Candle[]>;
}
```

Dart mirror: one `Quote` class with `fromJson`, `asOf` as `DateTime`, the same
field names.

## Shape

- One adapter per provider behind `MarketData` (for example Polygon/Massive for
  equities, the broker's own data API, a crypto exchange); a router picks by
  asset class. Reuse the repo's existing provider client if there is one.
- A cache behind the interface (a few seconds for quotes, long for closed
  candles) keyed by instrument + interval, with single-flight and last-good on
  failure: see `data-endpoint`.
- Candles: one type, UTC, ascending; history returns closed bars only and the
  live feed owns the forming bar; page long ranges by time window up to the
  provider's limit.
- A fake provider with fixed data for tests and demos, selected by env.

## States and edge cases

- Unknown symbol → `resolve` returns `[]`; ambiguous ("SOL") → several results,
  caller asks the user.
- Market closed → last price with `marketOpen: false`.
- Provider down or rate-limited → typed error, not `0`; cached value with
  `delayed: true` if recent.
- Never mix units: prices in quote currency as numbers, percentages as
  percentages (2.5 means 2.5%).

## Checks

1. Unit tests on the fake provider: resolve, quote, candles for each asset class.
2. A quote older than the cache window is refetched; a provider error surfaces
   as a typed error.
3. `asOf` and `source` are present on every quote returned to callers.
