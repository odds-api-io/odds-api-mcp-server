# Odds-API.io MCP Server

[![npm version](https://img.shields.io/npm/v/odds-api-mcp-server)](https://www.npmjs.com/package/odds-api-mcp-server) [![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![Glama MCP server](https://glama.ai/mcp/servers/odds-api-io/odds-api-mcp-server/badge)](https://glama.ai/mcp/servers/odds-api-io/odds-api-mcp-server)

MCP server for the [Odds-API.io](https://odds-api.io) sports odds data API. It gives Claude, Cursor, VS Code and other AI agents live and pre-match odds from [500+ bookmakers](https://odds-api.io/sportsbooks#coverage) across 37 sports, plus odds summaries, line movements, closing odds, final results, same-game combination prices, golf outrights, prices above fair odds, cross-bookmaker price gaps and dropping odds.

## Quickstart

1. Get an API key at [odds-api.io/pricing](https://odds-api.io/pricing?ref=npm).
2. Add the server to Claude Code:

   ```bash
   claude mcp add odds-api --env ODDS_API_KEY="your-api-key" -- npx -y odds-api-mcp-server
   ```

3. Ask: "Show me upcoming Premier League matches with Bet365 odds."

Setup for Claude Desktop, Cursor and VS Code is below.

## Hosted connector

No install needed: connect any client that supports remote MCP servers to

```
https://mcp.odds-api.io/mcp
```

and sign in with your Odds-API.io account when asked. The connector uses the API key of the account you sign in with, so you need a paid plan. Setup steps for a Claude custom connector, ChatGPT, Cursor and VS Code are at [docs.odds-api.io/mcp-connector](https://docs.odds-api.io/mcp-connector).

- **Cursor** (`~/.cursor/mcp.json`): `{ "mcpServers": { "odds-api": { "url": "https://mcp.odds-api.io/mcp" } } }`
- **VS Code** (`.vscode/mcp.json`): `{ "servers": { "odds-api": { "type": "http", "url": "https://mcp.odds-api.io/mcp" } } }`

Clients without OAuth support can send the API key as `Authorization: Bearer <your-api-key>` instead.

## Get an API key

The server needs an Odds-API.io API key from a paid plan. Choose a plan at [odds-api.io/pricing](https://odds-api.io/pricing?ref=npm), then pass the key as the `ODDS_API_KEY` environment variable.

## Documentation

- [Build with AI: llms.txt, OpenAPI spec and setup for Claude, Cursor and Copilot](https://docs.odds-api.io/ai-vibe-coding)
- [MCP server setup in the SDK guide](https://docs.odds-api.io/guides/sdks#mcp-server-ai-tools)
- [Quickstart: make your first request](https://docs.odds-api.io/quickstart)
- [Full API reference](https://docs.odds-api.io/api-reference/introduction)

## Features

- **36 tools covering every public Odds-API.io v3 REST endpoint**: sports, markets, events, odds, odds summaries, line movements, prices above fair odds, cross-bookmaker price gaps, dropping odds, historical events and odds, closing lines, result grading, same-game combination prices, golf outrights, participants, bookmaker id mappings and request quota. The WebSocket stream and the participant logo image are not tools; use the REST equivalents.
- **Built for agents**: every tool says what to call first, what plan or add-on it needs and what it returns. Read tools carry `readOnlyHint`; only `select_bookmakers` and `clear_selected_bookmakers` change anything.
- **Small responses**: compact JSON, a `markets` filter on every odds tool (market names per sport: [odds-api.io/markets](https://odds-api.io/markets)), and `fields` / `maxResults` on list tools.
- **Clear errors**: a 403 (missing plan or add-on) or 429 (hourly limit) comes back with the API's own message and an instruction not to retry blindly.
- **Key safety**: the key is read from `ODDS_API_KEY` only. No tool takes it as an argument, and it is masked as `***` in every output and error.
- **Agent guide** in [`skills/odds-api/SKILL.md`](skills/odds-api/SKILL.md): call order, caching, quotas and 429 handling. Also served as the `odds-api://guide` resource and, in short form, as the server's `instructions`.

## Install in your client

### Claude Code plugin

The plugin connects Claude Code to the hosted server at `https://mcp.odds-api.io/mcp` and adds the agent guide skill. Nothing runs locally: sign in with your Odds-API.io account when Claude Code asks (or run `/mcp`).

```
/plugin install odds-api --marketplace odds-api-io/odds-api-mcp-server
```

On Claude Code older than 2.1.275, run `/plugin marketplace add odds-api-io/odds-api-mcp-server` first, then `/plugin install odds-api@odds-api-io`. To run the server locally with an API key instead, use the [Claude Code CLI](#claude-code-cli) setup below.

### Cursor plugin

The repository is also a Cursor plugin (`.cursor-plugin/plugin.json`): it adds the hosted server and the agent guide skill. Sign in with your Odds-API.io account when Cursor asks. To try it before it is listed in the Cursor marketplace, clone the repository into `~/.cursor/plugins/local/odds-api` and reload the window. To use only the server, see the Cursor line under [Hosted connector](#hosted-connector), or the local [Cursor](#cursor) setup with `npx`.

### One-Click Install (Claude Desktop)

Download the latest `.mcpb` file from [Releases](https://github.com/odds-api-io/odds-api-mcp-server/releases/latest) and open it. Claude Desktop will prompt you for your API key.

### Claude Code CLI

```bash
claude mcp add odds-api --env ODDS_API_KEY="your-api-key" -- npx -y odds-api-mcp-server
```

### Claude Desktop

Add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows):

```json
{
  "mcpServers": {
    "odds-api": {
      "command": "npx",
      "args": ["-y", "odds-api-mcp-server"],
      "env": {
        "ODDS_API_KEY": "your-api-key"
      }
    }
  }
}
```

### Cursor

Add to your Cursor MCP settings (`.cursor/mcp.json` in your project or global config):

```json
{
  "mcpServers": {
    "odds-api": {
      "command": "npx",
      "args": ["-y", "odds-api-mcp-server"],
      "env": {
        "ODDS_API_KEY": "your-api-key"
      }
    }
  }
}
```

### VS Code

Add to your VS Code settings (`.vscode/mcp.json`):

```json
{
  "servers": {
    "odds-api": {
      "command": "npx",
      "args": ["-y", "odds-api-mcp-server"],
      "env": {
        "ODDS_API_KEY": "your-api-key"
      }
    }
  }
}
```

### Global Install (alternative)

```bash
npm install -g odds-api-mcp-server
```

Then use `odds-api-mcp-server` as the command instead of `npx -y odds-api-mcp-server`.

## Configuration

| Variable | Required | Description |
|----------|----------|-------------|
| `ODDS_API_KEY` | Yes | Your API key from a paid plan at [odds-api.io/pricing](https://odds-api.io/pricing?ref=npm) |

Requests go to `https://api.odds-api.io/v3`. Each tool call is one API request against your hourly limit (multi-event tools count as one).

## Remote server (Streamable HTTP with OAuth)

`node dist/http.js` runs the same tools as a remote MCP server for clients that connect over HTTP, such as Claude and ChatGPT connectors. It serves Streamable HTTP at `/mcp` in stateless mode (every request is independent, so instances scale horizontally without sticky sessions; `GET` and `DELETE` on `/mcp` answer 405, and responses are plain JSON rather than SSE streams).

The server is its own OAuth 2.1 authorization server and lets users sign in with their Odds-API.io account through an upstream OpenID Connect provider:

- Discovery: `/.well-known/oauth-protected-resource` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414). A request to `/mcp` without a token gets a 401 with `WWW-Authenticate: Bearer resource_metadata=...`.
- Dynamic client registration at `/register` (RFC 7591), `/authorize` (PKCE S256 required), `/token` (authorization code and refresh token grants) and `/revoke`. Redirect URIs must use https, except on localhost.
- Access tokens are short-lived signed JWTs; refresh tokens are opaque, stored hashed and rotated on every use.
- After sign-in the server looks up the user's Odds-API.io key by email and uses it for their tool calls. Users without an active plan get a message asking them to check the plan in their Odds-API.io account.
- Clients that do not do OAuth can send an Odds-API.io key directly as `Authorization: Bearer <api-key>`.

| Variable | Required | Description |
|----------|----------|-------------|
| `PUBLIC_URL` | Yes | Public base URL, e.g. `https://mcp.odds-api.io` |
| `PORT` | No | Listen port (default 8080) |
| `KINDE_ISSUER_URL` | Yes | Issuer URL of the upstream OpenID Connect provider |
| `KINDE_CLIENT_ID`, `KINDE_CLIENT_SECRET` | Yes | Upstream client credentials; the redirect URI is `${PUBLIC_URL}/oauth/callback` |
| `REDIS_URL` | Yes | Redis for clients, codes and refresh tokens (keys are prefixed `mcp:`); `rediss://` for TLS |
| `REDIS_TLS_CA`, `REDIS_TLS_CERT`, `REDIS_TLS_KEY` | No | Paths to TLS files for Redis |
| `MCP_TOKEN_SECRET` | Yes | Secret for signing access tokens, at least 32 bytes |
| `KEY_LOOKUP_URL`, `KEY_LOOKUP_SECRET` | Yes | Endpoint that returns `{"apiKey": string \| null, "plan": string \| null}` for `?email=`, called with `Authorization: Bearer <secret>` |
| `API_BASE_URL` | No | Odds-API.io base URL (default `https://api.odds-api.io/v3`) |
| `OPENAI_APPS_CHALLENGE` | No | Token served as plain text at `/.well-known/openai-apps-challenge` |
| `GOOGLE_CONNECTED_APPS_JSON` | No | JSON served at `/.well-known/google-connected-apps` |
| `MUSE_CHALLENGE_TOKENS` | No | Comma-separated tokens; `/.well-known/muse-challenge/<token>` returns the token when it is listed |

`GET /healthz` is a liveness check and `GET /readyz` also checks Redis. The Docker image runs the stdio server by default; run `node dist/http.js` as the command for the remote server.

## Available Tools

The former names `get_value_bets`, `get_arbitrage_bets` and `grade_bets` (and the `settle_bets` prompt) still work when called, but are no longer listed.

### Catalogue

| Tool | Description |
|------|-------------|
| `get_sports` | List sports and their slugs. Call first |
| `get_leagues` | Leagues for a sport (`all` includes leagues without events) |
| `get_markets` | Exact market names per sport, with shape, period and prematch/live flags |
| `get_bookmakers` | All bookmakers with `status` (ok, degraded, down) and `reason` |
| `get_selected_bookmakers` | Bookmakers selected on your key |
| `select_bookmakers` | Add bookmakers to your selection (writes) |
| `clear_selected_bookmakers` | Clear your selection, once per 12h (destructive) |

### Events

| Tool | Description |
|------|-------------|
| `get_events` | Events with league, status (pending, live, settled, cancelled), date, participant and bookmaker filters, `limit`/`skip` |
| `get_event` | One event with scores and live clock |
| `get_live_events` | Events in play now |
| `search_events` | Search by team or league name, `status` upcoming or live |

### Odds

| Tool | Description |
|------|-------------|
| `get_odds` | Odds for one event; pass `markets` (max 40) to keep it small |
| `get_multi_odds` | Odds for up to 10 events in one request, with `markets` |
| `get_odds_summary` | Best, average, median, worst and fair price per line across bookmakers, for one or up to 10 events (Growth plan and above) |
| `get_odds_movements` | Opening, latest and every change for one market at one bookmaker |
| `get_updated_odds` | Odds changed since a timestamp, for named markets (max 40), with `limit` |

### Analysis

| Tool | Description |
|------|-------------|
| `get_prices_above_fair` | Prices above a fair-odds estimate for a bookmaker, by sport and league. The ratio field `expectedValue` is price/fair x 100, so the gap to fair in % = `expectedValue - 100` |
| `get_price_gaps` | Cross-bookmaker price gaps where the combined implied probability is under 100%, filtered by `sport`, `league`, `markets`, minimum gap size and `allCombinations`. The gap size is already a percentage |
| `get_dropping_odds` | Biggest drops at market-leading bookmakers by sport, league, market and time window |

### Historical and closing lines

| Tool | Description |
|------|-------------|
| `get_historical_events` | Finished events for a league and date range |
| `search_historical_events` | Finished events by team name |
| `get_historical_odds` | Closing odds and final score for one event, with `markets` |
| `get_closing_lines` | Closing odds for every settled event across up to 10 leagues and 366 days |

### Settlement

| Tool | Description |
|------|-------------|
| `get_settlements` | Status, final score and `final` flag for up to 50 events |
| `grade_selections` | Grade up to 50 selections as won, lost, void, half won, half lost, pending or ungradeable |

### Same-game combinations

Included in all paid plans. `list_sgp_bookmakers` (`GET /v3/sgp/bookmakers`) returns the bookmakers that quote same-game combinations right now; more are being added.

| Tool | Description |
|------|-------------|
| `list_sgp_bookmakers` | Bookmakers that can quote same-game combinations, with sports, max legs and status |
| `get_sgp_legs` | Legs of one pre-match event that can go into a combination, with `legId`, per-bookmaker eligibility and whether each bookmaker could be checked |
| `quote_sgp` | Each bookmaker's price for 2 to 10 legs, with status, next action and betslip links |

### Outrights (golf)

| Tool | Description |
|------|-------------|
| `list_outrights` | Tournaments for a sport (golf: PGA Tour, DP World Tour, LIV Golf, majors) |
| `get_outright_odds` | Winner, Top 5/10/20, Top N (Incl. Ties) and Make Cut odds, with `markets` and `maxRunners` filters |
| `get_outright_results` | Positions, cut status and winners per market |

### Participants and mappings

| Tool | Description |
|------|-------------|
| `get_participants` | Teams or players for a sport |
| `get_participant` | One team or player by ID |
| `get_mappings` | Our events and selections mapped to bookmaker ids (Polymarket, Kalshi), lookup or bulk sync with cursor |

### Account and reference

| Tool | Description |
|------|-------------|
| `get_usage` | Hourly request limit, remaining requests and reset time |
| `get_documentation` | Fetch the full API documentation |

## Outrights

Golf outright odds and results are the Outrights add-on on paid plans. Call `list_outrights` with `sport: "golf"` for tournament ids, then `get_outright_odds` with the id and your bookmakers. Markets: `Winner`, `Top 5`, `Top 10`, `Top 20` (boundary ties under the bookmaker's dead-heat rules), `Top 5 (Incl. Ties)`, `Top 10 (Incl. Ties)`, `Top 20 (Incl. Ties)` (ties paid in full) and `Make Cut` (only for events with a cut). A full field is 150+ golfers per market, so pass `markets` and `maxRunners`. `get_outright_results` lists every golfer's position and the winners per market once the tournament is settled.

Without the add-on the API answers 403 with a link to enable it; the server passes that message through and tells the agent to relay it rather than retry.

## Closing lines

`get_closing_lines` returns closing odds for every settled event across up to 10 leagues in one request, over up to 366 days, so a season fits in one sweep (100 events per response; page with `limit` and `skip`). Use it for closing line value (CLV) and model backtests. For a single match use `search_historical_events` and `get_historical_odds`. Paid plans.

## Prompts

| Prompt | Description |
|--------|-------------|
| `compare_odds` | Find a match and compare prices across your bookmakers |
| `grade_selections` | Grade a list of selections against final results |
| `golf_outrights` | Show golf tournament prices for a market |

## Resources

| Resource URI | Description |
|-------------|-------------|
| `odds-api://guide` | Agent guide: call order, caching, quotas, errors |
| `odds-api://documentation` | Complete API documentation |
| `odds-api://openapi` | OpenAPI specification |

## Example Usage

Once configured, ask your AI assistant things like:

- "Show me upcoming Premier League matches"
- "Get ML and totals odds for the next Arsenal match from Bet365 and SingBet"
- "Where is the best price on the Lakers game, and what is the fair price?"
- "Which Bet365 baseball prices are above the fair price?"
- "Where do Bet365 and Unibet football prices differ by more than 1%?"
- "Show me how the spread moved for event 12345"
- "Give me Premier League closing lines for last season from Bet365"
- "How did these three selections grade?"
- "Who is favourite to win the next PGA Tour event, and what are the Top 10 prices?"
- "How many requests do I have left this hour?"

## Development

```bash
git clone https://github.com/odds-api-io/odds-api-mcp-server
cd odds-api-mcp-server
npm install
npm run build
npm test
```

## License

MIT

Odds-API.io is an independent data service, not affiliated with, endorsed or sponsored by any bookmaker. Bookmaker names identify the source of the prices and belong to their owners.

## Links

- [Odds-API.io](https://odds-api.io) - Main website
- [Documentation](https://docs.odds-api.io) - API docs and guides
- [API Reference](https://api.odds-api.io/v3/docs/index.html) - Swagger/OpenAPI
- [npm](https://www.npmjs.com/package/odds-api-mcp-server) - Package registry
