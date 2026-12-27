# Rust Backend

This document covers `src-tauri/src/`. Use the root `AGENTS.md` for repo-wide workflow and coordination rules.

## Structure

```text
src/
├── lib.rs              # Tauri builder, plugin init, command registration
├── main.rs             # Binary entry point
├── commands/           # Thin IPC handlers
├── services/           # Translation orchestration, provider clients, cache, OAuth
├── parsers/            # Site parsers implementing NovelParser
├── models/             # Shared serde structs
└── db/                 # SQLite init and migrations
```

## Current Backend Boundaries

### Service modules

- `translator.rs` owns translation orchestration and provider routing.
- `gemini.rs`, `openai_compatible.rs`, and `codex.rs` own provider-specific HTTP, auth, and streaming parsing.
- `openai_oauth.rs` owns OAuth token acquisition, refresh, and storage for `openai-oauth`.
- `cache.rs`, `paragraph.rs`, and `substitution.rs` own shared translation support logic.
- `api_logger.rs` owns writes and queries for `api_logs`.
- `background_translation.rs` owns whole-chapter translation that emits no frontend events (next-chapter prefetch and the remote reader), its time and concurrency limits, the per-chapter claim that keeps one translation of a chapter running at a time, and the progress it publishes for a chapter that is shown. Other background work joins the same limits through `try_begin_job`.
- `novel_titles.rs` owns the translated work titles of the reader's library: the cache lookup and the job that translates missing titles.
- `remote_reader.rs` owns the read-only HTTP reader: listener lifecycle, routes, and the Host and source-URL guards. `reader_library.rs` owns its library queries. The page assets live in `services/remote_reader_assets/`.

### Provider routing

```rust
pub enum ApiClient {
    Gemini(GeminiClient),
    OpenAICompatible(OpenAICompatibleClient),
    Codex(CodexClient),
}
```

- `gemini` routes to `GeminiClient`.
- `openrouter` routes to `OpenAICompatibleClient::new_openrouter()`.
- `anthropic`, `openai`, and `custom` route to `OpenAICompatibleClient::new_with_base_url()`.
- `openai-oauth` routes to `CodexClient` after token refresh through `openai_oauth`.

## Working Rules

- Put Tauri commands in `commands/` and keep them thin.
- Validate command inputs, construct the service, delegate the work, and return the result.
- Keep provider-specific request formatting and SSE parsing in the provider client file, not in `translator.rs`.
- Keep parser-specific scraping in `parsers/`.
- Keep shared data contracts in `models/`.
- Return `Result<T, String>` at IPC boundaries.
- Use Korean user-facing error messages where the existing app already surfaces those errors to users.

## State And DB Rules

- Use the existing `OnceLock` pool from `db/mod.rs` for shared DB access.
- Use the existing `AtomicBool` pause and stop flags for batch translation control.
- Add new migrations under `db/migrations/`.
- Load migrations through `include_str!()` in `db/mod.rs`.
- Guard additive SQLite schema changes with an idempotency check such as `pragma_table_info(...)`.
- Keep the current manual migration pattern instead of introducing a second migration system.

## Remote Reader Rules

- Bind the listener to the Tailscale address only. Do not add a loopback, LAN, or wildcard bind.
- Keep the reader read-only: it may list works, open chapters, and translate a chapter or a work title. Opening a chapter stores it and marks it as viewed, as in the desktop app. Do not expose settings, credentials, or API logs through it.
- Pass every URL that arrives over HTTP through `parsers::canonical_source_url()` and fetch only the URL it returns. The per-site URL patterns are unanchored and read the raw string, so they do not protect against other hosts or against a path that resolves to another work.
- Write novel text into the page with `textContent` only, and keep the page free of inline script and style so the strict Content-Security-Policy stays valid.
- Keep the page within Apple's Human Interface Guidelines: take colors and text sizes from the variables and text styles in `reader.css`, support both appearances, keep touch targets at 44 px or more, and respect the safe-area insets.
- Keep `GET` routes and `POST /api/chapter/progress` free of provider work. A route that can spend provider usage must be a `POST` with a JSON body, so that a page of another site cannot call it. Browsers send no `Sec-Fetch-*` headers to this plain-HTTP origin, so those headers cannot be used as a guard.
- Translate a part of a chapter only through `TranslatorService::translate_paragraphs_from`, with the position of the part in the whole-chapter input. A part that restarts its paragraph IDs is translated as if it were a new chapter.
- Answer HTTP errors with `BackgroundTranslationError::public_message()` or `ApiError::internal()`. Do not send an internal error string to another device: provider and parser errors can contain request URLs with credentials.
- Change the listener only through `remote_reader::reconcile()`, which derives the wanted state from the saved settings. Call it after any code path that changes or deletes those settings.

## Background Translation State

These statics are global mutable state beyond the DB pool and the pause and stop flags. Each exists because the state must be shared by Tauri commands and by HTTP handlers, which have no common owner to hold it.

- `background_translation::IN_FLIGHT` (`OnceLock<Mutex<HashMap>>`): the per-chapter claims, and the claim of each named background job (`job:<name>`). Interactive and background translation must see the same set. The entry of a chapter URL also holds the progress that its holder publishes, so the progress lives exactly as long as the claim and needs no static of its own.
- `background_translation::RUNNING_JOBS` and `PENDING_JOBS` (`Semaphore`, `AtomicUsize`): the limits on background work.
- `remote_reader::SERVER` (`OnceLock<tokio::sync::Mutex>`): the one listener and its last start error.
- `series::STOP_REQUESTS` (`AtomicU64`): the Stop requests, counted next to the stop flag. Background work cannot use the flag, which is cleared when the next interactive translation starts; it ends when the count differs from the count at its request. End background provider work through `run_unless_stopped`, so that a Stop reaches it. The work-title job is the exception; a Stop does not end it.

Do not add another static for this area without the same kind of justification.

## Parser Rules

- Implement `NovelParser` with `matches_url()`, `get_chapter()`, and `get_series_info()`.
- Register new parsers in both `ParsedUrl::from_url()` and `get_parser_for_url()`.
- Add batch URL support only when chapter URLs are sequential and derivable.
- If chapter URLs are not sequential, return an explicit batch-unsupported error instead of inventing a numbering scheme.

## Events And Contracts

- Reuse existing event names and payload shapes unless the task explicitly changes the frontend contract.
- Emit `translation-chunk` only for completed paragraphs.
- Keep `translation-complete`, `translation-error`, `translation-failed-paragraphs`, `translation-progress`, `batch-translation-complete`, and `chapter-completed` aligned with the current frontend listeners.

## Safety Boundaries

- Treat `src-tauri/gen/*` as generated output and leave it untouched.
- Preserve `#![cfg_attr(...)]` in `main.rs`.
- If a task appears to require new global mutable state beyond the current `OnceLock` or `AtomicBool` patterns, stop and justify it before adding a new pattern.

## Verification

- Run the backend checks that match the change:
  ```bash
  cargo test
  cargo test -- --ignored
  cargo clippy -- -D warnings
  ```
- Use the ignored test pass only when the task touches parser or network-backed behavior.
- For docs-only changes, state that backend runtime checks were skipped because no behavior changed.
