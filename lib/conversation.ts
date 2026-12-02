import { z } from 'zod';
import { Quote } from './market';
import { SymbolView } from './symbol-view';

// A saved chat message. Cards are snapshots of what the reply showed, with their own asOf and source.
export const ChatMessage = z.object({
  id: z.string(),
  role: z.enum(['user', 'agent']),
  text: z.string(),
  quote: Quote.optional(),
  view: SymbolView.optional(),
  createdAt: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

export const Conversation = z.object({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  messages: z.array(ChatMessage),
});
export type Conversation = z.infer<typeof Conversation>;
