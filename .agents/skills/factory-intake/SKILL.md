---
name: factory-intake
description: Map an unfamiliar repo in about 15 minutes and write factory/FACTORY.md so the factory can build in it. Use for /factory-intake or $factory-intake, when FACTORY.md is missing or says STATUS: TEMPLATE, or when the user says the factory doesn't know how to build, test or run this repo.
---

# Factory intake

Goal: by the end, `factory/FACTORY.md` tells every factory agent how this repo
works, written from what the code actually does, not guesses. Budget about 15
minutes. Speed matters: run the lookups in parallel.

## 1. Look (in parallel)

If you can start subagents, start three in one message, each with one of these
narrow briefs. If you can't, work through the three yourself, quickly:

1. **Apps and commands.** Find every app or package: `package.json` (and its
   scripts), `pnpm-workspace.yaml`/`turbo.json`/`nx.json`, `pubspec.yaml`
   (Flutter), `*.csproj`/`*.sln`, `pyproject.toml`, `go.mod`, `Cargo.toml`,
   `Dockerfile`, CI files under `.github/workflows/`. For each app: framework
   and version, how to install, run dev, build, test, lint, type-check, and
   the default dev port. Prefer the commands CI runs. Also: how a fresh git
   worktree gets its env (`.env.local` copies, per-worktree variables or port
   offsets the team already uses), and which local services it needs
   (database, agent server, job runner, sandbox).
2. **Shape of the product.** Routes/screens, where the agent or chat lives,
   where market data comes from, how the web app hands off to the Flutter app
   (deep links, `go_router`/`uni_links`/`app_links`, universal links, URL
   schemes, a webview, a JS bridge), API clients, state management, auth.
   And the data layer: where endpoints live, how they validate and return
   errors, caches (Redis, Next.js cache, CDN headers) and their TTLs, live
   feeds (websockets, SSE, Pusher, realtime), background jobs, and how schema
   changes are applied.
3. **Risk zones and conventions.** Code that places orders, moves money,
   touches keys/secrets, auth/session, permissions, migrations, infra/deploy
   config. Also house style: folder layout, naming, test style, lint config,
   existing `CLAUDE.md`/`AGENTS.md`/`README` rules, and where the team
   records decisions (`docs/adr/`, `docs/decisions/`, or none).

## 2. Check (yourself)

Run the cheapest real commands to prove the map: install if needed, then type
check / analyze / unit tests for each app (`flutter analyze`, `npx tsc
--noEmit`, the test script). Note anything that fails **before** the factory
touches the code: that is the baseline, not the factory's fault.

## 3. Write `factory/FACTORY.md`

Replace the template completely. Keep it under ~120 lines; agents read it on
every step.

```markdown
STATUS: READY
Base branch: <main|master|...>

## Product in one paragraph
## Apps
| App | Path | Stack | Dev (port) | Test | Lint/type | Build |
## Setup (fresh worktree)
Commands, in order, to make a new worktree runnable (installs, codegen, env copy).
## How to look at it
Web: start command with `--port <port>`, then
`npx playwright screenshot --viewport-size=390,844 http://localhost:<port>/<route> <file>.png`
(and 1280,800 for desktop).
Flutter: `flutter test`, widget/golden tests, or `flutter run -d web-server --web-port <port>`
if web is enabled. Say which works here.
## Map
Where things live: agent/chat, market data, orders, accounts, handoff to the app,
shared types, design tokens/theme.
## Data layer
Endpoint pattern (with one example path), validation and error shape, caches
and TTLs, live feeds, background jobs, migrations. Where the repo's way differs
from `blueprints/data-endpoint.md`, the repo wins: say so here.
## Conventions
The rules to follow, each with a path that shows it.
Decision records: <folder, or "none">.
## Risk zones (always escalate)
Paths and topics where a change needs a human: orders/money, keys, auth, migrations, deploy.
## Baseline
Checks that already fail on the base branch, with their output in one line.
## Not available here
Secrets, services or devices the factory cannot reach (so agents mock or skip, and say so).
```

If a repo-level `AGENTS.md` or `CLAUDE.md` exists, don't duplicate it: link to
it from FACTORY.md and only add what it lacks.

## 4. Fill in the runner config

Edit four keys in `factory/factory.config.json` (leave the rest):

- `baseBranch`: the branch jobs start from and merge into.
- `setup`: shell commands, in order, that make a fresh worktree ready to build
  and test (for example `["pnpm install --frozen-lockfile"]`). The runner runs
  them in every new worktree before the planner starts. Keep it to what a
  build and the tests need.
- `devServer`: the command that serves the app for reviewers, with `{port}`
  where the port goes (for example `"npm run dev -- --port {port}"`). The
  runner starts it once per review round and shares it between the UX and UI
  reviewers, since frameworks like Next.js allow one dev server per folder.
  Leave it empty when nothing user-visible runs.
- `copyFiles`: untracked files the app needs that a worktree won't have
  (`.env.local` and the like). They are copied, never committed.

Then run `node factory/run.mjs doctor` and fix anything it marks FAIL.

## 5. Seed the backlog

Read `factory/blueprints/` and the map. Add 3-6 `- [ ]` lines to
`factory/backlog.md`: small, demoable features that fit this repo, each naming
its blueprint if one fits, e.g.
`- [ ] Answer "how is NVDA doing today?" with a quote card (blueprint: market-question-tool)`.

## 6. Report

Tell the user, in under 10 lines: the apps found, the commands that passed and
failed, the risk zones, and the proposed backlog. Ask them to correct anything
before the first factory job. Commit nothing.
