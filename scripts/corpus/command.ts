import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { documentPathSchema } from "@small-rag/contracts/corpus";

const flag = { type: "boolean" } as const;
const value = { type: "string" } as const;
const writeOptions = { file: value, apply: flag, preview: flag };

function parseOptions<const T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`Specify --${token.name} only once`);
    seen.add(token.name);
  }
  return values;
}

function mode({ apply, preview, "export-only": exportOnly }: {
  apply?: boolean; preview?: boolean; "export-only"?: boolean;
}) {
  if ([apply, preview, exportOnly].filter(Boolean).length > 1) {
    throw new Error("Choose only one of --apply, --preview or --export-only");
  }
  if (apply) return "apply";
  if (preview) return "preview";
  return exportOnly ? "export" : "local";
}

function requiredFile(path: string | undefined) {
  if (!path) throw new Error("Specify --file with the exact relative document path");
  return documentPathSchema.parse(path);
}

export function parseCommand(args: string[]) {
  const [action, ...rest] = args;
  switch (action) {
    case "list":
      parseArgs({ args: rest });
      return { action } as const;
    case "history": {
      const values = parseOptions(rest, { file: value });
      return { action, file: requiredFile(values.file) } as const;
    }
    case "cleanup": {
      const values = parseOptions(rest, { apply: flag });
      return { action, apply: values.apply } as const;
    }
    case "delete": {
      const values = parseOptions(rest, writeOptions);
      return { action, file: requiredFile(values.file), mode: mode(values) } as const;
    }
    case "restore": {
      const values = parseOptions(rest, { ...writeOptions, version: value });
      if (!values.version) throw new Error("Specify --version from corpus:history");
      return { action, file: requiredFile(values.file), version: values.version, mode: mode(values) } as const;
    }
    default: {
      const values = parseOptions(args, {
        ...writeOptions, corpus: value, "rename-from": value, "export-only": flag,
      });
      const from = values["rename-from"];
      if (from !== undefined && (!values.file || values["export-only"])) {
        throw new Error("--rename-from requires --file on corpus:index");
      }
      return { action: "index", file: values.file, directory: values.corpus ?? "examples/corpus",
        from: from === undefined ? undefined : requiredFile(from), mode: mode(values) } as const;
    }
  }
}
