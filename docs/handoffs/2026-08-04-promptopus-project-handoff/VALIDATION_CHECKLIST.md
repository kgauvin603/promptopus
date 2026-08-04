# Validation Checklist

## Before testing

```bash
cd /mnt/Projects/codex-mux
git status --short
git diff --stat
npm run doctor
npm run local:start
```

Open the local URL printed by the application. It has previously been `http://127.0.0.1:4321/`.

## Basic application checks

- Promptopus branding and icon display correctly.
- Browser favicon displays.
- Header controls are reachable and do not overlap.
- Hosts, SSH Keys, and Resume Memory flow from the top without excessive blank space.
- No page-level horizontal overflow.

## Terminal grid checks

Create or restore six sessions.

- All six terminals remain visible and interactive.
- Add a session and confirm existing terminals redraw without blank content.
- Remove/detach a session and confirm remaining terminals refit automatically.
- Collapse and expand several sessions.
- Enter and exit fullscreen.
- Resize the browser window.
- Confirm scrollback, keyboard input, cursor, copy, selection, and PTY dimensions remain correct.
- Confirm no browser refresh is needed.
- Confirm no duplicate terminal output or socket listeners.

## Telemetry acceptance test

Create two brand-new local Promptopus-managed Codex sessions after the current implementation is running.

For each session:

1. Confirm diagnostics report an App Server connection and an exact mapped thread ID.
2. Send exactly one simple prompt.
3. Wait until Codex fully completes the response.

Expected result for each card:

```text
Turns: 1
Context: plausible exact percentage, or a clearly explained Unavailable state
```

Unacceptable results:

```text
Turns: 0 after a confirmed completed response
Context: automatic 100% caused by missing, cumulative, stale, or mismatched telemetry
```

Then:

- Submit a second prompt to one session only.
- Confirm its Turns becomes 2 while the other remains 1.
- Reconnect the Promptopus socket.
- Confirm no turn is duplicated.
- Detach and resume a session.
- Confirm the same thread mapping and telemetry state are restored where supported.
- Add/remove another session and confirm telemetry remains associated with the correct cards.

## Account usage

- Account usage appears once at dashboard level.
- Refresh works.
- The UI contains no rate-limit, quota remaining, plan limit, near-limit, or upgrade messaging.
- Account telemetry failure does not hide per-session metrics.

## Automated validation

Use the repository's actual script names. Expected categories:

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm run doctor
```

Record exact results and failures. Do not rely on the earlier historical report of 138 passing tests after new changes.

## Shutdown

```bash
cd /mnt/Projects/codex-mux
npm run local:stop
```
