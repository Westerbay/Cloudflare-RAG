import { EMBEDDING_MODEL } from "@small-rag/contracts/config";
import { EMBEDDING_RECIPE, EXTRACTION_RECIPE, recipeSchema, type Corpus } from "@small-rag/contracts/corpus";

export function checkRecipe(corpus: Corpus) {
  const recipe = recipeSchema.parse(JSON.parse(corpus.recipe));
  if (recipe.embedding_model !== EMBEDDING_MODEL) throw new Error("Export recipe has an incompatible embedding model");
  if (recipe.embedding_recipe !== EMBEDDING_RECIPE) throw new Error("Export recipe has an incompatible embedding representation. Re-export the corpus.");
  if (recipe.corpus !== EXTRACTION_RECIPE) throw new Error("Export recipe has an incompatible extraction version. Re-export the corpus.");
  return corpus;
}
