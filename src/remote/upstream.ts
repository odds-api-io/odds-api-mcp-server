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
  // Present when the provider issued one (Kinde does for the `offline` scope).
  refreshToken?: string;
}

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly userMessage = "Sign-in failed. Please try again.",
  ) {
    super(message);
  }
}

const trimSlash = (value: string) => value.replace(/\/+$/, "");

export class UpstreamIdentityProvider {
  private discovery?: Promise<Discovery>;
  private jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly config: UpstreamConfig) {}

  private async metadata(): Promise<Discovery> {
    this.discovery ??= (async () => {
      const base = trimSlash(this.config.issuerUrl);
      const response = await fetch(`${base}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`OIDC discovery failed: HTTP ${response.status}`);
      const meta = (await response.json()) as Discovery;
      if (trimSlash(String(meta.issuer)) !== base) throw new Error("OIDC discovery issuer does not match the configured issuer");
      return meta;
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
    url.searchParams.set("scope", "openid email profile offline");
    url.searchParams.set("state", params.state);
    url.searchParams.set("nonce", params.nonce);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.href;
  }

  async exchangeCode(code: string, codeVerifier: string, nonce: string): Promise<UpstreamUser> {
    return this.tokenRequest(
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: this.config.redirectUri,
        code_verifier: codeVerifier,
      },
      { nonce },
    );
  }

  // Re-checks the user with the provider; fails when the provider refuses or the email is no longer verified.
  async refresh(refreshToken: string, expectedSub: string): Promise<UpstreamUser> {
    const user = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }, { expectedSub });
    return { ...user, refreshToken: user.refreshToken ?? refreshToken };
  }

  private async tokenRequest(
    params: Record<string, string>,
    expect: { nonce?: string; expectedSub?: string },
  ): Promise<UpstreamUser> {
    const meta = await this.metadata();
    const response = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ ...params, client_id: this.config.clientId, client_secret: this.config.clientSecret }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new UpstreamError(`upstream ${params.grant_type} failed: HTTP ${response.status}`);
    const tokens = (await response.json()) as { id_token?: string; access_token?: string; refresh_token?: string };

    let claims: JWTPayload = {};
    if (tokens.id_token) {
      claims = await this.verifyIdToken(meta, tokens.id_token);
      if (expect.nonce !== undefined && claims.nonce !== expect.nonce) throw new UpstreamError("id_token nonce mismatch");
    } else if (expect.nonce !== undefined) {
      throw new UpstreamError("upstream token response had no id_token");
    }

    let sub = typeof claims.sub === "string" ? claims.sub : undefined;
    let email = typeof claims.email === "string" ? claims.email : undefined;
    let verified = email ? claims.email_verified : undefined;
    if ((verified === undefined || !email || !sub) && tokens.access_token && meta.userinfo_endpoint) {
      const profile = await this.userinfo(meta.userinfo_endpoint, tokens.access_token);
      const profileSub = profile?.sub ?? profile?.id;
      if (profile && typeof profileSub === "string" && (!sub || profileSub === sub)) {
        sub ??= profileSub;
        if (!email && typeof profile.email === "string") {
          email = profile.email;
          verified = profile.email_verified;
        } else if (email && profile.email === email && verified === undefined) {
          verified = profile.email_verified;
        }
      }
    }

    if (!sub) throw new UpstreamError("no subject for upstream user");
    if (expect.expectedSub !== undefined && sub !== expect.expectedSub) throw new UpstreamError("upstream subject changed");
    if (!email) throw new UpstreamError("no email for upstream user", "Your account has no email address. Add one and try again.");
    if (verified !== true && verified !== "true") {
      throw new UpstreamError(
        "upstream email not verified",
        "Your email address is not verified yet. Verify it at odds-api.io, then connect again.",
      );
    }
    return { sub, email, refreshToken: tokens.refresh_token || undefined };
  }

  private async verifyIdToken(meta: Discovery, idToken: string): Promise<JWTPayload> {
    this.jwks ??= createRemoteJWKSet(new URL(meta.jwks_uri));
    try {
      const { payload } = await jwtVerify(idToken, this.jwks, { issuer: meta.issuer, audience: this.config.clientId });
      if (payload.azp !== undefined && payload.azp !== this.config.clientId) throw new Error("azp mismatch");
      return payload;
    } catch (error) {
      throw new UpstreamError(`id_token verification failed: ${error instanceof Error ? error.message : "error"}`);
    }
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
