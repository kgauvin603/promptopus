#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const LABEL = "com.promptopus.local";
const LEGACY_LABEL = "com.codex-mux.local";

const repoRoot = findRepoRoot(process.cwd());
const launchAgentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
const plistPath = path.join(launchAgentsDir, `${LABEL}.plist`);
const legacyPlistPath = path.join(launchAgentsDir, `${LEGACY_LABEL}.plist`);
const logsDir = path.join(repoRoot, ".local", "logs");
const serverEntry = path.join(repoRoot, "apps", "server", "dist", "index.js");
const webIndex = path.join(repoRoot, "apps", "web", "dist", "index.html");
const envPath = path.join(repoRoot, ".env.local");

if (process.platform !== "darwin") fail("LaunchAgent installation is supported only on macOS.");
if (!fs.existsSync(envPath)) fail("Missing .env.local. Run npm run init:local first.");
if (!fs.existsSync(serverEntry) || !fs.existsSync(webIndex)) {
  fail("Missing production build output. Run npm run build before installing the LaunchAgent.");
}

fs.mkdirSync(launchAgentsDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
fs.chmodSync(logsDir, 0o700);

const plist = plistXml({
  label: LABEL,
  nodePath: process.execPath,
  serverEntry,
  repoRoot,
  stdoutPath: path.join(logsDir, "launch-agent.out.log"),
  stderrPath: path.join(logsDir, "launch-agent.err.log")
});

fs.writeFileSync(plistPath, plist, { encoding: "utf8", mode: 0o644 });

const domain = `gui/${process.getuid?.() ?? execFileSync("id", ["-u"], { encoding: "utf8" }).trim()}`;
try {
  execFileSync("launchctl", ["bootout", domain, legacyPlistPath], { stdio: "ignore" });
} catch {
  // The legacy service may not be loaded.
}
if (fs.existsSync(legacyPlistPath)) fs.unlinkSync(legacyPlistPath);
try {
  execFileSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
} catch {
  // The service may not be loaded yet.
}
execFileSync("launchctl", ["bootstrap", domain, plistPath], { stdio: "inherit" });
execFileSync("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`], { stdio: "inherit" });

console.log(`Installed and started ${LABEL}`);
console.log(`Plist: ${plistPath}`);
console.log(`Logs: ${logsDir}`);
console.log("Manage it with:");
console.log(`  launchctl print ${domain}/${LABEL}`);
console.log(`  launchctl kickstart -k ${domain}/${LABEL}`);
console.log(`  launchctl bootout ${domain} ${plistPath}`);

function findRepoRoot(start) {
  let current = path.resolve(start);
  while (true) {
    const packageJsonPath = path.join(current, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      try {
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
        if (packageJson?.name === "promptopus") return current;
      } catch {
        // Keep walking upward.
      }
    }

    const parent = path.dirname(current);
    if (parent === current) fail("Could not find Promptopus repository root.");
    current = parent;
  }
}

function plistXml(options) {
  const env = {
    NODE_ENV: "production",
    CODEX_MUX_HOST: "127.0.0.1",
    CODEX_MUX_ALLOW_NON_LOOPBACK: "false",
    // launchd starts with only the system PATH. Codex plugins (including
    // Data Analytics) invoke `node`, so include the standard Homebrew paths.
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    // Telemetry App Servers are enabled for local and SSH/tmux sessions. The local
    // App Server binds only to loopback and SSH sessions use a reverse loopback tunnel.
    PROMPTOPUS_LOCAL_APP_SERVER_TELEMETRY: "true"
  };

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(options.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(options.nodePath)}</string>
    <string>${escapeXml(options.serverEntry)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(options.repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(options.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(options.stderrPath)}</string>
</dict>
</plist>
`;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
