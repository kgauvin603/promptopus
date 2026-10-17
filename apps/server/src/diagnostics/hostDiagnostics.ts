import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  HostDiagnosticCategory,
  HostDiagnosticCheck,
  HostDiagnosticCheckName,
  HostDiagnosticResult
} from "@promptopus/shared/protocol";
import type { HostConfig, HostRegistry } from "../config/hostRegistry.js";
import { resolveAgentCommand, resolveTmuxExecutable } from "../config/localCommands.js";
import { buildSshBaseArgs, buildSshTargetArgs, resolveSshExecutable } from "../sessions/adapters/SshTmuxCodexAdapter.js";
import { parseAgentCommand, shellQuote, type SupportedCli } from "../utils/safeNames.js";

const execFileAsync = promisify(execFile);
const SSH_CHECK_TIMEOUT_MS = 15_000;

interface ClassifiedDiagnosticFailure {
  category: HostDiagnosticCategory;
  message: string;
  remediation: string;
}

interface DiagnosticTarget {
  host: string;
  port: number;
  user?: string;
  keyId?: string;
}

export async function runHostDiagnostics(options: {
  hostRegistry: HostRegistry;
  hostId: string;
  cwd: string | undefined;
  sshBatchMode: boolean;
  localPathExtra?: string;
}): Promise<HostDiagnosticResult> {
  const host = options.hostRegistry.getEnabled(options.hostId);
  const requestedCwd = options.cwd ?? host.defaultCwd;
  const checks: HostDiagnosticCheck[] = [];
  let cwd: string;
  try {
    cwd = options.hostRegistry.assertAllowedCwd(host, requestedCwd);
    checks.push(passCheck("host-config", "Host ID and cwd are server-side allowlisted"));
  } catch (error) {
    cwd = safeRequestedCwd(requestedCwd);
    const configCheck = failCheck("host-config", cwdFailure(error, host.adapter));
    checks.push(configCheck);
    checks.push(skippedCheck("ssh-connect", configCheck.category, "Skipped SSH connection check because host configuration preflight failed.", configCheck.remediation));
    checks.push(...remoteSkippedChecks(configCheck));
    return {
      hostId: host.id,
      adapter: host.adapter,
      cwd,
      ok: false,
      checks
    };
  }

  if (host.adapter === "mock") {
    checks.push(skippedCheck("ssh-connect", "unknown", "Mock host; SSH checks skipped", "No SSH remediation is needed for the mock adapter."));
    return {
      hostId: host.id,
      adapter: host.adapter,
      cwd,
      ok: checks.every((check) => check.status !== "fail"),
      checks
    };
  }

  const cli = cliForAdapter(host.adapter);
  if (host.adapter === "local-tmux-codex" || host.adapter === "local-tmux-claude") {
    checks.push(skippedCheck("ssh-connect", "unknown", "Local Mac project target; SSH checks skipped.", "No SSH remediation is needed for local Mac project sessions."));
    checks.push(await runLocalPtyCheck());
    checks.push(runLocalTmuxCheck(options.localPathExtra));
    checks.push(runLocalAgentCheck(host.codexCommand, cli, options.localPathExtra));
    checks.push(runLocalCwdCheck(cwd));
    return {
      hostId: host.id,
      adapter: host.adapter,
      cwd,
      ok: checks.every((check) => check.status !== "fail"),
      checks
    };
  }

  if (host.ssh) checks.push(runStructuredKeyCheck(host));
  const connectCheck = await runSshCheck(host, options.sshBatchMode, "ssh-connect", "true", "SSH connection succeeded");
  checks.push(connectCheck);
  if (shouldSkipRemoteChecksAfterConnect(connectCheck)) {
    checks.push(...remoteSkippedChecks(connectCheck));
  } else {
    checks.push(await runSshCheck(host, options.sshBatchMode, "tmux", buildExecutableExistsCommand("tmux"), "tmux found and executable on remote PATH"));
    checks.push(await runSshCheck(host, options.sshBatchMode, "codex", buildAgentExistsCommand(host.codexCommand, cli), `${cli} executable found on remote`));
    checks.push(await runSshCheck(host, options.sshBatchMode, "cwd", `test -d ${shellQuote(cwd)}`, "cwd exists on remote"));
  }

  return {
    hostId: host.id,
    adapter: host.adapter,
    cwd,
    ok: checks.every((check) => check.status !== "fail"),
    checks
  };
}

function runLocalTmuxCheck(localPathExtra = ""): HostDiagnosticCheck {
  const tmux = resolveTmuxExecutable(localPathExtra);
  if (tmux) return passCheck("tmux", `tmux found locally: ${tmux}`);
  return failCheck("tmux", {
    category: "local-tmux-missing",
    message: "tmux is required on this Mac for local project sessions. Install it with: brew install tmux",
    remediation: "Run brew install tmux, then restart codex-mux. Verify with command -v tmux and tmux -V. If tmux is installed in a custom directory, set CODEX_MUX_LOCAL_PATH_EXTRA."
  });
}

async function runLocalPtyCheck(): Promise<HostDiagnosticCheck> {
  try {
    await import("node-pty");
    return passCheck("pty", "node-pty is available for local interactive sessions");
  } catch {
    return failCheck("pty", {
      category: "local-pty-unavailable",
      message: "node-pty is not available; local interactive sessions cannot start.",
      remediation: "Run npm rebuild node-pty. On macOS, install command line tools first with xcode-select --install."
    });
  }
}

function runLocalAgentCheck(command: string, cli: SupportedCli, localPathExtra = ""): HostDiagnosticCheck {
  const resolved = resolveAgentCommand(command, cli, localPathExtra);
  if (resolved) return passCheck("codex", `${cli} executable found locally: ${resolved.executable}`);
  const [executable] = parseAgentCommand(command, cli);
  return failCheck("codex", {
    category: cli === "claude" ? "local-claude-missing" : "local-codex-missing",
    message: `${executable} is not installed or not on the safe local PATH used by Promptopus.`,
    remediation: `Install and authenticate ${cli === "claude" ? "Claude Code" : "Codex CLI"} locally, then retry. If it is installed in a custom directory, set CODEX_MUX_LOCAL_PATH_EXTRA. Promptopus does not store provider credentials.`
  });
}

function runLocalCwdCheck(cwd: string): HostDiagnosticCheck {
  try {
    const stats = fs.lstatSync(cwd);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      return failCheck("cwd", {
        category: "local-cwd-not-directory",
        message: "The selected local CWD exists but is not a usable directory.",
        remediation: "Choose an allowlisted local project directory that exists on this Mac."
      });
    }
    return passCheck("cwd", "cwd exists locally");
  } catch (error) {
    return failCheck("cwd", {
      category: "local-cwd-missing",
      message: safeDiagnosticMessageFromError(error),
      remediation: "Choose an allowlisted local project directory that exists on this Mac."
    });
  }
}

function runStructuredKeyCheck(host: HostConfig): HostDiagnosticCheck {
  try {
    const keyPath = host.ssh?.resolvedIdentityKeyPath;
    if (!keyPath) throw new Error("Structured host is missing its resolved SSH key");
    const stats = fs.lstatSync(keyPath);
    if (stats.isSymbolicLink()) throw new Error("Configured SSH key must not be a symlink");
    if (!stats.isFile()) throw new Error("Configured SSH key must be a regular file");
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) !== 0) throw new Error(`Configured SSH key permissions must not allow group/other access; found 0${mode.toString(8)}`);
    return passCheck("key", "SSH key exists with private permissions");
  } catch (error) {
    return failCheck("key", {
      category: "key-permission",
      message: safeDiagnosticMessageFromError(error),
      remediation: "Confirm the saved key exists, is a regular file, is not a symlink, and is readable only by the local owner."
    });
  }
}

async function runSshCheck(
  host: HostConfig,
  sshBatchMode: boolean,
  name: HostDiagnosticCheckName,
  remoteCommand: string,
  successMessage: string
): Promise<HostDiagnosticCheck> {
  try {
    const args = buildSshBaseArgs({ allocateTty: false, sshBatchMode });
    args.push(...buildSshTargetArgs(host), remoteCommand);
    await execFileAsync(resolveSshExecutable(), args, {
      timeout: SSH_CHECK_TIMEOUT_MS,
      maxBuffer: 16 * 1024
    });
    return passCheck(name, successMessage);
  } catch (error) {
    return failCheck(name, classifySshDiagnosticError(error, {
      checkName: name,
      target: diagnosticTarget(host)
    }));
  }
}

function buildAgentExistsCommand(command: string, cli: SupportedCli): string {
  const [executable] = parseAgentCommand(command, cli);
  if (!executable) throw new Error(`${cli} executable is required`);
  return buildExecutableExistsCommand(executable);
}

function buildExecutableExistsCommand(executable: string): string {
  if (executable.startsWith("/")) return `test -x ${shellQuote(executable)}`;
  return `resolved=$(command -v ${shellQuote(executable)} 2>/dev/null) && test -n "$resolved" && test -x "$resolved"`;
}

export function shouldSkipRemoteChecksAfterConnect(check: HostDiagnosticCheck): boolean {
  return check.name === "ssh-connect" && check.status === "fail" && [
    "network-timeout",
    "connection-refused",
    "host-key-verification",
    "auth-failed",
    "key-permission",
    "ssh-binary-missing"
  ].includes(check.category);
}

export function classifySshDiagnosticError(error: unknown, context: {
  checkName: HostDiagnosticCheckName;
  target: DiagnosticTarget;
}): ClassifiedDiagnosticFailure {
  const candidate = error as Partial<Error> & {
    stderr?: unknown;
    stdout?: unknown;
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  const raw = rawDiagnosticMessage(error);
  const sanitized = sanitizeDiagnosticMessage(raw);

  if (candidate.code === "ENOENT") {
    return {
      category: "ssh-binary-missing",
      message: "Local ssh executable was not found.",
      remediation: "Install OpenSSH or ensure ssh is available on the backend PATH."
    };
  }

  if (candidate.code === "EACCES") {
    return {
      category: "ssh-binary-missing",
      message: "Local ssh executable could not be launched due to permissions.",
      remediation: "Repair local OpenSSH permissions or install a working ssh executable."
    };
  }

  if (candidate.killed === true || candidate.signal === "SIGTERM") {
    return networkTimeoutFailure(context.target);
  }

  if (/operation timed out|connection timed out|connect to host .* timed out|no route to host|network is unreachable/i.test(raw)) {
    return networkTimeoutFailure(context.target);
  }

  if (/connection refused/i.test(raw)) {
    return {
      category: "connection-refused",
      message: `SSH reached ${context.target.host}:${context.target.port}, but the port refused the connection.`,
      remediation: "Confirm the instance is running, sshd is listening, and OCI security rules allow the configured SSH port."
    };
  }

  if (/host key verification failed|remote host identification has changed|no .* host key is known|offending .*key/i.test(raw)) {
    return {
      category: "host-key-verification",
      message: "SSH host key verification failed.",
      remediation: "Verify the host identity from a trusted source, then update the local known_hosts entry. Do not disable host key checking."
    };
  }

  if (/unprotected private key file|permissions .* are too open|bad permissions|load key .*permission denied|identity file .* not accessible/i.test(raw)) {
    return {
      category: "key-permission",
      message: sanitized,
      remediation: "Fix the saved SSH key file permissions so only the local owner can read it, then retry the host test."
    };
  }

  if (/permission denied|authentication failed|too many authentication failures|publickey/i.test(raw)) {
    return {
      category: "auth-failed",
      message: "SSH authentication failed for the saved user and key.",
      remediation: `Confirm the OCI instance has the matching public key for ${context.target.user ?? "the configured user"} and that the saved key id ${context.target.keyId ?? "or SSH alias"} is correct.`
    };
  }

  const exitCode = typeof candidate.code === "number" ? candidate.code : undefined;
  if (exitCode !== undefined && exitCode !== 255) {
    if (context.checkName === "tmux") {
      return {
        category: "remote-tmux-missing",
        message: "SSH connected, but tmux is not installed or not on PATH on the remote host.",
        remediation: "Install tmux on the remote host with dnf, yum, or apt, or make the tmux executable available on the login shell PATH."
      };
    }
    if (context.checkName === "codex") {
      const cli = context.target.host.includes("claude") ? "claude" : "codex";
      return {
        category: cli === "claude" ? "remote-claude-missing" : "remote-codex-missing",
        message: `SSH connected, but ${cli === "claude" ? "Claude Code" : "Codex CLI"} is not installed or not on PATH on the remote host.`,
        remediation: `Install and authenticate ${cli === "claude" ? "Claude Code" : "Codex CLI"} on the remote host, or update the saved command to an absolute executable path. Promptopus does not store provider credentials.`
      };
    }
    if (context.checkName === "cwd") {
      return {
        category: "remote-cwd-missing",
        message: "Remote cwd does not exist on the remote host.",
        remediation: "The CWD must be a remote Linux path such as /home/opc or /home/opc/projects, not a Mac path like /Users/name/Projects. Create the directory remotely or update the saved host cwd."
      };
    }
  }

  return {
    category: "unknown",
    message: sanitized,
    remediation: "Review the sanitized SSH diagnostic message and retry from Terminal with the manual command shown in the UI."
  };
}

function cliForAdapter(adapter: HostConfig["adapter"]): SupportedCli {
  return adapter === "local-tmux-claude" || adapter === "ssh-tmux-claude" ? "claude" : "codex";
}

function passCheck(name: HostDiagnosticCheckName, message: string): HostDiagnosticCheck {
  return {
    name,
    ok: true,
    status: "pass",
    category: "unknown",
    message,
    remediation: "No action required."
  };
}

function failCheck(name: HostDiagnosticCheckName, failure: ClassifiedDiagnosticFailure): HostDiagnosticCheck {
  return {
    name,
    ok: false,
    status: "fail",
    category: failure.category,
    message: failure.message,
    remediation: failure.remediation
  };
}

function skippedCheck(
  name: HostDiagnosticCheckName,
  category: HostDiagnosticCategory,
  message: string,
  remediation: string
): HostDiagnosticCheck {
  return {
    name,
    ok: true,
    status: "skipped",
    category,
    message,
    remediation
  };
}

function remoteSkippedChecks(connectCheck: HostDiagnosticCheck): HostDiagnosticCheck[] {
  const reason = connectCheck.name === "ssh-connect" ? "SSH connection preflight failed" : "host configuration preflight failed";
  return (["tmux", "codex", "cwd"] as const).map((name) => skippedCheck(
    name,
    connectCheck.category,
    `Skipped ${name} check because ${reason}.`,
    connectCheck.remediation
  ));
}

function networkTimeoutFailure(target: DiagnosticTarget): ClassifiedDiagnosticFailure {
  const message = `The Mac cannot reach ${target.host}:${target.port}. Check OCI public IP, security list or NSG ingress rule, route table, internet gateway, instance state, and local network/VPN.`;
  return {
    category: "network-timeout",
    message,
    remediation: message
  };
}

function cwdFailure(error: unknown, adapter: HostConfig["adapter"]): ClassifiedDiagnosticFailure {
  const details = safeDiagnosticMessageFromError(error);
  if (adapter === "local-tmux-codex") {
    return {
      category: "local-cwd-not-allowlisted",
      message: "Local project CWD is invalid or outside the server-side allowlist.",
      remediation: `Choose an allowlisted local macOS project path. ${details}`
    };
  }
  return {
    category: "remote-cwd-missing",
    message: "Remote cwd is invalid or outside the server-side allowlist.",
    remediation: `The CWD must be a remote Linux path such as /home/opc or /home/opc/projects, not a Mac path like /Users/name/Projects. Choose an allowlisted remote cwd. ${details}`
  };
}

function safeRequestedCwd(cwd: string): string {
  return cwd
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200) || "/";
}

function diagnosticTarget(host: HostConfig): DiagnosticTarget {
  if (host.ssh) {
    return {
      host: host.ssh.host,
      port: host.ssh.port,
      user: host.ssh.user,
      keyId: host.ssh.identityKeyId
    };
  }
  return {
    host: host.sshAlias ?? host.id,
    port: 22
  };
}

function safeDiagnosticMessageFromError(error: unknown): string {
  return sanitizeDiagnosticMessage(rawDiagnosticMessage(error));
}

function rawDiagnosticMessage(error: unknown): string {
  const candidate = error as Partial<Error> & {
    stderr?: unknown;
    stdout?: unknown;
  };
  return typeof candidate.stderr === "string" && candidate.stderr.trim().length > 0
    ? candidate.stderr
    : typeof candidate.stdout === "string" && candidate.stdout.trim().length > 0
      ? candidate.stdout
    : error instanceof Error
      ? error.message
      : String(error);
}

function sanitizeDiagnosticMessage(value: string): string {
  return value
    .replace(/(?:\/[^\s'"`]+)*\/\.local\/ssh-keys\/[^\s'"`]+/g, "<managed-ssh-key>")
    .replace(/(?:\/[^\s'"`]+)*\/\.ssh\/[^\s'"`]+/g, "<ssh-user-file>")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400) || "Remote check failed";
}
