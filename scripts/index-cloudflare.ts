import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { corpusSchema, documentPathSchema } from "@small-rag/contracts/corpus";
import { cloudflareClient, type CloudflareClient } from "../infra/cloudflare-api.ts";
import { cloudflareConfigSchema } from "../infra/config.ts";
import { documentOperations } from "./modules/documents/application/manage.ts";
import { checkRecipe } from "./modules/documents/domain/recipe.ts";
import { d1Documents } from "./modules/documents/infrastructure/d1.ts";
import { embedDocument } from "./modules/documents/infrastructure/embeddings.ts";
import { exportCorpus } from "./modules/documents/infrastructure/export.ts";
import { identify } from "./modules/documents/infrastructure/identity.ts";
import { vectorize } from "./modules/documents/infrastructure/vectorize.ts";
import { execute } from "./modules/documents/presentation/cli.ts";

interface PublishOptions { pause?: (milliseconds: number) => Promise<void> }
interface Connection { client: CloudflareClient; config: unknown }

export function validateCorpus(raw: unknown) {
  return checkRecipe(corpusSchema.parse(raw));
}

async function connectCloudflare(): Promise<Connection> {
  const config = JSON.parse(await readFile(new URL("../infra/wrangler.local.json", import.meta.url), "utf8"));
  return { client: cloudflareClient(), config };
}

function documents({ client, config: rawConfig }: Connection, options: PublishOptions = {}) {
  const config = cloudflareConfigSchema.parse(rawConfig);
  const database = config.d1_databases[0].database_id;
  if (config.account_id !== client.account || !/^[a-f0-9-]{36}$/i.test(database)
      || database === "00000000-0000-0000-0000-000000000000") throw new Error("Run infra setup for this account first");
  return documentOperations({
    store: d1Documents(client, database),
    index: vectorize(client, config.vectorize[0].index_name, options.pause),
    embed: (text: string) => embedDocument(client, text),
    identify,
  });
}

export async function publishCorpus(client: CloudflareClient, config: unknown, rawCorpus: unknown, options: PublishOptions = {}) {
  const corpus = validateCorpus(rawCorpus);
  return documents({ client, config }, options).publish({ corpus });
}

export async function deleteDocument(client: CloudflareClient, config: unknown, path: string, preview = false) {
  const remove = documentPathSchema.parse(path);
  return documents({ client, config }).publish({ remove }, preview);
}

export async function listDocuments(client: CloudflareClient, config: unknown) {
  return documents({ client, config }).list();
}

export async function runCommand(args: string[], connect = connectCloudflare) {
  return execute(args, { exportCorpus, connect: async () => documents(await connect()) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCommand(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    console.error(error instanceof Error ? error.message : "Corpus command failed");
    process.exitCode = 1;
  });
}
