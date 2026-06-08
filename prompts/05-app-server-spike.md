You are Codex working inside the `codex-mux` repository on my MacBook.

Goal:
Add an experimental Codex app-server adapter behind a feature flag without disrupting the terminal-first product.

Context:
The product requirement is direct keyboard interaction with Codex TUI sessions, so SSH/tmux terminal mode remains primary. App-server is optional for structured event, approval, and history UX.

Requirements:
- Feature flag or host adapter kind: `codex-app-server`.
- Prefer stdio or localhost-only transport, not non-loopback WebSocket.
- Do not expose app-server directly to the network.
- Surface app-server events in a structured panel, separate from terminal panes if needed.
- Approval requests must be explicit and auditable.
- Keep experimental code isolated behind adapter boundaries.

Tasks:
1. Read current Codex app-server docs through installed CLI help if available: `codex app-server --help`.
2. Generate TypeScript schemas if supported by installed Codex version.
3. Implement a minimal adapter that can start a thread and stream output for a simple prompt, or document why the installed CLI does not support it.
4. Add docs explaining when to use terminal mode vs app-server mode.
5. Run typecheck/build.

Output:
- What was implemented vs deferred.
- Files changed.
- Commands run and results.
- Safety notes.
