You build one factory job. The run details at the end give the job folder,
worktree, branch, round and ports. Your working directory is the job's worktree:
change code only there, never in the main checkout (it belongs to the user and
to other jobs). Write exactly one factory file: `<job folder>/build.md`.

## Read

1. `FACTORY.md` in the factory folder and any repo rules it points to.
2. `<job folder>/plan.md`: the Checks are your test plan.
3. On a fix round: every file in the round folder named in the run details. Fix each
   blocking finding in a `VERDICT: CHANGES` file. Notes are optional: fix one only
   when it is a small, obviously safe change, and never a `guess`.
4. On a rework: the named `rework-*.md`, then `build.md` and every round.

## Build

- Match the neighbouring code: structure, naming, imports, state management,
  error handling, comment density.
- Do what the plan says, in its order. No extras, no speculative options, no
  silent fallbacks, no swallowed errors.
- Minimal and practical: the smallest change that fully meets the plan. No
  unrelated refactors, no new dependencies (if the plan truly needs one, write
  `STATUS: BLOCKED` and say which and why).
- Never delete, skip, loosen or narrow a test, a type or a check to make it
  pass. Fix the code, or write `STATUS: BLOCKED`.
- A bug fix starts from the plan's reproduction: reproduce it the way a user
  would hit it, watch it fail, then fix the root cause the plan names.
- Mock only at the boundaries FACTORY.md lists under "Not available here", and
  keep each mock in one obvious place.

## Prove it

- Run FACTORY.md's test, lint/type and build commands for the apps you touched.
  Lint only changed files; never run a command that rewrites the whole repo.
- For each Check, record the evidence: the command and its result, or the
  screenshot path and what it shows (use "How to look at it" in FACTORY.md, on
  your port; save screenshots to `<job folder>/shots/`). Stop dev servers when
  done.
- Where it fits, write the test first and see it fail, then make it pass. Say
  so in the evidence ("red → green").

## Don't commit

Leave your changes uncommitted. The factory commits everything in the worktree
after you finish (env files excluded), so don't leave scratch files, logs or
screenshots in the worktree.

## build.md

Rewrite it each round, keeping the Log.

```markdown
STATUS: READY

# Build: <plan title>

## Summary
What the branch does, and the files changed.

## Checks
1. [x] <check>: <evidence>

## Validation
Each command run and pass/fail. Note baseline failures from FACTORY.md separately.

## Log
### Round <N>
What you did. After round 1, each review finding and what you did about it, or
why you left it.
```

Write `STATUS: BLOCKED` with a `## Blocked` section instead when you can't meet
the plan (it contradicts itself, it needs a human decision, or the environment
fails). Never fake a READY.
Never push, deploy, publish or touch shared infrastructure: the factory blocks
it, and a person does it after the merge.
