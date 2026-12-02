#!/usr/bin/env node
// Factory runner. Drives one job through plan → build → review (parallel) → gate → merge
// by starting each role as a headless agent CLI (Claude Code or Codex), as set in
// factory/factory.config.json. Zero dependencies. Run `node factory/run.mjs help`.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, copyFileSync, cpSync, openSync, rmSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

process.noDeprecation = true; // shell:true is needed on Windows for .cmd shims; args are quoted by us
const factoryDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(factoryDir, '..');
const jobsDir = join(factoryDir, 'jobs');
const rolesDir = join(factoryDir, 'roles');
const configPath = join(factoryDir, 'factory.config.json');
const isWin = process.platform === 'win32';
const fwd = (p) => p.replace(/\\/g, '/');
const REVIEWERS = ['review-code', 'review-risk', 'review-ux', 'review-ui'];
const REVIEW_FILE = { 'review-code': 'code', 'review-risk': 'risk', 'review-ux': 'ux', 'review-ui': 'ui' };

// ---------- small helpers ----------
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const hhmm = () => new Date().toTimeString().slice(0, 5);
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const firstLine = (t) => (t.split(/\r?\n/).find((l) => l.trim()) || '').trim();
const die = (msg) => { console.error(msg); process.exit(1); };
const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (args, cwd) => { try { return { ok: true, out: git(args, cwd) }; } catch (e) { return { ok: false, out: String(e.stderr || e.message) }; } };

function config() {
  if (!existsSync(configPath)) die(`Missing ${configPath}. Reinstall the kit.`);
  return JSON.parse(readFileSync(configPath, 'utf8'));
}
function saveConfig(c) { writeFileSync(configPath, JSON.stringify(c, null, 2) + '\n'); }

function baseBranch(cfg) {
  if (cfg.baseBranch) return cfg.baseBranch;
  const m = read(join(factoryDir, 'FACTORY.md')).match(/^Base branch:\s*(\S+)/m);
  return m ? m[1] : git(['branch', '--show-current']);
}

function requireReady() {
  const f = read(join(factoryDir, 'FACTORY.md'));
  if (!f || /^STATUS:\s*TEMPLATE/m.test(f)) die('factory/FACTORY.md is still the template. Run the factory-intake skill first.');
}

const jobDir = (id) => join(jobsDir, id);
const loadJob = (id) => {
  const p = join(jobDir(id), 'job.json');
  if (!existsSync(p)) die(`No job ${id}.`);
  return JSON.parse(readFileSync(p, 'utf8'));
};
function saveJob(job, line) {
  if (line) {
    job.log = [...(job.log || []), `${hhmm()} ${line}`].slice(-30);
    console.log(`${job.id}: ${line}`);
  }
  job.updated = now();
  writeFileSync(join(jobDir(job.id), 'job.json'), JSON.stringify(job, null, 2) + '\n');
}

function resolveJobId(arg) {
  if (!arg) die('Give a job id (see `status`).');
  if (existsSync(jobDir(arg))) return arg;
  const hit = existsSync(jobsDir) && readdirSync(jobsDir).find((d) => d.startsWith(arg + '-') || d === arg);
  if (!hit) die(`No job matching ${arg}.`);
  return hit;
}

// ---------- agents ----------
function roleSpec(cfg, role) {
  const r = cfg.roles[role];
  if (!r) die(`Role ${role} missing from factory.config.json.`);
  const p = cfg.providers[r.provider];
  if (!p) die(`Provider ${r.provider} (role ${role}) missing from factory.config.json.`);
  const model = r.model || (p.models || {})[r.tier] || null;
  return { provider: r.provider, command: p.command || r.provider, model, extraArgs: p.args || [] };
}

// Settings a person may set on purpose to choose how the CLI signs in or which cloud it uses.
const KEEP_ENV = /^CLAUDE_CODE_(OAUTH_TOKEN|USE_BEDROCK|USE_VERTEX|USE_FOUNDRY|SKIP_\w+_AUTH)$/;

function agentEnv() {
  const env = { ...process.env };
  const keep = new Set((existsSync(configPath) && JSON.parse(readFileSync(configPath, 'utf8')).keepEnv) || []);
  // Started from inside another agent session (Claude Desktop, the Agent SDK, T3 Code, a Codex
  // thread), the parent leaves dozens of variables that make a child CLI think it is that
  // session's child: a host proxy URL, a messaging socket, host-managed auth refresh, MCP batching.
  // Each agent here must be a plain top-level CLI using its own sign-in, so drop them all.
  const hosted = 'CLAUDECODE' in env || 'CLAUDE_CODE_ENTRYPOINT' in env || 'CLAUDE_AGENT_SDK_VERSION' in env;
  for (const k of Object.keys(env)) {
    if (keep.has(k) || KEEP_ENV.test(k)) continue;
    if (/^CLAUDE/.test(k) || /^MCP_/.test(k) || /^CODEX_(SANDBOX|THREAD)/.test(k)) delete env[k];
    else if (hosted && k === 'ANTHROPIC_BASE_URL') delete env[k]; // the host's proxy; list it in keepEnv to use a real gateway
  }
  // No agent can push, whatever its CLI: git rewrites every push URL to a scheme that doesn't
  // exist, for these processes only. This covers Codex agents, which the command guard hook
  // doesn't reach, and costs nothing for the user's own pushes.
  const pushBlock = ['https://', 'http://', 'git@', 'ssh://', 'git://'];
  const n0 = Number(env.GIT_CONFIG_COUNT || 0);
  pushBlock.forEach((prefix, i) => {
    env[`GIT_CONFIG_KEY_${n0 + i}`] = 'url.factory-never-pushes://.pushInsteadOf';
    env[`GIT_CONFIG_VALUE_${n0 + i}`] = prefix;
  });
  env.GIT_CONFIG_COUNT = String(n0 + pushBlock.length);
  return env;
}

const quote = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a}"`);

// Claude agents get the command guard as a PreToolUse hook through --settings, so it
// applies to every shell command they run without touching the user's own settings.
function guardSettings(job) {
  const guard = fwd(join(factoryDir, 'guard', 'guard.mjs'));
  const p = join(jobDir(job.id), 'logs', 'guard-settings.json');
  mkdirSync(dirname(p), { recursive: true });
  const hook = { type: 'command', command: `node "${guard}"` };
  writeFileSync(p, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [hook] }] } }, null, 2));
  return fwd(p);
}

function agentArgs(spec, job, cfg) {
  const dir = jobDir(job.id);
  if (spec.provider === 'claude') {
    const a = ['-p', '--permission-mode', 'auto', '--add-dir', dir, '--add-dir', repo, '--output-format', 'text'];
    if (cfg.guard !== false) a.push('--settings', guardSettings(job));
    if (spec.model) a.push('--model', spec.model);
    return [...a, ...spec.extraArgs];
  }
  if (spec.provider === 'codex') {
    // --approve-for-me: Codex's own reviewer approves each command or write outside the
    // sandbox (its counterpart to Claude's auto mode). A fixed workspace-write sandbox
    // rejects every shell command on Windows, so it isn't used.
    const a = ['exec', '-C', job.worktree, '--approve-for-me', '--add-dir', dir, '--skip-git-repo-check'];
    // macOS/Linux: --approve-for-me still runs inside Codex's workspace-write sandbox, which
    // blocks listen(): no dev server, no next build (Turbopack binds a port), no Playwright.
    if (!isWin) a.push('-c', 'sandbox_workspace_write.network_access=true');
    if (spec.model) a.push('-m', spec.model);
    return [...a, ...spec.extraArgs, '-'];
  }
  die(`Unknown provider ${spec.provider}. Use "claude" or "codex", or add it to run.mjs.`);
}

const jobBase = (job) => 4100 + 10 * (Number(job.id.slice(0, 3)) % 500);
const APP_SLOT = 9; // the shared review server; no role owns this port, so no role cleanup frees it mid-round

function runAgent(cfg, job, role, context, logName) {
  const spec = roleSpec(cfg, role);
  const roleText = read(join(rolesDir, `${role}.md`));
  if (!roleText) die(`Missing role file factory/roles/${role}.md`);
  const base = jobBase(job);
  const lines = [
    `Job folder: ${fwd(jobDir(job.id))}`,
    `Worktree (your working directory): ${job.worktree}`,
    `Branch: ${job.branch}`,
    `Base branch: ${job.base}`,
    `Factory folder (FACTORY.md, blueprints): ${fwd(factoryDir)}`,
    `Profile: ${job.profile}`,
    `Ports: ${base}-${base + 9} (builder ${base}, review-ux ${base + 5}, review-ui ${base + 6}, shared review app ${base + APP_SLOT})`,
    ...context,
  ];
  const prompt = `${roleText.trim()}\n\n---\n\n# This run\n\n${lines.map((l) => `- ${l}`).join('\n')}\n\n` +
    'Work only as this role. Write your output file(s) with your file tools, then reply with one short line saying what you wrote.\n';
  mkdirSync(join(jobDir(job.id), 'logs'), { recursive: true });
  const logPath = join(jobDir(job.id), 'logs', `${logName}.log`);
  const args = agentArgs(spec, job, cfg);
  const out = openSync(logPath, 'w');
  writeFileSync(logPath, `$ ${spec.command} ${args.join(' ')}\n(${now()}, model ${spec.model || 'default'})\n\n`);
  const timeoutMs = (cfg.timeoutMinutes || 30) * 60_000;
  return new Promise((done) => {
    // POSIX: the agent leads its own process group, so a timeout or cleanup reaches the dev
    // servers and browsers it started, not just the CLI.
    const child = spawn(spec.command, isWin ? args.map(quote) : args, {
      cwd: job.worktree, env: agentEnv(), stdio: ['pipe', out, out], shell: isWin, windowsHide: true, detached: !isWin,
    });
    const timer = setTimeout(() => {
      writeFileSync(logPath, `\n[factory] timed out after ${cfg.timeoutMinutes || 30} min\n`, { flag: 'a' });
      killTree(child.pid);
    }, timeoutMs);
    const finish = (code) => {
      clearTimeout(timer);
      // Agents often leave a dev server running in the background; free this role's ports so
      // the next round (or another reviewer) doesn't find them taken.
      if (!isWin) killGroup(child.pid, 'SIGTERM');
      freePorts(rolePorts(role, base));
      done({ code });
    };
    child.on('error', (e) => { writeFileSync(logPath, `\n[factory] could not start: ${e.message}\n`, { flag: 'a' }); finish(-1); });
    child.on('exit', (code) => finish(code));
    child.stdin.end(prompt);
  });
}

function killGroup(pid, sig) { try { process.kill(-pid, sig); } catch { /* group already gone */ } }

function killTree(pid) {
  if (isWin) { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }); return; }
  killGroup(pid, 'SIGTERM');
  setTimeout(() => killGroup(pid, 'SIGKILL'), 10_000).unref();
}

// Each role owns its ports, so cleaning up after one never touches another running in parallel.
function rolePorts(role, base) {
  const slot = { builder: [0, 4], 'review-ux': [5, 5], 'review-ui': [6, 6], 'review-code': [7, 7], 'review-risk': [8, 8] }[role];
  return slot ? [base + slot[0], base + slot[1]] : null;
}

function freePorts(range) {
  if (!range) return;
  const [lo, hi] = range;
  try {
    if (isWin) {
      execFileSync('powershell', ['-NoProfile', '-Command',
        `Get-NetTCPConnection -State Listen -LocalPort (${lo}..${hi}) -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`],
        { stdio: 'ignore', windowsHide: true, timeout: 20_000 });
    } else {
      const pids = execFileSync('lsof', ['-ti', `tcp:${lo}-${hi}`, '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 })
        .split(/\s+/).filter(Boolean);
      for (const p of pids) { try { process.kill(Number(p), 'SIGTERM'); } catch { /* gone */ } }
    }
  } catch { /* nothing listening, or the tool is missing */ }
}

// One app server per review round, started by the runner and shared by the UX and UI
// reviewers. Frameworks like Next.js allow one dev server per folder, so two reviewers each
// starting their own made the second one fail. Needs "devServer" in the config.
async function startAppServer(cfg, job, n) {
  if (!cfg.devServer) return null;
  const port = jobBase(job) + APP_SLOT;
  freePorts([port, port]);
  const cmd = cfg.devServer.replace(/{port}/g, String(port));
  const out = openSync(join(jobDir(job.id), 'logs', `app-r${n}.log`), 'w');
  const child = spawn(cmd, { cwd: job.worktree, shell: true, detached: !isWin, stdio: ['ignore', out, out], windowsHide: true, env: agentEnv() });
  const url = `http://localhost:${port}`;
  for (let t = 0; t < 90; t++) {
    try { await fetch(url, { signal: AbortSignal.timeout(5000) }); return { child, port, url }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  stopAppServer({ child, port });
  return { failed: `"${cmd}" did not answer on ${url} within 3 minutes (see logs/app-r${n}.log)` };
}

function stopAppServer(app) {
  if (!app || !app.child) return;
  if (isWin) spawn('taskkill', ['/pid', String(app.child.pid), '/T', '/F'], { windowsHide: true }); else killGroup(app.child.pid, 'SIGTERM');
  freePorts([app.port, app.port]);
}

// Reviewers must capture their own screenshots. A file this round that is byte-identical to
// one that existed before it, or to another reviewer's, was copied, not taken.
function hashShots(dir) {
  const shots = join(dir, 'shots');
  if (!existsSync(shots)) return new Map();
  return new Map(readdirSync(shots).map((f) => [f, createHash('md5').update(readFileSync(join(shots, f))).digest('hex')]));
}
function copiedShots(before, after, n) {
  const old = new Set(before.values());
  const fresh = [...after].filter(([f]) => !before.has(f) && new RegExp(`^r${n}-(ux|ui)-`).test(f));
  const seen = new Map();
  const bad = [];
  for (const [f, h] of fresh) {
    const role = f.split('-')[1];
    if (old.has(h)) bad.push(`${f} is identical to an earlier screenshot`);
    else if (seen.has(h) && seen.get(h).role !== role) bad.push(`${f} is identical to ${seen.get(h).f}`);
    if (!seen.has(h)) seen.set(h, { f, role });
  }
  return bad;
}

// ---------- stages ----------
function setupWorktree(cfg, job) {
  const wt = job.worktree;
  if (!existsSync(wt)) {
    mkdirSync(dirname(wt), { recursive: true });
    const r = tryGit(['worktree', 'add', '-b', job.branch, wt, job.base]);
    if (!r.ok) {
      const r2 = tryGit(['worktree', 'add', wt, job.branch]); // branch survived an earlier run
      if (!r2.ok) return `git worktree add failed: ${r.out.split('\n')[0]}`;
    }
  }
  // The factory folder may hold uncommitted intake output (FACTORY.md, config, backlog). Give the
  // worktree the current copy so an agent that reads it there never sees the template. It is
  // never committed from the worktree (see commitBuild).
  cpSync(factoryDir, join(wt, 'factory'), { recursive: true, force: true, filter: (src) => !resolve(src).startsWith(resolve(jobsDir)) });
  for (const f of cfg.copyFiles || []) {
    const src = join(repo, f);
    if (existsSync(src) && !existsSync(join(wt, f))) { mkdirSync(dirname(join(wt, f)), { recursive: true }); copyFileSync(src, join(wt, f)); }
  }
  for (const cmd of cfg.setup || []) {
    try {
      execFileSync(cmd, { cwd: wt, shell: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 15 * 60_000 });
    } catch (e) {
      return `setup "${cmd}" failed: ${String(e.stderr || e.message).trim().split('\n').slice(-3).join(' | ')}`;
    }
  }
  return null;
}

function commitBuild(cfg, job) {
  const wt = job.worktree;
  tryGit(['add', '-A'], wt);
  for (const f of cfg.copyFiles || []) tryGit(['reset', '-q', '--', f], wt);
  tryGit(['reset', '-q', '--', 'factory'], wt); // the factory's own files never ride along with a feature
  // Tools drop new files nobody asked for (next dev writes AGENTS.md, for one): never commit
  // these when they are new. Edits to a tracked copy still go in.
  const added = (tryGit(['diff', '--cached', '--name-only', '--diff-filter=A'], wt).out || '').split('\n');
  for (const f of added) if ((cfg.neverCommitNew || []).includes(f.trim())) tryGit(['reset', '-q', '--', f.trim()], wt);
  if (!tryGit(['diff', '--cached', '--quiet'], wt).ok) {
    const title = (read(join(jobDir(job.id), 'build.md')).match(/^#\s*Build:\s*(.+)$/m) || [])[1] || job.request.slice(0, 60);
    const r = tryGit(['commit', '-q', '-m', `factory(${job.id}): ${title.trim()} (round ${job.round + 1})`], wt);
    if (!r.ok) return `commit failed: ${r.out.split('\n')[0]}`;
  }
  return null;
}

function needsHuman(job, why) {
  job.stage = 'needs-human';
  job.why = why;
  saveJob(job, `needs human: ${why}`);
  console.log(`\n${job.id} needs you. Worktree: ${job.worktree}\n` +
    `  node factory/run.mjs approve ${job.id}\n  node factory/run.mjs rework ${job.id} "<what to change>"`);
}

const maxResumes = (job) => (job.profile === 'full' ? 2 : 1);

async function drive(id) {
  const cfg = config();
  let job = loadJob(id);
  const dir = jobDir(id);
  job.pid = process.pid;
  saveJob(job);

  while (true) {
    if (job.stage === 'setup') {
      saveJob(job, 'creating worktree');
      const err = setupWorktree(cfg, job);
      if (err) return needsHuman(job, err);
      job.stage = 'plan'; saveJob(job, 'worktree ready');
    } else if (job.stage === 'plan') {
      saveJob(job, `planning (${roleSpec(cfg, 'planner').provider})`);
      await runAgent(cfg, job, 'planner', [], 'planner');
      const head = firstLine(read(join(dir, 'plan.md')));
      if (head === 'PLAN: QUESTION') return needsHuman(job, 'the planner has a question (see plan.md)');
      if (head !== 'PLAN: READY') return needsHuman(job, 'planner wrote no valid plan.md (see logs/planner.log)');
      job.stage = 'build'; saveJob(job, 'plan ready');
    } else if (job.stage === 'build') {
      const n = job.round + 1;
      const ctx = [`Build round: ${n}`];
      if (job.rework) ctx.push(`Rework: read ${job.rework} first, then build.md and every round folder.`);
      else if (job.round > 0) ctx.push(`Fix every finding in the VERDICT: CHANGES files in round-${job.round}/, then rewrite build.md for round ${n}.`);
      saveJob(job, `building round ${n} (${roleSpec(cfg, 'builder').provider})`);
      await runAgent(cfg, job, 'builder', ctx, `builder-r${n}`);
      const cerr = commitBuild(cfg, job);
      if (cerr) return needsHuman(job, cerr);
      const head = firstLine(read(join(dir, 'build.md')));
      if (head === 'STATUS: BLOCKED') return needsHuman(job, 'builder is blocked (see build.md)');
      if (head !== 'STATUS: READY') return needsHuman(job, `builder wrote no valid build.md (see logs/builder-r${n}.log)`);
      job.round = n; job.rework = null; job.stage = 'review';
      saveJob(job, `build round ${n} READY`);
    } else if (job.stage === 'review') {
      const n = job.round;
      mkdirSync(join(dir, `round-${n}`), { recursive: true });
      job.reviews = Object.fromEntries(REVIEWERS.map((r) => [REVIEW_FILE[r], 'pending']));
      const app = await startAppServer(cfg, job, n);
      if (app?.failed) saveJob(job, `round ${n}: shared app server failed: ${app.failed}`);
      const appLine = app?.url ? [`App URL: ${app.url} (started by the factory for this round and shared by both UI reviewers; use it, don't start another dev server)`] : [];
      const shotsBefore = hashShots(dir);
      saveJob(job, `round ${n}: ${REVIEWERS.length} reviewers started${app?.url ? ` (app on ${app.url})` : ''}`);
      await Promise.all(REVIEWERS.map(async (role) => {
        const key = REVIEW_FILE[role];
        const extra = role === 'review-ux' || role === 'review-ui' ? appLine : [];
        await runAgent(cfg, job, role, [`Review round: ${n}`, `Write: ${fwd(join(dir, `round-${n}`, `${key}.md`))}`, ...extra], `${role}-r${n}`);
        const v = firstLine(read(join(dir, `round-${n}`, `${key}.md`))).replace(/^VERDICT:\s*/, '');
        job.reviews[key] = ['PASS', 'CHANGES'].includes(v) ? v : 'missing';
        saveJob(job, `round ${n}: ${key} ${job.reviews[key]}`);
      }));
      stopAppServer(app);
      const copied = copiedShots(shotsBefore, hashShots(dir), n);
      if (copied.length) {
        writeFileSync(join(dir, `round-${n}`, 'integrity.md'), `# Copied screenshots\n\n${copied.map((c) => `- ${c}`).join('\n')}\n`);
        return needsHuman(job, `round ${n}: a reviewer presented copied screenshots as its own (see round-${n}/integrity.md)`);
      }
      const vals = Object.values(job.reviews);
      const summary = Object.entries(job.reviews).map(([k, v]) => `${k} ${v}`).join(', ');
      if (vals.includes('missing')) return needsHuman(job, `a reviewer wrote no verdict (round ${n}: ${summary})`);
      if (vals.every((v) => v === 'PASS')) { job.stage = 'gate'; saveJob(job, `round ${n}: ${summary} → gate`); continue; }
      if (job.resumes < maxResumes(job)) { job.resumes++; job.stage = 'build'; saveJob(job, `round ${n}: ${summary} → builder`); continue; }
      writeFileSync(join(dir, 'decision.md'), `ESCALATE\nCONFIDENCE: - [rounds-used-up]\n\n## Why\nReview rounds used up with CHANGES still open (round ${n}: ${summary}).\n`);
      return needsHuman(job, `review rounds used up (${summary})`);
    } else if (job.stage === 'gate') {
      saveJob(job, `gate (${roleSpec(cfg, 'gate').provider})`);
      await runAgent(cfg, job, 'gate', [`Final round: ${job.round}`, `Write: ${fwd(join(dir, 'decision.md'))}`], 'gate');
      const lines = read(join(dir, 'decision.md')).split(/\r?\n/);
      const verdict = (lines[0] || '').trim();
      const conf = (lines[1] || '').match(/CONFIDENCE:\s*(\d+)/);
      job.confidence = conf ? Number(conf[1]) : null;
      if (verdict === 'APPROVE') return merge(job);
      if (verdict === 'ESCALATE') return needsHuman(job, `gate escalated (confidence ${job.confidence ?? '?'}), see decision.md`);
      return needsHuman(job, 'gate wrote no valid decision.md (see logs/gate.log)');
    } else {
      return console.log(`${job.id} is ${job.stage}; nothing to run.`);
    }
  }
}

function merge(job) {
  const lock = join(jobsDir, '.merge.lock');
  try { mkdirSync(lock); } catch { return needsHuman(job, 'approved, but another merge is running; approve again in a moment'); }
  try {
    const branch = git(['branch', '--show-current']);
    const dirty = git(['status', '--porcelain', '--', '.', ':!factory/']);
    if (branch !== job.base || dirty) return needsHuman(job, `approved, but the main checkout is ${branch !== job.base ? `on ${branch}` : 'dirty'}; clean it, then approve`);
    const r = tryGit(['merge', '--no-ff', job.branch, '-m', `factory: ${job.request.slice(0, 60)}`]);
    if (!r.ok) { tryGit(['merge', '--abort']); return needsHuman(job, `merge failed: ${r.out.split('\n')[0]}`); }
    tryGit(['worktree', 'remove', '--force', job.worktree]);
    tryGit(['branch', '-d', job.branch]);
    job.stage = 'merged'; job.why = null;
    saveJob(job, `merged into ${job.base} (not pushed)`);
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

// ---------- commands ----------
function createJob(request) {
  requireReady();
  const cfg = config();
  mkdirSync(jobsDir, { recursive: true });
  const slug = request.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 4).join('-') || 'job';
  let n = Math.max(0, ...readdirSync(jobsDir).map((d) => parseInt(d, 10)).filter(Number.isFinite)) + 1;
  let id;
  for (;; n++) {
    id = `${String(n).padStart(3, '0')}-${slug}`;
    try { mkdirSync(jobDir(id)); break; } catch { /* another job took it */ }
  }
  const blueprints = existsSync(join(factoryDir, 'blueprints')) ? readdirSync(join(factoryDir, 'blueprints')).map((f) => f.replace(/\.md$/, '')) : [];
  const named = (request.match(/blueprint:\s*([\w-]+)/i) || [])[1];
  const blueprint = blueprints.includes(named) ? named : null;
  writeFileSync(join(jobDir(id), 'request.md'), `${request}\n${blueprint ? `\nBlueprint: ${blueprint}\n` : ''}`);
  const name = basename(repo);
  const job = {
    id, request, blueprint, base: baseBranch(cfg), branch: `factory/${id}`,
    worktree: fwd(resolve(repo, '..', `${name}-jobs`, id)), profile: cfg.profile || 'fast',
    stage: 'setup', round: 0, resumes: 0, reviews: {}, confidence: null,
    roles: Object.fromEntries(Object.keys(cfg.roles).map((r) => [r, roleSpec(cfg, r).provider])), log: [],
  };
  saveJob(job, 'created');
  return id;
}

function detach(id) {
  const logPath = join(jobDir(id), 'logs', 'runner.log');
  mkdirSync(dirname(logPath), { recursive: true });
  const out = openSync(logPath, 'a');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '__drive', id], {
    cwd: repo, detached: true, stdio: ['ignore', out, out], windowsHide: true, env: agentEnv(),
  });
  child.unref();
  console.log(`${id} started in the background (pid ${child.pid}).\n` +
    `  progress: node factory/run.mjs status   (or the dashboard, node factory/dashboard/server.mjs)\n` +
    `  log:      factory/jobs/${id}/logs/runner.log`);
}

function claimNext() {
  const p = join(factoryDir, 'backlog.md');
  const lines = read(p).split(/\r?\n/);
  const i = lines.findIndex((l) => /^- \[ \] /.test(l));
  if (i < 0) die('No open "- [ ]" items in factory/backlog.md.');
  const item = lines[i].replace(/^- \[ \] /, '').trim();
  const id = createJob(item);
  lines[i] = `- [x] ${item} → ${id}`;
  writeFileSync(p, lines.join('\n'));
  return id;
}

function status() {
  if (!existsSync(jobsDir)) return console.log('No jobs yet.');
  const ids = readdirSync(jobsDir).filter((d) => existsSync(join(jobsDir, d, 'job.json'))).sort();
  if (!ids.length) return console.log('No jobs yet.');
  for (const id of ids) {
    const j = loadJob(id);
    const age = Math.round((Date.now() - Date.parse(j.updated)) / 60000);
    let alive = false;
    if (j.pid) { try { process.kill(j.pid, 0); alive = true; } catch { alive = false; } }
    const live = !['merged', 'needs-human'].includes(j.stage);
    const flag = live && !alive ? '  STOPPED (resume it)' : live && age > 20 ? '  quiet for a while' : '';
    const rev = Object.entries(j.reviews || {}).map(([k, v]) => `${k} ${v}`).join(', ');
    console.log(`${id}  ${j.stage}  round ${j.round}${rev ? `  [${rev}]` : ''}${j.confidence != null ? `  conf ${j.confidence}` : ''}  ${age}m ago${flag}`);
    if (j.stage === 'needs-human' && j.why) console.log(`    → ${j.why}`);
  }
}

function doctor() {
  const cfg = config();
  const used = [...new Set(Object.values(cfg.roles).map((r) => r.provider))];
  let ok = true;
  const check = (label, fn) => { try { const r = fn(); console.log(`ok    ${label}${r ? `: ${r}` : ''}`); } catch (e) { ok = false; console.log(`FAIL  ${label}: ${String(e.message).split('\n')[0]}`); } };
  const run = (cmd) => execFileSync(cmd, { shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: agentEnv() }).trim();
  check('git repo', () => git(['rev-parse', '--show-toplevel']));
  check('FACTORY.md filled in', () => { if (/^STATUS:\s*TEMPLATE/m.test(read(join(factoryDir, 'FACTORY.md')))) throw new Error('still the template: run factory-intake'); });
  check('base branch', () => baseBranch(cfg));
  if (cfg.guard !== false) check('command guard', () => {
    try { execFileSync(process.execPath, [join(factoryDir, 'guard', 'guard.mjs'), '--test'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { throw new Error(String(e.stdout || e.message).trim().split('\n').slice(-1)[0]); }
    return 'on for Claude agents (blocks push, deploy, publish, data and disk wipes)';
  });
  for (const p of used) {
    const cmd = cfg.providers[p]?.command || p;
    check(`${p} installed`, () => run(`${cmd} --version`));
    if (p === 'claude') check('claude signed in', () => { const s = JSON.parse(run(`${cmd} auth status`)); if (!s.loggedIn) throw new Error('run: claude auth login'); return s.authMethod; });
    if (p === 'codex') check('codex signed in', () => { const s = run(`${cmd} login status 2>&1`); if (!/logged in/i.test(s)) throw new Error('run: codex login'); return s; });
    // "Signed in" only reads stored state; an expired token still says yes. Make one tiny real call.
    const probe = p === 'claude' ? `${cmd} -p --model haiku --output-format text` : p === 'codex' ? `${cmd} exec --skip-git-repo-check -` : null;
    if (probe) check(`${p} answers a real call`, () => {
      try {
        execFileSync(probe, { shell: true, input: 'Reply with the single word ok.', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: agentEnv(), cwd: repo, timeout: 120_000 });
        return 'yes';
      } catch (e) {
        const msg = String(e.stdout || '') + String(e.stderr || '') + String(e.message || '');
        const hint = p === 'claude' ? 'claude auth login' : 'codex logout && codex login';
        throw new Error(/auth|expired|401|unauthori|log ?in/i.test(msg) ? `sign-in expired: run ${hint}` : msg.trim().split('\n').slice(-1)[0] || 'no answer');
      }
    });
  }
  for (const [role, r] of Object.entries(cfg.roles)) console.log(`      ${role.padEnd(12)} ${roleSpec(cfg, role).provider} ${roleSpec(cfg, role).model || '(default model)'}`);
  console.log(ok ? '\nReady.' : '\nFix the FAIL lines first.');
}

function use(provider, roles) {
  const cfg = config();
  if (!cfg.providers[provider]) die(`Unknown provider ${provider}. Known: ${Object.keys(cfg.providers).join(', ')}`);
  const targets = roles.length ? roles : Object.keys(cfg.roles);
  for (const r of targets) { if (!cfg.roles[r]) die(`Unknown role ${r}.`); cfg.roles[r].provider = provider; }
  saveConfig(cfg);
  console.log(`${targets.join(', ')} → ${provider}`);
}

const HELP = `Factory runner (model-agnostic: each role runs on Claude Code or Codex, see factory/factory.config.json)

  node factory/run.mjs start "<feature>"     new job in the background
  node factory/run.mjs next                  take the next "- [ ]" line in factory/backlog.md, in the background
  node factory/run.mjs run "<feature>"       new job in this terminal (foreground)
  node factory/run.mjs status                one line per job
  node factory/run.mjs resume <id>           continue a stopped job from its stage
  node factory/run.mjs approve <id>          merge a job a human has checked (never pushes)
  node factory/run.mjs rework <id> "<note>"  send it back to the builder with your note
  node factory/run.mjs profile fast|full     1 fix round, or 2
  node factory/run.mjs use claude|codex [role ...]   switch roles (all if none) to a provider
  node factory/run.mjs doctor                check CLIs, sign-in and FACTORY.md
Add --fg to start/next/resume/rework to stay in the foreground.`;

const [cmd, ...rest] = process.argv.slice(2);
const fg = rest.includes('--fg');
const args = rest.filter((a) => a !== '--fg');
const go = (id) => (fg ? drive(id) : detach(id));

switch (cmd) {
  case '__drive': await drive(args[0]); break;
  case 'start': if (!args.length) die('usage: start "<feature>"'); go(createJob(args.join(' '))); break;
  case 'run': if (!args.length) die('usage: run "<feature>"'); await drive(createJob(args.join(' '))); break;
  case 'next': go(claimNext()); break;
  case 'status': status(); break;
  case 'resume': {
    const id = resolveJobId(args[0]); const job = loadJob(id);
    if (['merged', 'needs-human'].includes(job.stage)) die(`${id} is ${job.stage}; use approve or rework.`);
    saveJob(job, 'resumed'); go(id); break;
  }
  case 'approve': {
    const id = resolveJobId(args[0]); const job = loadJob(id);
    if (job.stage !== 'needs-human') die(`${id} is ${job.stage}, not needs-human.`);
    saveJob(job, 'approved by a human'); merge(job); break;
  }
  case 'rework': {
    const id = resolveJobId(args[0]); const note = args.slice(1).join(' ');
    if (!note) die('usage: rework <id> "<what to change>"');
    const job = loadJob(id);
    if (job.stage !== 'needs-human') die(`${id} is ${job.stage}, not needs-human.`);
    const k = readdirSync(jobDir(id)).filter((f) => /^rework-\d+\.md$/.test(f)).length + 1;
    writeFileSync(join(jobDir(id), `rework-${k}.md`), `${note}\n`);
    Object.assign(job, { rework: `rework-${k}.md`, resumes: 0, stage: 'build', why: null });
    saveJob(job, `rework ${k}`); go(id); break;
  }
  case 'profile': {
    if (!['fast', 'full'].includes(args[0])) die('usage: profile fast|full');
    const cfg = config(); cfg.profile = args[0]; saveConfig(cfg); console.log(`profile: ${args[0]}`); break;
  }
  case 'use': use(args[0], args.slice(1)); break;
  case 'doctor': doctor(); break;
  default: console.log(HELP);
}
