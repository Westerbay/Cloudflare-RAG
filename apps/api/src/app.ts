import type { ChatInput } from "@small-rag/contracts/chat";
import { similarityThreshold } from "@small-rag/contracts/config";
import type { Database } from "@small-rag/database/bindings";
import type { AIBinding, Env } from "./shared/infrastructure/bindings.ts";
import { ServiceAvailability } from "./shared/infrastructure/availability.ts";
import { route } from "./shared/presentation/router.ts";
import { generation } from "./modules/chat/infrastructure/generation.ts";
import { chatResponse } from "./modules/chat/presentation/controller.ts";
import { checkIndex, retrieve } from "./modules/retrieval/application/retrieve.ts";
import { d1Passages } from "./modules/retrieval/infrastructure/d1.ts";
import { vectorSearch } from "./modules/retrieval/infrastructure/vectorize.ts";
import { embedQuery } from "./modules/retrieval/infrastructure/query.ts";

// Reused bindings share a pause within this isolate; no dependency on writable D1.
const availabilityByDatabase = new WeakMap<Database, ServiceAvailability>();

function availabilityFor(db: Database) {
  const existing = availabilityByDatabase.get(db);
  if (existing) return existing;
  const services = new ServiceAvailability();
  availabilityByDatabase.set(db, services);
  return services;
}

export async function handleRequest(request: Request, env: Env, prompt: string, now?: Date): Promise<Response> {
  const clock = () => now?.getTime() ?? Date.now();
  const services = availabilityFor(env.DB);
  const ai: AIBinding = {
    run: (model, input) => services.run("workers_ai", () => env.AI.run(model, input), clock, request.signal),
  };
  const reader = d1Passages(env.DB, services, clock);
  const vectors = vectorSearch(env.VECTORS, services, clock);
  const search = { reader, vectors, embed: (input: ChatInput) => embedQuery(ai, input) };
  const access = {
    publicChat: env.PUBLIC_CHAT_ENABLED === "true",
    origins: env.PUBLIC_CHAT_ORIGINS,
    password: env.BASIC_AUTH_PASSWORD,
  };
  return route(request, access, {
    async ready() {
      similarityThreshold(env.MIN_SIMILARITY);
      services.check(clock());
      await checkIndex(reader, vectors);
    },
    chat(req, headers) {
      return chatResponse(req, {
        retrieve(input) {
          services.check(clock());
          return retrieve(search, input, similarityThreshold(env.MIN_SIMILARITY));
        },
        ...generation(ai, prompt, services, clock, req.signal),
      }, headers);
    },
  }, clock);
}
