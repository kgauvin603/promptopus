#!/usr/bin/env node
import fs from "node:fs";
import { defaultPaths, findRepoRoot, readJsonFile } from "./lib/local-config.mjs";

const root = findRepoRoot();
const paths = defaultPaths(root);
const registry = fs.existsSync(paths.keysFile)
  ? readJsonFile(paths.keysFile, { keys: [] })
  : { keys: [] };
const keys = Array.isArray(registry.keys) ? registry.keys : [];

if (keys.length === 0) {
  console.log("No SSH keys are registered.");
  process.exit(0);
}

for (const key of keys) {
  console.log(`${key.enabled === false ? "disabled" : "enabled"} ${key.id}`);
  console.log(`  label: ${key.label}`);
  console.log(`  managed: ${key.managed === false ? "external" : "managed"}`);
  console.log(`  fingerprint: ${key.fingerprint ?? "not available"}`);
  console.log(`  created: ${key.createdAt}`);
}
