# services/api

## Deploy note: TRUST_PROXY

`TRUST_PROXY` picks where the `/api/symbols` rate limit gets the visitor's IP (`src/client-ip.ts`).
A forwarding header is only as trustworthy as the one proxy allowed to reach the API, so:

- `off` (default): the socket address. Use it whenever clients can reach the API port directly.
- `cloudflare`: `CF-Connecting-IP`. Set it only when the API is reachable solely through Cloudflare Tunnel.
- `nginx`: `X-Real-IP` set by our nginx, else the last `X-Forwarded-For` entry. Set it only when only
  nginx can reach the API port.

Any other value stops the API at startup.

## Live prices: /hubs/market

One Alpaca market-data WebSocket per process (`src/providers/alpaca-stream.ts`), fanned out to browsers over
our own hub (`src/routes/market-hub.ts`, `@fastify/websocket`). REST stays the source of truth: every streamed
trade writes through to the cached snapshot, so `GET /api/symbols/:symbol` and the pushes agree.

- Browser -> hub: `{ action: 'subscribe' | 'unsubscribe', symbol }` text frames (max 1 KB, 10 symbols per
  connection). The `Origin` must equal `CORS_ORIGIN`, else the socket closes with 1008.
- Hub -> browser: one `HubEnvelope` (`lib/live/envelope.ts`), `kind` = `quote` (price, change vs the previous
  close, asOf, source), `bar` (the forming 5-min bar of the 1D chart), `status` (`live`, `closed`,
  `reconnecting`, `stale`, `unavailable` + reason) or `error` (`{ code, message }`). Quotes and bars are
  coalesced to at most 4 a second per symbol.
- Upstream: subscribes trades and minute bars only for watched symbols (ref-counted), never connects while the
  market is closed, closes 10 s after the last viewer leaves, reconnects with jittered backoff (at least 30 s
  after a 406) and resubscribes, then rereads the REST snapshots. A wrong key (402) stops it until restart.
- Unavailable (clients poll REST every 15 s instead): no Alpaca keys, crypto (fixtures), more than
  `ALPACA_STREAM_MAX_SYMBOLS` watched symbols, or auth failed.
- One API process only: a second instance would need Redis pub/sub fan-out, and Alpaca's free plan allows
  one stream connection per account.

Env (`.env.example`):

- `ALPACA_STREAM_URL`, default `wss://stream.data.alpaca.markets/v2/iex`. Set
  `wss://stream.data.alpaca.markets/v2/test` to use Alpaca's test feed (symbol `FAKEPACA`, any hour): the
  market-hours gate is off and `source` is `alpaca-test`.
- `ALPACA_STREAM_MAX_SYMBOLS`, default 30 (Alpaca free plan).

Check it: `PORT=<port> npm run dev:stack`, then `npx tsx scripts/live-check.ts ws://localhost:<port+1000>/hubs/market FAKEPACA 30`.
Offline evals: `npx tsx scripts/live-evals.ts <out.md>`.

## Daily bars

Closed daily bars for Alpaca equities live in SQLite (`daily_bars`, one row per symbol and New York
session date, split-adjusted) with one known span per symbol (`daily_bar_spans`). A request fetches only
the dates the span lacks, so history survives restarts and weekends or holidays inside the span are never
asked for again. Today's forming bar and intraday (1D, 1W) bars are never stored: they come from the
snapshot and the in-memory cache. Crypto and fixture symbols are not stored either.

Stored bars are split-adjusted as of the day they were fetched; after a split the history is wrong until
it is refilled. To force a re-fill for one symbol (the next request fetches its year again):

```sql
DELETE FROM daily_bar_spans WHERE symbol = ?;
DELETE FROM daily_bars WHERE symbol = ?;
```
