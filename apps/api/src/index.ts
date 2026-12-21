import persona from "../../../prompts/persona.md";
import systemPrompt from "../../../prompts/system.md";
import soul from "../../../prompts/SOUL.md";
import { handleRequest } from "./app.ts";
import type { Env } from "./shared/infrastructure/bindings.ts";

const prompt = [persona, systemPrompt, soul].map(part => part.trim()).join("\n\n");
export default {
  fetch(request: Request, env: Env) { return handleRequest(request, env, prompt); },
};
