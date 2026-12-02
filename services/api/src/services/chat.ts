import { reply, type AgentReply } from '@/lib/agent';

export type ChatService = ReturnType<typeof createChatService>;

// The stub agent reads fixtures directly; replies are not cached.
export function createChatService() {
  return {
    async reply(message: string): Promise<AgentReply> {
      return reply(message);
    },
  };
}
