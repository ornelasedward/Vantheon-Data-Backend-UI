# Blueprint: order-preview-confirm

**User story.** The agent can suggest a trade but never places one on its own.
The user sees exactly what will happen (asset, side, size, order type, est.
price, fees, est. total) and confirms once. What they confirmed is exactly what
gets sent.

**Risk:** high. Always escalates to a human at the gate. Build against a paper
or sandbox broker only.

## Contracts

```ts
type OrderRequest = {
  accountId: string; symbol: string; assetClass: AssetClass;
  side: 'buy' | 'sell'; type: 'market' | 'limit';
  qty?: number; notional?: number; limitPrice?: number;
  timeInForce?: 'day' | 'gtc' | 'ioc'; leverage?: number;   // perps
};

type OrderPreview = {
  previewId: string; request: OrderRequest;
  estPrice: number; estQty: number; estFees: number; estTotal: number;
  warnings: string[];             // e.g. "market is closed", "exceeds your daily limit"
  expiresAt: string;              // short, e.g. 60-120 s
  confirmToken: string;           // single use, bound to this preview's amounts
};

POST /orders/preview  (OrderRequest)                    → OrderPreview
POST /orders/confirm  { previewId, confirmToken }       → { orderId, clientOrderId, status }
GET  /orders/:id                                        → { status, filledQty, avgPrice, ... }
```

Agent tool: `preview_order(OrderRequest)` only. There is no agent tool that
confirms. Confirm is a user tap in the UI.

## Server rules

- Validate server-side: account belongs to the user, symbol allowed, size within
  the user's limits (max order, daily loss), buying power.
- `confirmToken` is stored hashed, tied to `previewId` and the exact amounts,
  single use, expires. Changing anything means a new preview.
- Create `clientOrderId` before calling the broker and store the intent first.
  On timeout, look the order up by `clientOrderId` before retrying, never
  blind-resubmit.
- Write an audit row for preview, confirm, broker response.
- Broker notes (Alpaca as the example): send your `client_order_id` on order
  create and look an order up by it after a timeout; build against the paper
  endpoint or the Broker API sandbox; respect existing server-side caps (max
  notional, price collar, daily live notional) instead of adding new ones.

## UI states

Preview sheet → Confirming (button disabled, no double tap) → Submitted →
Filled / Partially filled / Rejected (with the broker's reason) / Unknown
("checking status…" then resolved by lookup). Expired preview → "prices moved,
review again".

## Checks

1. Server tests: preview → confirm happy path; reused token rejected; expired
   token rejected; amount tampered after preview rejected; over-limit rejected
   at preview with a warning and at confirm with an error.
2. Double confirm (two quick calls) places one order (idempotency test).
3. Timeout path: broker mock times out, the order is looked up by
   `clientOrderId`, not resubmitted.
4. Screenshot of the preview sheet at 390px showing every field above.
