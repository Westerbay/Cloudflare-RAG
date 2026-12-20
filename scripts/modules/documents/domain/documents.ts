import { MAX_CHUNKS, MAX_DOCUMENTS } from "@small-rag/contracts/corpus";
import type { Corpus } from "@small-rag/contracts/corpus";
import { EMBEDDING_MODEL } from "@small-rag/contracts/config";

interface DocumentVersion {
  recipe: string;
  chunkIds: Set<string>;
}

function sameVersion(old: DocumentVersion, incoming: DocumentVersion) {
  return old.recipe === incoming.recipe && old.chunkIds.size === incoming.chunkIds.size
    && [...incoming.chunkIds].every(id => old.chunkIds.has(id));
}

export interface Catalog {
  generation: string | null;
  namespace: string | null;
  model: string | null;
  recipe: string | null;
  documents: Map<string, DocumentVersion>;
}

export function recordChunk(documents: Catalog["documents"], path: string, recipe: string, id: string) {
  const version = documents.get(path) ?? { recipe, chunkIds: new Set<string>() };
  version.chunkIds.add(id);
  documents.set(path, version);
}

export type DocumentChange = { corpus: Corpus; remove?: string } | { remove: string; corpus?: never };

export function embeddingText(chunk: Corpus["chunks"][number]) {
  const context = [`Document: ${chunk.document_path}`];
  if (chunk.heading) context.push(`Heading: ${chunk.heading}`);
  return `${context.join("\n")}\n\n${chunk.text}`;
}

export function planPublication(current: Catalog, { corpus, remove }: DocumentChange) {
  const documents = new Map(current.documents);
  if (remove !== undefined && !documents.delete(remove)) throw new Error("Document is not active");
  const recipe = corpus?.recipe ?? current.recipe;
  const model = corpus ? EMBEDDING_MODEL : current.model;
  if (!recipe || !model) throw new Error("No active corpus");
  const incoming = new Map<string, DocumentVersion>();
  for (const chunk of corpus?.chunks ?? []) {
    recordChunk(incoming, chunk.document_path, recipe, chunk.chunk_id);
  }

  if (remove && corpus && (incoming.size !== 1 || current.documents.has(corpus.chunks[0].document_path))) {
    throw new Error("Rename requires one new document path that is not already active");
  }
  const added: string[] = [], updated: string[] = [];
  const sameModel = current.model === model;
  for (const [path, version] of incoming) {
    const old = current.documents.get(path);
    if (sameModel && old && sameVersion(old, version)) continue;
    if (old) updated.push(path);
    else added.push(path);
    documents.set(path, version);
  }
  if (!sameModel && documents.size !== incoming.size) {
    throw new Error("Embedding model changed. Re-export all active documents together.");
  }
  const changed = new Set([...added, ...updated]);
  const chunks = (corpus?.chunks ?? []).filter(chunk => changed.has(chunk.document_path));
  const count = [...documents.values()].reduce((total, doc) => total + doc.chunkIds.size, 0);
  if (documents.size > MAX_DOCUMENTS) throw new Error(`Merged corpus exceeds ${MAX_DOCUMENTS} documents`);
  if (count > MAX_CHUNKS) throw new Error(`Merged corpus exceeds ${MAX_CHUNKS} chunks`);
  return { previous: current.generation, documents, added, updated, chunks, count, recipe, model, remove,
    namespace: sameModel ? current.namespace : null };
}

export type Publication = ReturnType<typeof planPublication>;
