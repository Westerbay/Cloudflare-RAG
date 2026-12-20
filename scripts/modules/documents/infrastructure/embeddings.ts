import { embeddingResponseSchema } from "@small-rag/contracts/ai";
import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import type { CloudflareClient } from "../../../../infra/cloudflare-api.ts";

export async function embedDocument(client: CloudflareClient, text: string) {
  const response = await client.call("/ai/run/" + EMBEDDING_MODEL, {
    method: "POST", body: JSON.stringify({ text: [text] }),
  });
  return embeddingResponseSchema.parse(response).data[0];
}
