import { setApiBaseUrl } from "./server.js";
import { createApp } from "./remote/app.js";
import { KeyLookup } from "./remote/keyLookup.js";
import { RedisStore } from "./remote/store.js";
import { UpstreamIdentityProvider } from "./remote/upstream.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Error: ${name} environment variable is required`);
    process.exit(1);
  }
  return value;
}

if (process.env.ODDS_API_KEY) {
  console.error("Error: unset ODDS_API_KEY; the remote server uses each user's own key");
  process.exit(1);
}

function validJson(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    JSON.parse(value);
    return value.trim();
  } catch {
    console.error("Warning: GOOGLE_CONNECTED_APPS_JSON is not valid JSON; not serving it");
    return undefined;
  }
}

const publicUrl = required("PUBLIC_URL").replace(/\/+$/, "");
const tokenSecret = required("MCP_TOKEN_SECRET");
if (Buffer.byteLength(tokenSecret) < 32) {
  console.error("Error: MCP_TOKEN_SECRET must be at least 32 bytes");
  process.exit(1);
}

if (process.env.API_BASE_URL) setApiBaseUrl(process.env.API_BASE_URL);

const store = new RedisStore(required("REDIS_URL"), {
  ca: process.env.REDIS_TLS_CA,
  cert: process.env.REDIS_TLS_CERT,
  key: process.env.REDIS_TLS_KEY,
});

const app = createApp({
  publicUrl,
  tokenSecret,
  store,
  upstream: new UpstreamIdentityProvider({
    issuerUrl: required("KINDE_ISSUER_URL"),
    clientId: required("KINDE_CLIENT_ID"),
    clientSecret: required("KINDE_CLIENT_SECRET"),
    redirectUri: `${publicUrl}/oauth/callback`,
  }),
  keyLookup: new KeyLookup({ url: required("KEY_LOOKUP_URL"), secret: required("KEY_LOOKUP_SECRET") }),
  domainVerification: {
    openaiAppsChallenge: process.env.OPENAI_APPS_CHALLENGE?.trim() || undefined,
    googleConnectedAppsJson: validJson(process.env.GOOGLE_CONNECTED_APPS_JSON),
    museChallengeTokens: (process.env.MUSE_CHALLENGE_TOKENS ?? "")
      .split(",")
      .map((token) => token.trim())
      .filter(Boolean),
  },
});

const port = Number(process.env.PORT ?? 8080);
const server = app.listen(port, () => {
  console.error(`Odds-API.io MCP Server listening on port ${port} (${publicUrl}/mcp)`);
});

function shutdown() {
  server.close(() => {
    void store.close().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
