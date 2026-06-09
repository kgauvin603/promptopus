import type { FastifyReply, FastifyRequest } from "fastify";
import type { IncomingMessage } from "node:http";

export type AuthFailureSink = (event: {
  transport: "http" | "websocket";
  path: string;
  remoteAddress?: string;
}) => void;

export class OwnerTokenAuth {
  constructor(
    private readonly token: string,
    private readonly onFailure?: AuthFailureSink
  ) {}

  isAuthorizedToken(value: string | undefined | null): boolean {
    return typeof value === "string" && value.length > 0 && constantTimeEquals(value, this.token);
  }

  tokenFromRequest(request: FastifyRequest): string | undefined {
    const auth = request.headers.authorization;
    if (auth?.startsWith("Bearer ")) return auth.slice("Bearer ".length).trim();
    const header = request.headers["x-owner-token"];
    return Array.isArray(header) ? header[0] : header;
  }

  requireHttpAuth = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!this.isAuthorizedToken(this.tokenFromRequest(request))) {
      this.onFailure?.({
        transport: "http",
        path: redactedRequestPath(request.url),
        remoteAddress: request.ip
      });
      reply.code(401).send({ error: "unauthorized" });
    }
  };

  isAuthorizedUpgrade(request: IncomingMessage, urlToken: string | null): boolean {
    const auth = request.headers.authorization;
    const headerToken = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : undefined;
    const protocolToken = request.headers["sec-websocket-protocol"];
    const candidates = [urlToken, headerToken, ...tokensFromWebSocketProtocol(protocolToken)]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .map((v) => v.trim());
    return candidates.some((candidate) => this.isAuthorizedToken(candidate));
  }
}

export function redactedRequestPath(value: string): string {
  if (!value.startsWith("/")) return "/";
  try {
    return new URL(value, "http://127.0.0.1").pathname;
  } catch {
    return "/";
  }
}

const OWNER_TOKEN_PROTOCOL_PREFIX = "codex-mux-token.";

function tokensFromWebSocketProtocol(value: string | string[] | undefined): string[] {
  const protocols = (Array.isArray(value) ? value.join(",") : value ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol.length > 0);
  const tokens: string[] = [];

  for (let index = 0; index < protocols.length; index += 1) {
    const protocol = protocols[index];
    if (!protocol) continue;
    const lower = protocol.toLowerCase();
    if (lower === "bearer") {
      const next = protocols[index + 1];
      if (next) tokens.push(next);
      index += 1;
      continue;
    }
    if (lower.startsWith("bearer.")) {
      tokens.push(protocol.slice("bearer.".length));
      continue;
    }
    if (lower.startsWith(OWNER_TOKEN_PROTOCOL_PREFIX)) {
      const decoded = decodeBase64UrlUtf8(protocol.slice(OWNER_TOKEN_PROTOCOL_PREFIX.length));
      if (decoded) tokens.push(decoded);
      continue;
    }
    tokens.push(protocol);
  }

  return tokens;
}

function decodeBase64UrlUtf8(value: string): string | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return null;
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aa = encoder.encode(a);
  const bb = encoder.encode(b);
  const max = Math.max(aa.length, bb.length);
  let result = aa.length === bb.length ? 0 : 1;
  for (let i = 0; i < max; i += 1) {
    result |= (aa[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return result === 0;
}
