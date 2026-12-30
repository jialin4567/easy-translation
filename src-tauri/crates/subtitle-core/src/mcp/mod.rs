//! 本机 Streamable HTTP MCP v2 模块入口与共享上下文。
//!
//! 具体实现按职责拆分：
//! - `manager`：生命周期、配置持久化、Token 轮换与退出封口；
//! - `server`：基于 hyper + axum 的 Streamable HTTP 传输层；
//! - `protocol`：JSON-RPC 2.0 与字幕大师核心工具；
//! - `auth` / `network` / `token_store` / `types`：鉴权、网卡枚举、Token 存储与共享类型。

pub mod auth;
pub mod fs_policy;
pub mod manager;
pub mod network;
pub mod protocol;
pub mod server;
pub mod token_store;
pub mod types;

use std::sync::Arc;

use crate::ai_jobs::AiJobManager;
use crate::paths::AppPaths;
use crate::pgs::PgsJobManager;
use crate::vault::{AppPresetsStore, LlmVaultStore};

pub const MCP_SETTINGS_FILE: &str = "mcp-settings.json";
pub const DEFAULT_MCP_PORT: u16 = 8901;
pub const MIN_MCP_PORT: u16 = 1024;

pub use manager::{
    load_revocation_guard, revocation_guard_path, save_revocation_guard,
    validate_and_normalize_allowed_directories, McpManager, McpRevocationGuard, McpStatusCallback,
    MCP_REVOCATION_GUARD_FILE,
};
pub use network::list_network_interfaces;
pub use types::{
    AuthorizationRequirements, McpAccessMode, McpAuthSnapshot, McpBindMode, McpConfig,
    McpPermissionTier, McpPermissions, McpPolicySnapshot, McpServerState, McpStatusDto,
    McpTokenDto, McpToolCatalogItem, NetworkInterfaceDto, NetworkInterfaceKind,
    MCP_SETTINGS_SCHEMA_VERSION,
};

/// 管理器持有的共享业务上下文（不包含任意 URL 代理客户端）。
#[derive(Clone)]
pub struct McpContext {
    pub app_version: String,
    pub paths: AppPaths,
    pub pgs: Arc<PgsJobManager>,
    pub vault: Arc<LlmVaultStore>,
    pub presets: Arc<AppPresetsStore>,
    pub ai_jobs: Arc<AiJobManager>,
}

impl McpContext {
    /// 构造完整业务上下文（生产与测试共用）。
    pub fn new(
        app_version: impl Into<String>,
        paths: AppPaths,
        pgs: Arc<PgsJobManager>,
        vault: Arc<LlmVaultStore>,
        presets: Arc<AppPresetsStore>,
        ai_jobs: Arc<AiJobManager>,
    ) -> Self {
        Self {
            app_version: app_version.into(),
            paths,
            pgs,
            vault,
            presets,
            ai_jobs,
        }
    }

    /// 使用临时路径的 Vault/预设存储与离线测试用 AI 任务管理器构造测试上下文。
    #[cfg(test)]
    pub(crate) fn for_test(app_version: &str, paths: AppPaths, pgs: Arc<PgsJobManager>) -> Self {
        use crate::ai_jobs::{AiJobLimits, LiveLlmExecutor};
        use crate::llm::LlmClient;

        let vault = Arc::new(LlmVaultStore::with_paths(&paths));
        let presets = Arc::new(AppPresetsStore::with_paths(&paths));
        let ai_jobs = Arc::new(AiJobManager::new(
            Arc::new(LiveLlmExecutor::new(Arc::new(LlmClient::from_env()))),
            AiJobLimits::default(),
        ));
        Self::new(app_version, paths, pgs, vault, presets, ai_jobs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    use crate::pgs::{
        EngineRenderResult, PgsEngineConfig, PgsEngineError, PgsEngineId, PgsFps, PgsJobInput,
        PgsJobStatus, PgsLimits, PgsRenderer, PgsResolution,
    };
    use serde_json::{json, Value};
    use tokio::net::TcpListener;

    const TEST_MCP_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

    fn mock_renderer(content: &'static [u8]) -> PgsRenderer {
        Arc::new(move |context: crate::pgs::PgsRenderContext| {
            Box::pin(async move {
                let output_path = context.work_dir.join("render.sup");
                tokio::fs::write(&output_path, content).await.unwrap();
                Ok::<EngineRenderResult, PgsEngineError>(EngineRenderResult {
                    output_path,
                    size_bytes: content.len() as u64,
                })
            })
        })
    }

    fn test_context_with_renderer(
        renderer: Option<PgsRenderer>,
    ) -> (tempfile::TempDir, McpContext) {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("runtime dirs");
        let limits = PgsLimits::default();
        let engine_config = PgsEngineConfig::from_map(
            &HashMap::new(),
            &paths.pgs_tmp_dir,
            "x86_64-unknown-linux-gnu",
        );
        let pgs = Arc::new(PgsJobManager::new(
            paths.clone(),
            paths.pgs_tmp_dir.clone(),
            limits,
            engine_config,
            renderer,
        ));
        let ctx = McpContext::for_test("1.0.0-test", paths, pgs);
        (dir, ctx)
    }

    fn test_context() -> (tempfile::TempDir, McpContext) {
        test_context_with_renderer(Some(mock_renderer(&b"SUP-DATA"[..])))
    }

    async fn free_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind free");
        listener.local_addr().expect("addr").port()
    }

    async fn wait_until<F: Fn() -> bool>(check: F, timeout: Duration) {
        let deadline = std::time::Instant::now() + timeout;
        while !check() {
            if std::time::Instant::now() > deadline {
                panic!("等待超时");
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn sample_ass() -> String {
        "[Script Info]\nTitle: sample\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Microsoft YaHei,64,&H00FFFFFF&,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,20,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello\n".to_string()
    }

    fn http_client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .expect("build http client")
    }

    async fn send_rpc(
        client: &reqwest::Client,
        url: &str,
        token: &str,
        body: Value,
    ) -> reqwest::Result<reqwest::Response> {
        client
            .post(url)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("mcp-protocol-version", "2025-06-18")
            .body(serde_json::to_vec(&body).expect("serialize rpc body"))
            .send()
            .await
    }

    async fn post_rpc(
        client: &reqwest::Client,
        url: &str,
        token: &str,
        body: Value,
    ) -> reqwest::Response {
        send_rpc(client, url, token, body)
            .await
            .expect("send rpc request")
    }

    async fn call_tool(
        client: &reqwest::Client,
        url: &str,
        token: &str,
        name: &str,
        arguments: Value,
    ) -> Value {
        let response = post_rpc(
            client,
            url,
            token,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": name,
                    "arguments": arguments
                }
            }),
        )
        .await;
        assert_eq!(response.status().as_u16(), 200);
        let payload: Value = response.json().await.expect("rpc json");
        assert!(
            payload.get("error").is_none(),
            "工具 {name} 不应返回协议错误：{payload}"
        );
        payload["result"].clone()
    }

    fn tool_payload(result: &Value) -> Value {
        assert_eq!(
            result["isError"].as_bool(),
            Some(false),
            "工具应执行成功：{result}"
        );
        let text = result["content"][0]["text"].as_str().expect("text content");
        serde_json::from_str(text).expect("tool payload JSON")
    }

    struct TestMcpServer {
        manager: Arc<McpManager>,
        token: String,
        url: String,
    }

    async fn start_test_mcp(
        ctx: &McpContext,
        access_mode: McpAccessMode,
        dispatch_timeout: Option<Duration>,
    ) -> TestMcpServer {
        let callback: McpStatusCallback = Arc::new(|_| {});
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        if let Some(timeout) = dispatch_timeout {
            manager.set_dispatch_timeout_for_test(timeout);
        }
        let port = free_port().await;
        let status = manager
            .apply_config(McpConfig {
                enabled: true,
                bind_mode: McpBindMode::LocalOnly,
                port,
                permissions: crate::mcp::McpPermissions::from_legacy_access_mode(access_mode),
                allowed_directories: Vec::new(),
            })
            .await
            .expect("apply mcp config");
        assert_eq!(status.state, McpServerState::Running);
        let token = manager.get_token().expect("mcp token").token;
        TestMcpServer {
            manager,
            token,
            url: format!("http://127.0.0.1:{port}/mcp"),
        }
    }

    #[tokio::test]
    async fn save_job_sup_exports_safely_and_enforces_overwrite_and_symlinks() {
        let (_dir, ctx) = test_context();
        let TestMcpServer {
            manager,
            token,
            url,
        } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
        let client = http_client();

        let job = ctx
            .pgs
            .create_job(PgsJobInput {
                ass_content: sample_ass(),
                base_name: "EP01".to_string(),
                engine: PgsEngineId::Mkvtool,
                resolution: PgsResolution::P1920x1080,
                fps: PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create job");
        let job_id = job.id.clone();
        wait_until(
            || {
                ctx.pgs
                    .get_job(&job_id)
                    .map(|snapshot| snapshot.status == PgsJobStatus::Done)
                    .unwrap_or(false)
            },
            Duration::from_secs(3),
        )
        .await;

        // 默认使用任务输出名导出到 <data_dir>/exports/。
        let default_export = tool_payload(
            &call_tool(
                &client,
                &url,
                &token,
                "subtitle_pgs_save_job_sup",
                json!({"id": job.id}),
            )
            .await,
        );
        assert_eq!(default_export["sizeBytes"].as_u64(), Some(8));
        let saved_path = default_export["savedPath"].as_str().expect("savedPath");
        assert!(saved_path.ends_with("EP01.sup"), "savedPath={saved_path}");
        let exports_root =
            std::fs::canonicalize(ctx.paths.data_dir.join("exports")).expect("exports root");
        assert_eq!(
            std::fs::canonicalize(saved_path).unwrap(),
            exports_root.join("EP01.sup")
        );
        assert_eq!(std::fs::read(saved_path).unwrap(), b"SUP-DATA");

        // overwrite=false 默认原子拒绝覆盖。
        let duplicate = call_tool(
            &client,
            &url,
            &token,
            "subtitle_pgs_save_job_sup",
            json!({"id": job.id}),
        )
        .await;
        assert_eq!(duplicate["isError"].as_bool(), Some(true));
        assert!(duplicate["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("已存在"));

        // 自动补 .sup 扩展名。
        let custom = tool_payload(
            &call_tool(
                &client,
                &url,
                &token,
                "subtitle_pgs_save_job_sup",
                json!({"id": job.id, "fileName": "custom-name"}),
            )
            .await,
        );
        let custom_path = custom["savedPath"].as_str().expect("custom savedPath");
        assert!(custom_path.ends_with("custom-name.sup"));

        // 路径穿越、非法字符与 Windows 保留名一律拒绝。
        for bad_name in [
            "../evil.sup",
            "a/b.sup",
            "a\\b.sup",
            "..",
            "CON.sup",
            "con",
            "NUL.txt",
            "COM1.sup",
            "COM¹.sup",
            "LPT²",
            "COM³",
            "LPT9",
            "foo\0bar.sup",
            ".hidden.sup",
            "foo.",
            "a:b.sup",
            "a*b.sup",
            "trailing ",
        ] {
            let result = call_tool(
                &client,
                &url,
                &token,
                "subtitle_pgs_save_job_sup",
                json!({"id": job.id, "fileName": bad_name}),
            )
            .await;
            assert_eq!(
                result["isError"].as_bool(),
                Some(true),
                "应拒绝非法文件名 {bad_name:?}: {result}"
            );
        }
        assert!(!ctx.paths.data_dir.join("evil.sup").exists());
        assert!(!ctx
            .paths
            .data_dir
            .parent()
            .unwrap()
            .join("evil.sup")
            .exists());

        // overwrite=true 通过临时文件原子替换已存在导出文件，不截断旧文件且无临时残留。
        let custom_export_path = ctx.paths.data_dir.join("exports").join("custom-name.sup");
        std::fs::write(&custom_export_path, b"STALE-SUP").unwrap();
        let overwritten = call_tool(
            &client,
            &url,
            &token,
            "subtitle_pgs_save_job_sup",
            json!({"id": job.id, "fileName": "custom-name.sup", "overwrite": true}),
        )
        .await;
        assert_eq!(
            overwritten["isError"].as_bool(),
            Some(false),
            "{overwritten}"
        );
        assert_eq!(std::fs::read(&custom_export_path).unwrap(), b"SUP-DATA");
        let temp_leftovers: Vec<_> = std::fs::read_dir(ctx.paths.data_dir.join("exports"))
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".export-"))
            .collect();
        assert!(temp_leftovers.is_empty(), "原子替换后不应残留临时文件");

        // 旧的 destPath 参数已移除且视为未知字段 -32602。
        let legacy_dest = post_rpc(
            &client,
            &url,
            &token,
            json!({
                "jsonrpc": "2.0",
                "id": 41,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_save_job_sup",
                    "arguments": {"id": job.id, "destPath": "/tmp/evil.sup"}
                }
            }),
        )
        .await;
        let legacy_dest_json: Value = legacy_dest.json().await.unwrap();
        assert_eq!(legacy_dest_json["error"]["code"].as_i64(), Some(-32602));

        // 符号链接逃逸 exports 目录必须被拒绝，且目标文件内容不变。
        #[cfg(unix)]
        {
            let outside_dir = tempfile::tempdir().unwrap();
            let outside = outside_dir.path().join("outside.sup");
            std::fs::write(&outside, b"SAFE").unwrap();
            let link = ctx.paths.data_dir.join("exports").join("link.sup");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            let result = call_tool(
                &client,
                &url,
                &token,
                "subtitle_pgs_save_job_sup",
                json!({"id": job.id, "fileName": "link.sup", "overwrite": true}),
            )
            .await;
            assert_eq!(result["isError"].as_bool(), Some(true), "{result}");
            assert_eq!(std::fs::read(&outside).unwrap(), b"SAFE");
        }

        assert!(manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await);
    }

    #[tokio::test]
    async fn normalize_counts_only_actual_style_section_rewrites() {
        let (_dir, ctx) = test_context();
        let ass = "[Script Info]\nTitle: count\n\n\
[V4+ Styles]\n\
Format: Name, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold\n\
Style: First,&H00FFFFFF&,&H0000FF&,&H000000,&H80000000&,0\n\
Style: Second,&H00FFFFFF,&H0000FF,&H000000,&H80000000,0\n\n\
[Events]\n\
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n\
Dialogue: 0,0:00:01.00,0:00:02.00,First,,0,0,0,,{\\c&H00FFFF&}Hello &H00FFFFFF&\n";
        let response = protocol::handle_request_body(
            &ctx,
            &serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_normalize_ass",
                    "arguments": {"assContent": ass}
                }
            }))
            .unwrap(),
        )
        .await;
        let body = response.body.expect("response body");
        let text = body["result"]["content"][0]["text"].as_str().unwrap();
        let payload: Value = serde_json::from_str(text).unwrap();
        assert_eq!(payload["valid"], true);
        assert_eq!(payload["styleCount"], 2);
        assert_eq!(payload["colorFieldCount"], 8);
        // First 三个带尾 &，Second 全无尾 &，Dialogue 不在样式区不计。
        assert_eq!(payload["normalizedColorCount"], 3);
        let normalized = payload["normalizedAss"].as_str().unwrap();
        assert!(
            normalized.contains("Style: First,&H00FFFFFF,&H0000FF,&H000000,&H80000000,0"),
            "normalized={normalized:?}"
        );
        assert!(normalized.contains("Hello &H00FFFFFF&"));
    }

    async fn create_completed_pgs_job(ctx: &McpContext, base_name: &str) -> String {
        let job = ctx
            .pgs
            .create_job(PgsJobInput {
                ass_content: sample_ass(),
                base_name: base_name.to_string(),
                engine: PgsEngineId::Mkvtool,
                resolution: PgsResolution::P1920x1080,
                fps: PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create job");
        let job_id = job.id;
        wait_until(
            || {
                ctx.pgs
                    .get_job(&job_id)
                    .map(|snapshot| snapshot.status == PgsJobStatus::Done)
                    .unwrap_or(false)
            },
            Duration::from_secs(3),
        )
        .await;
        job_id
    }

    #[tokio::test]
    async fn save_job_sup_rejects_directory_identity_change_without_touching_replacement_or_original(
    ) {
        let (_dir, ctx) = test_context();
        let TestMcpServer {
            manager,
            token,
            url,
        } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
        let client = http_client();
        let job_id = create_completed_pgs_job(&ctx, "EP01").await;

        let exports_dir = ctx.paths.data_dir.join("exports");
        let swapped_orig_dir = ctx.paths.data_dir.join("exports-orig");
        std::fs::create_dir_all(&exports_dir).unwrap();
        let orig_target = exports_dir.join("EP01.sup");
        std::fs::write(&orig_target, b"ORIGINAL-TARGET").unwrap();

        let swapped_orig_clone = swapped_orig_dir.clone();
        let fixed_temp = ".export-swapped-sentinel.tmp";
        protocol::set_export_test_hooks(
            &job_id,
            protocol::ExportTestHooks {
                fixed_temp_name: Some(fixed_temp.to_string()),
                before_commit: Some(Arc::new(move |exports_path| {
                    // 模拟目录校验后 exports 路径被移走，并在替代目录预置同名临时哨兵。
                    std::fs::rename(exports_path, &swapped_orig_clone).unwrap();
                    std::fs::create_dir_all(exports_path).unwrap();
                    std::fs::write(exports_path.join("EP01.sup"), b"REPLACEMENT-TARGET").unwrap();
                    std::fs::write(exports_path.join("sentinel.txt"), b"KEEP-REPLACEMENT").unwrap();
                    std::fs::write(exports_path.join(fixed_temp), b"REPLACEMENT-TEMP-SENTINEL")
                        .unwrap();
                })),
                ..Default::default()
            },
        );

        let result = call_tool(
            &client,
            &url,
            &token,
            "subtitle_pgs_save_job_sup",
            json!({"id": job_id, "fileName": "EP01.sup", "overwrite": true}),
        )
        .await;
        protocol::clear_export_test_hooks(&job_id);

        assert_eq!(result["isError"].as_bool(), Some(true), "{result}");
        // 原目录（被换走）里的目标文件内容不变，且仅本次创建的临时文件被清理。
        assert_eq!(
            std::fs::read(swapped_orig_dir.join("EP01.sup")).unwrap(),
            b"ORIGINAL-TARGET"
        );
        let orig_entries: Vec<String> = std::fs::read_dir(&swapped_orig_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(orig_entries, vec!["EP01.sup".to_string()]);

        // 替代目录没有新增、替换或删除任何条目，且同名哨兵字节完好无损。
        assert_eq!(
            std::fs::read(exports_dir.join("EP01.sup")).unwrap(),
            b"REPLACEMENT-TARGET"
        );
        assert_eq!(
            std::fs::read(exports_dir.join("sentinel.txt")).unwrap(),
            b"KEEP-REPLACEMENT"
        );
        assert_eq!(
            std::fs::read(exports_dir.join(fixed_temp)).unwrap(),
            b"REPLACEMENT-TEMP-SENTINEL"
        );
        let mut replacement_entries: Vec<String> = std::fs::read_dir(&exports_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        replacement_entries.sort();
        assert_eq!(
            replacement_entries,
            vec![
                fixed_temp.to_string(),
                "EP01.sup".to_string(),
                "sentinel.txt".to_string(),
            ]
        );

        assert!(manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await);
    }

    #[tokio::test]
    async fn save_job_sup_preserves_existing_sentinel_temp_file_on_create_new_failure() {
        let (_dir, ctx) = test_context();
        let TestMcpServer {
            manager,
            token,
            url,
        } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
        let client = http_client();
        let job_id = create_completed_pgs_job(&ctx, "EP02").await;

        let exports_dir = ctx.paths.data_dir.join("exports");
        std::fs::create_dir_all(&exports_dir).unwrap();
        let target_path = exports_dir.join("EP02.sup");
        let sentinel_name = ".export-fixed-sentinel.tmp";
        let sentinel_path = exports_dir.join(sentinel_name);
        std::fs::write(&target_path, b"ORIGINAL-TARGET").unwrap();
        std::fs::write(&sentinel_path, b"SENTINEL-DO-NOT-DELETE").unwrap();

        protocol::set_export_test_hooks(
            &job_id,
            protocol::ExportTestHooks {
                fixed_temp_name: Some(sentinel_name.to_string()),
                ..Default::default()
            },
        );

        let result = call_tool(
            &client,
            &url,
            &token,
            "subtitle_pgs_save_job_sup",
            json!({"id": job_id, "fileName": "EP02.sup", "overwrite": true}),
        )
        .await;
        protocol::clear_export_test_hooks(&job_id);

        assert_eq!(result["isError"].as_bool(), Some(true), "{result}");
        assert_eq!(
            std::fs::read(&sentinel_path).unwrap(),
            b"SENTINEL-DO-NOT-DELETE",
            "create_new 失败后绝不可删除既有同名哨兵文件"
        );
        assert_eq!(std::fs::read(&target_path).unwrap(), b"ORIGINAL-TARGET");

        assert!(manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await);
    }

    #[tokio::test]
    async fn mcp_dispatch_lifecycle_cancels_uncommitted_export_on_shutdown_and_timeout() {
        // 场景 A：停服排空超时取消尚未进入提交的导出，并在排空预算内返回；释放屏障后目标仍未发布。
        {
            let (_dir, ctx) = test_context();
            let TestMcpServer {
                manager,
                token,
                url,
            } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
            let job_id = create_completed_pgs_job(&ctx, "SHUTDOWN-GATE").await;

            let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
            let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
            let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
            let release_rx = Arc::new(Mutex::new(Some(release_rx)));
            let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
            let done_tx = Arc::new(Mutex::new(Some(done_tx)));

            struct SignalOnDrop(Arc<Mutex<Option<std::sync::mpsc::Sender<()>>>>);
            impl Drop for SignalOnDrop {
                fn drop(&mut self) {
                    if let Some(tx) = self.0.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
            }

            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    before_commit: Some(Arc::new(move |_| {
                        let _done = SignalOnDrop(Arc::clone(&done_tx));
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_rx.lock().unwrap().take() {
                            let _ = rx.recv();
                        }
                    })),
                    ..Default::default()
                },
            );

            let client = http_client();
            let req_task = tokio::spawn(async move {
                let _ = send_rpc(
                    &client,
                    &url,
                    &token,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {
                            "name": "subtitle_pgs_save_job_sup",
                            "arguments": {"id": job_id, "fileName": "SHUTDOWN-GATE.sup"}
                        }
                    }),
                )
                .await;
            });

            tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(3)))
                .await
                .unwrap()
                .expect("export entered pre-commit barrier");

            let shutdown_start = std::time::Instant::now();
            assert!(
                !manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await,
                "未提交导出阻塞排空时必须走到超时强取消路径"
            );
            let shutdown_elapsed = shutdown_start.elapsed();
            assert!(
                shutdown_elapsed <= TEST_MCP_SHUTDOWN_TIMEOUT + Duration::from_millis(800),
                "停服应在 2s 排空预算内返回，实际 {:?}",
                shutdown_elapsed
            );

            // 在连接任务被中止、阻塞线程尚未释放期间，阻塞并发额度仍应被实际工作持有。
            assert_eq!(
                manager.available_blocking_permits_for_test(),
                protocol::MAX_BLOCKING_TASKS - 1
            );

            drop(release_tx);
            tokio::task::spawn_blocking(move || done_rx.recv_timeout(Duration::from_secs(3)))
                .await
                .unwrap()
                .expect("worker exited after barrier");
            let _ = req_task.await;
            // 给 worker 完成收尾析构极短时间，再确认额度归还与目标未发布。
            wait_until(
                || manager.available_blocking_permits_for_test() == protocol::MAX_BLOCKING_TASKS,
                Duration::from_secs(2),
            )
            .await;

            let exports_dir = ctx.paths.data_dir.join("exports");
            assert!(!exports_dir.join("SHUTDOWN-GATE.sup").exists());
            let leftovers: Vec<_> = match std::fs::read_dir(&exports_dir) {
                Ok(entries) => entries
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                    .collect(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(error) => panic!("读取 exports 目录失败：{error}"),
            };
            assert!(leftovers.is_empty(), "取消后临时文件必须被清理");
        }

        // 场景 B：分发超时触发取消；释放屏障后目标仍未发布。
        {
            let (_dir, ctx) = test_context();
            let TestMcpServer {
                manager,
                token,
                url,
            } = start_test_mcp(
                &ctx,
                McpAccessMode::ReadWrite,
                Some(Duration::from_millis(120)),
            )
            .await;
            let job_id = create_completed_pgs_job(&ctx, "TIMEOUT-GATE").await;

            let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
            let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
            let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
            let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
            let release_rx = Arc::new(Mutex::new(Some(release_rx)));
            let done_tx = Arc::new(Mutex::new(Some(done_tx)));

            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    before_commit: Some(Arc::new(move |_| {
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_rx.lock().unwrap().take() {
                            let _ = rx.recv();
                        }
                        if let Some(tx) = done_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                    })),
                    ..Default::default()
                },
            );

            let client = http_client();
            let resp = post_rpc(
                &client,
                &url,
                &token,
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_id, "fileName": "TIMEOUT-GATE.sup"}
                    }
                }),
            )
            .await;
            let _ = entered_rx.recv_timeout(Duration::from_secs(2));
            assert_eq!(resp.status().as_u16(), 200);
            let resp_json: Value = resp.json().await.unwrap();
            assert_eq!(resp_json["error"]["code"].as_i64(), Some(-32603));

            drop(release_tx);
            tokio::task::spawn_blocking(move || done_rx.recv_timeout(Duration::from_secs(3)))
                .await
                .unwrap()
                .expect("worker exited after timeout barrier release");

            let exports_dir = ctx.paths.data_dir.join("exports");
            assert!(!exports_dir.join("TIMEOUT-GATE.sup").exists());
            let leftovers: Vec<_> = match std::fs::read_dir(&exports_dir) {
                Ok(entries) => entries
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                    .collect(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(error) => panic!("读取 exports 目录失败：{error}"),
            };
            assert!(leftovers.is_empty(), "超时取消后临时文件必须被清理");
            protocol::clear_export_test_hooks(&job_id);
            assert!(manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await);
        }

        // 场景 C：提交已获准后才触发超时，必须跟踪并回传真实提交成功结果，不得误报已取消。
        {
            let (_dir, ctx) = test_context();
            let TestMcpServer {
                manager,
                token,
                url,
            } = start_test_mcp(
                &ctx,
                McpAccessMode::ReadWrite,
                Some(Duration::from_millis(500)),
            )
            .await;
            let job_id = create_completed_pgs_job(&ctx, "COMMITTED-RACE").await;

            let after_commit_approved_triggered = Arc::new(AtomicBool::new(false));
            let after_commit_approved_triggered_hook = Arc::clone(&after_commit_approved_triggered);
            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    after_commit_approved: Some(Arc::new(move |_| {
                        after_commit_approved_triggered_hook.store(true, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(800));
                    })),
                    ..Default::default()
                },
            );

            let client = http_client();
            let resp = post_rpc(
                &client,
                &url,
                &token,
                json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_id, "fileName": "COMMITTED-RACE.sup"}
                    }
                }),
            )
            .await;
            protocol::clear_export_test_hooks(&job_id);
            assert_eq!(resp.status().as_u16(), 200);
            let resp_json: Value = resp.json().await.unwrap();
            assert!(
                after_commit_approved_triggered.load(Ordering::SeqCst),
                "after_commit_approved 钩子必须被触发：{resp_json}"
            );
            assert!(
                resp_json.get("error").is_none(),
                "已获准提交不得误报超时/取消：{resp_json}"
            );
            assert_eq!(resp_json["result"]["isError"].as_bool(), Some(false));
            assert!(ctx
                .paths
                .data_dir
                .join("exports/COMMITTED-RACE.sup")
                .exists());
            assert!(manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await);
        }
    }

    #[tokio::test]
    async fn mcp_dispatch_lifecycle_closes_listener_on_drain_while_completing_admitted_connection()
    {
        let (_dir, ctx) = test_context();
        let TestMcpServer {
            manager,
            token,
            url,
        } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
        let port: u16 = url
            .rsplit_once(':')
            .and_then(|(_, tail)| tail.trim_end_matches("/mcp").parse().ok())
            .expect("parse test port");
        let job_id = create_completed_pgs_job(&ctx, "DRAIN-ADMITTED").await;

        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));

        protocol::set_export_test_hooks(
            &job_id,
            protocol::ExportTestHooks {
                after_commit_approved: Some(Arc::new(move |_| {
                    if let Some(tx) = entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_rx.lock().unwrap().take() {
                        let _ = rx.recv();
                    }
                })),
                ..Default::default()
            },
        );

        let client = http_client();
        let job_id_req = job_id.clone();
        let in_flight = tokio::spawn(async move {
            post_rpc(
                &client,
                &url,
                &token,
                json!({
                    "jsonrpc": "2.0",
                    "id": 9,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_id_req, "fileName": "DRAIN-ADMITTED.sup"}
                    }
                }),
            )
            .await
        });

        tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(3)))
            .await
            .unwrap()
            .expect("in-flight request admitted");

        let manager_shutdown = Arc::clone(&manager);
        let shutdown_task = tokio::spawn(async move {
            manager_shutdown
                .shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT)
                .await
        });

        // 等待监听器进入排空（listener 已 drop）：轮询端口直到新 TCP 握手被拒绝。
        let drain_deadline = tokio::time::Instant::now() + TEST_MCP_SHUTDOWN_TIMEOUT;
        loop {
            match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
                Err(_) => break,
                Ok(stream) => {
                    drop(stream);
                    assert!(
                        tokio::time::Instant::now() < drain_deadline,
                        "进入排空后旧端口必须已停止监听，不应完成新握手"
                    );
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        }

        // 放行在途已准入连接：应在 2s 排空预算内顺利完成并返回 200 OK。
        drop(release_tx);
        let response = tokio::time::timeout(Duration::from_secs(2), in_flight)
            .await
            .expect("admitted connection completed in drain budget")
            .expect("join task");
        assert_eq!(response.status().as_u16(), 200);
        let payload: Value = response.json().await.unwrap();
        assert_eq!(payload["result"]["isError"].as_bool(), Some(false));
        assert!(ctx
            .paths
            .data_dir
            .join("exports/DRAIN-ADMITTED.sup")
            .exists());

        assert!(tokio::time::timeout(Duration::from_secs(2), shutdown_task)
            .await
            .expect("shutdown completed")
            .expect("join shutdown"));
        protocol::clear_export_test_hooks(&job_id);
    }

    #[tokio::test]
    async fn mcp_dispatch_lifecycle_drain_rejects_uncommitted_before_commit_and_releases_permits() {
        // 场景 1：在 before_commit 屏障暂停的未提交导出，于排空窗口内被放行也必须被拒绝，
        // 不得发布目标文件；连接正常收到取消/未授权错误，阻塞许可与停服排空均干净完成。
        {
            let (_dir, ctx) = test_context();
            let TestMcpServer {
                manager,
                token,
                url,
            } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
            let port: u16 = url
                .rsplit_once(':')
                .and_then(|(_, tail)| tail.trim_end_matches("/mcp").parse().ok())
                .expect("parse test port");
            let job_id = create_completed_pgs_job(&ctx, "DRAIN-BEFORE-RELEASE").await;

            let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
            let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
            let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
            let release_rx = Arc::new(Mutex::new(Some(release_rx)));
            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    before_commit: Some(Arc::new(move |_| {
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_rx.lock().unwrap().take() {
                            let _ = rx.recv();
                        }
                    })),
                    ..Default::default()
                },
            );

            let client = http_client();
            let job_id_req = job_id.clone();
            let req_task = tokio::spawn(async move {
                post_rpc(
                    &client,
                    &url,
                    &token,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 21,
                        "method": "tools/call",
                        "params": {
                            "name": "subtitle_pgs_save_job_sup",
                            "arguments": {"id": job_id_req, "fileName": "DRAIN-BEFORE-RELEASE.sup"}
                        }
                    }),
                )
                .await
            });

            tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(3)))
                .await
                .unwrap()
                .expect("export entered before_commit barrier");

            let manager_shutdown = Arc::clone(&manager);
            let shutdown_task = tokio::spawn(async move {
                manager_shutdown
                    .shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT)
                    .await
            });

            // 停服通过准入检查后立即关闭监听；新连接必须被拒绝，但此时仍在排空窗口内。
            let listener_deadline = tokio::time::Instant::now() + Duration::from_secs(1);
            loop {
                match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
                    Err(_) => break,
                    Ok(stream) => {
                        drop(stream);
                        assert!(
                            tokio::time::Instant::now() < listener_deadline,
                            "进入排空后旧端口必须已停止监听，不应完成新握手"
                        );
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
            }

            // 在排空超时前释放屏障：未获准提交的导出必须被拒绝。
            drop(release_tx);
            let response = tokio::time::timeout(Duration::from_secs(1), req_task)
                .await
                .expect("rejected request completed in drain budget")
                .expect("join request task");
            assert_eq!(response.status().as_u16(), 200);
            let payload: Value = response.json().await.unwrap();
            assert!(
                payload.get("error").is_some(),
                "停服排空期间 before_commit 未提交导出必须返回错误：{payload}"
            );
            assert!(
                payload.get("result").is_none(),
                "停服排空期间未提交导出不得返回成功结果：{payload}"
            );
            let error_message = payload["error"]["message"].as_str().unwrap_or_default();
            assert!(
                error_message.contains("Request no longer authorized")
                    || error_message.contains("取消")
                    || error_message.contains("停机"),
                "错误应为取消/未授权语义：{payload}"
            );
            let target = ctx.paths.data_dir.join("exports/DRAIN-BEFORE-RELEASE.sup");
            assert!(!target.exists(), "停服排空拒绝提交后不得发布目标 .sup");
            assert!(
                tokio::time::timeout(Duration::from_secs(1), shutdown_task)
                    .await
                    .expect("graceful shutdown completed before drain timeout")
                    .expect("join shutdown task"),
                "在排空预算内释放屏障后应优雅完成停服"
            );
            wait_until(
                || manager.available_blocking_permits_for_test() == protocol::MAX_BLOCKING_TASKS,
                Duration::from_secs(2),
            )
            .await;
            assert!(!target.exists(), "阻塞许可归还后目标 .sup 仍不得存在");
            protocol::clear_export_test_hooks(&job_id);
        }

        // 场景 2：before_commit 屏障持续超过排空预算：停服从超时返回 false 并强制取消，
        // 放行屏障后仍不得发布目标 .sup，阻塞许可必须归还。
        {
            let (_dir, ctx) = test_context();
            let TestMcpServer {
                manager,
                token,
                url,
            } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
            let job_id = create_completed_pgs_job(&ctx, "DRAIN-BEFORE-TIMEOUT").await;

            let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
            let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
            let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
            let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
            let release_rx = Arc::new(Mutex::new(Some(release_rx)));
            let done_tx = Arc::new(Mutex::new(Some(done_tx)));

            struct SignalOnDrop(Arc<Mutex<Option<std::sync::mpsc::Sender<()>>>>);
            impl Drop for SignalOnDrop {
                fn drop(&mut self) {
                    if let Some(tx) = self.0.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
            }

            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    before_commit: Some(Arc::new(move |_| {
                        let _done = SignalOnDrop(Arc::clone(&done_tx));
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_rx.lock().unwrap().take() {
                            let _ = rx.recv();
                        }
                    })),
                    ..Default::default()
                },
            );

            let client = http_client();
            let job_id_req = job_id.clone();
            let req_task = tokio::spawn(async move {
                let _ = send_rpc(
                    &client,
                    &url,
                    &token,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 22,
                        "method": "tools/call",
                        "params": {
                            "name": "subtitle_pgs_save_job_sup",
                            "arguments": {"id": job_id_req, "fileName": "DRAIN-BEFORE-TIMEOUT.sup"}
                        }
                    }),
                )
                .await;
            });

            tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(3)))
                .await
                .unwrap()
                .expect("export entered before_commit barrier");

            let shutdown_start = std::time::Instant::now();
            assert!(
                !manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await,
                "未提交导出长期阻塞排空时必须走到超时强取消路径"
            );
            let shutdown_elapsed = shutdown_start.elapsed();
            assert!(
                shutdown_elapsed <= TEST_MCP_SHUTDOWN_TIMEOUT + Duration::from_millis(800),
                "停服应在排空预算内返回，实际 {:?}",
                shutdown_elapsed
            );
            assert_eq!(
                manager.available_blocking_permits_for_test(),
                protocol::MAX_BLOCKING_TASKS - 1,
                "强制取消返回后、阻塞工作释放前许可仍由实际工作持有"
            );

            drop(release_tx);
            tokio::task::spawn_blocking(move || done_rx.recv_timeout(Duration::from_secs(3)))
                .await
                .unwrap()
                .expect("worker exited after barrier release");
            let _ = req_task.await;
            wait_until(
                || manager.available_blocking_permits_for_test() == protocol::MAX_BLOCKING_TASKS,
                Duration::from_secs(2),
            )
            .await;

            let target = ctx.paths.data_dir.join("exports/DRAIN-BEFORE-TIMEOUT.sup");
            assert!(!target.exists(), "停服超时强制取消后不得发布目标 .sup");
            let leftovers: Vec<_> = match std::fs::read_dir(ctx.paths.data_dir.join("exports")) {
                Ok(entries) => entries
                    .flatten()
                    .filter(|entry| entry.file_name().to_string_lossy().starts_with(".export-"))
                    .collect(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(error) => panic!("读取 exports 目录失败：{error}"),
            };
            assert!(leftovers.is_empty(), "超时取消并释放后不得残留导出临时文件");
            protocol::clear_export_test_hooks(&job_id);
        }
    }

    #[tokio::test]
    async fn mcp_dispatch_lifecycle_cancels_during_precheck_without_blocking_timeout_or_shutdown() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Condvar;

        struct TimedPrecheckBarrier {
            gate: Arc<(Mutex<bool>, Condvar)>,
            entered_rx: Option<std::sync::mpsc::Receiver<()>>,
            watchdog_triggered: Arc<AtomicBool>,
            watchdog_handle: Option<std::thread::JoinHandle<()>>,
        }

        impl TimedPrecheckBarrier {
            fn new(
                fallback_after: Duration,
            ) -> (Self, Arc<dyn Fn(&std::path::Path) + Send + Sync>) {
                let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
                let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
                let gate = Arc::new((Mutex::new(false), Condvar::new()));
                let watchdog_triggered = Arc::new(AtomicBool::new(false));

                let watchdog_gate = Arc::clone(&gate);
                let watchdog_flag = Arc::clone(&watchdog_triggered);
                let watchdog_handle = std::thread::spawn(move || {
                    let mut guard = watchdog_gate.0.lock().unwrap();
                    let deadline = std::time::Instant::now() + fallback_after;
                    while !*guard {
                        let now = std::time::Instant::now();
                        if now >= deadline {
                            watchdog_flag.store(true, Ordering::SeqCst);
                            *guard = true;
                            watchdog_gate.1.notify_all();
                            break;
                        }
                        let (next_guard, _) =
                            watchdog_gate.1.wait_timeout(guard, deadline - now).unwrap();
                        guard = next_guard;
                    }
                });

                let hook_gate = Arc::clone(&gate);
                let hook: Arc<dyn Fn(&std::path::Path) + Send + Sync> = Arc::new(move |_| {
                    if let Some(tx) = entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let mut guard = hook_gate.0.lock().unwrap();
                    while !*guard {
                        guard = hook_gate.1.wait(guard).unwrap();
                    }
                });

                (
                    Self {
                        gate,
                        entered_rx: Some(entered_rx),
                        watchdog_triggered,
                        watchdog_handle: Some(watchdog_handle),
                    },
                    hook,
                )
            }

            fn wait_entered(&mut self, timeout: Duration) {
                let rx = self.entered_rx.take().expect("entered_rx");
                rx.recv_timeout(timeout).expect("entered during_precheck");
            }

            async fn wait_entered_async(&mut self, timeout: Duration) {
                let rx = self.entered_rx.take().expect("entered_rx");
                tokio::task::spawn_blocking(move || rx.recv_timeout(timeout))
                    .await
                    .unwrap()
                    .expect("entered during_precheck");
            }

            fn watchdog_triggered(&self) -> bool {
                self.watchdog_triggered.load(Ordering::SeqCst)
            }

            fn release(&mut self) {
                {
                    let mut guard = self.gate.0.lock().unwrap();
                    *guard = true;
                    self.gate.1.notify_all();
                }
                if let Some(handle) = self.watchdog_handle.take() {
                    let _ = handle.join();
                }
            }
        }

        impl Drop for TimedPrecheckBarrier {
            fn drop(&mut self) {
                self.release();
            }
        }

        let watchdog_fallback = Duration::from_secs(5);

        // 1) 屏障卡在提交前校验中 + 短分发超时：超时早于兜底且早于主动释放返回，许可仍由工作闭包持有；释放后等许可归还再验证未发布且无临时残留。
        {
            let (_dir, ctx) = test_context();
            let TestMcpServer {
                manager,
                token,
                url,
            } = start_test_mcp(
                &ctx,
                McpAccessMode::ReadWrite,
                Some(Duration::from_millis(80)),
            )
            .await;
            let job_id = create_completed_pgs_job(&ctx, "PRECHECK-TIMEOUT").await;

            let (mut barrier, hook) = TimedPrecheckBarrier::new(watchdog_fallback);
            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    during_precheck: Some(hook),
                    ..Default::default()
                },
            );

            let client = http_client();
            let start = std::time::Instant::now();
            let resp = tokio::time::timeout(
                Duration::from_secs(1),
                post_rpc(
                    &client,
                    &url,
                    &token,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 11,
                        "method": "tools/call",
                        "params": {
                            "name": "subtitle_pgs_save_job_sup",
                            "arguments": {"id": job_id, "fileName": "PRECHECK-TIMEOUT.sup"}
                        }
                    }),
                ),
            )
            .await
            .expect("校验卡住时超时响应不得被 CommitGate 锁阻塞");
            let timeout_elapsed = start.elapsed();
            assert!(timeout_elapsed < Duration::from_millis(800));
            assert!(timeout_elapsed < watchdog_fallback);
            barrier.wait_entered(Duration::from_secs(1));
            assert_eq!(resp.status().as_u16(), 200);
            let resp_json: Value = resp.json().await.unwrap();
            assert_eq!(resp_json["error"]["code"].as_i64(), Some(-32603));

            // 早于兜底且在主动释放屏障前，许可仍被工作闭包持有。
            assert!(!barrier.watchdog_triggered(), "超时响应应早于 5s 兜底触发");
            assert_eq!(
                manager.available_blocking_permits_for_test(),
                protocol::MAX_BLOCKING_TASKS - 1
            );

            barrier.release();
            assert!(!barrier.watchdog_triggered(), "主动释放应早于 5s 兜底触发");
            wait_until(
                || manager.available_blocking_permits_for_test() == protocol::MAX_BLOCKING_TASKS,
                Duration::from_secs(2),
            )
            .await;

            let exports_dir = ctx.paths.data_dir.join("exports");
            assert!(!exports_dir.join("PRECHECK-TIMEOUT.sup").exists());
            let leftovers: Vec<_> = match std::fs::read_dir(&exports_dir) {
                Ok(entries) => entries
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                    .collect(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(error) => panic!("读取 exports 目录失败：{error}"),
            };
            assert!(leftovers.is_empty(), "释放屏障后不应残留临时文件");
            protocol::clear_export_test_hooks(&job_id);
            assert!(manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await);
        }

        // 2) 屏障卡在提交前校验中 + 停服排空：停服排空早于兜底且早于主动释放完成取消与返回，许可归还后目标仍未发布且无临时残留。
        {
            let (_dir, ctx) = test_context();
            let TestMcpServer {
                manager,
                token,
                url,
            } = start_test_mcp(&ctx, McpAccessMode::ReadWrite, None).await;
            let job_id = create_completed_pgs_job(&ctx, "PRECHECK-SHUTDOWN").await;

            let (mut barrier, hook) = TimedPrecheckBarrier::new(watchdog_fallback);
            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    during_precheck: Some(hook),
                    ..Default::default()
                },
            );

            let client = http_client();
            let job_id_req = job_id.clone();
            let req_task = tokio::spawn(async move {
                let _ = send_rpc(
                    &client,
                    &url,
                    &token,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 12,
                        "method": "tools/call",
                        "params": {
                            "name": "subtitle_pgs_save_job_sup",
                            "arguments": {"id": job_id_req, "fileName": "PRECHECK-SHUTDOWN.sup"}
                        }
                    }),
                )
                .await;
            });

            barrier.wait_entered_async(Duration::from_secs(3)).await;

            let shutdown_start = std::time::Instant::now();
            assert!(
                !manager.shutdown_and_wait(TEST_MCP_SHUTDOWN_TIMEOUT).await,
                "提交前校验阻塞排空时必须走到超时强取消路径"
            );
            let shutdown_elapsed = shutdown_start.elapsed();
            assert!(
                shutdown_elapsed <= TEST_MCP_SHUTDOWN_TIMEOUT + Duration::from_millis(800),
                "停服取消不得被提交前校验阻塞：{shutdown_elapsed:?}"
            );
            assert!(shutdown_elapsed < watchdog_fallback);
            assert!(!barrier.watchdog_triggered(), "停服排空应早于 5s 兜底触发");
            assert_eq!(
                manager.available_blocking_permits_for_test(),
                protocol::MAX_BLOCKING_TASKS - 1
            );

            barrier.release();
            assert!(!barrier.watchdog_triggered(), "主动释放应早于 5s 兜底触发");
            let _ = req_task.await;
            wait_until(
                || manager.available_blocking_permits_for_test() == protocol::MAX_BLOCKING_TASKS,
                Duration::from_secs(2),
            )
            .await;

            let exports_dir = ctx.paths.data_dir.join("exports");
            assert!(!exports_dir.join("PRECHECK-SHUTDOWN.sup").exists());
            let leftovers: Vec<_> = match std::fs::read_dir(&exports_dir) {
                Ok(entries) => entries
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                    .collect(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(error) => panic!("读取 exports 目录失败：{error}"),
            };
            assert!(leftovers.is_empty(), "释放屏障后不应残留临时文件");
            protocol::clear_export_test_hooks(&job_id);
        }
    }
}
