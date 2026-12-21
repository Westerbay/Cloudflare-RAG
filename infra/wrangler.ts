import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promptAliases } from "./prompts.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const local = new URL("./wrangler.local.json", import.meta.url);
const config = existsSync(local) ? local : new URL("./wrangler.jsonc", import.meta.url);
const args = process.argv.slice(2);
// Wrangler resolves the README from cwd but the bundle from the config directory.
const outdir = args.indexOf("--outdir");
if (outdir >= 0 && args[outdir + 1]) args[outdir + 1] = resolve(root, args[outdir + 1]);
if ((args[0] === "dev" || args.includes("--remote") || (args[0] === "deploy" && !args.includes("--dry-run"))) && !existsSync(local)) {
  throw new Error("Run pnpm infra:setup --apply before remote operations; no resources were changed");
}
if (args[0] === "dev" || args[0] === "deploy" || (args[0] === "versions" && args[1] === "upload")) {
  const aliases = promptAliases(root);
  console.error(aliases.length ? "Using local prompt overrides" : "Using default prompts");
  args.push(...aliases);
}
const result = spawnSync(process.execPath, [
  `${root}node_modules/wrangler/bin/wrangler.js`, ...args, "--config", fileURLToPath(config),
], { cwd: root, stdio: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
