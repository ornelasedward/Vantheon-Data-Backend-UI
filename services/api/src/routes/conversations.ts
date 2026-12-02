import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../errors';
import type { ConversationsService } from '../services/conversations';

const Params = z.object({ id: z.uuid() });

export const conversationRoutes: FastifyPluginAsync<{ service: ConversationsService }> = async (app, { service }) => {
  app.get('/:id', async (request, reply) => {
    const params = Params.safeParse(request.params);
    if (!params.success) throw new ApiError(400, 'INVALID_ID', 'id must be a uuid');
    const conversation = service.get(params.data.id);
    // One person's chat: never stored by a shared cache.
    reply.header('cache-control', 'private, no-store');
    return conversation;
  });
};
