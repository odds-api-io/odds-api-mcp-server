import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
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
  ServerError,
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
const DAY = 24 * 60 * 60;
// A sign-in lasts at most this long, however often it is refreshed.
export const SESSION_MAX = 90 * DAY;
// Without an upstream refresh token the email cannot be re-checked, so sessions end sooner.
export const SESSION_MAX_UNCHECKED = 30 * DAY;
const CLIENT_TTL = 180 * DAY;
const UNUSED_CLIENT_TTL = DAY;
const USED_MARKER_TTL = DAY;
// Clients sometimes retry or race a refresh; within this window the same client gets the same successor tokens.
export const REFRESH_REUSE_GRACE = 30;
// Longer than the upstream timeout, so a racing request outlasts the refresh it waits for.
const SUCCESSOR_WAIT_MS = 8_000;
const REFRESH_LOCK_TTL = 15;
const PENDING_TTL = 10 * 60;
const CODE_TTL = 5 * 60;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const APP_SCHEMES = new Set(["cursor:", "vscode:", "vscode-insiders:", "windsurf:"]);
const KNOWN_CLIENT_HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "openai.com"];

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2048;
const MAX_CLIENT_NAME = 100;
const MAX_ARRAY_ITEMS = 10;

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

interface Identity {
  clientId: string;
  sub: string;
  email: string;
  scopes: string[];
  // Seconds since epoch of the original sign-in, carried through every refresh.
  authTime: number;
  upstreamRefresh?: string;
}

interface CodeGrant extends Identity {
  redirectUri: string;
  codeChallenge: string;
}

interface Grant extends Identity {
  familyId: string;
}

interface Rotation {
  clientId: string;
  successor: string;
}

// Retryable: the client should try the refresh again later; nothing was revoked.
class TemporarilyUnavailableError extends ServerError {
  static errorCode = "temporarily_unavailable";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const newFamilyId = () => randomBytes(16).toString("base64url");
const familyOf = (refreshToken: string) => (/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(refreshToken) ? refreshToken.slice(0, 22) : null);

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
  if (value.length > MAX_URI_LENGTH) throw new InvalidClientMetadataError("redirect_uri is too long");
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback && !APP_SCHEMES.has(url.protocol)) {
    throw new InvalidClientMetadataError("redirect_uri must use https (http is allowed only for localhost)");
  }
}

function validateClientMetadata(client: Record<string, unknown>): void {
  const uris = client.redirect_uris as unknown[];
  if (!uris.length) throw new InvalidClientMetadataError("redirect_uris is required");
  if (uris.length > MAX_REDIRECT_URIS) throw new InvalidClientMetadataError(`at most ${MAX_REDIRECT_URIS} redirect_uris`);
  uris.forEach((uri) => validateRedirectUri(String(uri)));
  if (typeof client.client_name === "string" && client.client_name.length > MAX_CLIENT_NAME) {
    throw new InvalidClientMetadataError(`client_name is longer than ${MAX_CLIENT_NAME} characters`);
  }
  for (const [field, value] of Object.entries(client)) {
    if (field === "redirect_uris" || field === "client_secret") continue;
    if (typeof value === "string" && value.length > MAX_URI_LENGTH) {
      throw new InvalidClientMetadataError(`${field} is too long`);
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_ARRAY_ITEMS) throw new InvalidClientMetadataError(`${field} has too many items`);
      if (value.some((item) => typeof item !== "string" || item.length > MAX_URI_LENGTH)) {
        throw new InvalidClientMetadataError(`${field} has an invalid item`);
      }
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      throw new InvalidClientMetadataError(`${field} is not supported`);
    }
  }
}

export function isKnownClientRedirect(redirectUri: string): boolean {
  const url = new URL(redirectUri);
  if ((url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname)) return true;
  if (url.protocol !== "https:") return false;
  return KNOWN_CLIENT_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

export class StoreClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly store: KeyValueStore) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const raw = await this.store.get(`client:${clientId}`);
    return raw ? (JSON.parse(raw) as OAuthClientInformationFull) : undefined;
  }

  async registerClient(client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">) {
    validateClientMetadata(client as Record<string, unknown>);
    const full = client as OAuthClientInformationFull;
    full.client_id ??= randomUUID();
    full.client_id_issued_at ??= Math.floor(Date.now() / 1000);
    await this.store.set(`client:${full.client_id}`, JSON.stringify(full), UNUSED_CLIENT_TTL);
    await this.store.incr(`registrations:${Math.floor(Date.now() / 3_600_000)}`, UNUSED_CLIENT_TTL + 3600);
    return full;
  }

  // Clients registered in the last 24 hours: an upper bound on clients that never got a token, which expire after a day.
  async recentRegistrations(): Promise<number> {
    const hour = Math.floor(Date.now() / 3_600_000);
    const counts = await Promise.all(
      Array.from({ length: 24 }, (_, i) => this.store.get(`registrations:${hour - i}`)),
    );
    return counts.reduce((sum, count) => sum + Number(count ?? 0), 0);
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
  private readonly encryptionKey: Buffer;
  private readonly secureCookies: boolean;

  constructor(private readonly options: OAuthOptions) {
    this.clientsStore = new StoreClientsStore(options.store);
    this.issuer = options.publicUrl.replace(/\/+$/, "");
    this.resourceUrl = new URL("/mcp", options.publicUrl);
    this.secret = new TextEncoder().encode(options.tokenSecret);
    this.encryptionKey = Buffer.from(hkdfSync("sha256", options.tokenSecret, "", "odds-api-mcp upstream refresh token", 32));
    this.secureCookies = new URL(options.publicUrl).protocol === "https:";
  }

  private checkResource(resource?: URL): void {
    const comparable = (url: URL) => `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
    if (resource && comparable(resource) !== comparable(this.resourceUrl)) {
      throw new InvalidTargetError("This authorization server only issues tokens for its own MCP endpoint");
    }
  }

  private encrypt(value: string, aad: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);
    cipher.setAAD(Buffer.from(aad));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
  }

  private decrypt(value: string, aad: string): string {
    const raw = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }

  private sessionEnd(identity: Identity): number {
    return identity.authTime + (identity.upstreamRefresh ? SESSION_MAX : SESSION_MAX_UNCHECKED);
  }

  private async revokeFamily(familyId: string | null): Promise<void> {
    if (familyId) await this.options.store.del(`family:${familyId}`);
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
    const redirect = new URL(params.redirectUri);
    const returnHost = redirect.host || `${redirect.protocol}//`;
    const unverified = isKnownClientRedirect(params.redirectUri) ? "" : ' <span class="tag">unverified</span>';
    sendHtml(
      res,
      200,
      htmlPage(
        "Connect to Odds-API.io",
        `<h1>Connect to Odds-API.io</h1>
<p><strong>${escapeHtml(clientName)}</strong>${unverified} wants to read Odds-API.io sports odds data with your account.</p>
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
    const raw = requestId ? await this.options.store.get(`pending:${requestId}`) : null;
    const pending = raw ? (JSON.parse(raw) as PendingAuthorization) : null;
    const usable = pending && pending.upstreamVerifier && pending.nonce && this.browserMatches(req, requestId, pending);
    if (!pending || !usable || !(await this.options.store.take(`pending:${requestId}`))) {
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
      user = await this.options.upstream.exchangeCode(code, pending.upstreamVerifier!, pending.nonce!);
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
      authTime: Math.floor(Date.now() / 1000),
      upstreamRefresh: user.refreshToken ? this.encrypt(user.refreshToken, user.sub) : undefined,
    };
    await this.options.store.set(`code:${sha256(authorizationCode)}`, JSON.stringify(grant), CODE_TTL);
    console.error(`OAuth sign-in for ${mask(user.email)} via client ${mask(pending.clientId)}`);
    redirectToClient(res, pending, { code: authorizationCode, iss: this.issuer });
  }

  private async readCode(client: OAuthClientInformationFull, code: string, take: boolean): Promise<CodeGrant> {
    const hash = sha256(code);
    const raw = take ? await this.options.store.take(`code:${hash}`) : await this.options.store.get(`code:${hash}`);
    const grant = raw ? (JSON.parse(raw) as CodeGrant) : null;
    if (!grant) {
      // A code presented again after it was exchanged: revoke what it produced.
      await this.revokeFamily(await this.options.store.take(`usedcode:${hash}`));
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    if (grant.clientId !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code");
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
    const { redirectUri: _r, codeChallenge: _c, ...identity } = grant;
    const familyId = newFamilyId();
    const ttl = this.sessionEnd(identity) - Math.floor(Date.now() / 1000);
    await this.options.store.set(`family:${familyId}`, "1", ttl);
    await this.options.store.set(`usedcode:${sha256(authorizationCode)}`, familyId, USED_MARKER_TTL);
    return this.issueTokens({ ...identity, familyId });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    const familyId = familyOf(refreshToken);
    if (!familyId) throw new InvalidGrantError("Invalid or expired refresh token");
    const hash = sha256(refreshToken);

    const raw = await this.options.store.get(`refresh:${hash}`);
    if (!raw) return this.replayRotation(client, hash, familyId);
    const grant = JSON.parse(raw) as Grant;
    const now = Math.floor(Date.now() / 1000);
    if (grant.clientId !== client.client_id || now >= this.sessionEnd(grant) || !(await this.options.store.get(`family:${familyId}`))) {
      await this.revokeFamily(familyId);
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    if (scopes?.some((scope) => !grant.scopes.includes(scope))) {
      throw new InvalidGrantError("Requested scopes exceed the original grant");
    }
    if (!(await this.options.store.setIfAbsent(`refreshing:${hash}`, client.client_id, REFRESH_LOCK_TTL))) {
      return this.replayRotation(client, hash, familyId);
    }

    try {
      let next: Grant = { ...grant, scopes: scopes?.length ? scopes : grant.scopes };
      if (grant.upstreamRefresh) {
        try {
          const user = await this.options.upstream.refresh(this.decrypt(grant.upstreamRefresh, grant.sub), grant.sub, grant.email);
          next = { ...next, email: user.email, upstreamRefresh: this.encrypt(user.refreshToken ?? "", grant.sub) };
        } catch (error) {
          const reason = error instanceof Error ? error.message : "error";
          if (error instanceof UpstreamError && error.definite) {
            console.error(`Refresh refused upstream for client ${mask(client.client_id)}: ${reason}`);
            await this.options.store.del(`refresh:${hash}`);
            await this.revokeFamily(familyId);
            throw new InvalidGrantError("The sign-in is no longer valid; connect again");
          }
          console.error(`Upstream unavailable during refresh for client ${mask(client.client_id)}: ${reason}`);
          throw new TemporarilyUnavailableError("The sign-in provider is unavailable; try again shortly");
        }
      }
      // Consume only now that the refresh has gone through; a lost race means another request already did.
      if (!(await this.options.store.take(`refresh:${hash}`))) {
        throw new InvalidGrantError("Invalid or expired refresh token");
      }
      const tokens = await this.issueTokens(next);
      const rotation: Rotation = { clientId: client.client_id, successor: this.encrypt(JSON.stringify(tokens), hash) };
      await this.options.store.set(`rotated:${hash}`, JSON.stringify(rotation), REFRESH_REUSE_GRACE);
      return tokens;
    } finally {
      await this.options.store.del(`refreshing:${hash}`);
    }
  }

  // A refresh token that is no longer current. The same client, within the grace window or while its first
  // request is still running, gets the successor it was issued; anything else means a leak and ends the sign-in.
  private async replayRotation(client: OAuthClientInformationFull, hash: string, familyId: string): Promise<OAuthTokens> {
    const deadline = Date.now() + SUCCESSOR_WAIT_MS;
    for (;;) {
      const raw = await this.options.store.get(`rotated:${hash}`);
      if (raw) {
        const rotation = JSON.parse(raw) as Rotation;
        if (rotation.clientId === client.client_id && (await this.options.store.get(`family:${familyId}`))) {
          return JSON.parse(this.decrypt(rotation.successor, hash)) as OAuthTokens;
        }
        break;
      }
      const inFlight = await this.options.store.get(`refreshing:${hash}`);
      if (!inFlight || inFlight !== client.client_id) break;
      if (Date.now() >= deadline) throw new TemporarilyUnavailableError("A refresh with this token is still running; try again");
      await sleep(100);
    }
    if (await this.options.store.get(`refresh:${hash}`)) {
      // The first request failed without consuming the token; let the client simply retry.
      throw new TemporarilyUnavailableError("The sign-in provider is unavailable; try again shortly");
    }
    await this.revokeFamily(familyId);
    throw new InvalidGrantError("Invalid or expired refresh token");
  }

  private async issueTokens(grant: Grant): Promise<OAuthTokens> {
    const now = Math.floor(Date.now() / 1000);
    const remaining = this.sessionEnd(grant) - now;
    const accessTtl = Math.min(ACCESS_TOKEN_TTL, remaining);
    const accessToken = await new SignJWT({
      email: grant.email,
      client_id: grant.clientId,
      scope: grant.scopes.join(" "),
      fam: grant.familyId,
    })
      .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
      .setIssuer(this.issuer)
      .setAudience(this.resourceUrl.href)
      .setSubject(grant.sub)
      .setIssuedAt(now)
      .setExpirationTime(now + accessTtl)
      .setJti(randomUUID())
      .sign(this.secret);
    const refreshToken = `${grant.familyId}.${randomToken()}`;
    await this.options.store.set(`refresh:${sha256(refreshToken)}`, JSON.stringify(grant), Math.min(REFRESH_TOKEN_TTL, remaining));
    await this.clientsStore.touch(grant.clientId);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: refreshToken,
      ...(grant.scopes.length ? { scope: grant.scopes.join(" ") } : {}),
    };
  }

  private async verifyJwt(token: string) {
    const { payload } = await jwtVerify(token, this.secret, {
      issuer: this.issuer,
      audience: this.resourceUrl.href,
      algorithms: ["HS256"],
    });
    if (typeof payload.sub !== "string" || typeof payload.email !== "string" || typeof payload.fam !== "string") {
      throw new Error("missing claims");
    }
    return payload as typeof payload & { sub: string; email: string; fam: string };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let payload;
    try {
      payload = await this.verifyJwt(token);
    } catch {
      throw new InvalidTokenError("Invalid or expired access token");
    }
    if (!(await this.options.store.get(`family:${payload.fam}`))) {
      throw new InvalidTokenError("The sign-in for this token was revoked");
    }
    return {
      token,
      clientId: String(payload.client_id ?? ""),
      scopes: typeof payload.scope === "string" && payload.scope ? payload.scope.split(" ") : [],
      expiresAt: payload.exp,
      resource: this.resourceUrl,
      extra: { sub: payload.sub, email: payload.email },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const raw = await this.options.store.get(`refresh:${sha256(request.token)}`);
    if (raw) {
      const grant = JSON.parse(raw) as Grant;
      if (grant.clientId === client.client_id) {
        await this.options.store.del(`refresh:${sha256(request.token)}`);
        await this.revokeFamily(grant.familyId);
      }
      return;
    }
    try {
      const payload = await this.verifyJwt(request.token);
      if (payload.client_id === client.client_id) await this.revokeFamily(payload.fam);
    } catch {
      // Unknown tokens are ignored, as RFC 7009 asks.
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
