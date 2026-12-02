import { describeQuote, reply, type AgentReply } from '@/lib/agent';
import { ApiError } from '../errors';
import type { SymbolsService } from './symbols';

export type ChatService = ReturnType<typeof createChatService>;

// The stub agent picks the symbol; the card comes from the symbols service (same provider and cache).
// Replies are not cached.
export function createChatService(symbols: SymbolsService) {
  return {
    async reply(message: string): Promise<AgentReply> {
      const base = reply(message);
      if (!base.view) return base;
      let view;
      try {
        view = await symbols.getView(base.view.quote.symbol, '1M');
      } catch (err) {
        // Provider down with no last-good, or unknown upstream: the fixture view is the last resort.
        if (err instanceof ApiError) return base;
        throw err;
      }
      return { text: describeQuote(view.quote), quote: view.quote, view };
    },
  };
}
