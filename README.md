# Market Chat

A chat-first, brokerage-style market app. Ask "how is NVDA doing?" and the reply carries a live symbol
card: price, today's change, a chart with ranges, key stats and a summary built only from real numbers.
Tap the card and the full symbol screen opens over the chat, with a live price, a previous-close
baseline, range tabs from LIVE to 1Y, and a watchlist.

**Architecture at a glance:** [docs/architecture.html](docs/architecture.html) (download and open in a
browser) walks through the whole system and then each step a user takes. The written version is
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and the measured cost of every data path is in
[docs/DATA-AUDIT.md](docs/DATA-AUDIT.md).

## How it is built

| Layer | Choice |
|---|---|
| Web | Next.js 16 (App Router), React 19, TypeScript, Tailwind v4, Zod |
| API | Node 26 + Fastify 5 in `services/api`: every endpoint, provider call, key and cache |
| Database | SQLite (`node:sqlite`) with hand-written, idempotent migrations |
| Cache | In-memory, behind a Redis-shaped interface |
| Market data | Alpaca: REST snapshots and bars, plus one real-time IEX WebSocket fanned out to every viewer |
| Tests | Vitest, typecheck, build |

- The web app only renders. All data and logic live in the API, so any client (web, mobile, an iMessage
  mini-app, an agent) reads the same numbers through the same REST endpoints and the `/hubs/market` hub.
- Data is handled by class: live prices in a short-lived cache, closed daily bars in SQLite (fetched once,
  then only missing days), chats and the watchlist in SQLite, keys only on the server.
- Every number carries its `source` and `asOf`. If the provider is down and nothing is cached, the API
  says so instead of showing a made-up price.

## Run it

```bash
npm ci
cp .env.example .env.local   # optional: add ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY for live data
PORT=3000 npm run dev:stack  # web on :3000, API on :4000; migrations run when the API starts
```

Without Alpaca keys the app runs on built-in sample data. Checks: `npm test`, `npm run typecheck`,
`npm run build`.

## Endpoints

- `GET /health`
- `GET /api/symbols/:symbol?range=1D|1W|1M|3M|YTD|1Y` and `GET /api/symbols/:symbol/bars?range=…`
- `POST /api/chat` and `GET /api/conversations/:id`
- `GET /api/watchlists/default`
- WebSocket `/hubs/market` (subscribe per symbol; quote, bar and status messages)
