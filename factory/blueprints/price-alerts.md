# Blueprint: price-alerts

**User story.** "Tell me if BTC drops below 90k." The agent confirms the alert in
plain words; later the user gets a push/in-chat message when it fires, once.

**Risk:** low-medium (background job, notifications).

## Contracts

```ts
type Alert = { id: string; userId: string; instrument: Instrument;
               condition: { op: 'above'|'below'|'pct_move'; value: number; window?: '1h'|'24h' };
               status: 'active'|'fired'|'cancelled'; createdAt: string; firedAt?: string };

Agent tools: create_alert(...), list_alerts(), cancel_alert({ id })
```

## Shape

- Use the repo's job runner (Inngest, a queue, cron) rather than a new one.
- A worker checks active alerts against `market-data-adapter` on an interval
  (batched by instrument), fires once, marks `fired` in the same transaction as
  enqueueing the notification (no double fire).
- Fired alert posts into the conversation and sends a push via the repo's
  notification path, with an action card to the asset.

## Checks

1. Worker test with the fake provider: crosses threshold → fires once; stays
   across → no second fire; cancelled → never fires.
2. Agent tool tests: create, list, cancel only the caller's alerts.
3. Chat screenshot of the confirmation and of a fired alert message.
