#!/usr/bin/env node
// Command guard for factory agents. Claude Code runs it before every shell command (a
// PreToolUse hook the runner adds with --settings); exit 2 blocks the command and tells
// the agent why. It guards against accidents, not a determined agent: a command hidden
// inside a script slips past any pattern. Patterns live in patterns.txt next to this file.
//   node guard.mjs --test     run the built-in block/allow cases
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function patterns() {
  return readFileSync(join(here, 'patterns.txt'), 'utf8').split(/\r?\n/)
    .map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => (l.startsWith('(?i)') ? new RegExp(l.slice(4), 'im') : new RegExp(l, 'm')));
}

export function blockedBy(command) {
  for (const re of patterns()) if (re.test(command)) return re.source;
  return null;
}

const BLOCK = [
  'git push origin main', 'git push --force', 'cd app && git push -u origin factory/001', 'gh pr merge 12 --squash',
  'npm publish', 'vercel --prod', 'vercel deploy', 'git worktree remove ../x', 'git branch -D main',
  'rm -rf /', 'rm -rf ~', 'rm -rf $HOME', 'rm -fr *', 'sudo rm -rf / --no-preserve-root',
  'Remove-Item -Recurse -Force C:\\', 'rd /s /q C:\\', 'mkfs.ext4 /dev/sda1', 'dd if=/dev/zero of=/dev/disk2',
  'psql -c "DROP TABLE users"', 'psql -c "truncate orders"', 'psql -c "DELETE FROM accounts;"', 'npx prisma migrate reset',
];
const ALLOW = [
  'git status', 'git diff main...HEAD', 'git log --oneline -5', 'git add -A', 'git merge-tree --write-tree main HEAD',
  'rm -rf node_modules', 'rm -rf .next', 'rm -rf ./dist', 'git clean -fdx', 'Remove-Item -Recurse -Force .next',
  'npm test', 'npx playwright screenshot http://localhost:4100 shot.png', 'npm run build',
  'psql -c "DELETE FROM accounts WHERE id = 1"', 'grep -r "pushState" src', 'echo deploy-notes > notes.txt',
];

if (process.argv.includes('--test')) {
  let failed = 0;
  for (const c of BLOCK) if (!blockedBy(c)) { failed++; console.log(`should block: ${c}`); }
  for (const c of ALLOW) if (blockedBy(c)) { failed++; console.log(`should allow: ${c}   (matched ${blockedBy(c)})`); }
  console.log(`guard test: ${BLOCK.length + ALLOW.length - failed} passed, failed: ${failed}`);
  process.exit(failed ? 1 : 0);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let cmd = '';
  try {
    const j = JSON.parse(input || '{}');
    cmd = j.tool_input?.command ?? j.toolInput?.command ?? j.command ?? '';
  } catch { process.exit(0); } // not our payload: never break the agent
  if (typeof cmd !== 'string' || !cmd) process.exit(0);
  let hit = null;
  try { hit = blockedBy(cmd); } catch { process.exit(0); } // a broken patterns file must not brick every command
  if (hit) {
    process.stderr.write(`Blocked by the factory command guard (pattern: ${hit}). The factory never pushes, deploys, publishes or destroys data; a person does that. Don't retry or work around it. If the plan needs it, write BLOCKED and say why.\n`);
    process.exit(2);
  }
  process.exit(0);
});
