import { describeQuote, helpText, notFoundText, reply, type AgentReply } from '@/lib/agent';
import type { SymbolView } from '@/lib/symbol-view';
import { ApiError } from '../errors';
import type { SymbolsService } from './symbols';
import type { UniverseService } from './universe';

export type ChatService = ReturnType<typeof createChatService>;

// The universe picks the symbol from the message; the card comes from the symbols service (same provider
// and cache). Replies are not cached.
// `fixtureMode`: the provider is the fixture provider (no Alpaca keys), so a fixture card is the real answer.
export function createChatService(symbols: SymbolsService, universe: UniverseService, opts: { fixtureMode: boolean }) {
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
        // Provider down with no last-good: in fixture mode the fixture view (five fixtures only); with keys,
        // an honest text with no card, never fixture prices passed off as live.
        const base = opts.fixtureMode ? reply(found.symbol) : undefined;
        return base?.view ? base : { text: `I couldn't load ${found.symbol} right now.` };
      }
      return { text: describeQuote(view.quote), quote: view.quote, view };
    },
  };
}
