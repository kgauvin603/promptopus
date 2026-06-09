You are implementing inside an existing app directory on macOS.

Inspect and modify only the current application directory.

First run:
- pwd
- git status --short
- find apps/web/src -maxdepth 4 -type f | sort
- read apps/web/src/App.tsx
- read apps/web/src/components/TerminalGrid.tsx
- read apps/web/src/components/TerminalPane.tsx
- read apps/web/src/components/SessionCreateForm.tsx
- read apps/web/src/hooks/useTerminalSocket.ts
- read apps/web/src/styles.css

Goal:
Make the web UI feel like a production control plane for multiple live Codex CLI sessions.

Requirements:
1. Layout
- Responsive terminal grid.
- Each terminal card should show:
  - session name
  - host label
  - cwd
  - status
  - tmux name if useful
  - created/updated time
- Fullscreen mode should be reliable and keyboard-friendly.
- Empty state should explain how to start mock and real sessions.

2. Connection behavior
- Add robust WebSocket reconnect with backoff.
- Show reconnecting state.
- Keep existing sessions visible during transient reconnects.
- Add a manual Reconnect button.
- Avoid duplicate sockets.

3. Session controls
- Start session.
- Attach/reconnect.
- Detach.
- Kill with confirmation.
- Clear terminal display locally.
- Copy basic session info.
- Do not add broadcast input yet.

4. Keyboard behavior
- Only focused terminal receives keyboard input.
- Clicking a terminal focuses it.
- Provide visible focus outline.
- Escape exits fullscreen.
- Buttons must not accidentally send keystrokes to terminal.

5. Errors
- Separate global connection errors from per-session errors.
- Do not use scary global banners for harmless transient resize issues.
- Make errors clear and actionable.

6. Accessibility
- Add accessible labels.
- Ensure buttons have meaningful text.
- Ensure focus states are visible.
- Avoid color-only status indicators.

Validation:
Run:
- npm run typecheck
- npm run build
- Manual smoke test instructions

Output contract:
Return changed files, commands run, validation results, and remaining UX gaps.
