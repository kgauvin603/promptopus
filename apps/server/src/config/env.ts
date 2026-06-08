import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import dotenv from "dotenv";
import { z } from "zod";

function readPackageInfo(packageJsonPath: string): { name: string | undefined; hasWorkspaces: boolean } {
  try {
    const value = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
      name?: unknown;
      workspaces?: unknown;
    };

    return {
      name: typeof value.name === "string" ? value.name : undefined,
      hasWorkspaces: Array.isArray(value.workspaces) || typeof value.workspaces === "object"
    };
  } catch {
    return { name: undefined, hasWorkspaces: false };
  }
}

function findRepoRoot(start: string): string {
  let current = path.resolve(start);

  while (true) {
    const packageJsonPath = path.join(current, "package.json");

    if (fs.existsSync(packageJsonPath)) {
      const packageInfo = readPackageInfo(packageJsonPath);
      if (packageInfo.name === "codex-mux" || packageInfo.hasWorkspaces) {
        return current;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) return path.resolve(start);
    current = parent;
  }
}

const repoRoot = findRepoRoot(process.env.INIT_CWD ?? process.cwd());

for (const file of [".env.local", ".env"]) {
  const envPath = path.join(repoRoot, file);
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  }
}

const EnvSchema = z.object({
  NODE_ENV: z.string().default("development"),
  CODEX_MUX_HOST: z.string().min(1).default("127.0.0.1"),
  CODEX_MUX_PORT: z.coerce.number().int().min(1).max(65535).default(4321),
  CODEX_MUX_PUBLIC_ORIGIN: z.string().url().default("http://127.0.0.1:5173"),
  CODEX_MUX_OWNER_TOKEN: z.string().min(24, "CODEX_MUX_OWNER_TOKEN must be set; run npm run init:local"),
  CODEX_MUX_HOSTS_FILE: z.string().default("./config/hosts.local.json"),
  CODEX_MUX_AUDIT_LOG: z.string().default("./.local/audit/audit.jsonl"),
  CODEX_MUX_DB_FILE: z.string().default("./.local/codex-mux.sqlite"),
  CODEX_MUX_SSH_BATCH_MODE: z.enum(["true", "false"]).default("true"),
  CODEX_MUX_ALLOW_NON_LOOPBACK: z.enum(["true", "false"]).default("false"),
  CODEX_MUX_ENABLE_APP_SERVER: z.enum(["true", "false"]).default("false"),
  CODEX_MUX_MAX_SESSIONS: z.coerce.number().int().min(1).max(100).default(8),
  CODEX_MUX_MAX_INPUT_BYTES: z.coerce.number().int().min(1).max(1_048_576).default(16_384)
});

export type AppEnv = z.infer<typeof EnvSchema> & {
  sshBatchMode: boolean;
  allowNonLoopbackBind: boolean;
  enableAppServer: boolean;
  repoRoot: string;
};

export function loadEnv(): AppEnv {
  const parsed = EnvSchema.parse(process.env);
  const allowNonLoopbackBind = parsed.CODEX_MUX_ALLOW_NON_LOOPBACK === "true";
  assertAllowedBindHost(parsed.CODEX_MUX_HOST, allowNonLoopbackBind);

  return {
    ...parsed,
    sshBatchMode: parsed.CODEX_MUX_SSH_BATCH_MODE === "true",
    allowNonLoopbackBind,
    enableAppServer: parsed.CODEX_MUX_ENABLE_APP_SERVER === "true",
    repoRoot
  };
}

export function assertAllowedBindHost(host: string, allowNonLoopbackBind: boolean): void {
  if (isLoopbackBindHost(host) || allowNonLoopbackBind) return;
  throw new Error(
    `Refusing to bind codex-mux to non-loopback host ${host}. ` +
    "Set CODEX_MUX_ALLOW_NON_LOOPBACK=true only after putting the app behind VPN/SSO and revisiting SECURITY.md."
  );
}

export function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}
