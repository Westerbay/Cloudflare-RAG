import type { VectorBinding } from "../../../shared/infrastructure/bindings.ts";
import type { ServiceAvailability } from "../../../shared/infrastructure/availability.ts";
import type { VectorSearch } from "../application/retrieve.ts";

// Vectorize V2's maximum without metadata or values. D1 filters inactive IDs
// before applying the much smaller evidence budget.
const CANDIDATE_LIMIT = 100;

export function vectorSearch(index: VectorBinding, services: ServiceAvailability, clock: () => number): VectorSearch {
  return {
    async dimensions() {
      const info = await services.run("vectorize", () => index.describe(), clock);
      return info.dimensions;
    },
    async search(vector, namespace) {
      const result = await services.run("vectorize", () =>
        index.query(vector, { topK: CANDIDATE_LIMIT, namespace, returnMetadata: "none" }), clock);
      return result.matches;
    },
  };
}
