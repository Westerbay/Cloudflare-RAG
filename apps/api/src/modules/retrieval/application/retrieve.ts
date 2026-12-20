import type { ChatInput } from "@small-rag/contracts/chat";
import { DIMENSIONS, TOP_K } from "@small-rag/contracts/config";
import { rankedIds, selectEvidence, type Match, type Passage } from "../domain/evidence.ts";

export interface PassageReader {
  activeIndex(): Promise<{ generation: string; namespace: string }>;
  passages(generation: string, ids: string[], limit: number): Promise<Passage[]>;
}

export interface VectorSearch {
  search(vector: number[], namespace: string): Promise<Match[]>;
  dimensions(): Promise<number>;
}

export interface RetrievalPorts {
  reader: PassageReader;
  vectors: VectorSearch;
  embed(input: ChatInput): Promise<{ question: string; vector: number[] }>;
}

export async function checkIndex(reader: Pick<PassageReader, "activeIndex">, vectors: Pick<VectorSearch, "dimensions">) {
  await reader.activeIndex();
  if (await vectors.dimensions() !== DIMENSIONS) throw new Error("Incompatible vector index");
}

export async function retrieve({ reader, embed, vectors }: RetrievalPorts, input: ChatInput, threshold: number) {
  const { generation, namespace } = await reader.activeIndex();
  const { question, vector } = await embed(input);
  const hits = await vectors.search(vector, namespace);
  const ids = rankedIds(hits, threshold);
  const passages = ids.length ? await reader.passages(generation, ids, TOP_K) : [];
  return { evidence: selectEvidence(passages), searchQuestion: question };
}
