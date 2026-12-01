// Factory dashboard: node factory/dashboard/server.mjs [port]
// Zero dependencies. Reads factory/jobs/* and serves a live view on localhost only.
import { createServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const factoryDir = resolve(here, '..');
const jobsDir = join(factoryDir, 'jobs');
const port = Number(process.argv[2] || process.env.FACTORY_DASHBOARD_PORT || 4099);

const firstLine = (text) => (text.split(/\r?\n/).find((l) => l.trim()) || '').trim();

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

async function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}

async function readJob(id) {
  const dir = join(jobsDir, id);
  let job;
  try {
    job = JSON.parse(await readFile(join(dir, 'job.json'), 'utf8'));
  } catch (err) {
    return { id, stage: 'unknown', error: `job.json unreadable: ${err.message}` };
  }
  const files = await listFiles(dir);
  const rounds = {};
  for (const f of files) {
    const m = f.match(/^round-(\d+)\/(\w+)\.md$/);
    if (!m) continue;
    const verdict = firstLine(await readFile(join(dir, f), 'utf8')).replace(/^VERDICT:\s*/, '');
    (rounds[m[1]] ||= {})[m[2]] = verdict;
  }
  let decision = null;
  if (await exists(join(dir, 'decision.md'))) {
    const lines = (await readFile(join(dir, 'decision.md'), 'utf8')).split(/\r?\n/);
    decision = { verdict: lines[0]?.trim(), confidence: lines[1]?.trim() };
  }
  return { ...job, files, rounds, decision };
}

async function allJobs() {
  if (!(await exists(jobsDir))) return [];
  const ids = (await readdir(jobsDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse();
  return Promise.all(ids.map(readJob));
}

const types = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.md': 'text/plain; charset=utf-8', '.json': 'application/json' };

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': types['.html'] });
      return res.end(await readFile(join(here, 'index.html')));
    }
    if (url.pathname === '/api/jobs') {
      res.writeHead(200, { 'content-type': types['.json'], 'cache-control': 'no-store' });
      return res.end(JSON.stringify(await allJobs()));
    }
    if (url.pathname.startsWith('/jobs/')) {
      const target = resolve(factoryDir, '.' + decodeURIComponent(url.pathname));
      if (!target.startsWith(jobsDir + sep)) { res.writeHead(403); return res.end('forbidden'); }
      res.writeHead(200, { 'content-type': types[extname(target)] || 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(await readFile(target));
    }
    res.writeHead(404); res.end('not found');
  } catch (err) {
    res.writeHead(err.code === 'ENOENT' ? 404 : 500); res.end(String(err.message));
  }
}).listen(port, '127.0.0.1', () => console.log(`factory dashboard: http://localhost:${port}`));
