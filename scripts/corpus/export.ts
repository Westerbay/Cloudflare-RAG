import { createHash } from "node:crypto";
import { markdownSources } from "./sources.ts";
import MarkdownIt from "markdown-it";
import { chunkBlocks } from "@small-rag/core/chunking";
import type { ExtractedBlock } from "@small-rag/core/chunking";
import { CHUNK_SIZE, CHUNK_OVERLAP, MAX_CHUNKS,
  EMBEDDING_RECIPE, EXTRACTION_RECIPE, corpusSchema } from "@small-rag/contracts/corpus";
import type { Corpus } from "@small-rag/contracts/corpus";
import { EMBEDDING_MODEL } from "@small-rag/contracts/config";

const parser = new MarkdownIt("commonmark");
const hash = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
interface Section {
  blocks: ExtractedBlock[];
  hasBody: boolean;
  hasDescendantBody: boolean;
}

export function extractBlocks(content: string): ExtractedBlock[] {
  const tokens = parser.parse(content, {});
  const headings: { level: number; title: string; section: Section }[] = [];
  let section: Section = { blocks: [], hasBody: false, hasDescendantBody: false };
  const sections = [section];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type === "heading_open") {
      const level = Number(token.tag.slice(1));
      while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
      section = { blocks: [], hasBody: false, hasDescendantBody: false };
      sections.push(section);
      headings.push({ level, title: plainText(tokens[index + 1]), section });
    }
    if (!["inline", "fence", "code_block"].includes(token.type) || !token.map) continue;
    const text = plainText(token);
    if (!text) continue;
    if (tokens[index - 1]?.type !== "heading_open") {
      section.hasBody = true;
      for (const heading of headings) {
        if (heading.section !== section) heading.section.hasDescendantBody = true;
      }
    }
    section.blocks.push({ text, line_start: token.map[0] + 1, line_end: token.map[1],
      heading: headings.map(heading => heading.title).join(" > ") || null });
  }
  // Empty parents already label their descendants. Keep standalone leaf facts
  // and titles with body text; only the redundant parent-only vectors disappear.
  return sections.filter(section => section.hasBody || !section.hasDescendantBody)
    .flatMap(section => section.blocks);
}

function plainText(token: { content: string; children: { type: string; content: string }[] | null }): string {
  if (!token.children?.length) return token.content.trim();
  return token.children.map(child => {
    if (["text", "code_inline", "image"].includes(child.type)) return child.content;
    if (["softbreak", "hardbreak"].includes(child.type)) return "\n";
    return "";
  }).join("").trim();
}

export async function exportCorpus(directory: string, file?: string): Promise<Corpus> {
  const chunks: Corpus["chunks"] = [];
  for await (const { path, raw } of markdownSources(directory, file)) {
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
    catch { throw new Error("Markdown source must be UTF-8"); }
    const sourceHash = hash(raw);
    for (const window of chunkBlocks(extractBlocks(content), CHUNK_SIZE, CHUNK_OVERLAP)) {
      chunks.push({ ...window, document_path: path,
        chunk_id: hash([path, sourceHash, String(window.ordinal), window.heading ?? "", window.text].join("\0")) });
      if (chunks.length > MAX_CHUNKS) throw new Error(`Corpus exceeds ${MAX_CHUNKS} chunks`);
    }
  }
  if (!chunks.length) throw new Error("Corpus has no indexable Markdown chunks");
  // Recipe changes require reindexing rather than mixing extraction identities.
  return corpusSchema.parse({ recipe: JSON.stringify({ corpus: EXTRACTION_RECIPE,
    embedding_model: EMBEDDING_MODEL, embedding_recipe: EMBEDDING_RECIPE,
    size_chars: CHUNK_SIZE, overlap_chars: CHUNK_OVERLAP }), chunks });
}
