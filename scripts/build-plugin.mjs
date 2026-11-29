import { build } from "esbuild";
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "plugin");
const LIMIT = 256 * 1024;

// The SDK imports Ajv only to validate elicitation replies, which this server never requests.
const dropAjv = {
  name: "drop-ajv",
  setup(b) {
    b.onResolve({ filter: /validation\/ajv-provider\.js$/ }, () => ({ path: "ajv-provider", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents:
        'export class AjvJsonSchemaValidator { getValidator() { throw new Error("Elicitation is not supported"); } }',
    }));
  },
};

const stripShebang = {
  name: "strip-shebang",
  setup(b) {
    b.onLoad({ filter: /src[\\/]index\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace(/^#!.*\n/, ""),
      loader: "ts",
    }));
  },
};

const result = await build({
  absWorkingDir: root,
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  legalComments: "none",
  minifySyntax: true,
  minifyWhitespace: true,
  // In the plugin the key comes only from the plugin option, never the user's shell.
  define: { "process.env.ODDS_API_KEY": "process.env.CLAUDE_PLUGIN_OPTION_ODDS_API_KEY" },
  plugins: [dropAjv, stripShebang],
  outfile: "plugin/server/index.mjs",
  metafile: true,
});

const size = readFileSync(path.join(out, "server/index.mjs")).length;
console.log(`plugin/server/index.mjs ${size} bytes`);
if (size >= LIMIT) throw new Error(`Bundle is ${size} bytes; the plugin directory allows under ${LIMIT}`);

const skill = readFileSync(path.join(root, "skills/odds-api/SKILL.md"), "utf8");
const from = "The API key comes from the `ODDS_API_KEY` environment variable only;";
if (!skill.includes(from)) throw new Error("SKILL.md key sentence changed; update scripts/build-plugin.mjs");
mkdirSync(path.join(out, "skills/odds-api"), { recursive: true });
writeFileSync(
  path.join(out, "skills/odds-api/SKILL.md"),
  skill.replace(from, "The API key comes from the plugin's settings only;"),
);

const bundled = new Set(
  Object.entries(Object.values(result.metafile.outputs)[0].inputs)
    .filter(([, v]) => v.bytesInOutput > 0)
    .map(([k]) => k.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1])
    .filter(Boolean),
);
let notices = "# Third-party licenses\n\nBundled into `server/index.mjs`.\n";
for (const name of [...bundled].sort()) {
  const dir = path.join(root, "node_modules", name);
  const { version, license } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find((f) => /^licen[sc]e/i.test(f));
  if (!file) throw new Error(`No license file for ${name}`);
  notices += `\n## ${name} ${version} (${license})\n\n${readFileSync(path.join(dir, file), "utf8").trim()}\n`;
}
writeFileSync(path.join(out, "THIRD_PARTY_LICENSES.md"), notices);
