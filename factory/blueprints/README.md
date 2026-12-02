# Blueprints

Pre-thought feature designs for an agent-first trading app: a chat where the
user asks an agent about markets, and a full app (a native app, a Flutter app, or a web view inside the chat) that opens for
orders and accounts. They are stack-agnostic. The planner adapts each one to
the repo's real names, paths and patterns; it keeps the contracts, states and
checks.

| Blueprint                 | What the user gets                                              |
| ------------------------- | --------------------------------------------------------------- |
| `default-architecture`    | The system shape used when a repo has no pattern yet (layers, hosting, web data) |
| `data-endpoint`           | Rules for any endpoint, cache, live feed or job (every data job reads it) |
| `market-data-adapter`     | One interface over stocks, crypto, perps, forex data providers  |
| `market-question-tool`    | Ask "how is X doing?" and get a sourced answer plus a quote card |
| `symbol-chart-card`       | Price, range chart, key stats and a grounded summary for one symbol |
| `chat-to-app-handoff`     | A card in chat that opens the app on the right screen, with context |
| `order-preview-confirm`   | Agent proposes, user sees an exact preview, confirms once       |
| `positions-and-accounts`  | Balances, positions and P&L the agent and the app both read     |
| `price-alerts`            | "Tell me if BTC drops below 90k" from chat, delivered later     |
| `conversation-evals`      | Replay whole conversations to catch regressions before shipping |

Each file has: the user story, contracts, states, edge cases, checks, and the
risk level. Add a blueprint when the same kind of feature comes up twice.
