#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

const root = findRepoRoot(process.cwd());
const serverEntry = path.join(root, "apps", "server", "dist", "index.js");
const webIndex = path.join(root, "apps", "web", "dist", "index.html");
const token = readEnvValue(path.join(root, ".env.local"), "CODEX_MUX_OWNER_TOKEN");
const smokeDb = "./.local/state/smoke-test.sqlite";
const smokeAuditLog = "./.local/audit/smoke-test.jsonl";

if (!fs.existsSync(serverEntry) || !fs.existsSync(webIndex)) {
  fail("Missing production build output. Run npm run build before npm run smoke.");
}
if (!token) fail("Missing CODEX_MUX_OWNER_TOKEN in .env.local. Run npm run init:local first.");

const port = await findFreePort();
const origin = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serverEntry], {
  cwd: root,
  env: {
    ...process.env,
    NODE_ENV: "production",
    CODEX_MUX_HOST: "127.0.0.1",
    CODEX_MUX_PORT: String(port),
    CODEX_MUX_PUBLIC_ORIGIN: origin,
    CODEX_MUX_DB_FILE: smokeDb,
    CODEX_MUX_AUDIT_LOG: smokeAuditLog
  },
  stdio: ["ignore", "pipe", "pipe"]
});

let output = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  output += chunk;
});
child.stderr.on("data", (chunk) => {
  output += chunk;
});

try {
  await waitForHealth(origin);
  await assertStatus(`${origin}/api/hosts`, 401, {});
  await assertStatus(`${origin}/api/hosts`, 200, {
    Authorization: `Bearer ${token}`
  });
  console.log("OK production smoke test passed");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (output.trim()) console.error(redactToken(output, token).trim());
  process.exitCode = 1;
} finally {
  await stopChild();
  cleanupSmokeFiles(root);
}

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
    if (parent === current) fail("Could not find codex-mux repository root.");
    current = parent;
  }
}

function readEnvValue(filePath, key) {
  if (!fs.existsSync(filePath)) return null;
  const match = fs.readFileSync(filePath, "utf8").match(new RegExp(`^${key}=(.+)$`, "m"));
  return match?.[1]?.trim() ?? null;
}

async function findFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") fail("Could not allocate a smoke-test port.");
  return address.port;
}

async function waitForHealth(origin) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited before /healthz became ready with code ${child.exitCode}.`);
    }
    try {
      await assertStatus(`${origin}/healthz`, 200, {});
      return;
    } catch {
      await sleep(150);
    }
  }
  throw new Error("Timed out waiting for /healthz.");
}

async function assertStatus(url, expectedStatus, headers) {
  const response = await fetch(url, { headers });
  if (response.status !== expectedStatus) {
    throw new Error(`${url} returned ${response.status}; expected ${expectedStatus}.`);
  }
  await response.arrayBuffer();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactToken(value, token) {
  return value.split(token).join("[redacted]");
}

function cleanupSmokeFiles(repoRoot) {
  for (const relative of [
    smokeDb,
    `${smokeDb}-wal`,
    `${smokeDb}-shm`,
    smokeAuditLog
  ]) {
    fs.rmSync(path.resolve(repoRoot, relative), { force: true });
  }
}

function stopChild() {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill();
    setTimeout(resolve, 2_000).unref();
  });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
