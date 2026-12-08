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
const RAW_KEY = "a".repeat(32) + "0123456789abcdef0123456789abcdef";
const REJECTED_KEY = "f".repeat(64);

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

interface FakeUser extends FakeLogin {
  refuseRefresh?: boolean;
}

const kinde = {
  url: "",
  server: undefined as HttpServer | undefined,
  privateKey: undefined as CryptoKey | undefined,
  // Kinde code -> the user it signs in and what our server must present
  codes: new Map<string, { sub: string; nonce: string; challenge: string }>(),
  users: new Map<string, FakeUser>(),
  refreshTokens: new Map<string, string>(),
  accessTokens: new Map<string, string>(),
  issueRefreshTokens: true,
  idTokenOnRefresh: true,
  azp: undefined as string | undefined,
  // HTTP statuses to answer the next refresh grants with, before behaving normally again
  refreshOutages: [] as number[],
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
    if (req.body.client_id !== KINDE_CLIENT_ID || req.body.client_secret !== KINDE_CLIENT_SECRET) {
      res.status(401).json({ error: "invalid_client" });
      return;
    }
    let sub: string | undefined;
    let nonce: string | undefined;
    if (req.body.grant_type === "authorization_code") {
      const entry = kinde.codes.get(req.body.code);
      kinde.codes.delete(req.body.code);
      if (!entry || s256(req.body.code_verifier ?? "") !== entry.challenge) {
        res.status(400).json({ error: "invalid_grant" });
        return;
      }
      sub = entry.sub;
      nonce = entry.nonce;
    } else if (req.body.grant_type === "refresh_token") {
      const outage = kinde.refreshOutages.shift();
      if (outage) {
        res.status(outage).json({ error: "temporarily_unavailable" });
        return;
      }
      sub = kinde.refreshTokens.get(req.body.refresh_token);
      kinde.refreshTokens.delete(req.body.refresh_token);
      if (!sub || kinde.users.get(sub)?.refuseRefresh) {
        res.status(400).json({ error: "invalid_grant" });
        return;
      }
    }
    const user = kinde.users.get(sub!)!;
    const body: Record<string, string> = { token_type: "bearer" };
    if (req.body.grant_type === "authorization_code" || kinde.idTokenOnRefresh) {
      body.id_token = await new SignJWT({ ...user.claims, ...(nonce ? { nonce } : {}), ...(kinde.azp ? { azp: kinde.azp } : {}) })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(kinde.url)
        .setAudience([KINDE_CLIENT_ID])
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(kinde.privateKey!);
    }
    body.access_token = b64url(randomBytes(16));
    kinde.accessTokens.set(body.access_token, sub!);
    if (kinde.issueRefreshTokens) {
      body.refresh_token = b64url(randomBytes(16));
      kinde.refreshTokens.set(body.refresh_token, sub!);
    }
    res.json(body);
  });
  app.get("/oauth2/v2/user_profile", (req, res) => {
    const sub = kinde.accessTokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    const info = sub ? kinde.users.get(sub)?.userinfo : undefined;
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
    domainVerification: {
      openaiAppsChallenge: "openai-token-123",
      googleConnectedAppsJson: '{"verification":"google-abc"}',
      museChallengeTokens: ["muse-one", "muse-two"],
    },
  });
});

afterAll(async () => {
  await new Promise((r) => mcp.server.close(r));
  await new Promise((r) => kinde.server!.close(r));
});

beforeEach(() => {
  kinde.issueRefreshTokens = true;
  kinde.idTokenOnRefresh = true;
  kinde.azp = undefined;
  kinde.refreshOutages = [];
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
      if (url.searchParams.get("apiKey") === REJECTED_KEY) {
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
  expect(kindeUrl.searchParams.get("scope")).toBe("openid email profile offline");
  expect(kindeUrl.searchParams.get("code_challenge_method")).toBe("S256");

  const kindeCode = b64url(randomBytes(12));
  const claims = options.claims ?? VERIFIED_USER;
  kinde.users.set(String(claims.sub), { claims: { ...claims }, userinfo: options.userinfo });
  kinde.codes.set(kindeCode, {
    sub: String(claims.sub),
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

async function mcpStatus(bearer: string) {
  const res = await fetch(`${mcp.url}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return res.status;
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

describe("domain verification", () => {
  it("serves the OpenAI apps challenge as the exact token in plain text", async () => {
    const res = await fetch(`${mcp.url}/.well-known/openai-apps-challenge`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe("openai-token-123");
  });

  it("serves the Google connected apps JSON", async () => {
    const res = await fetch(`${mcp.url}/.well-known/google-connected-apps`);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ verification: "google-abc" });
  });

  it("serves only listed Muse challenge tokens", async () => {
    for (const token of ["muse-one", "muse-two"]) {
      const res = await fetch(`${mcp.url}/.well-known/muse-challenge/${token}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(token);
    }
    expect((await fetch(`${mcp.url}/.well-known/muse-challenge/other`)).status).toBe(404);
  });

  it("answers 404 when nothing is configured", async () => {
    const bare = createApp({
      publicUrl: "http://127.0.0.1:1",
      tokenSecret: "test-token-secret-that-is-at-least-32-bytes",
      store: new MemoryStore(),
      upstream: new UpstreamIdentityProvider({ issuerUrl: kinde.url, clientId: "x", clientSecret: "y", redirectUri: "http://127.0.0.1:1/cb" }),
      keyLookup: new KeyLookup({ url: "http://key-lookup.test/lookup", secret: "s" }),
      rateLimits: false,
    });
    const server = await listen(bare);
    try {
      for (const path of ["openai-apps-challenge", "google-connected-apps", "muse-challenge/muse-one"]) {
        expect((await fetch(`${server.url}/.well-known/${path}`)).status).toBe(404);
      }
    } finally {
      await new Promise((r) => server.server.close(r));
    }
  });
});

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

  it("tells a user without an active plan to check it, with no purchase link and no API call", async () => {
    lookupResponse = { apiKey: null, plan: null };
    const { tokens } = await fullFlow();
    const client = await mcpClient(tokens.access_token);
    const result = await client.callTool({ name: "get_sports", arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("This account has no active Odds-API.io plan. Check the plan in your Odds-API.io account.");
    expect(text).not.toMatch(/https?:|pricing|upgrade|subscribe/i);
    expect(apiCalls).toHaveLength(0);
    await client.close();
  });

  it("asks the user to reconnect when the looked-up key is rejected", async () => {
    lookupResponse = { apiKey: REJECTED_KEY, plan: "pro" };
    const { tokens } = await fullFlow();
    const client = await mcpClient(tokens.access_token);
    const result = await client.callTool({ name: "get_sports", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("reconnect the Odds-API.io connector");
    expect(text).not.toContain(REJECTED_KEY);
    await client.close();
  });

  it("caps the size of client registrations", async () => {
    const many = Array.from({ length: 11 }, (_, i) => `https://client.example/cb${i}`);
    expect((await register({ redirect_uris: many })).status).toBe(400);
    expect((await register({ redirect_uris: [`https://client.example/${"x".repeat(2100)}`] })).status).toBe(400);
    expect((await register({ client_name: "n".repeat(101) })).status).toBe(400);
    expect((await register({ client_uri: `https://client.example/${"x".repeat(2100)}` })).status).toBe(400);
    expect((await register({ contacts: Array.from({ length: 11 }, (_, i) => `a${i}@example.com`) })).status).toBe(400);
    expect((await register({ padding: "x".repeat(17_000) })).status).toBe(413);
  });

  it("stops registering clients past the cap of recent registrations", async () => {
    const bucket = `registrations:${Math.floor(Date.now() / 3_600_000)}`;
    const before = await store.get(bucket);
    await store.set(bucket, "50000", 3600);
    try {
      const res = await register();
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("temporarily_unavailable");
    } finally {
      await store.set(bucket, before ?? "0", 3600);
    }
    expect((await register()).status).toBe(201);
  });

  it("accepts the redirect schemes of known desktop editors only", async () => {
    for (const uri of ["cursor://anysphere.cursor-mcp/oauth/callback", "vscode://vscode.github-authentication/did-authenticate", "vscode-insiders://x/cb", "windsurf://x/cb"]) {
      expect((await register({ redirect_uris: [uri] })).status).toBe(201);
    }
    expect((await register({ redirect_uris: ["javascript://x/%0aalert(1)"] })).status).toBe(400);
  });

  it("labels clients outside the known hosts as unverified", async () => {
    const { body: unknown } = await register();
    expect((await startAuthorization({ clientId: unknown.client_id, challenge: pkce().challenge })).html).toContain("unverified");
    for (const uri of ["https://claude.ai/api/mcp/auth_callback", "https://chatgpt.com/connector_platform_oauth_redirect", "http://localhost:6274/cb"]) {
      const { body: known } = await register({ redirect_uris: [uri] });
      const { html } = await startAuthorization({ clientId: known.client_id, challenge: pkce().challenge, redirectUri: uri });
      expect(html).not.toContain("unverified");
    }
  });

  it("answers invalid_client to malformed Basic credentials", async () => {
    const res = await token({ grant_type: "refresh_token", refresh_token: "x" }, { Authorization: `Basic ${Buffer.from("%E0%A4%A:x").toString("base64")}` });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid_client");
  });

  it("does not trust email_verified from a profile with a different email", async () => {
    const { body: client } = await register();
    const back = await signIn({
      clientId: client.client_id,
      challenge: pkce().challenge,
      claims: { sub: "kp_user4", email: "a@example.com" },
      userinfo: { id: "kp_user4", email: "b@example.com", email_verified: true },
    });
    expect(back.status).toBe(403);
  });

  it("rejects an ID token issued to another authorized party", async () => {
    kinde.azp = "someone-else";
    const { body: client } = await register();
    expect((await signIn({ clientId: client.client_id, challenge: pkce().challenge })).status).toBe(403);
  });

  it("keeps the pending sign-in when the callback comes from another browser", async () => {
    const { body: client } = await register();
    const { cookie, requestId } = await startAuthorization({ clientId: client.client_id, challenge: pkce().challenge });
    const toKinde = await consent(requestId, cookie);
    const state = new URL(toKinde.headers.get("location")!).searchParams.get("state");
    const wrong = await fetch(`${mcp.url}/oauth/callback?code=x&state=${state}`, { redirect: "manual", headers: { Cookie: cookie.replace(/=.*/, "=forged") } });
    expect(wrong.status).toBe(400);
    expect(await store.get(`pending:${requestId}`)).not.toBeNull();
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

  it("rotates refresh tokens, and reusing an old one after the grace window revokes the whole sign-in", async () => {
    const { client, tokens } = await fullFlow();
    const refresh = (refresh_token: string) => token({ grant_type: "refresh_token", refresh_token, client_id: client.client_id });
    const first = await refresh(tokens.refresh_token);
    expect(first.status).toBe(200);
    expect(first.body.refresh_token).not.toBe(tokens.refresh_token);
    const second = await refresh(first.body.refresh_token);
    expect(second.status).toBe(200);
    expect(await mcpStatus(second.body.access_token)).toBe(200);

    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(Date.now() + 61_000);
      expect((await refresh(tokens.refresh_token)).body.error).toBe("invalid_grant");
      expect((await refresh(second.body.refresh_token)).body.error).toBe("invalid_grant");
      expect(await mcpStatus(second.body.access_token)).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });

  it("gives a retried refresh from the same client the same successor within 30 seconds", async () => {
    const { client, tokens } = await fullFlow();
    const refresh = (refresh_token: string) => token({ grant_type: "refresh_token", refresh_token, client_id: client.client_id });
    const first = await refresh(tokens.refresh_token);
    const retry = await refresh(tokens.refresh_token);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual(first.body);
    expect(await mcpStatus(first.body.access_token)).toBe(200);
    expect((await refresh(first.body.refresh_token)).status).toBe(200);
  });

  it("gives racing refreshes from the same client one successor", async () => {
    const { client, tokens } = await fullFlow();
    const params = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id };
    const [a, b] = await Promise.all([token(params), token(params)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.refresh_token).toBe(b.body.refresh_token);
    expect(await mcpStatus(a.body.access_token)).toBe(200);
  });

  it("revokes the sign-in when another client presents a rotated refresh token, even within 30 seconds", async () => {
    const { client, tokens } = await fullFlow();
    const { body: other } = await register();
    const first = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    const stolen = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: other.client_id });
    expect(stolen.body.error).toBe("invalid_grant");
    expect(await mcpStatus(first.body.access_token)).toBe(401);
    const next = await token({ grant_type: "refresh_token", refresh_token: first.body.refresh_token, client_id: client.client_id });
    expect(next.body.error).toBe("invalid_grant");
  });

  it("keeps the sign-in through a provider outage and refreshes once it recovers", async () => {
    const { client, tokens } = await fullFlow();
    const params = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id };
    for (const status of [503, 429, 500]) {
      kinde.refreshOutages = [status];
      const down = await token(params);
      expect(down.status).toBe(500);
      expect(down.body.error).toBe("temporarily_unavailable");
      expect(await mcpStatus(tokens.access_token)).toBe(200);
    }
    const recovered = await token(params);
    expect(recovered.status).toBe(200);
    expect(await mcpStatus(recovered.body.access_token)).toBe(200);
    expect(await mcpStatus(tokens.access_token)).toBe(200);
  });

  it("keeps the sign-in when the provider cannot be reached at all", async () => {
    const { client, tokens } = await fullFlow();
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(kinde.url)) throw new TypeError("fetch failed");
      return fetchBefore(input, init);
    }) as typeof fetch;
    const params = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id };
    const down = await token(params);
    globalThis.fetch = fetchBefore;
    expect(down.body.error).toBe("temporarily_unavailable");
    expect((await token(params)).status).toBe(200);
  });

  it("accepts a refresh without email_verified when the email is the one verified at sign-in", async () => {
    const { client, tokens } = await fullFlow();
    kinde.idTokenOnRefresh = false;
    kinde.users.get("kp_user1")!.userinfo = { sub: "kp_user1", email: "user@example.com" };
    const ok = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(ok.status).toBe(200);

    kinde.users.get("kp_user1")!.userinfo = { sub: "kp_user1", email: "user@example.com", email_verified: false };
    const unverified = await token({ grant_type: "refresh_token", refresh_token: ok.body.refresh_token, client_id: client.client_id });
    expect(unverified.body.error).toBe("invalid_grant");
  });

  it("ends the sign-in when the email changes without a verified flag", async () => {
    const { client, tokens } = await fullFlow();
    kinde.idTokenOnRefresh = false;
    kinde.users.get("kp_user1")!.userinfo = { sub: "kp_user1", email: "other@example.com" };
    const res = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(res.body.error).toBe("invalid_grant");
    expect(await mcpStatus(tokens.access_token)).toBe(401);
  });

  it("checks scopes before using up the refresh token", async () => {
    const { client, tokens } = await fullFlow();
    const wider = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id, scope: "admin" });
    expect(wider.body.error).toBe("invalid_grant");
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })).status).toBe(200);
  });

  it("puts the sign-in id in the refresh token and keeps rotation records only briefly", async () => {
    const { client, tokens } = await fullFlow();
    expect(tokens.refresh_token).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    const next = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(next.body.refresh_token.slice(0, 22)).toBe(tokens.refresh_token.slice(0, 22));
    const rotated = `rotated:${createHash("sha256").update(tokens.refresh_token).digest("hex")}`;
    expect(await store.get(rotated)).not.toBeNull();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(Date.now() + 31_000);
      expect(await store.get(rotated)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("revokes the tokens of a code that is presented twice", async () => {
    const { body: client } = await register();
    const { verifier, challenge } = pkce();
    const back = await signIn({ clientId: client.client_id, challenge });
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const params = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id };
    const issued = await token(params);
    expect(await mcpStatus(issued.body.access_token)).toBe(200);
    expect((await token(params)).body.error).toBe("invalid_grant");
    expect(await mcpStatus(issued.body.access_token)).toBe(401);
    const refresh = await token({ grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: client.client_id });
    expect(refresh.body.error).toBe("invalid_grant");
  });

  it("re-reads the email from the provider on every refresh", async () => {
    const { client, tokens } = await fullFlow();
    kinde.users.get("kp_user1")!.claims.email = "renamed@example.com";
    const next = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(next.status).toBe(200);
    const mcpc = await mcpClient(next.body.access_token);
    await mcpc.callTool({ name: "get_sports", arguments: {} });
    expect(lookupCalls.map((c) => c.email)).toEqual(["renamed@example.com"]);
    await mcpc.close();
  });

  it("uses the userinfo endpoint on refresh when the provider sends no ID token", async () => {
    const { client, tokens } = await fullFlow();
    kinde.idTokenOnRefresh = false;
    kinde.users.get("kp_user1")!.userinfo = { sub: "kp_user1", email: "user@example.com", email_verified: true };
    const next = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(next.status).toBe(200);
  });

  it("ends the sign-in when the email is no longer verified or the provider refuses the refresh", async () => {
    const one = await fullFlow();
    kinde.users.get("kp_user1")!.claims.email_verified = false;
    const res = await token({ grant_type: "refresh_token", refresh_token: one.tokens.refresh_token, client_id: one.client.client_id });
    expect(res.body.error).toBe("invalid_grant");
    expect(await mcpStatus(one.tokens.access_token)).toBe(401);

    const two = await fullFlow();
    kinde.users.get("kp_user1")!.refuseRefresh = true;
    const refused = await token({ grant_type: "refresh_token", refresh_token: two.tokens.refresh_token, client_id: two.client.client_id });
    expect(refused.body.error).toBe("invalid_grant");
    expect(await mcpStatus(two.tokens.access_token)).toBe(401);
  });

  it("ends a sign-in 90 days after it started, however often it is refreshed", async () => {
    const { client, tokens } = await fullFlow();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      let refreshToken = tokens.refresh_token;
      for (const day of [25, 50, 75]) {
        clock.mockReturnValue(start + day * 86_400_000);
        const res = await token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id });
        expect(res.status).toBe(200);
        refreshToken = res.body.refresh_token;
      }
      clock.mockReturnValue(start + 91 * 86_400_000);
      const late = await token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id });
      expect(late.body.error).toBe("invalid_grant");
    } finally {
      clock.mockRestore();
    }
  });

  it("limits a sign-in to 30 days when the provider gives no refresh token", async () => {
    kinde.issueRefreshTokens = false;
    const { client, tokens } = await fullFlow();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(start + 25 * 86_400_000);
      const res = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
      expect(res.status).toBe(200);
      clock.mockReturnValue(start + 31 * 86_400_000);
      const late = await token({ grant_type: "refresh_token", refresh_token: res.body.refresh_token, client_id: client.client_id });
      expect(late.body.error).toBe("invalid_grant");
    } finally {
      clock.mockRestore();
    }
  });

  it("forgets clients that never finish a sign-in within a day", async () => {
    const { body: client } = await register();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(Date.now() + 25 * 3_600_000);
      const { page } = await startAuthorization({ clientId: client.client_id, challenge: pkce().challenge });
      expect(page.status).toBe(400);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses a resource other than the MCP endpoint", async () => {
    const { body: client } = await register();
    const authorize = new URL(`${mcp.url}/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CLIENT_REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      resource: `${mcp.url}/other`,
    }).toString();
    const res = await fetch(authorize, { redirect: "manual" });
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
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
    const client = await mcpClient(RAW_KEY);
    expect(client.getServerVersion()).toMatchObject({ name: "odds-api-mcp", title: "Odds-API.io", icons: [{ mimeType: "image/png" }, { mimeType: "image/svg+xml" }] });
    expect((await client.listTools()).tools).toHaveLength(36);
    const result = await client.callTool({ name: "get_sports", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(apiCalls[0].searchParams.get("apiKey")).toBe(RAW_KEY);
    expect(lookupCalls).toHaveLength(0);

    const usage = await client.callTool({ name: "get_usage", arguments: {} });
    expect((usage.content as Array<{ text: string }>)[0].text).toContain('"remaining":99');
    expect(apiCalls).toHaveLength(1);
    await client.close();
  });

  it("never treats a refresh token or other opaque string as an API key", async () => {
    const { tokens } = await fullFlow();
    expect(await mcpStatus(tokens.refresh_token)).toBe(401);
    expect(await mcpStatus("not-a-real-key-0123456789")).toBe(401);
    expect(apiCalls).toHaveLength(0);
  });

  it("lists only the new tool names but still runs the former ones", async () => {
    const client = await mcpClient(RAW_KEY);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("get_prices_above_fair");
    expect(names.join(" ")).not.toMatch(/bet|arbitrage/);
    const old = await client.callTool({ name: "get_value_bets", arguments: { bookmaker: "Bet365" } });
    expect(old.isError).toBeFalsy();
    expect(apiCalls[0].pathname).toBe("/v3/value-bets");
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toEqual(["compare_odds", "grade_selections", "golf_outrights"]);
    const legacy = await client.getPrompt({ name: "settle_bets", arguments: { bets: "Arsenal ML" } });
    expect(JSON.stringify(legacy.messages)).toContain("Arsenal ML");
    await client.close();
  });

  it("answers 405 to GET and DELETE because the server is stateless", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${mcp.url}/mcp`, { method, headers: { Authorization: `Bearer ${RAW_KEY}` } });
      expect(res.status).toBe(405);
    }
  });
});
