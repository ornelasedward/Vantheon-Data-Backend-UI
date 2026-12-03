# Market Chat

A chat-first, brokerage-style market app. Ask "how is NVDA doing?" and the reply carries a live symbol
card: price, today's change, a chart with ranges, key stats and a summary built only from real numbers.
Tap the card and the full symbol screen opens over the chat, with a live price, a previous-close
baseline, range tabs from LIVE to 1Y, and a watchlist.

## Architecture

[![How Market Chat works, end to end](docs/architecture.png)](docs/architecture.html)

The full page is [docs/architecture.html](docs/architecture.html). It opens with the proposed scalability
improvements (today's design beside the proposed one, sized for about 1M users with 5,000+ tickers live
at once; a proposal, not built), followed by the system map above. GitHub shows HTML files as source, so download the file and open it in a browser to see it. The written
version with the trade-offs is [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and the measured cost of every
data path is [docs/DATA-AUDIT.md](docs/DATA-AUDIT.md).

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
- Data is handled by type: live prices in a short-lived cache, closed daily bars in SQLite (fetched once,
  then only missing days), chats and the watchlist in SQLite, keys only on the server.
- Every number carries its `source` and `asOf`. If the provider is down and nothing is cached, the API
  says so instead of showing a made-up price.

## How to run it

### 1. What you need

- **Node.js 26** (it is built and tested on 26; the API uses Node's built-in `node:sqlite`) and npm.
- **Optional: Alpaca API keys** for live data. A free account at [alpaca.markets](https://alpaca.markets)
  works; the paper-trading keys can read market data. Without keys the app runs on built-in sample data for AAPL, NVDA, TSLA, BTC and ETH.

### 2. Install

```bash
git clone https://github.com/ornelasedward/Vantheon-Data-Backend-UI.git
cd Vantheon-Data-Backend-UI
npm ci
```

### 3. Configure

```bash
cp .env.example .env.local
```

Open `.env.local` and set `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY` if you have them. Every other
setting has a default; `.env.example` explains each one. `.env.local` is gitignored, and only the API reads it.

### 4. Start it

```bash
PORT=3000 npm run dev:stack
```

This starts both apps: the web app on [http://localhost:3000](http://localhost:3000) and the API on
`http://localhost:4000` (always PORT + 1000). The first start creates the SQLite database at
`services/api/data/market-chat.db` and runs the migrations.

### 5. Try it

- Open [http://localhost:3000](http://localhost:3000) and ask "how is NVDA doing?" (or `$AMD`, or "costco").
- Tap the card to open the full symbol screen with the live price, chart ranges and watchlist.
- From a terminal:

```bash
curl -s localhost:4000/health
curl -s 'localhost:4000/api/symbols/NVDA?range=1D'
npx tsx scripts/live-check.ts ws://localhost:4000/hubs/market NVDA 20
```

The last command subscribes to the live hub for 20 seconds and prints every update.

### 6. Check it

```bash
npm test            # Vitest
npm run typecheck   # TypeScript
npm run build       # Next.js production build
```

### Good to know

- **Live prices need market hours** (09:30 to 16:00 New York, weekdays). Outside them the app shows the last
  price and marks the market closed. To see live updates at any hour, set
  `ALPACA_STREAM_URL=wss://stream.data.alpaca.markets/v2/test` and ask about `FAKEPACA`.
- **One live connection per Alpaca account.** If another copy of the app is running with the same keys,
  this one's live feed shows "reconnecting"; everything else still works.
- **Free-plan data is from the IEX exchange only**, so volume is IEX volume, not the whole market.
- **Start fresh** by stopping the app and deleting `services/api/data/`.

## Endpoints

| Endpoint | What it does |
|---|---|
| `GET /health` | Checks the API is running |
| `GET /api/symbols/:symbol?range=1D\|1W\|1M\|3M\|YTD\|1Y` | A stock's full view: price, change, chart, stats, summary |
| `GET /api/symbols/:symbol/bars?range=…` | Only the chart bars for one range |
| `POST /api/chat` | Send a message; get the reply and card (saved to SQLite) |
| `GET /api/conversations/:id` | Reload a saved chat |
| `GET /api/watchlists/default` | The watchlist with prices and sparklines |
| `WS /hubs/market` | Live connection: subscribe per stock, receive price, bar and status pushes |
