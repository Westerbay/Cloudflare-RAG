import type { Database } from "./bindings.ts";

export function activeIndex(db: Database) {
  return db.prepare(`SELECT g.id, COALESCE(g.vector_namespace, g.id) AS namespace,
      g.embedding_model, g.chunk_count
    FROM generations g JOIN active_generation a ON a.generation_id = g.id
    WHERE a.singleton = 1`).first();
}

export function rankedPassages(db: Database, generation: string, ids: string[], limit: number) {
  // A known inactive vector is harmless during staging or cleanup. Preserve a
  // missing vector as a null row so the caller can detect a broken index.
  return db.prepare(`SELECT c.chunk_id, c.document_path, c.heading, c.line_start, c.line_end, c.content
    FROM json_each(?1) hit
    LEFT JOIN chunks c ON c.vector_id = hit.value
    LEFT JOIN generation_documents d ON d.generation_id = ?2
      AND d.document_path = c.document_path AND d.source_generation_id = c.generation_id
    WHERE (c.vector_id IS NULL OR d.generation_id IS NOT NULL)
      AND EXISTS (SELECT 1 FROM active_generation WHERE singleton = 1 AND generation_id = ?2)
    ORDER BY hit.key LIMIT ?3`).bind(JSON.stringify(ids), generation, limit).all();
}
