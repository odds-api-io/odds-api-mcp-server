#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, redact } from "./server.js";

async function main() {
  if (!process.env.ODDS_API_KEY) {
    console.error("Error: ODDS_API_KEY environment variable is required");
    process.exit(1);
  }

  await createServer().connect(new StdioServerTransport());
  console.error("Odds-API.io MCP Server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error:", redact(String(error)));
  process.exit(1);
});
