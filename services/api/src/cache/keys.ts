import type { Range } from '@/lib/candles';

// Every cache key is built here: mc:cache1:entity:{type}:{id}:{view}, version in the view.
export const keys = {
  // v2: quote gained marketOpen.
  symbolView: (symbol: string, range: Range) => `mc:cache1:entity:view:${symbol}:${range}:v2`,
  bars: (symbol: string, range: Range) => `mc:cache1:entity:bars:${symbol}:${range}:v1`,
};
