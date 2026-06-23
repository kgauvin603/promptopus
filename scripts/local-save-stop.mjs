#!/usr/bin/env node
import process from "node:process";
import { findStrictRepoRoot, saveStopLocal } from "./lib/local-runtime.mjs";

try {
  const root = findStrictRepoRoot(process.cwd());
  await saveStopLocal(root);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
