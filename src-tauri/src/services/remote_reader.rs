//! Read-only web reader served to the user's Tailscale devices.
//!
//! The listener binds to this machine's Tailscale address only, so the reader is not
//! reachable from the local network. It exposes reading and chapter translation; it never
//! exposes settings or credentials.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::OnceLock;
use std::time::Duration;

use axum::extract::{Path, Request, State};
use axum::http::header::{
    HeaderValue, CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, HOST, REFERRER_POLICY,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex};
use tokio::task::JoinHandle;

use crate::commands::settings::set_setting;
use crate::db::get_pool;
use crate::parsers::canonical_source_url;
use crate::services::background_translation::{
    chapter_url_progress, is_chapter_url_in_flight, is_prefetch_enabled, redact_credentials,
    translate_chapter_in_background, wait_until_chapter_url_is_idle, BackgroundChapter,
    BackgroundProgress, BackgroundTranslationError, ChapterUse, StopMark,
};
use crate::services::novel_titles::{
    cached_novel_titles, translate_missing_novel_titles, NovelTitle,
};
use crate::services::reader_library::{
    list_library_chapters, list_library_novels, LibraryChapter, LibraryNovel,
};
use crate::services::watchlist::mark_episode_viewed;

pub const ENABLED_SETTING_KEY: &str = "remote_reader_enabled";
pub const PORT_SETTING_KEY: &str = "remote_reader_port";
pub const DEFAULT_PORT: u16 = 8791;
const UI_LANGUAGE_SETTING_KEY: &str = "ui_language";
const MIN_PORT: u16 = 1024;

/// Tailscale's own resolver address. It is only used to ask the routing table which
/// local address reaches the tailnet; no packet is sent.
const TAILSCALE_PROBE_ADDRESS: (Ipv4Addr, u16) = (Ipv4Addr::new(100, 100, 100, 100), 53);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
/// How often the listener is compared with the settings and the Tailscale address.
const SUPERVISE_INTERVAL: Duration = Duration::from_secs(30);
const TAILSCALE_NOT_FOUND: &str =
    "Tailscale 주소를 찾지 못했습니다. Tailscale이 연결되어 있는지 확인해 주세요.";

const INDEX_HTML: &str = include_str!("remote_reader_assets/index.html");
const READER_CSS: &str = include_str!("remote_reader_assets/reader.css");
const READER_JS: &str = include_str!("remote_reader_assets/reader.js");
const CONTENT_SECURITY_POLICY_VALUE: &str = "default-src 'none'; script-src 'self'; \
     style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; \
     frame-ancestors 'none'";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteReaderStatus {
    pub enabled: bool,
    pub port: u16,
    pub running: bool,
    pub url: Option<String>,
    pub error: Option<String>,
}

struct RunningServer {
    address: SocketAddr,
    shutdown: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct ServerSlot {
    running: Option<RunningServer>,
    last_error: Option<String>,
}

static SERVER: OnceLock<Mutex<ServerSlot>> = OnceLock::new();

fn server_slot() -> &'static Mutex<ServerSlot> {
    SERVER.get_or_init(|| Mutex::new(ServerSlot::default()))
}

/// Tailscale assigns node addresses from the 100.64.0.0/10 shared address space.
fn is_tailscale_ipv4(address: Ipv4Addr) -> bool {
    let [first, second, ..] = address.octets();
    first == 100 && (64..=127).contains(&second)
}

/// macOS names the Tailscale tunnel `utunN`; Linux and the BSDs name it `tailscaleN`.
/// Windows reports an adapter name the user can change, so the name is not checked there.
fn is_tunnel_interface_name(name: &str) -> bool {
    cfg!(windows) || name.starts_with("utun") || name.starts_with("tailscale")
}

/// Carrier-grade NAT uses the same address space as Tailscale. An address in that range
/// on Wi-Fi or Ethernet is therefore a local network address, and binding to it would
/// serve the reader to that network.
fn is_on_tunnel_interface(address: Ipv4Addr, interfaces: &[(String, IpAddr)]) -> bool {
    interfaces
        .iter()
        .any(|(name, ip)| *ip == IpAddr::V4(address) && is_tunnel_interface_name(name))
}

fn detect_tailscale_ipv4() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect(TAILSCALE_PROBE_ADDRESS).ok()?;
    let IpAddr::V4(address) = socket.local_addr().ok()?.ip() else {
        return None;
    };
    if !is_tailscale_ipv4(address) {
        return None;
    }
    let interfaces: Vec<(String, IpAddr)> = if_addrs::get_if_addrs()
        .ok()?
        .into_iter()
        .map(|interface| (interface.name.clone(), interface.ip()))
        .collect();
    is_on_tunnel_interface(address, &interfaces).then_some(address)
}

/// Accepts the Host values a tailnet device legitimately uses: the bound address, a
/// MagicDNS short name, or a full tailnet name. Any other name means the browser was
/// pointed here by a foreign DNS record (DNS rebinding), so the request is refused.
fn is_allowed_host(host: Option<&str>, bound_address: Ipv4Addr) -> bool {
    let Some(host) = host else {
        return false;
    };
    let name = match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => name,
        Some(_) => return false,
        None => host,
    }
    .to_ascii_lowercase();
    if let Ok(address) = name.parse::<Ipv4Addr>() {
        return address == bound_address;
    }
    let is_dns_name = !name.is_empty()
        && name.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
    is_dns_name
        && (!name.contains('.')
            || name.ends_with(".ts.net")
            || name.ends_with(".beta.tailscale.net"))
}

fn parse_port(value: Option<&str>) -> u16 {
    value
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port >= MIN_PORT)
        .unwrap_or(DEFAULT_PORT)
}

async fn read_config() -> Result<(bool, u16), String> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT key, value FROM settings WHERE key IN (?, ?)")
            .bind(ENABLED_SETTING_KEY)
            .bind(PORT_SETTING_KEY)
            .fetch_all(get_pool()?)
            .await
            .map_err(|error| error.to_string())?;
    let value = |key: &str| {
        rows.iter()
            .find(|(row_key, _)| row_key == key)
            .map(|(_, value)| value.as_str())
    };
    Ok((
        value(ENABLED_SETTING_KEY) == Some("true"),
        parse_port(value(PORT_SETTING_KEY)),
    ))
}

#[derive(Clone, Copy)]
struct ReaderState {
    bound_address: Ipv4Addr,
}

/// An error answer for another device. It carries fixed text only: the internal error
/// strings can hold request URLs, provider responses, and file paths.
struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
}

impl ApiError {
    /// Logs the detail on this machine and answers with a fixed message.
    fn internal(context: &str, detail: impl fmt::Display) -> Self {
        log::warn!(
            "Remote reader {context} failed: {}",
            redact_credentials(&detail.to_string())
        );
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal",
            message: "요청을 처리하지 못했습니다.",
        }
    }
}

impl From<BackgroundTranslationError> for ApiError {
    fn from(error: BackgroundTranslationError) -> Self {
        use BackgroundTranslationError as Error;
        let status = match &error {
            Error::UnsupportedUrl => StatusCode::BAD_REQUEST,
            Error::Busy => StatusCode::TOO_MANY_REQUESTS,
            Error::Cancelled => StatusCode::CONFLICT,
            Error::TimedOut => StatusCode::GATEWAY_TIMEOUT,
            Error::Source(_) | Error::Translation(_) => StatusCode::BAD_GATEWAY,
            Error::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        if status != StatusCode::BAD_REQUEST {
            // `Display` redacts credentials.
            log::warn!("Remote reader chapter request failed: {error}");
        }
        Self {
            status,
            code: error.code(),
            message: error.public_message(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({ "code": self.code, "error": self.message })),
        )
            .into_response()
    }
}

#[derive(Debug, Deserialize)]
struct ChapterRequest {
    url: String,
}

/// The URL to fetch for a request. Everything after this point uses the returned URL.
fn source_url(requested: &str) -> Result<String, ApiError> {
    canonical_source_url(requested).ok_or_else(|| BackgroundTranslationError::UnsupportedUrl.into())
}

async fn guard_and_harden(
    State(state): State<ReaderState>,
    request: Request,
    next: Next,
) -> Response {
    let host = request
        .headers()
        .get(HOST)
        .and_then(|value| value.to_str().ok());
    if !is_allowed_host(host, state.bound_address) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CONTENT_SECURITY_POLICY_VALUE),
    );
    response
}

fn asset(content_type: &'static str, body: &'static str) -> Response {
    (
        [(CONTENT_TYPE, HeaderValue::from_static(content_type))],
        body,
    )
        .into_response()
}

async fn index() -> Response {
    asset("text/html; charset=utf-8", INDEX_HTML)
}

async fn stylesheet() -> Response {
    asset("text/css; charset=utf-8", READER_CSS)
}

async fn script() -> Response {
    asset("text/javascript; charset=utf-8", READER_JS)
}

/// The reader follows the desktop app's UI language instead of guessing from the browser.
async fn config() -> Result<Json<serde_json::Value>, ApiError> {
    let language: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(UI_LANGUAGE_SETTING_KEY)
        .fetch_optional(get_pool().map_err(|error| ApiError::internal("config", error))?)
        .await
        .map_err(|error| ApiError::internal("config", error))?;
    let language = if language.as_deref() == Some("en") {
        "en"
    } else {
        "ko"
    };
    Ok(Json(serde_json::json!({ "language": language })))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryEntry {
    #[serde(flatten)]
    novel: LibraryNovel,
    /// Absent until the title is translated; see `translate_library_titles`.
    translated_title: Option<String>,
}

fn novel_titles(novels: &[LibraryNovel]) -> Vec<NovelTitle> {
    novels
        .iter()
        .map(|novel| NovelTitle {
            site: novel.site.clone(),
            novel_id: novel.novel_id.clone(),
            title: novel.title.clone(),
        })
        .collect()
}

async fn library() -> Result<Json<Vec<LibraryEntry>>, ApiError> {
    let novels = list_library_novels()
        .await
        .map_err(|error| ApiError::internal("library", error))?;
    let translated_titles = cached_novel_titles(novel_titles(&novels)).await;
    Ok(Json(
        novels
            .into_iter()
            .zip(translated_titles)
            .map(|(novel, translated_title)| LibraryEntry {
                novel,
                translated_title,
            })
            .collect(),
    ))
}

/// Starts the translation of the work titles that are not translated yet, and answers
/// with their number. The JSON body carries nothing. It is required because a form on
/// a page of another site cannot send that content type, and this route spends
/// provider usage.
async fn translate_library_titles(
    Json(_): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let novels = list_library_novels()
        .await
        .map_err(|error| ApiError::internal("library", error))?;
    let missing = translate_missing_novel_titles(novel_titles(&novels)).await;
    Ok(Json(serde_json::json!({ "missing": missing })))
}

async fn chapters(
    Path((site, novel_id)): Path<(String, String)>,
) -> Result<Json<Vec<LibraryChapter>>, ApiError> {
    list_library_chapters(&site, &novel_id)
        .await
        .map(Json)
        .map_err(|error| ApiError::internal("chapter list", error))
}

async fn open_chapter(
    Json(request): Json<ChapterRequest>,
) -> Result<Json<BackgroundChapter>, ApiError> {
    let url = source_url(&request.url)?;
    // Taken before the wait: a Stop that ends the job this request waits for must end
    // this request too, or it would translate the stopped chapter again.
    let requested = StopMark::now();
    // This wait is dropped with the connection. A reader that reloads a slow chapter
    // therefore leaves one job behind, not one per reload.
    wait_until_chapter_url_is_idle(&url).await;
    // Spawned so that a phone dropping the connection does not cancel a translation
    // whose provider request is already running.
    let chapter = tokio::spawn(async move {
        translate_chapter_in_background(&url, ChapterUse::Show, requested).await
    })
    .await
    .map_err(|error| ApiError::internal("chapter task", error))??;
    if let Err(error) =
        mark_episode_viewed(&chapter.site, &chapter.novel_id, chapter.chapter_number).await
    {
        log::warn!("Remote reader could not mark the episode as viewed: {error}");
    }
    Ok(Json(chapter))
}

#[derive(Debug, Deserialize)]
struct ProgressRequest {
    url: String,
    /// How many translated entries the page already shows. With it, the answer carries
    /// the chapter when more are translated, so a page that only shows the percentage
    /// does not download the text every time.
    have: Option<usize>,
}

#[derive(Debug, Serialize)]
struct ProgressAnswer {
    state: &'static str,
    translated: usize,
    total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    chapter: Option<BackgroundChapter>,
}

/// Where the translation started by `open_chapter` or `prefetch_chapter` stands. It
/// starts no work, so a page can ask often.
async fn chapter_progress(
    Json(request): Json<ProgressRequest>,
) -> Result<Json<ProgressAnswer>, ApiError> {
    let url = source_url(&request.url)?;
    let answer = |state, translated, total, chapter| ProgressAnswer {
        state,
        translated,
        total,
        chapter,
    };
    Ok(Json(match chapter_url_progress(&url) {
        BackgroundProgress::Idle => answer("idle", 0, 0, None),
        BackgroundProgress::Preparing => answer("preparing", 0, 0, None),
        BackgroundProgress::Translating(progress) => {
            let chapter = request
                .have
                .is_some_and(|have| progress.translated > have)
                .then(|| progress.chapter.clone());
            answer("translating", progress.translated, progress.total, chapter)
        }
    }))
}

async fn prefetch_chapter(
    Json(request): Json<ChapterRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let url = source_url(&request.url)?;
    let enabled = is_prefetch_enabled()
        .await
        .map_err(|error| ApiError::internal("prefetch setting", error))?;
    // A reader that reloads the same chapter must not queue the same work again.
    if !enabled || is_chapter_url_in_flight(&url) {
        return Ok((
            StatusCode::OK,
            Json(serde_json::json!({ "started": false })),
        ));
    }
    let requested = StopMark::now();
    tokio::spawn(async move {
        if let Err(error) = translate_chapter_in_background(&url, ChapterUse::Show, requested).await
        {
            log::warn!("Remote reader prefetch failed: {error}");
        }
    });
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({ "started": true })),
    ))
}

fn router(state: ReaderState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/reader.css", get(stylesheet))
        .route("/reader.js", get(script))
        .route("/api/config", get(config))
        .route("/api/library", get(library))
        .route("/api/library/titles", post(translate_library_titles))
        .route("/api/novels/{site}/{novel_id}/chapters", get(chapters))
        .route("/api/chapter", post(open_chapter))
        .route("/api/chapter/progress", post(chapter_progress))
        .route("/api/prefetch", post(prefetch_chapter))
        .layer(middleware::from_fn_with_state(state, guard_and_harden))
}

async fn stop(slot: &mut ServerSlot) {
    let Some(server) = slot.running.take() else {
        return;
    };
    let _ = server.shutdown.send(());
    let mut task = server.task;
    // Graceful shutdown closes the listener at once but then waits for open connections,
    // and a chapter request can run for minutes. Stop waiting after the grace period;
    // a request that is already running still finishes on its own connection task.
    if tokio::time::timeout(SHUTDOWN_GRACE, &mut task)
        .await
        .is_err()
    {
        task.abort();
        let _ = task.await;
    }
}

async fn start(slot: &mut ServerSlot, bound_address: Ipv4Addr, port: u16) -> Result<(), String> {
    let listener = TcpListener::bind((bound_address, port))
        .await
        .map_err(|error| format!("{bound_address}:{port} 포트를 열지 못했습니다: {error}"))?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let (shutdown, shutdown_signal) = oneshot::channel::<()>();
    let app = router(ReaderState { bound_address });
    let task = tokio::spawn(async move {
        let served = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_signal.await;
            })
            .await;
        if let Err(error) = served {
            log::error!("Remote reader stopped: {error}");
        }
    });
    slot.running = Some(RunningServer {
        address,
        shutdown,
        task,
    });
    Ok(())
}

/// What `reconcile` has to do so that the listener matches the settings.
#[derive(Debug, PartialEq, Eq)]
enum ListenerPlan {
    Keep,
    Stop,
    Start(Ipv4Addr),
    /// The reader is enabled but this machine has no Tailscale address right now.
    StopWithoutAddress,
}

fn plan_listener(
    enabled: bool,
    port: u16,
    tailscale_address: Option<Ipv4Addr>,
    listening_on: Option<SocketAddr>,
) -> ListenerPlan {
    match (enabled, tailscale_address) {
        (false, _) => ListenerPlan::Stop,
        (true, None) => ListenerPlan::StopWithoutAddress,
        (true, Some(address)) if listening_on == Some(SocketAddr::from((address, port))) => {
            ListenerPlan::Keep
        }
        (true, Some(address)) => ListenerPlan::Start(address),
    }
}

fn status_of(slot: &ServerSlot, enabled: bool, port: u16) -> RemoteReaderStatus {
    let running = slot
        .running
        .as_ref()
        .filter(|server| !server.task.is_finished());
    RemoteReaderStatus {
        enabled,
        port,
        running: running.is_some(),
        url: running.map(|server| format!("http://{}", server.address)),
        error: slot.last_error.clone(),
    }
}

/// Makes the listener match the saved settings and the current Tailscale address.
///
/// The settings are read while the listener slot is locked, so concurrent callers each
/// act on the latest saved values and the last one leaves the listener consistent with
/// the database. A listener that fails to start is reported in the returned status.
pub async fn reconcile() -> Result<RemoteReaderStatus, String> {
    let mut slot = server_slot().lock().await;
    let (enabled, port) = read_config().await?;
    let listening_on = slot
        .running
        .as_ref()
        .filter(|server| !server.task.is_finished())
        .map(|server| server.address);
    let plan = plan_listener(enabled, port, detect_tailscale_ipv4(), listening_on);
    if plan == ListenerPlan::Keep {
        return Ok(status_of(&slot, enabled, port));
    }

    stop(&mut slot).await;
    let error = match plan {
        ListenerPlan::Keep | ListenerPlan::Stop => None,
        ListenerPlan::StopWithoutAddress => Some(TAILSCALE_NOT_FOUND.to_string()),
        ListenerPlan::Start(address) => start(&mut slot, address, port).await.err(),
    };
    // The supervisor repeats this every interval; log a failure only when it changes.
    if let Some(error) = error
        .as_ref()
        .filter(|error| slot.last_error.as_ref() != Some(*error))
    {
        log::warn!("Remote reader did not start: {error}");
    }
    slot.last_error = error;
    Ok(status_of(&slot, enabled, port))
}

/// Runs for the life of the app. It starts the reader when the user left it enabled, and
/// later follows changes it is not told about: Tailscale connecting after the app
/// started, a changed tailnet address, or a listener that ended.
pub async fn supervise() {
    loop {
        if let Err(error) = reconcile().await {
            log::warn!("Remote reader settings could not be read: {error}");
        }
        tokio::time::sleep(SUPERVISE_INTERVAL).await;
    }
}

/// Saves the reader settings and starts, restarts, or stops the listener to match.
pub async fn configure(enabled: bool, port: u16) -> Result<RemoteReaderStatus, String> {
    if port < MIN_PORT {
        return Err(format!("포트는 {MIN_PORT} 이상이어야 합니다."));
    }
    set_setting(ENABLED_SETTING_KEY.to_string(), enabled.to_string()).await?;
    set_setting(PORT_SETTING_KEY.to_string(), port.to_string()).await?;
    reconcile().await
}

pub async fn status() -> Result<RemoteReaderStatus, String> {
    let (enabled, port) = read_config().await?;
    let slot = server_slot().lock().await;
    Ok(status_of(&slot, enabled, port))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;

    const BOUND: Ipv4Addr = Ipv4Addr::new(100, 80, 120, 50);

    #[test]
    fn only_the_tailscale_address_range_is_accepted_for_binding() {
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 64, 0, 0)));
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 127, 255, 255)));
        // Binding to any of these would expose the reader outside the tailnet.
        for address in [
            Ipv4Addr::new(100, 63, 255, 255),
            Ipv4Addr::new(100, 128, 0, 0),
            Ipv4Addr::new(192, 168, 0, 10),
            Ipv4Addr::new(10, 0, 0, 5),
            Ipv4Addr::new(127, 0, 0, 1),
            Ipv4Addr::UNSPECIFIED,
        ] {
            assert!(!is_tailscale_ipv4(address), "must reject {address}");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn an_address_in_range_is_used_only_on_a_tunnel_interface() {
        let on = |name: &str, ip: [u8; 4]| (name.to_string(), IpAddr::V4(Ipv4Addr::from(ip)));
        assert!(is_on_tunnel_interface(
            BOUND,
            &[
                on("en0", [192, 168, 0, 4]),
                on("utun11", [100, 80, 120, 50])
            ]
        ));
        assert!(is_on_tunnel_interface(
            BOUND,
            &[on("tailscale0", [100, 80, 120, 50])]
        ));
        // Carrier-grade NAT hands out the same range on an ordinary interface.
        assert!(!is_on_tunnel_interface(
            BOUND,
            &[on("en0", [100, 80, 120, 50])]
        ));
        assert!(!is_on_tunnel_interface(
            BOUND,
            &[on("pdp_ip0", [100, 80, 120, 50])]
        ));
        // A tunnel exists, but the address belongs to another interface.
        assert!(!is_on_tunnel_interface(
            BOUND,
            &[on("utun3", [100, 64, 0, 9]), on("en0", [100, 80, 120, 50])]
        ));
        assert!(!is_on_tunnel_interface(BOUND, &[]));
    }

    #[test]
    fn the_listener_plan_follows_the_settings_and_the_tailscale_address() {
        let listening = Some(SocketAddr::from((BOUND, 8791)));
        assert_eq!(
            plan_listener(true, 8791, Some(BOUND), listening),
            ListenerPlan::Keep
        );
        assert_eq!(
            plan_listener(true, 8791, Some(BOUND), None),
            ListenerPlan::Start(BOUND)
        );
        // "Reset all" deletes the settings while the listener is still up.
        assert_eq!(
            plan_listener(false, 8791, Some(BOUND), listening),
            ListenerPlan::Stop
        );
        // A changed port or tailnet address needs a new listener.
        assert_eq!(
            plan_listener(true, 9000, Some(BOUND), listening),
            ListenerPlan::Start(BOUND)
        );
        let moved = Ipv4Addr::new(100, 64, 0, 9);
        assert_eq!(
            plan_listener(true, 8791, Some(moved), listening),
            ListenerPlan::Start(moved)
        );
        // Tailscale went away: the old address must not stay served.
        assert_eq!(
            plan_listener(true, 8791, None, listening),
            ListenerPlan::StopWithoutAddress
        );
        assert_eq!(
            plan_listener(true, 8791, None, None),
            ListenerPlan::StopWithoutAddress
        );
    }

    #[tokio::test]
    async fn error_answers_carry_no_internal_detail() {
        let secret = "error sending request for url (https://host/v1/m:generateContent?key=AIzaSyA-secret-value-1234567890) at /Users/someone/novels.db";
        let responses = [
            ApiError::from(BackgroundTranslationError::Translation(secret.to_string())),
            ApiError::from(BackgroundTranslationError::Source(secret.to_string())),
            ApiError::from(BackgroundTranslationError::Storage(secret.to_string())),
            ApiError::internal("library", secret),
        ];
        for error in responses {
            let response = error.into_response();
            assert!(response.status().is_server_error());
            let body = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .expect("body");
            let body = String::from_utf8(body.to_vec()).expect("utf-8 body");
            for leaked in ["secret", "host", "Users", "novels.db", "key="] {
                assert!(!body.contains(leaked), "{body}");
            }
            assert!(body.contains("\"code\""), "{body}");
        }
    }

    #[test]
    fn hosts_a_tailnet_device_uses_are_allowed() {
        for host in [
            "100.80.120.50:8791",
            "100.80.120.50",
            "my-macbook:8791",
            "my-macbook.tail1234.ts.net:8791",
            "My-MacBook.Tail1234.TS.NET:8791",
        ] {
            assert!(is_allowed_host(Some(host), BOUND), "must allow {host}");
        }
    }

    #[test]
    fn hosts_that_indicate_dns_rebinding_are_refused() {
        for host in [
            "evil.example.com:8791",
            "evil.example.com",
            "ts.net.evil.example:8791",
            "my-macbook.ts.net.evil.example",
            // Another address, even a tailnet one, is not this listener.
            "100.64.0.9:8791",
            "8.8.8.8",
            "[::1]:8791",
            "my_macbook:8791",
            "my-macbook:",
            "my-macbook:87a1",
            ".ts.net",
            "",
        ] {
            assert!(!is_allowed_host(Some(host), BOUND), "must refuse {host}");
        }
        assert!(!is_allowed_host(None, BOUND));
    }

    #[test]
    fn unusable_port_settings_fall_back_to_the_default() {
        assert_eq!(parse_port(Some("9000")), 9000);
        assert_eq!(parse_port(Some(" 9000 ")), 9000);
        for value in [
            None,
            Some(""),
            Some("abc"),
            Some("80"),
            Some("70000"),
            Some("-1"),
        ] {
            assert_eq!(parse_port(value), DEFAULT_PORT, "value {value:?}");
        }
    }

    async fn send(host: &str, method: &str, path: &str, body: Option<&str>) -> Response {
        let mut request = axum::http::Request::builder()
            .method(method)
            .uri(path)
            .header(HOST, host);
        if body.is_some() {
            request = request.header(CONTENT_TYPE, "application/json");
        }
        router(ReaderState {
            bound_address: BOUND,
        })
        .oneshot(
            request
                .body(body.map_or_else(Body::empty, |body| Body::from(body.to_string())))
                .expect("request"),
        )
        .await
        .expect("response")
    }

    #[tokio::test]
    async fn every_route_refuses_a_foreign_host() {
        for (method, path, body) in [
            ("GET", "/", None),
            ("GET", "/reader.js", None),
            ("GET", "/api/config", None),
            ("GET", "/api/library", None),
            ("POST", "/api/library/titles", Some("{}")),
            ("GET", "/api/novels/syosetu/n1/chapters", None),
            (
                "POST",
                "/api/chapter",
                Some(r#"{"url":"https://ncode.syosetu.com/n1234ab/1/"}"#),
            ),
            (
                "POST",
                "/api/chapter/progress",
                Some(r#"{"url":"https://ncode.syosetu.com/n1234ab/1/"}"#),
            ),
            (
                "POST",
                "/api/prefetch",
                Some(r#"{"url":"https://ncode.syosetu.com/n1234ab/1/"}"#),
            ),
        ] {
            let response = send("evil.example.com:8791", method, path, body).await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method} {path}");
        }
    }

    #[tokio::test]
    async fn the_page_is_served_with_a_policy_that_blocks_inline_and_foreign_content() {
        let response = send("100.80.120.50:8791", "GET", "/", None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let policy = response
            .headers()
            .get(CONTENT_SECURITY_POLICY)
            .and_then(|value| value.to_str().ok())
            .expect("content security policy");
        assert!(policy.contains("default-src 'none'"));
        assert!(!policy.contains("unsafe-inline"));
        assert_eq!(
            response
                .headers()
                .get(X_CONTENT_TYPE_OPTIONS)
                .expect("nosniff"),
            "nosniff"
        );
    }

    #[tokio::test]
    async fn chapter_routes_refuse_urls_outside_the_supported_sites() {
        // These must be refused before any fetch, or the reader becomes a request proxy.
        for path in ["/api/chapter", "/api/chapter/progress", "/api/prefetch"] {
            for url in [
                "http://127.0.0.1:8080/?next=https://ncode.syosetu.com/n1234ab/5/",
                "https://ncode.syosetu.com@evil.example/n1234ab/5/",
                "file:///etc/passwd",
                "https://kakuyomu.jp/?x=https://ncode.syosetu.com/n1234ab/5/",
            ] {
                let body = serde_json::json!({ "url": url }).to_string();
                let response = send("100.80.120.50:8791", "POST", path, Some(&body)).await;
                assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path} {url}");
            }
        }
    }
}
