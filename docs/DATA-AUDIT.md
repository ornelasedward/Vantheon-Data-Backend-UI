# Data efficiency audit

Measured on 2 Dec 2026, 15:14–15:20 ET (market open), against the API at `main` (`18c9c4e`) running alone
on a **fresh SQLite database** with live Alpaca keys. Each line counts the Alpaca HTTP calls the API logged
(`"upstream call"`), the server latency and the response size (raw / gzip). Script:
`scripts/data-audit.mjs` (how to run it is at the top of the file).

## 1. Measurements

| Action | Alpaca calls | Latency | Size (raw / gzip) |
|---|---|---|---|
| NVDA 1D view, cold | 3 (1 snapshot, 2 bars) | 333 ms | 6.2 / 1.8 KB |
| NVDA 1D view, warm (< 5 s) | **0** | 7 ms | |
| NVDA 1M / 1Y view, warm | **0** (1Y history already in SQLite) | 6 / 11 ms | 2.4 / 19.6 KB |
| NVDA 1W view, first time | 1 bars | 61 ms | 3.1 KB |
| NVDA 1D view after the 5 s snapshot TTL | 1 snapshot | **145 ms** | |
| Open AMD screen, cold (1D view + watchlist, in parallel) | **11** (5 snapshots, 6 bars) | 204 ms | |
| Same screen, warm | 0 | 9 ms | |
| Watchlist after the snapshot TTL | **5 snapshots** | **336 ms** | 2.9 KB |
| AAPL range tabs 1W, 1M, 3M, YTD, 1Y in that order | **5** (1 per tab) | 50–60 ms each | up to 18.8 / 5.8 KB |
| TSLA 1Y first, then 1M, 3M, YTD | 2 | | |
| Chat "how is costco doing?" (cold) | 2 | 107 ms | 2.8 KB |
| 20 concurrent cold MSFT 1D views | **1** | 92 ms wall | |
| 5 different cold symbols, 1D view each | **15** (5 snapshots, 10 bars) | 234 ms wall | |

Response headers: `cache-control` is set, but there is **no compression** (`content-length: 20063` for a 1Y
view with `accept-encoding: gzip, br`) and **no ETag**.

## 2. What is already efficient (keep it)

- **Warm reads cost nothing upstream** and answer in 3–11 ms.
- **Single-flight works**: 20 concurrent cold requests for one symbol made 1 Alpaca call.
- **Closed history is fetched once**: after the first 1Y fill, every daily range is served from SQLite.
- **Streamed symbols stay fresh without polling**: each trade writes through to the cached snapshot, so
  REST reads of a watched symbol rarely go upstream while the market is open.
- **Closed market costs zero calls**: snapshots are held until the next open.
- **Payloads are small**: the largest response (1Y view) is 20 KB raw.

## 3. Findings, ranked by impact

### F1. One snapshot call per symbol, where Alpaca takes many symbols per call
`/v2/stocks/snapshots?symbols=A,B,C` and `/v2/stocks/bars?symbols=…` both accept lists, but the provider
asks for one symbol at a time. The watchlist makes **5 snapshot calls every time its snapshots expire**
(336 ms), and a cold symbol screen makes 11 calls.

**Fix:** a micro-batcher in the Alpaca provider (DataLoader-style): collect the symbols requested in the
same ~5 ms window, make one call, split the answer back into the existing per-symbol cache keys. Nothing
above the provider changes.
**Expected:** watchlist refresh 5 → 1 call; cold screen 11 → about 3; "5 cold symbols" 15 → about 3.
**Trade-off:** up to 5 ms of added latency on a cold miss; one failed batch fails every symbol in it (each
still falls back to its own last-good value).
**Done (job 013):** snapshot and 1D bars reads are batched in `providers/alpaca.ts` (5 ms window, chunks of
100 snapshots / 20 1D bars). Measured 2 Dec 2026, 15:29 ET (open), fresh DB: watchlist after the snapshot
TTL 5 → **1** call (336 → 162 ms); cold AMD screen 11 → **4**; 5 cold symbols 15 → **7** (1 snapshot batch,
one 1D bars batch, and the 5 per-symbol 1Y history fills, which stay unbatched).

### F2. An expired snapshot is refetched on the request path
Every 5 s an unstreamed symbol's next reader waits for Alpaca (145 ms for one symbol, 336 ms for the
watchlist) instead of 7 ms.

**Fix:** stale-while-revalidate inside `cached()`: within a grace window after expiry (e.g. 30 s), return
the previous value at once and refresh it in the background (still single-flight). Past the grace window,
behave as today.
**Expected:** p50 latency for repeat readers ≈ 10 ms; Alpaca calls unchanged or lower.
**Trade-off:** a reader can get a value up to TTL + grace old. That is honest because every quote already
carries `asOf`, and the UI shows it.

### F3. Daily history is filled range by range
`getBars` fills SQLite from the requested range's start. Clicking 1M, then 3M, then YTD, then 1Y makes four
separate fills of the same symbol; 1Y first makes one.

**Fix:** always fill from the 1Y start (the view path already does this), then slice. One call per symbol
per day, whatever the click order.
**Expected:** up to 4 → 1 call per symbol.
**Done (job 013):** `getBars` fills from the 1Y start and slices. Measured: AAPL range tabs 1W, 1M, 3M, YTD,
1Y 5 → **2** calls (the 1W bars and one 1Y fill).

### F4. No compression, no ETag
The 1Y view is 19.6 KB raw and 6.3 KB gzipped (3×). Agents and mobile clients that poll would also benefit
from `304 Not Modified`.

**Fix:** `@fastify/compress` (threshold 1 KB) and `@fastify/etag` (or an ETag from the quote's `asOf`).
**Trade-off:** a little CPU per response; negligible at this size.

**Done (job 014):** `@fastify/compress` (br, gzip; 1 KB threshold) on every JSON response, and a weak body-hash ETag with 304 on the symbol view, bars and default watchlist. Live NVDA 1Y view on the wire: 20,061 B raw, 6,468 B gzip, 6,406 B br; a matching If-None-Match answers 304 with 0 B. Cache-Control unchanged.

### F5. The provider budget is per process, Alpaca's limit is per account
Each API process believes it has 200 calls/min. Two processes with the same keys (your stack plus a second
API, or a future agent that runs its own) can exceed Alpaca's limit together, and only one of them can hold
the stream.

**Fix now:** one API process owns the keys; every agent and client goes through it (section 5). **Later:**
an account-wide budget in Redis.

### F6. A cold view runs snapshot, then history, in sequence
The snapshot is read first so an unknown symbol 404s before anything is written to SQLite. That adds about
one round trip (~100 ms) to cold views only.

**Fix (optional):** start the 1D bars read in parallel with the snapshot (bars are cache-only, nothing is
written); keep the SQLite fill after the snapshot. Low priority: only cold views benefit.

### F7. Freshness inconsistencies on one screen (sync, not cost)
- **Watchlist rows are not live.** They load once, while the header beside them streams, so the same
  symbol can show two prices on one screen.
  **Fix:** rows subscribe through the existing hub (ref-counted, 5 symbols ≪ 30 cap). It adds no Alpaca
  calls, and write-through keeps REST fresh.
- **The summary lags the live price** by up to the snapshot age.
  **Fix:** re-run the deterministic template (`summarize` in `lib/symbol-view.ts`) on each live quote in
  the client.

### F8. Small items
- The asset list (multi-MB) is refetched on every restart. Persisting it in SQLite with a `fetched_at`
  would save one large call per restart.
- SQL statements are re-prepared on every call. Caching the prepared statements is a micro-optimisation
  and only worth it if profiling shows it.

## 4. Recommended order

1. **F1 batching** + **F3 fill from 1Y**: the biggest cut in Alpaca calls, contained in the provider and
   `getBars`.
2. **F2 stale-while-revalidate**: removes the 5-second latency spikes.
3. **F7 live watchlist + live summary**: one price per symbol on screen.
4. **F4 compression + ETag**: cheap, helps agents and mobile.
5. F6 and F8 only if measurement shows they matter.

Each change is measurable with the same script: the numbers in section 1 are the baseline.

## 5. Implication for agents: one source of truth

The audit confirms the rule for agent sessions:

- **Agents never call Alpaca.** They read the Node API through the same REST endpoints and `/hubs/market`.
- **Within one API process, readers are in sync by construction.** Two sessions reading NVDA in the same
  5 s window get the same cached object, with the same `asOf`.
- **Streamed symbols** are kept current by write-through, so an agent's REST read matches what the UI shows.
- **F5 is the failure mode to avoid:** a second process with the same keys splits the budget and loses the
  stream.
