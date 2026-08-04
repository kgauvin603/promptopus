# Security Notes

## Temporary authentication token

A temporary Promptopus authentication token was shared during troubleshooting. It is intentionally omitted from this archive.

Rotate or revoke that token. Do not copy it into:

- source files;
- `.env.example`;
- tests or fixtures;
- screenshots;
- logs;
- issue descriptions;
- Git history;
- Codex prompts or handoff archives.

## Loopback-only requirement

Promptopus and per-session Codex App Server endpoints should remain bound to loopback interfaces. Do not expose them through a public interface, public tunnel, or permissive firewall rule.

For remote SSH sessions:

- bind the App Server on the remote host to remote loopback;
- use a controlled SSH tunnel;
- associate the tunnel with the authenticated host and session lifecycle;
- close the tunnel when the managed session is permanently removed;
- do not publish the remote endpoint.

## Public GitHub review

Before pushing publicly, check for:

- private keys or key paths;
- host inventories;
- internal hostnames and IP addresses;
- bearer tokens and cookies;
- `.env` files;
- session/resume IDs that should remain private;
- local absolute paths containing personal usernames;
- captured terminal output containing sensitive data;
- generated runtime state.

Commit safe templates only, such as `.env.example` and example host configuration with synthetic values.
