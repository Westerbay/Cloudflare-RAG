import { createHash, randomUUID } from "node:crypto";
import type { Corpus } from "@small-rag/contracts/corpus";
import { embeddingText, planPublication } from "./documents.ts";
import type { Catalog, DocumentChange, Publication } from "./documents.ts";

export interface DocumentStore {
  current(): Promise<Catalog>;
  stage(generation: string, fingerprint: string, plan: Publication, chunks: StagedChunk[]): Promise<void>;
  activate(previous: string | null, generation: string | null, count: number): Promise<boolean>;
  discardVectors(generation: string): Promise<void>;
  pendingVectors(): Promise<string[]>;
  acknowledge(ids: string[]): Promise<void>;
}

export type StagedChunk = Corpus["chunks"][number] & { vectorId: string };

export interface PassageIndex {
  checkCapacity(additional: number): Promise<void>;
  embed(text: string): Promise<number[]>;
  upsert(namespace: string, vectors: { id: string; values: number[] }[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export async function cleanVectors(store: DocumentStore, index: PassageIndex) {
  let removed = 0;
  while (true) {
    const ids = await store.pendingVectors();
    if (!ids.length) return { removed };
    await index.remove(ids);
    await store.acknowledge(ids);
    removed += ids.length;
  }
}

async function stage(store: DocumentStore, index: PassageIndex, plan: Publication) {
  if (!plan.count) return null;
  if (plan.chunks.length) await index.checkCapacity(plan.chunks.length);
  const generation = randomUUID();
  const chunks = plan.chunks.map(chunk => ({ ...chunk, vectorId: hash(`${generation}\0${chunk.chunk_id}`) }));
  const vectors = [];
  for (const chunk of chunks) {
    vectors.push({ id: chunk.vectorId, values: await index.embed(embeddingText(chunk)) });
  }
  const manifest = [...plan.documents].map(([path, doc]) => JSON.stringify([path, ...[...doc.chunkIds].sort()]));
  const fingerprint = hash(manifest.sort().join("\n"));
  await store.stage(generation, fingerprint, plan, chunks);
  if (chunks.length) {
    try { await index.upsert(plan.namespace ?? generation, vectors); }
    catch (error) {
      await store.discardVectors(generation);
      throw error;
    }
  }
  return generation;
}

export async function publish(store: DocumentStore, index: PassageIndex, change: DocumentChange, preview = false) {
  const plan = planPublication(await store.current(), change);
  const summary = { added: plan.added, updated: plan.updated, removed: plan.remove, chunks: plan.count, indexed: plan.chunks.length };
  const unchanged = !plan.chunks.length && !plan.remove;
  if (preview || unchanged) return { ...summary, generation: plan.previous, preview, unchanged };

  const generation = await stage(store, index, plan);
  // A transport failure may mean activation succeeded. Never discard vectors
  // unless the database explicitly declined this publication.
  if (!await store.activate(plan.previous, generation, plan.count)) {
    if (generation) await store.discardVectors(generation);
    throw new Error("Active corpus changed or staging is incomplete. Inspect the active documents before retrying.");
  }
  if (plan.remove || plan.updated.length) {
    try { await cleanVectors(store, index); }
    catch (cause) {
      throw new Error("Documents published. Vector cleanup incomplete. Run pnpm corpus:cleanup --apply.", { cause });
    }
  }
  return { ...summary, generation, unchanged: false };
}
