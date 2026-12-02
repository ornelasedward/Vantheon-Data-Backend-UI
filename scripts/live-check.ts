// Connects to the market hub, subscribes one symbol and prints every envelope for N seconds.
// Usage: npx tsx scripts/live-check.ts <ws url> <symbol> [seconds=30] [origin]
// The origin defaults to the dev-stack web app (API port - 1000), which the hub requires.
import { WebSocket } from 'ws';
import { HubEnvelope } from '@/lib/live/envelope';

const [url, symbol, seconds = '30', originArg] = process.argv.slice(2);
if (!url || !symbol) {
  console.error('usage: npx tsx scripts/live-check.ts <ws url> <symbol> [seconds=30] [origin]');
  process.exit(2);
}
const hub = new URL(url);
const origin = originArg ?? `http://${hub.hostname}:${Number(hub.port) - 1000}`;

const counts: Record<string, number> = {};
const ws = new WebSocket(url, { origin });
ws.on('open', () => {
  console.log(`connected ${url} (origin ${origin}); subscribing ${symbol} for ${seconds} s`);
  ws.send(JSON.stringify({ action: 'subscribe', symbol }));
});
ws.on('message', (data) => {
  const e = HubEnvelope.parse(JSON.parse(String(data)));
  counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  const at = new Date().toISOString();
  if (e.kind === 'status') console.log(`${at} status ${e.status}${e.reason ? ` ${e.reason}` : ''}`);
  else console.log(`${at} ${JSON.stringify(e)}`);
});
ws.on('close', (code, reason) => {
  console.log(`closed ${code} ${String(reason)}`);
  process.exitCode = 1;
});
ws.on('error', (err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
setTimeout(() => {
  console.log(`done: ${JSON.stringify(counts)}`);
  ws.terminate();
  process.exit(process.exitCode ?? 0);
}, Number(seconds) * 1000);
