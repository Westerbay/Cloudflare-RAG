import type { Evidence, ModelAnswer } from "@small-rag/contracts/chat";

export type Answer = ReturnType<typeof validateAnswer>;

export function validateAnswer(value: ModelAnswer, evidence: Evidence[]) {
  if (evidence.length === 0 && value.status !== "insufficient_context") throw new Error("Invalid refusal status");
  const chosen = new Map(evidence.map(item => [item.id, item]));
  const citations = [...new Set(value.citations)].map(id => {
    const item = chosen.get(id);
    if (!item) throw new Error("Unknown citation");
    return { chunk_id: item.chunk_id, path: item.path, line_start: item.lines[0], line_end: item.lines[1] };
  });
  if ((value.status === "answered" && citations.length === 0)
      || (value.status !== "answered" && citations.length !== 0)) throw new Error("Invalid citation status");
  return { status: value.status, answer: value.answer.trim(), citations };
}
