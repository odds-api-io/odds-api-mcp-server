import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { SignJWT, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "./app.js";
import { KeyLookup } from "./keyLookup.js";
import { MemoryStore } from "./store.js";
import { UpstreamIdentityProvider } from "./upstream.js";

const KINDE_CLIENT_ID = "kinde-client";
const KINDE_CLIENT_SECRET = "kinde-secret";
const LOOKUP_SECRET = "lookup-secret";
const LOOKED_UP_KEY = "looked-up-key-0123456789abcdef";
const CLIENT_REDIRECT = "https://client.example/callback";

const realFetch = globalThis.fetch;

function listen(handler: Parameters<typeof createHttpServer>[1]): Promise<{ server: HttpServer; url: string }> {
  return new Promise((resolve) => {
    const server = createHttpServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
}

const b64url = (buf: Buffer) => buf.toString("base64url");
const s256 = (value: string) => b64url(createHash("sha256").update(value).digest());

// ── Fake Kinde ───────────────────────────────────────────────────────────────

interface FakeLogin {
  claims: JWTPayload;
  userinfo?: Record<string, unknown>;
}

const kinde = {
  url: "",
  server: undefined as HttpServer | undefined,
  privateKey: undefined as CryptoKey | undefined,
  // Kinde code -> the login it represents and what our server must present
  codes: new Map<string, FakeLogin & { nonce: string; challenge: string }>(),
  tokens: new Map<string, Record<string, unknown> | undefined>(),
};

async function startFakeKinde() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  kinde.privateKey = privateKey as CryptoKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const app = express();
  app.get("/.well-known/openid-configuration", (_req, res) => {
    res.json({
      issuer: kinde.url,
      authorization_endpoint: `${kinde.url}/oauth2/auth`,
      token_endpoint: `${kinde.url}/oauth2/token`,
      jwks_uri: `${kinde.url}/.well-known/jwks`,
      userinfo_endpoint: `${kinde.url}/oauth2/v2/user_profile`,
    });
  });
  app.get("/.well-known/jwks", (_req, res) => {
    res.json({ keys: [jwk] });
  });
  app.post("/oauth2/token", express.urlencoded({ extended: false }), async (req, res) => {
    const entry = kinde.codes.get(req.body.code);
    kinde.codes.delete(req.body.code);
    const okClient = req.body.client_id === KINDE_CLIENT_ID && req.body.client_secret === KINDE_CLIENT_SECRET;
    if (!entry || !okClient || s256(req.body.code_verifier ?? "") !== entry.challenge) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    const idToken = await new SignJWT({ ...entry.claims, nonce: entry.nonce })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(kinde.url)
      .setAudience([KINDE_CLIENT_ID])
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(kinde.privateKey!);
    const accessToken = b64url(randomBytes(16));
    kinde.tokens.set(accessToken, entry.userinfo);
    res.json({ id_token: idToken, access_token: accessToken, token_type: "bearer" });
  });
  app.get("/oauth2/v2/user_profile", (req, res) => {
    const info = kinde.tokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!info) {
      res.status(401).end();
      return;
    }
    res.json(info);
  });
  const { server, url } = await listen(app);
  kinde.server = server;
  kinde.url = url;
}

// ── Server under test ────────────────────────────────────────────────────────

let mcp: { server: HttpServer; url: string };
let store: MemoryStore;
const lookupCalls: Array<{ email: string | null; auth: string | null }> = [];
let lookupResponse: { apiKey: string | null; plan: string | null } = { apiKey: LOOKED_UP_KEY, plan: "pro" };
const apiCalls: URL[] = [];

beforeAll(async () => {
  await startFakeKinde();
  let app: express.Express | undefined;
  mcp = await listen((req, res) => app!(req, res));
  store = new MemoryStore();
  app = createApp({
    publicUrl: mcp.url,
    tokenSecret: "test-token-secret-that-is-at-least-32-bytes",
    store,
    upstream: new UpstreamIdentityProvider({
      issuerUrl: kinde.url,
      clientId: KINDE_CLIENT_ID,
      clientSecret: KINDE_CLIENT_SECRET,
      redirectUri: `${mcp.url}/oauth/callback`,
    }),
    keyLookup: new KeyLookup({ url: "http://key-lookup.test/lookup", secret: LOOKUP_SECRET, ttlMs: 0 }),
    rateLimits: false,
  });
});

afterAll(async () => {
  await new Promise((r) => mcp.server.close(r));
  await new Promise((r) => kinde.server!.close(r));
});

beforeEach(() => {
  lookupCalls.length = 0;
  apiCalls.length = 0;
  lookupResponse = { apiKey: LOOKED_UP_KEY, plan: "pro" };
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "key-lookup.test") {
      lookupCalls.push({ email: url.searchParams.get("email"), auth: new Headers(init?.headers).get("authorization") });
      return Response.json(lookupResponse);
    }
    if (url.hostname === "api.odds-api.io") {
      apiCalls.push(url);
      if (url.searchParams.get("apiKey") === "rejected-key-0123456789") {
        return new Response(JSON.stringify({ error: "Invalid API key" }), { status: 401 });
      }
      return Response.json([{ name: "Football", slug: "football" }], { headers: { "x-ratelimit-remaining": "99" } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

// ── Flow helpers ─────────────────────────────────────────────────────────────

async function register(body: Record<string, unknown> = {}) {
  const res = await fetch(`${mcp.url}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [CLIENT_REDIRECT],
      token_endpoint_auth_method: "none",
      ...body,
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: s256(verifier) };
}

interface FlowOptions {
  clientId: string;
  challenge: string;
  claims?: JWTPayload;
  userinfo?: Record<string, unknown>;
  redirectUri?: string;
}

async function startAuthorization({ clientId, challenge, redirectUri = CLIENT_REDIRECT }: FlowOptions) {
  const authorize = new URL(`${mcp.url}/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state",
  }).toString();
  const page = await fetch(authorize, { redirect: "manual" });
  const html = await page.text();
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0];
  const requestId = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "";
  return { page, html, cookie, requestId };
}

async function consent(requestId: string, cookie: string, action = "approve") {
  return fetch(`${mcp.url}/oauth/consent`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams({ request: requestId, action }),
  });
}

const VERIFIED_USER: JWTPayload = { sub: "kp_user1", email: "user@example.com", email_verified: true };

async function signIn(options: FlowOptions) {
  const { cookie, requestId } = await startAuthorization(options);
  const toKinde = await consent(requestId, cookie);
  expect(toKinde.status).toBe(303);
  const kindeUrl = new URL(toKinde.headers.get("location")!);
  expect(kindeUrl.origin + kindeUrl.pathname).toBe(`${kinde.url}/oauth2/auth`);
  expect(kindeUrl.searchParams.get("redirect_uri")).toBe(`${mcp.url}/oauth/callback`);
  expect(kindeUrl.searchParams.get("scope")).toBe("openid email profile");
  expect(kindeUrl.searchParams.get("code_challenge_method")).toBe("S256");

  const kindeCode = b64url(randomBytes(12));
  kinde.codes.set(kindeCode, {
    claims: options.claims ?? VERIFIED_USER,
    userinfo: options.userinfo,
    nonce: kindeUrl.searchParams.get("nonce")!,
    challenge: kindeUrl.searchParams.get("code_challenge")!,
  });
  return fetch(`${mcp.url}/oauth/callback?code=${kindeCode}&state=${kindeUrl.searchParams.get("state")}`, {
    redirect: "manual",
    headers: { Cookie: cookie },
  });
}

async function token(params: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${mcp.url}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

async function fullFlow() {
  const { body: client } = await register();
  const { verifier, challenge } = pkce();
  const back = await signIn({ clientId: client.client_id, challenge });
  const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
  const tokens = await token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: client.client_id,
    redirect_uri: CLIENT_REDIRECT,
  });
  expect(tokens.status).toBe(200);
  return { client, tokens: tokens.body };
}

async function mcpClient(bearer: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${mcp.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("health and metadata", () => {
  it("serves liveness and readiness", async () => {
    expect(await (await fetch(`${mcp.url}/healthz`)).text()).toBe("ok");
    expect((await fetch(`${mcp.url}/readyz`)).status).toBe(200);
  });

  it("publishes authorization server and protected resource metadata with CORS", async () => {
    const as = await fetch(`${mcp.url}/.well-known/oauth-authorization-server`, { headers: { Origin: "https://app.example" } });
    expect(as.headers.get("access-control-allow-origin")).toBe("*");
    const meta = (await as.json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      issuer: mcp.url,
      authorization_endpoint: `${mcp.url}/authorize`,
      token_endpoint: `${mcp.url}/token`,
      registration_endpoint: `${mcp.url}/register`,
      revocation_endpoint: `${mcp.url}/revoke`,
      code_challenge_methods_supported: ["S256"],
    });
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const prm = (await (await fetch(`${mcp.url}${path}`)).json()) as Record<string, unknown>;
      expect(prm).toMatchObject({ resource: `${mcp.url}/mcp`, authorization_servers: [mcp.url] });
      expect(JSON.stringify(prm)).not.toMatch(/bet|gambl|wager|arbitrage/i);
    }
  });
});

describe("/mcp authentication", () => {
  it("answers 401 with a resource_metadata challenge when no token is sent", async () => {
    const res = await fetch(`${mcp.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Origin: "https://app.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${mcp.url}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("rejects a forged JWT", async () => {
    const forged = await new SignJWT({ email: "x@example.com" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("x")
      .setAudience(`${mcp.url}/mcp`)
      .setIssuer(mcp.url)
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("another-secret-another-secret-another"));
    const res = await fetch(`${mcp.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${forged}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("answers CORS preflight without auth", async () => {
    const res = await fetch(`${mcp.url}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "https://app.example", "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
  });
});

describe("OAuth flow", () => {
  it("signs in through the upstream provider, lists tools and calls one with the looked-up key", async () => {
    const { tokens } = await fullFlow();
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tokens.access_token.split(".")).toHaveLength(3);
    expect(tokens.refresh_token).toBeTruthy();

    const client = await mcpClient(tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(36);
    expect(tools.every((t) => t.annotations?.title && typeof t.annotations.readOnlyHint === "boolean")).toBe(true);

    const result = await client.callTool({ name: "get_sports", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0].searchParams.get("apiKey")).toBe(LOOKED_UP_KEY);
    expect(lookupCalls).toEqual([{ email: "user@example.com", auth: `Bearer ${LOOKUP_SECRET}` }]);
    await client.close();
  });

  it("tells a user without a paid plan where to get one, without calling the API", async () => {
    lookupResponse = { apiKey: null, plan: null };
    const { tokens } = await fullFlow();
    const client = await mcpClient(tokens.access_token);
    const result = await client.callTool({ name: "get_sports", arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("https://odds-api.io/pricing?ref=mcp-connector");
    expect(apiCalls).toHaveLength(0);
    await client.close();
  });

  it("asks the user to reconnect when the looked-up key is rejected", async () => {
    lookupResponse = { apiKey: "rejected-key-0123456789", plan: "pro" };
    const { tokens } = await fullFlow();
    const client = await mcpClient(tokens.access_token);
    const result = await client.callTool({ name: "get_sports", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("reconnect the Odds-API.io connector");
    expect(text).not.toContain("rejected-key-0123456789");
    await client.close();
  });

  it("rejects a wrong PKCE verifier", async () => {
    const { body: client } = await register();
    const { challenge } = pkce();
    const back = await signIn({ clientId: client.client_id, challenge });
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const res = await token({ grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id: client.client_id });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_grant");
  });

  it("does not let an authorization code be used twice", async () => {
    const { body: client } = await register();
    const { verifier, challenge } = pkce();
    const back = await signIn({ clientId: client.client_id, challenge });
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const params = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id };
    expect((await token(params)).status).toBe(200);
    expect((await token(params)).body.error).toBe("invalid_grant");
  });

  it("returns the code to the registered redirect URI with state and issuer", async () => {
    const { body: client } = await register();
    const back = await signIn({ clientId: client.client_id, challenge: pkce().challenge });
    expect(back.status).toBe(302);
    const location = new URL(back.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get("state")).toBe("client-state");
    expect(location.searchParams.get("iss")).toBe(mcp.url);
  });

  it("rejects an unregistered redirect URI before any redirect", async () => {
    const { body: client } = await register();
    const { page, html } = await startAuthorization({
      clientId: client.client_id,
      challenge: pkce().challenge,
      redirectUri: "https://attacker.example/callback",
    });
    expect(page.status).toBe(400);
    expect(page.headers.get("location")).toBeNull();
    expect(html).toContain("Unregistered redirect_uri");
  });

  it("rejects a token request whose redirect_uri differs from the authorization request", async () => {
    const { body: client } = await register({ redirect_uris: [CLIENT_REDIRECT, "https://client.example/other"] });
    const { verifier, challenge } = pkce();
    const back = await signIn({ clientId: client.client_id, challenge });
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const res = await token({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: "https://client.example/other",
    });
    expect(res.body.error).toBe("invalid_grant");
  });

  it("refuses to register non-https redirect URIs except localhost", async () => {
    expect((await register({ redirect_uris: ["http://client.example/cb"] })).status).toBe(400);
    expect((await register({ redirect_uris: ["myapp://cb"] })).status).toBe(400);
    expect((await register({ redirect_uris: ["http://localhost:3000/cb"] })).status).toBe(201);
    expect((await register({ redirect_uris: ["http://127.0.0.1:8976/oauth/callback"] })).status).toBe(201);
  });

  it("rotates refresh tokens and refuses the old one", async () => {
    const { client, tokens } = await fullFlow();
    const first = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(first.status).toBe(200);
    expect(first.body.refresh_token).not.toBe(tokens.refresh_token);
    expect(first.body.access_token).toBeTruthy();

    const reuse = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(reuse.body.error).toBe("invalid_grant");

    const second = await token({ grant_type: "refresh_token", refresh_token: first.body.refresh_token, client_id: client.client_id });
    expect(second.status).toBe(200);
  });

  it("does not accept a refresh token from another client", async () => {
    const { tokens } = await fullFlow();
    const { body: other } = await register();
    const res = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: other.client_id });
    expect(res.body.error).toBe("invalid_grant");
  });

  it("revokes refresh tokens", async () => {
    const { client, tokens } = await fullFlow();
    const res = await fetch(`${mcp.url}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refresh_token, client_id: client.client_id }),
    });
    expect(res.status).toBe(200);
    const after = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(after.body.error).toBe("invalid_grant");
  });

  it("authenticates confidential clients with client_secret_basic", async () => {
    const { body: client } = await register({ token_endpoint_auth_method: "client_secret_basic" });
    expect(client.client_secret).toBeTruthy();
    expect(client.client_secret_expires_at).toBe(0);
    const { verifier, challenge } = pkce();
    const back = await signIn({ clientId: client.client_id, challenge });
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const basic = Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64");

    const wrong = Buffer.from(`${client.client_id}:nope`).toString("base64");
    expect((await token({ grant_type: "authorization_code", code, code_verifier: verifier }, { Authorization: `Basic ${wrong}` })).body.error).toBe("invalid_client");

    const res = await token({ grant_type: "authorization_code", code, code_verifier: verifier }, { Authorization: `Basic ${basic}` });
    expect(res.status).toBe(200);
  });

  it("shows an error page and issues no code when the email is not verified", async () => {
    const { body: client } = await register();
    const back = await signIn({
      clientId: client.client_id,
      challenge: pkce().challenge,
      claims: { sub: "kp_user2", email: "new@example.com", email_verified: false },
    });
    expect(back.status).toBe(403);
    expect(back.headers.get("location")).toBeNull();
    expect(await back.text()).toContain("not verified");
  });

  it("falls back to the userinfo endpoint when the ID token has no email_verified claim", async () => {
    const { body: client } = await register();
    const claims = { sub: "kp_user3", email: "info@example.com" };
    const ok = await signIn({ clientId: client.client_id, challenge: pkce().challenge, claims, userinfo: { id: "kp_user3", email: "info@example.com", email_verified: true } });
    expect(ok.status).toBe(302);

    const missing = await signIn({ clientId: client.client_id, challenge: pkce().challenge, claims, userinfo: { id: "kp_user3", email: "info@example.com" } });
    expect(missing.status).toBe(403);
  });

  it("requires the consent step to come from the browser that started the flow", async () => {
    const { body: client } = await register();
    const { requestId, cookie, html } = await startAuthorization({ clientId: client.client_id, challenge: pkce().challenge });
    expect(html).toContain("Test client");
    expect(html).toContain("client.example");
    expect((await consent(requestId, "")).status).toBe(400);
    expect((await consent(requestId, cookie.replace(/=.*/, "=forged"))).status).toBe(400);
  });

  it("does not finish a flow whose consent step was skipped", async () => {
    const { body: client } = await register();
    const { requestId, cookie } = await startAuthorization({ clientId: client.client_id, challenge: pkce().challenge });
    const res = await fetch(`${mcp.url}/oauth/callback?code=x&state=${requestId}`, { redirect: "manual", headers: { Cookie: cookie } });
    expect(res.status).toBe(400);
  });

  it("sends access_denied back to the client when the user cancels", async () => {
    const { body: client } = await register();
    const { requestId, cookie } = await startAuthorization({ clientId: client.client_id, challenge: pkce().challenge });
    const res = await consent(requestId, cookie, "deny");
    const location = new URL(res.headers.get("location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("client-state");
  });
});

describe("raw API key bearer", () => {
  it("passes a raw Odds-API.io key straight through", async () => {
    const client = await mcpClient("raw-key-abcdef0123456789");
    expect((await client.listTools()).tools).toHaveLength(36);
    const result = await client.callTool({ name: "get_sports", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(apiCalls[0].searchParams.get("apiKey")).toBe("raw-key-abcdef0123456789");
    expect(lookupCalls).toHaveLength(0);

    const usage = await client.callTool({ name: "get_usage", arguments: {} });
    expect((usage.content as Array<{ text: string }>)[0].text).toContain('"remaining":99');
    expect(apiCalls).toHaveLength(1);
    await client.close();
  });

  it("answers 405 to GET and DELETE because the server is stateless", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${mcp.url}/mcp`, { method, headers: { Authorization: "Bearer raw-key-abcdef0123456789" } });
      expect(res.status).toBe(405);
    }
  });
});
