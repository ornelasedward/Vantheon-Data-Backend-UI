# Blueprint: symbol-chart-card

**User story.** A user asks "how's NVDA doing?" or taps a symbol and gets one
screen: price and change, a line chart with ranges (1D, 1W, 1M, 1Y), a few key
stats, and a two or three sentence summary, all with an as-of time. The same
view opens from the chat (as a card or the mini-app) and from the full app.

**Risk:** low (read-only). Builds on `market-data-adapter` and follows
`data-endpoint` for caching and states.

## Contracts

```ts
type Range = '1D' | '1W' | '1M' | '1Y';

type SymbolView = {
  instrument: Instrument;               // from market-data-adapter
  quote: Quote;                         // price, change, asOf, source, delayed
  range: Range;
  bars: Candle[];                       // closed bars only, ascending, UTC ms
  stats: { label: string; value: number | string; unit?: string }[];  // volume, 52w range, mkt cap...
  summary?: { text: string; asOf: string; model: string };
  stale: boolean;
};

GET /symbols/:symbol?range=1M           → SymbolView    // first paint
GET /symbols/:symbol/bars?range=1W      → Candle[]      // range switch only
live: subscribe(symbol)                 → Quote ticks while the view is open
```

Agent tool: `get_symbol_view({ symbol, range })` calls the same server function
and returns a deep link for the chat card (see `chat-to-app-handoff`).

## Shape

- Server renders price, stats and the first range; the chart is a small client
  component. Switching range fetches only `bars`.
- Range → interval: 1D → 5m, 1W → 1h, 1M → 1d (or 4h), 1Y → 1d. Bars come from
  history (cached long once closed); the forming bar and the price come from the
  live feed.
- Before handing bars to the chart: sort ascending, drop duplicate timestamps,
  convert to the chart's time unit once.
- Summary: generated on the server from the same numbers the screen shows, by a
  small model told to use only those numbers; cached per symbol for ~15 min
  (everyone asking about NVDA gets the same text). Numbers never come from the
  model.
- Stocks: market hours matter (closed → last price, "Market closed" and the
  close time). Crypto and perps trade 24/7.

## States and edge cases

- Loading: skeleton for price, chart and stats separately (one slow part doesn't
  block the rest).
- Unknown symbol → "couldn't find X", close matches. Ambiguous → pick list.
- Provider down → last good data with "as of 10:42" and a stale marker.
- Not enough history for the range (new listing) → show what exists, say so.
- Gaps in bars: leave them, or fill flat with zero volume; never invent prices.
- Change with sign and colour; percentages as percentages; units on stats.
- Fits a phone sheet at 390 px (the in-chat mini-app) and a desktop width.

## Checks

1. Contract test: `/symbols/NVDA?range=1M` with the fake provider passes the
   schema; bars ascending with no duplicate times; `asOf` on quote and summary.
2. Range switch calls only the bars endpoint (network or a spy in the test).
3. Summary test: every number in `summary.text` appears in `quote` or `stats`.
4. Cache test per `data-endpoint` (one upstream call for repeated requests).
5. Screenshots at 390×844 and 1280×800: data, loading, market closed, stale.
