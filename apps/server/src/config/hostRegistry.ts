import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AdapterKind, HostSummary } from "@codex-mux/shared/protocol";
import { assertSafeSshAlias, isPathAllowed, normalizeRemotePath, parseCodexCommand } from "../utils/safeNames.js";

const AppServerOptionsSchema = z.object({
  initialPrompt: z.string().min(1).max(20_000).default("Reply with one short sentence confirming the Codex app-server adapter is connected. Do not run commands."),
  approvalPolicy: z.enum(["untrusted", "on-request", "on-failure"]).default("untrusted"),
  sandbox: z.enum(["read-only", "workspace-write"]).default("read-only"),
  model: z.string().min(1).optional()
}).default({});

const HostSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  label: z.string().min(1),
  sshAlias: z.string().min(1),
  defaultCwd: z.string().min(1),
  allowedCwds: z.array(z.string().min(1)).min(1),
  codexCommand: z.string().min(1).default("codex"),
  enabled: z.boolean().default(true),
  adapter: z.enum(["mock", "ssh-tmux-codex", "local-pty", "codex-app-server"]).default("ssh-tmux-codex"),
  tmuxPrefix: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "tmuxPrefix may contain only letters, digits, underscores, and hyphens").optional(),
  appServer: AppServerOptionsSchema
});

const HostsFileSchema = z.object({
  hosts: z.array(HostSchema).min(1)
});

export type HostConfig = z.infer<typeof HostSchema> & { adapter: AdapterKind };

export interface HostRegistryOptions {
  enableAppServer: boolean;
}

export class HostRegistry {
  private readonly byId = new Map<string, HostConfig>();

  private constructor(hosts: HostConfig[], options: HostRegistryOptions) {
    for (const host of hosts) {
      if (this.byId.has(host.id)) throw new Error(`Duplicate host id: ${host.id}`);
      if (host.adapter === "codex-app-server" && host.enabled && !options.enableAppServer) {
        throw new Error(`Host ${host.id} uses codex-app-server but CODEX_MUX_ENABLE_APP_SERVER is not true`);
      }
      if (host.adapter !== "mock") {
        assertSafeSshAlias(host.sshAlias);
        parseCodexCommand(host.codexCommand);
      }
      const normalizedHost: HostConfig = {
        ...host,
        defaultCwd: normalizeRemotePath(host.defaultCwd),
        allowedCwds: host.allowedCwds.map((allowed) => normalizeRemotePath(allowed))
      };
      if (!isPathAllowed(normalizedHost.defaultCwd, normalizedHost.allowedCwds)) {
        throw new Error(`defaultCwd for host ${host.id} is outside allowedCwds`);
      }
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
    return new HostRegistry(parsed.hosts as HostConfig[], options);
  }

  list(): HostSummary[] {
    return [...this.byId.values()].map((host) => ({
      id: host.id,
      label: host.label,
      defaultCwd: host.defaultCwd,
      allowedCwds: [...host.allowedCwds],
      adapter: host.adapter,
      enabled: host.enabled
    }));
  }

  getEnabled(id: string): HostConfig {
    const host = this.byId.get(id);
    if (!host) throw new Error(`Unknown host id: ${id}`);
    if (!host.enabled) throw new Error(`Host is disabled: ${id}`);
    return host;
  }

  assertAllowedCwd(host: HostConfig, cwd: string): string {
    const normalized = normalizeRemotePath(cwd);
    if (!isPathAllowed(normalized, host.allowedCwds)) {
      throw new Error(`cwd is outside allowlist for ${host.id}: ${normalized}`);
    }
    return normalized;
  }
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
