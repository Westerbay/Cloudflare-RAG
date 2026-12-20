import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseCommand } from "./corpus/command.ts";
import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import { documentPathSchema, corpusSchema, recipeSchema, EMBEDDING_RECIPE, EXTRACTION_RECIPE, type Corpus } from "@small-rag/contracts/corpus";
import { cloudflareClient, type CloudflareClient } from "./cloudflare-api.ts";
import { cloudflareConfigSchema } from "../infra/config.ts";
import { exportCorpus } from "./corpus/export.ts";
import { d1Documents } from "./corpus/d1.ts";
import { vectorize } from "./corpus/vectorize.ts";
import { cleanVectors, publish } from "./corpus/publish.ts";
import type { DocumentChange } from "./corpus/documents.ts";

interface PublishOptions { pause?: (milliseconds: number) => Promise<void> }
interface Connection { client: CloudflareClient; config: unknown }

function checkRecipe(corpus: Corpus) {
  const recipe = recipeSchema.parse(JSON.parse(corpus.recipe));
  if (recipe.embedding_model !== EMBEDDING_MODEL) throw new Error("Export recipe has an incompatible embedding model");
  if (recipe.embedding_recipe !== EMBEDDING_RECIPE) throw new Error("Export recipe has an incompatible embedding representation. Re-export the corpus.");
  if (recipe.corpus !== EXTRACTION_RECIPE) throw new Error("Export recipe has an incompatible extraction version. Re-export the corpus.");
  return corpus;
}

export function validateCorpus(raw: unknown) {
  return checkRecipe(corpusSchema.parse(raw));
}

async function connectCloudflare(): Promise<Connection> {
  const config = JSON.parse(await readFile(new URL("../infra/wrangler.local.json", import.meta.url), "utf8"));
  return { client: cloudflareClient(), config };
}

function adapters({ client, config: rawConfig }: Connection, options: PublishOptions = {}) {
  const config = cloudflareConfigSchema.parse(rawConfig);
  const database = config.d1_databases[0].database_id;
  if (config.account_id !== client.account || !/^[a-f0-9-]{36}$/i.test(database)
      || database === "00000000-0000-0000-0000-000000000000") throw new Error("Run infra setup for this account first");
  return { store: d1Documents(client, database), index: vectorize(client, config.vectorize[0].index_name, options.pause) };
}

export async function publishCorpus(client: CloudflareClient, config: unknown, rawCorpus: unknown, options: PublishOptions = {}) {
  const corpus = validateCorpus(rawCorpus);
  const { store, index } = adapters({ client, config }, options);
  return publish(store, index, { corpus });
}

export async function deleteDocument(client: CloudflareClient, config: unknown, path: string, preview = false) {
  const remove = documentPathSchema.parse(path);
  const { store, index } = adapters({ client, config });
  return publish(store, index, { remove }, preview);
}

export async function listDocuments(client: CloudflareClient, config: unknown) {
  const { store } = adapters({ client, config });
  const { generation, documents } = await store.current();
  return { generation, documents: [...documents].map(([path, doc]) => ({ path, chunks: doc.chunkIds.size })) };
}

function localPlan(change: DocumentChange) {
  const paths = new Set(change.corpus?.chunks.map(chunk => chunk.document_path));
  const actions = [];
  if (paths.size) actions.push(`Add or update ${[...paths].join(", ")} (${change.corpus?.chunks.length} local chunks)`);
  if (change.remove) actions.push(`Remove ${change.remove} from chat and retain its D1 history`);
  return { plan: actions.join(". "), remote: false,
    next: "No remote calls made. Use --preview to compare against D1 or --apply to publish." };
}

export async function runCommand(args: string[], connect = connectCloudflare) {
  const command = parseCommand(args);
  switch (command.action) {
    case "list": {
      const { client, config } = await connect();
      return listDocuments(client, config);
    }
    case "history": {
      const { store } = adapters(await connect());
      return { path: command.file, versions: await store.history(command.file) };
    }
    case "cleanup": {
      if (!command.apply) return { plan: "Retry pending vector deletions. Use --apply to run.", remote: false };
      const { store, index } = adapters(await connect());
      return cleanVectors(store, index);
    }
    case "restore": {
      if (command.mode === "local") {
        return { plan: `Restore ${command.file} from version ${command.version}. Use --preview or --apply.`, remote: false };
      }
      const { store, index } = adapters(await connect());
      const corpus = checkRecipe(await store.version(command.file, command.version));
      return publish(store, index, { corpus }, command.mode === "preview");
    }
    case "delete": {
      if (command.mode === "local") return localPlan({ remove: command.file });
      const { client, config } = await connect();
      return deleteDocument(client, config, command.file, command.mode === "preview");
    }
    case "index": {
      const corpus = checkRecipe(await exportCorpus(command.directory, command.file));
      if (command.mode === "export") return corpus;
      const change = { corpus, remove: command.from };
      if (command.mode === "local") return localPlan(change);
      const { store, index } = adapters(await connect());
      return publish(store, index, change, command.mode === "preview");
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCommand(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    console.error(error instanceof Error ? error.message : "Corpus command failed");
    process.exitCode = 1;
  });
}
