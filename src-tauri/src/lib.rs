//! Tauri v2 应用壳：注册命令、创建主窗口、托管核心状态。
//!
//! 便携模式（可执行文件同级存在 `portable.flag`）下会把 WebView2 用户数据目录
//! 固定到 `<exe_dir>/data/webview2`，实现真正的绿色版；标准安装模式沿用系统默认。

use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use subtitle_core::fonts::{list_app_fonts, read_font_bytes, FontSource, ServerFontCatalog};
use subtitle_core::llm::{LlmClient, LlmRequest, LlmResponse};
use subtitle_core::paths::{AppPaths, AppPathsInput};
use subtitle_core::pgs::{
    CreatePgsJobRequest, PgsApiError, PgsCancelResult, PgsCapabilities, PgsFontCheckResult,
    PgsJobManager, PgsJobSnapshot, SupReadResult,
};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

pub struct AppState {
    pub paths: AppPaths,
    pub pgs: Arc<PgsJobManager>,
    pub llm: LlmClient,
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
fn app_info(state: State<'_, AppState>) -> AppInfo {
    let paths = &state.paths;
    AppInfo {
        product_name: "字幕大师".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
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
) -> Result<LlmResponse, subtitle_core::llm::LlmError> {
    state.llm.request(request).await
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
            app.manage(AppState { paths, pgs, llm });

            let state = app.state::<AppState>();
            #[allow(unused_mut)]
            let mut builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("字幕大师")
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
