import path from "node:path";

const SAFE_SSH_ALIAS = /^(?!-)[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_SLUG = /^(?!-)[a-z0-9][a-z0-9_.-]{0,63}$/;
const SAFE_HOSTNAME = /^(?!-)(?!.*--$)(?!.*\.\.)(?!.*-$)[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const SAFE_UNIX_USER = /^(?!-)[A-Za-z_][A-Za-z0-9_-]{0,31}$/;
const SAFE_UPLOAD_FILENAME = /^[A-Za-z0-9_. -]{1,160}$/;
const SAFE_COMMAND_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/;
const SAFE_REMOTE_PATH = /^\/[A-Za-z0-9_./:@%+=,-]*$/;
const SAFE_LOCAL_PATH = /^\/[A-Za-z0-9_./:@%+=, -]*$/;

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

export function assertSafeSlug(value: string, label = "id"): void {
  if (!SAFE_SLUG.test(value)) {
    throw new Error(`Unsafe ${label}: ${value}`);
  }
}

export function assertSafeHostAddress(host: string): void {
  if (host.length === 0) throw new Error("SSH host must not be empty");
  if (/[\s\u0000-\u001f\u007f'"`$;&|<>()[\]{}\\]/.test(host)) {
    throw new Error("SSH host contains unsafe characters");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    throw new Error("SSH host must be a hostname or IP address, not a URL");
  }
  if (host.startsWith("-") || host.endsWith("-") || host.includes("..")) {
    throw new Error("SSH host is not a safe hostname or IP address");
  }
  if (!SAFE_HOSTNAME.test(host)) {
    throw new Error("SSH host is not a safe hostname or IP address");
  }
}

export function assertSafeUnixUser(user: string): void {
  if (!SAFE_UNIX_USER.test(user)) {
    throw new Error(`Unsafe SSH username: ${user}`);
  }
}

export function assertSafeUploadFilename(filename: string): void {
  if (filename.length === 0) return;
  if (!SAFE_UPLOAD_FILENAME.test(filename) || filename.includes("..")) {
    throw new Error("Uploaded filename contains unsafe characters");
  }
}

export type SupportedCli = "codex" | "claude";

export function parseAgentCommand(command: string, cli: SupportedCli): string[] {
  const argv = command.trim().split(/\s+/).filter((part) => part.length > 0);
  if (argv.length === 0) throw new Error(`${cli} command must not be empty`);

  for (const token of argv) {
    if (!SAFE_COMMAND_TOKEN.test(token)) {
      throw new Error(cli === "codex" ? `Unsafe codexCommand token: ${token}` : `Unsafe ${cli} command token: ${token}`);
    }
  }

  const executable = argv[0];
  if (!executable) throw new Error(`${cli} command executable is required`);
  if (executable.startsWith("-")) throw new Error(`${cli} command executable must not start with '-'`);
  if (executable.includes("/") && !executable.startsWith("/")) {
    throw new Error(`${cli} command executable must be a simple name or an absolute path`);
  }
  if (path.posix.basename(executable) !== cli) {
    throw new Error(`${cli} command executable must be ${cli}`);
  }

  return argv;
}

export function parseCodexCommand(command: string): string[] {
  return parseAgentCommand(command, "codex");
}

export function parseClaudeCommand(command: string): string[] {
  return parseAgentCommand(command, "claude");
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

export function normalizeLocalPath(localPath: string): string {
  if (localPath.length === 0) {
    throw new Error("Local cwd must not be empty");
  }
  if (/[\u0000-\u001f\u007f]/.test(localPath)) {
    throw new Error("Local cwd must not contain control characters");
  }
  if (localPath.startsWith("~")) {
    throw new Error("Local cwd must be an absolute path, not a home-expansion path");
  }
  if (!localPath.startsWith("/")) {
    throw new Error("Local cwd must be an absolute path");
  }
  if (!SAFE_LOCAL_PATH.test(localPath)) {
    throw new Error("Local cwd contains unsupported characters; use absolute project paths with ordinary path characters");
  }
  const normalized = path.resolve(localPath);
  if (normalized === path.parse(normalized).root) {
    throw new Error("Local cwd allowlist must not include filesystem root");
  }
  return normalized;
}

export function isLocalPathAllowed(cwd: string, allowedPrefixes: string[]): boolean {
  const normalizedCwd = normalizeLocalPath(cwd);
  return allowedPrefixes.some((prefix) => {
    const normalizedPrefix = normalizeLocalPath(prefix);
    return normalizedCwd === normalizedPrefix || normalizedCwd.startsWith(`${normalizedPrefix.replace(/\/$/, "")}/`);
  });
}

export function isLocalPathUnderRoots(localPath: string, roots: string[]): boolean {
  const normalizedPath = normalizeLocalPath(localPath);
  return roots.some((root) => {
    const normalizedRoot = normalizeLocalPath(root);
    return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot.replace(/\/$/, "")}/`);
  });
}
