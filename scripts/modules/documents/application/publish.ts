import { embeddingText, planPublication, type DocumentChange, type Publication } from "../domain/documents.ts";
import type { DocumentStore, PassageIndex, PublicationPorts } from "./ports.ts";

export async function cleanVectors(store: Pick<DocumentStore, "pendingVectors" | "acknowledge">,
  index: Pick<PassageIndex, "remove">) {
  let removed = 0;
  while (true) {
    const ids = await store.pendingVectors();
    if (!ids.length) return { removed };
    await index.remove(ids);
    await store.acknowledge(ids);
    removed += ids.length;
  }
}

async function stage({ store, index, embed, identify }: PublicationPorts, plan: Publication) {
  if (!plan.count) return null;
  if (plan.chunks.length) await index.checkCapacity(plan.chunks.length);
  const { generation, chunks, fingerprint } = identify(plan);
  const vectors = [];
  for (const chunk of chunks) {
    vectors.push({ id: chunk.vectorId, values: await embed(embeddingText(chunk)) });
  }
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

export async function publish(ports: PublicationPorts, change: DocumentChange, preview = false) {
  const { store, index } = ports;
  const plan = planPublication(await store.current(), change);
  const summary = { added: plan.added, updated: plan.updated, removed: plan.remove, chunks: plan.count, indexed: plan.chunks.length };
  const unchanged = plan.chunks.length === 0 && plan.remove === undefined;
  if (preview || unchanged) return { ...summary, generation: plan.previous, preview, unchanged };

  const generation = await stage(ports, plan);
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
