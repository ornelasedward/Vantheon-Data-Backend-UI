import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../errors';
import type { ChatService } from '../services/chat';

const Body = z.object({ message: z.string().min(1).max(2000) });

export const chatRoutes: FastifyPluginAsync<{ service: ChatService }> = async (app, { service }) => {
  app.post('/', async (request, reply) => {
    const body = Body.safeParse(request.body);
    if (!body.success) throw new ApiError(400, 'INVALID_BODY', 'message must be a string of 1-2000 characters');
    const answer = await service.reply(body.data.message);
    reply.header('cache-control', 'no-store');
    return answer;
  });
};
