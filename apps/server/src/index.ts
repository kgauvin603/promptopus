import { isLoopbackBindHost, loadEnv, resolvedHostsFile, resolvedSshKeysFile, runtimeMode } from "./config/env.js";
import { buildApp } from "./app.js";
import { resolveCodexCommand, resolveTmuxExecutable } from "./config/localCommands.js";

try {
  const env = loadEnv();
  const app = await buildApp(env);
  let shuttingDown = false;

  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`codex-mux received ${signal}; shutting down local server without deleting state.`);
    const forceTimer = setTimeout(() => {
      console.error("codex-mux shutdown timed out.");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    try {
      await app.close();
      clearTimeout(forceTimer);
      process.exit(0);
    } catch (error) {
      clearTimeout(forceTimer);
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await app.listen({ host: env.CODEX_MUX_HOST, port: env.CODEX_MUX_PORT });
  printStartupSummary(env);
  if (!isLoopbackBindHost(env.CODEX_MUX_HOST)) printNonLoopbackWarning(env.CODEX_MUX_HOST);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

function printStartupSummary(env: ReturnType<typeof loadEnv>): void {
  const tmuxPath = resolveTmuxExecutable(env.CODEX_MUX_LOCAL_PATH_EXTRA);
  const codexPath = resolveCodexCommand("codex", env.CODEX_MUX_LOCAL_PATH_EXTRA)?.executable ?? null;
  console.log([
    "codex-mux startup summary",
    `  mode: ${runtimeMode(env)}`,
    `  bind host: ${env.CODEX_MUX_HOST}`,
    `  port: ${env.CODEX_MUX_PORT}`,
    `  public origin: ${env.CODEX_MUX_PUBLIC_ORIGIN}`,
    `  hosts file: ${resolvedHostsFile(env)}`,
    `  ssh keys file: ${resolvedSshKeysFile(env)}`,
    `  local tmux: ${tmuxPath ?? "not found"}`,
    `  local codex: ${codexPath ?? "not found"}`,
    `  local URL: http://${env.CODEX_MUX_HOST}:${env.CODEX_MUX_PORT}`
  ].join("\n"));
  if (!tmuxPath) console.warn("Local project sessions are disabled until tmux is installed.");
}

function printNonLoopbackWarning(host: string): void {
  console.warn([
    "",
    "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
    "WARNING: codex-mux is bound to a non-loopback host.",
    `CODEX_MUX_HOST=${host}`,
    "This exposes a privileged SSH/Codex control plane beyond this Mac.",
    "Use only behind VPN/SSO after a security review.",
    "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
    ""
  ].join("\n"));
}
