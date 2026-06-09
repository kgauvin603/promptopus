import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HostConfig, HostRegistry } from "../config/hostRegistry.js";
import { buildSshBaseArgs } from "../sessions/adapters/SshTmuxCodexAdapter.js";
import { assertSafeSshAlias, parseCodexCommand, shellQuote } from "../utils/safeNames.js";

const execFileAsync = promisify(execFile);
const SSH_CHECK_TIMEOUT_MS = 15_000;

export interface HostDiagnosticCheck {
  name: "host-config" | "ssh-connect" | "tmux" | "codex" | "cwd";
  ok: boolean;
  message: string;
}

export interface HostDiagnosticResult {
  hostId: string;
  adapter: HostConfig["adapter"];
  cwd: string;
  ok: boolean;
  checks: HostDiagnosticCheck[];
}

export async function runHostDiagnostics(options: {
  hostRegistry: HostRegistry;
  hostId: string;
  cwd: string | undefined;
  sshBatchMode: boolean;
}): Promise<HostDiagnosticResult> {
  const host = options.hostRegistry.getEnabled(options.hostId);
  const cwd = options.hostRegistry.assertAllowedCwd(host, options.cwd ?? host.defaultCwd);
  const checks: HostDiagnosticCheck[] = [
    {
      name: "host-config",
      ok: true,
      message: "Host ID and cwd are server-side allowlisted"
    }
  ];

  if (host.adapter === "mock") {
    checks.push({
      name: "ssh-connect",
      ok: true,
      message: "Mock host; SSH checks skipped"
    });
    return {
      hostId: host.id,
      adapter: host.adapter,
      cwd,
      ok: checks.every((check) => check.ok),
      checks
    };
  }

  checks.push(await runSshCheck(host, options.sshBatchMode, "ssh-connect", "true", "SSH alias connected"));
  checks.push(await runSshCheck(host, options.sshBatchMode, "tmux", "command -v tmux >/dev/null", "tmux found on remote PATH"));
  checks.push(await runSshCheck(host, options.sshBatchMode, "codex", buildCodexExistsCommand(host.codexCommand), "codex executable found on remote"));
  checks.push(await runSshCheck(host, options.sshBatchMode, "cwd", `test -d ${shellQuote(cwd)}`, "cwd exists on remote"));

  return {
    hostId: host.id,
    adapter: host.adapter,
    cwd,
    ok: checks.every((check) => check.ok),
    checks
  };
}

async function runSshCheck(
  host: HostConfig,
  sshBatchMode: boolean,
  name: HostDiagnosticCheck["name"],
  remoteCommand: string,
  successMessage: string
): Promise<HostDiagnosticCheck> {
  try {
    assertSafeSshAlias(host.sshAlias);
    const args = buildSshBaseArgs({ allocateTty: false, sshBatchMode });
    args.push(host.sshAlias, remoteCommand);
    await execFileAsync("ssh", args, {
      timeout: SSH_CHECK_TIMEOUT_MS,
      maxBuffer: 16 * 1024
    });
    return { name, ok: true, message: successMessage };
  } catch (error) {
    return { name, ok: false, message: safeDiagnosticError(error) };
  }
}

function buildCodexExistsCommand(codexCommand: string): string {
  const [executable] = parseCodexCommand(codexCommand);
  if (!executable) throw new Error("codexCommand executable is required");
  if (executable.startsWith("/")) return `test -x ${shellQuote(executable)}`;
  return `command -v ${shellQuote(executable)} >/dev/null`;
}

function safeDiagnosticError(error: unknown): string {
  const candidate = error as Partial<Error> & {
    stderr?: unknown;
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  if (candidate.killed === true || candidate.signal === "SIGTERM") {
    return `Timed out after ${SSH_CHECK_TIMEOUT_MS / 1000}s`;
  }

  const raw = typeof candidate.stderr === "string" && candidate.stderr.trim().length > 0
    ? candidate.stderr
    : error instanceof Error
      ? error.message
      : String(error);
  return sanitizeDiagnosticMessage(raw);
}

function sanitizeDiagnosticMessage(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400) || "Remote check failed";
}
