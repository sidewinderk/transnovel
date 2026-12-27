# TransNovel - Technical Reference

**Generated:** 2026-02-20 | **Commit:** 7ead666 (main) | **253 commits**

## 1. Architecture Overview

Tauri 2.0 desktop app: React 19 frontend (thin UI) + Rust backend (heavy logic) + SQLite persistence.

```
User → React UI → Tauri IPC (invoke/emit) → Rust Commands → Services → External APIs
                                                            → Parsers  → Novel Sites
                                                            → DB       → SQLite
```

**Data flow for a single chapter translation:**
1. Frontend `invoke('parse_chapter', { url })` → Parser scrapes HTML → Chapter content and a SHA-256 revision of title, subtitle, and raw body are upserted in SQLite
2. Frontend `invoke('translate_paragraphs_streaming', { request })` with the source revision → TranslatorService
3. TranslatorService: Substitution(Pre) → Cache Check → 작품별 고유명사 사전 주입 → LLM API Call → Substitution(Post) → Cache Save
4. Successful body translations and the completion marker are transactionally persisted against the same source revision
5. Rust `app.emit("translation-chunk", ...)` streams results back in real-time; the frontend updates paragraphs incrementally

## 2. Tech Stack

### Frontend
| Tech | Version | Purpose |
|------|---------|---------|
| React | 19.2.0 | UI framework |
| TypeScript | 5.9.3 | Type safety (`strict`, `verbatimModuleSyntax`) |
| Vite | 7.2.4 | Build tool |
| Tailwind CSS | 3.4.19 | Styling (dark mode default) |
| Zustand | 5.0.5 | State management |
| Headless UI | 2.2.9 | Accessible modal, select components |
| Vitest | 4.0.17 | Test framework (jsdom) |

### Backend (Rust)
| Crate | Version | Purpose |
|-------|---------|---------|
| tauri | 2.9.5 | App framework |
| sqlx | 0.9 | SQLite async ORM |
| tokio | 1.x | Async runtime |
| reqwest | 0.13 | HTTP client (JSON + SSE streaming, native-tls) |
| scraper | 0.29 | HTML DOM parsing |
| serde/serde_json | 1.0 | Serialization |
| sha2 + hex | 0.11/0.4 | Cache hashing |
| regex | 1.11 | Text substitution, HTML parsing |
| async-trait | 0.1 | Parser trait |
| chrono | 0.4 | Timestamps |
| uuid | 1.0 | Log entry IDs |
| axum | 0.8 | Remote reader HTTP server (HTTP/1.1 only) |

### Tauri Plugins
| Plugin | Purpose |
|--------|---------|
| tauri-plugin-http | CSP-aware HTTP requests |
| tauri-plugin-dialog | Native file save dialogs |
| tauri-plugin-log | Structured logging |

## 3. Frontend Architecture

### 3.1 Component Tree
```
App.tsx                              # Tab-based routing via uiStore.currentTab
├── Header.tsx                       # Tab navigation (translation | series | settings)
├── [tabpanel: translation]
│   └── TranslationView.tsx          # Main translation UI
│       ├── UrlInput.tsx             # URL entry with history dropdown
│       ├── ParagraphList.tsx        # Parallel text display (original ↔ translated)
│       └── SaveModal.tsx            # Export dialog (TXT/HTML, with/without original)
├── [tabpanel: series]
│   └── SeriesManager.tsx            # Batch translation entry
│       ├── ChapterList.tsx          # Chapter list with completion status
│       └── BatchTranslationModal.tsx # Real-time batch progress
├── [tabpanel: settings]
│   └── SettingsPanel.tsx            # Tabbed settings container
│       ├── LLMSettings.tsx          # Provider + Model management
│       │   └── llm/
│       │       ├── ProviderList.tsx  # Provider CRUD
│       │       ├── ProviderModal.tsx # Add/edit provider
│       │       ├── ModelList.tsx     # Model CRUD
│       │       ├── ModelModal.tsx    # Add/edit model (with API fetch)
│       │       └── types.ts         # LLM-specific types
│       ├── TranslationSettings.tsx  # System prompt, notes, substitution
│       ├── ViewSettings.tsx         # Font size, weight, spacing
│       ├── ApiLogsSettings.tsx      # API request/response history
│       │   └── ApiLogDetailModal.tsx # Log detail viewer
│       ├── AdvancedSettings.tsx     # Cache management, reset
│       └── AboutSettings.tsx        # Version info
├── StatusBar.tsx                    # Bottom status bar
├── Toast.tsx                        # Notification popups
└── common/                          # Shared atomic components
    ├── Button.tsx
    ├── Input.tsx
    ├── Modal.tsx                    # Headless UI Dialog wrapper
    ├── Toggle.tsx                   # Switch component
    ├── NumberStepper.tsx            # Numeric +/- control
    ├── SearchableSelect.tsx         # Headless UI Combobox wrapper
    └── DebugPanel.tsx               # Translation debug log viewer
```

### 3.2 Navigation
- **No router** (react-router not used)
- Tab-based: `uiStore.currentTab` controls visibility via CSS (`opacity-0 invisible` / `opacity-100 visible`)
- Lazy rendering: `SeriesManager` and `SettingsPanel` only mount when their tab is active

### 3.3 Zustand Stores
| Store | File | State | Purpose |
|-------|------|-------|---------|
| `useTranslationStore` | `translationStore.ts` | `chapter`, `paragraphById`, `translatedCount`, `isTranslating`, `failedParagraphIndices` | Current chapter state, paragraph-level translation tracking |
| `useSeriesStore` | `seriesStore.ts` | `novelMetadata`, `chapterList`, `batchProgress` | Series/batch translation state |
| `useUIStore` | `uiStore.ts` | `currentTab`, `theme`, `toast`, `viewConfigVersion` | App-wide UI state |
| `useApiLogStore` | `apiLogStore.ts` | `logs`, `totalCount`, `currentPage`, `filter` | API log pagination + filtering |
| `useDebugStore` | `debugStore.ts` | `debugMode`, `debugLogs` | In-memory debug log stream (buffered, max 500 entries) |

### 3.4 Custom Hooks
| Hook | File | Purpose |
|------|------|---------|
| `useTranslation` | `useTranslation.ts` | **Primary logic hub.** Wraps all Tauri invocations (parse, translate, batch, retry, export, 작품별 고유명사 사전). Sets up event listeners for streaming. |
| `useTauriEvents` | `useTauriEvents.ts` | Global background event listeners (batch progress, chapter-completed) |
| `useKeyboardShortcuts` | `useKeyboardShortcuts.ts` | App-wide keyboard shortcuts |
| `useViewSettings` | `useViewSettings.ts` | Loads font/spacing settings from backend, computes CSS values |

### 3.5 Frontend → Backend Communication
| Pattern | API | Usage |
|---------|-----|-------|
| Command-Response | `invoke(cmd, args)` | Parsing, settings CRUD, export |
| Event Streaming | `listen(event, handler)` | `translation-chunk`, `translation-complete`, `translation-error`, `translation-failed-paragraphs`, `debug-cache`, `debug-api`, `translation-progress`, `batch-translation-complete`, `chapter-completed` |

### 3.6 Types (`src/types/index.ts`)
| Type | Fields | Usage |
|------|--------|-------|
| `TabType` | `'translation' \| 'series' \| 'settings'` | Navigation |
| `NovelMetadata` | `site, novel_id, title, author, total_chapters` | Series info |
| `Chapter` | `number, title, url, status?` | Chapter list |
| `Paragraph` | `id, original, translated?` | Translation unit |
| `ChapterContent` | `site, novel_id, chapter_number, content_hash, title, subtitle, paragraphs, prev_url, next_url, novel_title` | Parsed chapter |
| `TranslationChunk` | `paragraph_id, text, is_complete` | Streaming event payload |
| `ApiKey` | `id, key_type, api_key, is_active` | API key management |
| `TranslationProgress` | `current_chapter, total_chapters, chapter_title, status, error_message?` | Batch progress |
| `ExportOptions` | `format, include_original, include_notes, output_dir?` | Export config |
| `ExportRequest` | `novel_id, novel_title, chapters, options` | Export payload |
| `ApiLogSummary/Entry` | `id, timestamp, method, path, status, durationMs, model?, provider, protocol, inputTokens?, outputTokens?, error?` | API debugging |

## 4. Backend Architecture

### 4.1 Module Structure
```
src-tauri/src/
├── lib.rs              # App setup: plugins, command registration, DB init
├── main.rs             # Binary entry (DO NOT modify cfg_attr)
├── commands/           # Tauri IPC handlers (thin wrappers → services)
│   ├── mod.rs
│   ├── translation.rs  # translate_chapter, translate_text, translate_paragraphs, translate_paragraphs_streaming
│   ├── parser.rs       # parse_url, parse_chapter, get_chapter_content, get_chapter_list, get_series_info
│   ├── series.rs       # start_batch_translation, pause/resume/stop, get_completed_chapters
│   ├── export.rs       # export_novel, save_chapter, save_chapter_with_dialog
│   ├── settings.rs     # get/set_setting, API key CRUD, fetch_*_models, cache stats, reset
│   ├── remote_reader.rs # get_remote_reader_status, set_remote_reader_config
│   └── api_logs.rs     # get_api_logs, get_api_log_detail, get_api_logs_count, clear_api_logs
├── services/           # Business logic
│   ├── mod.rs
│   ├── translator.rs   # TranslatorService: provider switching, pipeline orchestration
│   ├── chapter_persistence.rs # Transactional chapter/translation upserts and reads
│   ├── gemini.rs       # GeminiClient: Google Generative AI API (REST + SSE streaming)
│   ├── openai_compatible.rs   # OpenAICompatibleClient: OpenAI-compatible API (REST + SSE streaming)
│   ├── background_translation.rs # Event-free whole-chapter translation (prefetch, remote reader), per-chapter claims
│   ├── remote_reader.rs   # Read-only HTTP reader bound to the Tailscale address (axum)
│   ├── remote_reader_assets/ # Reader page: index.html, reader.css, reader.js
│   ├── reader_library.rs  # Library and chapter list queries for the remote reader
│   ├── novel_titles.rs    # Translated work titles for the reader's library
│   ├── cache.rs        # SHA256 cache: get_cached_translations, cache_translations (batched tx)
│   ├── paragraph.rs    # Semantic ID encoding (title/subtitle/p-N), HTML response parsing
│   ├── substitution.rs # Regex-based pre/post text substitution
│   └── api_logger.rs   # API request/response logging to SQLite
├── parsers/            # Site scrapers (async_trait NovelParser)
│   ├── mod.rs          # ParsedUrl::from_url(), get_parser_for_url(), fetch_html()
│   ├── syosetu.rs      # ncode.syosetu.com
│   ├── hameln.rs       # syosetu.org
│   ├── kakuyomu.rs     # kakuyomu.jp (JS-rendered, uses embedded JSON)
│   └── nocturne.rs     # novel18.syosetu.com (18+ cookie handling)
├── models/             # Shared data structs
│   ├── mod.rs
│   ├── novel.rs        # Novel, Chapter, ChapterContent, ChapterInfo, SeriesInfo, TranslationProgress
│   ├── translation.rs  # TranslationRequest, TranslationResult, Paragraph, TranslationCache
│   └── api_log.rs      # ApiLogEntry, ApiLogSummary
└── db/                 # SQLite persistence
    ├── mod.rs           # init_db(), get_pool() (OnceLock<Pool<Sqlite>>), run_migrations()
    ├── schema.rs        # SCHEMA_VERSION constant
    └── migrations/
        ├── 001_initial.sql                    # Core application tables
        ├── 002_api_logs.sql                   # api_logs table
        ├── 003_api_logs_provider.sql          # api_logs provider column
        ├── 004_novel_character_dictionary.sql # Per-novel character dictionary
        ├── 005_watchlist.sql                  # Watchlist tables
        ├── 006_watchlist_site_scope.sql       # Site-scoped watchlist identities
        ├── 007_cache_identity.sql             # Site/context-scoped cache identities
        ├── 008_completed_chapter_site.sql     # Site-scoped completion identities
        ├── 009_chapter_content_hash.sql       # Source revision guard for translations
        ├── 010_canonical_translation_cache.sql # One-time cache reset; hit_count defaults to 0
        ├── 011_watchlist_order.sql            # Persisted watchlist order (sort_order)
        └── 012_watchlist_episode_dates.sql    # Source posting/revision datetime per episode
```

### 4.2 Registered Tauri Commands
```
commands::translation::  translate_chapter, translate_text, translate_paragraphs, translate_paragraphs_streaming,
                         prefetch_chapter_translation
commands::remote_reader:: get_remote_reader_status, set_remote_reader_config
commands::character_dictionary:: get_novel_character_dictionary, save_novel_character_dictionary, extract_character_dictionary_candidates
commands::parser::       parse_url, parse_chapter, get_chapter_content, get_chapter_list, get_series_info
commands::chapter_persistence:: get_persisted_chapter
commands::series::       start_batch_translation, pause_translation, resume_translation, stop_translation,
                         get_translation_progress, get_completed_chapters
commands::export::       export_novel, save_chapter, save_chapter_with_dialog
commands::settings::     get_settings, set_setting, get_api_keys, add_api_key, remove_api_key,
                         open_url,
                         fetch_gemini_models, fetch_openrouter_models,
                         get_cache_stats, get_cache_stats_detailed, clear_cache, clear_cache_by_novel, reset_all
commands::api_logs::     get_api_logs, get_api_log_detail, get_api_logs_count, clear_api_logs
commands::watchlist::    add_watchlist_item, remove_watchlist_item, move_watchlist_item,
                         list_watchlist_items, refresh_watchlist, get_watchlist_episodes, mark_episode_viewed
```

### 4.3 Parser Trait
```rust
#[async_trait]
pub trait NovelParser: Send + Sync {
    fn matches_url(&self, url: &str) -> bool;
    async fn get_chapter(&self, url: &str) -> Result<ChapterContent, String>;
    async fn get_series_info(&self, url: &str) -> Result<SeriesInfo, String>;
}
```

**Supported sites:**
| Site | Parser | Domain | Notes |
|------|--------|--------|-------|
| Syosetu | `syosetu.rs` | `ncode.syosetu.com` | Most common, used as reference pattern |
| Hameln | `hameln.rs` | `syosetu.org` | Similar to Syosetu |
| Kakuyomu | `kakuyomu.rs` | `kakuyomu.jp` | JS-rendered; parses embedded `__NEXT_DATA__` JSON |
| Nocturne | `nocturne.rs` | `novel18.syosetu.com` | 18+ site; sends `over18=yes` cookie |

**URL routing:** `ParsedUrl::from_url()` tries each parser's static URL matcher in order.

### 4.4 TranslatorService Pipeline
```
TranslatorService::new()
  → load_settings() → read providers/models from settings table
  → create ApiClient enum (Gemini | OpenAICompatible)
  → create SubstitutionService from config

translate_paragraphs_streaming()
  1. substitution.apply_to_paragraphs(input)             # Pre-process
  2. get_cached_translations(novel_id, preprocessed)      # Cache lookup
  3. emit("debug-cache") for each paragraph               # Debug events
  4. emit("translation-chunk") for cache hits              # Send cached results immediately
  5. For uncached: chunk by 50KB threshold
     a. client.translate_streaming() → SSE stream
     b. paragraph.rs parses <p id="..."> tags from stream
     c. emit("translation-chunk") per completed paragraph
     d. substitution.apply_to_paragraphs(output)          # Post-process
     e. cache_translations(novel_id, pairs)                # Save to cache
  6. persist_translations() validates the parsed chapter source revision and canonical
     paragraph identity, then transactionally writes successful body paragraphs and
     updates the completion marker in SQLite
  7. emit("translation-complete") or emit("translation-failed-paragraphs")
```

### 4.5 API Providers
| Provider | API Format | Auth | Streaming | Base URL |
|----------|-----------|------|-----------|----------|
| Gemini | Google Generative AI | `x-goog-api-key` header | SSE (`?alt=sse`) | `generativelanguage.googleapis.com/v1beta` |
| OpenRouter | OpenAI Chat Completions | `Bearer` token | SSE (`stream: true`) | `openrouter.ai/api/v1` |
| Custom | OpenAI Chat Completions | `Bearer` token | SSE | User-configured base URL |

**Provider switching:** Uses `ApiClient` enum. `provider_type` field from settings determines which variant.

**Also supports `anthropic`, `openai`, `custom` provider types** — these all route through `OpenAICompatibleClient::new_with_base_url()`.

### 4.6 Paragraph ID Encoding
The system uses semantic IDs to track paragraph identity through the translation pipeline:

```
Index 0           → "title"
Index 1 (if sub)  → "subtitle"
Index 2+ (if sub) → "p-1", "p-2", ...
Index 1+ (no sub) → "p-1", "p-2", ...
```

LLM input format: `<p id="title">日本語タイトル</p>`
LLM output format: `<p id="title">일본어 타이틀</p>`

The parser (`paragraph.rs`) handles malformed HTML gracefully:
- Missing `</p>` before next `<p` tag
- A paragraph ends at the earliest `</p>` or `</main>`, else before the next `<p` tag (streaming extraction and final parsing share this rule)
- Less-than symbols in content

### 4.7 Caching
- **Hash:** `SHA256` over length-prefixed `site`, `novel_id`, `context_fingerprint`, and `normalized_source` (CRLF/CR → LF, trimmed) — scoped per site, novel, and translation context
- **Storage:** `translation_cache` table with `hit_count` (cache reads only; writes do not increment it) and `last_used_at`
- **Batch:** Uses SQLite transactions for bulk inserts
- **Cache invalidation:** Manual (`clear_cache`, `clear_cache_by_novel`), plus one-time automatic resets on schema upgrades (`007_cache_identity.sql`, `010_canonical_translation_cache.sql`)

### 4.8 Substitution Service
Regex-based text replacement applied before and after translation.

```
# Config format (from settings "substitutions" key):
pattern/replacement     # One rule per line
# Comments start with #

# Examples:
상하이/상해              # Simple text replacement
(철수)([은는이가을를])/영희$2  # Regex with capture groups
```

### 4.9 Batch Translation
- **Control:** `AtomicBool` statics (`IS_PAUSED`, `SHOULD_STOP`) for thread-safe pause/stop
- **Skip completed:** Reads `completed_chapters`; a marker is created only by the same transaction that persists a complete chapter translation
- **Events:** `translation-progress`, `chapter-completed`, `batch-translation-complete`, `translation-error`
- **Terminal outcome:** `batch-translation-complete` reports success, failure count, and stopped state instead of treating every exit as successful
- **Limitation:** Kakuyomu batch is rejected because episode IDs do not provide a reliable sequential URL mapping

### 4.10 Next-Chapter Prefetch
- **Setting:** `prefetch_next_chapter_enabled` (off by default, because it spends provider usage without a user action)
- **Trigger:** after an interactive chapter translation completes successfully, the frontend invokes `prefetch_chapter_translation` with the chapter's `next_url`. While a proper noun review is pending, the trigger waits until the review is closed, because saving the dictionary changes the translation context. The trigger is dropped when the reader has left the chapter.
- **Work:** `background_translation::translate_chapter_in_background` fetches and persists the chapter, sends the translator the same input as the interactive flow (`title`, optional `subtitle`, body), and persists the result. It emits no frontend events and uses the non-streaming provider call.
- **Reuse:** the interactive flow later reads every paragraph from the translation cache. The cache key includes `has_subtitle`, so the background input shape must stay identical to the interactive request. A changed model, prompt, note, or dictionary changes the key, so a chapter prefetched before such a change is translated again when it is opened.
- **One translation per chapter:** the interactive command and the background work hold a per-chapter claim. A second request for the same chapter waits for the first. Batch translation does not take the claim.
- **Stop:** a Stop ends the interactive wait and every background translation that was requested before it. The cancellation is cooperative: the Stop is checked before and after each step of the work and every 200 ms while the work waits. One that translates is dropped at the next check, together with its provider request; one that still reads the dictionary or the cache, or prepares the request, is normally dropped before the request is sent. This is not a hard time limit. One that waits for its chapter, for a free slot, or still fetches, ends before it translates; a running fetch is not interrupted. A chapter that the reader stopped is therefore not translated by background work that waited behind it. A translation that the remote reader requested ends in the same way, and the request is answered with the `cancelled` error. The work-title job is not ended by a Stop. Background work keeps the Stop count of its request in a `StopMark` and compares it with `series::stop_request_count()`, because the stop flag itself is cleared when the next interactive translation starts. `prefetch_chapter_translation` takes the mark before it reads the setting, and a remote open that waits for a running job of the same chapter takes it before that wait.
- **Purpose of the call:** the caller chooses with `ChapterUse`. The remote reader passes `Show`, because it shows the returned chapter itself. When the stored translations cover every body paragraph of the current chapter version, the background work then serves them and requests only the title and subtitle. The cache alone would miss there, because batch translation uses another cache fingerprint for a chapter without a subtitle, and a changed model or prompt changes every fingerprint. The desktop prefetch passes `FillCache`, because the interactive flow reads only the cache.
- **Parts and progress:** with `Show`, the chapter goes to the provider in parts of 20 entries through `TranslatorService::translate_paragraphs_from`, which gives every paragraph the ID it has in a whole-chapter request. Each part is checked for completeness and cached when it returns, so a failure costs only the part that failed. After each part the holder publishes a `ChapterProgress` (translated and total entry counts, and the chapter with empty translations for the rest) in the registry entry of the chapter URL; `chapter_url_progress()` reads it. With `FillCache` the chapter is one request and nothing is published. The interactive flow also sends one request, unless the text that is not in the cache is above 50,000 bytes.
- **Complete answers only:** the background call parses each provider answer with `UnterminatedParagraph::Reject`; the work-title job does the same. A last paragraph that neither `</p>` nor `</main>` ends counts as untranslated, so an answer that the provider cut off is neither cached for that paragraph nor stored as a finished chapter. The paragraphs before it stay in the cache. `translate_paragraphs` does not apply the substitution rules to a missing translation, so a rule that matches the empty text cannot fill it; this also holds for batch translation, which uses the same function. The interactive flow keeps accepting such a paragraph. A model that never writes either closing tag therefore fails every background translation; its chapters are translated when they are opened in the app.
- **Limits:** the chapter fetch is limited to 60 seconds, the wait for a chapter claim to 10 minutes, and each provider call to 10 minutes; the source client and most provider clients set no timeout of their own. At most 2 background jobs fetch or translate at once and at most 8 run or wait; a request beyond that is refused. A remote open of a chapter that is already in flight waits on its connection and adds no job.
- **Errors:** `BackgroundTranslationError` keeps the internal detail on this machine. Its `Display` redacts credentials for the local log, and `public_message()` is fixed text for other devices.
- **Failure:** a failed prefetch is written to the debug log only. The next chapter is then translated normally when it is opened.

### 4.11 Remote Reader
- **Purpose:** read translations in the browser of another device on the user's tailnet.
- **Settings:** `remote_reader_enabled` (off by default) and `remote_reader_port` (default `8791`), saved through `set_remote_reader_config`.
- **Lifecycle:** `remote_reader::reconcile()` reads the settings and makes the listener match them. It runs after a settings change, after `reset_all`, and every 30 seconds from `supervise()`, which is spawned at app launch. The periodic run starts the reader when Tailscale connects after the app, follows a changed tailnet address, and stops the listener when the address is gone.
- **Bind:** the machine's Tailscale IPv4 address only. The address is found by asking the routing table which local address reaches Tailscale; it must be in 100.64.0.0/10 and belong to a tunnel interface (`utun*` or `tailscale*`; the name is not checked on Windows). The interface check matters because carrier-grade NAT uses the same range on ordinary interfaces. When no such address exists the listener does not start, and the status reports the reason.
- **Routes:** `GET /` and its two assets, `GET /api/config`, `GET /api/library`, `GET /api/novels/{site}/{novel_id}/chapters`, `POST /api/library/titles`, `POST /api/chapter`, `POST /api/chapter/progress`, `POST /api/prefetch`.
- **Scope:** read-only. `POST /api/chapter` translates a chapter that is not translated yet, with `background_translation`. Like opening a chapter in the desktop app, it stores the chapter and its translation and marks the chapter as viewed, which clears its "new" mark in the watchlist. No route exposes settings, credentials, or API logs.
- **Progress:** `POST /api/chapter/progress` with `{ url, have? }` answers `{ state, translated, total, chapter? }`. `state` is `idle`, `preparing` (a job holds the URL and has published no progress: it waits, fetches, or translates without parts, as the desktop prefetch does), or `translating`. The route starts no work. The chapter is included only when `have` is sent and more than `have` entries are translated, so a page that shows only the percentage downloads no text.
- **Work titles:** `GET /api/library` adds `translatedTitle` to each work. `novel_titles::cached_novel_titles` reads it from the translation cache under the current translation context and makes no provider request; the lookup builds a translator, which can refresh an OAuth token, so the route waits at most 2 seconds for it and answers with `translatedTitle: null` otherwise. `POST /api/library/titles` starts one background job for the titles that are missing and answers `{ "missing": n }`. The job sends one single-entry provider request per work, one after another, under the background job limits; it stops at the first provider error and goes on after an empty answer. The server bounds a run (one run at a time) but not how often a run is requested: within one page load, the page asks again only when a missing work has not been asked for in the last 10 minutes, and each request covers every missing title. The page then reads the library again a few times. A work without a stored title is listed under its ID, and the ID is not sent. Reading a cached title counts as a cache hit. Title translation does not depend on the prefetch setting.
- **Page:** follows Apple's Human Interface Guidelines. It uses the system colors in light and dark appearance (pure black in dark), the system text styles at a 17 px base (Dynamic Type on iPhone and iPad), 44 px touch targets, and safe-area insets. Bar controls float on a translucent material above the content. Display options (text size, show original) open from the bar while a chapter is shown.
- **Reading:** a tap in the middle of a chapter hides or shows both bars; a tap in the left or right 30% of the screen scrolls back or forward by 88% of the text that is not covered by a bar. A toolbar at the bottom links to the previous and next chapter and shows the chapter number and how far the reader is through the chapter. The place in a chapter is saved on the device (`localStorage`, as the paragraph at the top of the screen, one chapter per work) and restored when that chapter is opened again. While the Mac translates a chapter the page shows that it is untranslated with the translated percentage; "Read now" shows the translated part, and later parts are added below it.
- **Guards:** requests whose `Host` is not the bound address, a single-label name, or a `*.ts.net` name are refused with 403 (DNS rebinding). Chapter URLs go through `parsers::canonical_source_url()`, and only its result is fetched. It normalizes the URL (so `..` segments are resolved before the work is identified), drops the query and fragment, and requires an exact supported host, no credentials or port, an anchored work or chapter path, and agreement with the parsers on site and work ID. Redirects from a source site are not checked against the host list. No `GET` route starts provider work, and every `POST` route requires a JSON body, which a form on a page of another site cannot send; `POST /api/library/titles` takes an empty object for that reason. The page is served with `default-src 'none'` and no inline script or style.
- **Error answers:** `{ "code", "error" }` with fixed text. Internal error strings are logged on the desktop only, because they can hold provider request URLs. The page picks a localized message by `code`.
- **End-to-end check:** `node scripts/e2e-remote-reader.mjs` runs the built debug app with a throwaway `HOME` and a stand-in provider, and writes `.reports/remote-reader-e2e.json`.

### 4.12 Export
| Format | Implementation | Output |
|--------|---------------|--------|
| TxtSingle | `export_txt_single()` | Single `.txt` file with all chapters |
| TxtChapters | `export_txt_chapters()` | Directory with `{NNNN}_{title}.txt` per chapter |
| Html (save) | `save_chapter_with_dialog()` | Single HTML with ruby text support |
| Epub | `services::exporter::export_epub()` | One EPUB 3 archive containing metadata, navigation, and ordered XHTML chapters |

**Ruby text conversion:** `漢字(읽는법)` → `<ruby>漢字<rt>읽는법</rt></ruby>` (HTML and EPUB export)

## 5. Database Schema

### Tables (7 total)
```sql
novels (id, site, novel_id, title, author, total_chapters, created_at, updated_at)
  UNIQUE(site, novel_id)

chapters (id, novel_id FK→novels, chapter_number, chapter_url, title, subtitle, original_content, content_hash, status, created_at)
  UNIQUE(novel_id, chapter_number)

translations (id, chapter_id FK→chapters, paragraph_index, original_text, translated_text, model_used, created_at)
  UNIQUE(chapter_id, paragraph_index)

translation_cache (id, text_hash UNIQUE, site, novel_id, context_fingerprint, normalized_source, original_text, translated_text, hit_count, created_at, last_used_at)

api_keys (id, key_type, api_key, is_active, daily_usage, last_used_at, last_error, created_at)

settings (key PK, value, updated_at)

completed_chapters (site, novel_id, chapter_number, paragraph_count, completed_at)
  PRIMARY KEY (site, novel_id, chapter_number)

api_logs (id PK, timestamp, method, path, status, duration_ms, model, provider, protocol, input_tokens, output_tokens, request_body, response_body, error)
```

### Settings Keys (key-value store)
| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `llm_providers` | JSON array | `[]` | `[{id, type, apiKey, baseUrl}]` |
| `llm_models` | JSON array | `[]` | `[{id, providerId, modelId}]` |
| `active_model_id` | string | none | Currently selected model |
| `system_prompt` | string | Built-in Korean translation prompt | LLM system instruction |
| `translation_note` | string | `""` | Additional per-novel instructions |
| `substitutions` | string | `""` | Pre/post processing rules |
| `auto_proper_noun_dictionary_enabled` | `"true"/"false"` | `"true"` | 각 화 번역 후 루비가 명시된 신규 고유명사 후보 자동 추출 및 검토 모달 표시 |
| `use_streaming` | `"true"/"false"` | `"true"` | Enable SSE streaming |
| `prefetch_next_chapter_enabled` | `"true"/"false"` | `"false"` | Translate the next chapter in the background after a chapter completes |
| `remote_reader_enabled` | `"true"/"false"` | `"false"` | Serve the read-only web reader on the Tailscale address |
| `remote_reader_port` | string | `8791` | Port of the remote reader (1024-65535) |
| `model` | string | `gemini-2.0-flash` | Legacy default model |
| `temperature` | string | `1.0` | Legacy default temperature |
| `top_p` | string | `0.95` | Legacy default top_p |

### Migration Strategy
- **No sqlx::migrate!** — Uses `include_str!()` + manual `sqlx::query().execute()` per migration
- **Schema evolution:** `run_migrations()` checks columns via `pragma_table_info()` before ALTER TABLE
- **Connection:** `OnceLock<Pool<Sqlite>>` singleton, 5 max connections

## 6. Tauri Events (Backend → Frontend)

| Event | Payload | Source | Description |
|-------|---------|--------|-------------|
| `translation-chunk` | `{paragraph_id, text, is_complete}` | `translator.rs`, streaming clients | Real-time paragraph translation |
| `translation-complete` | `{success, total, failed_count, input_tokens, output_tokens, stopped?}` | `translator.rs` | Translation finished |
| `translation-failed-paragraphs` | `{failed_indices, total}` | `translator.rs` | List of failed paragraph indices |
| `translation-error` | `{error_type, title, message, request_preview?, response_preview?}` | `translator.rs` | Error with context |
| `translation-progress` | `TranslationProgress` | `series.rs` | Batch: current chapter progress |
| `chapter-completed` | `{chapter, novel_id}` | `series.rs` | Batch: one chapter done |
| `batch-translation-complete` | `{novel_id, success, failed_count, stopped}` | `series.rs` | Batch terminal outcome |
| `debug-cache` | `{paragraph_id, cache_hit, original_preview}` | `translator.rs` | Cache hit/miss debug |
| `debug-api` | `{type, provider, model?, status?, body}` | streaming clients | API request/response debug |

## 7. Configuration

### Tauri App Config (`tauri.conf.json`)
- **Identifier:** `com.azyu.noveltr`
- **Window:** 1200x800 (min 800x600), centered, resizable
- **CSP:** `self`, `generativelanguage.googleapis.com`, `localhost:8080`
- **Targets:** All platforms (macOS, Windows, Linux)
- **iOS:** Initialized (`tauri ios init` done)

### TypeScript Config
- **Strict mode:** Enabled (`strict`, `noUnusedLocals`, `noUnusedParameters`)
- **Module:** `verbatimModuleSyntax: true` — must use `import type` for type-only imports
- **Target:** ES2022
- **No path aliases configured**

### ESLint
- Flat config format (`eslint.config.js`)
- `typescript-eslint` + `eslint-plugin-react-hooks` + `eslint-plugin-react-refresh`

## 8. Implementation Status

### Done
- 4 site parsers (Syosetu, Hameln, Kakuyomu, Nocturne)
- 3 API providers (Gemini, OpenRouter via shared OpenAICompatible transport) + custom/anthropic/openai routing
- SSE streaming translation with real-time UI updates
- Per-novel SHA256 translation cache
- Batch translation with pause/stop/resume controls
- TXT export (single file + per-chapter)
- HTML export with ruby text support via save dialog
- EPUB 3 export with metadata, navigation, and ordered XHTML chapters
- Dark/Light theme
- API request/response logging with detail viewer
- Debug panel with buffered log stream
- Provider/Model CRUD with dynamic model fetching
- Regex-based text substitution (pre/post processing)
- URL history with metadata
- Chapter completion tracking
- View settings (font size, weight, spacing)
- Failed paragraph retry mechanism
- Next-chapter prefetch (optional)
- Remote reader for Tailscale devices (optional, read-only)
- iOS project initialized

### Not Implemented
- Auto-retry on API failure (manual retry only, MAX_RETRIES=1)
- API key rotation (single key per provider)
- Persisted chapter history/hydration UI (backend read command only)

## 9. Key Patterns & Conventions

### Error Handling
- **Rust commands:** Return `Result<T, String>` — Tauri serializes errors as strings to frontend
- **No custom error types in commands** — errors are mapped to `String` at the command boundary
- **Frontend:** Try/catch with `showError()` toast notifications

### State Flow
- **Settings:** Stored in SQLite `settings` table as key-value pairs. Loaded fresh on each `TranslatorService::new()`
- **Translation state:** Active UI state remains in Zustand. Parser output and successful body translations are also stored in SQLite through `chapters` and `translations`; the file-backed translation cache remains separate.
- **Completion tracking:** `completed_chapters` survives restarts. Re-parsing changed source content invalidates that chapter's saved translations and completion marker.

### Code Style
- **Korean** error messages and UI text throughout
- **Feature-based** component organization (`translation/`, `series/`, `settings/`)
- **Commands are thin wrappers** — business logic lives in services
- **No global app state** in Rust — DB pool via `OnceLock`, control flags via `AtomicBool`
