# Next Focused Codex Prompt

Use this after the current Codex run finishes and only if the acceptance test still fails.

```text
Fix the existing Promptopus per-session Context and Turns telemetry. Keep the current six-session interactive grid and do not add new dashboard features.

Current failure:
- A new local session completes one prompt.
- The card still shows Context 100% and Turns 0.
- The terminal remains connected and interactive.

First inspect the current diff and tests. Then verify the installed Codex version and generated App Server schema before changing protocol logic.

Required outcome:
1. The interactive TUI and structured collector for each local managed session connect to the same loopback App Server endpoint and exact Codex thread.
2. Persist an exact mapping: Promptopus session ID -> endpoint -> Codex thread ID.
3. Never infer the thread from CWD, name, tmux name, card position, or latest thread.
4. Accept token and completed-turn events only when the event thread ID exactly matches the stored mapping.
5. Verify which installed-schema field represents current context occupancy. Do not use cumulative lifetime usage for context fullness.
6. Verify the installed CLI's context-percentage formula, including any reserved-token baseline, before implementing it.
7. Missing, invalid, stale, zero-capacity, or mismatched telemetry must show Context unavailable, never an automatic 100%.
8. Count a turn once for each matching completed event. Deduplicate by threadId:turnId. Do not count streaming, tools, reconnects, interrupted turns, failed turns, or replayed duplicates.
9. Before a valid first event, show Context unavailable and Turns unavailable unless an exact zero-turn state is authoritatively known.
10. Telemetry failure must never break or kill the interactive terminal.

Add debug diagnostics behind the existing telemetry debug flag:
- Promptopus session ID
- endpoint
- mapped thread ID
- event method
- event thread ID
- turn ID
- accepted/rejected and reason
- relevant current and cumulative token fields
- model context window
Do not log prompts, responses, credentials, or auth payloads.

Regression tests:
- wrong-thread events are rejected;
- missing telemetry is unavailable, not 100%;
- current context field produces the expected percentage;
- cumulative usage is not mistaken for current context;
- one matching completed event changes Turns to 1;
- duplicate event remains 1;
- two sessions remain independent;
- reconnect does not duplicate turns or listeners;
- terminal behavior is unaffected.

Acceptance test:
- Create two new local sessions.
- Send exactly one prompt in each and wait for completion.
- Each card shows Turns 1.
- Each card shows a plausible context value rather than an invalid 100%.
- No browser refresh is needed.
- Add/remove a session and confirm terminal content remains visible after automatic refit.

Run typecheck, lint, tests, build, and doctor. Report the root cause, exact mapping mechanism, verified context field/formula, modified files, and validation results.
```
