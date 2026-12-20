import { ServiceSleeping } from "../application/service-sleeping.ts";
import { sleepingPayload } from "./sleeping.ts";

export class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function json(value: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...extraHeaders } });
}

export function errorResponse(error: unknown, headers: Record<string, string>, now: number) {
  if (error instanceof RequestError) return json({ detail: error.message }, error.status, headers);
  if (error instanceof ServiceSleeping) {
    const seconds = Math.max(1, Math.ceil((error.pause.retryAt - now) / 1000));
    return json(sleepingPayload(error), 503, { ...headers, "Retry-After": String(seconds) });
  }
  // Never expose provider payloads, credentials, questions or passages.
  return json({ detail: "RAG service is unavailable" }, 503, headers);
}
