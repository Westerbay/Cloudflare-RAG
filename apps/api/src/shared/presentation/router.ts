import { authorize, type AccessPolicy } from "./access.ts";
import { errorResponse, json } from "./http.ts";

interface Routes {
  ready(): Promise<void>;
  chat(request: Request, headers: Record<string, string>): Promise<Response>;
}

export async function route(request: Request, policy: AccessPolicy, routes: Routes, clock: () => number) {
  const headers: Record<string, string> = {};
  try {
    const path = new URL(request.url).pathname;
    const chat = path === "/v1/chat";
    const response = await authorize(request, chat, policy, headers);
    if (response) return response;
    if (request.method === "GET" && path === "/health/live") return json({ status: "ok" });
    if (request.method === "GET" && path === "/health/ready") {
      await routes.ready();
      return json({ status: "ok" });
    }
    if (request.method === "POST" && chat) return await routes.chat(request, headers);
    return json({ detail: "Not found" }, 404);
  } catch (error) {
    return errorResponse(error, headers, clock());
  }
}
