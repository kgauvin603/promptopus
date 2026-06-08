You are Codex working inside the `codex-mux` repository on my MacBook.

Goal:
Polish the multi-session terminal UX for production daily use.

Requirements:
- Multiple terminal panes on one page.
- Direct keyboard input goes only to the focused pane.
- Panes show realtime output and connection/session status.
- Fullscreen mode is reliable.
- Reconnect/attach controls are clear.
- Kill/terminate requires confirmation.
- Empty/error/loading states are clear.
- Layout works on laptop and external monitor sizes.
- Accessibility basics: labels, focus outlines, button names.

Tasks:
1. Audit current React components for lifecycle bugs around xterm, subscriptions, and React StrictMode.
2. Fix duplicate attach or duplicate output subscriptions if present.
3. Add reconnect/attach/detach affordances if missing.
4. Add terminal pause/render controls if feasible.
5. Add tests for pure UI state where practical.
6. Run typecheck/build.

Output:
- UX changes.
- Files changed.
- Commands run and results.
- Remaining UX wishlist.
