# TypeScript development

Cloudflare RAG follows the pnpm workspace and boundary-schema conventions of [WebApp Template](https://github.com/Westerbay/WebApp-Template), adapted to a single Cloudflare API. Node.js 24.22.1 or newer within 24.x and pnpm 12 are the language/toolchain requirements. This minimum includes the [October 2026 Node.js security fixes](https://nodejs.org/en/blog/release/v24.22.1/), and pnpm enforces it during installation. With nvm, run `nvm install` and `nvm use` from the repository root before the commands below; `.nvmrc` selects the patched version.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm infra:setup
pnpm corpus:index
pnpm corpus:export
```

`check` runs strict type checking, all active tests and Wrangler's deployment dry run. `infra:setup` and `corpus:index` default to local plans. `corpus:index --preview`, `corpus:list` and `corpus:history` read remote D1. `corpus:export` writes JSON to standard output without provider access. Local development with `pnpm dev` needs configured remote AI/D1/Vectorize bindings; see [deployment](deployment.md). Secrets and remote operations remain explicit.

Public/private access and CORS tests call the Worker handler directly with SQLite in memory and simulated bindings. They need no real password or Cloudflare account. Use `pnpm test` for this validation, not `pnpm dev`. Public mode remains opt-in; its configuration and private health routes are described in [public browser access](deployment.md#public-browser-access).

## Working in a module

Start with the [module map](architecture.md#module-boundaries). Put business rules in `domain`, orchestration and the interfaces it needs in `application`, input and response handling in `presentation`, and provider or filesystem access in `infrastructure`. Connect implementations in `apps/api/src/app.ts` or `scripts/index-cloudflare.ts`. Validate unknown input at the boundary that receives it.

Run `pnpm test` after moving a responsibility. The [dependency test](../scripts/test/architecture.test.mjs) inspects production imports in the TypeScript project, including type imports and re-exports. It rejects direct imports between feature modules, dependencies from business logic to adapters, and application imports from shared packages. It uses the pinned TypeScript compiler's experimental synchronous API. Check this test when upgrading TypeScript.

| Change | Local checks |
| --- | --- |
| HTTP, authentication or SSE | `node --test apps/api/test/*.test.ts` |
| Document lifecycle, migrations or setup | `node --test scripts/test/*.test.*` |
| Source windowing | `node --test packages/core/test/*.test.ts` |
| Integration before review | `pnpm check` |

The [publication tests](../scripts/test/publication.test.mjs) exercise the operator and the Worker against the same in-memory SQLite database. They simulate stale search hits to check that removed passages cannot appear in citations and that restoring a document recovers its sources.

When changing the extraction/chunking recipe, embedding-input representation or embedding model, re-export and explicitly reindex the corpus before relying on the new output. Keep real documents and credentials in ignored local paths; use the example corpus only for smoke tests. Query-mode and prompt-only edits require deployment but not reindexing.
