import { z } from "zod";
import type { CloudflareClient } from "../cloudflare-api.ts";
import { corpusSchema, type Corpus } from "@small-rag/contracts/corpus";
import { recordChunk, type Catalog } from "./documents.ts";
import type { DocumentStore } from "./publish.ts";

const querySchema = z.tuple([z.object({
  success: z.literal(true), results: z.array(z.record(z.string(), z.unknown())),
})]);
const catalogRows = z.array(z.object({
  id: z.string(), namespace: z.string(), embedding_model: z.string(), recipe: z.string(),
  chunk_count: z.number().int().positive(), document_path: z.string().min(1),
  source_recipe: z.string(), chunk_id: z.string().min(1),
}));
type Parameter = string | number | null;

interface PublicationHistory {
  history(path: string): Promise<{ version: string | null; published_at: string }[]>;
  version(path: string, version: string): Promise<Corpus>;
}

export function d1Documents(client: CloudflareClient, database: string): DocumentStore & PublicationHistory {
  async function query(sql: string, params: Parameter[] = []) {
    const raw = await client.call(`/d1/database/${database}/query`, {
      method: "POST", body: JSON.stringify({ sql, params }),
    });
    const parsed = querySchema.safeParse(raw);
    if (!parsed.success) throw new Error("D1 query failed or returned an invalid response");
    return parsed.data[0].results;
  }

  return {
    async current() {
      const rows = catalogRows.parse(await query(`
        SELECT g.id, COALESCE(g.vector_namespace, g.id) AS namespace, g.embedding_model, g.recipe,
               g.chunk_count, c.document_path, c.chunk_id, source.recipe AS source_recipe
        FROM active_generation a JOIN generations g ON g.id = a.generation_id
        LEFT JOIN active_chunks c ON 1
        LEFT JOIN generations source ON source.id = c.generation_id
        WHERE a.singleton = 1 ORDER BY c.document_path, c.chunk_id`));
      const head = rows[0];
      if (head && rows.length !== head.chunk_count) throw new Error("Incomplete active document manifest");
      const documents: Catalog["documents"] = new Map();
      for (const row of rows) {
        recordChunk(documents, row.document_path, row.source_recipe, row.chunk_id);
      }
      return { generation: head?.id ?? null, namespace: head?.namespace ?? null,
        model: head?.embedding_model ?? null, recipe: head?.recipe ?? null, documents };
    },

    async history(path) {
      const rows = await query(`WITH changes AS (
          SELECT p.revision, p.published_at, d.source_generation_id AS version,
            LAG(d.source_generation_id) OVER (ORDER BY p.revision) AS previous
          FROM corpus_publications p LEFT JOIN generation_documents d
            ON d.generation_id = p.generation_id AND d.document_path = ?
        ) SELECT version, published_at FROM changes WHERE version IS NOT previous ORDER BY revision DESC`, [path]);
      return z.array(z.object({ version: z.string().nullable(), published_at: z.string() })).parse(rows);
    },

    async version(path, version) {
      const rows = await query(`SELECT c.document_path, c.heading, c.line_start, c.line_end, c.content AS text,
          c.chunk_id, g.recipe FROM chunks c JOIN generations g ON g.id = c.generation_id
        WHERE c.document_path = ?1 AND c.generation_id = ?2 AND EXISTS (
          SELECT 1 FROM generation_documents d JOIN corpus_publications p ON p.generation_id = d.generation_id
          WHERE d.document_path = ?1 AND d.source_generation_id = ?2
        ) ORDER BY c.rowid`, [path, version]);
      if (!rows.length) throw new Error("No published version for this document path");
      return corpusSchema.parse({ recipe: rows[0].recipe, chunks: rows.map(({ recipe, ...chunk }) => chunk) });
    },

    async stage(generation, fingerprint, plan, chunks) {
      await query(`INSERT INTO generations(id,embedding_model,recipe,corpus_hash,chunk_count,vector_namespace)
        VALUES(?,?,?,?,?,?)`, [generation, plan.model, plan.recipe, fingerprint, plan.count, plan.namespace]);
      // D1 permits 100 parameters per statement.
      for (let offset = 0; offset < chunks.length; offset += 10) {
        const batch = chunks.slice(offset, offset + 10);
        await query(`INSERT INTO chunks(vector_id,generation_id,chunk_id,document_path,heading,line_start,line_end,content)
          VALUES ${batch.map(() => "(?,?,?,?,?,?,?,?)").join(",")}`,
          batch.flatMap(chunk => [chunk.vectorId, generation, chunk.chunk_id, chunk.document_path, chunk.heading,
            chunk.line_start, chunk.line_end, chunk.text]));
      }
      await query(`INSERT INTO generation_documents(generation_id,document_path,source_generation_id)
        SELECT DISTINCT ?1, document_path, ?1 FROM chunks WHERE generation_id = ?1
        UNION ALL
        SELECT ?1, d.document_path, d.source_generation_id FROM generation_documents d
        WHERE d.generation_id = ?2 AND d.document_path IS NOT ?3
          AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.generation_id = ?1 AND c.document_path = d.document_path)`,
        [generation, plan.previous, plan.remove ?? null]);
    },

    async activate(previous, generation, count) {
      if (generation === null) {
        const rows = await query(`DELETE FROM active_generation WHERE singleton = 1 AND generation_id = ?
          RETURNING generation_id`, [previous]);
        return rows[0]?.generation_id === previous;
      }
      const rows = await query(`INSERT INTO active_generation(singleton,generation_id)
        SELECT 1, ?1 WHERE (SELECT generation_id FROM active_generation WHERE singleton = 1) IS ?2
          AND (SELECT COUNT(*) FROM generation_documents d JOIN chunks c
               ON c.generation_id = d.source_generation_id AND c.document_path = d.document_path
               WHERE d.generation_id = ?1) = ?3
        ON CONFLICT(singleton) DO UPDATE SET generation_id = excluded.generation_id RETURNING generation_id`,
        [generation, previous, count]);
      return rows[0]?.generation_id === generation;
    },

    async discardVectors(generation) {
      await query(`INSERT INTO pending_vector_deletions(vector_id)
        SELECT vector_id FROM chunks WHERE generation_id = ?`, [generation]);
    },

    async pendingVectors() {
      const rows = await query(`SELECT q.vector_id FROM pending_vector_deletions q
        WHERE NOT EXISTS (SELECT 1 FROM active_chunks a WHERE a.vector_id = q.vector_id) LIMIT 100`);
      return z.array(z.object({ vector_id: z.string().min(1) })).parse(rows).map(row => row.vector_id);
    },

    async acknowledge(ids) {
      await query(`DELETE FROM pending_vector_deletions WHERE vector_id IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(ids)]);
    },
  };
}
