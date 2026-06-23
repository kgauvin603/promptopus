#!/usr/bin/env node
import process from "node:process";
import { findStrictRepoRoot, stopLocal } from "./lib/local-runtime.mjs";

try {
  const root = findStrictRepoRoot(process.cwd());
  await stopLocal(root);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
