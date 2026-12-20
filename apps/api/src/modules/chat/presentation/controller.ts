import { chatInputSchema, type ChatInput } from "@small-rag/contracts/chat";
import { MAX_BODY_BYTES } from "@small-rag/contracts/config";
import { json, RequestError } from "../../../shared/presentation/http.ts";
import { ask, type ChatPorts } from "../application/ask.ts";
import { eventResponse } from "./events.ts";

async function parseInput(request: Request): Promise<ChatInput> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json") {
    throw new RequestError(415, "Content-Type must be application/json");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(422, "Request body is required");
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new RequestError(413, "Request body is too large");
    }
    parts.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new RequestError(422, "Invalid JSON body"); }
  const parsed = chatInputSchema.safeParse(value);
  if (!parsed.success) throw new RequestError(422, "Invalid chat input");
  return parsed.data;
}

export async function chatResponse(request: Request, ports: ChatPorts, headers: Record<string, string>) {
  const input = await parseInput(request);
  const stream = request.headers.get("Accept")?.split(",")
    .some(type => type.trim().toLowerCase() === "text/event-stream") ?? false;
  const reply = await ask(ports, input, stream);
  return reply.kind === "stream" ? eventResponse(reply.stream, request.signal, headers)
    : json(reply.answer, 200, headers);
}
