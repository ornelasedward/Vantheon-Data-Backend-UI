# Blueprint: chat-to-app-handoff

**User story.** In the chat, the agent suggests an action ("Buy $500 of ETH?").
A card appears; tapping it opens the full app (Flutter, or a full web view) on
the exact screen, already filled in with what was discussed. When done, the
user lands back in the chat with the result posted.

**Risk:** medium. It carries user intent between surfaces. Never carries
credentials.

## Contracts

```ts
// Created server-side when the agent proposes an action.
type Intent = {
  id: string;                       // opaque, random, single use
  userId: string;
  kind: 'open_order_ticket' | 'view_position' | 'manage_account' | 'deposit';
  payload: Record<string, unknown>; // e.g. { symbol: 'ETH', side: 'buy', notionalUsd: 500 }
  conversationId: string;
  createdAt: string; expiresAt: string;  // short, e.g. 10 min
  status: 'pending' | 'opened' | 'completed' | 'expired' | 'cancelled';
};

type ActionCard = { kind: 'action_card'; intentId: string; title: string; summary: string; cta: string };
```

Link format: `https://<app-domain>/i/<intentId>` (universal/app link) with a
fallback custom scheme `<app>://i/<intentId>`. The app fetches the intent with
the user's own session; nothing sensitive is in the URL.

Return path: the app calls `POST /intents/<id>/complete { result }`; the chat
backend posts a message to `conversationId`.

## Shape

- Web/chat side: render `action_card`; on tap open the link; show
  "Opened in app" state; listen for completion (poll or realtime).
- App side (Flutter): route `/i/:id` (go_router or the repo's router) → fetch
  intent → route to the screen for `kind` with `payload` prefilled → mark
  `opened`.
- If the app isn't installed: web fallback screen or store link.

## Variant: mini-app inside a messaging app

When the chat lives in a messaging app (an iMessage, WhatsApp or Telegram mini-app)
the "app" is a web page in a native WebView, and the page talks to the native
host through a JS bridge, typically
`window.webkit.messageHandlers.<name>.postMessage(msg)`.

```ts
type BridgeMessage =
  | { type: 'close' } | { type: 'collapse' }
  | { type: 'openExternal'; url: string }
  | { type: 'context' }                 // ask the host for conversation/user context
  | { type: 'refreshSession' };

interface HostBridge { available: boolean; send(msg: BridgeMessage): void }
```

- Wrap the bridge in one module with a typed `send` and an `available` flag.
  Feature code never touches `window.webkit` directly.
- When the bridge is missing (plain browser, tests, desktop), fall back
  sensibly: close → navigate back, openExternal → `window.open`.
- Ship a fake bridge for tests and local dev that records messages.
- "Done" screens end with "Head back to your messages" plus a `close` call, and
  the server posts the result into the conversation.

## States and edge cases

- Expired or already-used intent → clear message and "ask the agent again".
- Signed out in the app → sign in, then continue to the same intent.
- Different user signed in → refuse; never show another user's intent.
- Payload values are only a prefill: the app re-validates everything, and any
  order still goes through `order-preview-confirm`.

## Checks

1. Server tests: create intent, fetch as owner (ok), fetch as other user (403),
   fetch after expiry (410), complete twice (second is rejected).
2. Chat screenshot with an action card at 390px.
3. App: a router test that `/i/<id>` resolves to the right screen with the
   payload prefilled (widget test in Flutter, or an e2e on web).
4. Mini-app variant: with the fake bridge, finishing the flow sends `close`;
   with no bridge, the fallback runs and nothing throws.
