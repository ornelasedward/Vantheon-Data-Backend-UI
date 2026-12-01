import { z } from 'zod';
import { reply } from '@/lib/agent';

const Body = z.object({ message: z.string().min(1).max(2000) });

export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'message is required' }, { status: 400 });
  return Response.json(reply(parsed.data.message));
}
