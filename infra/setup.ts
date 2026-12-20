import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { DIMENSIONS } from "@small-rag/contracts/config";
import { cloudflareClient, type CloudflareClient } from "./cloudflare-api.ts";
import { cloudflareConfigSchema } from "./config.ts";

const databaseSchema = z.object({ name: z.string(), uuid: z.string().uuid() });
const indexSchema = z.object({ config: z.object({ dimensions: z.number(), metric: z.string() }) });

async function ensureDatabase(client: CloudflareClient, name: string | undefined) {
  for (let page = 1; page <= 100; page++) {
    const entries = z.array(databaseSchema).parse(await client.call(`/d1/database?per_page=100&page=${page}`));
    const found = entries.filter(item => item.name === name);
    if (found.length > 1) throw new Error("More than one D1 database matches the configured name");
    if (found.length) return found[0];
    if (entries.length < 100) break;
    if (page === 100) throw new Error("D1 listing exceeded the safe pagination limit");
  }
  return databaseSchema.parse(await client.call("/d1/database", {
    method: "POST", body: JSON.stringify({ name }),
  }));
}

async function ensureVectorIndex(client: CloudflareClient, vectorName: string) {
  const path = `/vectorize/v2/indexes/${encodeURIComponent(vectorName)}`;
  const rawIndex = await client.call(path, { allowNotFound: true });
  const index = rawIndex === null ? null : indexSchema.parse(rawIndex);
  if (index) {
    if (index.config.dimensions !== DIMENSIONS || index.config.metric !== "cosine") {
      throw new Error("Existing Vectorize index has incompatible dimensions or metric; it was not replaced");
    }
  } else {
    await client.call("/vectorize/v2/indexes", {
      method: "POST", body: JSON.stringify({ name: vectorName, config: { dimensions: DIMENSIONS, metric: "cosine" } }),
    });
  }
}

export async function provision(client: CloudflareClient, rawTemplate: unknown) {
  const template = cloudflareConfigSchema.parse(rawTemplate);
  const desired = template.d1_databases[0];
  const database = await ensureDatabase(client, desired.database_name);
  await ensureVectorIndex(client, template.vectorize[0].index_name);
  return { ...template, account_id: client.account,
    d1_databases: [{ ...desired, database_id: database.uuid }] };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("Usage: pnpm infra:setup [--apply]");
  const template = JSON.parse(await readFile(new URL("./wrangler.jsonc", import.meta.url), "utf8"));
  if (!args.includes("--apply")) {
    console.log(`Plan: reuse or create D1 'small-rag' and Vectorize 'small-rag' (${DIMENSIONS} dimensions, cosine).`);
    console.log("Write non-secret IDs to ignored infra/wrangler.local.json. No subscriptions, secrets, migrations or deployments are changed.");
    console.log("Use --apply to execute against CLOUDFLARE_ACCOUNT_ID with CLOUDFLARE_API_TOKEN.");
    return;
  }
  const config = await provision(cloudflareClient(), template);
  await writeFile(new URL("./wrangler.local.json", import.meta.url), JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  console.log("Infrastructure bindings saved to infra/wrangler.local.json. Billing plan was not changed.");
  console.log("Next: pnpm db:migrate:remote; pnpm corpus:index --apply; pnpm deploy.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : "Infrastructure setup failed"); process.exitCode = 1; });
}
