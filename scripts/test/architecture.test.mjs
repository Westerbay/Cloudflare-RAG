import assert from "node:assert/strict";
import { test } from "node:test";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "typescript/unstable/sync";

const root = fileURLToPath(new URL("../../", import.meta.url));
const projectPath = file => relative(root, file).split(sep).join("/");

const layers = {
  domain: ["domain"],
  application: ["application", "domain"],
  infrastructure: ["infrastructure", "application", "domain"],
  presentation: ["presentation", "application", "domain"],
};

function boundary(path) {
  const match = /^(apps\/api\/src|scripts)\/(modules\/[^/]+|shared)\/([^/]+)\//.exec(path);
  if (!match) return;
  const [, runtime, module, layer] = match;
  assert.ok(Object.hasOwn(layers, layer), "Unknown layer in " + path);
  return { runtime, module, layer };
}

function allowed(from, to) {
  if (from.startsWith("packages/core/src/")) return to.startsWith("packages/core/src/");
  if (from.startsWith("packages/contracts/src/")) return to === "zod" || to.startsWith("packages/contracts/src/");
  if (from.startsWith("packages/database/src/")) return to.startsWith("packages/database/src/");
  if (from.startsWith("infra/")) {
    return to.startsWith("infra/") || to.startsWith("node:") || to === "zod" || to === "@small-rag/contracts/config";
  }
  if (from === "scripts/index-cloudflare.ts") {
    return to.startsWith("scripts/modules/") || to.startsWith("infra/") || to.startsWith("node:")
      || to.startsWith("@small-rag/contracts/");
  }
  if (from === "apps/api/src/app.ts" || from === "apps/api/src/index.ts") {
    return to.startsWith("apps/api/src/") || to.startsWith("prompts/") || to.startsWith("@small-rag/");
  }

  const source = boundary(from);
  assert.ok(source, "Place code in a module or an explicit composition root: " + from);
  const target = boundary(to);
  if (target) {
    return source.runtime === target.runtime && (target.module === source.module || target.module === "shared")
      && layers[source.layer].includes(target.layer);
  }
  if (to.startsWith("@small-rag/contracts/") || to.startsWith("@small-rag/core/")) return true;
  if (source.layer === "presentation") return source.runtime === "scripts" && to === "node:util";
  if (source.layer !== "infrastructure") return false;
  if (source.runtime === "scripts") {
    return to.startsWith("node:") || ["infra/cloudflare-api.ts", "zod", "markdown-it"].includes(to);
  }
  return to.startsWith("@small-rag/database/") || ["eventsource-parser", "@streamparser/json"].includes(to);
}

test("production dependencies point inward and only composition roots connect modules", () => {
  // Compiler imports include type-only references and re-exports, even across lines.
  const api = new API();
  const violations = [];
  try {
    const snapshot = api.updateSnapshot({ openProjects: [resolve(root, "tsconfig.json")] });
    const [project] = snapshot.getProjects();
    for (const file of project.rootFiles) {
      const from = projectPath(file);
      if (from.includes("/test/") || from.endsWith(".d.ts")) continue;
      const source = project.program.getSourceFile(file);
      assert.ok(source, from);
      for (const specifier of source.imports) {
        const name = specifier.text;
        const to = name.startsWith(".") ? projectPath(resolve(dirname(file), name)) : name;
        if (!allowed(from, to)) violations.push(from + " -> " + to);
      }
    }
    snapshot.dispose();
  } finally { api.close(); }
  assert.deepEqual(violations, []);
});
