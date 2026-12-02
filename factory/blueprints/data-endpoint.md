# Blueprint: data-endpoint

**User story.** Any screen or agent tool that needs data gets it from one typed
endpoint that is fast for everyone, private where it must be, honest about how
old it is, and still answers when a provider is slow or down.

**Risk:** low for shared read-only data; medium for private user data; anything
that writes money or orders also follows `order-preview-confirm`.

Read this whenever a job adds or changes an endpoint, a query, a cache, a
background job or a live feed, even if the request names another blueprint.
These are defaults: where the repo already does it differently, the repo wins
(FACTORY.md's Data layer). For which layers exist at all (cache, jobs, live
feed), see `default-architecture`. The rules are stack-agnostic: Next.js route handlers or server actions, a .NET
or Node API, on Vercel, AWS or containers. Use the repo's own names for each
piece (FACTORY.md's Map).

## 1. Classify the data first

| Class | Example | Where truth lives | Cache |
| --- | --- | --- | --- |
| Shared, fast-changing | quotes, mids, open interest | provider | seconds, shared |
| Shared, slow or closed | closed candles, fundamentals, symbol lists, leaderboards | provider or own read model | minutes to a day, shared |
| Shared, derived | AI summaries, boards, rankings | own job output | precomputed; minutes |
| Private | balances, positions, strategies | own DB, reconciled with the broker | per user only, short, or none |
| Money | orders, transfers, withdrawals | broker or ledger | never cached |
| Web / agent-fetched | news, filings, pages the agent read | stored with the message | short, shared only for public lookups |

Write the class of every new field into the plan. Shared and private data never
share a cache key.

## 2. Contract

- One response type per view, validated (Zod or the repo's equivalent) at the
  server edge and typed on the client. Provider shapes are mapped to our own
  types at the boundary, so a provider swap doesn't touch the UI.
- Every market number carries `asOf` (time of the data, not of the request) and
  `source`; stale or delayed data says so (`stale: true`), never pretends.
- Times in UTC; pick ms or seconds once and convert at the edge. Prices as
  numbers in quote currency, percentages as percentages.
- Params validated with caps (interval enum, `end > start`, `limit` ≤ provider
  max). Errors in one shape the client can branch on: `{ code, message }`, plus
  `retryAfterSeconds` on 429.
- Identity comes from the session on the server, never from a param or the
  model. Private endpoints check ownership.
- Lists page by cursor or time window; one call never returns unbounded rows.

## 3. Pulling from providers

- Keys and provider calls stay server-side. The browser and the agent call our
  endpoint, never the provider. A widget that loads its own data in the browser
  is display-only: its numbers can't feed the agent, the cache or a decision.
- Web pages and search results the agent reads follow "Web and agent-fetched
  data" in `default-architecture`: fetched on the server, stored with the
  message, context only, never the source of a number.
- Every upstream call has a timeout and bounded retries with backoff and
  jitter, only on timeouts, 5xx and 429 (honour Retry-After, capped). Never
  retry a call that spends money.
- Respect the provider's rate limit in one place; when trading and screens share
  a budget, trading gets priority.
- A dead key or unsupported symbol returns an empty result or a typed error,
  not a 500 on every request (crawlers will hit chart URLs).

## 4. Caching

- Cache on the server behind the provider interface (a decorator), keyed in one
  place by `view + params (+ user for private)`, with a version in the key
  (`quote:v2`) that is bumped when the shape changes.
- TTL matches how fast the data changes: live quote 2-10 s, today's candles
  ~1 min, closed history long (it never changes), fundamentals hours, symbol
  lists a day, derived boards and summaries 5-30 min.
- Single-flight: concurrent misses for the same key share one upstream fetch.
- Fresh / stale / hard: inside fresh, serve; inside stale, serve at once and
  refresh in the background; past hard, fetch. On provider failure serve the
  last good value marked stale rather than an error.
- HTTP: `Cache-Control: public, s-maxage=<fresh>, stale-while-revalidate=<stale>`
  on shared GETs so the CDN absorbs traffic; `private, no-store` on user data.
  Check one header in the response: a stray `no-store` silently turns caching
  off.
- The cache fails open: if Redis or the cache store is down, the request still
  answers from the source.
- Invalidate on writes by tag or key, not by waiting for TTL, for anything the
  user just changed.

## 5. Live data

- One upstream subscription per key (symbol + channel), fanned out to every
  client watching it; ref-count it and close it with the last watcher.
- History endpoints return closed bars only; the live channel owns the bar still
  forming.
- On reconnect, resync from REST (history or the current snapshot) instead of
  trusting the stream; keep a slow REST poll as a safety net if the stream goes
  quiet.
- Pushes are notices; the authoritative read stays the REST endpoint. Without
  sticky sessions, fan out across instances through a pub/sub channel.

## 6. Precompute and storage

- Heavy views (boards, rankings, performance, daily snapshots) are built by a
  background job into a read model or cache, so the request path only reads.
  Run the job well inside the TTL, cap its time, and make sure only one instance
  runs it (a DB advisory lock or a lease).
- Indexes match the queries, including scope: a unique key used per user is
  unique on `(user_id, key)`.
- Schema changes are idempotent and reversible (`IF NOT EXISTS`, an undo
  script), and the app checks at start that the schema it needs exists.

## 7. Client

- Server-render the first view with data and hand it to the client as a seed;
  the client refreshes when it's stale and preloads tabs the user can switch to.
- One API client: timeout, retries only on 5xx, a typed `{ data, error, code }`
  result, and backing off on 429.
- States for every view: loading skeleton, empty, error with retry, stale (show
  the as-of time), and market closed where it applies.

## Checks

1. Contract test: the endpoint's response passes its schema with a fake
   provider; `asOf` and `source` present on every market number.
2. Cache test: two calls inside the TTL make one upstream call; ten concurrent
   misses make one upstream call.
3. Failure test: provider throws → last good value returned with `stale: true`
   (or a typed error if there is none), not a 500.
4. Auth test (private data): user A cannot read user B's data.
5. `curl -I` on a shared GET shows the intended `Cache-Control`.
6. Screenshot of the consuming screen in loading, data and error states.

## Lessons from running this in production

- A cache layer that was wired but never ran (a listener that failed at start, a
  filter applied to no route) looked fine in code review. Prove the cache path
  works with a test or a log line, not by reading.
- A provider key that expired turned every chart request into a 500; return
  empty plus a fallback provider, and throttle the error alerts.
- Polling the provider through the backend with no last-good copy meant one
  provider hiccup became a 502 on every client poll.
- A unique index scoped wider than the lookup let one user's request fail
  another's. Scope indexes to how they are queried.
