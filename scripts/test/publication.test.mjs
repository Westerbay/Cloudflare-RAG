import assert from "node:assert/strict";
import test from "node:test";
import { deleteDocument, listDocuments, publishCorpus, runCommand, validateCorpus } from "../index-cloudflare.ts";
import { handleRequest } from "../../apps/api/src/app.ts";
import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import { executeD1Query, SQLiteDatabase } from "../../packages/database/test/sqlite.ts";

const corpus = {
  recipe: JSON.stringify({ embedding_model: EMBEDDING_MODEL, corpus: "markdown-it-15.0.2-commonmark/utf16-v3",
    embedding_recipe: "document-path-heading-text-v1", size_chars: 1200, overlap_chars: 120 }),
  chunks: [{ chunk_id: "a".repeat(64), document_path: "guide.md", heading: null,
    line_start: 1, line_end: 3, text: "Cloudflare runs the model." }],
};
const config = { account_id: "a".repeat(32),
  d1_databases: [{ database_id: "11111111-1111-4111-8111-111111111111" }], vectorize: [{ index_name: "small-rag" }] };

function fixture(withPrevious = false) {
  const db = new SQLiteDatabase();
  if (withPrevious) {
    db.sqlite.prepare("INSERT INTO generations(id,embedding_model,recipe,chunk_count) VALUES(?,?,?,?)")
      .run("previous", EMBEDDING_MODEL, corpus.recipe, 1);
    db.sqlite.exec(`INSERT INTO active_generation VALUES(1,'previous');
      INSERT INTO chunks VALUES('old-v','previous','old-chunk','guide.md',NULL,1,1,'Original');
      INSERT INTO generation_documents VALUES('previous','guide.md','previous');`);
  }
  const state = { processed: true, embeddings: 0, embeddingTexts: [], fail: false, vectorCount: 1, vectors: [], removed: [] };
  const client = {
    account: config.account_id,
    async call(path, options = {}) {
      if (path.endsWith("/query")) return executeD1Query(db.sqlite, options.body);
      if (path.includes("/ai/run/")) {
        state.embeddings++;
        state.embeddingTexts.push(JSON.parse(options.body).text);
        if (state.fail) throw new Error("Simulated provider failure");
        return { data: [[1, ...Array(1023).fill(0)]] };
      }
      if (path.endsWith("/delete_by_ids")) {
        assert.equal(options.method, "POST");
        state.removed.push(...JSON.parse(options.body).ids);
        return { mutationId: "latest" };
      }
      if (path.endsWith("/upsert")) {
        const request = new Request("https://api.cloudflare.com" + path, options);
        assert.match(request.headers.get("Content-Type"), /^multipart\/form-data; boundary=/);
        const form = await request.formData();
        const body = form.get("vectors");
        assert.ok(body instanceof File, "Vectorize expects the NDJSON file in the vectors field");
        assert.equal(body.type, "application/x-ndjson");
        state.vectors = (await body.text()).trim().split("\n").map(line => JSON.parse(line));
        return { mutationId: "latest" };
      }
      if (path.endsWith("/info")) return { dimensions: 1024, vectorCount: state.vectorCount,
        processedUpToMutation: state.processed ? "latest" : "not-processed" };
      throw new Error("Unexpected test API path");
    },
  };
  return { db, state, client };
}

test("index activation waits for Vectorize and preserves canonical hashes behind generation-specific vector IDs", async () => {
  const { db, state, client } = fixture();
  try {
    const result = await publishCorpus(client, config, corpus, { pause: async () => {} });
    assert.equal(result.unchanged, false);
    assert.equal(db.sqlite.prepare("SELECT generation_id FROM active_generation").get().generation_id, result.generation);
    const stored = db.sqlite.prepare("SELECT * FROM chunks").get();
    assert.equal(stored.chunk_id, corpus.chunks[0].chunk_id);
    assert.equal(stored.vector_id.length, 64);
    assert.notEqual(stored.vector_id, stored.chunk_id);
    assert.equal(state.vectors[0].namespace, result.generation);
    assert.equal(state.vectors[0].id, stored.vector_id);
    const repeated = await publishCorpus(client, config, corpus);
    assert.equal(repeated.unchanged, true);
    assert.equal(state.embeddings, 1);
  } finally { db.sqlite.close(); }
});

test("a pending vector mutation or failed embedding never replaces the previous active generation", async () => {
  for (const mode of ["pending", "provider-failure"]) {
    const { db, state, client } = fixture(true);
    if (mode === "pending") state.processed = false;
    else state.fail = true;
    try {
      await assert.rejects(publishCorpus(client, config, corpus, { pause: async () => {} }));
      assert.equal(db.sqlite.prepare("SELECT generation_id FROM active_generation").get().generation_id, "previous");
    } finally { db.sqlite.close(); }
  }
});

test("staging cannot exceed the free vector storage allowance", async () => {
  const { db, state, client } = fixture(true); state.vectorCount = 4882;
  try {
    await assert.rejects(publishCorpus(client, config, corpus), /free stored-dimensions/);
    assert.equal(state.embeddings, 0);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM generations").get().n, 1);
  } finally { db.sqlite.close(); }
});

test("unsafe source paths and duplicate chunks fail validation before any external calls", () => {
  assert.throws(() => validateCorpus({ ...corpus, chunks: [{ ...corpus.chunks[0], document_path: "../private.md" }] }));
  assert.throws(() => validateCorpus({ ...corpus, chunks: [corpus.chunks[0], corpus.chunks[0]] }));
});

test("passage embeddings include document and heading context without changing stored evidence", async () => {
  const { db, state, client } = fixture();
  const contextual = { ...corpus, chunks: [
    { ...corpus.chunks[0], document_path: "projects/eyefox.md", heading: "Eyefox Puzzle > Gameplay",
      text: "Match both grids.", line_start: 7, line_end: 7 },
    { ...corpus.chunks[0], chunk_id: "b".repeat(64) },
  ] };
  try {
    await publishCorpus(client, config, contextual);
    assert.deepEqual(state.embeddingTexts, [
      ["Document: projects/eyefox.md\nHeading: Eyefox Puzzle > Gameplay\n\nMatch both grids."],
      ["Document: guide.md\n\nCloudflare runs the model."],
    ]);
    const rows = db.sqlite.prepare("SELECT chunk_id,document_path,heading,line_start,line_end,content FROM chunks ORDER BY document_path").all();
    assert.deepEqual(rows.map(row => ({ ...row })), contextual.chunks.toReversed().map(chunk => ({
      chunk_id: chunk.chunk_id, document_path: chunk.document_path, heading: chunk.heading,
      line_start: chunk.line_start, line_end: chunk.line_end, content: chunk.text,
    })));
  } finally { db.sqlite.close(); }
});

test("legacy or incompatible export recipes are rejected before any Cloudflare call", async () => {
  let calls = 0;
  const client = { account: config.account_id, async call() { calls++; throw new Error("Unexpected provider call"); } };
  const recipe = JSON.parse(corpus.recipe);
  for (const incompatible of [
    { ...recipe, embedding_recipe: undefined },
    { ...recipe, embedding_recipe: "text-only-v0" },
    { ...recipe, embedding_model: "different-model" },
    { ...recipe, corpus: "markdown-it-15.0.2-commonmark/utf16-v2" },
  ]) {
    await assert.rejects(publishCorpus(client, config, { ...corpus, recipe: JSON.stringify(incompatible) }),
      /embedding_recipe|incompatible/);
  }
  assert.equal(calls, 0);
});

test("an embedding recipe change reindexes identical chunks instead of returning unchanged", async () => {
  const { db, state, client } = fixture();
  try {
    const first = await publishCorpus(client, config, corpus);
    const legacy = JSON.stringify({ ...JSON.parse(corpus.recipe), embedding_recipe: "text-only-v0" });
    db.sqlite.prepare("UPDATE generations SET recipe=? WHERE id=?").run(legacy, first.generation);
    const next = await publishCorpus(client, config, corpus);
    assert.equal(next.unchanged, false);
    assert.notEqual(next.generation, first.generation);
    assert.equal(state.embeddings, 2);
    assert.equal((await publishCorpus(client, config, corpus)).unchanged, true);
    assert.equal(state.embeddings, 2);
  } finally { db.sqlite.close(); }
});

test("partial imports keep unmentioned documents and reuse vectors across subsequent full imports", async () => {
  const { db, state, client } = fixture();
  try {
    const first = await publishCorpus(client, config, corpus);
    const extra = { ...corpus.chunks[0], document_path: "nested/faq.md", chunk_id: "b".repeat(64), text: "FAQ" };
    const next = await publishCorpus(client, config, { ...corpus, chunks: [extra] });
    assert.equal(next.chunks, 2);
    assert.equal(state.embeddings, 2);
    assert.equal(state.vectors[0].namespace, first.generation);
    const active = db.sqlite.prepare("SELECT document_path,generation_id FROM active_chunks ORDER BY document_path").all();
    assert.deepEqual(active.map(row => [row.document_path, row.generation_id]),
      [["guide.md", first.generation], ["nested/faq.md", next.generation]]);
    const repeated = await publishCorpus(client, config, { ...corpus, chunks: [extra, ...corpus.chunks] });
    assert.equal(repeated.unchanged, true);
    assert.equal(state.embeddings, 2);
  } finally { db.sqlite.close(); }
});

test("editing one file replaces all its passages, then explicit deletion keeps D1 history", async () => {
  const { db, state, client } = fixture();
  try {
    const extra = { ...corpus.chunks[0], document_path: "faq.md", chunk_id: "b".repeat(64), text: "FAQ" };
    const original = { ...corpus.chunks[0], chunk_id: "c".repeat(64), text: "Obsolete" };
    await publishCorpus(client, config, { ...corpus, chunks: [...corpus.chunks, original, extra] });
    const [old, obsolete, retained] = state.vectors;
    const updated = { ...corpus.chunks[0], chunk_id: "d".repeat(64), text: "Revised" };
    const result = await publishCorpus(client, config, { ...corpus, chunks: [updated, extra] });
    assert.equal(result.indexed, 1);
    assert.deepEqual(new Set(state.removed), new Set([old.id, obsolete.id]));
    assert.equal(state.embeddings, 4);
    await deleteDocument(client, config, "guide.md");
    assert.deepEqual((await listDocuments(client, config)).documents, [{ path: "faq.md", chunks: 1 }]);
    assert.deepEqual(db.sqlite.prepare("SELECT vector_id FROM active_chunks").all().map(row => row.vector_id), [retained.id]);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM chunks").get().n, 4);
    assert.equal(state.removed.length, 3);
    await assert.rejects(deleteDocument(client, config, "guide.md"), /not active/);
    await deleteDocument(client, config, "faq.md");
    assert.deepEqual((await listDocuments(client, config)).documents, []);
    assert.equal(state.removed.at(-1), retained.id);
    assert.equal(state.embeddings, 4);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM chunks").get().n, 4);
    assert.equal((await publishCorpus(client, config, corpus)).chunks, 1);
  } finally { db.sqlite.close(); }
});

test("operator commands stay local by default, preview changes and rename without a second publication", async () => {
  const { db, client, state } = fixture();
  const connect = async () => ({ config, client });
  const offline = async () => { throw new Error("Unexpected remote access"); };
  const upload = ["--corpus", "examples/corpus", "--file", "mission.md"];
  const remove = ["delete", "--file", "mission.md"];
  try {
    assert.match((await runCommand(upload, offline)).plan, /mission.md/);
    assert.match((await runCommand(remove, offline)).plan, /mission.md/);
    await assert.rejects(runCommand(["delete", "--apply"], offline), /--file/);
    await assert.rejects(runCommand(["delete", "--file", "../mission.md", "--apply"], offline), /path/);
    await assert.rejects(runCommand([...remove, "--file", "other.md", "--apply"], offline), /Repeat|once/);
    await assert.rejects(runCommand(["--export-only", "--apply"], offline), /--apply/);
    await publishCorpus(client, config, corpus);
    const rename = [...upload, "--rename-from", "guide.md"];
    const preview = await runCommand([...rename, "--preview"], connect);
    assert.deepEqual(preview.added, ["mission.md"]);
    assert.equal(preview.removed, "guide.md");
    assert.equal(state.embeddings, 1);
    assert.equal((await runCommand(["list"], connect)).documents[0].path, "guide.md");
    await runCommand([...rename, "--apply"], connect);
    assert.deepEqual((await runCommand(["list"], connect)).documents.map(doc => doc.path), ["mission.md"]);
    assert.equal(state.removed.length, 1);
    await runCommand([...remove, "--apply"], connect);
    assert.deepEqual((await runCommand(["list"], connect)).documents, []);
  } finally { db.sqlite.close(); }
});

test("history restores a removed version from D1 and excludes abandoned uploads", async () => {
  const { db, client, state } = fixture();
  const connect = async () => ({ config, client });
  const file = ["--file", "guide.md"];
  try {
    const first = await publishCorpus(client, config, corpus);
    const changed = { ...corpus, chunks: [{ ...corpus.chunks[0], chunk_id: "c".repeat(64), text: "Second" }] };
    state.processed = false;
    await assert.rejects(publishCorpus(client, config, changed, { pause: async () => {} }), /not confirmed/);
    const abandoned = db.sqlite.prepare("SELECT generation_id FROM chunks WHERE content='Second'").get().generation_id;
    await assert.rejects(runCommand(["restore", ...file, "--version", abandoned, "--apply"], connect), /No published/);
    state.processed = true;
    const second = await publishCorpus(client, config, changed);
    await deleteDocument(client, config, "guide.md");
    const history = await runCommand(["history", ...file], connect);
    assert.deepEqual(history.versions.map(row => row.version), [null, second.generation, first.generation]);
    const restore = ["restore", ...file, "--version", first.generation];
    await assert.rejects(runCommand(["restore", "--file", "other.md", "--version", first.generation, "--apply"], connect));
    await runCommand([...restore, "--preview"], connect);
    assert.deepEqual((await listDocuments(client, config)).documents, []);
    const restored = await runCommand([...restore, "--apply"], connect);
    assert.equal(restored.indexed, 1);
    assert.equal(db.sqlite.prepare("SELECT content FROM active_chunks").get().content, "Cloudflare runs the model.");
    assert.equal((await publishCorpus(client, config, corpus)).unchanged, true);
  } finally { db.sqlite.close(); }
});

test("a stale publisher cannot overwrite a concurrent deletion or delete the winner's vectors", async () => {
  const { db, client, state } = fixture();
  const connect = async () => ({ config, client });
  try {
    await publishCorpus(client, config, corpus);
    const original = state.vectors[0].id;
    const competing = { ...client, async call(path, options) {
      const result = await client.call(path, options);
      if (path.endsWith("/upsert")) await deleteDocument(client, config, "guide.md");
      return result;
    } };
    const extra = { ...corpus.chunks[0], document_path: "late.md", chunk_id: "c".repeat(64) };
    await assert.rejects(publishCorpus(competing, config, { ...corpus, chunks: [extra] }), /Active corpus changed/);
    const abandoned = state.vectors[0].id;
    assert.deepEqual((await listDocuments(client, config)).documents, []);
    await publishCorpus(client, config, corpus);
    await runCommand(["cleanup", "--apply"], connect);
    assert.deepEqual(state.removed, [original, abandoned]);
    assert.deepEqual((await listDocuments(client, config)).documents, [{ path: "guide.md", chunks: 1 }]);
  } finally { db.sqlite.close(); }
});

test("post-commit cleanup failure is visible and retryable without repeating the publication", async () => {
  const { db, client, state } = fixture();
  const connect = async () => ({ config, client });
  try {
    await publishCorpus(client, config, corpus);
    const failing = { ...client, async call(path, options) {
      if (path.endsWith("/delete_by_ids")) throw new Error("Vectorize unavailable");
      return client.call(path, options);
    } };
    await assert.rejects(deleteDocument(failing, config, "guide.md"), /published.*corpus:cleanup/);
    assert.deepEqual((await listDocuments(client, config)).documents, []);
    assert.deepEqual(await runCommand(["cleanup", "--apply"], connect), { removed: 1 });
    assert.deepEqual(await runCommand(["cleanup", "--apply"], connect), { removed: 0 });
    assert.equal(state.embeddings, 1);
    assert.deepEqual(state.removed, [state.vectors[0].id]);
  } finally { db.sqlite.close(); }
});

test("limits apply to the merged corpus before new writes or embeddings", async () => {
  const { db, client, state } = fixture(true);
  try {
    for (const [count, paths, error] of [[100, true, /100 documents/], [1000, false, /1000 chunks/]]) {
      const chunks = Array.from({ length: count }, (_, i) => ({ ...corpus.chunks[0],
        document_path: paths ? `extra-${i}.md` : "large.md", chunk_id: i.toString(16).padStart(64, "0") }));
      await assert.rejects(publishCorpus(client, config, { ...corpus, chunks }), error);
    }
    assert.equal(state.embeddings, 0);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM generations").get().n, 1);
  } finally { db.sqlite.close(); }
});

test("failed inference creates no remote vector work to clean up", async () => {
  const { db, client, state } = fixture(true);
  try {
    state.fail = true;
    await assert.rejects(publishCorpus(client, config, corpus), /Simulated provider failure/);
    const cleanup = await runCommand(["cleanup", "--apply"], async () => ({ config, client }));
    assert.equal(cleanup.removed, 0);
  } finally { db.sqlite.close(); }
});

test("chat cites only active documents across CLI imports, removal and restoration with stale search hits", async () => {
  const { db, client, state } = fixture();
  const run = (...args) => runCommand(args, async () => ({ client, config }));
  // Keep old hits ahead of newer uploads to simulate delayed Vectorize deletion.
  const hits = [];
  const env = {
    DB: db, PUBLIC_CHAT_ENABLED: "true", PUBLIC_CHAT_ORIGINS: "https://portfolio.example",
    VECTORS: { async query() { return { matches: hits }; } },
    AI: { async run(model, input) {
      if (model === EMBEDDING_MODEL) return { data: [[1, ...Array(1023).fill(0)]] };
      const { evidence } = JSON.parse(input.messages[1].content);
      return { response: { status: "answered", answer: "Example", citations: evidence.map(item => item.id) } };
    } },
  };
  async function citations() {
    const response = await handleRequest(new Request("https://example.test/v1/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What is this project?" }),
    }), env, "Return grounded answers");
    assert.equal(response.status, 200);
    return (await response.json()).citations;
  }
  try {
    for (const file of ["hosting.md", "mission.md"]) {
      await run("--file", file, "--apply");
      hits.push(...state.vectors.map(({ id }) => ({ id, score: 0.9 })));
    }
    const before = await citations();
    assert.deepEqual(new Set(before.map(item => item.path)), new Set(["hosting.md", "mission.md"]));
    await run("delete", "--file", "hosting.md", "--apply");
    assert.deepEqual(await citations(), before.filter(item => item.path === "mission.md"));
    const { versions } = await run("history", "--file", "hosting.md");
    await run("restore", "--file", "hosting.md", "--version", versions[1].version, "--apply");
    hits.unshift(...state.vectors.map(({ id }) => ({ id, score: 1 })));
    assert.deepEqual(await citations(), before);
  } finally { db.sqlite.close(); }
});
