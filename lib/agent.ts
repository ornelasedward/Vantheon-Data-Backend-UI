import { getQuote, resolveSymbol, type Quote } from './market';
import { getSymbolView, type SymbolView } from './symbol-view';

export type AgentReply = { text: string; quote?: Quote; view?: SymbolView };

export const helpText = 'I can look up a stock or crypto price. Try “how is NVDA doing?”';
export const notFoundText = (token: string) => `I couldn't find ${token}.`;

// Stand-in for the LLM agent: answers price questions from market data only.
export function reply(message: string): AgentReply {
  const symbol = resolveSymbol(message);
  if (!symbol) return { text: helpText };
  const quote = getQuote(symbol);
  if (!quote) return { text: notFoundText(symbol) };
  return { text: describeQuote(quote), quote, view: getSymbolView(symbol) ?? undefined };
}

export function describeQuote(quote: Quote): string {
  const dir = quote.changePct24h >= 0 ? 'up' : 'down';
  return `${quote.name} is ${dir} ${Math.abs(quote.changePct24h).toFixed(2)}% today.`;
}
