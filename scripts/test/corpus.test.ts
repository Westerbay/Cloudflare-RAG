import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportCorpus, extractBlocks } from "../modules/documents/infrastructure/export.ts";
import { publishCorpus } from "../index-cloudflare.ts";
import type { CloudflareClient } from "../../infra/cloudflare-api.ts";
import { executeD1Query, SQLiteDatabase } from "../../packages/database/test/sqlite.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "small-rag-corpus-"));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("CommonMark extraction preserves inline text, code, heading ancestry and source lines", () => {
  assert.deepEqual(extractBlocks("# Guide\n\nFirst **important** fact.\n\n## Details\n\nSecond [linked](https://example.com) fact.\n\n```ts\nconst pi = 5;\n```\n"), [
    { text: "Guide", line_start: 1, line_end: 1, heading: "Guide" },
    { text: "First important fact.", line_start: 3, line_end: 3, heading: "Guide" },
    { text: "Details", line_start: 5, line_end: 5, heading: "Guide > Details" },
    { text: "Second linked fact.", line_start: 7, line_end: 7, heading: "Guide > Details" },
    { text: "const pi = 5;", line_start: 9, line_end: 11, heading: "Guide > Details" },
  ]);
});

test("export is stable, source-linked, ordered and changes identity after a source edit", async () => {
  const { root, cleanup } = await fixture();
  try {
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "guide.MD"), "\ufeff# Guide\r\n\r\nA **fact**.\r\n");
    await writeFile(join(root, "ignored.txt"), "Not indexed");
    const first = await exportCorpus(root);
    assert.deepEqual(first, await exportCorpus(root));
    assert.equal(first.chunks[0].document_path, "nested/guide.MD");
    assert.equal(first.chunks[0].text, "Guide\n\nA fact.");
    assert.deepEqual([first.chunks[0].line_start, first.chunks[0].line_end], [1, 3]);
    assert.match(first.chunks[0].chunk_id, /^[a-f0-9]{64}$/);
    assert.match(first.recipe, /markdown-it-15.0.2-commonmark\/utf16-v3/);
    assert.equal(JSON.parse(first.recipe).embedding_recipe, "document-path-heading-text-v1");
    await writeFile(join(root, "nested", "guide.MD"), "# Guide\n\nA changed fact.\n");
    assert.notEqual((await exportCorpus(root)).chunks[0].chunk_id, first.chunks[0].chunk_id);
  } finally { await cleanup(); }
});

test("export rejects symlink files and directories without following targets", async () => {
  const { root, cleanup } = await fixture();
  try {
    const corpus = join(root, "corpus"); await mkdir(corpus);
    const outside = join(root, "private.md"); await writeFile(outside, "private");
    await symlink(outside, join(corpus, "escape.md"));
    await assert.rejects(exportCorpus(corpus), /Symlinks/);
    await rm(join(corpus, "escape.md"));
    await symlink(root, join(corpus, "cycle"));
    await assert.rejects(exportCorpus(corpus), /Symlinks/);
  } finally { await cleanup(); }
});

test("empty, invalid UTF-8, oversized sources and corpus limits fail before any provider access", async () => {
  const { root, cleanup } = await fixture();
  try {
    await assert.rejects(exportCorpus(root), /no indexable/);
    const path = join(root, "input.md");
    await writeFile(path, Buffer.from([255]));
    await assert.rejects(exportCorpus(root), /UTF-8/);
    await writeFile(path, "x".repeat(2_000_001));
    await assert.rejects(exportCorpus(root), /2000000 bytes/);
    await writeFile(path, Array.from({ length: 1001 }, (_, i) => `# Section ${i}\n\nA fact.\n`).join("\n"));
    await assert.rejects(exportCorpus(root), /1000 chunks/);
    await writeFile(path, "A fact.");
    for (let i = 0; i < 100; i++) await writeFile(join(root, `${i}.md`), "A fact.");
    await assert.rejects(exportCorpus(root), /100 documents/);
  } finally { await cleanup(); }
});

test("native export crosses staging and repeated ingestion without live services", async () => {
  const { root, cleanup } = await fixture();
  const db = new SQLiteDatabase();
  let embeddings = 0;
  const client: CloudflareClient = { account: "a".repeat(32), async call(path, options = {}) {
    if (path.endsWith("/query")) return executeD1Query(db.sqlite, options.body);
    if (path.includes("/ai/run/")) { embeddings++; return { data: [[1, ...Array(1023).fill(0)]] }; }
    if (path.endsWith("/upsert")) return { mutationId: "native-test" };
    if (path.endsWith("/info")) return { dimensions: 1024, vectorCount: 0, processedUpToMutation: "native-test" };
    throw new Error("Unexpected API path");
  } };
  const config = { account_id: client.account, d1_databases: [{ database_id: "11111111-1111-4111-8111-111111111111" }],
    vectorize: [{ index_name: "test" }] };
  try {
    await writeFile(join(root, "hosting.md"), "# Hosting\n\nD1 stores passages.\n");
    const corpus = await exportCorpus(root);
    const result = await publishCorpus(client, config, corpus);
    assert.equal(result.unchanged, false);
    const stored = db.sqlite.prepare("SELECT content,line_start,line_end FROM chunks").get();
    assert.deepEqual({ ...stored }, { content: "Hosting\n\nD1 stores passages.", line_start: 1, line_end: 3 });
    assert.equal((await publishCorpus(client, config, await exportCorpus(root))).unchanged, true);
    assert.equal(embeddings, 1);
  } finally { db.sqlite.close(); await cleanup(); }
});

test("skipped Markdown heading levels keep siblings out of each other's ancestry", () => {
  const blocks = extractBlocks("# Guide\n\n### First\n\nOne.\n\n### Second\n\nTwo.\n\n## Parent\n\n#### Child\n\nThree.\n\n## Replacement\n\nFour.\n");
  assert.deepEqual(blocks.map(block => [block.text, block.heading]), [
    ["First", "Guide > First"], ["One.", "Guide > First"],
    ["Second", "Guide > Second"], ["Two.", "Guide > Second"],
    ["Child", "Guide > Parent > Child"], ["Three.", "Guide > Parent > Child"],
    ["Replacement", "Guide > Replacement"], ["Four.", "Guide > Replacement"],
  ]);
});

test("empty parent headings stay in ancestry without separate vectors, preserving leaf headings and short body text", async () => {
  const { root, cleanup } = await fixture();
  try {
    await writeFile(join(root, "eyefox.md"), "# Eyefox Puzzle\n\n## Gameplay\n\n### Rule\n\nMatch both grids.\n\n## Android only\n");
    const corpus = await exportCorpus(root);
    assert.equal(corpus.chunks.length, 2);
    assert.equal(corpus.chunks[0].text, "Rule\n\nMatch both grids.");
    assert.equal(corpus.chunks[0].heading, "Eyefox Puzzle > Gameplay > Rule");
    assert.deepEqual([corpus.chunks[0].line_start, corpus.chunks[0].line_end], [5, 7]);
    assert.equal(corpus.chunks[1].text, "Android only");
    await writeFile(join(root, "eyefox.md"), "# Eyefox Puzzle\n\n## Gameplay\n");
    assert.deepEqual((await exportCorpus(root)).chunks.map(chunk => chunk.text), ["Eyefox Puzzle", "Gameplay"]);
  } finally { await cleanup(); }
});

test("targeting one file preserves its relative identity and skips unrelated broken sources", async () => {
  const { root, cleanup } = await fixture();
  try {
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "one.md"), "Known passage.");
    const all = await exportCorpus(root);
    await writeFile(join(root, "broken.md"), Buffer.from([255]));
    await symlink(join(root, "docs"), join(root, "alias"));
    assert.deepEqual(await exportCorpus(root, "docs/one.md"), all);
    await assert.rejects(exportCorpus(root, "alias/one.md"), /Symlinks/);
    await assert.rejects(exportCorpus(root, "../escape.md"));
    await assert.rejects(exportCorpus(root, "docs"));
    await assert.rejects(exportCorpus(root, "missing.md"));
  } finally { await cleanup(); }
});
