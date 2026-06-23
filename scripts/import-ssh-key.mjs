#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  computeFingerprint,
  defaultPaths,
  ensurePrivateDirectory,
  findRepoRoot,
  nextKeyId,
  parseArgs,
  readJsonFile,
  readPrivateKeyFile,
  requireString,
  writePrivateJson
} from "./lib/local-config.mjs";

const root = findRepoRoot();
const paths = defaultPaths(root);
const args = parseArgs(process.argv.slice(2));
const label = requireString(args, "label");
const sourceFile = requireString(args, "file");
const requestedId = typeof args.get("id") === "string" ? args.get("id").trim() : undefined;
const comment = typeof args.get("comment") === "string" ? args.get("comment").trim().slice(0, 240) : undefined;

ensurePrivateDirectory(paths.managedKeysDir);
if (!fs.existsSync(paths.keysFile)) {
  const example = readJsonFile(paths.keysExample, { keys: [] });
  writePrivateJson(paths.keysFile, example);
}

const registry = readJsonFile(paths.keysFile, { keys: [] });
const keys = Array.isArray(registry.keys) ? registry.keys : [];
const { resolved, buffer } = readPrivateKeyFile(sourceFile);
const id = nextKeyId(keys, label, resolved, requestedId);
const managedPath = path.join(paths.managedKeysDir, `${id}.key`);

const fd = fs.openSync(managedPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
try {
  fs.writeFileSync(fd, buffer);
} finally {
  fs.closeSync(fd);
}
fs.chmodSync(managedPath, 0o600);

const key = {
  id,
  label,
  path: managedPath,
  enabled: true,
  createdAt: new Date().toISOString(),
  fingerprint: computeFingerprint(managedPath),
  ...(comment ? { comment } : {}),
  managed: true
};

keys.push(key);
writePrivateJson(paths.keysFile, { keys: keys.sort((a, b) => a.id.localeCompare(b.id)) });

console.log(`Imported SSH key: ${key.label}`);
console.log(`  id: ${key.id}`);
console.log(`  fingerprint: ${key.fingerprint ?? "not available"}`);
