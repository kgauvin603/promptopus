import path from "node:path";

const SAFE_SSH_ALIAS = /^(?!-)[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_COMMAND_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/;
const SAFE_REMOTE_PATH = /^\/[A-Za-z0-9_./:@%+=,-]*$/;

export function sanitizeId(input: string, fallback = "session"): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function sanitizeTmuxName(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : "codex";
}

export function assertSafeSshAlias(alias: string): void {
  if (!SAFE_SSH_ALIAS.test(alias)) {
    throw new Error(`Unsafe ssh alias: ${alias}`);
  }
}

export function parseCodexCommand(command: string): string[] {
  const argv = command.trim().split(/\s+/).filter((part) => part.length > 0);
  if (argv.length === 0) throw new Error("codexCommand must not be empty");

  for (const token of argv) {
    if (!SAFE_COMMAND_TOKEN.test(token)) {
      throw new Error(`Unsafe codexCommand token: ${token}`);
    }
  }

  const executable = argv[0];
  if (!executable) throw new Error("codexCommand executable is required");
  if (executable.startsWith("-")) throw new Error("codexCommand executable must not start with '-'");
  if (executable.includes("/") && !executable.startsWith("/")) {
    throw new Error("codexCommand executable must be a simple name or an absolute path");
  }
  if (path.posix.basename(executable) !== "codex") {
    throw new Error("codexCommand executable must be codex");
  }

  return argv;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function normalizeRemotePath(remotePath: string): string {
  if (remotePath.length === 0) {
    throw new Error("Remote cwd must not be empty");
  }
  if (/[\u0000-\u001f\u007f]/.test(remotePath)) {
    throw new Error("Remote cwd must not contain control characters");
  }
  if (remotePath.startsWith("~")) {
    throw new Error("Remote cwd must be an absolute POSIX path, not a home-expansion path");
  }
  if (!remotePath.startsWith("/")) {
    throw new Error("Remote cwd must be an absolute POSIX path");
  }
  if (!SAFE_REMOTE_PATH.test(remotePath)) {
    throw new Error("Remote cwd contains unsupported characters; use absolute POSIX paths with letters, digits, '.', '_', '-', '/', ':', '@', '%', '+', '=', or ','");
  }
  const normalized = path.posix.normalize(remotePath);
  if (!normalized.startsWith("/")) {
    throw new Error("Remote cwd normalization escaped absolute path");
  }
  return normalized;
}

export function isPathAllowed(cwd: string, allowedPrefixes: string[]): boolean {
  const normalizedCwd = normalizeRemotePath(cwd);
  return allowedPrefixes.some((prefix) => {
    const normalizedPrefix = normalizeRemotePath(prefix);
    return normalizedCwd === normalizedPrefix || normalizedCwd.startsWith(`${normalizedPrefix.replace(/\/$/, "")}/`);
  });
}
