You are implementing inside an existing app directory on macOS.

Inspect and modify only the current application directory.

First run:
- pwd
- find . -maxdepth 4 -type f | sort | sed 's#^./##' | head -300
- cat package.json
- cat apps/web/package.json
- cat apps/server/package.json
- read apps/web/src/components/TerminalPane.tsx
- read apps/web/src/hooks/useTerminalSocket.ts
- read apps/server/src/ws/terminalSocket.ts
- read packages/shared/src/protocol.ts

Observed bug:
The app is connected, the mock session starts, but the UI shows "valid terminal size is required".
The mock terminal also floods the pane with lines like "resized to 142x26", "resized to 142x27", etc.

Likely cause:
xterm.js FitAddon and ResizeObserver are emitting transient or duplicate terminal sizes during layout. Some attach/resize messages may have invalid cols/rows, and the server surfaces that as a global error.

Goal:
Make terminal sizing and resize behavior production-stable.

Requirements:

1. Frontend TerminalPane stability
- Never send attachSession or resize messages with invalid terminal size.
- Treat valid terminal size as integer cols between 20 and 500, rows between 5 and 200.
- Use a fallback default size of 120x32 when opening/attaching and the measured terminal size is invalid.
- After terminal.open(), wait for layout with requestAnimationFrame before fit/attach.
- Attach exactly once per mounted session pane.
- Debounce or animation-frame-coalesce ResizeObserver resize messages.
- Skip duplicate resize messages when cols/rows have not changed.
- Dispose all xterm disposables, ResizeObserver, and timers on unmount.
- Do not focus every terminal automatically on mount. Only focus when that pane is selected/focused.
- Fix the subscribeOutput effect so it does not resubscribe on every render because of a broad props dependency.

2. Frontend socket error handling
- Do not show low-level resize validation errors as a persistent global banner.
- Keep real errors visible, but make resize-related transient errors non-blocking if they arrive.
- Preserve the existing hook API.

3. Backend validation behavior
- createSession and attachSession must still require a valid size.
- resize with an invalid size should be ignored as a no-op and logged at debug/warn level, not sent to the browser as a global error.
- Bad input, terminate, and unknown session errors should still be reported.

4. Mock adapter
- Do not print a terminal line for every resize by default.
- It is acceptable to keep resize diagnostics behind a clearly named debug flag, but default behavior should be quiet.

5. Tests and validation
- Add or update unit tests where the repo already has a test framework. If there is no test framework, do not introduce a large new test stack just for this fix.
- At minimum, run:
  - npm run typecheck
  - npm run build
- Fix all TypeScript/build errors.

Output contract:
Return:
- summary of changed files
- explanation of the root cause
- commands run
- typecheck/build results
- remaining risks or follow-up items
