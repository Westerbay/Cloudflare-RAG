import type { Corpus } from "@small-rag/contracts/corpus";
import type { Catalog, Publication } from "../domain/documents.ts";

export interface PublicationHistory {
  history(path: string): Promise<{ version: string | null; published_at: string }[]>;
  version(path: string, version: string): Promise<Corpus>;
}

export interface DocumentStore {
  current(): Promise<Catalog>;
  stage(generation: string, fingerprint: string, plan: Publication, chunks: StagedChunk[]): Promise<void>;
  activate(previous: string | null, generation: string | null, count: number): Promise<boolean>;
  discardVectors(generation: string): Promise<void>;
  pendingVectors(): Promise<string[]>;
  acknowledge(ids: string[]): Promise<void>;
}

export type StagedChunk = Corpus["chunks"][number] & { vectorId: string };

export interface PassageIndex {
  checkCapacity(additional: number): Promise<void>;
  upsert(namespace: string, vectors: { id: string; values: number[] }[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
}

export interface PublicationPorts {
  store: DocumentStore;
  index: PassageIndex;
  embed(text: string): Promise<number[]>;
  identify(plan: Publication): { generation: string; fingerprint: string; chunks: StagedChunk[] };
}
