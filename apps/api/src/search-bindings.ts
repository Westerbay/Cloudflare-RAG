import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import { activeIndex, rankedPassages } from "@small-rag/database/passages";
import type { Evidence } from "@small-rag/contracts/chat";
import type { Env } from "./bindings.ts";
import type { ServiceAvailability } from "./availability.ts";
import type { RetrievalPorts } from "./retrieval.ts";
import { embedQuery } from "./ai.ts";

// Vectorize V2's maximum without metadata or values. D1 filters inactive IDs
// before applying the much smaller evidence budget.
const CANDIDATE_LIMIT = 100;

function toPassage(row: Record<string, unknown>): Omit<Evidence, "id"> {
  if (typeof row.chunk_id !== "string" || typeof row.document_path !== "string"
      || typeof row.content !== "string" || typeof row.line_start !== "number"
      || typeof row.line_end !== "number" || (row.heading !== null && typeof row.heading !== "string")) {
    throw new Error("Retrieved evidence is missing or malformed");
  }
  return { chunk_id: row.chunk_id, path: row.document_path, lines: [row.line_start, row.line_end],
    heading: row.heading, text: row.content };
}

export function searchBindings(env: Env, services: ServiceAvailability, clock: () => number): RetrievalPorts {
  return {
    async activeIndex() {
      const row = await services.run("d1", () => activeIndex(env.DB), clock);
      if (!row || typeof row.id !== "string" || typeof row.namespace !== "string"
          || row.embedding_model !== EMBEDDING_MODEL || typeof row.chunk_count !== "number" || row.chunk_count < 1) {
        throw new Error("Index absent or incompatible");
      }
      return { generation: row.id, namespace: row.namespace };
    },
    embed: input => embedQuery(env.AI, input),
    async search(vector, namespace) {
      const result = await services.run("vectorize", () =>
        env.VECTORS.query(vector, { topK: CANDIDATE_LIMIT, namespace, returnMetadata: "none" }), clock);
      return result.matches;
    },
    async passages(generation, ids, limit) {
      const rows = await services.run("d1", () => rankedPassages(env.DB, generation, ids, limit), clock);
      return rows.results.map(toPassage);
    },
  };
}
