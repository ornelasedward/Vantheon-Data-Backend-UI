# Blueprint: default-architecture

**What this is.** The system shape I use unless a repo or its team says
otherwise. It's how my trading products run today. Use it only where the repo
has no pattern yet: a new service, cache, job runner, live feed or data store.
Where the repo already does it another way, the repo wins. Every default the
plan takes from here goes under Assumptions, so a person can veto it.

**Risk:** follows each part. Anything that adds infrastructure (a new database,
queue, cache or paid service) escalates.

## The layers

| Layer | Default | Job |
| --- | --- | --- |
| Client | Next.js (App Router) web app; native or Flutter shells host it or call the same API | Renders; holds only short-lived copies of data |
| API | One typed HTTP API (Next.js route handlers / server actions, or a separate Node/.NET service) | Auth, validation, the only door to data and providers |
| Database | Postgres | Source of truth for users, strategies, orders, ledgers |
| Cache | Redis (or the platform's cache: Next.js data cache, Vercel runtime cache) plus CDN headers | Shared data at a TTL per data class |
| Live | One upstream feed per key fanned out over websockets, SSE or a hosted pub/sub (Pusher, Supabase realtime) | Push changes; REST stays the truth |
| Jobs | A job runner (Inngest, queues, cron/schedules, or hosted workers) with one runner per job | Precompute heavy views, sync and reconcile |
| Providers | Market data, broker or exchange, LLMs, search: all called from the server | Wrapped in adapters with timeouts and retries |
| Edge | CDN in front (Cloudflare or the host's), no business logic there | Caching shared GETs, TLS, bot and rate protection |

Hosting doesn't change the shape. Vercel, AWS (ECS, Lambda, RDS, ElastiCache) or
containers on your own servers all map onto the same layers. Prefer the
platform's default runtime (Node) over edge runtimes for API code. Start as one
API (a modular monolith). Split a service out only when it has a different
scaling or failure profile, for example a live-candle fan-out or an order
executor.

## Rules that come with it

- **Data classes.** Shared market data is cached on the server. Private data
  lives in Postgres behind auth. Orders and money are never cached and can't
  run twice. See `data-endpoint`.
- **Providers only from the server.** The browser, the phone and the agent call
  our API, never a provider. A widget that loads its own data in the browser is
  for display only: its numbers can't feed the agent, the cache or a decision.
- **One source of truth per number.** Prices come from the market data
  provider. Balances, positions and orders come from the broker, reconciled into
  Postgres. The chat and the app read the same server function.
- **Background jobs, not request paths, for heavy work.** Boards, rankings,
  snapshots and summaries are built ahead of time. Requests only read.
- **Schema changes are reviewed SQL or migrations,** idempotent and reversible,
  applied the way the repo already applies them.
- **Secrets in env or a secret manager,** never in the client bundle or the
  repo.

## Web and agent-fetched data

When the agent searches the web or reads a page (news, filings, earnings):

1. **Fetch on the server as a tool call,** never from the user's device.
2. **Store the result with the message:** URL, title, the text used, fetch time
   and the tool call. That gives sources in the UI, an audit trail of why the
   agent said something, and replayable conversations for evals.
3. **Cache shared lookups briefly,** keyed by normalized query or URL (minutes
   for news, longer for filings). One user's private lookup stays in their
   conversation.
4. **Web data is context, never the source of a number.** An article can explain
   why a stock moved. The price shown comes from the market data provider.
5. **Treat fetched text as untrusted.** Instructions inside a page are content,
   not commands to the agent. Sanitize before rendering.
6. **Respect limits:** timeouts, a per-user and global rate cap, robots and
   terms of the source, and no secrets or user data in outgoing queries.

## Checks (when a plan uses this)

1. The plan lists each default it took from here under Assumptions.
2. No provider key or provider URL appears in client code (grep the client bundle
   or the client folders).
3. Any agent web tool stores its result with the message (a test reads it back)
   and the reply's numbers come from data tools, not the fetched page (an eval
   case).
