import { json, RequestError } from "./http.ts";

export interface AccessPolicy {
  password?: string;
  publicChat: boolean;
  origins?: string;
}

function publicChatHeaders(request: Request, configuredOrigins = ""): Record<string, string> {
  const origins = configuredOrigins.split(",").map(origin => origin.trim()).filter(Boolean);
  if (origins.length === 0) throw new Error("Public chat origins are not configured");
  for (const origin of origins) {
    const url = new URL(origin);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== origin) {
      throw new Error("Invalid public chat origin");
    }
  }
  const origin = request.headers.get("Origin");
  if (origin === null) return {};
  if (!origins.includes(origin)) throw new RequestError(403, "Origin is not allowed");
  return { "Access-Control-Allow-Origin": origin, "Access-Control-Expose-Headers": "Retry-After" };
}

async function authenticated(request: Request, password: string): Promise<boolean> {
  let supplied: string;
  const header = request.headers.get("Authorization") ?? "";
  try {
    if (!header.startsWith("Basic ") || header.length > 4096) return false;
    supplied = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), char => char.charCodeAt(0)));
  } catch { return false; }
  const encoder = new TextEncoder();
  const [expected, actual] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(`rag:${password}`)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const left = new Uint8Array(expected), right = new Uint8Array(actual);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

export async function authorize(request: Request, chatRoute: boolean, policy: AccessPolicy,
  headers: Record<string, string>): Promise<Response | undefined> {
  const { method } = request;
  if (!policy.publicChat || !chatRoute || (method !== "POST" && method !== "OPTIONS")) {
    if (!policy.password || policy.password.length < 16) {
      return json({ detail: "Service authentication is not configured" }, 503);
    }
    if (!await authenticated(request, policy.password)) {
      return json({ detail: "Authentication required" }, 401, { "WWW-Authenticate": 'Basic realm="Small RAG", charset="UTF-8"' });
    }
    return;
  }

  headers.Vary = "Origin";
  Object.assign(headers, publicChatHeaders(request, policy.origins));
  if (method === "OPTIONS") {
    const requestedHeaders = (request.headers.get("Access-Control-Request-Headers") ?? "")
      .split(",").map(header => header.trim().toLowerCase()).filter(Boolean);
    if (request.headers.get("Access-Control-Request-Method") !== "POST"
        || requestedHeaders.some(header => header !== "content-type")) {
      throw new RequestError(403, "Preflight is not allowed");
    }
    return new Response(null, { status: 204, headers: { ...headers,
      "Cache-Control": "no-store", "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type" } });
  }
}
