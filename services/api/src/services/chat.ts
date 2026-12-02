import { describeQuote, helpText, notFoundText, reply, type AgentReply } from '@/lib/agent';
import type { SymbolView } from '@/lib/symbol-view';
import { ApiError } from '../errors';
import type { SymbolsService } from './symbols';
import type { UniverseService } from './universe';

export type ChatService = ReturnType<typeof createChatService>;

// The universe picks the symbol from the message; the card comes from the symbols service (same provider
// and cache). Replies are not cached.
export function createChatService(symbols: SymbolsService, universe: UniverseService) {
  return {
    async reply(message: string): Promise<AgentReply> {
      const found = await universe.resolve(message);
      if (!found) return { text: helpText };
      if (found.kind === 'unknown') return { text: notFoundText(found.token) };
      let view: SymbolView;
      try {
        view = await symbols.getView(found.symbol, '1M');
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (err.status === 404) return { text: notFoundText(found.symbol) };
        // Provider down with no last-good: the fixture view is the last resort, for the five fixtures only.
        const base = reply(found.symbol);
        return base.view ? base : { text: `I couldn't load ${found.name} right now.` };
      }
      return { text: describeQuote(view.quote), quote: view.quote, view };
    },
  };
}
