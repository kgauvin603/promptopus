#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  defaultPaths,
  findRepoRoot,
  normalizeLocalPath,
  parseLocalProjectRoots,
  readJsonFile
} from "./lib/local-config.mjs";

const root = findRepoRoot();
const paths = defaultPaths(root);
const roots = parseLocalProjectRoots();
const registry = fs.existsSync(paths.hostsFile) ? readJsonFile(paths.hostsFile, { hosts: [] }) : { hosts: [] };
const hosts = Array.isArray(registry.hosts) ? registry.hosts : [];

if (roots.length === 0) {
  console.log("No local project roots configured.");
  process.exit(0);
}

for (const projectRoot of roots.map((entry) => normalizeLocalPath(entry))) {
  console.log(`root: ${projectRoot}`);
  if (!fs.existsSync(projectRoot)) {
    console.log("  missing");
    continue;
  }
  const stats = fs.lstatSync(projectRoot);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    console.log("  not a safe directory");
    continue;
  }
  const entries = fs.readdirSync(projectRoot, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
    .map((entry) => path.join(projectRoot, entry.name))
    .filter((entryPath) => {
      const entryStats = fs.lstatSync(entryPath);
      return entryStats.isDirectory() && !entryStats.isSymbolicLink();
    })
    .sort((left, right) => left.localeCompare(right));
  for (const entryPath of entries) {
    const allowlisted = hosts.some((host) =>
      host.adapter === "local-tmux-codex" &&
      Array.isArray(host.allowedCwds) &&
      host.allowedCwds.some((allowed) => entryPath === allowed || entryPath.startsWith(`${String(allowed).replace(/\/$/, "")}/`))
    );
    console.log(`  ${allowlisted ? "allowlisted" : "available"} ${entryPath}`);
  }
}
