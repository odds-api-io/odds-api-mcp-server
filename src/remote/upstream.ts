import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export interface UpstreamConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
}

export interface UpstreamUser {
  sub: string;
  email: string;
}

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly userMessage: string,
  ) {
    super(message);
  }
}

export class UpstreamIdentityProvider {
  private discovery?: Promise<Discovery>;
  private jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly config: UpstreamConfig) {}

  private async metadata(): Promise<Discovery> {
    this.discovery ??= (async () => {
      const base = this.config.issuerUrl.replace(/\/$/, "");
      const response = await fetch(`${base}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`OIDC discovery failed: HTTP ${response.status}`);
      return (await response.json()) as Discovery;
    })().catch((error) => {
      this.discovery = undefined;
      throw error;
    });
    return this.discovery;
  }

  async authorizationUrl(params: { state: string; codeChallenge: string; nonce: string }): Promise<string> {
    const { authorization_endpoint } = await this.metadata();
    const url = new URL(authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", params.state);
    url.searchParams.set("nonce", params.nonce);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.href;
  }

  async exchangeCode(code: string, codeVerifier: string, nonce: string): Promise<UpstreamUser> {
    const meta = await this.metadata();
    const response = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.config.redirectUri,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code_verifier: codeVerifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new UpstreamError(`upstream token exchange failed: HTTP ${response.status}`, "Sign-in failed. Please try again.");
    }
    const tokens = (await response.json()) as { id_token?: string; access_token?: string };
    if (!tokens.id_token) {
      throw new UpstreamError("upstream token response had no id_token", "Sign-in failed. Please try again.");
    }

    this.jwks ??= createRemoteJWKSet(new URL(meta.jwks_uri));
    let claims: JWTPayload;
    try {
      ({ payload: claims } = await jwtVerify(tokens.id_token, this.jwks, {
        issuer: meta.issuer,
        audience: this.config.clientId,
      }));
    } catch (error) {
      throw new UpstreamError(
        `id_token verification failed: ${error instanceof Error ? error.message : "error"}`,
        "Sign-in failed. Please try again.",
      );
    }
    if (claims.nonce !== nonce) {
      throw new UpstreamError("id_token nonce mismatch", "Sign-in failed. Please try again.");
    }
    if (!claims.sub) {
      throw new UpstreamError("id_token has no sub", "Sign-in failed. Please try again.");
    }

    let email = typeof claims.email === "string" ? claims.email : undefined;
    let verified = claims.email_verified;
    if ((verified === undefined || !email) && tokens.access_token && meta.userinfo_endpoint) {
      const profile = await this.userinfo(meta.userinfo_endpoint, tokens.access_token);
      if (profile && (profile.sub ?? profile.id) === claims.sub) {
        email ??= typeof profile.email === "string" ? profile.email : undefined;
        verified ??= profile.email_verified;
      }
    }
    if (!email) {
      throw new UpstreamError("no email for upstream user", "Your account has no email address. Add one and try again.");
    }
    if (verified !== true && verified !== "true") {
      throw new UpstreamError(
        "upstream email not verified",
        "Your email address is not verified yet. Verify it at odds-api.io, then connect again.",
      );
    }
    return { sub: claims.sub, email };
  }

  private async userinfo(endpoint: string, accessToken: string): Promise<Record<string, unknown> | undefined> {
    try {
      const response = await fetch(endpoint, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      return response.ok ? ((await response.json()) as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
}
