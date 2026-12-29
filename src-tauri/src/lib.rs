//! Tauri v2 应用壳：注册命令、创建主窗口、托管核心状态。
//!
//! 便携模式（可执行文件同级存在 `portable.flag`）下会把 WebView2 用户数据目录
//! 固定到 `<exe_dir>/data/webview2`，实现真正的绿色版；标准安装模式沿用系统默认。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use subtitle_core::fonts::{list_app_fonts, read_font_bytes, FontSource, ServerFontCatalog};
use subtitle_core::llm::{LlmClient, LlmError, LlmRequest, LlmResponse};
use subtitle_core::mcp::{
    McpConfig, McpContext, McpManager, McpStatusCallback, McpStatusDto, McpTokenDto,
    NetworkInterfaceDto,
};
use subtitle_core::media::{MediaCapabilities, MediaServer};
use subtitle_core::paths::{AppPaths, AppPathsInput};
use subtitle_core::pgs::{
    CreatePgsJobRequest, PgsApiError, PgsCancelResult, PgsCapabilities, PgsFontCheckResult,
    PgsJobManager, PgsJobSnapshot, SupReadResult,
};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

mod media_ipc;

use media_ipc::{
    PrepareVideoPlaybackRequest, PrepareVideoPlaybackResponse, StopVideoPlaybackRequest,
};

const EARLY_CANCEL_TTL: Duration = Duration::from_secs(30);
const EARLY_CANCEL_MAX: usize = 256;

pub struct ActiveCancelEntry {
    token: u64,
    tx: Option<oneshot::Sender<()>>,
}

pub struct LlmCancelRegistry {
    next_token: u64,
    active: HashMap<String, ActiveCancelEntry>,
    /// 提前到达（尚未 register）的取消标记 -> 到达时刻。
    early_cancels: HashMap<String, Instant>,
}

impl LlmCancelRegistry {
    fn new() -> Self {
        Self {
            next_token: 0,
            active: HashMap::new(),
            early_cancels: HashMap::new(),
        }
    }

    fn cleanup_expired(&mut self, now: Instant) {
        self.early_cancels
            .retain(|_, arrived| now.saturating_duration_since(*arrived) < EARLY_CANCEL_TTL);
    }

    fn record_early_cancel(&mut self, request_id: String, now: Instant) {
        self.cleanup_expired(now);
        if !self.early_cancels.contains_key(&request_id)
            && self.early_cancels.len() >= EARLY_CANCEL_MAX
        {
            if let Some(oldest) = self
                .early_cancels
                .iter()
                .min_by_key(|(_, arrived)| **arrived)
                .map(|(id, _)| id.clone())
            {
                self.early_cancels.remove(&oldest);
            }
        }
        self.early_cancels.insert(request_id, now);
    }

    /// 登记在途请求；提前取消优先于重复检查。
    fn register(
        &mut self,
        request_id: &str,
        now: Instant,
    ) -> Result<(u64, oneshot::Receiver<()>), RegisterRejection> {
        self.cleanup_expired(now);
        if self.early_cancels.remove(request_id).is_some() {
            return Err(RegisterRejection::AlreadyCancelled);
        }
        if self.active.contains_key(request_id) {
            return Err(RegisterRejection::Duplicate);
        }
        self.next_token = self.next_token.wrapping_add(1).max(1);
        let token = self.next_token;
        let (tx, rx) = oneshot::channel();
        self.active.insert(
            request_id.to_string(),
            ActiveCancelEntry {
                token,
                tx: Some(tx),
            },
        );
        Ok((token, rx))
    }

    /// 取消请求：命中在途条目则发送取消信号（重复调用幂等返回 `true`），
    /// 条目与 token 保留到 guard drop 才释放；未命中则记录提前取消标记并返回 `true`，
    /// 确保 `cancel -> register` 不丢失。
    fn cancel(&mut self, request_id: &str, now: Instant) -> bool {
        self.cleanup_expired(now);
        if let Some(entry) = self.active.get_mut(request_id) {
            if let Some(tx) = entry.tx.take() {
                let _ = tx.send(());
            }
            return true;
        }
        self.record_early_cancel(request_id.to_string(), now);
        true
    }

    fn remove_if_token(&mut self, request_id: &str, token: u64) {
        if self
            .active
            .get(request_id)
            .is_some_and(|entry| entry.token == token)
        {
            self.active.remove(request_id);
        }
    }

    #[cfg(test)]
    fn active_len(&self) -> usize {
        self.active.len()
    }

    #[cfg(test)]
    fn early_cancel_len(&self) -> usize {
        self.early_cancels.len()
    }
}

pub type LlmCancelMap = Arc<Mutex<LlmCancelRegistry>>;

pub struct AppState {
    pub paths: AppPaths,
    pub pgs: Arc<PgsJobManager>,
    pub llm: LlmClient,
    pub llm_cancels: LlmCancelMap,
    pub mcp: Arc<McpManager>,
    pub media_server: Arc<tokio::sync::OnceCell<MediaServer>>,
    pub playback_session: Arc<Mutex<media_ipc::PlaybackSessionState>>,
    shutdown_once: OnceLock<()>,
}

enum RegisterRejection {
    AlreadyCancelled,
    Duplicate,
}

enum RegisterOutcome {
    Registered(LlmCancelGuard, oneshot::Receiver<()>),
    AlreadyCancelled,
    Duplicate,
}

/// RAII 清理：无论请求正常返回、出错还是被取消，都从取消表移除 `request_id`。
/// 仅在 token 匹配时移除，避免旧 guard 误删同 ID 的新注册。
struct LlmCancelGuard {
    cancels: LlmCancelMap,
    request_id: String,
    token: u64,
}

impl Drop for LlmCancelGuard {
    fn drop(&mut self) {
        let mut cancels = self
            .cancels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cancels.remove_if_token(&self.request_id, self.token);
    }
}

fn register_cancel(cancels: &LlmCancelMap, request_id: String, now: Instant) -> RegisterOutcome {
    let mut registry = cancels
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match registry.register(&request_id, now) {
        Ok((token, rx)) => RegisterOutcome::Registered(
            LlmCancelGuard {
                cancels: Arc::clone(cancels),
                request_id,
                token,
            },
            rx,
        ),
        Err(RegisterRejection::AlreadyCancelled) => RegisterOutcome::AlreadyCancelled,
        Err(RegisterRejection::Duplicate) => RegisterOutcome::Duplicate,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub product_name: String,
    pub version: String,
    pub portable: bool,
    pub data_dir: String,
    pub custom_fonts_dir: String,
    pub builtin_fonts_dir: String,
    pub pgs_tmp_dir: String,
    pub webview_data_dir: Option<String>,
}

#[tauri::command]
fn app_info(app: tauri::AppHandle, state: State<'_, AppState>) -> AppInfo {
    let paths = &state.paths;
    AppInfo {
        product_name: "字幕大师".to_string(),
        version: app.package_info().version.to_string(),
        portable: paths.portable,
        data_dir: display(&paths.data_dir),
        custom_fonts_dir: display(&paths.custom_fonts_dir),
        builtin_fonts_dir: display(&paths.builtin_fonts_dir),
        pgs_tmp_dir: display(&paths.pgs_tmp_dir),
        webview_data_dir: paths.webview_data_dir.as_ref().map(|path| display(path)),
    }
}

#[tauri::command]
fn open_custom_fonts_dir(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.paths.custom_fonts_dir.clone();
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    app.opener()
        .open_path(display(&dir), None::<&str>)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_fonts(state: State<'_, AppState>) -> Result<ServerFontCatalog, String> {
    let paths = state.paths.clone();
    tauri::async_runtime::spawn_blocking(move || list_app_fonts(&paths))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn read_font_file(
    state: State<'_, AppState>,
    source: String,
    file: String,
) -> Result<tauri::ipc::Response, subtitle_core::FontFileError> {
    let source = FontSource::parse(&source).ok_or_else(|| subtitle_core::FontFileError {
        status: 400,
        code: "INVALID_SOURCE".to_string(),
        message: "source 必须为 builtin 或 custom".to_string(),
    })?;
    let paths = state.paths.clone();
    let bytes =
        tauri::async_runtime::spawn_blocking(move || read_font_bytes(&paths, source, &file))
            .await
            .map_err(|error| subtitle_core::FontFileError {
                status: 500,
                code: "FONT_READ_FAILED".to_string(),
                message: error.to_string(),
            })??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn llm_request(
    state: State<'_, AppState>,
    request: LlmRequest,
    request_id: Option<String>,
) -> Result<LlmResponse, LlmError> {
    let Some(request_id) = request_id.filter(|id| !id.trim().is_empty()) else {
        return state.llm.request(request).await;
    };

    let (_guard, mut cancel_rx) =
        match register_cancel(&state.llm_cancels, request_id, Instant::now()) {
            RegisterOutcome::Registered(guard, rx) => (guard, rx),
            RegisterOutcome::AlreadyCancelled => {
                return Err(LlmError::new(499, "ABORTED", "请求已取消"));
            }
            RegisterOutcome::Duplicate => {
                return Err(LlmError::new(409, "DUPLICATE_REQUEST_ID", "重复的请求 ID"));
            }
        };

    let request_fut = state.llm.request(request);
    tokio::pin!(request_fut);

    tokio::select! {
        biased;
        cancel = &mut cancel_rx => match cancel {
            Ok(()) => Err(LlmError::new(499, "ABORTED", "请求已取消")),
            Err(_) => {
                // 发送端意外关闭不应被误判为显式取消；继续等待上游结果。
                request_fut.await
            }
        },
        result = &mut request_fut => result,
    }
}

#[tauri::command]
fn llm_cancel(state: State<'_, AppState>, request_id: String) -> bool {
    let mut registry = state
        .llm_cancels
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    registry.cancel(&request_id, Instant::now())
}

#[tauri::command]
fn llm_get_proxy_settings(state: State<'_, AppState>) -> subtitle_core::llm::LlmProxySettingsView {
    state.llm.proxy_settings_view()
}

#[tauri::command]
async fn llm_update_proxy_settings(
    state: State<'_, AppState>,
    patch: subtitle_core::llm::LlmProxySettingsUpdate,
) -> Result<subtitle_core::llm::LlmProxySettingsView, String> {
    state.llm.update_proxy_settings_intent(patch).await
}

#[tauri::command]
async fn pgs_capabilities(state: State<'_, AppState>) -> Result<PgsCapabilities, PgsApiError> {
    Ok(state.pgs.capabilities().await)
}

#[tauri::command]
async fn pgs_check_fonts(
    state: State<'_, AppState>,
    ass_content: String,
) -> Result<PgsFontCheckResult, PgsApiError> {
    state.pgs.check_fonts(&ass_content).await
}

#[tauri::command]
async fn pgs_create_job(
    state: State<'_, AppState>,
    request: CreatePgsJobRequest,
) -> Result<PgsJobSnapshot, PgsApiError> {
    state.pgs.create_job_from_request(request).await
}

#[tauri::command]
fn pgs_get_job(state: State<'_, AppState>, id: String) -> Result<PgsJobSnapshot, PgsApiError> {
    state
        .pgs
        .get_job(&id)
        .ok_or_else(|| PgsApiError::not_found("任务不存在或已过期"))
}

#[tauri::command]
fn pgs_cancel_job(state: State<'_, AppState>, id: String) -> Result<PgsJobSnapshot, PgsApiError> {
    match state.pgs.cancel_job(&id) {
        PgsCancelResult::Ok(snapshot) => Ok(snapshot),
        PgsCancelResult::Terminal(snapshot) => Err(PgsApiError {
            status: 409,
            code: None,
            message: "任务已结束，无法取消".to_string(),
            job: Some(Box::new(snapshot)),
        }),
        PgsCancelResult::NotFound => Err(PgsApiError::not_found("任务不存在或已过期")),
    }
}

#[tauri::command]
fn pgs_read_job_sup(
    state: State<'_, AppState>,
    id: String,
) -> Result<tauri::ipc::Response, PgsApiError> {
    match state.pgs.read_job_sup(&id) {
        SupReadResult::Ok { bytes, .. } => Ok(tauri::ipc::Response::new(bytes)),
        SupReadResult::NotFound => Err(PgsApiError::not_found("任务不存在或已过期")),
        SupReadResult::Expired(_) => Err(PgsApiError::with_code(
            410,
            "ARTIFACT_EXPIRED",
            "产物文件已超过保留时间被自动清理，请重新渲染",
        )),
        SupReadResult::NotReady(_) => {
            Err(PgsApiError::with_code(409, "JOB_NOT_READY", "任务尚未完成"))
        }
    }
}

#[tauri::command]
fn pgs_save_job_sup(
    state: State<'_, AppState>,
    id: String,
    dest_path: String,
) -> Result<u64, PgsApiError> {
    state.pgs.save_job_sup(&id, &PathBuf::from(dest_path))
}

#[tauri::command]
fn get_mcp_status(state: State<'_, AppState>) -> McpStatusDto {
    state.mcp.get_status()
}

#[tauri::command]
async fn apply_mcp_config(
    state: State<'_, AppState>,
    config: McpConfig,
) -> Result<McpStatusDto, String> {
    let mcp = Arc::clone(&state.mcp);
    mcp.apply_config(config).await
}

#[tauri::command]
fn get_mcp_token(state: State<'_, AppState>) -> Result<McpTokenDto, String> {
    state.mcp.get_token()
}

#[tauri::command]
async fn rotate_mcp_token(state: State<'_, AppState>) -> Result<McpTokenDto, String> {
    let mcp = Arc::clone(&state.mcp);
    mcp.rotate_token().await
}

#[tauri::command]
fn list_network_interfaces() -> Result<Vec<NetworkInterfaceDto>, String> {
    subtitle_core::mcp::list_network_interfaces()
}

#[tauri::command]
async fn prepare_video_playback(
    state: State<'_, AppState>,
    req: PrepareVideoPlaybackRequest,
) -> Result<PrepareVideoPlaybackResponse, media_ipc::MediaApiError> {
    media_ipc::prepare_video_playback(&state.media_server, &state.playback_session, req).await
}

#[tauri::command]
fn stop_video_playback(
    state: State<'_, AppState>,
    req: Option<StopVideoPlaybackRequest>,
) -> Result<(), media_ipc::MediaApiError> {
    media_ipc::stop_video_playback(&state.media_server, &state.playback_session, req)
}

#[tauri::command]
fn media_probe_capabilities() -> MediaCapabilities {
    media_ipc::media_probe_capabilities()
}

fn format_window_title(version: &str) -> String {
    format!("字幕大师 v{version}")
}

fn display(path: &std::path::Path) -> String {
    path.to_string_lossy().to_string()
}

fn resolve_app_paths(app: &tauri::App) -> Result<AppPaths, Box<dyn std::error::Error>> {
    let exe_dir = std::env::current_exe()?
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let os_data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| exe_dir.join("data"));
    let resource_dir = app.path().resource_dir().ok();
    let dev_project_root = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".."));

    Ok(AppPaths::resolve(AppPathsInput {
        exe_dir,
        os_data_dir,
        resource_dir,
        dev_project_root,
    }))
}

/// 应用退出统一协调：先用 `OnceLock` 保证重复退出事件共享同一次清理且幂等。
///
/// 严格顺序：① 封住 MCP 并等待停服排空（阻止迟到启动/设置更新与新 PGS 提交），
/// ② 若媒体服务已启动则优雅停服并等待在途连接退出，
/// ③ 最后取消 PGS 任务并清理临时目录，避免退出过程中被迟到的 MCP 请求重建。
fn shutdown_app_services(state: &AppState) {
    state.shutdown_once.get_or_init(|| {
        media_ipc::mark_shutting_down(&state.playback_session);
        tauri::async_runtime::block_on(async {
            state.mcp.shutdown_for_app_exit().await;
            if let Some(server) = state.media_server.get() {
                server.shutdown_and_wait(Duration::from_secs(3)).await;
            }
            state.pgs.shutdown_cleanup();
        });
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let paths = resolve_app_paths(app)?;
            paths.ensure_runtime_dirs()?;
            let exe_dir = std::env::current_exe()?
                .parent()
                .map(std::path::Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from("."));
            let pgs = Arc::new(PgsJobManager::for_app(paths.clone(), exe_dir));
            let llm_timeout = subtitle_core::llm::timeout_from_env();
            let llm = LlmClient::with_paths(paths.clone(), llm_timeout);
            let app_version = app.package_info().version.to_string();
            let app_handle = app.handle().clone();
            let on_mcp_status: McpStatusCallback = Arc::new(move |status| {
                let _ = app_handle.emit("mcp://status", status);
            });
            let mcp = Arc::new(McpManager::new(
                McpContext {
                    app_version,
                    paths: paths.clone(),
                    pgs: Arc::clone(&pgs),
                },
                on_mcp_status,
            ));
            app.manage(AppState {
                paths,
                pgs,
                llm,
                llm_cancels: Arc::new(Mutex::new(LlmCancelRegistry::new())),
                mcp: Arc::clone(&mcp),
                media_server: Arc::new(tokio::sync::OnceCell::new()),
                playback_session: Arc::new(Mutex::new(media_ipc::PlaybackSessionState::default())),
                shutdown_once: OnceLock::new(),
            });
            // 不阻塞主窗口创建：异步按持久化配置决定是否自动启动本机 MCP 服务。
            tauri::async_runtime::spawn(async move {
                mcp.start_initial_if_enabled().await;
            });

            let state = app.state::<AppState>();
            let window_title = format_window_title(&app.package_info().version.to_string());
            #[allow(unused_mut)]
            let mut builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title(&window_title)
                    .inner_size(1360.0, 880.0)
                    .min_inner_size(960.0, 640.0)
                    .resizable(true)
                    .center();

            // 便携模式：把 WebView2 用户数据目录固定到 <exe_dir>/data/webview2。
            #[cfg(windows)]
            if let Some(data_dir) = state.paths.webview_data_dir.clone() {
                builder = builder.data_directory(data_dir);
            }
            #[cfg(not(windows))]
            let _ = &state;

            builder.build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            open_custom_fonts_dir,
            list_fonts,
            read_font_file,
            llm_request,
            llm_cancel,
            llm_get_proxy_settings,
            llm_update_proxy_settings,
            pgs_capabilities,
            pgs_check_fonts,
            pgs_create_job,
            pgs_get_job,
            pgs_cancel_job,
            pgs_read_job_sup,
            pgs_save_job_sup,
            get_mcp_status,
            apply_mcp_config,
            get_mcp_token,
            rotate_mcp_token,
            list_network_interfaces,
            prepare_video_playback,
            stop_video_playback,
            media_probe_capabilities
        ])
        .build(tauri::generate_context!())
        .expect("error while building subtitle-master")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    shutdown_app_services(&state);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_cancels() -> LlmCancelMap {
        Arc::new(Mutex::new(LlmCancelRegistry::new()))
    }

    #[test]
    fn window_title_formats_version() {
        assert_eq!(format_window_title("1.2.3"), "字幕大师 v1.2.3");
    }

    #[test]
    fn cancel_before_register_returns_already_cancelled_once() {
        let cancels = new_cancels();
        let now = Instant::now();
        {
            let mut registry = cancels.lock().unwrap();
            assert!(registry.cancel("req-early", now));
            assert_eq!(registry.early_cancel_len(), 1);
        }

        let outcome = register_cancel(&cancels, "req-early".to_string(), now);
        assert!(matches!(outcome, RegisterOutcome::AlreadyCancelled));
        assert_eq!(cancels.lock().unwrap().active_len(), 0);

        // 取消标记已被消费，同 ID 再次注册不会永久卡死。
        let outcome = register_cancel(&cancels, "req-early".to_string(), now);
        match outcome {
            RegisterOutcome::Registered(guard, _rx) => drop(guard),
            other => panic!(
                "expected Registered, got {}",
                match other {
                    RegisterOutcome::AlreadyCancelled => "AlreadyCancelled",
                    RegisterOutcome::Duplicate => "Duplicate",
                    RegisterOutcome::Registered(..) => unreachable!(),
                }
            ),
        }
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
    }

    #[test]
    fn duplicate_in_flight_request_is_rejected_and_old_guard_keeps_new_entry() {
        let cancels = new_cancels();
        let now = Instant::now();
        let (old_guard, mut old_rx) = match register_cancel(&cancels, "req-dup".to_string(), now) {
            RegisterOutcome::Registered(guard, rx) => (guard, rx),
            _ => panic!("expected first register to succeed"),
        };

        let duplicate = register_cancel(&cancels, "req-dup".to_string(), now);
        assert!(matches!(duplicate, RegisterOutcome::Duplicate));
        assert_eq!(cancels.lock().unwrap().active_len(), 1);

        // 取消后条目仍保留到 guard drop：取消幂等，guard 释放前同 ID 仍返回 Duplicate。
        {
            let mut registry = cancels.lock().unwrap();
            assert!(registry.cancel("req-dup", now));
            assert_eq!(registry.active_len(), 1);
            assert!(registry.cancel("req-dup", now));
            assert_eq!(registry.active_len(), 1);
        }
        assert_eq!(old_rx.try_recv(), Ok(()));
        let duplicate = register_cancel(&cancels, "req-dup".to_string(), now);
        assert!(matches!(duplicate, RegisterOutcome::Duplicate));
        assert_eq!(cancels.lock().unwrap().active_len(), 1);

        // guard 释放后才允许同 ID 重新登记。
        drop(old_guard);
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
        let (new_guard, mut new_rx) = match register_cancel(&cancels, "req-dup".to_string(), now) {
            RegisterOutcome::Registered(guard, rx) => (guard, rx),
            _ => panic!("expected re-register to succeed"),
        };
        assert_eq!(cancels.lock().unwrap().active_len(), 1);

        assert!(cancels.lock().unwrap().cancel("req-dup", now));
        assert_eq!(new_rx.try_recv(), Ok(()));
        drop(new_guard);
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
    }

    #[test]
    fn register_then_cancel_sends_signal() {
        let cancels = new_cancels();
        let now = Instant::now();
        let (guard, mut rx) = match register_cancel(&cancels, "req-normal".to_string(), now) {
            RegisterOutcome::Registered(guard, rx) => (guard, rx),
            _ => panic!("expected register to succeed"),
        };
        {
            let mut registry = cancels.lock().unwrap();
            assert!(registry.cancel("req-normal", now));
            assert_eq!(registry.active_len(), 1);
        }
        assert_eq!(rx.try_recv(), Ok(()));
        drop(guard);
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
    }

    #[test]
    fn early_cancels_expire_and_evict_oldest_above_capacity() {
        let mut registry = LlmCancelRegistry::new();
        let start = Instant::now();
        for index in 0..(EARLY_CANCEL_MAX + 10) {
            registry.cancel(
                &format!("req-{index}"),
                start + Duration::from_millis(index as u64),
            );
        }
        assert_eq!(registry.early_cancel_len(), EARLY_CANCEL_MAX);
        // 最早的 10 个条目已被淘汰。
        assert!(!registry.early_cancels.contains_key("req-0"));
        assert!(registry.early_cancels.contains_key("req-10"));

        // TTL 30s 后全部过期并清理。
        let later = start + Duration::from_secs(1) + EARLY_CANCEL_TTL;
        registry.cancel("req-fresh", later);
        assert_eq!(registry.early_cancel_len(), 1);
    }

    use subtitle_core::mcp::token_store::token_file_path;
    use subtitle_core::mcp::{McpAccessMode, McpBindMode, McpServerState, MCP_SETTINGS_FILE};
    use subtitle_core::pgs::{
        EngineRenderResult, PgsEngineConfig, PgsEngineError, PgsEngineId, PgsFps, PgsJobInput,
        PgsLimits, PgsRenderContext, PgsRenderer, PgsResolution, RenderFuture,
    };

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let path = std::env::temp_dir().join(format!(
                "subtitle-master-mcp-exit-{}-{seq}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create test dir");
            Self(path)
        }

        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn free_loopback_port() -> u16 {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind free port");
        listener.local_addr().expect("local addr").port()
    }

    fn test_pgs_manager(paths: &AppPaths) -> Arc<PgsJobManager> {
        let engine_config = PgsEngineConfig::from_map(
            &HashMap::new(),
            &paths.pgs_tmp_dir,
            "x86_64-unknown-linux-gnu",
        );
        let renderer: PgsRenderer = Arc::new(|_context: PgsRenderContext| -> RenderFuture {
            Box::pin(async {
                std::future::pending::<Result<EngineRenderResult, PgsEngineError>>().await
            })
        });
        Arc::new(PgsJobManager::new(
            paths.clone(),
            paths.pgs_tmp_dir.clone(),
            PgsLimits::default(),
            engine_config,
            Some(renderer),
        ))
    }

    fn test_mcp_manager(paths: &AppPaths, pgs: &Arc<PgsJobManager>) -> Arc<McpManager> {
        let callback: McpStatusCallback = Arc::new(|_| {});
        Arc::new(McpManager::new(
            McpContext {
                app_version: "1.0.0-test".to_string(),
                paths: paths.clone(),
                pgs: Arc::clone(pgs),
            },
            callback,
        ))
    }

    fn test_mcp_config(port: u16) -> McpConfig {
        McpConfig {
            enabled: true,
            bind_mode: McpBindMode::LocalOnly,
            port,
            access_mode: McpAccessMode::ReadWrite,
        }
    }

    fn test_app_state(paths: AppPaths, pgs: Arc<PgsJobManager>, mcp: Arc<McpManager>) -> AppState {
        AppState {
            paths,
            pgs,
            llm: LlmClient::from_env(),
            llm_cancels: new_cancels(),
            mcp,
            media_server: Arc::new(tokio::sync::OnceCell::new()),
            playback_session: Arc::new(Mutex::new(media_ipc::PlaybackSessionState::default())),
            shutdown_once: OnceLock::new(),
        }
    }

    fn read_mcp_disk_snapshot(paths: &AppPaths) -> (Vec<u8>, Vec<u8>) {
        let settings = std::fs::read(paths.data_dir.join(MCP_SETTINGS_FILE))
            .expect("read persisted mcp settings");
        let token = std::fs::read(token_file_path(&paths.data_dir)).expect("read mcp token file");
        (settings, token)
    }

    fn raw_mcp_post(port: u16, token: Option<&str>, body: &str) -> (u16, String) {
        use std::io::{Read, Write};

        let mut stream =
            std::net::TcpStream::connect(("127.0.0.1", port)).expect("connect test mcp server");
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("set read timeout");
        let auth_header = token
            .map(|token| format!("Authorization: Bearer {token}\r\n"))
            .unwrap_or_default();
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Type: application/json\r\nAccept: application/json\r\nMCP-Protocol-Version: 2025-06-18\r\n{auth_header}Content-Length: {}\r\n\r\n{body}",
            body.len()
        );
        stream
            .write_all(request.as_bytes())
            .expect("write raw mcp request");
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).expect("read raw mcp response");
        let text = String::from_utf8_lossy(&raw).into_owned();
        let status = text
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .unwrap_or_else(|| panic!("invalid HTTP response: {text:?}"));
        (status, text)
    }

    #[test]
    fn mcp_exit_seals_late_auto_start_and_settings_updates() {
        let dir = TestDir::new();
        let paths = AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("runtime dirs");
        let pgs = test_pgs_manager(&paths);
        let port = free_loopback_port();
        let config = test_mcp_config(port);

        let first = test_mcp_manager(&paths, &pgs);
        let started = tauri::async_runtime::block_on(first.apply_config(config.clone()))
            .expect("apply mcp config");
        assert_eq!(started.state, McpServerState::Running);
        assert_eq!(started.effective_config.as_ref(), Some(&config));
        let token = first.get_token().expect("initial mcp token").token;
        assert!(!token.is_empty());

        // 未携带 Bearer Token 必须以 401 拒绝。
        let (unauthorized_status, _) =
            raw_mcp_post(port, None, r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#);
        assert_eq!(unauthorized_status, 401);

        // 授权请求可完成 ping。
        let (ping_status, ping_body) = raw_mcp_post(
            port,
            Some(&token),
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        );
        assert_eq!(ping_status, 200);
        assert!(
            ping_body.contains("\"result\""),
            "授权 ping 应返回 result：{ping_body}"
        );

        // 写工具真正进入控制工具实现（而非被只读模式拦截），证明当前为 ReadWrite。
        let (write_status, write_body) = raw_mcp_post(
            port,
            Some(&token),
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"subtitle_pgs_cancel_job","arguments":{"id":"missing-job"}}}"#,
        );
        assert_eq!(write_status, 200);
        assert!(
            write_body.contains("任务不存在或已过期"),
            "ReadWrite 模式应执行控制工具：{write_body}"
        );
        assert!(
            !write_body.contains("只读模式"),
            "ReadWrite 模式不得被只读拦截：{write_body}"
        );

        // 停掉首次实例后，用同一持久化目录重建管理器，验证 start_initial_if_enabled 自动拉起配置与 Token。
        assert!(
            tauri::async_runtime::block_on(first.shutdown_and_wait(Duration::from_secs(2))),
            "首次实例应优雅停服"
        );
        let mcp = test_mcp_manager(&paths, &pgs);
        let restarted = tauri::async_runtime::block_on(mcp.start_initial_if_enabled());
        assert_eq!(restarted.state, McpServerState::Running);
        assert_eq!(restarted.effective_config.as_ref(), Some(&config));
        assert_eq!(mcp.get_token().expect("reloaded token").token, token);

        let state = test_app_state(paths.clone(), Arc::clone(&pgs), Arc::clone(&mcp));
        let disk_before_exit = read_mcp_disk_snapshot(&paths);
        shutdown_app_services(&state);
        assert_ne!(mcp.get_status().state, McpServerState::Running);
        assert_eq!(
            read_mcp_disk_snapshot(&paths),
            disk_before_exit,
            "退出停服不得改写磁盘配置或 Token 文件"
        );
        assert!(!paths.pgs_tmp_dir.exists());

        // 退出后迟到的自动启动不得重新绑定。
        let late_start = tauri::async_runtime::block_on(mcp.start_initial_if_enabled());
        assert_ne!(late_start.state, McpServerState::Running);
        assert_eq!(read_mcp_disk_snapshot(&paths), disk_before_exit);

        // 退出后迟到的配置更新必须被拒绝，且不改写磁盘、不绑定端口。
        let late_update = tauri::async_runtime::block_on(mcp.apply_config(McpConfig {
            enabled: true,
            bind_mode: McpBindMode::LocalOnly,
            port,
            access_mode: McpAccessMode::ReadOnly,
        }));
        assert!(late_update.is_err());
        assert_ne!(mcp.get_status().state, McpServerState::Running);
        assert_eq!(read_mcp_disk_snapshot(&paths), disk_before_exit);
        let probe =
            std::net::TcpListener::bind(("127.0.0.1", port)).expect("退出后端口必须保持未监听");
        drop(probe);

        // 重复退出事件共享同一次清理且幂等。
        shutdown_app_services(&state);
        assert_ne!(mcp.get_status().state, McpServerState::Running);
        assert_eq!(read_mcp_disk_snapshot(&paths), disk_before_exit);
        assert!(!paths.pgs_tmp_dir.exists());
    }

    #[test]
    fn mcp_exit_stops_mcp_before_clearing_pgs_jobs_and_temp_dir() {
        let dir = TestDir::new();
        let paths = AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("runtime dirs");
        let pgs = test_pgs_manager(&paths);
        let port = free_loopback_port();
        let config = test_mcp_config(port);

        let mcp = test_mcp_manager(&paths, &pgs);
        let started = tauri::async_runtime::block_on(mcp.apply_config(config.clone()))
            .expect("apply mcp config");
        assert_eq!(started.state, McpServerState::Running);
        let state = test_app_state(paths.clone(), Arc::clone(&pgs), Arc::clone(&mcp));
        let disk_before_exit = read_mcp_disk_snapshot(&paths);

        let job = tauri::async_runtime::block_on(async {
            pgs.create_job(PgsJobInput {
                ass_content: "[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi\n"
                    .to_string(),
                base_name: "EP01".to_string(),
                engine: PgsEngineId::Mkvtool,
                resolution: PgsResolution::P1920x1080,
                fps: PgsFps::F23_976,
                fallback_font: None,
            })
        })
        .expect("create pgs job");
        let job_dir = paths.pgs_tmp_dir.join(&job.id);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !job_dir.exists() {
            assert!(Instant::now() < deadline, "PGS 任务临时目录未写入");
            std::thread::sleep(Duration::from_millis(5));
        }

        shutdown_app_services(&state);
        assert_ne!(mcp.get_status().state, McpServerState::Running);
        assert!(pgs.get_job(&job.id).is_none(), "退出后 PGS 任务表应为空");
        assert!(!paths.pgs_tmp_dir.exists(), "退出后 PGS 临时目录应被清理");

        // 退出后迟到的 MCP 自动启动/配置更新不得重新绑定，也不得重建 PGS 临时目录。
        let late_start = tauri::async_runtime::block_on(mcp.start_initial_if_enabled());
        assert_ne!(late_start.state, McpServerState::Running);
        let late_update = tauri::async_runtime::block_on(mcp.apply_config(config));
        assert!(late_update.is_err());
        assert_ne!(mcp.get_status().state, McpServerState::Running);
        assert!(!paths.pgs_tmp_dir.exists());
        assert_eq!(read_mcp_disk_snapshot(&paths), disk_before_exit);
        let probe =
            std::net::TcpListener::bind(("127.0.0.1", port)).expect("退出后端口必须保持未监听");
        drop(probe);
    }

    #[test]
    fn mcp_exit_prevents_blocked_font_dir_task_from_recreating_pgs_tmp() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Condvar, Mutex};

        let dir = TestDir::new();
        let paths = AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("runtime dirs");
        let pgs = test_pgs_manager(&paths);
        let port = free_loopback_port();
        let config = test_mcp_config(port);

        let mcp = test_mcp_manager(&paths, &pgs);
        let started = tauri::async_runtime::block_on(mcp.apply_config(config.clone()))
            .expect("apply mcp config");
        assert_eq!(started.state, McpServerState::Running);
        let state = test_app_state(paths.clone(), Arc::clone(&pgs), Arc::clone(&mcp));
        let disk_before_exit = read_mcp_disk_snapshot(&paths);

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (finished_tx, finished_rx) = std::sync::mpsc::channel::<()>();
        let barrier = Arc::new((Mutex::new(false), Condvar::new()));
        let watchdog_done = Arc::new(AtomicBool::new(false));

        // 独立定时兜底线程：若测试提前失败或断言 panic，确保阻塞线程池中的屏障最终释放，防止 CI 挂死。
        let watchdog_barrier = Arc::clone(&barrier);
        let watchdog_done_clone = Arc::clone(&watchdog_done);
        let watchdog = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !watchdog_done_clone.load(Ordering::SeqCst) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            let (lock, cvar) = &*watchdog_barrier;
            let mut released = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if !*released {
                *released = true;
                cvar.notify_all();
            }
        });

        let barrier_for_hook = Arc::clone(&barrier);
        let pre_hook = Arc::new(move |_target_dir: &std::path::Path| {
            let _ = entered_tx.send(());
            let (lock, cvar) = &*barrier_for_hook;
            let mut released = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            while !*released {
                released = cvar
                    .wait(released)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        });
        let post_hook = Arc::new(move |_target_dir: &std::path::Path| {
            let _ = finished_tx.send(());
        });
        pgs.set_font_dir_hooks_for_test(Some(pre_hook), Some(post_hook));

        let job = tauri::async_runtime::block_on(async {
            pgs.create_job(PgsJobInput {
                ass_content: "[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi\n"
                    .to_string(),
                base_name: "EP01".to_string(),
                engine: PgsEngineId::Mkvtool,
                resolution: PgsResolution::P1920x1080,
                fps: PgsFps::F23_976,
                fallback_font: None,
            })
        })
        .expect("create pgs job");
        let job_dir = paths.pgs_tmp_dir.join(&job.id);
        let font_dir = job_dir.join("fonts");

        // 等待作业卡在字体准备阻塞任务中的 create_dir_all 之前。
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("font-prep blocking task should reach barrier before create_dir_all");
        assert!(!font_dir.exists(), "到达屏障时 fonts 目录尚未创建");

        // 触发应用退出并确认 MCP 已停、作业表已清空、pgs_tmp_dir 已删除。
        shutdown_app_services(&state);
        assert_ne!(mcp.get_status().state, McpServerState::Running);
        assert_eq!(pgs.job_count(), 0, "退出后 PGS 作业表必须为空");
        assert!(pgs.get_job(&job.id).is_none());
        assert!(!paths.pgs_tmp_dir.exists(), "退出后 pgs_tmp_dir 必须不存在");

        // 释放屏障并等待该阻塞字体准备任务实际结束，确认不会重建 pgs_tmp_dir 或 jobs。
        {
            let (lock, cvar) = &*barrier;
            let mut released = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            *released = true;
            cvar.notify_all();
        }
        finished_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("blocked font-prep task should finish after barrier release");

        assert_eq!(pgs.job_count(), 0);
        assert!(pgs.get_job(&job.id).is_none());
        assert!(!font_dir.exists(), "阻塞工作结束后不得重建 fonts 目录");
        assert!(!job_dir.exists(), "阻塞工作结束后不得重建任务目录");
        assert!(
            !paths.pgs_tmp_dir.exists(),
            "阻塞工作结束后不得重建 pgs_tmp_dir"
        );

        // 退出后新的桌面/同步 PGS 提交也必须被拒绝。
        let late_create = pgs.create_job(PgsJobInput {
            ass_content: "[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,late\n"
                .to_string(),
            base_name: "EP02".to_string(),
            engine: PgsEngineId::Mkvtool,
            resolution: PgsResolution::P1920x1080,
            fps: PgsFps::F23_976,
            fallback_font: None,
        });
        assert_eq!(
            late_create.unwrap_err().code.as_deref(),
            Some("SERVICE_SHUTTING_DOWN")
        );
        let late_start = tauri::async_runtime::block_on(mcp.start_initial_if_enabled());
        assert_ne!(late_start.state, McpServerState::Running);
        let late_update = tauri::async_runtime::block_on(mcp.apply_config(config));
        assert!(late_update.is_err());
        assert_eq!(read_mcp_disk_snapshot(&paths), disk_before_exit);
        let probe =
            std::net::TcpListener::bind(("127.0.0.1", port)).expect("退出后端口必须保持未监听");
        drop(probe);

        pgs.set_font_dir_hooks_for_test(None, None);
        watchdog_done.store(true, Ordering::SeqCst);
        let _ = watchdog.join();
    }
}
