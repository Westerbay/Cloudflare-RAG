import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { documentPathSchema, MAX_DOCUMENT_BYTES, MAX_DOCUMENTS } from "@small-rag/contracts/corpus";

const MAX_ENTRIES = 5000;

async function readSource(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(MAX_DOCUMENT_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = await file.read(bytes, size, bytes.length - size, null);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    if (size > MAX_DOCUMENT_BYTES) throw new Error(`Markdown source exceeds ${MAX_DOCUMENT_BYTES} bytes`);
    return bytes.subarray(0, size);
  } finally { await file.close(); }
}

export async function* markdownSources(directory: string, file?: string) {
  const selection = file === undefined ? undefined : documentPathSchema.parse(file).split("/");
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Corpus root must be a directory");
  let visited = 0, documents = 0;

  async function* walk(directory: string, depth: number): AsyncGenerator<string> {
    const names = selection ? [selection[depth]] : (await readdir(directory)).sort();
    for (const name of names) {
      if (++visited > MAX_ENTRIES) throw new Error(`Corpus traversal exceeds ${MAX_ENTRIES} entries`);
      const path = join(directory, name), info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error("Symlinks are not allowed in the corpus");
      if (info.isDirectory()) {
        if (selection && depth + 1 === selection.length) throw new Error("--file requires a Markdown file");
        yield* walk(path, depth + 1);
        continue;
      }
      if (selection && depth + 1 !== selection.length) throw new Error("Invalid document path");
      if (![".md", ".markdown"].includes(extname(path).toLowerCase())) continue;
      if (!info.isFile()) throw new Error("Markdown source must be a regular file");
      if (++documents > MAX_DOCUMENTS) throw new Error(`Corpus exceeds ${MAX_DOCUMENTS} documents`);
      yield path;
    }
  }

  for await (const path of walk(root, 0)) {
    const resolved = await realpath(path), documentPath = relative(root, resolved);
    if (isAbsolute(documentPath) || documentPath === ".." || documentPath.startsWith(`..${sep}`)) {
      throw new Error("Source is outside corpus root");
    }
    yield { path: documentPath.split(sep).join("/"), raw: await readSource(resolved) };
  }
}
