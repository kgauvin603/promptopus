import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

export const SSH_PRIVATE_KEY_MAX_BYTES = 128 * 1024;

export function findRepoRoot(start = process.cwd()) {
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
    if (parent === current) return path.resolve(start);
    current = parent;
  }
}

export function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      values.set(key, true);
      continue;
    }
    index += 1;
    const existing = values.get(key);
    if (existing === undefined) values.set(key, next);
    else if (Array.isArray(existing)) existing.push(next);
    else values.set(key, [existing, next]);
  }
  return values;
}

export function requireString(args, name) {
  const value = args.get(name);
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing required --${name}`);
  }
  return value.trim();
}

export function optionalString(args, name, fallback = undefined) {
  const value = args.get(name);
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new Error(`--${name} requires a value`);
  return value.trim();
}

export function repeatedStrings(args, name) {
  const value = args.get(name);
  if (value === undefined) return [];
  if (typeof value === "string") return [value.trim()].filter(Boolean);
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return [];
}

export function readJsonFile(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  const stats = fs.lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) throw new Error(`Refusing to read unsafe file: ${filePath}`);
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function writePrivateJson(filePath, value) {
  ensureDirectory(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

export function ensureDirectory(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = fs.lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error(`Refusing to use unsafe directory: ${dir}`);
}

export function ensurePrivateDirectory(dir) {
  ensureDirectory(dir);
  fs.chmodSync(dir, 0o700);
}

export function sanitizeId(input, fallback = "id") {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function assertSafeSlug(value, label = "id") {
  if (!/^(?!-)[a-z0-9][a-z0-9_.-]{0,63}$/.test(value)) throw new Error(`Unsafe ${label}: ${value}`);
}

export function assertSafeHostAddress(host) {
  if (!/^(?!-)(?!.*\.\.)(?!.*-$)[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host)) {
    throw new Error(`Unsafe SSH host: ${host}`);
  }
}

export function assertSafeUnixUser(user) {
  if (!/^(?!-)[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(user)) throw new Error(`Unsafe SSH username: ${user}`);
}

export function normalizeRemotePath(remotePath) {
  if (remotePath.length === 0) throw new Error("Remote cwd must not be empty");
  if (/[\u0000-\u001f\u007f]/.test(remotePath)) throw new Error("Remote cwd must not contain control characters");
  if (remotePath.startsWith("~") || !remotePath.startsWith("/")) throw new Error("Remote cwd must be an absolute POSIX path");
  if (!/^\/[A-Za-z0-9_./:@%+=,-]*$/.test(remotePath)) throw new Error(`Unsafe remote cwd: ${remotePath}`);
  return path.posix.normalize(remotePath);
}

export function assertAllowedCwds(defaultCwd, allowedCwds) {
  const normalizedDefault = normalizeRemotePath(defaultCwd);
  const normalizedAllowed = allowedCwds.map((cwd) => normalizeRemotePath(cwd));
  if (normalizedAllowed.length === 0) throw new Error("At least one --allowed-cwd is required");
  const allowed = normalizedAllowed.some((prefix) => {
    const cleanPrefix = prefix.replace(/\/$/, "");
    return normalizedDefault === prefix || normalizedDefault.startsWith(`${cleanPrefix}/`);
  });
  if (!allowed) throw new Error("default cwd must be inside allowed cwd list");
  return { defaultCwd: normalizedDefault, allowedCwds: normalizedAllowed };
}

export function defaultLocalProjectRoots() {
  const root = path.join(os.homedir(), "Projects");
  return fs.existsSync(root) ? [root] : [];
}

export function parseLocalProjectRoots(value = process.env.CODEX_MUX_LOCAL_PROJECT_ROOTS) {
  if (value === undefined || value.trim() === "") return defaultLocalProjectRoots();
  return value.split(":").map((entry) => path.resolve(entry.trim())).filter(Boolean);
}

export function normalizeLocalPath(localPath) {
  if (localPath.length === 0) throw new Error("Local path must not be empty");
  if (/[\u0000-\u001f\u007f]/.test(localPath)) throw new Error("Local path must not contain control characters");
  if (localPath.startsWith("~") || !localPath.startsWith("/")) throw new Error("Local path must be absolute");
  if (!/^\/[A-Za-z0-9_./:@%+=, -]*$/.test(localPath)) throw new Error(`Unsafe local path: ${localPath}`);
  const normalized = path.resolve(localPath);
  if (normalized === path.parse(normalized).root) throw new Error("Local project root must not be filesystem root");
  return normalized;
}

export function assertLocalPathUnderRoots(localPath, roots) {
  const normalizedPath = normalizeLocalPath(localPath);
  const normalizedRoots = roots.map((root) => normalizeLocalPath(root));
  const allowed = normalizedRoots.some((root) => normalizedPath === root || normalizedPath.startsWith(`${root.replace(/\/$/, "")}/`));
  if (!allowed) throw new Error(`Local path is outside CODEX_MUX_LOCAL_PROJECT_ROOTS: ${normalizedPath}`);
  return normalizedPath;
}

export function assertSafeCodexCommand(command) {
  const argv = command.trim().split(/\s+/).filter(Boolean);
  if (argv.length === 0) throw new Error("codex command is required");
  for (const token of argv) {
    if (!/^[A-Za-z0-9_./:@%+=,-]+$/.test(token)) throw new Error(`Unsafe codex command token: ${token}`);
  }
  const executable = argv[0];
  if (executable.startsWith("-")) throw new Error("codex executable must not start with '-'");
  if (executable.includes("/") && !executable.startsWith("/")) throw new Error("codex executable must be a simple name or absolute path");
  if (path.posix.basename(executable) !== "codex") throw new Error("codex executable must be codex");
  return command.trim();
}

export function nextKeyId(keys, label, sourceFile, requestedId = undefined) {
  if (requestedId !== undefined) {
    const id = sanitizeId(requestedId, "");
    assertSafeSlug(id, "SSH key id");
    if (keys.some((key) => key.id === id)) throw new Error(`SSH key id already exists: ${id}`);
    return id;
  }

  const base = sanitizeId(label, "ssh-key").slice(0, 42);
  if (!keys.some((key) => key.id === base)) return base;

  const filenameStem = path.basename(sourceFile).replace(/\.[A-Za-z0-9]+$/, "");
  const preferred = sanitizeId(filenameStem, "");
  if (preferred && !keys.some((key) => key.id === preferred)) return preferred;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = `${base}-${randomBytes(3).toString("hex")}`.slice(0, 63);
    if (!keys.some((key) => key.id === id)) return id;
  }
  throw new Error("Unable to generate unique SSH key id");
}

export function readPrivateKeyFile(filePath) {
  const expanded = filePath.startsWith("~/")
    ? path.join(process.env.HOME ?? "", filePath.slice(2))
    : filePath;
  const resolved = path.resolve(expanded);
  const stats = fs.lstatSync(resolved);
  if (stats.isSymbolicLink() || !stats.isFile()) throw new Error(`Refusing to import unsafe key file: ${resolved}`);
  if (stats.size <= 0) throw new Error("SSH private key file is empty");
  if (stats.size > SSH_PRIVATE_KEY_MAX_BYTES) throw new Error(`SSH private key exceeds ${SSH_PRIVATE_KEY_MAX_BYTES} bytes`);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(resolved, flags);
  try {
    const buffer = fs.readFileSync(fd);
    const head = buffer.toString("utf8", 0, Math.min(buffer.length, 4096));
    if (head.includes("\u0000")) throw new Error("SSH private key contains null bytes");
    if (!head.includes("PRIVATE KEY")) throw new Error("File does not look like an SSH private key");
    return { resolved, buffer };
  } finally {
    fs.closeSync(fd);
  }
}

export function computeFingerprint(keyPath) {
  const publicKey = spawnSync("ssh-keygen", ["-y", "-P", "", "-f", keyPath], {
    encoding: "utf8",
    input: "",
    timeout: 3000,
    maxBuffer: 64 * 1024
  });
  if (publicKey.status !== 0 || !publicKey.stdout.trim()) return null;
  const fingerprint = spawnSync("ssh-keygen", ["-lf", "-"], {
    encoding: "utf8",
    input: publicKey.stdout,
    timeout: 3000,
    maxBuffer: 64 * 1024
  });
  if (fingerprint.status !== 0 || !fingerprint.stdout.trim()) return null;
  return fingerprint.stdout.trim().split(/\s+/)[1] ?? null;
}

export function defaultPaths(root) {
  return {
    hostsFile: path.join(root, "config", "hosts.local.json"),
    hostsExample: path.join(root, "config", "hosts.example.json"),
    keysFile: path.join(root, "config", "ssh-keys.local.json"),
    keysExample: path.join(root, "config", "ssh-keys.example.json"),
    managedKeysDir: path.join(root, ".local", "ssh-keys")
  };
}
