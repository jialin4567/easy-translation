//! Tauri v2 应用壳：注册命令、创建主窗口、托管核心状态。
//!
//! 便携模式（可执行文件同级存在 `portable.flag`）下会把 WebView2 用户数据目录
//! 固定到 `<exe_dir>/data/webview2`，实现真正的绿色版；标准安装模式沿用系统默认。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use subtitle_core::fonts::{list_app_fonts, read_font_bytes, FontSource, ServerFontCatalog};
use subtitle_core::llm::{LlmClient, LlmError, LlmRequest, LlmResponse};
use subtitle_core::paths::{AppPaths, AppPathsInput};
use subtitle_core::pgs::{
    CreatePgsJobRequest, PgsApiError, PgsCancelResult, PgsCapabilities, PgsFontCheckResult,
    PgsJobManager, PgsJobSnapshot, SupReadResult,
};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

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
        if !self.early_cancels.contains_key(&request_id) && self.early_cancels.len() >= EARLY_CANCEL_MAX {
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

fn register_cancel(
    cancels: &LlmCancelMap,
    request_id: String,
    now: Instant,
) -> RegisterOutcome {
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

fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.pgs.shutdown_cleanup();
    }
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
            let llm = LlmClient::from_env();
            app.manage(AppState {
                paths,
                pgs,
                llm,
                llm_cancels: Arc::new(Mutex::new(LlmCancelRegistry::new())),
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
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                shutdown(&window.app_handle().clone());
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            open_custom_fonts_dir,
            list_fonts,
            read_font_file,
            llm_request,
            llm_cancel,
            pgs_capabilities,
            pgs_check_fonts,
            pgs_create_job,
            pgs_get_job,
            pgs_cancel_job,
            pgs_read_job_sup,
            pgs_save_job_sup
        ])
        .build(tauri::generate_context!())
        .expect("error while building subtitle-master")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                shutdown(app_handle);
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
            other => panic!("expected Registered, got {}", match other {
                RegisterOutcome::AlreadyCancelled => "AlreadyCancelled",
                RegisterOutcome::Duplicate => "Duplicate",
                RegisterOutcome::Registered(..) => unreachable!(),
            }),
        }
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
    }

    #[test]
    fn duplicate_in_flight_request_is_rejected_and_old_guard_keeps_new_entry() {
        let cancels = new_cancels();
        let now = Instant::now();
        let (old_guard, mut old_rx) = match register_cancel(&cancels, "req-dup".to_string(), now)
        {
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
        let (new_guard, mut new_rx) =
            match register_cancel(&cancels, "req-dup".to_string(), now) {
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
            registry.cancel(&format!("req-{index}"), start + Duration::from_millis(index as u64));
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
}
