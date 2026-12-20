import type { ChatInput, Evidence } from "@small-rag/contracts/chat";
import { MAX_EVIDENCE_CHARS, TOP_K } from "@small-rag/contracts/config";

export interface RetrievalPorts {
  activeIndex(): Promise<{ generation: string; namespace: string }>;
  embed(input: ChatInput): Promise<{ question: string; vector: number[] }>;
  search(vector: number[], namespace: string): Promise<{ id: string; score: number }[]>;
  passages(generation: string, ids: string[], limit: number): Promise<Omit<Evidence, "id">[]>;
}

export async function retrieve(ports: RetrievalPorts, input: ChatInput, threshold: number) {
  const { generation, namespace } = await ports.activeIndex();
  const { question, vector } = await ports.embed(input);
  const hits = await ports.search(vector, namespace);
  const ids = new Set(hits.filter(hit => Number.isFinite(hit.score) && hit.score >= threshold).map(hit => hit.id));
  const passages = ids.size ? await ports.passages(generation, [...ids], TOP_K) : [];
  const evidence: Evidence[] = [];
  let remaining = MAX_EVIDENCE_CHARS;
  for (const passage of passages) {
    if (!remaining) break;
    const text = passage.text.slice(0, remaining);
    if (!text.trim()) continue;
    evidence.push({ ...passage, text, id: `s${evidence.length + 1}` });
    remaining -= text.length;
  }
  return { evidence, searchQuestion: question };
}
