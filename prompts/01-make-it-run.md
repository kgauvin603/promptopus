You are Codex working inside the `codex-mux` repository on my MacBook.

Goal:
Make the local vertical slice run end-to-end using the mock adapter.

Requirements:
- `npm run dev` starts the shared build watcher, backend, and frontend.
- Browser can unlock with the owner token.
- Host list loads from `config/hosts.local.json`.
- Starting a mock session creates a terminal pane.
- Typing in the terminal echoes through the backend WebSocket.
- Resize events do not crash the server.
- Terminate closes the session cleanly.

Tasks:
1. Run `npm run typecheck` and `npm run build` first.
2. Fix TypeScript/runtime integration bugs.
3. Add a small WebSocket/session test if practical without making setup heavy.
4. Improve README quick-start only if actual commands differ.

Security constraints:
- Keep backend loopback-only by default.
- Keep owner-token auth required.
- Do not add arbitrary command execution.

Output:
- Summary of the working vertical slice.
- Files changed.
- Commands run and results.
- How I should manually smoke-test it in the browser.
