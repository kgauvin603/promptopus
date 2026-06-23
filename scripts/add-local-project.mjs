#!/usr/bin/env node
import fs from "node:fs";
import {
  assertLocalPathUnderRoots,
  assertSafeCodexCommand,
  assertSafeSlug,
  defaultPaths,
  findRepoRoot,
  optionalString,
  parseArgs,
  parseLocalProjectRoots,
  readJsonFile,
  requireString,
  sanitizeId,
  writePrivateJson
} from "./lib/local-config.mjs";

const root = findRepoRoot();
const paths = defaultPaths(root);
const args = parseArgs(process.argv.slice(2));

const label = requireString(args, "label");
const requestedPath = requireString(args, "path");
const roots = parseLocalProjectRoots();
if (roots.length === 0) throw new Error("No local project roots configured. Set CODEX_MUX_LOCAL_PROJECT_ROOTS.");
const projectPath = assertLocalPathUnderRoots(requestedPath, roots);
const stats = fs.lstatSync(projectPath);
if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`Local project path is not a safe directory: ${projectPath}`);

const id = optionalString(args, "id", defaultLocalProjectId(label, projectPath));
assertSafeSlug(id, "local project id");
const codexCommand = assertSafeCodexCommand(optionalString(args, "codex-command", "codex"));
const tmuxPrefix = optionalString(args, "tmux-prefix", "codex-mux-local");

if (!fs.existsSync(paths.hostsFile)) {
  const example = readJsonFile(paths.hostsExample, { hosts: [] });
  writePrivateJson(paths.hostsFile, example);
}

const registry = readJsonFile(paths.hostsFile, { hosts: [] });
const hosts = Array.isArray(registry.hosts) ? registry.hosts : [];
const nextHost = {
  id,
  label,
  adapter: "local-tmux-codex",
  enabled: true,
  defaultCwd: projectPath,
  allowedCwds: [projectPath],
  codexCommand,
  tmuxPrefix
};
const existingIndex = hosts.findIndex((candidate) =>
  candidate.id === id ||
  (
    candidate.adapter === "local-tmux-codex" &&
    candidate.defaultCwd === projectPath
  )
);
if (existingIndex === -1) hosts.push(nextHost);
else hosts[existingIndex] = nextHost;

writePrivateJson(paths.hostsFile, { hosts: hosts.sort((left, right) => left.id.localeCompare(right.id)) });

console.log(`Added local project target: ${label}`);
console.log(`  id: ${id}`);
console.log(`  path: ${projectPath}`);
console.log(`  adapter: local-tmux-codex`);

function defaultLocalProjectId(label, projectPath) {
  const labelId = sanitizeId(label, "");
  if (labelId) return labelId;
  return `${sanitizeId(fs.realpathSync(projectPath).split("/").at(-1) ?? "project", "project")}-local`;
}
