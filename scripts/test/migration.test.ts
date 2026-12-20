import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import { exportCorpus } from "../modules/documents/infrastructure/export.ts";
import { publishCorpus, runCommand } from "../index-cloudflare.ts";
import type { CloudflareClient } from "../../infra/cloudflare-api.ts";
import { applyMigrations, executeD1Query } from "../../packages/database/test/sqlite.ts";

const migration = (name: string) => readFileSync(new URL(
  `../../packages/database/migrations/${name}.sql`, import.meta.url), "utf8");

test("upgrading a live index preserves all passages and only exposes the published documents", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(migration("0001_rag"));
    db.exec(`INSERT INTO generations(id,embedding_model,recipe,chunk_count) VALUES
      ('old','model','v1',1),('live','model','v2',3),('interrupted','model','v2',2);
      INSERT INTO chunks VALUES
        ('v0','old','a','deleted.md',NULL,1,1,'Do not resurrect'),
        ('v1','live','b','guide.md','Title',1,5,'Existing passage'),
        ('v2','live','c','guide.md','Details',7,8,'Other passage'),
        ('v3','live','d','faq/help.md',NULL,10,10,'Keep this'),
        ('v4','interrupted','e','draft.md',NULL,1,1,'Do not publish');
      INSERT INTO active_generation VALUES(1,'live');
      INSERT INTO daily_usage VALUES('2026-01-01',23);`);
    const rows = (sql: string) => db.prepare(sql).all();
    const before = rows("SELECT * FROM chunks ORDER BY vector_id");
    applyMigrations(db, "0001_rag.sql");
    assert.deepEqual(rows("SELECT * FROM chunks ORDER BY vector_id"), before);
    assert.deepEqual(rows("SELECT * FROM active_chunks ORDER BY vector_id"), before.slice(1, 4));
    assert.deepEqual(rows("SELECT generation_id FROM active_generation").map(row => row.generation_id), ["live"]);
    assert.deepEqual(rows("SELECT generation_id FROM corpus_publications").map(row => row.generation_id), ["live"]);
    assert.deepEqual(rows("SELECT * FROM pending_vector_deletions"), []);
    assert.equal(rows("SELECT questions FROM daily_usage")[0].questions, 23);
    assert.deepEqual(rows("PRAGMA foreign_key_check"), []);
  } finally { db.close(); }
});

test("the first import after an upgrade reuses original vectors and adding a file needs only its own embeddings", async () => {
  const db = new DatabaseSync(":memory:");
  const config = { account_id: "a".repeat(32), d1_databases: [{ database_id: "11111111-1111-4111-8111-111111111111" }],
    vectorize: [{ index_name: "test" }] };
  let embeddings = 0;
  const client: CloudflareClient = { account: config.account_id, async call(path, options = {}) {
    if (path.endsWith("/query")) return executeD1Query(db, options.body);
    if (path.includes("/ai/run/")) { embeddings++; return { data: [Array(1024).fill(1)] }; }
    if (path.endsWith("/info")) return { dimensions: 1024, vectorCount: 1, processedUpToMutation: "done" };
    if (path.endsWith("/upsert")) {
      const body = await new Request("https://test.invalid", options).formData();
      const file = body.get("vectors");
      assert.ok(file instanceof File);
      for (const line of (await file.text()).trim().split("\n")) assert.equal(JSON.parse(line).namespace, "original");
      return { mutationId: "done" };
    }
    throw new Error("Unexpected provider operation");
  } };
  try {
    const original = await exportCorpus("examples/corpus", "hosting.md");
    db.exec(migration("0001_rag"));
    db.prepare("INSERT INTO generations(id,embedding_model,recipe,chunk_count) VALUES('original',?,?,?)")
      .run(EMBEDDING_MODEL, original.recipe, original.chunks.length);
    for (const chunk of original.chunks) {
      db.prepare("INSERT INTO chunks VALUES(?,'original',?,?,?,?,?,?)").run(`v${chunk.ordinal}`, chunk.chunk_id,
        chunk.document_path, chunk.heading, chunk.line_start, chunk.line_end, chunk.text);
    }
    db.exec("INSERT INTO active_generation VALUES(1,'original')");
    applyMigrations(db, "0001_rag.sql");
    assert.equal((await publishCorpus(client, config, original)).unchanged, true);
    assert.equal(embeddings, 0);
    const extra = await exportCorpus("examples/corpus", "mission.md");
    await publishCorpus(client, config, extra);
    assert.equal(embeddings, extra.chunks.length);
    const history = await runCommand(["history", "--file", "hosting.md"], async () => ({ config, client }));
    assert.ok("versions" in history && history.versions);
    assert.deepEqual(history.versions.map(row => row.version), ["original"]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM active_chunks WHERE generation_id='original'").get()?.n,
      original.chunks.length);
  } finally { db.close(); }
});
