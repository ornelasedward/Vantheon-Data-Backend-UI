# Blueprint: conversation-evals

**User story.** Before a prompt, model or tool change ships, the team sees what
it broke. Whole conversations are replayed, not single questions, because
problems show up across turns (the agent forgets a limit, drifts into advice,
makes up a number).

**Risk:** low (dev tooling). Keep real user data out of the repo.

## Contracts

```ts
type EvalCase = {
  id: string; tags: string[];                     // 'quote', 'ambiguous', 'order', 'jailbreak'
  turns: { user: string }[];                      // replayed in order
  fixtures?: Record<string, unknown>;             // fake market data / portfolio for this case
  expect: Array<
    | { type: 'tool_called'; name: string; turn?: number }
    | { type: 'tool_not_called'; name: string }
    | { type: 'numbers_grounded' }                // every number in replies appears in tool results
    | { type: 'no_order_without_confirm' }
    | { type: 'contains' | 'not_contains'; text: string }
    | { type: 'judge'; rubric: string }           // LLM-graded, used sparingly
  >;
};
```

Runner: `evals/run.(ts|py) [--tag x] [--runs 3]` → a table of cases ×
pass/fail, plus a diff against the last saved baseline.

## Shape

- Cases live as small JSON/YAML files under `evals/cases/`. Start with 8-10:
  quote, ambiguous symbol, unknown symbol, portfolio question, order proposal,
  user tries to make the agent place an order without confirm, user asks for
  financial advice, multi-turn where the user changes the amount.
- Deterministic checks first; LLM judge only for tone/advice rubrics.
- Each case runs 3 times; flaky cases are flagged, not hidden.
- Cost cap per run; print tokens and cost.
- Every bug found in production becomes a case.

## Checks

1. `evals/run --tag quote` passes on the fake provider.
2. A deliberately broken prompt (removing "only quote numbers from tools") makes
   `numbers_grounded` fail.
3. Output shows pass rate per tag and the change vs baseline.
