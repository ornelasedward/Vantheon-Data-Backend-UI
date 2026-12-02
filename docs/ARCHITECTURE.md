# Market Chat: architecture

A chat-first, brokerage-style market app. You ask "how is NVDA doing?" and the reply carries a live
symbol card: price, today's change, a chart with range tabs, key stats and a summary built only from real
numbers. Tapping the card opens the full symbol screen at `/s/[symbol]` (big live price, chart with a
previous-close baseline and a live dot, LIVE/1D/1W/1M/3M/YTD/1Y, key stats, watchlist).

This document describes the code as of `main` at `9dcf7e5`. Paths are relative to the repo root.

---

## 1. Principles

| # | Decision | Why |
|---|---|---|
| 1 | **The web app renders; the Node API owns the data.** Next.js has no route handlers or server actions. | One contract for every client (web, a native app, an iMessage mini-app). Keys, cache and provider budget live in one process. |
| 2 | **Data is handled by class**, not by screen (section 4). | Live prices, closed history, private chats and secrets have different freshness, cost and privacy needs. |
| 3 | **Cache per upstream call, not per screen.** Views are assembled from cached pieces and are never cached themselves. | Two screens that need the same snapshot share it; a refresh costs at most one provider call. |
| 4 | **One upstream live feed, fanned out.** | Alpaca's free plan allows one stream connection per account and 30 symbols. |
| 5 | **REST is the source of truth; pushes are notices.** | A client that misses pushes, reconnects or can't stream re-reads REST and is correct again. |
| 6 | **Numbers come from data; words are generated around them.** Every price carries `source` and `asOf`. | No invented prices. With no data and a failing provider the API returns an error, not a fake value. |
| 7 | **One error shape**: `{ code, message }` (+ `traceId` on 500s). | Clients branch on `code`, never on message text. |
| 8 | **Protect the shared provider budget** with inbound and outbound limits. | One noisy visitor must not exhaust 200 Alpaca calls/min for everyone. |

---

## 2. Components

```
┌──────────────────────── Browser ─────────────────────────┐
│ Next.js 16 app (React 19, Tailwind v4)                   │
│  app/page.tsx            chat                            │
│  app/s/[symbol]          symbol screen (page)            │
│  app/@sheet/(.)s/[symbol] symbol screen over the chat    │
│  lib/api/client.ts       REST client (timeouts, retries) │
│  lib/live/market-hub.ts  one WebSocket per page          │
│  lib/live/use-live-quote live overlay + REST fallback    │
└──────────┬──────────────────────────────┬────────────────┘
      REST │ JSON                         │ WS /hubs/market
┌──────────▼──────────────────────────────▼────────────────┐
│ services/api (Node 26, Fastify 5, one process)           │
│  routes/    symbols · chat · conversations · watchlists  │
│             market-hub (websocket)                       │
│  services/  symbols · daily-bars · live · universe       │
│             chat · conversations · watchlists            │
│  cache/     CacheStore (memory, LRU) + cached()          │
│  providers/ alpaca (REST) · alpaca-stream (WS)           │
│             router (equity vs crypto) · fixture · budget │
│  db/        node:sqlite, migrations, schema check        │
└──────┬───────────────────┬───────────────────┬───────────┘
       │ HTTPS             │ WSS (one socket)  │ file
  Alpaca REST         Alpaca IEX stream     SQLite (WAL)
  data + /v2/assets   trades + minute bars  services/api/data/
```

### Web (`app/`, `components/`, `lib/`)

- **Chat** (`app/page.tsx`): posts to `/api/chat`, keeps one conversation id per browser in
  `localStorage` and reloads it from `/api/conversations/:id`.
- **Symbol card** (`components/symbol-card.tsx`) and **symbol screen** (`components/symbol-screen.tsx`):
  start from a REST `SymbolView`, then overlay hub pushes through `useLiveQuote`.
- **Symbol screen routing**: an intercepting route (`app/@sheet/(.)s/[symbol]`) shows the screen as a
  sheet over the still-mounted chat on soft navigation; a direct load or shared link gets the full page
  (`app/s/[symbol]`).
- **Shared contracts in `lib/`**: Zod schemas used by both sides (`Quote`, `Candle`, `Range`,
  `SymbolView`, `Watchlist`, `HubEnvelope`, `HubRequest`). The API imports them through the `@/lib`
  alias, so a type change breaks the compile on both sides.
- **Host bridge** (`lib/host-bridge.ts`): the hook for a native host (e.g. an iMessage extension) to
  embed the symbol screen. No host exists yet.

### API (`services/api/src`)

Composition happens in one function, `buildApp()` (`server.ts`), which takes every dependency as an
optional injection (provider, fetch, cache store, config, clock, db, stream, log sink). Tests build the
real app with fakes; nothing is mocked by module patching.

| Layer | Files | Role |
|---|---|---|
| Config | `config.ts` | Zod-parsed env, read once; a bad value stops startup. Only the API reads `.env.local`. |
| Routes | `routes/*.ts` | Parse and validate input with Zod, call one service, set `cache-control`. No logic. |
| Services | `services/*.ts` | Business logic. `symbols` assembles views from cached pieces; `daily-bars` owns SQLite history; `live` owns fan-out; `universe` resolves "costco" to COST. |
| Cache | `cache/store.ts`, `keys.ts`, `lru.ts` | `CacheStore` interface (Redis-shaped), in-memory LRU implementation, `cached()` read-through with single-flight and last-good. |
| Providers | `providers/*.ts` | Upstream clients that return raw pieces (`Snapshot`, `Candle[]`), parse responses with Zod at the boundary and throw `UpstreamError`. |
| DB | `db/*.ts`, `../migrations/*.sql` | `node:sqlite`, WAL, foreign keys on; ordered idempotent migrations; startup schema check. |
| Errors | `errors.ts`, `rate-limit.ts`, `client-ip.ts` | One error handler, one inbound rate-limit policy, proxy-aware client IP. |

**Provider selection** (`server.ts`): with both Alpaca keys, equities go to Alpaca IEX and the five
fixture crypto symbols stay on fixtures (`providers/router.ts`); with no keys everything is fixtures, the
stream is off and the hub answers `unavailable / no-keys`. The app runs with zero configuration.

---

## 3. Data flow

### 3.1 REST read (symbol view)

1. Route validates `symbol` (`^[A-Z][A-Z0-9.\-]{0,11}$`, uppercased) and `range`, and takes the
   per-IP rate limit.
2. `symbols.getView` reads the **snapshot** through `cached()` (5 s while open).
3. For equities, closed daily bars come from **SQLite** (`daily-bars.getClosed`), which fetches only the
   dates its known span lacks. Intraday ranges (1D, 1W) come from the **bars cache**.
4. Today's forming daily bar comes from the snapshot and is appended to daily series, so YTD/1Y charts
   end at the live price. It is never persisted.
5. `buildSymbolView` computes stats (day range, 52-week range including today) and the template
   summary, then validates the result with `SymbolView.parse`.

### 3.2 Live stream

```
Alpaca IEX WS ──trade/bar──▶ alpaca-stream ──▶ live service ──▶ per-symbol Entry
                                                   │  ├─ write-through: symbols.applyTrade → cache snapshot
                                                   │  └─ coalesce 250 ms → broadcast to watchers
browser ◀── HubEnvelope ── routes/market-hub ◀─────┘
```

- **Ref-counting.** Each browser socket can watch up to 10 symbols. The live service keeps one entry per
  symbol with a set of watchers; the first watcher adds the symbol to the upstream set, the last one
  removes it. `alpaca-stream` diffs the desired set into at most one subscribe and one unsubscribe.
- **Market-hours gate.** Every 15 s (`TICK_MS`) the service recomputes whether the market is open; while
  closed, the upstream symbol set is empty, so the socket closes (after a 10 s idle grace). The test feed
  (`/v2/test`, FAKEPACA) bypasses the gate.
- **Write-through.** Each trade updates the cached snapshot (price, change, day high/low/volume, today's
  bar) with a fresh 5 s TTL (plus the 30 s grace window), so `GET /api/symbols/:symbol` and the pushes
  agree. It writes only if a snapshot is still cached (within TTL + grace); otherwise the next REST read
  loads one.
- **Coalescing.** At most one `quote` and one `bar` envelope per symbol per 250 ms (4/s), however fast
  trades arrive.
- **Forming bar.** Trades build the current 5-minute bucket of the 1D chart; Alpaca's minute bars correct
  its open, high and low.
- **Status.** `live`, `closed`, `reconnecting`, `stale` (no trade for 60 s while the stream is live) and
  `unavailable` with a reason (`no-keys`, `symbol-cap`, `auth-failed`, `not-streamed`).
- **Reconnect.** Upstream: full-jitter backoff up to 30 s; at least 30 s after a 406 (connection limit);
  a 402 (bad keys) stops until restart. After a reconnect the service re-reads REST snapshots
  (`resynced`). Browser: the hub reconnects with full jitter, resubscribes, and screens refetch REST.
- **Fallback.** While a symbol is `unavailable`, the client polls REST every 15 s (`POLL_MS`).

### 3.3 Cache

`cached(store, key, ttl, load, { graceSeconds, now, onRefreshError })` (`cache/store.ts`):

- **Fresh hit** (inside the TTL) returns the value.
- **Grace hit** (past the TTL, inside the grace window) returns the old value at once, as a normal answer
  (`stale: false`; the quote's `asOf` shows its age), and starts one background refresh per key. A failed
  background refresh keeps the old value and calls `onRefreshError` once (logged at warn).
- **Miss** (past TTL + grace) starts one load per key; concurrent misses, and a background refresh already
  running, share the same promise (single-flight).
- **Failed load** returns the last-good value with `stale: true`, or rethrows if there is none.
- **TTL and grace** may be functions of the loaded value (the snapshot's depend on asset class and market hours).

Each entry is stored as `{ value, freshUntil }` with the store's hard TTL = ttl + grace, so the store stays
a plain get/set-with-TTL (Redis `SET EX`). Write-through callers (`refreshSnapshot`, `applyTrade`) use
`readEntry`/`writeEntry` on the same envelope.

Keys are built in one place (`cache/keys.ts`) with a version in the name, so a shape change is a key
bump, not a flush: `mc:cache1:entity:{type}:{id}:{view}:v{n}`.

The memory store is an LRU capped at 2000 entries (`CACHE_MAX_ENTRIES`); last-good values have their own
2000-entry LRU. Single-flight and last-good are per process and lost on restart.

### 3.4 SQLite

| Table | Holds | Key | Notes |
|---|---|---|---|
| `conversations` | one chat thread | uuid | `user_id` NULL until auth; soft delete |
| `messages` | user and agent turns | uuid, unique `(conversation_id, position)` | stores the card JSON **as shown**, with `card_source` and `card_as_of` |
| `daily_bars` | closed daily bars | `(symbol, date)` | NY session date; `source`, `adjustment = 'split'` |
| `daily_bar_spans` | known-through watermark per symbol | `symbol` | every date in the span was asked of the provider, so weekends, holidays and pre-IPO days are never re-fetched |
| `watchlists`, `watchlist_items` | membership only | uuid | seeded default list NVDA AAPL TSLA MSFT AMZN; prices never stored here |
| `schema_migrations` | applied files | file name | |

- **Migrations** are hand-written, idempotent `.sql` files run in name order at API start, each in its own
  transaction, recorded in `schema_migrations`. A failure rolls back and stops the process. Deployed
  environments are meant to hand-run the same files.
- **Schema check**: after migrating, the API refuses to start if any required table is missing.
- **History fill** (`services/daily-bars.ts`): compute the gaps between the requested range and the span,
  take a per-symbol lock, re-compute gaps after the wait (another request may have filled them), fetch,
  then upsert bars and widen the span in one transaction. If the fetch fails and SQLite already has bars,
  those are served as `stale`.
- All SQL uses `?` parameters; there is no repository layer.

---

## 4. Data classes and TTLs

| Class | Example | Truth | Where kept | Freshness |
|---|---|---|---|---|
| Live quote (equity) | NVDA snapshot | Alpaca snapshot + stream | memory cache | **5 s** while open; while closed, **until the next 09:30 ET open** |
| Live quote (crypto, fixtures) | BTC | fixtures | memory cache | 5 s |
| Intraday bars 1D | 5-minute bars, last session | Alpaca bars | memory cache | **60 s** (+ live forming bar from the hub) |
| Intraday bars 1W | hourly bars | Alpaca bars | memory cache | **5 min** while open; **4 h** while closed, never past the next open |
| Closed daily bars (equities) | 1M/3M/YTD/1Y | Alpaca bars | **SQLite**, no TTL | final once the session ends; only missing dates fetched |
| Daily ranges (crypto, fixtures) | 1M/3M/YTD/1Y | provider | memory cache | 4 h |
| Asset list | ~10k US equities | Alpaca Trading API `/v2/assets` | memory cache | **24 h**, last-good on failure; warmed at startup |
| Conversations, messages | chat history | SQLite | SQLite | never cached; `private, no-store` |
| Watchlist membership | default list | SQLite | SQLite | never cached; rows use the cached market reads |
| Secrets | Alpaca keys | `.env.local` | API process memory | never sent to the browser or logged |

**Grace windows** (stale-while-revalidate in `cached()`, seconds past the TTL): snapshot **30** while
open and for crypto, **0** for a closed-market equity snapshot held until the next open (so the open never
serves a closed-market quote while refreshing); 1D bars **60**; 1W and the daily ranges in memory **300**;
asset list **3 600**. Constants: `SNAPSHOT_GRACE`, `BARS_GRACE` (`services/symbols.ts`), `ASSETS_GRACE`
(`services/universe.ts`).

HTTP `cache-control` for a CDN in front of the API: symbol view `public, s-maxage=5,
stale-while-revalidate=30`; bars `s-maxage=60` (1D) or `300` (others); chat, conversations and
watchlists `no-store` / `private, no-store`; health `no-store`.

**Cost.** While open, a symbol-view refresh inside the bars TTL costs one Alpaca call (the snapshot);
while closed it costs none. Before per-call caching it was three calls every 5 s.

**Market hours** (`market-hours.ts`): weekdays 09:30–16:00 New York, DST-correct, **no holiday
calendar**. On an exchange holiday the app believes the market is open: snapshots expire every 5 s and
the stream connects, but nothing breaks.

---

## 5. API contract

Base URL: `http://localhost:4000` in development (`NEXT_PUBLIC_API_URL` for the web app). JSON only.
There is no OpenAPI document yet; the Zod schemas in `lib/` are the contract.

| Method | Path | Rate limited | Response |
|---|---|---|---|
| GET | `/health` | no | `{ status: 'ok' }` |
| GET | `/api/symbols/:symbol?range=1D\|1W\|1M\|3M\|YTD\|1Y` (default `1M`) | yes | `SymbolView` |
| GET | `/api/symbols/:symbol/bars?range=…` | yes (same bucket as above) | `Candle[]` |
| POST | `/api/chat` `{ message: 1–2000 chars, conversationId?: uuid }` | no | `AgentReply & { conversationId, messageId }` |
| GET | `/api/conversations/:id` | no | `Conversation` (newest 500 messages, oldest first) |
| GET | `/api/watchlists/default` | yes (own bucket, same policy) | `Watchlist` |
| WS | `/hubs/market` | origin check, caps | `HubEnvelope` frames |

**Shapes** (all in `lib/`):

```ts
Quote      { symbol, name, assetClass: 'equity'|'crypto', price, changePct24h, asOf /*ISO*/, source, delayed, marketOpen? }
Candle     { t /*UTC ms, bar open*/, o, h, l, c, v }
SymbolView { quote, range, bars: Candle[], stats: {label, value, unit?}[], prevClose, summary: { text, asOf, model: 'template' }, stale }
WatchlistItem { symbol, position, quote: Quote|null, prevClose: number|null, sparkline: number[] /*≤40 closes*/, stale }
```

**Hub protocol** (`lib/live/envelope.ts`):

- Client → server: `{ action: 'subscribe' | 'unsubscribe', symbol }`, max 1 KB per frame, max 10 symbols
  per connection.
- Server → client, by `kind`:
  - `quote { symbol, price, changePct24h: number|null, asOf, source }`
  - `bar { symbol, range: '1D', bar: Candle, source }` (the forming 5-minute bucket)
  - `status { symbol, status, reason?, asOf }`
  - `error { code, message }`
- A subscriber always receives a `status` first, then the latest `quote` if one is known.

`stale: true` on a `SymbolView` or `WatchlistItem` means at least one piece is a last-good value served
because the provider failed.

---

## 6. Error model

Every non-2xx response is `{ code, message }`, plus an `ApiError`'s extra fields, plus `traceId` (the
request id, a uuid) on unexpected 500s. No stack traces leave the process.

| Status | `code` | When |
|---|---|---|
| 400 | `INVALID_SYMBOL`, `INVALID_RANGE`, `INVALID_ID`, `INVALID_BODY`, `INVALID_REQUEST`, `BAD_URL`, `BAD_REQUEST` | input validation, malformed JSON, undecodable URL, malformed HTTP |
| 404 | `SYMBOL_NOT_FOUND`, `CONVERSATION_NOT_FOUND`, `WATCHLIST_NOT_FOUND`, `NOT_FOUND` | unknown resource or route |
| 408 / 431 | `REQUEST_TIMEOUT` / `HEADERS_TOO_LARGE` | socket-level errors (raw response, then close) |
| 429 | `RATE_LIMITED` + `retryAfterSeconds`, `Retry-After` header | per-IP limit |
| 502 | `ALPACA_UPSTREAM` (or `<PROVIDER>_UPSTREAM`) | provider failure **and** no last-good value; sent with `X-Intentional-Failure: upstream`, logged at warn |
| 500 | `INTERNAL` + `traceId` | anything else; logged at error with `alert: true` |

Logging is part of the model: 4xx at info, expected 5xx at warn (not an alert), unexpected 5xx at error.

**Upstream failures** are layered so most never reach the user:

1. Alpaca client: 5 s timeout, up to 2 retries on timeout, 429 and 5xx (honouring `Retry-After`, capped at 2 s).
2. `cached()`: last-good value, flagged `stale`.
3. Daily bars: whatever SQLite has, flagged `stale`.
4. Chat: for the five fixture symbols, the fixture card; otherwise "I couldn't load X right now."
5. Otherwise a 502.

**Client side** (`lib/api/client.ts`): never throws; returns `{ data, error, status, code, retryAfterSeconds }`;
15 s timeout; retries only network errors and 5xx with full-jitter backoff.

---

## 7. Rate limits and budgets

| Direction | Limit | Where | Behaviour when exceeded |
|---|---|---|---|
| Inbound REST | 120 / min per client IP (`RATE_LIMIT_SYMBOLS_PER_MINUTE`), fixed window | `/api/symbols/*` (one shared bucket), `/api/watchlists/default` (own bucket) | 429 `RATE_LIMITED`, `Retry-After` |
| Inbound WS | 1 KB per frame, 10 symbols per connection, 30 streamed symbols per process | `/hubs/market` | socket closed / `TOO_MANY_SYMBOLS` / `unavailable: symbol-cap` (client polls) |
| Outbound Alpaca data | 200 / min, sliding window | `providers/budget.ts` | refused at once as `BudgetExceededError` (an `UpstreamError`): last-good or 502, one warning per minute |
| Outbound Alpaca trading | 200 / min, separate budget | asset list only | same |
| Outbound stream | 1 connection, ≤30 symbols | `alpaca-stream.ts` | 406 → reconnect no sooner than 30 s; 405 → symbol marked `symbol-cap` |

**Client IP** (`client-ip.ts`, `TRUST_PROXY`):

- `off` (default): the socket address; forwarding headers ignored.
- `cloudflare`: `CF-Connecting-IP`.
- `nginx`: `X-Real-IP`, else the **last** `X-Forwarded-For` entry.

The first `X-Forwarded-For` entry is client-controlled and never read. Any other value stops startup.
The right mode depends on the deployment: a forwarding header is only as trustworthy as the one proxy
allowed to reach the API port.

---

## 8. Security

- **Secrets** live only in `.env.local` (gitignored) and the API process. The stream authenticates with
  headers; keys are never logged or sent to the browser. The web app sees only `NEXT_PUBLIC_API_URL`.
- **Input validation** with Zod at every edge: route params, query and body; hub frames; and **upstream
  responses** (Alpaca REST and stream messages are parsed, unknown shapes become `UpstreamError` or are
  ignored).
- **SQL** uses `?` parameters only.
- **CORS**: one allowed origin (`CORS_ORIGIN`), `credentials: false`.
- **Hub**: the `Origin` header must equal `CORS_ORIGIN`, else close 1008. This stops other websites from
  using a visitor's browser against the hub. It does not stop a non-browser client, which can send any
  `Origin`; the per-connection and per-process caps are the real bound there.
- **Caching and privacy**: market data is `public`; conversations and watchlists are `private, no-store`
  so no shared cache stores them.
- **No stack traces** in responses; 500s carry a `traceId` to find the log line.

**Known gaps** (honest list):

- **No auth.** A conversation is protected only by its unguessable uuid (a bearer capability). Anyone with
  the id can read it. There is one shared default watchlist.
- **No per-visitor limit on the hub** beyond 10 symbols per connection; one client could open many
  connections.
- **Chat is not rate limited**; it reads through the same cache and provider budget, so the budget bounds
  the cost, but one client can still crowd others out.
- **No security headers** (CSP, HSTS) or TLS in the app itself; expected from the proxy in a deployment.

---

## 9. Testing

`npm test` (Vitest): 32 files, 327 tests on `9dcf7e5`. `npm run typecheck`, `npm run build`.

- **Built from the real app.** Route tests call `buildApp()` with injected fakes and use Fastify's
  `inject`, so the composition, error handler, rate limiter and headers are all exercised.
- **Recorded fixtures** of Alpaca responses (`providers/__fixtures__/alpaca/*.json`) and a **fake Alpaca
  stream server** (`fake-stream.ts`) for subscribe/ack/error/reconnect behaviour.
- **Injected clock** (`now`) for market-hours TTLs, staleness and the 406 floor.
- **Evals** (`*.eval.test.ts` and `scripts/*-evals.ts`): broader scenario checks such as hardening
  (malformed HTTP, oversized bodies, header spoofing), history fill across restarts, cache cost, and live
  streaming. `scripts/live-check.ts` subscribes to a running hub and prints envelopes.
- **Grounding test**: summaries may contain only numbers present in the view.
- **Migrations**: each file runs twice without error, a failing file rolls back, a missing table stops
  startup.

Known flake: one timing-sensitive test failed once under heavy load and passed on rerun.

---

## 10. Scaling path

Today: one API process, in-memory cache, SQLite file, one Alpaca stream. That is the right shape for one
machine and a free data plan. Each step below is triggered by a specific limit, not by fashion.

### 10.1 Redis (cache, then fan-out)

**Trigger:** a second API instance, or restarts losing the warm cache.

- **Cache**: implement `CacheStore` with Redis `GET`/`SET EX`. Keys are already namespaced and
  versioned; entries are `{ value, freshUntil }` envelopes with `EX` = ttl + grace, so bump `cache1` →
  `cache2` when the Redis store lands. `cached()` keeps single-flight per process; across instances add a short lock (`SET NX PX`)
  or accept one duplicate load per instance per TTL. Store last-good under a second key with a long TTL
  so it survives restarts.
- **Fan-out**: Alpaca allows **one** stream per account, so the stream cannot live in every API
  instance. Split out a **stream-ingest worker** that holds the one socket, maintains the subscribed set
  from a Redis set of watched symbols (with per-instance refcounts and expiry), writes through to the
  snapshot key, and publishes envelopes to `market:{symbol}` channels. API instances subscribe to the
  channels for symbols their sockets watch.
- **Rate limits**: `@fastify/rate-limit` supports a Redis store, so the per-IP window becomes global; the
  outbound Alpaca budget must also move to Redis (a sliding window in a sorted set or a token bucket).

Trade-offs: a network hop on every cache read (sub-millisecond on the same network, but no longer free);
a new failure mode (Redis down → fall back to memory and accept duplicate calls); the worker becomes the
single point for live data, so it needs supervision and a hot standby that takes over the connection.

### 10.2 Postgres

**Trigger:** more than one writer, durability requirements beyond one disk, or per-user data at scale.

- The migrations are plain SQL with portable types; the one known difference is time (`nowIso()` is the
  single place; Postgres uses `timestamptz` / `now()`). `IFNULL` in the watchlist index becomes
  `COALESCE`, and partial unique indexes port directly.
- Swap `node:sqlite` for a pool (`pg`), keep `?`-style parameters translated to `$n`, and run migrations
  from a deploy step instead of at startup (already the documented intent).
- `daily_bars` could move to a time-series table (or stay in Postgres partitioned by symbol hash); it is
  shared data and a good candidate for a read replica.

Trade-offs: SQLite is zero-ops, in-process and fast for this read-mostly load; Postgres adds operations,
connection management and latency, in exchange for concurrent writers, backups, replicas and real
per-user queries.

### 10.3 Auth

**Trigger:** per-user conversations and watchlists, or any write that should be owned.

- JWT (or session) verified in a Fastify `onRequest` hook; `user_id` already exists (nullable) on
  `conversations` and `watchlists`, and the default-watchlist unique index is already per user.
- Conversations: require `user_id = caller` on read and append; the uuid stops being the only guard.
- Rate limits keyed by user id when present, IP otherwise.
- Hub: authenticate the upgrade (a short-lived token in the first message or a cookie), add per-user
  connection limits.

Trade-offs: anonymous chat is the lowest-friction demo; auth adds sign-in UX and token handling on every
client (including the future native one), but is the precondition for anything private.

### 10.4 Other steps

- **Background jobs** for heavy views (nightly backfill of daily bars for watched symbols, split
  detection and refill).
- **OpenAPI** generated from the Zod schemas, so a Swift client can generate its types.
- **Metrics** instead of log-line counters (`upstreamCalls`, cache hit ratio, hub watchers, stream state).
- **Holiday calendar** from Alpaca's `/v2/calendar` instead of weekday-only market hours.

---

## 11. Trade-offs of the main decisions

| Decision | Gained | Gave up |
|---|---|---|
| Separate Node API instead of Next.js route handlers | one contract for all clients; keys, cache and budget in one long-lived process (needed for a WebSocket and in-memory state) | two processes to run in development; no server components fetching directly |
| Cache per upstream call | sharing across screens; precise TTLs per data class; one call per refresh | each view is assembled on every request (cheap CPU work) |
| Market-hours-aware TTLs | zero provider calls while closed | needs a correct calendar; no holidays yet |
| Last-good on failure | users see slightly old data instead of errors | must be flagged (`stale`) and is lost on restart |
| SQLite for closed bars | survives restarts, saves budget, no ops | one writer, one machine; split-adjusted at fetch time, so a split needs a refill |
| Span watermark instead of "rows exist" | weekends, holidays and pre-IPO days never re-fetched | one contiguous span per symbol; a provider gap inside a fetched span stays a gap until refilled |
| One upstream stream, fanned out | fits Alpaca's 1-connection plan; one write-through path | one process only; scaling needs a separate ingest worker |
| Coalescing to 4/s | bounded browser work and bandwidth | sub-250 ms ticks are merged (the latest price wins) |
| REST as source of truth | simple recovery after any gap | an extra REST read after each reconnect |
| Template summary | every number is grounded and testable | less natural language; can lag the live header for a few seconds |
| Zod schemas shared in `lib/` | compile-time contract between web and API | the API depends on the web repo's `lib/`; a native client needs OpenAPI to share it |
| In-process rate limiting | simple, no dependency | per instance only until Redis |

---

## 12. Running it

```bash
npm ci
cp .env.example .env.local   # then set ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (optional: fixtures without them)
PORT=3000 npm run dev:stack  # web on :3000, API on :4000; migrations run on API start
```

Checks:

```bash
curl -s localhost:4000/health
curl -s 'localhost:4000/api/symbols/NVDA?range=1D'
npx tsx scripts/live-check.ts ws://localhost:4000/hubs/market NVDA 20
```

Notes:

- Only one process per Alpaca account can hold the stream. A second stack with the same keys gets 406 and
  its hub reports `reconnecting` (REST still works).
- `dev:stack` sets `CORS_ORIGIN=http://localhost:$PORT` and `API_PORT=$PORT+1000`; the hub rejects any
  other `Origin`.
- To use the stream outside market hours, set `ALPACA_STREAM_URL=wss://stream.data.alpaca.markets/v2/test`
  and watch `FAKEPACA`.
