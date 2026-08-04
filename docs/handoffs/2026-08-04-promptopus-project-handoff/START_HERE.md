# Promptopus Project Handoff

## Purpose

This archive summarizes the Promptopus project history, product decisions, current implementation state, unresolved issues, and the next focused Codex task.

Promptopus is the public product name. The repository and some compatibility identifiers may still use `codex-mux`.

## Repository and runtime

Observed repository location:

```bash
/mnt/Projects/codex-mux
```

Typical startup sequence:

```bash
cd /mnt/Projects/codex-mux
npm run doctor
npm run local:start
```

Typical stop sequence:

```bash
cd /mnt/Projects/codex-mux
npm run local:stop
```

The local browser application has been observed at:

```text
http://127.0.0.1:4321/
```

Do not expose the application publicly. It manages privileged local, SSH, tmux, and Codex sessions.

## Read these files in order

1. `CURRENT_STATE.md`
2. `PROJECT_HISTORY.md`
3. `PRODUCT_REQUIREMENTS.md`
4. `TECHNICAL_DECISIONS.md`
5. `NEXT_CODEX_PROMPT.md`
6. `VALIDATION_CHECKLIST.md`
7. `SECURITY_NOTES.md`

The `references/` directory contains screenshots showing the UI evolution and the current telemetry failure. The `assets/` directory contains the Promptopus icon package.

## Immediate objective

Finish and validate per-session Context and Turns telemetry for Promptopus-managed Codex sessions without disrupting the six-session interactive terminal grid.

Current acceptance target for a new local session after exactly one completed prompt:

```text
Context: plausible value, not an invalid automatic 100%
Turns: 1
Telemetry: active
```

The latest Codex implementation run was still in progress when this handoff was prepared. Inspect the repository diff and its final report before making additional changes.
