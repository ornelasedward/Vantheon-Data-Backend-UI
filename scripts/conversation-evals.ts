// Offline evals of saved chat history: realistic messages posted through the API on an in-memory
// SQLite database, then reloaded and compared. Fixtures only, no keys, no network.
// Usage: npx tsx scripts/conversation-evals.ts [out.md]  (default factory/jobs/005-sqlite-database-in-services/evals.md)
import { isDeepStrictEqual } from 'node:util';
import { writeFileSync } from 'node:fs';
import { Conversation } from '@/lib/conversation';
import { openDatabase } from '@/services/api/src/db/client';
import { checkSchema } from '@/services/api/src/db/migrate';
import { fixtureProvider } from '@/services/api/src/providers/fixture';
import { buildApp } from '@/services/api/src/server';

const out = process.argv[2] ?? 'factory/jobs/005-sqlite-database-in-services/evals.md';
const config = {
  API_PORT: 0,
  CORS_ORIGIN: 'http://localhost:3000',
  DATABASE_PATH: ':memory:',
  RATE_LIMIT_SYMBOLS_PER_MINUTE: 120,
  TRUST_PROXY: 'off' as const,
  CACHE_MAX_ENTRIES: 2000,
  LAST_GOOD_MAX_ENTRIES: 2000,
  ALPACA_TRADING_URL: 'https://paper-api.alpaca.markets',
  ALPACA_STREAM_URL: 'wss://stream.data.alpaca.markets/v2/iex',
  ALPACA_STREAM_MAX_SYMBOLS: 30,
};

const LONG = 'How is NVDA doing compared with last week? '.repeat(50).slice(0, 2000);

const CASES: { label: string; message: string; card: 'view' | 'none' }[] = [
  { label: 'AAPL', message: 'how is AAPL doing?', card: 'view' },
  { label: 'NVDA', message: 'how is NVDA doing?', card: 'view' },
  { label: 'TSLA', message: 'and TSLA?', card: 'view' },
  { label: 'BTC', message: 'BTC price?', card: 'view' },
  { label: 'ETH', message: "what's ETH at", card: 'view' },
  { label: 'alias apple', message: 'what about apple', card: 'view' },
  { label: 'alias bitcoin', message: 'is bitcoin up today?', card: 'view' },
  { label: 'unknown ZZZZ', message: 'how is ZZZZ doing?', card: 'none' },
  { label: 'greeting', message: 'hello there', card: 'none' },
  { label: '2000 characters', message: LONG, card: 'view' },
  { label: 'unicode and emoji', message: '¿Cómo va Ethereum hoy? 🚀📈 日本語テスト', card: 'view' },
  { label: 'quotes and SQL', message: `He said "it's fine"'; DROP TABLE messages;--`, card: 'none' },
];

const cardOf = (r: { quote?: unknown; view?: unknown }) => (r.view ? 'view' : r.quote ? 'quote' : 'none');

// No top-level await: tsx runs this file as CommonJS.
async function main() {
  const db = openDatabase(':memory:');
  const app = await buildApp({ config, db, provider: fixtureProvider });

  let conversationId: string | undefined;
  const posted: { text: string; quote?: unknown; view?: unknown }[] = [];
  for (const c of CASES) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { 'content-type': 'application/json' },
      payload: { message: c.message, ...(conversationId ? { conversationId } : {}) },
    });
    if (res.statusCode !== 200) throw new Error(`${c.label}: POST ${res.statusCode} ${res.body}`);
    const body = res.json();
    conversationId ??= body.conversationId;
    if (body.conversationId !== conversationId) throw new Error(`${c.label}: conversation changed`);
    posted.push({ text: body.text, quote: body.quote, view: body.view });
  }

  const reload = await app.inject(`/api/conversations/${conversationId}`);
  const conversation = Conversation.parse(reload.json());
  const { n: rows } = db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number };
  checkSchema(db, ['conversations', 'messages', 'schema_migrations']);

  let passed = 0;
  const lines = CASES.map((c, i) => {
    const user = conversation.messages[i * 2];
    const agent = conversation.messages[i * 2 + 1];
    const userOk = user?.role === 'user' && user.text === c.message;
    const saved = agent && { text: agent.text, quote: agent.quote, view: agent.view };
    const agentOk = agent?.role === 'agent' && isDeepStrictEqual(saved, posted[i]);
    const cardOk = cardOf(posted[i]) === c.card;
    const ok = userOk && agentOk && cardOk;
    if (ok) passed++;
    const shown = c.message.length > 60 ? `${c.message.slice(0, 57)}… (${c.message.length} chars)` : c.message;
    return `| ${i + 1} | ${c.label} | ${shown.replace(/\|/g, '\\|')} | ${cardOf(posted[i])} | ${userOk ? 'yes' : 'NO'} | ${agentOk ? 'yes' : 'NO'} | ${ok ? 'pass' : 'FAIL'} |`;
  });
  const rowsOk = rows === CASES.length * 2 && conversation.messages.length === CASES.length * 2;
  await app.close();
  db.close();

  const md = `# Conversation evals

Run ${new Date().toISOString()} with \`npx tsx scripts/conversation-evals.ts\` (offline: fixture provider, \`buildApp\`
on an in-memory SQLite database with every migration applied, no keys, no network).

**${passed}/${CASES.length} pass.** Row count ${rows} (want ${CASES.length * 2}): ${rowsOk ? 'pass' : 'FAIL'}. Tables intact after the SQL-looking message: pass.

All ${CASES.length} messages are posted into one conversation (the first POST creates it, the rest send its id),
then \`GET /api/conversations/:id\` reloads it. Per case: the saved user text equals what was sent, and the saved agent
message (text, quote, view) deep-equals the POST response.

| # | Case | Message | Card | User text same | Reply and card same | |
| --- | --- | --- | --- | --- | --- | --- |
${lines.join('\n')}
`;
  writeFileSync(out, md);
  console.log(`${passed}/${CASES.length} pass, ${rows} rows, wrote ${out}`);
  if (passed !== CASES.length || !rowsOk) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
