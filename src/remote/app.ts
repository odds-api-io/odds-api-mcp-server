import { createHash } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { ipKeyGenerator } from "express-rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createServer, runWithContext, type RateLimitHolder, type RequestContext } from "../server.js";
import type { KeyLookup } from "./keyLookup.js";
import { OddsApiOAuthProvider } from "./oauth.js";
import type { KeyValueStore } from "./store.js";
import type { UpstreamIdentityProvider } from "./upstream.js";

export interface AppOptions {
  publicUrl: string;
  tokenSecret: string;
  store: KeyValueStore;
  upstream: UpstreamIdentityProvider;
  keyLookup: KeyLookup;
  rateLimits?: boolean;
  maxUnusedClients?: number;
  domainVerification?: DomainVerification;
}

// Tokens that app directories ask a domain to serve to prove ownership.
export interface DomainVerification {
  openaiAppsChallenge?: string;
  googleConnectedAppsJson?: string;
  museChallengeTokens?: string[];
}

const RESOURCE_NAME = "Odds-API.io sports odds data";
const DOCS_URL = "https://docs.odds-api.io";
const AUTH_METHODS = ["client_secret_post", "client_secret_basic", "none"];

const mcpCors = cors({
  origin: "*",
  methods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type", "Accept", "Mcp-Session-Id", "Mcp-Protocol-Version", "Last-Event-ID"],
  exposedHeaders: ["Mcp-Session-Id", "Mcp-Protocol-Version", "WWW-Authenticate"],
  maxAge: 86400,
});

// Odds-API.io keys are 64 hex characters; access tokens (JWTs) and refresh tokens never match this.
function isRawApiKey(token: string): boolean {
  return /^[0-9a-f]{64}$/i.test(token);
}

// Traffic arrives through Cloudflare, so the socket address is our own proxy; CF-Connecting-IP is the client.
function clientIp(req: Request): string {
  const header = req.headers["cf-connecting-ip"];
  return ipKeyGenerator((typeof header === "string" && header) || req.ip || "unknown");
}

function clientIdAndIp(req: Request): string {
  const id = req.body?.client_id;
  return `${typeof id === "string" ? id : ""}|${clientIp(req)}`;
}

// The SDK's client authentication only reads the form body, so accept HTTP Basic too.
function clientSecretBasic(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (header?.toLowerCase().startsWith("basic ")) {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    try {
      if (separator <= 0) throw new Error("no separator");
      req.body = req.body ?? {};
      req.body.client_id ??= decodeURIComponent(decoded.slice(0, separator));
      req.body.client_secret ??= decodeURIComponent(decoded.slice(separator + 1));
    } catch {
      res.status(401).set("WWW-Authenticate", "Basic").json({ error: "invalid_client", error_description: "Malformed Basic credentials" });
      return;
    }
  }
  next();
}

class BoundedMap<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly max: number) {}
  getOrCreate(key: string, create: () => V): V {
    let value = this.map.get(key);
    if (value === undefined) {
      if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value as string);
      value = create();
      this.map.set(key, value);
    }
    return value;
  }
}

export function createApp(options: AppOptions): express.Express {
  const publicUrl = options.publicUrl.replace(/\/+$/, "");
  const provider = new OddsApiOAuthProvider({
    publicUrl,
    tokenSecret: options.tokenSecret,
    store: options.store,
    upstream: options.upstream,
  });
  const issuer = publicUrl;
  const resourceUrl = provider.resourceUrl.href;
  const resourceMetadataUrl = `${publicUrl}/.well-known/oauth-protected-resource/mcp`;
  const limit = (windowMs: number, max: number, keyGenerator: (req: Request) => string = clientIp) =>
    options.rateLimits === false ? false : { windowMs, max, keyGenerator };

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.get("/healthz", (_req, res) => {
    res.type("text/plain").send("ok");
  });
  app.get("/readyz", async (_req, res) => {
    try {
      await options.store.ping();
      res.type("text/plain").send("ok");
    } catch {
      res.status(503).type("text/plain").send("store unavailable");
    }
  });

  const verification = options.domainVerification ?? {};
  app.get("/.well-known/openai-apps-challenge", (_req, res) => {
    if (!verification.openaiAppsChallenge) return void res.status(404).end();
    res.type("text/plain").send(verification.openaiAppsChallenge);
  });
  app.get("/.well-known/google-connected-apps", (_req, res) => {
    if (!verification.googleConnectedAppsJson) return void res.status(404).end();
    res.type("application/json").send(verification.googleConnectedAppsJson);
  });
  app.get("/.well-known/muse-challenge/:token", (req, res) => {
    const token = req.params.token;
    if (!verification.museChallengeTokens?.includes(token)) return void res.status(404).end();
    res.type("text/plain").send(token);
  });

  const authorizationServerMetadata = {
    issuer,
    authorization_endpoint: `${publicUrl}/authorize`,
    token_endpoint: `${publicUrl}/token`,
    registration_endpoint: `${publicUrl}/register`,
    revocation_endpoint: `${publicUrl}/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    authorization_response_iss_parameter_supported: true,
    service_documentation: DOCS_URL,
  };
  const protectedResourceMetadata = {
    resource: resourceUrl,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: RESOURCE_NAME,
    resource_documentation: DOCS_URL,
  };
  app.use("/.well-known", mcpCors);
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json(authorizationServerMetadata);
  });
  app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => {
    res.json(protectedResourceMetadata);
  });

  app.use("/authorize", authorizationHandler({ provider, rateLimit: limit(15 * 60_000, 300) }));
  app.post("/oauth/consent", express.urlencoded({ extended: false }), (req, res) => provider.handleConsent(req, res));
  app.get("/oauth/callback", (req, res) => provider.handleCallback(req, res));
  app.use(
    "/token",
    cors(),
    express.urlencoded({ extended: false }),
    clientSecretBasic,
    tokenHandler({ provider, rateLimit: limit(15 * 60_000, 6000, clientIdAndIp) }),
  );
  const maxUnusedClients = options.maxUnusedClients ?? 50_000;
  app.use(
    "/register",
    async (req, res, next) => {
      if (req.method === "POST" && (await provider.clientsStore.recentRegistrations()) >= maxUnusedClients) {
        res.status(503).set("Retry-After", "3600").json({
          error: "temporarily_unavailable",
          error_description: "Client registration is temporarily unavailable",
        });
        return;
      }
      next();
    },
    express.json({ limit: "16kb" }),
    clientRegistrationHandler({
      clientsStore: provider.clientsStore,
      clientSecretExpirySeconds: 0,
      rateLimit: limit(60 * 60_000, 300),
    }),
  );
  app.use(
    "/revoke",
    cors(),
    express.urlencoded({ extended: false }),
    clientSecretBasic,
    revocationHandler({ provider, rateLimit: limit(15 * 60_000, 1000, clientIdAndIp) }),
  );

  const bearerAuth = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl,
    expectedResource: provider.resourceUrl,
  });
  const rateLimits = new BoundedMap<RateLimitHolder>(20_000);

  app.use("/mcp", mcpCors);
  app.all(
    "/mcp",
    (req, res, next) => {
      const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
      if (match && isRawApiKey(match[1])) {
        res.locals.rawApiKey = match[1];
        return next();
      }
      return bearerAuth(req, res, next);
    },
    express.json({ limit: "1mb" }),
    async (req, res) => {
      if (req.method !== "POST") {
        res.status(405).set("Allow", "POST").json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed: this server is stateless, use POST" },
          id: null,
        });
        return;
      }

      const rawApiKey: string | undefined = res.locals.rawApiKey;
      let context: RequestContext;
      if (rawApiKey) {
        context = { remote: true, apiKey: rawApiKey, rateLimit: rateLimits.getOrCreate(`key:${createHash("sha256").update(rawApiKey).digest("hex")}`, () => ({ current: null })) };
      } else {
        const { sub, email } = (req.auth?.extra ?? {}) as { sub: string; email: string };
        context = {
          remote: true,
          rateLimit: rateLimits.getOrCreate(`sub:${sub}`, () => ({ current: null })),
          resolveApiKey: async () => {
            try {
              return (await options.keyLookup.lookup(email)).apiKey ?? "";
            } catch (error) {
              console.error(`Key lookup failed: ${error instanceof Error ? error.message : "error"}`);
              throw new Error("Could not load the Odds-API.io account for this connection. Try again in a minute.");
            }
          },
        };
      }

      const server = createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await runWithContext(context, async () => {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      });
    },
  );

  app.use((error: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    if (error.status && error.status >= 400 && error.status < 500) {
      if (!res.headersSent) res.status(error.status).json({ error: "invalid_request", error_description: error.message });
      return;
    }
    console.error(`Unhandled error: ${error.message}`);
    if (!res.headersSent) res.status(500).json({ error: "server_error" });
  });

  return app;
}
