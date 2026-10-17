import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AdapterKind, HostSummary } from "@promptopus/shared/protocol";
import {
  assertSafeHostAddress,
  assertSafeSlug,
  assertSafeSshAlias,
  assertSafeUnixUser,
  isLocalPathAllowed,
  isPathAllowed,
  normalizeLocalPath,
  normalizeRemotePath,
  parseAgentCommand
} from "../utils/safeNames.js";
import type { SshKeyRegistry } from "./sshKeyRegistry.js";

const AppServerOptionsSchema = z.object({
  initialPrompt: z.string().min(1).max(20_000).default("Reply with one short sentence confirming the Codex app-server adapter is connected. Do not run commands."),
  approvalPolicy: z.enum(["untrusted", "on-request", "on-failure"]).default("untrusted"),
  sandbox: z.enum(["read-only", "workspace-write"]).default("read-only"),
  model: z.string().min(1).optional()
}).default({});

const StructuredSshSchema = z.object({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().min(1).max(32),
  identityKeyId: z.string().min(1).max(64),
  resolvedIdentityKeyPath: z.string().optional()
});

const HostSchema = z.object({
  id: z.string().regex(/^(?!-)[a-z0-9][a-z0-9_.-]{0,63}$/),
  label: z.string().min(1),
  sshAlias: z.string().min(1).optional(),
  ssh: StructuredSshSchema.optional(),
  defaultCwd: z.string().min(1),
  allowedCwds: z.array(z.string().min(1)).min(1),
  codexCommand: z.string().min(1).default("codex"),
  enabled: z.boolean().default(true),
  adapter: z.enum(["mock", "ssh-tmux-codex", "local-tmux-codex", "ssh-tmux-claude", "local-tmux-claude", "local-pty", "codex-app-server"]).default("ssh-tmux-codex"),
  tmuxPrefix: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "tmuxPrefix may contain only letters, digits, underscores, and hyphens").optional(),
  appServer: AppServerOptionsSchema
}).superRefine((host, ctx) => {
  if (host.adapter === "mock" || isLocalTmuxAdapter(host.adapter)) return;
  const hasAlias = typeof host.sshAlias === "string" && host.sshAlias.length > 0;
  const hasStructured = host.ssh !== undefined;
  if (hasAlias === hasStructured) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["ssh"],
      message: "Non-mock hosts must define exactly one of sshAlias or structured ssh"
    });
  }
});

const HostsFileSchema = z.object({
  hosts: z.array(HostSchema).min(1)
});

export type HostConfig = z.infer<typeof HostSchema> & { adapter: AdapterKind };

export interface HostRegistryOptions {
  enableAppServer: boolean;
  enableMockHost?: boolean;
  sshKeyRegistry?: SshKeyRegistry;
  localProjectRoots?: string[];
}

export interface HostMutationInput {
  id: string;
  label: string;
  adapter: AdapterKind;
  enabled: boolean;
  defaultCwd: string;
  allowedCwds: string[];
  codexCommand?: string;
  tmuxPrefix?: string;
  sshAlias?: string;
  ssh?: {
    host: string;
    port: number;
    user: string;
    identityKeyId: string;
  };
}

export class HostRegistry {
  private readonly byId = new Map<string, HostConfig>();

  private constructor(
    private readonly repoRoot: string,
    private readonly hostsFile: string,
    hosts: HostConfig[],
    private readonly options: HostRegistryOptions
  ) {
    for (const host of hosts) {
      const normalizedHost = this.normalizeAndValidate(host);
      if (this.byId.has(normalizedHost.id)) throw new Error(`Duplicate host id: ${normalizedHost.id}`);
      this.byId.set(host.id, normalizedHost);
    }
  }

  static load(hostsFile: string, repoRoot: string): HostRegistry {
    return HostRegistry.loadWithOptions(hostsFile, repoRoot, { enableAppServer: false });
  }

  static loadWithOptions(hostsFile: string, repoRoot: string, options: HostRegistryOptions): HostRegistry {
    const resolved = path.resolve(repoRoot, hostsFile);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Hosts file not found: ${resolved}. Run npm run init:local.`);
    }
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
    } catch (error) {
      throw new Error(`Invalid hosts file JSON at ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const result = HostsFileSchema.safeParse(data);
    if (!result.success) {
      throw new Error(formatHostsFileError(resolved, result.error));
    }

    const parsed = result.data;
    return new HostRegistry(repoRoot, hostsFile, parsed.hosts as HostConfig[], options);
  }

  list(): HostSummary[] {
    return [...this.byId.values()]
      .filter((host) => this.isVisibleHost(host))
      .map((host) => this.toSummary(host));
  }

  listConfigs(): HostConfig[] {
    return [...this.byId.values()]
      .filter((host) => this.isVisibleHost(host))
      .map((host) => this.stripResolvedKeyPath(host));
  }

  getEnabled(id: string): HostConfig {
    const host = this.byId.get(id);
    if (!host) throw new Error(`Unknown host id: ${id}`);
    if (!this.isVisibleHost(host)) throw new Error(`Host is disabled: ${id}`);
    if (!host.enabled) throw new Error(`Host is disabled: ${id}`);
    return host;
  }

  assertAllowedCwd(host: HostConfig, cwd: string): string {
    if (isLocalTmuxAdapter(host.adapter)) {
      const normalized = normalizeLocalPath(cwd);
      if (!isLocalPathAllowed(normalized, host.allowedCwds)) {
        throw new Error(`cwd is outside allowlist for ${host.id}: ${normalized}`);
      }
      return normalized;
    }
    const normalized = normalizeRemotePath(cwd);
    if (!isPathAllowed(normalized, host.allowedCwds)) {
      throw new Error(`cwd is outside allowlist for ${host.id}: ${normalized}`);
    }
    return normalized;
  }

  upsert(input: HostMutationInput): HostSummary {
    const result = HostSchema.safeParse(input);
    if (!result.success) throw new Error(formatHostsFileError("host input", result.error));
    this.assertMockHostAllowed(result.data.adapter, result.data.id);
    const host = this.normalizeAndValidate(result.data as HostConfig);
    const next = new Map(this.byId);
    next.set(host.id, host);
    this.save(next);
    this.byId.clear();
    for (const [id, config] of next) this.byId.set(id, config);
    const summary = this.list().find((candidate) => candidate.id === host.id);
    if (!summary) throw new Error(`Failed to save host: ${host.id}`);
    return summary;
  }

  patch(id: string, input: Partial<HostMutationInput>): HostSummary {
    assertSafeSlug(id, "host id");
    const existing = this.byId.get(id);
    if (!existing) throw new Error(`Unknown host id: ${id}`);
    if (input.id !== undefined && input.id !== id) throw new Error("Host id in path must match request body");

    const merged = {
      ...this.stripResolvedKeyPath(existing),
      ...input,
      id
    } as HostMutationInput;
    if (input.adapter !== undefined && isLocalTmuxAdapter(input.adapter)) {
      delete merged.ssh;
      delete merged.sshAlias;
    }
    if (input.ssh !== undefined) delete merged.sshAlias;
    if (input.sshAlias !== undefined) delete merged.ssh;
    return this.upsert(merged);
  }

  delete(id: string): HostSummary {
    assertSafeSlug(id, "host id");
    const host = this.byId.get(id);
    if (!host) throw new Error(`Unknown host id: ${id}`);
    const next = new Map(this.byId);
    next.delete(id);
    if (next.size === 0) throw new Error("Cannot delete the last configured host");
    this.save(next);
    this.byId.delete(id);
    return this.toSummary(host);
  }

  isKeyReferencedByEnabledHost(keyId: string): boolean {
    assertSafeSlug(keyId, "SSH key id");
    return [...this.byId.values()].some((host) => host.enabled && host.ssh?.identityKeyId === keyId);
  }

  private isVisibleHost(host: HostConfig): boolean {
    return host.adapter !== "mock" || this.options.enableMockHost === true;
  }

  private assertMockHostAllowed(adapter: AdapterKind, hostId: string): void {
    if (adapter === "mock" && this.options.enableMockHost !== true) {
      throw new Error(`Host ${hostId} uses the mock adapter but CODEX_MUX_ENABLE_MOCK_HOST is not true`);
    }
  }

  private normalizeAndValidate(host: HostConfig): HostConfig {
    assertSafeSlug(host.id, "host id");
    if (host.label.trim().length === 0) throw new Error(`Host ${host.id} label is required`);
    if (host.adapter === "codex-app-server" && host.enabled && !this.options.enableAppServer) {
      throw new Error(`Host ${host.id} uses codex-app-server but CODEX_MUX_ENABLE_APP_SERVER is not true`);
    }

    const normalizedHost: HostConfig = {
      ...host,
      label: host.label.trim(),
      defaultCwd: isLocalTmuxAdapter(host.adapter) ? normalizeLocalPath(host.defaultCwd) : normalizeRemotePath(host.defaultCwd),
      allowedCwds: isLocalTmuxAdapter(host.adapter)
        ? host.allowedCwds.map((allowed) => normalizeLocalPath(allowed))
        : host.allowedCwds.map((allowed) => normalizeRemotePath(allowed))
    };

    if (isLocalTmuxAdapter(normalizedHost.adapter)) {
      if (normalizedHost.sshAlias || normalizedHost.ssh) {
        throw new Error(`Local host ${host.id} must not define sshAlias or structured ssh`);
      }
      parseAgentCommand(normalizedHost.codexCommand, cliForAdapter(normalizedHost.adapter));
      const roots = this.options.localProjectRoots ?? [];
      if (roots.length > 0) {
        for (const allowed of normalizedHost.allowedCwds) {
          const allowedByRoot = roots.some((root) => isLocalPathAllowed(allowed, [root]));
          if (!allowedByRoot) throw new Error(`Local cwd for host ${host.id} is outside CODEX_MUX_LOCAL_PROJECT_ROOTS: ${allowed}`);
        }
      }
    } else if (normalizedHost.adapter !== "mock") {
      const hasAlias = typeof normalizedHost.sshAlias === "string" && normalizedHost.sshAlias.length > 0;
      const hasStructured = normalizedHost.ssh !== undefined;
      if (hasAlias === hasStructured) {
        throw new Error(`Host ${host.id} must define exactly one of sshAlias or structured ssh`);
      }
      parseAgentCommand(normalizedHost.codexCommand, cliForAdapter(normalizedHost.adapter));
      if (hasAlias) assertSafeSshAlias(normalizedHost.sshAlias ?? "");
      if (normalizedHost.ssh) {
        assertSafeHostAddress(normalizedHost.ssh.host);
        assertSafeUnixUser(normalizedHost.ssh.user);
        assertSafeSlug(normalizedHost.ssh.identityKeyId, "SSH key id");
        if (!Number.isInteger(normalizedHost.ssh.port) || normalizedHost.ssh.port < 1 || normalizedHost.ssh.port > 65535) {
          throw new Error(`Host ${host.id} ssh.port must be an integer from 1 to 65535`);
        }
        if (normalizedHost.enabled) {
          const keyPath = this.options.sshKeyRegistry?.resolveKeyPath(normalizedHost.ssh.identityKeyId);
          if (!keyPath) throw new Error(`Host ${host.id} references SSH key ${normalizedHost.ssh.identityKeyId}, but no key registry is configured`);
          normalizedHost.ssh = {
            ...normalizedHost.ssh,
            resolvedIdentityKeyPath: keyPath
          };
        } else {
          normalizedHost.ssh = {
            host: normalizedHost.ssh.host,
            port: normalizedHost.ssh.port,
            user: normalizedHost.ssh.user,
            identityKeyId: normalizedHost.ssh.identityKeyId
          };
        }
      }
    }

    const defaultCwdAllowed = isLocalTmuxAdapter(normalizedHost.adapter)
      ? isLocalPathAllowed(normalizedHost.defaultCwd, normalizedHost.allowedCwds)
      : isPathAllowed(normalizedHost.defaultCwd, normalizedHost.allowedCwds);
    if (!defaultCwdAllowed) {
      throw new Error(`defaultCwd for host ${host.id} is outside allowedCwds`);
    }
    return normalizedHost;
  }

  private safeConnectionSummary(host: HostConfig): Pick<HostSummary, "sshMode" | "sshAlias" | "ssh" | "connectionSummary"> {
    if (host.adapter === "mock") {
      return {
        sshMode: "mock",
        connectionSummary: "mock local session"
      };
    }
    if (isLocalTmuxAdapter(host.adapter)) {
      return {
        sshMode: "local",
        connectionSummary: "Local Mac project; no SSH"
      };
    }
    if (host.ssh) {
      return {
        sshMode: "structured",
        ssh: {
          host: host.ssh.host,
          port: host.ssh.port,
          user: host.ssh.user,
          identityKeyId: host.ssh.identityKeyId
        },
        connectionSummary: `${host.ssh.user}@${host.ssh.host} -p ${host.ssh.port} using key ${host.ssh.identityKeyId}`
      };
    }
    return {
      sshMode: "alias",
      ...(host.sshAlias ? { sshAlias: host.sshAlias } : {}),
      connectionSummary: `SSH config alias ${host.sshAlias ?? "unknown"}`
    };
  }

  private toSummary(host: HostConfig): HostSummary {
    return {
      id: host.id,
      label: host.label,
      defaultCwd: host.defaultCwd,
      allowedCwds: [...host.allowedCwds],
      adapter: host.adapter,
      enabled: host.enabled,
      codexCommand: host.codexCommand,
      ...(host.tmuxPrefix ? { tmuxPrefix: host.tmuxPrefix } : {}),
      ...this.safeConnectionSummary(host)
    };
  }

  private stripResolvedKeyPath(host: HostConfig): HostConfig {
    if (!host.ssh?.resolvedIdentityKeyPath) return { ...host };
    const { resolvedIdentityKeyPath: _resolvedIdentityKeyPath, ...ssh } = host.ssh;
    return { ...host, ssh };
  }

  private save(hosts: Map<string, HostConfig>): void {
    const resolved = path.resolve(this.repoRoot, this.hostsFile);
    const payload = {
      hosts: [...hosts.values()].map((host) => this.stripResolvedKeyPath(host))
    };
    fs.writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(resolved, 0o600);
  }
}

function isLocalTmuxAdapter(adapter: AdapterKind): boolean {
  return adapter === "local-tmux-codex" || adapter === "local-tmux-claude";
}

function cliForAdapter(adapter: AdapterKind): "codex" | "claude" {
  return adapter === "local-tmux-claude" || adapter === "ssh-tmux-claude" ? "claude" : "codex";
}

function formatHostsFileError(file: string, error: z.ZodError): string {
  const details = error.issues.map((issue) => {
    const key = issue.path.join(".") || "hosts";
    return `- ${key}: ${issue.message}`;
  });
  return [
    `Invalid hosts file: ${file}`,
    ...details
  ].join("\n");
}
