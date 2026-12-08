import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AuthError } from "../auth/identity";
import { authenticateOAuthAccess } from "../auth/oauth-access";
import {
  authenticatePat,
  patWriteGuard,
  touchPatLastUsed,
  type LedgerScope,
} from "../auth/pat";
import type { WebEnv } from "../auth/routes";
import type { AppDeps } from "../env";
import { McpToolRegistry } from "./types";
import { registerSpaceTools } from "./tools/spaces";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18"] as const;
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const MCP_SERVER_INFO = { name: "ledger", version: "0.1.0" } as const;
const MCP_MAX_BODY_BYTES = 65_536;

type JsonRpcId = string | number | null;
type McpContext = Context<WebEnv>;

const TOOL_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  invalid_arguments: "Invalid tool arguments.",
  invalid_space_id: "space_id must be a non-empty string.",
  space_access_required: "Target Space is unavailable or User lacks active Membership.",
  space_access_changed: "Space status, Membership, or credential state changed during update.",
};

function parseValidOrigin(value: string): string | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolvePublicOrigin(c: McpContext): string {
  const configured = c.env.PUBLIC_ORIGIN ? parseValidOrigin(c.env.PUBLIC_ORIGIN) : null;
  return configured ?? new URL(c.req.url).origin;
}

function allowedMcpOrigins(c: McpContext): Set<string> {
  const allowed = new Set<string>([resolvePublicOrigin(c)]);
  if (c.env.MCP_ALLOWED_ORIGINS) {
    for (const entry of c.env.MCP_ALLOWED_ORIGINS.split(",")) {
      const origin = parseValidOrigin(entry);
      if (origin) allowed.add(origin);
    }
  }
  return allowed;
}

function buildWwwAuthenticate(
  origin: string,
  options: { error?: "invalid_token" | "insufficient_scope"; scope?: LedgerScope } = {},
): string {
  const resourceMetadata = `${origin}/.well-known/oauth-protected-resource`;
  const parts = [`realm="ledger"`, `resource_metadata="${resourceMetadata}"`];
  if (options.error) parts.push(`error="${options.error}"`);
  if (options.scope) parts.push(`scope="${options.scope}"`);
  return `Bearer ${parts.join(", ")}`;
}

function parseBearerHeader(header: string | undefined): { present: boolean; token: string | null } {
  if (header === undefined) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return { present: true, token: match?.[1] ?? null };
}

function isJsonAcceptable(acceptHeader: string | undefined): boolean {
  if (!acceptHeader || !acceptHeader.trim()) return true;
  return acceptHeader
    .split(",")
    .map((part) => part.split(";")[0]?.trim().toLowerCase())
    .some((mediaType) => mediaType === "*/*" || mediaType === "application/*" || mediaType === "application/json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function jsonRpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

function jsonRpcResult(id: JsonRpcId, result: Record<string, unknown>) {
  return { jsonrpc: "2.0" as const, id, result };
}

async function recordLastUsed(
  c: McpContext,
  db: D1Database,
  patId: string,
  nowIso: string,
): Promise<void> {
  const update = touchPatLastUsed(db, patId, nowIso).catch(() => {});
  try {
    c.executionCtx.waitUntil(update);
  } catch {
    // Direct app.fetch(req, env) invocations in tests do not attach an ExecutionContext.
    await update;
  }
}

export function createDefaultMcpRegistry(): McpToolRegistry {
  const registry = new McpToolRegistry();
  registerSpaceTools(registry);
  return registry;
}

export function registerMcpRoutes(
  app: Hono<WebEnv>,
  { clock }: AppDeps,
  registry: McpToolRegistry = createDefaultMcpRegistry(),
): void {
  app.use("/mcp", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const originHeader = c.req.header("Origin");
    if (originHeader !== undefined && !allowedMcpOrigins(c).has(originHeader)) {
      return c.json({ error: "invalid_origin" }, 403);
    }
    if (c.req.raw.method !== "POST") {
      c.header("Allow", "POST");
      if (c.req.raw.method === "HEAD") return c.body(null, 405);
      return c.json({ error: "method_not_allowed" }, 405);
    }
    await next();
  });

  app.use(
    "/mcp",
    bodyLimit({
      maxSize: MCP_MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "request_too_large" }, 413),
    }),
  );

  app.post("/mcp", async (c) => {
    const publicOrigin = resolvePublicOrigin(c);
    const bearer = parseBearerHeader(c.req.header("Authorization"));

    if (!bearer.present) {
      c.header("WWW-Authenticate", buildWwwAuthenticate(publicOrigin));
      return c.json({ error: "unauthorized" }, 401);
    }

    const pat = bearer.token ? await authenticatePat(c.env.DB, clock, bearer.token) : null;
    const auth = pat ? {
      principal: pat.principal,
      credentialGuard: () =>
        patWriteGuard(c.env.DB, pat.principal.credentialId, pat.principal.userId, clock.nowIso()),
    } : bearer.token ? await authenticateOAuthAccess(c.env, clock, bearer.token, c.req.url) : null;
    if (!auth) {
      c.header("WWW-Authenticate", buildWwwAuthenticate(publicOrigin, { error: "invalid_token" }));
      return c.json({ error: "invalid_token" }, 401);
    }

    if (pat?.shouldTouchLastUsed) {
      await recordLastUsed(c, c.env.DB, pat.principal.credentialId, clock.nowIso());
    }

    const protocolHeader = c.req.header("MCP-Protocol-Version");
    if (
      protocolHeader !== undefined &&
      !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(protocolHeader)
    ) {
      return c.json({ error: "unsupported_protocol_version" }, 400);
    }

    if (!isJsonAcceptable(c.req.header("Accept"))) {
      return c.json({ error: "not_acceptable" }, 406);
    }

    const contentType = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      return c.json({ error: "unsupported_media_type" }, 415);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }

    if (!isPlainObject(rawBody) || rawBody.jsonrpc !== "2.0" || typeof rawBody.method !== "string" || !rawBody.method) {
      return c.json(jsonRpcError(null, -32600, "Invalid Request"), 400);
    }

    const hasId = Object.prototype.hasOwnProperty.call(rawBody, "id") && rawBody.id !== undefined;
    if (hasId && !isValidJsonRpcId(rawBody.id)) {
      return c.json(jsonRpcError(null, -32600, "Invalid Request"), 400);
    }

    const method = rawBody.method;
    const params = rawBody.params;

    if (!hasId) {
      // JSON-RPC 2.0 notification (e.g. notifications/initialized)
      return c.body(null, 202);
    }

    const id = rawBody.id as JsonRpcId;

    if (method === "initialize") {
      const requestedVersion =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : null;
      const negotiated =
        requestedVersion && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : LATEST_PROTOCOL_VERSION;
      c.header("MCP-Protocol-Version", negotiated);
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
        }),
        200,
      );
    }

    if (method === "ping") {
      return c.json(jsonRpcResult(id, {}), 200);
    }

    if (method === "tools/list") {
      return c.json(
        jsonRpcResult(id, {
          tools: registry.listDescriptors(),
        }),
        200,
      );
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: tool name is required"), 200);
      }

      const rawArgs = params.arguments;
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: arguments must be an object"), 200);
      }

      const tool = registry.get(params.name);
      if (!tool) {
        return c.json(jsonRpcError(id, -32602, `Unknown tool: ${params.name}`), 200);
      }

      if (!auth.principal.scopes.includes(tool.requiredScope)) {
        c.header(
          "WWW-Authenticate",
          buildWwwAuthenticate(publicOrigin, {
            error: "insufficient_scope",
            scope: tool.requiredScope,
          }),
        );
        return c.json(
          jsonRpcError(id, -32003, `Insufficient scope: requires ${tool.requiredScope}`),
          403,
        );
      }

      try {
        const output = await tool.execute(rawArgs ?? {}, {
          db: c.env.DB,
          clock,
          principal: auth.principal,
          credentialGuard: auth.credentialGuard,
        });
        return c.json(
          jsonRpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(output) }],
            structuredContent: output,
            isError: false,
          }),
          200,
        );
      } catch (error) {
        if (error instanceof AuthError) {
          const payload = {
            error: error.code,
            message: TOOL_ERROR_MESSAGES[error.code] ?? error.code,
          };
          return c.json(
            jsonRpcResult(id, {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: true,
            }),
            200,
          );
        }
        return c.json(jsonRpcError(id, -32603, "Internal error"), 500);
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${method}`), 200);
  });
}
