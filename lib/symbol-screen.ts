// The LIVE chart keeps at most this many points (seed closes + ticks), newest last.
export const LIVE_MAX_POINTS = 300;

// Today's move from the previous close, in quote currency and percent.
export function todayChange(price: number, prevClose: number): { abs: number; pct: number } {
  const abs = price - prevClose;
  return { abs, pct: (abs / prevClose) * 100 };
}

// Chart trend colour: against the previous close when given (the same basis as todayChange), else the first point.
export function trendUp(first: number, last: number, prevClose?: number): boolean {
  return last >= (prevClose ?? first);
}

// The LIVE range: seed closes, then each hub quote tick, capped to the newest LIVE_MAX_POINTS.
export function liveSeries(seed: number[], ticks: { price: number; asOf: string }[]): number[] {
  return [...seed, ...ticks.map((t) => t.price)].slice(-LIVE_MAX_POINTS);
}

// Same symbol rule as /api/symbols/:symbol; anything else is shown as unknown without a request.
export const SYMBOL_PATTERN = /^[A-Z][A-Z0-9.\-]{0,11}$/;

// sessionStorage: set when a chat card opens the screen, so its back control returns through history.
export const OPENED_FROM_CHAT_KEY = 'mc:openedFromChat';
// sessionStorage: the chat list's scrollTop when a card opened the screen, restored if the chat mounts again.
export const CHAT_SCROLL_KEY = 'mc:chatScroll';
// id of the chat's <main>: made inert while the symbol sheet is drawn over it.
export const CHAT_ID = 'chat';
