#!/usr/bin/env node
import fs from "node:fs";
import { defaultPaths, findRepoRoot, readJsonFile } from "./lib/local-config.mjs";

const root = findRepoRoot();
const paths = defaultPaths(root);
const registry = fs.existsSync(paths.hostsFile)
  ? readJsonFile(paths.hostsFile, { hosts: [] })
  : { hosts: [] };
const hosts = Array.isArray(registry.hosts) ? registry.hosts : [];

if (hosts.length === 0) {
  console.log("No hosts are configured.");
  process.exit(0);
}

for (const host of hosts) {
  const mode = host.adapter === "mock"
    ? "mock"
    : host.adapter === "local-tmux-codex"
      ? "local"
      : host.ssh
        ? "structured"
        : "sshAlias";
  console.log(`${host.enabled === false ? "disabled" : "enabled"} ${host.id}`);
  console.log(`  label: ${host.label}`);
  console.log(`  adapter: ${host.adapter}`);
  console.log(`  mode: ${mode}`);
  if (host.ssh) {
    console.log(`  ssh: ${host.ssh.user}@${host.ssh.host} -p ${host.ssh.port}`);
    console.log(`  key: ${host.ssh.identityKeyId}`);
  } else if (host.sshAlias) {
    console.log(`  sshAlias: ${host.sshAlias}`);
  } else if (host.adapter === "local-tmux-codex") {
    console.log("  local: no SSH");
  }
  console.log(`  default cwd: ${host.defaultCwd}`);
  console.log(`  allowed cwd: ${(host.allowedCwds ?? []).join(", ")}`);
}
