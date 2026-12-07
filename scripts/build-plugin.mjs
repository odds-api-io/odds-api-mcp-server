import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(path.join(root, "skills/odds-api/SKILL.md"), "utf8");
const from = "The API key comes from the `ODDS_API_KEY` environment variable only;";
if (!skill.includes(from)) throw new Error("SKILL.md key sentence changed; update scripts/build-plugin.mjs");

const out = path.join(root, "plugin/skills/odds-api");
mkdirSync(out, { recursive: true });
writeFileSync(
  path.join(out, "SKILL.md"),
  skill.replace(from, "The API key comes from the user's Odds-API.io sign-in to the hosted server;"),
);
