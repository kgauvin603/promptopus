You are Codex working inside the `codex-mux` repository on my MacBook.

Goal:
Perform a production-grade security and reliability review before I use this for real work.

Review areas:
- Auth and token handling.
- WebSocket origin and authorization checks.
- Host/cwd allowlist enforcement.
- SSH command construction and shell quoting.
- tmux session lifecycle.
- Dependency risks.
- Browser UI destructive actions.
- Audit logs.
- Transcript/secrets exposure.
- Binding outside loopback.
- Failure modes: remote host sleep, SSH disconnect, Codex crash, backend restart.

Tasks:
1. Inspect the implementation and docs.
2. Add automated checks/tests for any high-risk area missing coverage.
3. Add a `SECURITY_REVIEW.md` with findings, severity, mitigations, and accepted risks.
4. Fix critical/high issues that are straightforward.
5. Do not add broad new features in this pass.
6. Run typecheck/build/tests.

Output:
- Security review summary.
- Critical changes made.
- Remaining risks I must accept before use.
- Commands run and results.
