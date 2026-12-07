# Odds-API.io

Sports betting odds from 500+ bookmakers across 37 sports: odds comparison, line movements, value bets, arbitrage, dropping odds, closing lines, bet settlement, same-game combinations and golf outrights.

The plugin runs a local MCP server and adds an agent guide skill. It needs an Odds-API.io API key and Node.js 18 or later. Claude Code asks for the key when you enable the plugin and stores it as a sensitive setting. The server sends it only to api.odds-api.io, and also reads public documentation from docs.odds-api.io.

The server does not place bets. Two tools change your account: `select_bookmakers` and `clear_selected_bookmakers`.

`server/index.mjs` is built from `src/` in https://github.com/odds-api-io/odds-api-mcp-server with `npm run build:plugin`. Licenses of bundled packages are in `THIRD_PARTY_LICENSES.md`.

Privacy policy: https://odds-api.io/privacy
