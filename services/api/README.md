# services/api

## Deploy note: TRUST_PROXY

`TRUST_PROXY` picks where the `/api/symbols` rate limit gets the visitor's IP (`src/client-ip.ts`).
A forwarding header is only as trustworthy as the one proxy allowed to reach the API, so:

- `off` (default): the socket address. Use it whenever clients can reach the API port directly.
- `cloudflare`: `CF-Connecting-IP`. Set it only when the API is reachable solely through Cloudflare Tunnel.
- `nginx`: `X-Real-IP` set by our nginx, else the last `X-Forwarded-For` entry. Set it only when only
  nginx can reach the API port.

Any other value stops the API at startup.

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
