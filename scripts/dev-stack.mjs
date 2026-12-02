// Starts the API on PORT+1000 and Next on PORT, wired to each other. Exits when either child exits.
import { spawn } from 'node:child_process';

const port = Number(process.env.PORT ?? 3000);
const apiPort = port + 1000;

const children = [
  spawn('npx', ['tsx', 'watch', 'services/api/src/server.ts'], {
    stdio: 'inherit',
    env: { ...process.env, API_PORT: String(apiPort), CORS_ORIGIN: `http://localhost:${port}` },
  }),
  spawn('npx', ['next', 'dev', '--port', String(port)], {
    stdio: 'inherit',
    env: { ...process.env, NEXT_PUBLIC_API_URL: `http://localhost:${apiPort}` },
  }),
];

let exiting = false;
function stop(code) {
  if (exiting) return;
  exiting = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  process.exitCode = code;
}

for (const child of children) child.on('exit', (code) => stop(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0));
