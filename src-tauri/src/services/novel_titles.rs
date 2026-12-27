//! Translated work titles for the library of the remote reader.
//!
//! A title is translated like the title of a chapter and kept in the translation cache
//! under the current translation context. Reading titles makes no provider request;
//! translating the missing ones is a separate call.

use std::time::Duration;

use crate::services::background_translation::{redact_credentials, try_begin_job};
use crate::services::translator::TranslatorService;

const TITLE_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a caller waits for the cached titles.
const LOOKUP_WAIT: Duration = Duration::from_secs(2);
const JOB_NAME: &str = "novel-titles";

/// A work whose title the library shows.
pub struct NovelTitle {
    pub site: String,
    pub novel_id: String,
    pub title: String,
}

struct Lookup {
    translator: TranslatorService,
    /// The cached translation of each title, in input order.
    titles: Vec<Option<String>>,
    missing: Vec<NovelTitle>,
}

async fn lookup(novels: Vec<NovelTitle>) -> Option<Lookup> {
    let translator = match TranslatorService::new().await {
        Ok(translator) => translator,
        Err(error) => {
            log::warn!(
                "Work titles cannot be translated: {}",
                redact_credentials(&error)
            );
            return None;
        }
    };
    let mut titles = Vec::with_capacity(novels.len());
    let mut missing = Vec::new();
    for novel in novels {
        let cached = translator
            .cached_translations(
                &novel.site,
                &novel.novel_id,
                std::slice::from_ref(&novel.title),
                false,
            )
            .await
            .pop()
            .flatten()
            .filter(|title| !title.trim().is_empty());
        // A work without a stored title is listed under its ID, which is not translated.
        if cached.is_none()
            && novel.title != novel.novel_id
            && translator.has_translatable_text(&novel.title)
        {
            missing.push(novel);
        }
        titles.push(cached);
    }
    Some(Lookup {
        translator,
        titles,
        missing,
    })
}

/// The translation of each title, where the cache holds one under the current
/// translation context. Makes no provider request.
pub async fn cached_novel_titles(novels: Vec<NovelTitle>) -> Vec<Option<String>> {
    let count = novels.len();
    // Spawned, because building the translator can refresh an OAuth token over the
    // network. That request must not delay the caller for long, and it must not be
    // dropped half-way when the caller stops waiting.
    let found = tokio::spawn(lookup(novels));
    match tokio::time::timeout(LOOKUP_WAIT, found).await {
        Ok(Ok(Some(found))) => found.titles,
        _ => vec![None; count],
    }
}

/// Starts the translation of the titles that the cache does not hold, and returns how
/// many those are. The caller does not wait for the provider; `cached_novel_titles`
/// returns the translations once they are there.
pub async fn translate_missing_novel_titles(novels: Vec<NovelTitle>) -> usize {
    // Spawned for the same reason as in `cached_novel_titles`.
    let started = tokio::spawn(async move {
        let Some(found) = lookup(novels).await else {
            return 0;
        };
        let missing = found.missing.len();
        if missing > 0 {
            tokio::spawn(translate_titles(found.translator, found.missing));
        }
        missing
    });
    started.await.unwrap_or(0)
}

/// One provider request per title, one after another. A title that is in the cache by
/// now costs none.
async fn translate_titles(mut translator: TranslatorService, novels: Vec<NovelTitle>) {
    let Some(job) = try_begin_job(JOB_NAME) else {
        return;
    };
    // A title that the provider cut off must not be stored as the title of the work.
    translator.reject_unterminated_paragraphs();
    for novel in novels {
        let Some(_running) = job.running_slot().await else {
            return;
        };
        // A single title is entry 0 of an input without a subtitle, so the provider
        // sees it with the `title` paragraph ID.
        let result = tokio::time::timeout(
            TITLE_TIMEOUT,
            translator.translate_paragraphs(
                &novel.site,
                &novel.novel_id,
                std::slice::from_ref(&novel.title),
                false,
                None,
            ),
        )
        .await;
        match result {
            Ok(Ok(translated)) if translated.iter().all(|title| !title.trim().is_empty()) => {}
            Ok(Ok(_)) => {
                // The provider answered, so the other titles are still worth a request.
                log::warn!("Work title was not translated: the answer was empty.");
            }
            Ok(Err(error)) => {
                // The provider is likely to fail for the other titles as well.
                log::warn!(
                    "Work title was not translated: {}",
                    redact_credentials(&error)
                );
                return;
            }
            Err(_) => {
                log::warn!("Work title was not translated within the time limit.");
                return;
            }
        }
    }
}
