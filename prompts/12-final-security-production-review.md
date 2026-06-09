You are implementing inside an existing app directory on macOS.

Inspect and modify only the current application directory.

First run:
- pwd
- git status --short
- find . -maxdepth 5 -type f | sort | sed 's#^./##' | head -500
- cat package.json
- cat README.md
- cat SECURITY.md
- cat ARCHITECTURE.md

Goal:
Perform a final production-readiness and security review of codex-mux as local-only privileged infrastructure.

Requirements:
1. Review and fix where reasonable
- Authentication token handling.
- WebSocket auth and origin checks.
- Loopback-only binding.
- Host allowlist.
- CWD allowlist.
- SSH command construction.
- tmux session lifecycle.
- No hardcoded secrets.
- No terminal transcript storage by default.
- Audit log redaction.
- Error messages do not leak secrets.
- Production build/start works.
- LaunchAgent docs are accurate.

2. Testing
- Add or improve lightweight tests if missing.
- Ensure npm run typecheck passes.
- Ensure npm run build passes.
- Add a smoke test script if useful:
  - server starts
  - /healthz works
  - authenticated /api/hosts works
  - unauthenticated /api/hosts fails

3. Documentation
- Update README.md with a simple "daily usage" section.
- Update SECURITY.md with:
  - threat model
  - accepted risks
  - non-goals
  - how to rotate owner token
  - how to reset local state
  - how to safely add a host
- Update ARCHITECTURE.md if implementation diverged from design.

4. Production checklist
Create docs/PRODUCTION_CHECKLIST.md with:
- install
- configure
- build
- start
- LaunchAgent
- add SSH host
- test SSH host
- start Codex session
- troubleshoot
- update/rollback

Validation:
Run:
- npm run typecheck
- npm run build
- any tests/smoke tests available

Output contract:
Return:
- changed files
- production readiness summary
- commands run
- pass/fail results
- remaining high/medium/low risks
- exact next manual steps for the owner
