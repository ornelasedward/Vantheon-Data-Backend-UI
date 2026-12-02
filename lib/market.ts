import { z } from 'zod';

export const AssetClass = z.enum(['equity', 'crypto']);
export type AssetClass = z.infer<typeof AssetClass>;

export const Quote = z.object({
  symbol: z.string(),
  name: z.string(),
  assetClass: AssetClass,
  price: z.number(),
  changePct24h: z.number(),
  asOf: z.string(),
  source: z.string(),
  delayed: z.boolean(),
  // Equities only; fixture quotes leave it unset.
  marketOpen: z.boolean().optional(),
});
export type Quote = z.infer<typeof Quote>;

// Fixed data so the app runs with no keys. A real provider replaces this module's internals.
const FIXTURES: Record<string, Omit<Quote, 'asOf' | 'source' | 'delayed'>> = {
  AAPL: { symbol: 'AAPL', name: 'Apple Inc.', assetClass: 'equity', price: 241.12, changePct24h: 0.84 },
  NVDA: { symbol: 'NVDA', name: 'NVIDIA Corp.', assetClass: 'equity', price: 182.4, changePct24h: -1.92 },
  TSLA: { symbol: 'TSLA', name: 'Tesla Inc.', assetClass: 'equity', price: 402.77, changePct24h: 3.15 },
  MSFT: { symbol: 'MSFT', name: 'Microsoft Corp.', assetClass: 'equity', price: 478.53, changePct24h: 0.36 },
  AMZN: { symbol: 'AMZN', name: 'Amazon.com Inc.', assetClass: 'equity', price: 229.84, changePct24h: -0.72 },
  BTC: { symbol: 'BTC', name: 'Bitcoin', assetClass: 'crypto', price: 94210.5, changePct24h: -0.41 },
  ETH: { symbol: 'ETH', name: 'Ethereum', assetClass: 'crypto', price: 3188.02, changePct24h: 1.27 },
};

const ALIASES: Record<string, string> = { apple: 'AAPL', nvidia: 'NVDA', tesla: 'TSLA', bitcoin: 'BTC', ethereum: 'ETH' };

export function resolveSymbol(text: string): string | null {
  const lower = text.toLowerCase();
  for (const [alias, symbol] of Object.entries(ALIASES)) if (lower.includes(alias)) return symbol;
  for (const symbol of Object.keys(FIXTURES)) if (new RegExp(`\\b${symbol}\\b`, 'i').test(text)) return symbol;
  return null;
}

export function getQuote(symbol: string, now: Date = new Date()): Quote | null {
  const base = FIXTURES[symbol.toUpperCase()];
  if (!base) return null;
  return { ...base, asOf: now.toISOString(), source: 'fixture', delayed: false };
}
