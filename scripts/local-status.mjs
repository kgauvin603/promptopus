#!/usr/bin/env node
import process from "node:process";
import { collectLocalStatus, findStrictRepoRoot, formatLocalStatus } from "./lib/local-runtime.mjs";

try {
  const root = findStrictRepoRoot(process.cwd());
  process.stdout.write(formatLocalStatus(collectLocalStatus(root)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
