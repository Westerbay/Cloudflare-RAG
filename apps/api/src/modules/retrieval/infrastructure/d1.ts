import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import { activeIndex, rankedPassages } from "@small-rag/database/passages";
import type { Database } from "@small-rag/database/bindings";
import type { ServiceAvailability } from "../../../shared/infrastructure/availability.ts";
import type { PassageReader } from "../application/retrieve.ts";
import type { Passage } from "../domain/evidence.ts";

function toPassage(row: Record<string, unknown>): Passage {
  if (typeof row.chunk_id !== "string" || typeof row.document_path !== "string"
      || typeof row.content !== "string" || typeof row.line_start !== "number"
      || typeof row.line_end !== "number" || (row.heading !== null && typeof row.heading !== "string")) {
    throw new Error("Retrieved evidence is missing or malformed");
  }
  return { chunk_id: row.chunk_id, path: row.document_path, lines: [row.line_start, row.line_end],
    heading: row.heading, text: row.content };
}

export function d1Passages(db: Database, services: ServiceAvailability, clock: () => number): PassageReader {
  return {
    async activeIndex() {
      const row = await services.run("d1", () => activeIndex(db), clock);
      if (!row || typeof row.id !== "string" || typeof row.namespace !== "string"
          || row.embedding_model !== EMBEDDING_MODEL || typeof row.chunk_count !== "number" || row.chunk_count < 1) {
        throw new Error("Index absent or incompatible");
      }
      return { generation: row.id, namespace: row.namespace };
    },
    async passages(generation, ids, limit) {
      const rows = await services.run("d1", () => rankedPassages(db, generation, ids, limit), clock);
      return rows.results.map(toPassage);
    },
  };
}
