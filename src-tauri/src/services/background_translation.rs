//! Whole-chapter translation that emits no frontend events.
//!
//! Used by the next-chapter prefetch and by the remote reader. It feeds the translator the
//! same input the interactive flow sends, so the interactive flow later reads the result
//! from the translation cache instead of calling the provider again.

use std::collections::HashMap;
use std::fmt;
use std::future::{poll_fn, Future};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::task::Poll;
use std::time::Duration;

use regex::Regex;
use serde::Serialize;
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::commands::parser::{fetch_and_persist_chapter, PersistedParsedChapter};
use crate::commands::series::stop_request_count;
use crate::db::get_pool;
use crate::parsers::canonical_source_url;
use crate::services::chapter_persistence::{
    chapter_translation_texts, extract_chapter_paragraphs, get_persisted_chapter,
    persist_translations, PersistedChapter, TranslationCompletion, TranslationPersistenceContext,
};
use crate::services::translator::{build_translation_writes, TranslatorService};

pub const PREFETCH_SETTING_KEY: &str = "prefetch_next_chapter_enabled";

const IN_FLIGHT_POLL_INTERVAL: Duration = Duration::from_millis(200);
/// The source sites and most providers set no timeout of their own. Without these limits
/// a stalled connection would hold its chapter claim until the app is restarted.
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const TRANSLATION_TIMEOUT: Duration = Duration::from_secs(600);
/// How long background work waits for a chapter that an interactive translation holds.
/// An interactive request has no timeout of its own, so this wait needs one.
const CHAPTER_CLAIM_TIMEOUT: Duration = Duration::from_secs(600);
/// Entries per provider request when a chapter is translated to be shown. Each finished
/// part updates the published progress, and a failed part costs only that part: the
/// parts before it stay in the cache.
const PART_SIZE: usize = 20;
/// Background jobs that fetch or translate at the same time.
const MAX_RUNNING_JOBS: usize = 2;
/// Background jobs that run or wait. A request beyond this is refused, so a device on the
/// tailnet cannot queue an unbounded amount of provider spending.
const MAX_PENDING_JOBS: usize = 8;

static RUNNING_JOBS: Semaphore = Semaphore::const_new(MAX_RUNNING_JOBS);
static PENDING_JOBS: AtomicUsize = AtomicUsize::new(0);

/// Why a background translation did not produce a chapter.
///
/// The detail strings come from the parsers, the provider clients, and the database.
/// They can hold request URLs and provider responses, so they stay on this machine:
/// `Display` redacts credentials for the local log, and a network caller must send
/// `public_message` instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackgroundTranslationError {
    UnsupportedUrl,
    Busy,
    Source(String),
    Translation(String),
    Storage(String),
    TimedOut,
    Cancelled,
}

impl BackgroundTranslationError {
    /// Stable identifier the remote reader uses to pick a localized message.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnsupportedUrl => "unsupported_url",
            Self::Busy => "busy",
            Self::Source(_) => "source_failed",
            Self::Translation(_) => "translation_failed",
            Self::Storage(_) => "storage_failed",
            Self::TimedOut => "timed_out",
            Self::Cancelled => "cancelled",
        }
    }

    /// Fixed text with no internal detail. Safe to send to another device.
    pub fn public_message(&self) -> &'static str {
        match self {
            Self::UnsupportedUrl => "지원하지 않는 URL 형식입니다.",
            Self::Busy => "진행 중인 번역이 많습니다. 잠시 후 다시 시도해 주세요.",
            Self::Source(_) => "원문을 가져오지 못했습니다.",
            Self::Translation(_) => "번역에 실패했습니다. 앱의 번역 설정을 확인해 주세요.",
            Self::Storage(_) => "번역 결과를 저장하지 못했습니다.",
            Self::TimedOut => "번역이 제한 시간 안에 끝나지 않았습니다.",
            Self::Cancelled => "번역이 취소되었습니다.",
        }
    }

    fn detail(&self) -> Option<&str> {
        match self {
            Self::Source(detail) | Self::Translation(detail) | Self::Storage(detail) => {
                Some(detail)
            }
            _ => None,
        }
    }
}

impl fmt::Display for BackgroundTranslationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.detail() {
            Some(detail) => write!(
                formatter,
                "{} ({})",
                self.public_message(),
                redact_credentials(detail)
            ),
            None => formatter.write_str(self.public_message()),
        }
    }
}

/// Removes API keys and tokens from an error text. The Gemini client puts the API key in
/// the request URL, and a transport error prints that URL.
pub(crate) fn redact_credentials(text: &str) -> String {
    const REDACTED: &str = "[redacted]";
    let rules = [
        (
            r#"(?i)\b((?:api[_-]?key|key|access_token|refresh_token|id_token|token)=)[^&\s"'<>)]+"#,
            "${1}[redacted]",
        ),
        (r"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]+", "${1}[redacted]"),
        (r"\bAIza[0-9A-Za-z_-]{16,}", REDACTED),
        (r"\bsk-[A-Za-z0-9_-]{8,}", REDACTED),
    ];
    let mut redacted = text.to_string();
    for (pattern, replacement) in rules {
        let pattern = Regex::new(pattern).expect("credential pattern is a valid regex");
        redacted = pattern.replace_all(&redacted, replacement).into_owned();
    }
    redacted
}

/// Counts one background job from its request until it ends.
struct PendingJob<'a>(&'a AtomicUsize);

impl<'a> PendingJob<'a> {
    fn enter(counter: &'a AtomicUsize, limit: usize) -> Option<Self> {
        let mut pending = counter.load(Ordering::SeqCst);
        while pending < limit {
            match counter.compare_exchange(pending, pending + 1, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return Some(Self(counter)),
                Err(current) => pending = current,
            }
        }
        None
    }
}

impl Drop for PendingJob<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// What the registry keeps for a claimed key.
#[derive(Default)]
struct InFlightState {
    /// The chapter as far as it is translated, once the holder has published it.
    progress: Mutex<Option<Arc<ChapterProgress>>>,
}

type InFlightRegistry = Mutex<HashMap<String, Arc<InFlightState>>>;

/// Keys of the chapters being translated right now, interactively or in the background.
static IN_FLIGHT: OnceLock<InFlightRegistry> = OnceLock::new();

fn in_flight() -> &'static InFlightRegistry {
    IN_FLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

struct InFlightClaim<'a> {
    registry: &'a InFlightRegistry,
    key: String,
    state: Arc<InFlightState>,
}

impl InFlightClaim<'_> {
    fn publish(&self, progress: ChapterProgress) {
        *self
            .state
            .progress
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(progress));
    }
}

impl Drop for InFlightClaim<'_> {
    fn drop(&mut self) {
        self.registry
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.key);
    }
}

fn try_claim<'a>(registry: &'a InFlightRegistry, key: &str) -> Option<InFlightClaim<'a>> {
    let mut held = registry.lock().unwrap_or_else(PoisonError::into_inner);
    if held.contains_key(key) {
        return None;
    }
    let state = Arc::new(InFlightState::default());
    held.insert(key.to_string(), Arc::clone(&state));
    Some(InFlightClaim {
        registry,
        key: key.to_string(),
        state,
    })
}

fn is_claimed(registry: &InFlightRegistry, key: &str) -> bool {
    registry
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .contains_key(key)
}

/// Waits until no other task holds `key`, then holds it until the claim is dropped.
/// Returns `None` as soon as `should_stop` is true. It is checked before the claim is
/// taken, so work that was stopped is never granted a claim that has just become free.
async fn claim_unless_stopped<'a>(
    registry: &'a InFlightRegistry,
    key: &str,
    should_stop: impl Fn() -> bool,
) -> Option<InFlightClaim<'a>> {
    loop {
        if should_stop() {
            return None;
        }
        if let Some(claim) = try_claim(registry, key) {
            return Some(claim);
        }
        tokio::time::sleep(IN_FLIGHT_POLL_INTERVAL).await;
    }
}

/// The Stop requests counted when a background request arrived. A Stop after that ends
/// the request, also while the request waits for something before it translates.
#[derive(Debug, Clone, Copy)]
pub struct StopMark(u64);

impl StopMark {
    pub fn now() -> Self {
        Self(stop_request_count())
    }

    fn stopped(self) -> bool {
        stop_request_count() != self.0
    }
}

/// Runs `work` until it ends or `should_stop` turns true. The cancellation is
/// cooperative. `should_stop` is checked before and after every step of `work` (before
/// it starts, and each time it continues after a wait), and once per poll interval
/// while the work waits. Work that reads the cache or prepares its request when a Stop
/// arrives is dropped in that step, normally before the HTTP client has a connection to
/// send the request on. A request that is on its way is dropped at the next check.
/// There is no hard time limit: a Stop between a check and the hand-over to the HTTP
/// client is seen only at the next check.
async fn run_unless_stopped<T>(
    should_stop: impl Fn() -> bool,
    work: impl Future<Output = T>,
) -> Option<T> {
    tokio::pin!(work);
    let mut check = tokio::time::interval(IN_FLIGHT_POLL_INTERVAL);
    poll_fn(|context| {
        if should_stop() {
            return Poll::Ready(None);
        }
        if let Poll::Ready(result) = work.as_mut().poll(context) {
            return Poll::Ready(Some(result));
        }
        // A Stop during this step: the step may have prepared a provider request.
        if should_stop() {
            return Poll::Ready(None);
        }
        // Asks for the next check while the work waits.
        while check.poll_tick(context).is_ready() {}
        Poll::Pending
    })
    .await
}

fn chapter_key(site: &str, novel_id: &str, chapter_number: u32) -> String {
    format!("chapter:{site}:{novel_id}:{chapter_number}")
}

fn url_key(url: &str) -> String {
    format!("url:{url}")
}

/// True while a background translation of `url` runs or waits for its turn.
pub fn is_chapter_url_in_flight(url: &str) -> bool {
    is_claimed(in_flight(), &url_key(url.trim()))
}

/// Completes once no background translation of `url` runs or waits for its turn.
pub async fn wait_until_chapter_url_is_idle(url: &str) {
    while is_chapter_url_in_flight(url) {
        tokio::time::sleep(IN_FLIGHT_POLL_INTERVAL).await;
    }
}

/// A chapter while its background translation runs. `chapter` holds an empty
/// translation for every entry that is not translated yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChapterProgress {
    pub translated: usize,
    pub total: usize,
    pub chapter: BackgroundChapter,
}

/// Where the background translation of a chapter URL stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackgroundProgress {
    /// No background translation of the URL runs or waits.
    Idle,
    /// One runs or waits and has published no progress: it has not started to
    /// translate, or it translates without parts.
    Preparing,
    Translating(Arc<ChapterProgress>),
}

pub fn chapter_url_progress(url: &str) -> BackgroundProgress {
    let state = in_flight()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&url_key(url.trim()))
        .cloned();
    let Some(state) = state else {
        return BackgroundProgress::Idle;
    };
    let progress = state
        .progress
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    progress.map_or(
        BackgroundProgress::Preparing,
        BackgroundProgress::Translating,
    )
}

/// A background job that is not a chapter translation. One job of a name runs at a
/// time, and the job counts against the limits on background work.
pub(crate) struct BackgroundJob {
    _claim: InFlightClaim<'static>,
    _pending: PendingJob<'static>,
}

/// `None` when a job of that name already runs, or when too many jobs run or wait.
pub(crate) fn try_begin_job(name: &str) -> Option<BackgroundJob> {
    let claim = try_claim(in_flight(), &format!("job:{name}"))?;
    let pending = PendingJob::enter(&PENDING_JOBS, MAX_PENDING_JOBS)?;
    Some(BackgroundJob {
        _claim: claim,
        _pending: pending,
    })
}

impl BackgroundJob {
    /// Waits for a place among the jobs that fetch or translate at the same time. The
    /// place is given back when the returned permit is dropped.
    pub(crate) async fn running_slot(&self) -> Option<SemaphorePermit<'static>> {
        RUNNING_JOBS.acquire().await.ok()
    }
}

/// Held by whichever task is translating a chapter. Dropping it lets the next one start.
pub struct ChapterClaim(#[allow(dead_code)] InFlightClaim<'static>);

/// Reserves a chapter for the interactive translation. While a background
/// translation of the same chapter runs, this waits for it, so the caller then reads the
/// result from the cache instead of paying for the same paragraphs twice. A background
/// translation that starts later waits for the returned claim in the same way.
/// Returns `None` when `should_stop` is true. The Stop that makes it true also ends
/// the background translation that holds the chapter.
pub async fn claim_chapter(
    site: &str,
    novel_id: &str,
    chapter_number: u32,
    should_stop: impl Fn() -> bool,
) -> Option<ChapterClaim> {
    claim_unless_stopped(
        in_flight(),
        &chapter_key(site, novel_id, chapter_number),
        should_stop,
    )
    .await
    .map(ChapterClaim)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundParagraph {
    pub original: String,
    pub translated: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundChapter {
    pub site: String,
    pub novel_id: String,
    pub novel_title: Option<String>,
    pub chapter_number: u32,
    pub url: String,
    pub title: String,
    pub subtitle: String,
    pub translated_title: String,
    pub translated_subtitle: String,
    pub paragraphs: Vec<BackgroundParagraph>,
    pub prev_url: Option<String>,
    pub next_url: Option<String>,
}

/// `translatable[i]` is false for an entry the translator never sends to the provider:
/// a blank original, or one that the substitution rules reduce to nothing.
fn ensure_complete_translation(translatable: &[bool], translated: &[String]) -> Result<(), String> {
    if translatable.len() != translated.len() {
        return Err(format!(
            "번역 결과가 완전하지 않습니다: 요청 {}개, 응답 {}개",
            translatable.len(),
            translated.len()
        ));
    }
    let missing = translatable
        .iter()
        .zip(translated)
        .filter(|(translatable, translation)| **translatable && translation.trim().is_empty())
        .count();
    if missing > 0 {
        return Err(format!(
            "번역 결과가 완전하지 않습니다: {missing}개 항목이 비어 있습니다."
        ));
    }
    Ok(())
}

/// `translated` follows the translation input: title, the subtitle when `has_subtitle`,
/// then the body. It may be shorter than the input while a translation runs; the
/// entries it does not reach get an empty translation.
fn assemble_chapter(
    fetched: &PersistedParsedChapter,
    url: &str,
    body: &[String],
    has_subtitle: bool,
    translated: &[String],
) -> BackgroundChapter {
    let mut translated = translated.iter().cloned();
    let translated_title = translated.next().unwrap_or_default();
    let translated_subtitle = if has_subtitle {
        translated.next().unwrap_or_default()
    } else {
        String::new()
    };
    let paragraphs = body
        .iter()
        .map(|original| BackgroundParagraph {
            original: original.clone(),
            translated: translated.next().unwrap_or_default(),
        })
        .collect();
    BackgroundChapter {
        site: fetched.parsed.site.clone(),
        novel_id: fetched.parsed.novel_id.clone(),
        novel_title: fetched.content.novel_title.clone(),
        chapter_number: fetched.chapter_number,
        url: url.to_string(),
        title: fetched.content.title.clone().unwrap_or_default(),
        subtitle: fetched.content.subtitle.clone().unwrap_or_default(),
        translated_title,
        translated_subtitle,
        paragraphs,
        prev_url: fetched.content.prev_url.clone(),
        next_url: fetched.content.next_url.clone(),
    }
}

/// What a background translation is for. It decides how the work is done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChapterUse {
    /// The caller shows the returned chapter itself, as the remote reader does. A body
    /// that is already stored is served as it is. The rest is translated in parts, and
    /// every finished part is published through `chapter_url_progress`.
    Show,
    /// The interactive flow opens the chapter later. That flow reads only the cache, so
    /// stored translations are not enough. The chapter goes to the provider in one
    /// request.
    FillCache,
}

/// The stored body translations, when `stored` holds one for every paragraph of `body`
/// and belongs to the same version of the chapter. The cache alone would miss for such
/// a chapter in two cases: batch translation stores a chapter without a subtitle under
/// another cache fingerprint, and a changed model or prompt changes every fingerprint.
fn stored_body_translations(
    stored: Option<&PersistedChapter>,
    content_hash: &str,
    body: &[String],
) -> Option<Vec<String>> {
    let stored = stored.filter(|chapter| chapter.content_hash == content_hash)?;
    if body.is_empty() || stored.translations.len() != body.len() {
        return None;
    }
    stored
        .translations
        .iter()
        .zip(body)
        .enumerate()
        .map(|(index, (translation, original))| {
            (translation.paragraph_index as usize == index
                && translation.original_text == *original
                && !translation.translated_text.trim().is_empty())
            .then(|| translation.translated_text.clone())
        })
        .collect()
}

struct TranslatedTexts {
    translated: Vec<String>,
    model_used: String,
}

/// Sends a chapter to the provider in parts and reports after each one.
struct Parts<'a> {
    /// Entries per provider request.
    size: usize,
    /// Gets every translation so far, in input order.
    on_part: &'a (dyn Fn(&[String]) + Sync),
}

/// Translates `texts` within the background limits. Without `parts` the provider gets
/// one request. Each provider request has the time limit. Returns `Cancelled` when
/// `stopped` turns true: the wait for a free slot ends, and a running provider request
/// is dropped.
async fn translate_unless_stopped(
    stopped: impl Fn() -> bool,
    site: &str,
    novel_id: &str,
    texts: &[String],
    has_subtitle: bool,
    parts: Option<Parts<'_>>,
) -> Result<TranslatedTexts, BackgroundTranslationError> {
    use BackgroundTranslationError as Error;

    let mut translator = TranslatorService::new().await.map_err(Error::Translation)?;
    // Nobody reads this translation while it arrives. An answer that the provider cut
    // off must fail here instead of being stored as a finished chapter.
    translator.reject_unterminated_paragraphs();
    let _running = run_unless_stopped(&stopped, RUNNING_JOBS.acquire())
        .await
        .ok_or(Error::Cancelled)?
        .map_err(|_| Error::Cancelled)?;
    let mut translated: Vec<String> = Vec::with_capacity(texts.len());
    let part_size = parts.as_ref().map_or(texts.len(), |parts| parts.size);
    let in_parts = async {
        for part in texts.chunks(part_size.max(1)) {
            // The poll of `run_unless_stopped` could miss a Stop that arrives just before
            // a part returns, and the next part would then be sent.
            if stopped() {
                return Err(Error::Cancelled);
            }
            let part_translated = tokio::time::timeout(
                TRANSLATION_TIMEOUT,
                translator.translate_paragraphs_from(
                    site,
                    novel_id,
                    part,
                    translated.len(),
                    has_subtitle,
                    None,
                ),
            )
            .await
            .map_err(|_| Error::TimedOut)?
            .map_err(Error::Translation)?;
            // Checked per part, so an incomplete answer does not pay for later parts.
            let translatable: Vec<bool> = part
                .iter()
                .map(|text| translator.has_translatable_text(text))
                .collect();
            ensure_complete_translation(&translatable, &part_translated)
                .map_err(Error::Translation)?;
            translated.extend(part_translated);
            if let Some(parts) = &parts {
                (parts.on_part)(&translated);
            }
        }
        Ok::<(), Error>(())
    };
    run_unless_stopped(&stopped, in_parts)
        .await
        .ok_or(Error::Cancelled)??;
    Ok(TranslatedTexts {
        translated,
        model_used: translator.model_name().to_string(),
    })
}

/// The chapter with its stored body translations, when those are complete. Only the
/// title and subtitle (`heading`) are not stored with the chapter. They come from the
/// cache, or from one small provider request. The body is complete without them, so
/// the chapter is still served when that request fails.
async fn stored_chapter(
    stopped: impl Fn() -> bool,
    fetched: &PersistedParsedChapter,
    url: &str,
    heading: &[String],
    body: &[String],
) -> Result<Option<BackgroundChapter>, BackgroundTranslationError> {
    use BackgroundTranslationError as Error;

    let (site, novel_id) = (&fetched.parsed.site, &fetched.parsed.novel_id);
    // Read after the claim: the translation this job waited for may have completed the
    // chapter in the meantime.
    let stored = get_persisted_chapter(site, novel_id, fetched.chapter_number)
        .await
        .map_err(Error::Storage)?;
    let Some(stored_body) = stored_body_translations(stored.as_ref(), &fetched.content_hash, body)
    else {
        return Ok(None);
    };
    let has_subtitle = heading.len() > 1;
    let translated_heading = match translate_unless_stopped(
        stopped,
        site,
        novel_id,
        heading,
        has_subtitle,
        None,
    )
    .await
    {
        Ok(texts) => texts.translated,
        Err(Error::Cancelled) => return Err(Error::Cancelled),
        Err(error) => {
            log::warn!("Chapter heading was not translated: {error}");
            vec![String::new(); heading.len()]
        }
    };
    let translated: Vec<String> = translated_heading.into_iter().chain(stored_body).collect();
    Ok(Some(assemble_chapter(
        fetched,
        url,
        body,
        has_subtitle,
        &translated,
    )))
}

/// Fetches the chapter at `url`, translates what is not translated yet, and stores the
/// result. Concurrent calls for the same chapter run one after another, so the later
/// call is served from what the earlier one cached or stored.
///
/// A Stop ends every call that was made before it. A call that translates is dropped
/// with its provider request. A call that waits for its chapter, for a free slot, or
/// still fetches, ends before it translates; a running fetch is not interrupted.
/// Otherwise a chapter that the reader stopped would be translated, and paid for, as
/// soon as its claim is free.
///
/// `requested` is the mark of the request. A caller that waits before this call takes
/// the mark before the wait, so that a Stop during the wait counts.
pub async fn translate_chapter_in_background(
    url: &str,
    chapter_use: ChapterUse,
    requested: StopMark,
) -> Result<BackgroundChapter, BackgroundTranslationError> {
    use BackgroundTranslationError as Error;

    let stopped = || requested.stopped();

    let url = canonical_source_url(url).ok_or(Error::UnsupportedUrl)?;
    let url = url.as_str();
    let _pending = PendingJob::enter(&PENDING_JOBS, MAX_PENDING_JOBS).ok_or(Error::Busy)?;

    let registry = in_flight();
    let url_claim = claim_unless_stopped(registry, &url_key(url), stopped)
        .await
        .ok_or(Error::Cancelled)?;
    let fetched = {
        // The slot is given back before the wait for the chapter claim, so a job that
        // waits behind an interactive translation does not block other jobs.
        let _running = run_unless_stopped(stopped, RUNNING_JOBS.acquire())
            .await
            .ok_or(Error::Cancelled)?
            .map_err(|_| Error::Cancelled)?;
        tokio::time::timeout(FETCH_TIMEOUT, fetch_and_persist_chapter(url))
            .await
            .map_err(|_| Error::TimedOut)?
            .map_err(Error::Source)?
    };
    let site = fetched.parsed.site.clone();
    let novel_id = fetched.parsed.novel_id.clone();
    let _chapter_claim = tokio::time::timeout(
        CHAPTER_CLAIM_TIMEOUT,
        claim_unless_stopped(
            registry,
            &chapter_key(&site, &novel_id, fetched.chapter_number),
            stopped,
        ),
    )
    .await
    .map_err(|_| Error::TimedOut)?
    .ok_or(Error::Cancelled)?;

    let title = fetched.content.title.clone().unwrap_or_default();
    let subtitle = fetched.content.subtitle.clone().unwrap_or_default();
    let body = extract_chapter_paragraphs(&fetched.content.content);
    // The interactive flow sends a subtitle entry only when the chapter has one.
    let has_subtitle = !subtitle.is_empty();
    let heading = chapter_translation_texts(&title, &subtitle, has_subtitle, Vec::new());

    if chapter_use == ChapterUse::Show {
        let stored = stored_chapter(stopped, &fetched, url, &heading, &body).await?;
        if let Some(chapter) = stored {
            return Ok(chapter);
        }
    }

    let texts = chapter_translation_texts(&title, &subtitle, has_subtitle, body.clone());
    let publish = |translated: &[String]| {
        url_claim.publish(ChapterProgress {
            translated: translated.len(),
            total: texts.len(),
            chapter: assemble_chapter(&fetched, url, &body, has_subtitle, translated),
        });
    };
    let parts = match chapter_use {
        ChapterUse::Show => {
            publish(&[]);
            Some(Parts {
                size: PART_SIZE,
                on_part: &publish,
            })
        }
        ChapterUse::FillCache => None,
    };
    let TranslatedTexts {
        translated,
        model_used,
    } = translate_unless_stopped(stopped, &site, &novel_id, &texts, has_subtitle, parts).await?;

    let (mode, writes) = build_translation_writes(&texts, &translated, has_subtitle, None);
    persist_translations(
        TranslationPersistenceContext {
            site: &site,
            novel_id: &novel_id,
            chapter_number: fetched.chapter_number,
            expected_content_hash: &fetched.content_hash,
            model_used: &model_used,
            completion: TranslationCompletion::MarkIfComplete,
        },
        mode,
        &writes,
    )
    .await
    .map_err(Error::Storage)?;

    Ok(assemble_chapter(
        &fetched,
        url,
        &body,
        has_subtitle,
        &translated,
    ))
}

/// Reads the prefetch toggle. A missing row means the user never turned it on.
pub async fn is_prefetch_enabled() -> Result<bool, String> {
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(PREFETCH_SETTING_KEY)
        .fetch_optional(get_pool()?)
        .await
        .map_err(|error| error.to_string())?;
    Ok(value.as_deref() == Some("true"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::novel::ChapterContent;
    use crate::parsers::ParsedUrl;
    use crate::services::chapter_persistence::PersistedTranslation;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    fn texts(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn credentials_are_redacted_from_error_text() {
        for (text, leaked) in [
            (
                "API 요청 실패: error sending request for url (https://host/v1/models/m:generateContent?key=AIzaSyA-abcdefghijklmnop)",
                "AIzaSyA-abcdefghijklmnop",
            ),
            (
                "error sending request for url (https://host/v1/models/m:streamGenerateContent?alt=sse&key=short-key)",
                "short-key",
            ),
            ("401: Authorization: Bearer eyJhbGciOi.payload.sig rejected", "eyJhbGciOi"),
            ("Incorrect API key provided: sk-proj-abcdef123456", "sk-proj-abcdef123456"),
            ("refresh failed: refresh_token=rt_12345&client_id=app", "rt_12345"),
            ("bad key AIzaSyBcdefghijklmnopqrstu in body", "AIzaSyBcdefghijklmnopqrstu"),
        ] {
            let redacted = redact_credentials(text);
            assert!(!redacted.contains(leaked), "{redacted}");
            assert!(redacted.contains("[redacted]"), "{redacted}");
        }
        // Text without credentials is unchanged, so the log stays useful.
        assert_eq!(
            redact_credentials("HTTP 오류: 503 Service Unavailable"),
            "HTTP 오류: 503 Service Unavailable"
        );
        let redacted = redact_credentials("url (https://host/path?alt=sse&key=abc)");
        assert_eq!(redacted, "url (https://host/path?alt=sse&key=[redacted])");
    }

    #[test]
    fn incomplete_translation_is_rejected() {
        let all = [true, true, true];
        assert!(ensure_complete_translation(&all, &texts(&["번역 제목", "번역1"])).is_err());
        assert!(ensure_complete_translation(&all, &texts(&["번역 제목", "번역1", " "])).is_err());
        assert!(ensure_complete_translation(&all, &texts(&["", "번역1", "번역2"])).is_err());
    }

    #[test]
    fn entries_the_translator_never_sends_do_not_need_a_translation() {
        // A chapter without a title sends a blank first entry, and a substitution rule
        // can delete a whole paragraph. Neither ever gets a translation, so requiring
        // one would make the chapter fail on every attempt.
        ensure_complete_translation(&[false, true, false], &texts(&["", "번역1", ""]))
            .expect("skipped entries need no translation");
    }

    fn stored_chapter(content_hash: &str, translations: &[(u32, &str, &str)]) -> PersistedChapter {
        PersistedChapter {
            id: 1,
            site: "syosetu".to_string(),
            novel_id: "n1234ab".to_string(),
            chapter_number: 3,
            chapter_url: "https://ncode.syosetu.com/n1234ab/3/".to_string(),
            title: Some("原題".to_string()),
            subtitle: None,
            original_content: String::new(),
            content_hash: content_hash.to_string(),
            status: "completed".to_string(),
            translations: translations
                .iter()
                .map(|(index, original, translated)| PersistedTranslation {
                    id: i64::from(*index),
                    paragraph_index: *index,
                    original_text: original.to_string(),
                    translated_text: translated.to_string(),
                    model_used: None,
                })
                .collect(),
        }
    }

    #[test]
    fn a_fully_stored_chapter_is_served_without_the_provider() {
        // Batch translation stores a chapter without a subtitle under another cache
        // fingerprint. Sending such a chapter to the provider again would charge for
        // it a second time.
        let body = texts(&["一", "二"]);
        let stored = stored_chapter("hash", &[(0, "一", "하나"), (1, "二", "둘")]);
        assert_eq!(
            stored_body_translations(Some(&stored), "hash", &body),
            Some(texts(&["하나", "둘"]))
        );
    }

    #[test]
    fn a_partly_stored_or_outdated_chapter_is_translated_normally() {
        let body = texts(&["一", "二"]);
        let complete = [(0, "一", "하나"), (1, "二", "둘")];
        for (case, stored, content_hash) in [
            ("never stored", None, "hash"),
            (
                "source text changed",
                Some(stored_chapter("old", &complete)),
                "hash",
            ),
            (
                "a paragraph is missing",
                Some(stored_chapter("hash", &[(0, "一", "하나")])),
                "hash",
            ),
            (
                "a paragraph failed",
                Some(stored_chapter("hash", &[(0, "一", "하나"), (1, "二", " ")])),
                "hash",
            ),
            (
                "an index is skipped",
                Some(stored_chapter(
                    "hash",
                    &[(0, "一", "하나"), (2, "二", "둘")],
                )),
                "hash",
            ),
            (
                "a stored original differs",
                Some(stored_chapter(
                    "hash",
                    &[(0, "一", "하나"), (1, "三", "셋")],
                )),
                "hash",
            ),
        ] {
            assert_eq!(
                stored_body_translations(stored.as_ref(), content_hash, &body),
                None,
                "{case}"
            );
        }
        // A chapter without body paragraphs has nothing stored to reuse.
        assert_eq!(
            stored_body_translations(Some(&stored_chapter("hash", &[])), "hash", &[]),
            None
        );
    }

    #[test]
    fn error_text_for_other_devices_carries_no_internal_detail() {
        let secret = "https://generativelanguage.googleapis.com/v1beta/models/m:generateContent?key=AIzaSyA-secret-value-1234567890";
        for error in [
            BackgroundTranslationError::Source(secret.to_string()),
            BackgroundTranslationError::Translation(secret.to_string()),
            BackgroundTranslationError::Storage(secret.to_string()),
        ] {
            assert!(!error.public_message().contains("secret"));
            assert!(!error.public_message().contains("googleapis"));
            // The local log keeps the detail but not the credential.
            let logged = error.to_string();
            assert!(logged.contains("googleapis"), "{logged}");
            assert!(!logged.contains("secret-value"), "{logged}");
        }
    }

    #[test]
    fn pending_jobs_are_refused_beyond_the_limit_and_freed_when_they_end() {
        let counter = AtomicUsize::new(0);
        let first = PendingJob::enter(&counter, 2).expect("first job");
        let _second = PendingJob::enter(&counter, 2).expect("second job");
        assert!(PendingJob::enter(&counter, 2).is_none());
        // A refused job must not leave the counter raised.
        assert_eq!(counter.load(Ordering::SeqCst), 2);
        drop(first);
        assert!(PendingJob::enter(&counter, 2).is_some());
        assert_eq!(counter.load(Ordering::SeqCst), 1);
    }

    fn fetched_chapter(subtitle: Option<&str>) -> PersistedParsedChapter {
        PersistedParsedChapter {
            parsed: ParsedUrl {
                site: "syosetu".to_string(),
                novel_id: "n1234ab".to_string(),
                chapter: Some(3),
            },
            content: ChapterContent {
                title: Some("原題".to_string()),
                subtitle: subtitle.map(str::to_string),
                content: String::new(),
                author_note: None,
                prev_url: Some("https://ncode.syosetu.com/n1234ab/2/".to_string()),
                next_url: Some("https://ncode.syosetu.com/n1234ab/4/".to_string()),
                novel_title: Some("作品".to_string()),
                chapter_number: Some(3),
            },
            chapter_number: 3,
            content_hash: "hash".to_string(),
        }
    }

    #[test]
    fn assembled_chapter_keeps_title_subtitle_and_body_translations_apart() {
        let with_subtitle = assemble_chapter(
            &fetched_chapter(Some("副題")),
            "https://ncode.syosetu.com/n1234ab/3/",
            &texts(&["一", "二"]),
            true,
            &texts(&["제목", "부제", "하나", "둘"]),
        );
        assert_eq!(with_subtitle.translated_title, "제목");
        assert_eq!(with_subtitle.translated_subtitle, "부제");
        assert_eq!(
            with_subtitle.paragraphs,
            vec![
                BackgroundParagraph {
                    original: "一".to_string(),
                    translated: "하나".to_string()
                },
                BackgroundParagraph {
                    original: "二".to_string(),
                    translated: "둘".to_string()
                },
            ]
        );

        // Without a subtitle the second translation is the first body paragraph.
        let without_subtitle = assemble_chapter(
            &fetched_chapter(None),
            "https://ncode.syosetu.com/n1234ab/3/",
            &texts(&["一"]),
            false,
            &texts(&["제목", "하나"]),
        );
        assert_eq!(without_subtitle.translated_subtitle, "");
        assert_eq!(without_subtitle.paragraphs[0].translated, "하나");
        assert_eq!(
            without_subtitle.next_url.as_deref(),
            Some("https://ncode.syosetu.com/n1234ab/4/")
        );
    }

    #[test]
    fn a_claim_excludes_the_same_key_until_it_is_dropped() {
        let registry = InFlightRegistry::default();
        let first = try_claim(&registry, "chapter:syosetu:n1:2").expect("first claim");
        assert!(try_claim(&registry, "chapter:syosetu:n1:2").is_none());
        // Another chapter, or the same number on another site, is independent.
        assert!(try_claim(&registry, "chapter:syosetu:n1:3").is_some());
        assert!(try_claim(&registry, "chapter:nocturne:n1:2").is_some());
        drop(first);
        assert!(try_claim(&registry, "chapter:syosetu:n1:2").is_some());
    }

    #[tokio::test]
    async fn a_failed_translation_releases_its_claim() {
        // A leaked claim would make every later request for the chapter wait forever.
        let registry = InFlightRegistry::default();
        let result: Result<(), String> = async {
            let _claim = claim_unless_stopped(&registry, "chapter:syosetu:n1:2", || false).await;
            Err("provider failed".to_string())
        }
        .await;
        assert!(result.is_err());
        assert!(try_claim(&registry, "chapter:syosetu:n1:2").is_some());
    }

    #[tokio::test]
    async fn a_waiting_claim_is_granted_when_the_holder_finishes() {
        let registry: &'static InFlightRegistry = Box::leak(Box::default());
        let held = try_claim(registry, "chapter:syosetu:n1:2").expect("claim");
        let waiter = tokio::spawn(claim_unless_stopped(
            registry,
            "chapter:syosetu:n1:2",
            || false,
        ));
        tokio::time::sleep(IN_FLIGHT_POLL_INTERVAL / 2).await;
        assert!(!waiter.is_finished());
        drop(held);
        let granted = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("waiter ends after release")
            .expect("waiter task");
        assert!(granted.is_some());
        // The waiter now holds the chapter, so a third task has to wait in turn.
        assert!(try_claim(registry, "chapter:syosetu:n1:2").is_none());
    }

    #[tokio::test]
    async fn a_waiting_claim_gives_up_when_a_stop_is_requested() {
        // The interactive Stop button must not hang behind a background translation.
        let registry: &'static InFlightRegistry = Box::leak(Box::default());
        let _held = try_claim(registry, "chapter:syosetu:n1:2").expect("claim");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let waiter = tokio::spawn(claim_unless_stopped(
            registry,
            "chapter:syosetu:n1:2",
            move || stop_flag.load(Ordering::SeqCst),
        ));
        stop.store(true, Ordering::SeqCst);
        let granted = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("waiter ends after stop")
            .expect("waiter task");
        assert!(granted.is_none());
        // Giving up must not release the holder's claim.
        assert!(try_claim(registry, "chapter:syosetu:n1:2").is_none());
    }

    #[tokio::test]
    async fn a_stopped_request_is_not_granted_a_claim_that_became_free() {
        // The reader stops a chapter while its prefetch waits behind it, or while the
        // prefetch still fetches. The claim is free afterwards, and the prefetch must
        // not take it and translate the chapter that was just stopped.
        let registry = InFlightRegistry::default();
        let granted = claim_unless_stopped(&registry, "chapter:syosetu:n1:2", || true).await;
        assert!(granted.is_none());
        assert!(try_claim(&registry, "chapter:syosetu:n1:2").is_some());
    }

    #[tokio::test]
    async fn work_does_not_start_after_a_stop() {
        // Polling the work is what sends the provider request.
        let started = AtomicBool::new(false);
        let result = run_unless_stopped(|| true, async {
            started.store(true, Ordering::SeqCst);
        })
        .await;
        assert!(result.is_none());
        assert!(!started.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_stop_ends_work_that_runs() {
        let stop = AtomicBool::new(false);
        let work = async {
            stop.store(true, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_secs(30)).await;
        };
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            run_unless_stopped(|| stop.load(Ordering::SeqCst), work),
        )
        .await
        .expect("the work ends soon after the stop");
        assert!(result.is_none());
    }

    #[tokio::test]
    async fn work_that_waits_when_a_stop_arrives_does_not_take_its_next_step() {
        // The first step stands for the cache lookup, the second for the provider request.
        // The stop arrives during the lookup, and the lookup ends before the next timed
        // check.
        let stop = AtomicBool::new(false);
        let lookup = tokio::sync::Notify::new();
        let sent = AtomicBool::new(false);
        let work = async {
            lookup.notified().await;
            sent.store(true, Ordering::SeqCst);
        };
        let reader = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            stop.store(true, Ordering::SeqCst);
            lookup.notify_one();
        };
        let (result, ()) = tokio::join!(
            run_unless_stopped(|| stop.load(Ordering::SeqCst), work),
            reader
        );
        assert!(result.is_none());
        assert!(!sent.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn work_is_dropped_in_the_step_during_which_a_stop_arrives() {
        // The step stands for the preparation of a provider request. The stop arrives
        // while it runs, and the work then waits, as a request waits for its connection.
        let stop = AtomicBool::new(false);
        let work = async {
            stop.store(true, Ordering::SeqCst);
            std::future::pending::<()>().await;
        };
        let guarded = run_unless_stopped(|| stop.load(Ordering::SeqCst), work);
        tokio::pin!(guarded);
        // One step is enough: no later check is needed to end the work.
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        assert_eq!(guarded.as_mut().poll(&mut context), Poll::Ready(None));
    }

    #[tokio::test]
    async fn work_runs_to_its_end_without_a_stop() {
        let result = run_unless_stopped(|| false, async {
            tokio::time::sleep(IN_FLIGHT_POLL_INTERVAL * 2).await;
            "done"
        })
        .await;
        assert_eq!(result, Some("done"));
    }
}
