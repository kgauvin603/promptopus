You are implementing inside an existing app directory on macOS.

Inspect and modify only the current application directory.

First run:
- pwd
- git status --short
- find . -maxdepth 6 -type f | sort | sed 's#^./##' | head -900
- grep -R "resize-window" -n apps packages scripts || true
- grep -R "resize-pane" -n apps packages scripts || true
- grep -R "resize(" -n apps/server apps/web packages/shared | head -100 || true
- read packages/shared/src/protocol.ts
- read apps/server/src/sessions/SessionManager.ts
- read apps/server/src/sessions/adapters/SshTmuxCodexAdapter.ts
- read apps/server/src/ws/terminalSocket.ts
- read apps/web/src/components/TerminalPane.tsx
- read apps/web/src/hooks/useTerminalSocket.ts
- read README.md

Observed issue:
Codex launches successfully inside the browser terminal, but the terminal repeatedly shows messages like:

unknown command: resize-window
unknown command: resize-window
unknown command: resize-window

The screen also shows Codex UI content such as:
2. Skip
3. Skip until next version

Interpretation:
The app is likely trying to handle terminal resize by injecting a tmux command such as resize-window into the live interactive tmux/Codex stream, or by invoking a tmux command unsupported by the remote tmux version. In either case, production behavior is wrong. Browser resize events must not pollute the Codex terminal.

Goal:
Make terminal resizing production-grade and ensure resize handling never types tmux commands or diagnostic text into the running Codex session.

Requirements:

1. Remove tmux command injection
- Search for any code that writes resize-window, resize-pane, tmux command prompt sequences, or tmux resize commands into the interactive SSH/tmux/Codex stdin.
- Remove that behavior.
- Do not send "resize-window" or "resize-pane" as terminal input.
- Do not send Ctrl-B, colon, tmux command mode, or tmux resize text into the terminal stream for resize handling.
- Browser resize events must not generate visible terminal text.

2. Correct resize architecture
- For interactive SSH/tmux/Codex sessions running under node-pty:
  - resize the local PTY using the node-pty resize API.
  - allow SSH to propagate terminal size to the remote PTY.
  - allow attached tmux/Codex to naturally receive the new terminal size.
- For adapters that cannot resize:
  - ignore duplicate/invalid resize messages safely.
  - log at debug level at most, not into the terminal.
  - do not show scary global UI errors.
- For piped SSH fallback:
  - do not attempt tmux resize by writing commands.
  - mark resize unsupported/degraded.
  - prefer requiring node-pty for production interactive SSH sessions unless CODEX_MUX_ALLOW_PIPED_SSH_FALLBACK=true.

3. Validate and debounce frontend resize
- TerminalPane should send resize messages only when cols/rows are valid integers.
- Valid range:
  - cols: 20 through 500
  - rows: 5 through 200
- Use fallback size 120x32 only for attach/start when measurement is invalid.
- Coalesce resize messages with requestAnimationFrame or a small debounce.
- Skip duplicate resize messages.
- Do not send resize before the terminal has been opened and fitted.
- Dispose ResizeObserver/timers cleanly on unmount.

4. Backend resize validation
- create/attach should still require a valid size.
- resize with invalid size should be ignored or logged safely, not surfaced as persistent UI error.
- resize with same size as last known size should be ignored.
- resize should not call process.write.
- resize should call only the adapter/process resize method where available.

5. Adapter contract
- Clarify the TerminalSession/adapter resize contract:
  - resize(cols, rows) changes terminal dimensions only.
  - resize must not write data to stdin.
  - resize must not emit terminal output.
- Add comments or tests to prevent future regression.

6. Regression tests
Add or update tests where practical:
- resize request does not write "resize-window" to stdin.
- resize request does not call write/input methods.
- duplicate resize is ignored.
- invalid resize is ignored.
- frontend resize validation rejects invalid sizes.
- SshTmuxCodexAdapter builds session start commands safely and does not include resize-window.
- grep-based regression test is acceptable if the project has no deeper test harness: production code should not contain the string "resize-window" unless it appears only in this test or documentation explaining the bug.

7. UI cleanup
- If unknown command text is already present in an active terminal, do not try to parse it away.
- Add or preserve "Clear terminal display locally" if available.
- Add a note in troubleshooting:
  "If you previously saw unknown command: resize-window, update the app and start a fresh session or clear the terminal display."

8. Documentation
Update README.md troubleshooting with:
- root cause summary
- resize should be handled via node-pty PTY resize
- production SSH sessions require node-pty
- fix command:
  npm rebuild node-pty
- verification:
  node -e "require('node-pty'); console.log('node-pty ok')"

9. Validation
Run:
- npm run typecheck
- npm run build
- any available tests
- grep -R "resize-window" -n apps packages scripts || true

Expected validation:
- typecheck passes
- build passes
- production source no longer injects resize-window
- resizing the browser pane does not print anything into Codex

Output contract:
Return:
- changed files
- root cause explanation
- exact resize behavior after the fix
- test/build commands run
- validation results
- remaining risks
- manual smoke test steps
