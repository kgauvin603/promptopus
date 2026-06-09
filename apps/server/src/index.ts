import { isLoopbackBindHost, loadEnv, resolvedHostsFile, runtimeMode } from "./config/env.js";
import { buildApp } from "./app.js";

try {
  const env = loadEnv();
  const app = await buildApp(env);

  await app.listen({ host: env.CODEX_MUX_HOST, port: env.CODEX_MUX_PORT });
  printStartupSummary(env);
  if (!isLoopbackBindHost(env.CODEX_MUX_HOST)) printNonLoopbackWarning(env.CODEX_MUX_HOST);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

function printStartupSummary(env: ReturnType<typeof loadEnv>): void {
  console.log([
    "codex-mux startup summary",
    `  mode: ${runtimeMode(env)}`,
    `  bind host: ${env.CODEX_MUX_HOST}`,
    `  port: ${env.CODEX_MUX_PORT}`,
    `  public origin: ${env.CODEX_MUX_PUBLIC_ORIGIN}`,
    `  hosts file: ${resolvedHostsFile(env)}`,
    `  local URL: http://${env.CODEX_MUX_HOST}:${env.CODEX_MUX_PORT}`
  ].join("\n"));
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
