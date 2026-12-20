import type { AnswerStream } from "../application/ask.ts";
import type { Answer } from "../domain/answer.ts";
import { ServiceSleeping } from "../../../shared/application/service-sleeping.ts";
import { sleepingPayload } from "../../../shared/presentation/sleeping.ts";

export function eventResponse(stream: AnswerStream<Answer>, signal: AbortSignal, headers: Record<string, string>) {
  const encoder = new TextEncoder();
  let bodyClosed = false;
  const abort = () => {
    // The request is already gone. There is no client to report cleanup errors to.
    void stream.cancel(signal.reason).catch(() => undefined);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: string, value: unknown) => {
        if (bodyClosed || signal.aborted) return;
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`));
      };
      async function pump() {
        try {
          if (signal.aborted) { abort(); return; }
          signal.addEventListener("abort", abort, { once: true });
          const answer = await stream.consume(delta => emit("delta", { delta }));
          emit("result", answer);
        } catch (error) {
          if (error instanceof ServiceSleeping) emit("sleeping", sleepingPayload(error));
          else emit("error", { code: "response" });
        } finally {
          signal.removeEventListener("abort", abort);
          if (!bodyClosed) controller.close();
        }
      }
      void pump();
    },
    async cancel(reason) {
      bodyClosed = true;
      signal.removeEventListener("abort", abort);
      await stream.cancel(reason);
    },
  });
  return new Response(body, { headers: { ...headers,
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform",
  } });
}
