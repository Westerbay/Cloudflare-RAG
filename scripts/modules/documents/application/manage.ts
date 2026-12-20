import type { DocumentChange } from "../domain/documents.ts";
import { checkRecipe } from "../domain/recipe.ts";
import type { PublicationHistory, PublicationPorts } from "./ports.ts";
import { publish, cleanVectors } from "./publish.ts";

export function documentOperations(ports: PublicationPorts & { store: PublicationHistory }) {
  const { store, index } = ports;
  return {
    async list() {
      const { generation, documents } = await store.current();
      return { generation, documents: [...documents].map(([path, doc]) => ({ path, chunks: doc.chunkIds.size })) };
    },
    async history(path: string) {
      return { path, versions: await store.history(path) };
    },
    async restore(path: string, version: string, preview: boolean) {
      const corpus = checkRecipe(await store.version(path, version));
      return publish(ports, { corpus }, preview);
    },
    publish(change: DocumentChange, preview = false) {
      return publish(ports, change, preview);
    },
    cleanup() {
      return cleanVectors(store, index);
    },
  };
}

export type DocumentOperations = ReturnType<typeof documentOperations>;
