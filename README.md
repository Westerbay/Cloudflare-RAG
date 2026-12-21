# Cloudflare RAG

An evolving, fully TypeScript retrieval-augmented generation (RAG) API designed for Cloudflare’s free tier. It provides source-grounded Markdown chat on **Cloudflare Workers, Workers AI, D1 and Vectorize**, using **Cloudflare’s own service quotas**, without a manual daily question counter. The API, inference and storage run on Cloudflare; local Node.js tools prepare and publish the Markdown corpus.

The deployment uses free-tier-eligible products. **There is no guaranteed daily answer count or application spending cap.** AI input/output length, indexing, other applications sharing the account, and platform limits determine when a free allocation is exhausted. Stay on Workers Free, do not enable prepaid AI Gateway billing, and review the [free-tier limits](docs/deployment.md#free-tier-boundaries). This project never automatically upgrades a plan or retries through a paid provider.

Use a reviewed Markdown corpus to answer questions about a product, a technical guide or a portfolio. The included example documents are smoke-test fixtures. You can [customize the assistant](#customize-the-assistant) without editing the shared prompts.

## Project direction

Cloudflare RAG is evolving toward better document retrieval and more accurate, source-grounded answers. Retrieval quality, citation relevance and evaluation on representative questions guide future improvements. The features below describe the current implementation.

## Architecture

- **Workers:** private-by-default `POST /v1/chat`, optional public browser access, and authenticated health endpoints.
- **Workers AI:** `@cf/meta/llama-3.3-70b-instruct-fp8-fast` for generation and `@cf/qwen/qwen3-embedding-0.6b` for 1024-dimensional embeddings.
- **D1:** source passages, citation metadata, active document versions and publication history.
- **Vectorize:** cosine search in a namespace shared by compatible document versions.
- **Wrangler:** infrastructure bindings, migrations, secrets and deployment. The configuration and repeatable resource setup live in `infra/`.
- **TypeScript:** the Worker, Markdown extraction, deterministic chunking, ingestion and infrastructure tooling use one pnpm workspace.

The pnpm workspace layout and shared Zod contracts are inspired by [WebApp Template](https://github.com/Westerbay/WebApp-Template). `apps/api` owns the Worker; `packages/core`, `packages/contracts` and `packages/database` own pure rules, boundary schemas and D1 persistence. See [development](docs/development.md) for commands and boundaries.

The [architecture guide](docs/architecture.md#module-boundaries) maps chat, retrieval and document management to their code and explains how they interact. The [deployment guide](docs/deployment.md) contains account setup, permissions, secrets, testing and recovery.

## Install and validate locally

Use Node.js **24.22.1 or newer within 24.x** and pnpm 12. Node.js 24.22.1 includes the [October 2026 security fixes](https://nodejs.org/en/blog/release/v24.22.1/); pnpm rejects unsupported Node versions during installation. If you use nvm, run `nvm install` and `nvm use` from the repository root to select the version in `.nvmrc`. Then run:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm infra:setup
pnpm corpus:index
```

The last two commands are **plans**: they neither create Cloudflare resources nor send documents to a provider. `build` bundles the Worker with `wrangler deploy --dry-run`; it does not deploy. Tests use local SQLite and model stand-ins, without a Cloudflare account.

## Configure and deploy

**Already running a corpus?** Follow the [upgrade procedure](docs/deployment.md#upgrade-an-existing-index) before making any changes. The example upload below is for a new smoke-test installation.

Use a **Workers Free** account. Supply `CLOUDFLARE_ACCOUNT_ID` and an account-scoped `CLOUDFLARE_API_TOKEN` through your operator environment; see [permissions and secure entry](docs/deployment.md#operator-credentials). Never commit a token. The sequence below indexes the example fixtures for a smoke test. For your real corpus, complete [local preparation](docs/deployment.md#prepare-the-corpus-locally) first and replace `examples/corpus` with its reviewed directory. Then run:

```sh
pnpm infra:setup --apply
pnpm db:migrate:remote
pnpm corpus:index --corpus examples/corpus --apply
pnpm deploy
node infra/wrangler.ts secret put BASIC_AUTH_PASSWORD
```

`infra:setup --apply` reuses or creates the named D1 database and Vectorize index, checks dimensions/metric and saves non-secret IDs in ignored `infra/wrangler.local.json`. It does not change billing, deploy code, write secrets or apply migrations. Each later remote command is explicit. Choose an authentication password of at least 16 characters; Wrangler prompts for it. The default private mode requires HTTP Basic username `rag` on every route and returns 503 until its secret is configured. Health checks always remain private.

Wrangler prints your `https://small-rag.<subdomain>.workers.dev` URL. A purchased domain is optional. Test with your actual URL:

```sh
curl -u rag https://small-rag.YOUR-SUBDOMAIN.workers.dev/v1/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"Which services store the passages and embeddings?","history":[]}'
```

`curl` prompts for the password. The response includes `status` (`answered`, `insufficient_context` or `out_of_scope`), `answer`, and `citations` with original chunk IDs, relative source paths and line ranges. This is an API; it does not include a chat web interface.

Add `Accept: text/event-stream` and `curl -N` to receive answer text during generation. The request body and access rules stay the same. The server sends `delta` events containing `{ "delta": "text" }`, then exactly one terminal `result` containing the usual validated JSON response. Text remains provisional until that result: clients must discard it on terminal `sleeping` or `error`, or if the connection ends without a terminal event. See the [streaming contract](docs/architecture.md#streaming-answers) for completion, errors and validation limits. Streaming adds no model calls.

For a public portfolio, explicitly enable `PUBLIC_CHAT_ENABLED="true"` and configure `PUBLIC_CHAT_ORIGINS` as described in [public browser access](docs/deployment.md#public-browser-access). Only chat and its CORS preflight become public; the browser sends no password or cookie. Review the entire corpus before activation. Public access adds no application quota or anti-abuse mechanism, and uses the existing service sleep behavior.

## Cloudflare quotas and service sleep

There is no local question quota. When a Cloudflare binding fails before streaming starts, the API returns HTTP 503 with `status: "sleeping"`, the affected `service`, and `Retry-After`. A failure during streaming uses a terminal `sleeping` event with the same body and retry timestamps; response headers have already been sent. Recognized Workers AI daily-allocation errors and D1 daily-row-limit errors pause requests until **00:00 UTC**, exposed as `reset_at`. Other failures pause for one minute; `retry_at` indicates when a new request may probe availability, not a promised quota reset. There is no background polling or automatic retry of the failed question.

The pause is cached per Worker isolate, without requiring D1 writes. While cached, chat and readiness calls skip all downstream bindings; authenticated liveness stays available. New isolates and already-running requests may still reach Cloudflare, which enforces the account-wide limits. If the Workers request quota itself is exhausted, Cloudflare can reject the request before our handler runs. Monthly quotas may need a monthly reset; storage limits require operator action, not waiting until tomorrow. Stay on Workers Free for provider-enforced free limits: a paid account can continue billing instead of reporting exhaustion. Indexing and development calls consume the same account allocations.

The bounded request profile accepts up to 1500 characters per question, four history turns totalling 2000 characters, a 16 KiB request body, 3000 evidence characters and 200 generated tokens. Oversized input is rejected instead of silently truncated. Evidence is bounded before generation. Invalid model output, unknown citations, absent indexes and provider outages fail closed with HTTP 503 before streaming starts, or a terminal failure event after it starts.

## Index your documents

A document is identified by its exact path relative to the corpus root. Keep the original Markdown backed up separately. Use the same root for single files and directory imports.

```sh
# Read the active paths and passage counts from D1
pnpm corpus:list

# Add or update one file. Compare with D1 first, then publish
pnpm corpus:index --corpus data/corpus --file projects/guide.md --preview
pnpm corpus:index --corpus data/corpus --file projects/guide.md --apply

# After moving the file locally, publish the rename atomically
pnpm corpus:index --corpus data/corpus --file projects/new.md --rename-from projects/guide.md --apply

# Remove one exact path from chat, retaining the indexed passages
pnpm corpus:delete --file projects/new.md --preview
pnpm corpus:delete --file projects/new.md --apply
pnpm corpus:history --file projects/new.md
pnpm corpus:restore --file projects/new.md --version VERSION_FROM_HISTORY --apply
```

Without `--preview` or `--apply`, change commands produce a local plan. `--preview` reads D1 without sending local passages or computing embeddings. Only `--apply` writes. Listing and history are remote reads. There is no public management API.

Omit `--file` to merge a directory. Only new or modified documents are embedded. Missing files stay active. The merged limit is 100 documents and 1000 chunks. The example corpus is for testing only.

**Deletion and restoration affect the index only.** Move a removed source outside the indexed directory or a later directory import will add it again. A restore recovers indexed text and citations from a compatible published version. It cannot reconstruct the original Markdown. See [document management and recovery](docs/deployment.md#manage-documents).

Document embeddings include the source path and heading ancestry so sections retain their subject. With conversation history, the existing chat model first resolves the visitor's question into a standalone English search question. This keeps references and topic changes from being lost in concatenated history. Qwen embeds that question in query mode. The answer still uses the original question and its language, and only indexed passages can support factual claims. Requests with history use three AI calls (resolution, embedding, answer); requests without history keep the two-call path. This extra step consumes quota and adds latency, with the same service-sleep policy and no automatic retry.

Switching the embedding model, embedding-input representation or extraction/chunking recipe requires re-exporting and reindexing; existing vectors are not mixed with a different embedding model. See [updates and recovery](docs/deployment.md#updates-and-recovery) for the contextual-retrieval rollout.

## Customize the assistant

The Worker uses a generic audience and voice by default. To adapt either one, create the corresponding UTF-8 text file under the Git-ignored `data/prompts/` directory. Supply either file or both.

| Default | Optional local file | Example instructions |
| --- | --- | --- |
| `prompts/persona.md` | `data/prompts/persona.txt` | Help first-time owners understand the maintenance manual. Explain the purpose of each step. |
| `prompts/SOUL.md` | `data/prompts/SOUL.txt` | Use plain language. Present procedures as numbered steps. |

The Worker assembles the audience, the shared evidence and JSON rules in `prompts/system.md`, then the voice. Both JSON and streaming answers use that prompt. Keep factual information in the corpus so the assistant can cite it.

Run `pnpm build` to check the selection locally. The repository's Wrangler wrapper also applies it for `pnpm dev`, `pnpm deploy` and `node infra/wrangler.ts versions upload`. Restart development after adding or removing files. A blank file or a symbolic link fails the build. A fresh clone uses the defaults unless you restore the local files before building. Calling Wrangler directly bypasses this selection.

Back up local files separately from Git and keep them outside the indexed corpus. The Worker bundle, source maps and model input can contain the instructions. Keep secrets out of prompts and keep personalized build artifacts private. Changing these instructions requires a new Worker deployment to go live. The document index stays valid.

## Development

`pnpm dev` runs the Worker handler locally but uses **remote AI, Vectorize and D1 bindings** after setup. It accesses real indexed documents and the same Cloudflare allocations. Configure its local Basic Auth secret as described in the [development guide](docs/deployment.md#local-development). AI and Vectorize are not offline emulators. Use `pnpm test` for offline behavior checks.
