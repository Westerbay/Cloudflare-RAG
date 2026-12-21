import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Wrangler resolves aliases before Markdown module rules. Plain text aliases
// keep the instructions out of CLI arguments and require no generated files.
export function promptAliases(root: string): string[] {
  const args: string[] = [];
  for (const name of ["persona", "SOUL"]) {
    const path = join(root, "data", "prompts", name + ".txt");
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) continue;
    if (!file.isFile() || !readFileSync(path, "utf8").trim()) {
      throw new Error(name + ".txt must be a non-empty regular file");
    }
    args.push("--alias", "../../../prompts/" + name + ".md:" + path);
  }
  return args;
}
