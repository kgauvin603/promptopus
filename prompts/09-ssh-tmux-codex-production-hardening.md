You are implementing inside an existing app directory on macOS.

Inspect and modify only the current application directory.

First run:
- pwd
- git status --short
- find . -maxdepth 4 -type f | sort | sed 's#^./##' | head -300
- read apps/server/src/sessions/adapters/SshTmuxCodexAdapter.ts
- read apps/server/src/config/hostRegistry.ts
- read apps/server/src/utils/safeNames.ts
- read config/hosts.example.json
- read SECURITY.md

Goal:
Make the SSH + tmux + Codex adapter production-grade for a local-only owner app.

Requirements:
1. Host allowlist
- Browser must never send arbitrary SSH hostnames.
- Browser may only reference server-side host IDs.
- Host config must support:
  - id
  - label
  - sshAlias
  - defaultCwd
  - allowedCwds
  - codexCommand
  - enabled
  - adapter
  - optional tmuxPrefix
- Validate host config at startup with clear errors.

2. CWD allowlist
- cwd must be normalized and checked against allowedCwds.
- Prevent shell metacharacter injection.
- Prevent empty, relative, home-expansion, newline, null byte, and command-substitution paths.
- Document expected absolute paths.

3. SSH execution safety
- Use OpenSSH aliases from ~/.ssh/config.
- Do not store SSH passwords.
- Do not disable StrictHostKeyChecking.
- Prefer BatchMode=yes by default.
- Use safe shell quoting for cwd, tmux session name, and codex command.
- Do not accept raw commands from the browser.
- Support remote PATH issues by allowing codexCommand to be an absolute path or simple executable name from config.

4. tmux behavior
- Use tmux new-session -A or equivalent attach/create behavior.
- Use deterministic sanitized tmux session names.
- Preserve browser disconnect/reconnect behavior.
- Resize remote tmux session when browser terminal resizes.
- Make detach different from kill.
- Kill should terminate only the managed tmux session, not arbitrary user processes.

5. Diagnostics
- Add a "test host" script or server endpoint that checks:
  - ssh alias connects
  - tmux exists
  - codex exists
  - cwd exists and is allowed
- Keep this endpoint authenticated.
- Return safe error messages with no secrets.

6. Documentation
- Update README.md with exact ~/.ssh/config example.
- Add remote host preparation steps:
  - ssh alias works
  - tmux installed
  - codex installed
  - codex authenticated
  - target project directory exists
- Update SECURITY.md threat model.

Validation:
Run:
- npm run typecheck
- npm run build
- If possible, test mock host still works.
- If no real SSH host is configured, do not fail; document how to test.

Output contract:
Return changed files, commands run, validation results, and remaining risks.
