import { z } from 'zod';
import { Candle } from '../candles';

// The /hubs/market protocol, shared by services/api and the web client.
export const LiveStatus = z.enum(['live', 'closed', 'reconnecting', 'stale', 'unavailable']);
export type LiveStatus = z.infer<typeof LiveStatus>;

// not-streamed = crypto (fixtures); no-keys = no Alpaca keys; symbol-cap = over the streamed-symbol cap.
export const UnavailableReason = z.enum(['no-keys', 'symbol-cap', 'auth-failed', 'not-streamed']);
export type UnavailableReason = z.infer<typeof UnavailableReason>;

// Client -> server, one JSON text frame. Same symbol rule as the /api/symbols route.
export const HubRequest = z.object({
  action: z.enum(['subscribe', 'unsubscribe']),
  symbol: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.string().regex(/^[A-Z][A-Z0-9.\-]{0,11}$/)),
});
export type HubRequest = z.infer<typeof HubRequest>;

// Server -> client. Pushes are notices; GET /api/symbols/:symbol stays the source of truth.
export const HubEnvelope = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('quote'),
    symbol: z.string(),
    price: z.number(),
    // Against the previous close; null when there is no REST snapshot to take it from.
    changePct24h: z.number().nullable(),
    // ISO UTC, time of the trade.
    asOf: z.string(),
    source: z.string(),
  }),
  // The forming 5-min bar of the 1D chart (t = bucket open, UTC ms), same shape as /bars?range=1D.
  z.object({ kind: z.literal('bar'), symbol: z.string(), range: z.literal('1D'), bar: Candle, source: z.string() }),
  z.object({
    kind: z.literal('status'),
    symbol: z.string(),
    status: LiveStatus,
    reason: UnavailableReason.optional(),
    asOf: z.string(),
  }),
  // A bad client message, in the { code, message } error shape.
  z.object({ kind: z.literal('error'), code: z.string(), message: z.string() }),
]);
export type HubEnvelope = z.infer<typeof HubEnvelope>;
