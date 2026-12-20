import { createHash, randomUUID } from "node:crypto";
import type { Publication } from "../domain/documents.ts";

export function hash(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

export function identify(plan: Publication) {
  const generation = randomUUID();
  const chunks = plan.chunks.map(chunk => ({ ...chunk, vectorId: hash(`${generation}\0${chunk.chunk_id}`) }));
  const manifest = [...plan.documents].map(([path, doc]) => JSON.stringify([path, ...[...doc.chunkIds].sort()]));
  const fingerprint = hash(manifest.sort().join("\n"));
  return { generation, fingerprint, chunks };
}
