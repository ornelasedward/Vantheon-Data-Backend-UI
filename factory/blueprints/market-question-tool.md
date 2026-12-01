# Blueprint: market-question-tool

**User story.** "How's NVDA doing today?" → a short answer in plain words plus a
quote card (price, change, mini chart, as-of time), with numbers that came from
data, not from the model's memory.

**Risk:** low. Read-only tools.

## Contracts

Agent tools (names adapt to the repo's tool format; JSON Schema inputs):

```ts
get_quote({ query: string })            → Quote | { candidates: Instrument[] }
get_candles({ symbol, assetClass, interval, limit }) → Candle[]
```

Rich message part the chat renders:

```ts
type QuoteCard = { kind: 'quote_card'; quote: Quote; sparkline?: number[] };
```

## Shape

- The tools call the `market-data-adapter`. The model is told to quote numbers
  only from tool results and to say the as-of time.
- Ambiguous symbol → the agent asks one short question with the candidates.
- The chat renders `quote_card` parts as a component, not as markdown text.
- Stream the text; render the card when the tool result lands.

## States and edge cases

- Loading: card skeleton while the tool runs.
- Delayed data: card shows "delayed" and the time.
- Unknown symbol: the agent says it couldn't find it and suggests close matches.
- The model answers from memory without calling the tool → caught by the eval
  (see `conversation-evals`).

## Checks

1. Tool unit tests with the fake provider (found, ambiguous, unknown).
2. Screenshot of the chat at 390px with a quote card: price, change with sign
   and %, as-of time.
3. An eval case: "how is bitcoin doing" → `get_quote` was called and every
   number in the reply appears in the tool result.
