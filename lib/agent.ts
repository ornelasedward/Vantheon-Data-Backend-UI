import { getQuote, resolveSymbol, type Quote } from './market';
import { getSymbolView, type SymbolView } from './symbol-view';

export type AgentReply = { text: string; quote?: Quote; view?: SymbolView };

// Stand-in for the LLM agent: answers price questions from market data only.
export function reply(message: string): AgentReply {
  const symbol = resolveSymbol(message);
  if (!symbol) return { text: "I can look up a stock or crypto price. Try “how is NVDA doing?”" };
  const quote = getQuote(symbol);
  if (!quote) return { text: `I couldn't find ${symbol}.` };
  return { text: describeQuote(quote), quote, view: getSymbolView(symbol) ?? undefined };
}

export function describeQuote(quote: Quote): string {
  const dir = quote.changePct24h >= 0 ? 'up' : 'down';
  return `${quote.name} is ${dir} ${Math.abs(quote.changePct24h).toFixed(2)}% today.`;
}
