# Market Chat (practice repo)

A small stand-in for an agent-first trading app, used to rehearse the factory.
Next.js App Router, TypeScript, Tailwind v4, Zod, Vitest. The "agent" in `lib/agent.ts`
is a stub that answers from `lib/market.ts` fixtures; no API keys are needed.

- Dev: `npm run dev -- --port <port>`
- Checks: `npm test`, `npm run typecheck`, `npm run build`
- Validate request bodies with Zod in route handlers (`app/api/chat/route.ts`).
- Theme colours live in `app/globals.css` (`@theme`); use those classes, not hex values.
