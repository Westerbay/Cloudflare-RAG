import assert from "node:assert/strict";
import test from "node:test";
import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import { planPublication, type Catalog } from "../modules/documents/domain/documents.ts";
import { publish } from "../modules/documents/application/publish.ts";
import type { PublicationPorts } from "../modules/documents/application/ports.ts";

const corpus = {
  recipe: "current",
  chunks: [{ chunk_id: "a".repeat(64), document_path: "new.md", heading: null,
    line_start: 1, line_end: 1, text: "New document" }],
};

function activeCatalog(): Catalog {
  return {
    generation: "previous", namespace: "stable", model: EMBEDDING_MODEL, recipe: corpus.recipe,
    documents: new Map([["old.md", { recipe: corpus.recipe, chunkIds: new Set(["b".repeat(64)]) }]]),
  };
}

test("planning a rename leaves the active catalog intact until publication", () => {
  const current = activeCatalog();
  const plan = planPublication(current, { remove: "old.md", corpus });
  assert.deepEqual([...plan.documents.keys()], ["new.md"]);
  assert.deepEqual(current, activeCatalog());
  assert.equal(plan.count, 1);
  assert.equal(plan.namespace, current.namespace);
});

test("only an explicit activation rejection allows discarding the staged vectors", async () => {
  for (const outcome of ["rejected", "unknown"]) {
    const discarded: string[] = [];
    const ports: PublicationPorts = {
      store: {
        async current() { return activeCatalog(); },
        async stage() {},
        async activate() {
          if (outcome === "unknown") throw new Error("Lost confirmation");
          return false;
        },
        async discardVectors(generation) { discarded.push(generation); },
        async pendingVectors() { assert.fail("Cleanup requires confirmed activation"); },
        async acknowledge() { assert.fail("No deletions to acknowledge"); },
      },
      index: {
        async checkCapacity() {},
        async upsert() {},
        async remove() { assert.fail("Possibly active vectors must be preserved"); },
      },
      identify(plan) {
        return { generation: "next", fingerprint: "stamp",
          chunks: plan.chunks.map(chunk => ({ ...chunk, vectorId: "next-vector" })) };
      },
      async embed() { return [1]; },
    };
    await assert.rejects(publish(ports, { corpus, remove: "old.md" }),
      outcome === "unknown" ? /Lost confirmation/ : /Active corpus changed/);
    assert.deepEqual(discarded, outcome === "unknown" ? [] : ["next"]);
  }
});
