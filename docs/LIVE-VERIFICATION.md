# Live provider verification

Run: 2026-10-29. Approved by the owner. Script: `node scripts/live-check.ts --yes`, hard-capped at 8 model requests; 7 were used.

| Check | Result |
|---|---|
| ChatGPT sign-in (SIWC, PKCE loopback, dynamic registration) | ✅ Signed in. `chatgpt.tokens.use.direct` granted. The plan type is not in the ID token. |
| ChatGPT model list (`/v1/models`, Plus) | ✅ 8 models: gpt-6.1-sol, gpt-6-astra, gpt-6.1-terra, gpt-6-sol, gpt-6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna |
| GPT plain turn (gpt-6-luna) | ✅ "pong". Reported model matched. 21 input / 5 output tokens measured. |
| GPT `reasoning.effort` | ✅ `low` and `high` were accepted on this route (not documented by OpenAI). Other values have not been probed. |
| GPT namespaced function tool, stateless replay (`store:false`) | ✅ Tool called, result replayed, correct final answer |
| Claude status | ✅ Ready, claude.ai Max login, CLI 2.1.308 |
| Claude model list via the `initialize` control request (no model call) | ✅ Opus 5.5, Sonnet 5.5, Haiku 5.5 and older models, with effort levels |
| Claude Haiku 5.5 tool turn through the app's MCP endpoint | ✅ Tool called through MCP, correct answer. Usage and the 5-hour/7-day utilization were reported. |
| Claude Opus 5.5 plain turn | ✅ "pong". No other models appeared in `modelUsage`, so the strict model check does not cause false failures. |

## Notes
- Claude reports rate-limit utilization for the `five_hour` and `seven_day` windows, plus `overageStatus: rejected`. The app shows these as provider-reported values.
- ChatGPT exposed no rate-limit headers. The app knows only the measured tokens and any 429 responses, and it does not claim to know remaining quota.
- GPT turns are stateless. Each tool round resends the context, so the 183 input tokens for the tool turn include the replayed context.
