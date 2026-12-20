import type { Corpus } from "@small-rag/contracts/corpus";
import type { DocumentOperations } from "../application/manage.ts";
import type { DocumentChange } from "../domain/documents.ts";
import { checkRecipe } from "../domain/recipe.ts";
import { parseCommand } from "./command.ts";

interface Operator {
  exportCorpus(directory: string, file?: string): Promise<Corpus>;
  connect(): Promise<DocumentOperations>;
}

function localPlan(change: DocumentChange) {
  const paths = new Set(change.corpus?.chunks.map(chunk => chunk.document_path));
  const actions = [];
  if (paths.size) actions.push(`Add or update ${[...paths].join(", ")} (${change.corpus?.chunks.length} local chunks)`);
  if (change.remove) actions.push(`Remove ${change.remove} from chat and retain its D1 history`);
  return { plan: actions.join(". "), remote: false,
    next: "No remote calls made. Use --preview to compare against D1 or --apply to publish." };
}

export async function execute(args: string[], operator: Operator) {
  const command = parseCommand(args);
  switch (command.action) {
    case "list":
      return (await operator.connect()).list();
    case "history":
      return (await operator.connect()).history(command.file);
    case "cleanup":
      if (!command.apply) return { plan: "Retry pending vector deletions. Use --apply to run.", remote: false };
      return (await operator.connect()).cleanup();
    case "restore":
      if (command.mode === "local") {
        return { plan: `Restore ${command.file} from version ${command.version}. Use --preview or --apply.`, remote: false };
      }
      return (await operator.connect()).restore(command.file, command.version, command.mode === "preview");
    case "delete": {
      const change = { remove: command.file };
      if (command.mode === "local") return localPlan(change);
      return (await operator.connect()).publish(change, command.mode === "preview");
    }
    case "index": {
      const corpus = checkRecipe(await operator.exportCorpus(command.directory, command.file));
      if (command.mode === "export") return corpus;
      const change = { corpus, remove: command.from };
      if (command.mode === "local") return localPlan(change);
      return (await operator.connect()).publish(change, command.mode === "preview");
    }
  }
}
