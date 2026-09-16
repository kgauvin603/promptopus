import { spawn } from "node:child_process";
import { resolveLocalExecutable } from "../config/localCommands.js";
import type { AccountUsageProvider } from "./codexUsageTelemetry.js";

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Minimal, read-only App Server client for the one dashboard-wide account
 * usage request. It is deliberately independent of terminal processes, so it
 * cannot write to, resize, detach, or otherwise affect a managed session.
 */
export class CodexAppServerAccountUsageProvider implements AccountUsageProvider {
  async readAccountUsage(): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const codexExecutable = resolveLocalExecutable("codex");
      if (!codexExecutable) {
        reject(new Error("Codex App Server is not available."));
        return;
      }
      const child = spawn(codexExecutable, ["app-server", "--stdio"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
      let settled = false;
      let buffer = "";
      const timer = setTimeout(() => finish(new Error("Codex App Server account usage request timed out.")), REQUEST_TIMEOUT_MS);

      const finish = (result: unknown | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };

      const send = (message: Record<string, unknown>) => {
        if (!child.stdin.writable) {
          finish(new Error("Codex App Server is not available."));
          return;
        }
        try {
          child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
            if (error) finish(new Error("Codex App Server is not available."));
          });
        } catch {
          finish(new Error("Codex App Server is not available."));
        }
      };

      child.once("error", () => finish(new Error("Codex App Server is not available.")));
      child.stdin.on("error", () => finish(new Error("Codex App Server is not available.")));
      child.once("exit", (code) => {
        if (!settled) finish(new Error(`Codex App Server exited before account usage was read (${code ?? "unknown"}).`));
      });
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          let message: { id?: unknown; result?: unknown; error?: unknown };
          try {
            message = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
          } catch {
            continue;
          }
          if (message.id === "promptopus-initialize") {
            if (message.error !== undefined) {
              finish(new Error("Codex App Server initialization failed."));
            } else {
              send({ method: "initialized", params: {} });
              send({ id: "promptopus-account-usage", method: "account/usage/read", params: null });
            }
          } else if (message.id === "promptopus-account-usage") {
            if (message.error !== undefined) finish(new Error("Codex App Server account usage is unavailable."));
            else finish(message.result);
          }
        }
      });

      send({
        id: "promptopus-initialize",
        method: "initialize",
        params: {
          clientInfo: { name: "promptopus", version: "0.1.0" },
          capabilities: { experimentalApi: false }
        }
      });
    });
  }
}
