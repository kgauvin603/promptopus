# Codex prompt runbook

From the repo root:

```bash
npm install
npm run init:local
npm run doctor
```

Then run prompts. The documented non-interactive pattern is:

```bash
codex exec --sandbox workspace-write - < prompts/00-bootstrap-inspect.md
```

Recommended sequence:

```bash
codex exec --sandbox workspace-write - < prompts/00-bootstrap-inspect.md
codex exec --sandbox workspace-write - < prompts/01-make-it-run.md
codex exec --sandbox workspace-write - < prompts/02-ssh-tmux-hardening.md
codex exec --sandbox workspace-write - < prompts/03-terminal-ux-production.md
codex exec --sandbox workspace-write - < prompts/04-persistence-reconnect.md
codex exec --sandbox workspace-write - < prompts/05-app-server-spike.md
codex exec --sandbox workspace-write - < prompts/06-security-review.md
```

For interactive review:

```bash
codex
```

Then paste one prompt at a time.

Avoid `--dangerously-bypass-approvals-and-sandbox` unless you are in an isolated disposable checkout.
