import { modelAnswerSchema } from "@small-rag/contracts/chat";
import { CHAT_MODEL, MAX_OUTPUT_TOKENS } from "@small-rag/contracts/config";
import { modelAnswer } from "../../../shared/infrastructure/workers-ai.ts";
import type { AIBinding } from "../../../shared/infrastructure/bindings.ts";
import type { ServiceAvailability } from "../../../shared/infrastructure/availability.ts";
import type { ChatPorts, AnswerContext } from "../application/ask.ts";
import { readInference } from "./inference-stream.ts";

function answerGenerationInput(prompt: string, { question, evidence, searchQuestion }: AnswerContext, stream: boolean) {
  const refusalRequired = evidence.length === 0;
  const payload: Record<string, unknown> = {
    question, search_question: searchQuestion,
    evidence: evidence.map(({ chunk_id, ...passage }) => passage),
  };
  if (refusalRequired) payload.required_status = "insufficient_context";
  let citationSchema: Record<string, unknown>;
  if (refusalRequired) citationSchema = { type: "array", maxItems: 0, items: { type: "string" } };
  else citationSchema = { type: "array", items: { type: "string", enum: evidence.map(item => item.id) } };
  const schema = {
    type: "object",
    properties: {
      status: { type: "string", enum: refusalRequired ? ["insufficient_context"]
        : ["answered", "insufficient_context", "out_of_scope"] },
      answer: { type: "string", minLength: 1 },
      citations: citationSchema,
    },
    required: ["status", "answer", "citations"], additionalProperties: false,
  };
  return {
    messages: [{ role: "system", content: prompt }, { role: "user", content: JSON.stringify(payload) }],
    // Workers AI does not support response_format together with streaming.
    ...(!stream ? { response_format: { type: "json_schema", json_schema: schema } } : {}),
    max_tokens: MAX_OUTPUT_TOKENS, temperature: 0.1, stream,
  };
}

export function generation(ai: AIBinding, prompt: string, availability: ServiceAvailability, clock: () => number,
  signal: AbortSignal): Pick<ChatPorts, "generate" | "openStream"> {
  return {
    async generate(context) {
      const raw = await ai.run(CHAT_MODEL, answerGenerationInput(prompt, context, false));
      return modelAnswerSchema.parse(modelAnswer(raw));
    },
    async openStream(context) {
      signal.throwIfAborted();
      const raw = await ai.run(CHAT_MODEL, answerGenerationInput(prompt, context, true));
      if (!(raw instanceof ReadableStream)) throw new Error("Missing provider stream");
      return readInference(raw, availability, clock);
    },
  };
}
