# Public Sharing Checklist

Run this before posting or pushing a public update.

## Build validation

```bash
git status --short
npm run typecheck
npm run build
npm run doctor
npm test --workspaces --if-present
```

## Tracked file checks

```bash
git ls-files | grep -E '(^\.env\.local$|^\.local/|^config/.*\.local\.json$|\.key$|\.pem$)' || true
git grep -n "real private key header text" || true
git grep -n "real API key value" || true
git grep -n "real owner token value" || true
git grep -n "private local path or private project name" || true
```

Expected result: no tracked local state, private keys, real owner tokens, real
private project names, real host IPs, or real Codex resume IDs.

## Docs checks

- Verify [START_HERE.md](./START_HERE.md) renders on GitHub.
- Verify [INSTALL_MAC.md](./INSTALL_MAC.md) renders on GitHub.
- Verify [SECURITY.md](../SECURITY.md) renders on GitHub.
- Verify the LinkedIn link points to:
  `https://github.com/kgauvin603/promptopus/blob/main/docs/START_HERE.md`

## Do not commit

- `.env.local`
- `.local/`
- `config/hosts.local.json`
- `config/ssh-keys.local.json`
- Private keys
- Real host IPs
- Real Codex resume IDs
- Private project names
- Owner tokens

## Final review

```bash
git diff --stat
git diff -- README.md SECURITY.md ARCHITECTURE.md docs
```

Commit only after the checks are clean.
