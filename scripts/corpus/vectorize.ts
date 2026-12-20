import { z } from "zod";
import { embeddingResponseSchema } from "@small-rag/contracts/ai";
import { EMBEDDING_MODEL, DIMENSIONS } from "@small-rag/contracts/config";
import type { CloudflareClient } from "../cloudflare-api.ts";
import type { PassageIndex } from "./publish.ts";

const indexInfoSchema = z.object({
  dimensions: z.number(), vectorCount: z.number().int().nonnegative(), processedUpToMutation: z.string().optional(),
});
const mutationSchema = z.object({ mutationId: z.string().min(1) });
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function vectorize(client: CloudflareClient, name: string, pause = sleep): PassageIndex {
  const path = `/vectorize/v2/indexes/${encodeURIComponent(name)}`;
  const info = async () => indexInfoSchema.parse(await client.call(`${path}/info`));

  async function waitForMutation(raw: unknown) {
    const { mutationId } = mutationSchema.parse(raw);
    for (let attempt = 0; attempt < 60; attempt++) {
      if ((await info()).processedUpToMutation === mutationId) return;
      await pause(2000);
    }
    throw new Error("Vectorize mutation was not confirmed");
  }

  return {
    async checkCapacity(additional) {
      const current = await info();
      if (current.dimensions !== DIMENSIONS) throw new Error("Incompatible Vectorize index info");
      if ((current.vectorCount + additional) * DIMENSIONS > 5_000_000) {
        throw new Error("Indexing would exceed the free stored-dimensions allowance");
      }
    },
    async remove(ids) {
      await waitForMutation(await client.call(`${path}/delete_by_ids`, {
        method: "POST", body: JSON.stringify({ ids }),
      }));
    },
    async embed(text) {
      const response = await client.call(`/ai/run/${EMBEDDING_MODEL}`, {
        method: "POST", body: JSON.stringify({ text: [text] }),
      });
      return embeddingResponseSchema.parse(response).data[0];
    },
    async upsert(namespace, vectors) {
      const lines = vectors.map(vector => JSON.stringify({ ...vector, namespace }));
      const form = new FormData();
      form.set("vectors", new Blob([lines.join("\n") + "\n"], { type: "application/x-ndjson" }), "vectors.ndjson");
      await waitForMutation(await client.call(`${path}/upsert`, { method: "POST", body: form }));
    },
  };
}
