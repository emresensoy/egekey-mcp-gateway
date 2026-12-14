/**
 * EgeKey Agent Gateway: a self-hosted MCP server over HTTP for many users.
 *
 *   POST /mcp                   MCP (Streamable HTTP, stateless, JSON responses).
 *                               Needs "Authorization: Bearer <gateway token>".
 *   POST /gateway/link/start    begin a T3N sign-in that proves a DID (link.ts)
 *   POST /gateway/link/finish   finish it; returns a gateway token bound to that DID
 *   POST /gateway/token/revoke  revoke the bearer token sent with the request
 *   GET  /gateway/health
 *
 * It listens on loopback; nginx serves it at https://egekey.egerobotics.com.
 * Secrets come from the environment only: AGENT_API_KEY (required). The key never
 * reaches an MCP client: tools return contract answers, never credentials.
 * stderr carries diagnostics (journald); it never gets keys, tokens or tool input.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { LinkError, Linker, type StartRequest } from "./link.js";
import { Paymaster } from "./paymaster.js";
import { agentT3n } from "./t3n.js";
import { TokenStore } from "./tokens.js";
import { buildServer, type Deps } from "./tools.js";

const MAX_BODY = 64 * 1024;

export type Gateway = Deps & { tokens: TokenStore; linker?: Pick<Linker, "start" | "finish"> };

export function createGateway(gw: Gateway): Server {
  return createServer((req, res) => {
    route(gw, req, res).catch((err) => {
      console.error(`gateway: request failed (${(err as Error)?.constructor?.name})`);
      if (!res.headersSent) send(res, 500, { error: "internal error" });
      else res.end();
    });
  });
}

async function route(gw: Gateway, req: IncomingMessage, res: ServerResponse) {
  const path = new URL(req.url ?? "/", "http://gateway").pathname;
  res.setHeader("Cache-Control", "no-store");

  if (path === "/gateway/health" && req.method === "GET") return send(res, 200, { ok: true });

  if (path === "/mcp") {
    if (req.method !== "POST") return send(res, 405, { error: "this gateway is stateless: POST only" }, { Allow: "POST" });
    const caller = bearerCaller(gw, req);
    if (!caller) {
      return send(res, 401, { error: `missing or invalid gateway token; get one in the EgeKey panel: ${gw.config.public_origin}` }, {
        "WWW-Authenticate": 'Bearer realm="egekey"',
      });
    }
    const body = await readJson(req);
    const server = buildServer(gw, caller);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return;
  }

  if (path.startsWith("/gateway/") && req.method === "POST") {
    // Browser calls must come from the panel. application/json forces a CORS preflight,
    // which this server never answers, so other sites cannot trigger sign-ins.
    const origin = req.headers.origin;
    if (origin && origin !== gw.config.public_origin) return send(res, 403, { error: "wrong origin" });
    if (!String(req.headers["content-type"]).startsWith("application/json")) return send(res, 415, { error: "send application/json" });
    const body = (await readJson(req)) as Record<string, unknown>;

    try {
      if (path === "/gateway/link/start" && gw.linker) return send(res, 200, await gw.linker.start(body as StartRequest));
      if (path === "/gateway/link/finish" && gw.linker) {
        const did = await gw.linker.finish(String(body.link_id), String(body.signature ?? body.code ?? ""));
        const { token, record } = gw.tokens.issue(did, "t3n-sign-in");
        console.error(`link: token issued for ${did}`);
        return send(res, 200, { did, token, expires_at: record.expires_at, mcp_url: `${gw.config.public_origin}/mcp` });
      }
      if (path === "/gateway/token/revoke") {
        const token = bearer(req);
        const revoked = Boolean(token && gw.tokens.revoke(token));
        return send(res, revoked ? 200 : 404, { revoked });
      }
    } catch (err) {
      if (err instanceof LinkError) return send(res, err.status, { error: err.message });
      throw err;
    }
  }

  send(res, 404, { error: "not found" });
}

function bearer(req: IncomingMessage): string | undefined {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  return m?.[1];
}

function bearerCaller(gw: Gateway, req: IncomingMessage) {
  const token = bearer(req);
  return token ? gw.tokens.resolve(token) : undefined;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new LinkError("request too large", 413);
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new LinkError("body is not JSON");
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const config = loadConfig();
  const apiKey = process.env.AGENT_API_KEY?.trim();
  if (!apiKey) {
    console.error("AGENT_API_KEY is not set (systemd: EnvironmentFile=/root/secrets/terminal3-egekey/gateway.env).");
    process.exit(1);
  }
  const t3n = agentT3n(config, apiKey);
  const agentDid = await t3n.agentDid(); // fail fast on a bad key
  const gw: Gateway = {
    config,
    t3n,
    paymaster: new Paymaster(config.state_dir, config.paymaster),
    tokens: new TokenStore(config.state_dir, config.token_ttl_days),
    linker: new Linker(config),
  };
  createGateway(gw).listen(config.listen.port, config.listen.host, () =>
    console.error(`EgeKey Agent Gateway on http://${config.listen.host}:${config.listen.port} (${config.environment}, agent ${agentDid})`),
  );
}
