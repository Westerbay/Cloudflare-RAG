import type { Evidence } from "@small-rag/contracts/chat";
import { MAX_EVIDENCE_CHARS } from "@small-rag/contracts/config";

export interface Match { id: string; score: number }
export type Passage = Omit<Evidence, "id">;

export function rankedIds(hits: Match[], threshold: number) {
  const relevant = hits.filter(hit => Number.isFinite(hit.score) && hit.score >= threshold);
  return [...new Set(relevant.map(hit => hit.id))];
}

export function selectEvidence(passages: Passage[]): Evidence[] {
  const evidence: Evidence[] = [];
  let remaining = MAX_EVIDENCE_CHARS;
  for (const passage of passages) {
    if (!remaining) break;
    const text = passage.text.slice(0, remaining);
    if (!text.trim()) continue;
    evidence.push({ ...passage, text, id: `s${evidence.length + 1}` });
    remaining -= text.length;
  }
  return evidence;
}
