# Odds-API.io

Sports odds data from 500+ bookmakers across 37 sports: live and pre-match odds, odds summaries, line movements, dropping odds, closing odds, final results, same-game combination prices and golf outrights.

Install:

```
/plugin install odds-api --marketplace odds-api-io/odds-api-mcp-server
```

The plugin connects Claude Code to the hosted Odds-API.io MCP server at `https://mcp.odds-api.io/mcp` and adds an agent guide skill. Nothing runs on your machine. The first time a tool is used, Claude Code opens a browser window so you can sign in with your Odds-API.io account (OAuth); the server then uses the API key of that account, so a paid plan is needed. Run `/mcp` to sign in again or sign out.

The server is read-only apart from two tools that change your bookmaker selection: `select_bookmakers` and `clear_selected_bookmakers`.

To run the server locally instead, with an API key in `ODDS_API_KEY`, see the npm package `odds-api-mcp-server` and the setup in https://github.com/odds-api-io/odds-api-mcp-server.

Privacy policy: https://odds-api.io/privacy
