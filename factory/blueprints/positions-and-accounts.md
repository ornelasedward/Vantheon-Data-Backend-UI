# Blueprint: positions-and-accounts

**User story.** "What am I holding?" in chat and the Portfolio screen in the app
show the same numbers: balances, positions, unrealised and realised P&L, with
an as-of time.

**Risk:** medium (reads private account data). Escalate if it links a new
account or stores broker credentials.

## Contracts

```ts
type Account = { id: string; broker: string; kind: 'cash'|'margin'|'perp'|'paper'; currency: string;
                 equity: number; cash: number; buyingPower: number; asOf: string };
type Position = { accountId: string; instrument: Instrument; qty: number; avgEntry: number;
                  markPrice: number; marketValue: number; unrealizedPnl: number; unrealizedPnlPct: number;
                  leverage?: number; liquidationPrice?: number; asOf: string };

GET /accounts             → Account[]
GET /accounts/:id/positions → Position[]
```

Agent tool: `get_portfolio({ accountId? })` → accounts + positions, read-only,
scoped to the signed-in user by the server, never by a model-supplied user id.

## Shape

- One server module computes P&L; chat and app both call it (no duplicate math
  in the client).
- App screen: totals at top, positions list, tap → position detail with an
  action card into `order-preview-confirm` for close/reduce.
- Chat: a `portfolio_card` part with the top positions.

## States and edge cases

- No accounts linked → empty state with "link an account".
- Stale broker sync → show the as-of time and a "refreshing" state.
- Perps: show leverage and liquidation price; flag positions near liquidation.
- Mixed currencies: convert for totals, show native per position.

## Checks

1. Unit tests for P&L math (long, short, partial close, fees) with fixed data.
2. The tool returns only the caller's accounts (test with two users).
3. Screenshots of the portfolio screen and the chat card at 390px, same totals.
