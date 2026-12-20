import type { ChatInput, Evidence, ModelAnswer } from "@small-rag/contracts/chat";
import { validateAnswer, type Answer } from "../domain/answer.ts";

export interface AnswerContext {
  question: string;
  evidence: Evidence[];
  searchQuestion: string;
}

// Opening can fail before the response starts. Once open, cancellation and
// terminal validation belong to this single inference.
export interface AnswerStream<T> {
  consume(emit: (text: string) => void): Promise<T>;
  cancel(reason?: unknown): Promise<void>;
}

export interface ChatPorts {
  retrieve(input: ChatInput): Promise<Pick<AnswerContext, "evidence" | "searchQuestion">>;
  generate(context: AnswerContext): Promise<ModelAnswer>;
  openStream(context: AnswerContext): Promise<AnswerStream<ModelAnswer>>;
}

type Reply = { kind: "answer"; answer: Answer } | { kind: "stream"; stream: AnswerStream<Answer> };

export async function ask(ports: ChatPorts, input: ChatInput, stream: boolean): Promise<Reply> {
  const context = { question: input.message, ...await ports.retrieve(input) };
  if (!stream) {
    const answer = await ports.generate(context);
    return { kind: "answer", answer: validateAnswer(answer, context.evidence) };
  }

  const source = await ports.openStream(context);
  return { kind: "stream", stream: {
    async consume(emit) {
      return validateAnswer(await source.consume(emit), context.evidence);
    },
    cancel: reason => source.cancel(reason),
  } };
}
