# Changelog

## Unreleased

- Docs: the extension description counts 37 sports (it said 34). The Docker image carries OCI labels with the current coverage. The outdated 1.8.2 `.mcpb` bundle is no longer kept in the repository; each release attaches a fresh one.

## 1.10.6 (2026-12-11)

- Docs: bookmaker trademark notice. Metadata: drop bookmaker brand keywords.

## 1.10.5 (2026-12-08)

- Docs: updated the bookmaker names used in examples, and the package keywords. No changes to tools.

## 1.10.4 (2026-12-08)

- `get_usage` reports the hourly limit on the hosted server again. When no call has been made yet in the session, it now calls `get_leagues` for football instead of `get_sports`: the sports list is not rate-limited, so it carries no rate-limit headers, and on the hosted server every request starts a new session.

## 1.10.3 (2026-12-08)

- Errors and guidance no longer link to pricing or upgrade pages, in hosted and local mode. Without an active plan the hosted server says: "This account has no active Odds-API.io plan. Check the plan in your Odds-API.io account." Purchase links in API error messages are removed before they reach the model.
- Same-game combination tools are titled as quotes ("List bookmakers that quote same-game combinations", "Get selections for same-game combination quotes").
- Hosted mode serves directory domain-verification files from environment variables: `/.well-known/openai-apps-challenge` (`OPENAI_APPS_CHALLENGE`), `/.well-known/google-connected-apps` (`GOOGLE_CONNECTED_APPS_JSON`) and `/.well-known/muse-challenge/<token>` (`MUSE_CHALLENGE_TOKENS`, comma-separated). Each answers 404 when unset.

## 1.10.2 (2026-12-08)

- `server.json` now has a `title` ("Odds-API.io") and `icons` (512x512 PNG and SVG), using the 2025-12-11 registry schema.
- The server reports the same title, icons and website in its `serverInfo` when a client connects.

## 1.10.1 (2026-12-07)

- Tool descriptions read as sports data throughout. `get_price_gaps` describes the gap size as a percentage without naming the response's stake fields; `get_prices_above_fair` describes the outcome side and the ratio of price to fair estimate; `get_dropping_odds` refers to market-leading bookmakers; the minimum gap argument is described as a gap size. The same wording is in SKILL.md, the README and `manifest.json`. Tool names, arguments and responses are unchanged.
- Claude Code plugin: now connects to the hosted server at `https://mcp.odds-api.io/mcp` (sign in with your Odds-API.io account) instead of running a bundled local server, so it no longer asks for an API key. The local server is still available through npm (`npx -y odds-api-mcp-server`).
- Cursor plugin: `.cursor-plugin/plugin.json` adds the hosted server and the agent guide skill to Cursor.
- `npm run build:plugin` now only regenerates the plugin's copy of the agent guide.

## 1.10.0 (2026-12-07)

- Hosted connector at `https://mcp.odds-api.io/mcp`: sign in with your Odds-API.io account from Claude, ChatGPT, Cursor, VS Code and other clients that support remote MCP servers. Listed in `server.json` as a `streamable-http` remote. Setup: https://docs.odds-api.io/mcp-connector.
- Remote mode: `node dist/http.js` serves the tools over Streamable HTTP at `/mcp` with OAuth 2.1 (dynamic client registration, PKCE, refresh token rotation) and sign-in through an upstream OpenID Connect provider. A raw API key also works as a bearer token. The stdio server is unchanged.
- Renamed tools: `get_value_bets` is now `get_prices_above_fair`, `get_arbitrage_bets` is `get_price_gaps` and `grade_bets` is `grade_selections`; the `settle_bets` prompt is `grade_selections` and its `bets` argument is `selections`. The old names still work when called but are no longer listed. Titles and descriptions now describe the data neutrally (prices above fair odds, cross-bookmaker price gaps, grading selections). Arguments are unchanged.
- Same-game parlay tools keep their names (`list_sgp_bookmakers`, `get_sgp_legs`, `quote_sgp`) but are now described as same-game combination pricing: price quotes for combining selections from one event. They return a price and place nothing.

## 1.9.3 (2026-11-29)

- Claude Code plugin: install with `/plugin install odds-api --marketplace odds-api-io/odds-api-mcp-server`. It lives in `plugin/`, runs a bundled server instead of downloading it with `npx`, and asks for the API key when enabled.
- The server uses the SDK's low-level `Server` class. Tools, prompts and resources are unchanged.

## 1.9.2 (2026-11-26)

- Docs: coverage is now 37 sports in the package, registry and extension descriptions, server instructions, README and skill.

## 1.9.1 (2026-11-20)

- Docs: coverage is now 500+ bookmakers in the package, registry and extension descriptions, server instructions, README and skill.
- Fix: the MCP registry description is under 100 characters.

## 1.9.0 (2026-11-19)

### Added
- `list_sgp_bookmakers`, `get_sgp_legs` and `quote_sgp` for same game parlays (36 tools, up from 33). List the bookmakers, copy `legId` values from the legs of an event, then quote 2 to 10 legs at each bookmaker. `get_sgp_legs` also returns, per requested bookmaker, whether its legs could be checked. Each bookmaker answers a quote with a status, `retryable` and `nextAction`; `reason` is a sentence for display. Included in all paid plans.

## 1.8.4 (2026-11-13)

- Docs: the `markets` parameter description and the README link to the market reference at https://odds-api.io/markets; the README links bookmaker coverage at https://odds-api.io/sportsbooks#coverage.

## 1.8.3

First release published from GitHub Actions with npm/PyPI trusted publishing and provenance. No code changes.

## 1.8.2 (2026-11-06)

### Fixed
- `get_value_bets` described `expectedValue` as `(probability x odds) - 1`. It is bookmaker/fair x 100; edge % = `expectedValue - 100` (103.42 is a 3.42% edge). The tool description, the odds-api skill and the README now say so.
- `get_arbitrage_bets` now states that `profitMargin` is already a percentage (2.48 means 2.48%).

## 1.8.1

Republish of 1.8.0 (same code). 1.8.0 was staged on npm and not published.

## 1.8.0 (2026-11-06)

Covers every public Odds-API.io v3 REST endpoint (33 tools, up from 25).

### Added
- `get_odds_summary`: best, average, median, worst and fair price per line across bookmakers, for one event or up to 10.
- `get_closing_lines`: closing odds for every settled event across up to 10 leagues and 366 days.
- `search_historical_events`: finished events by team name.
- `list_outrights`, `get_outright_odds`, `get_outright_results`: golf outrights (Winner, Top 5/10/20, Top N (Incl. Ties), Make Cut). `get_outright_odds` takes `markets` and `maxRunners` filters. A 403 from a key without the Outrights add-on is passed through with the API's message.
- `get_mappings`: bookmaker event, market and outcome ids (Polymarket, Kalshi), lookup or cursor-paged bulk sync.
- `get_usage`: hourly request limit, remaining requests and reset time from the API's rate-limit headers.
- `markets` on `get_odds`, `get_multi_odds` and `get_historical_odds`.
- `status` (upcoming or live) on `search_events`; `sport` and `league` on `get_value_bets`; `sport`, `league`, `markets`, `minProfit` and `allCombinations` on `get_arbitrage_bets`; `limit` on `get_updated_odds`.
- `fields` and `maxResults` on list tools to trim large responses.
- Tool titles and annotations: `readOnlyHint` on every read tool, `destructiveHint` on `clear_selected_bookmakers`, `idempotentHint` on both selection tools.
- Server `instructions`, an agent guide at `skills/odds-api/SKILL.md` (also the `odds-api://guide` resource) and three prompts: `compare_odds`, `settle_bets`, `golf_outrights`.

### Changed
- Default base URL is `https://api.odds-api.io/v3`.
- Tool descriptions say which tool to call first, which plan or add-on a tool needs and what it returns.
- Responses are compact JSON.
- Errors keep the API's message and add guidance: 403 and 429 tell the agent not to retry, 429 includes the reset time.
- The API key is masked in every output and error.
- `get_markets` no longer requires `sport` (omit it for every sport).
- `get_updated_odds` allows up to 40 markets; `get_events` lists the `cancelled` status; `get_bookmakers` documents `status` and `reason`.
- `grade_bets` selections no longer require `side`, so labelled markets (correct score, exact goals) can be graded.
- Score descriptions use the period keys `p1..pN`, `ft`, `ot`, `ap`; the older `period1`, `overtime`, `penalties` and `fulltime` keys stop on 12 November 2026.
