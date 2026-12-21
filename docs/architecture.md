# Cloudflare architecture

Cloudflare RAG is a TypeScript pnpm workspace with a Cloudflare Worker and Node.js operator tools. The application layout is inspired by [WebApp Template](https://github.com/Westerbay/WebApp-Template). Cloudflare Workers, Workers AI, D1 and Vectorize are the hosted runtime.

## Module boundaries

The Worker and the operator CLI each assemble their dependencies once per invocation. [Worker composition](../apps/api/src/app.ts) connects the chat and retrieval modules. [CLI composition](../scripts/index-cloudflare.ts) connects document operations to local files and Cloudflare. A local plan or export runs without opening a Cloudflare connection.

The arrows show runtime calls through injected interfaces. Each use case declares the operations it needs. Its adapters depend on those interfaces.

```mermaid
flowchart LR
  HTTP[HTTP controller] --> Chat[Chat]
  Chat -->|retrieve| Search[Retrieval]
  Chat -->|generate or stream| AI[Workers AI]
  Search -->|resolve and embed| AI
  Search -->|read active passages| DB[(D1)]
  Search -->|rank candidates| V[Vectorize]
  CLI[Operator CLI] --> Docs[Documents]
  Docs -->|embed changes| AI
  Docs -->|publish and restore| DB
  Docs -->|upsert and clean up| V
```

| Module | Rules in `domain` | Use cases in `application` |
| --- | --- | --- |
| [Chat](../apps/api/src/modules/chat) | Check answer status and map citation aliases back to sources | Retrieve evidence and validate the final answer for both JSON and streaming |
| [Retrieval](../apps/api/src/modules/retrieval) | Filter matches and bound the evidence budget | Check readiness and search the active index |
| [Documents](../scripts/modules/documents) | Compare document versions, check recipes and plan partial updates | List, publish, remove, restore and clean up superseded vectors |

`presentation` handles HTTP, server-sent events and CLI arguments. `infrastructure` translates provider responses, filesystem data and SQL rows. For example, changing the Workers AI stream format affects the [inference decoder](../apps/api/src/modules/chat/infrastructure/inference-stream.ts). Changing the client event format affects the [SSE writer](../apps/api/src/modules/chat/presentation/events.ts). Both paths use the same [answer rules](../apps/api/src/modules/chat/domain/answer.ts).

[Shared Worker code](../apps/api/src/shared) owns routing, access checks and provider availability. Each request gets its own cancellation signal. Requests that reuse a D1 binding in the same isolate share the service pause.

## Indexing

The [exporter](../scripts/modules/documents/infrastructure/export.ts) reads bounded CommonMark sources. The [planner](../scripts/modules/documents/domain/documents.ts) computes changes from the current catalog. The [publication use case](../scripts/modules/documents/application/publish.ts) coordinates staging, activation and cleanup through [storage and indexing interfaces](../scripts/modules/documents/application/ports.ts).

A relative Markdown path identifies one document. The exporter hashes the path, source bytes, window ordinal, heading and passage. The planner compares each document's set of chunk IDs and its extraction and embedding recipe. An import merges the selected paths. Only an explicit delete or rename removes a path. A different embedding model requires all active documents together. The original source path and heading ancestry remain part of the text supplied for embedding.

Each D1 snapshot has a manifest in `generation_documents`. It maps each active path to the generation that wrote its passages. For example, after editing A, a snapshot can reference the new version of A and an older version of B. Only A needs new passages and vectors. The namespace stays stable across compatible publications. Each vector ID includes its upload generation, so staging cannot overwrite an active vector.

1. Check the estimated stored dimensions for the changed chunks and compute their embeddings. Stage the changed rows and the new manifest in D1.
2. Submit the new vectors as one bounded upsert and wait for confirmation. A deletion skips embedding and upsert.
3. Switch `active_generation` in a single conditional statement. The previous pointer and total passage count must match the plan. A concurrent change rejects activation. Removing the final document clears the pointer.
4. Database triggers record the publication and enqueue superseded vector IDs in the same transaction. The operator [deletes those vectors by ID](https://developers.cloudflare.com/api/vectorize/vectors/methods/bulk-delete/) and acknowledges confirmed batches. D1 keeps all source passages. Interrupted cleanup can be retried.

Migration 0002 indexes existing paths in place. A null `vector_namespace` means the generation's original namespace. Migration 0003 starts the publication journal at the current active snapshot. Earlier inactive uploads are preserved but cannot be identified as successfully published. A restore reads only a published path and version, validates the recipe, and republishes its passages under new vector IDs.

## Answering and grounding

By default, the Worker authenticates every route with HTTP Basic (`rag` and a Cloudflare secret). Protected routes return 503 without a valid configured secret, or 401 for invalid credentials, before storage or model access. Setting `PUBLIC_CHAT_ENABLED` to exactly `"true"` opens only `POST /v1/chat` and its `OPTIONS` preflight. Both health endpoints remain private. Public chat does not require the Basic Auth secret and ignores supplied credentials.

Public chat uses an explicit `PUBLIC_CHAT_ORIGINS` allowlist. Allowed browser origins receive CORS headers on answers and errors, including sleeping and `Retry-After`; rejected origins and preflights never reach the RAG pipeline. Requests without `Origin` remain allowed, so CORS is not authentication or abuse prevention. Public mode exposes the entire indexed corpus; private mode shares it with all credential holders. Neither mode has per-document permissions. The public option changes only access, not retrieval, generation or service sleep.

The Worker reads the active snapshot and its vector namespace, then searches once with [up to 100 IDs and scores](https://developers.cloudflare.com/vectorize/platform/limits/). A single ranked D1 lookup excludes staged, superseded and removed versions **before** limiting evidence to four passages and 3000 characters. Unknown IDs fail closed. If the active snapshot changes during search, that lookup returns no evidence. An answer already in generation may finish using evidence retrieved earlier. A large number of pending vectors can temporarily crowd out valid hits until cleanup completes.

Search uses Qwen's `queries` input with a retrieval instruction, while ingestion uses document embeddings. In the [Cloudflare model input contract](https://developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/schema-input.json), `text` is an alias for `documents`, not queries. When history is present, the existing chat model first produces a bounded, validated standalone English search question. It resolves subjects from the conversation, including an opening assistant message, while prioritizing a topic change in the current question. Only this resolved question is embedded; older project descriptions no longer compete directly with the current question in the embedding input. Empty history keeps the direct query-mode embedding path.

Resolution distinguishes the visitor, assistant, portfolio owner, discussed project and underlying model. A question addressed to the assistant about its own implementation or models retains the assistant's known description as a search anchor, including after a project discussion. The resolver does not infer model names or training facts; those must come from retrieved evidence. This is part of the existing resolution call, not an additional model step.

Answer generation receives the original question and the resolved search question as a separate, untrusted intent hint. Raw conversation history is used only by the resolver and is not forwarded to final generation; answer continuity therefore depends on correct reference resolution. It responds in the original question's language. For verification follow-ups, the resolver searches neutrally for the documented attributes rather than copying alleged titles or quantities from history. Neither the rewritten question nor history is factual evidence. Prompt instructions aim to reduce unsupported answers; citation membership checks reject unknown identifiers but do not establish claim-level factual entailment. Live semantic evaluation remains necessary. Invalid or truncated resolution output fails before embedding and vector search. Resolution uses the same provider availability checks, with no retries or separate quota allowance. A request with history now makes three AI calls instead of two; it adds inference latency and quota consumption without changing the public API, model, index representation or service-sleep policy. Clients should retain a visible introduction when it establishes a continuing subject, within the existing four-turn and 2000-character limits. Retrieval and resolution still require representative live evaluation rather than relying on model stand-ins.

The model receives the mission and style files bundled at deployment, with the original question, resolved intent and evidence serialized as untrusted JSON. Evidence IDs are short request-local aliases (`s1`, `s2`, and so on). The Worker checks status, answer text and citation membership, then restores the original hashes, paths and line ranges in the HTTP response. Chat history is never used as evidence. No qualifying evidence forces an `insufficient_context` refusal. Other refusal statuses require no citations; answered responses require at least one selected citation.

The default JSON response path sends Workers AI a JSON schema and a 200-token output cap. Its response must still pass application validation. Invalid JSON, unknown citations, truncation, provider failure and incompatible indexes return 503. There is no automatic retry, alternative paid provider or local-model fallback. Valid citation membership proves only that a passage was supplied; it cannot prove that every factual sentence follows from that passage. Model quality and latency remain to be measured against the operator's account and real corpus.

## Streaming answers

`POST /v1/chat` opts into Server-Sent Events when its `Accept` header includes `text/event-stream`. Existing callers retain the JSON response. Input validation, public/private access, allowed origins, context resolution, retrieval, generation model, 200-token budget and call count are unchanged: one embedding and one answer generation, plus the existing question-resolution call when history is present.

Cloudflare [JSON Mode does not support streaming](https://developers.cloudflare.com/workers-ai/features/json-mode/). Only the streamed final generation omits `response_format`; the prompt still asks for one compact JSON object with status, answer and citations. The resolver continues to use JSON Mode. The API parses Workers AI SSE with `eventsource-parser` and incrementally extracts only the JSON `answer` string with `@streamparser/json`, both MIT packages. Provider metadata, model JSON syntax, source passages and internal errors are never forwarded. OpenAI-compatible `choices[0].delta.content` is preferred when present because Cloudflare can coerce the duplicate native `response` field into a number; native string fragments remain supported without duplicating text. Usage-only and separate stop frames are accepted, while truncation, incomplete UTF-8/JSON and a missing `[DONE]` marker fail closed. The provider stream is limited to 128 KiB, 2048 events and 16 KiB of generated JSON, in addition to the token limit.

The response has `Content-Type: text/event-stream; charset=utf-8` and `Cache-Control: no-store, no-transform`. Each event is one JSON value:

| Event | Data | Client behavior |
| --- | --- | --- |
| `delta` | `{ "delta": "text fragment" }` | Append provisional answer text. |
| `result` | The existing `{ status, answer, citations }` response | Commit the validated final answer and conversation history. |
| `sleeping` | The existing sleeping body, including `service`, `reason` and `retry_at` | Discard provisional text and enter the existing sleep state. |
| `error` | `{ "code": "response" }` | Discard provisional text and report that the answer could not be completed. |

Exactly one terminal event (`result`, `sleeping` or `error`) completes a connected stream. An interrupted connection has no success guarantee. Clients must treat EOF without a terminal event as failure, keep unvalidated partials out of persisted history and never interpret a `delta` as a final answer. The API validates the complete JSON with the same Zod, citation-membership and status rules as the default path before emitting `result`. Provisional text can therefore be withdrawn if final validation fails; this is a streaming UX tradeoff, not stronger grounding. The API does not retry or make another model call to repair a rejected answer.

Failures before the stream starts retain existing HTTP JSON status codes and retry headers. After headers are sent, provider read errors and provider error events use the same availability policy and a terminal `sleeping` payload. Cancelling the response reader stops the upstream reader; request aborts also stop it when the runtime provides an abort signal. Intentional cancellation never pauses the service for other visitors. Provider cancellation is best effort and does not promise a billing refund for already generated tokens.

## Provider quotas and service availability

There is no manual daily admission counter or limit on question count. Cloudflare enforces its account-wide allocations. The historical `daily_usage` table is retained for migration compatibility but is never read or written by the Worker; old rows do not block questions.

`ServiceAvailability` wraps D1 reads, Workers AI calls and Vectorize operations. A binding failure returns a redacted HTTP 503 with `status: "sleeping"`, `service`, `reason`, `retry_at` and `Retry-After`. Only documented daily exhaustion signals (Workers AI code 3036 or its explicit daily neuron exhaustion message, and D1 daily row-limit messages) set `reason: "quota_exhausted"` and `reset_at` to the next UTC midnight. AI capacity error 3040 is not daily exhaustion. Error causes are inspected without exposing provider messages.

Unknown failures, including Vectorize errors without a documented reset signal, pause for one minute. After expiry, the next valid request tries the regular operation; there are no background probes or replay of failed questions. If the service is still unavailable it pauses again. `retry_at` is a probe time, never an invented monthly or storage reset. Storage exhaustion needs an operator to free capacity; monthly allowances do not reset at midnight every day.

Pause state is best-effort and isolate-local, associated with the D1 binding identity. Cached sleep blocks chat and readiness before downstream access, including AI when D1/Vectorize is unavailable. Liveness and authentication continue to work. No pause persistence depends on an exhausted database. A cold isolate or an in-flight request can still reach the provider; Cloudflare is the global enforcement authority. Exhausting the Workers request quota can prevent the handler from executing at all, so application JSON and retry headers are not guaranteed in that case.

Bounded inputs and output remain in place to control per-request work. On an already paid account, Cloudflare can bill overages rather than return a free-tier exhaustion error; this behavior is not a financial spending cap. The deployment must remain on Workers Free for the intended zero-cost policy.

## Workspace and infrastructure

`packages/core` owns pure source windowing. `packages/contracts` owns Zod schemas, model settings and budgets. `packages/database` contains D1 binding types, Worker queries and versioned SQL migrations. These packages never import applications. CommonMark and filesystem dependencies stay in Node. The CLI and resource setup share the [Cloudflare REST client](../infra/cloudflare-api.ts).

[Wrangler configuration](../infra/wrangler.jsonc) and [resource setup](../infra/setup.ts) describe the hosted resources. Setup creates or reuses resources only with `--apply`. It stores account and database identifiers in ignored `infra/wrangler.local.json`. Tokens remain in the operator environment and the HTTP password is a Worker secret. Remote migrations and deployment require explicit commands.

## Extraction compatibility

The current extraction recipe is `markdown-it-15.0.2-commonmark/utf16-v3`, paired with embedding recipe `document-path-heading-text-v1`. Empty parent headings remain in their descendants' ancestry instead of consuming standalone vectors; headings with body text and standalone leaf facts remain indexed. Reindex explicitly when changing a recipe; never reuse its identifier for different extraction or embedding input. Source hashes, canonical relative paths, line numbers, section boundaries and deterministic IDs remain part of the citation contract. UTF-16 windows stay within the shared character budget without splitting surrogate pairs. All corpus symlinks are rejected, including directory cycles; files must be UTF-8, regular, confined and bounded. Traversal stops at 5000 entries.
