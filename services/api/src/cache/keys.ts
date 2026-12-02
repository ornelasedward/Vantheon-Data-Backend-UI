import type { Range } from '@/lib/candles';

// Every cache key is built here: mc:cache1:entity:{type}:{id}:{view}, version in the view.
// One key per upstream call; views are assembled from these pieces and not cached.
export const keys = {
  snapshot: (symbol: string) => `mc:cache1:entity:snapshot:${symbol}:quote:v2`,
  bars: (symbol: string, range: Range) => `mc:cache1:entity:bars:${symbol}:${range}:v1`,
  assets: (assetClass: 'us_equity') => `mc:cache1:entity:assets:${assetClass}:list:v1`,
};
