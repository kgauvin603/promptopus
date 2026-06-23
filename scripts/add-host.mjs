#!/usr/bin/env node
import fs from "node:fs";
import {
  assertAllowedCwds,
  assertSafeCodexCommand,
  assertSafeHostAddress,
  assertSafeSlug,
  assertSafeUnixUser,
  defaultPaths,
  findRepoRoot,
  optionalString,
  parseArgs,
  readJsonFile,
  repeatedStrings,
  requireString,
  sanitizeId,
  writePrivateJson
} from "./lib/local-config.mjs";

const root = findRepoRoot();
const paths = defaultPaths(root);
const args = parseArgs(process.argv.slice(2));

const label = requireString(args, "label");
const hostAddress = requireString(args, "host");
const user = requireString(args, "user");
const keyId = requireString(args, "key");
const port = Number(optionalString(args, "port", "22"));
const defaultCwdInput = optionalString(args, "default-cwd", optionalString(args, "cwd"));
if (!defaultCwdInput) throw new Error("Missing required --cwd or --default-cwd");
const allowedCwdInputs = repeatedStrings(args, "allowed-cwd");
const codexCommand = assertSafeCodexCommand(optionalString(args, "codex-command", "codex"));
const id = optionalString(args, "id", sanitizeId(label, "host"));

assertSafeSlug(id, "host id");
assertSafeSlug(keyId, "SSH key id");
assertSafeHostAddress(hostAddress);
assertSafeUnixUser(user);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be an integer from 1 to 65535");
const { defaultCwd, allowedCwds } = assertAllowedCwds(defaultCwdInput, allowedCwdInputs);

if (!fs.existsSync(paths.keysFile)) throw new Error("SSH key registry not found. Run npm run ssh-key:import first.");
const keyRegistry = readJsonFile(paths.keysFile, { keys: [] });
const key = Array.isArray(keyRegistry.keys) ? keyRegistry.keys.find((candidate) => candidate.id === keyId) : undefined;
if (!key || key.enabled === false) throw new Error(`Enabled SSH key not found: ${keyId}`);

if (!fs.existsSync(paths.hostsFile)) {
  const example = readJsonFile(paths.hostsExample, { hosts: [] });
  writePrivateJson(paths.hostsFile, example);
}
const registry = readJsonFile(paths.hostsFile, { hosts: [] });
const hosts = Array.isArray(registry.hosts) ? registry.hosts : [];
if (hosts.some((candidate) => candidate.id === id)) throw new Error(`Host already exists: ${id}`);

hosts.push({
  id,
  label,
  adapter: "ssh-tmux-codex",
  enabled: true,
  ssh: {
    host: hostAddress,
    port,
    user,
    identityKeyId: keyId
  },
  defaultCwd,
  allowedCwds,
  codexCommand,
  tmuxPrefix: optionalString(args, "tmux-prefix", "codex-mux")
});

writePrivateJson(paths.hostsFile, { hosts: hosts.sort((a, b) => a.id.localeCompare(b.id)) });

console.log(`Added host: ${label}`);
console.log(`  id: ${id}`);
console.log(`  ssh: ${user}@${hostAddress}:${port}`);
console.log(`  key: ${keyId}`);
