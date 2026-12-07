import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { SignJWT, jwtVerify } from "jose";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { KeyValueStore } from "./store.js";
import { UpstreamError, type UpstreamIdentityProvider } from "./upstream.js";
import { escapeHtml, htmlPage, mask } from "./util.js";

export const ACCESS_TOKEN_TTL = 60 * 60;
export const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
const CLIENT_TTL = 180 * 24 * 60 * 60;
const PENDING_TTL = 10 * 60;
const CODE_TTL = 5 * 60;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

interface PendingAuthorization {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  browserHash: string;
  upstreamVerifier?: string;
  nonce?: string;
}

interface Grant {
  clientId: string;
  sub: string;
  email: string;
  scopes: string[];
}

interface CodeGrant extends Grant {
  redirectUri: string;
  codeChallenge: string;
}

export interface OAuthOptions {
  publicUrl: string;
  tokenSecret: string;
  store: KeyValueStore;
  upstream: UpstreamIdentityProvider;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const randomToken = () => randomBytes(32).toString("base64url");

function base64UrlSha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function validateRedirectUri(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InvalidClientMetadataError(`redirect_uri is not a valid URL`);
  }
  if (url.hash) throw new InvalidClientMetadataError("redirect_uri must not have a fragment");
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    throw new InvalidClientMetadataError("redirect_uri must use https (http is allowed only for localhost)");
  }
}

export class StoreClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly store: KeyValueStore) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const raw = await this.store.get(`client:${clientId}`);
    return raw ? (JSON.parse(raw) as OAuthClientInformationFull) : undefined;
  }

  async registerClient(client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">) {
    if (!client.redirect_uris.length) throw new InvalidClientMetadataError("redirect_uris is required");
    client.redirect_uris.forEach((uri) => validateRedirectUri(String(uri)));
    const full = client as OAuthClientInformationFull;
    full.client_id ??= randomUUID();
    full.client_id_issued_at ??= Math.floor(Date.now() / 1000);
    await this.store.set(`client:${full.client_id}`, JSON.stringify(full), CLIENT_TTL);
    return full;
  }

  async touch(clientId: string): Promise<void> {
    await this.store.expire(`client:${clientId}`, CLIENT_TTL);
  }
}

export class OddsApiOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: StoreClientsStore;
  readonly resourceUrl: URL;
  private readonly issuer: string;
  private readonly secret: Uint8Array;
  private readonly secureCookies: boolean;

  constructor(private readonly options: OAuthOptions) {
    this.clientsStore = new StoreClientsStore(options.store);
    this.issuer = options.publicUrl.replace(/\/+$/, "");
    this.resourceUrl = new URL("/mcp", options.publicUrl);
    this.secret = new TextEncoder().encode(options.tokenSecret);
    this.secureCookies = new URL(options.publicUrl).protocol === "https:";
  }

  private checkResource(resource?: URL): void {
    if (resource && resource.origin !== this.resourceUrl.origin) {
      throw new InvalidTargetError("This authorization server only issues tokens for its own MCP endpoint");
    }
  }

  private cookieName(requestId: string): string {
    const name = `mcp_auth_${requestId.slice(0, 16)}`;
    return this.secureCookies ? `__Host-${name}` : name;
  }

  private setBrowserCookie(res: Response, requestId: string, value: string, maxAge: number): void {
    const parts = [`${this.cookieName(requestId)}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
    if (this.secureCookies) parts.push("Secure");
    res.append("Set-Cookie", parts.join("; "));
  }

  private browserMatches(req: Request, requestId: string, pending: PendingAuthorization): boolean {
    const cookies = parseCookies(req.headers.cookie);
    const value = cookies[this.cookieName(requestId)];
    return Boolean(value) && sha256(value) === pending.browserHash;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    const requestId = randomToken();
    const browserSecret = randomToken();
    const pending: PendingAuthorization = {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes ?? [],
      browserHash: sha256(browserSecret),
    };
    await this.options.store.set(`pending:${requestId}`, JSON.stringify(pending), PENDING_TTL);
    this.setBrowserCookie(res, requestId, browserSecret, PENDING_TTL);

    const clientName = client.client_name || "An MCP client";
    const returnHost = new URL(params.redirectUri).host;
    sendHtml(
      res,
      200,
      htmlPage(
        "Connect to Odds-API.io",
        `<h1>Connect to Odds-API.io</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to read Odds-API.io sports odds data with your account.</p>
<p>After you sign in you will be sent back to <strong>${escapeHtml(returnHost)}</strong>. Only continue if you started this connection yourself.</p>
<form method="post" action="/oauth/consent">
<input type="hidden" name="request" value="${escapeHtml(requestId)}">
<button type="submit" name="action" value="approve">Continue to sign in</button>
<button type="submit" name="action" value="deny" class="secondary">Cancel</button>
</form>`,
      ),
    );
  }

  async handleConsent(req: Request, res: Response): Promise<void> {
    const requestId = typeof req.body?.request === "string" ? req.body.request : "";
    const raw = requestId ? await this.options.store.get(`pending:${requestId}`) : null;
    const pending = raw ? (JSON.parse(raw) as PendingAuthorization) : null;
    if (!pending || !this.browserMatches(req, requestId, pending)) {
      return sendError(res, 400, "This sign-in link has expired or was opened in another browser. Start the connection again from your app.");
    }
    if (req.body.action !== "approve") {
      await this.options.store.del(`pending:${requestId}`);
      return redirectToClient(res, pending, { error: "access_denied", error_description: "The user cancelled" });
    }

    pending.upstreamVerifier = randomToken();
    pending.nonce = randomToken();
    await this.options.store.set(`pending:${requestId}`, JSON.stringify(pending), PENDING_TTL);
    const url = await this.options.upstream.authorizationUrl({
      state: requestId,
      codeChallenge: base64UrlSha256(pending.upstreamVerifier),
      nonce: pending.nonce,
    });
    res.redirect(303, url);
  }

  async handleCallback(req: Request, res: Response): Promise<void> {
    const requestId = typeof req.query.state === "string" ? req.query.state : "";
    const raw = requestId ? await this.options.store.take(`pending:${requestId}`) : null;
    const pending = raw ? (JSON.parse(raw) as PendingAuthorization) : null;
    if (!pending || !pending.upstreamVerifier || !pending.nonce || !this.browserMatches(req, requestId, pending)) {
      return sendError(res, 400, "This sign-in link has expired or was opened in another browser. Start the connection again from your app.");
    }
    this.setBrowserCookie(res, requestId, "", 0);

    if (typeof req.query.error === "string") {
      return redirectToClient(res, pending, { error: "access_denied", error_description: "Sign-in was not completed" });
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!code) return sendError(res, 400, "Sign-in failed. Please try again.");

    let user;
    try {
      user = await this.options.upstream.exchangeCode(code, pending.upstreamVerifier, pending.nonce);
    } catch (error) {
      if (error instanceof UpstreamError) {
        console.error(`OAuth callback rejected: ${error.message}`);
        return sendError(res, 403, error.userMessage);
      }
      throw error;
    }

    const authorizationCode = randomToken();
    const grant: CodeGrant = {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: pending.scopes,
      sub: user.sub,
      email: user.email,
    };
    await this.options.store.set(`code:${sha256(authorizationCode)}`, JSON.stringify(grant), CODE_TTL);
    console.error(`OAuth sign-in for ${mask(user.email)} via client ${mask(pending.clientId)}`);
    redirectToClient(res, pending, { code: authorizationCode, iss: this.issuer });
  }

  private async readCode(client: OAuthClientInformationFull, code: string, take: boolean): Promise<CodeGrant> {
    const key = `code:${sha256(code)}`;
    const raw = take ? await this.options.store.take(key) : await this.options.store.get(key);
    const grant = raw ? (JSON.parse(raw) as CodeGrant) : null;
    if (!grant || grant.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return grant;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return (await this.readCode(client, authorizationCode, false)).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    const grant = await this.readCode(client, authorizationCode, true);
    if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    return this.issueTokens({ clientId: grant.clientId, sub: grant.sub, email: grant.email, scopes: grant.scopes });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    const raw = await this.options.store.take(`refresh:${sha256(refreshToken)}`);
    const grant = raw ? (JSON.parse(raw) as Grant) : null;
    if (!grant || grant.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    if (scopes?.some((scope) => !grant.scopes.includes(scope))) {
      throw new InvalidGrantError("Requested scopes exceed the original grant");
    }
    await this.clientsStore.touch(client.client_id);
    return this.issueTokens({ ...grant, scopes: scopes?.length ? scopes : grant.scopes });
  }

  private async issueTokens(grant: Grant): Promise<OAuthTokens> {
    const accessToken = await new SignJWT({ email: grant.email, client_id: grant.clientId, scope: grant.scopes.join(" ") })
      .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
      .setIssuer(this.issuer)
      .setAudience(this.resourceUrl.href)
      .setSubject(grant.sub)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TOKEN_TTL}s`)
      .setJti(randomUUID())
      .sign(this.secret);
    const refreshToken = randomToken();
    await this.options.store.set(`refresh:${sha256(refreshToken)}`, JSON.stringify(grant), REFRESH_TOKEN_TTL);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL,
      refresh_token: refreshToken,
      ...(grant.scopes.length ? { scope: grant.scopes.join(" ") } : {}),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    try {
      const { payload } = await jwtVerify(token, this.secret, {
        issuer: this.issuer,
        audience: this.resourceUrl.href,
        algorithms: ["HS256"],
      });
      if (typeof payload.sub !== "string" || typeof payload.email !== "string") {
        throw new Error("missing claims");
      }
      return {
        token,
        clientId: String(payload.client_id ?? ""),
        scopes: typeof payload.scope === "string" && payload.scope ? payload.scope.split(" ") : [],
        expiresAt: payload.exp,
        resource: this.resourceUrl,
        extra: { sub: payload.sub, email: payload.email },
      };
    } catch {
      throw new InvalidTokenError("Invalid or expired access token");
    }
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = `refresh:${sha256(request.token)}`;
    const raw = await this.options.store.get(key);
    if (raw && (JSON.parse(raw) as Grant).clientId === client.client_id) {
      await this.options.store.del(key);
    }
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function redirectToClient(res: Response, pending: PendingAuthorization, params: Record<string, string>): void {
  const url = new URL(pending.redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (pending.state) url.searchParams.set("state", pending.state);
  res.redirect(302, url.href);
}

function sendHtml(res: Response, status: number, html: string): void {
  res
    .status(status)
    .set({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
    })
    .send(html);
}

function sendError(res: Response, status: number, message: string): void {
  sendHtml(res, status, htmlPage("Odds-API.io sign-in", `<h1>Could not connect</h1><p>${escapeHtml(message)}</p>`));
}
