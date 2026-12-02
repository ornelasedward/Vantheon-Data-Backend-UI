import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../errors';
import type { ChatService } from '../services/chat';
import type { ConversationsService } from '../services/conversations';

const Body = z.object({ message: z.string().min(1).max(2000), conversationId: z.uuid().optional() });

// The reply is computed first, then the exchange is saved in one transaction (a failed reply stores nothing).
export const chatRoutes: FastifyPluginAsync<{ service: ChatService; conversations: ConversationsService }> = async (
  app,
  { service, conversations },
) => {
  app.post('/', async (request, reply) => {
    const body = Body.safeParse(request.body);
    if (!body.success) {
      throw new ApiError(400, 'INVALID_BODY', 'message must be a string of 1-2000 characters; conversationId, if set, a uuid');
    }
    const { message, conversationId } = body.data;
    const answer = await service.reply(message);
    const saved = conversations.append(conversationId, message, answer);
    reply.header('cache-control', 'no-store');
    return { ...answer, ...saved };
  });
};
