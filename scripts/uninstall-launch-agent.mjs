#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const LABEL = "com.codex-mux.local";
const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const domain = `gui/${process.getuid?.() ?? execFileSync("id", ["-u"], { encoding: "utf8" }).trim()}`;

if (process.platform !== "darwin") fail("LaunchAgent uninstallation is supported only on macOS.");

try {
  execFileSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
  console.log(`Stopped ${LABEL}`);
} catch {
  console.log(`${LABEL} was not loaded`);
}

if (fs.existsSync(plistPath)) {
  fs.unlinkSync(plistPath);
  console.log(`Removed ${plistPath}`);
} else {
  console.log(`No plist found at ${plistPath}`);
}

console.log("Runtime logs under .local/logs are left in place.");

function fail(message) {
  console.error(message);
  process.exit(1);
}
