//! 本机 Streamable HTTP MCP 服务端（零新增依赖）。
//!
//! - 仅监听 `127.0.0.1`，提供 `GET /health` 与 `POST /mcp`；
//! - 配置持久化到 `<data_dir>/mcp-settings.json`，支持原子落盘与损坏回退；
//! - 管理器在调用方的应用级 Tokio runtime 上运行监听任务，停止/重启仅通过
//!   `tokio::sync::watch` 关闭 `TcpListener` accept 循环，不销毁 runtime。

pub mod protocol;

use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};
use tokio::task::JoinSet;

use crate::paths::AppPaths;
use crate::pgs::PgsJobManager;

pub const MCP_SETTINGS_FILE: &str = "mcp-settings.json";
pub const DEFAULT_MCP_PORT: u16 = 8901;
pub const MIN_MCP_PORT: u16 = 1024;
pub const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
/// POST /mcp 解码后的正文字节上限（覆盖 PGS 默认 10 MB ASS 上限）。
pub const MAX_HTTP_BODY_BYTES: usize = 12 * 1024 * 1024;
/// chunked 线上累计字节上限（含分块头、CRLF 与 trailer）。
pub const MAX_HTTP_CHUNKED_WIRE_BYTES: usize = 13 * 1024 * 1024;
pub const MAX_HTTP_CHUNK_SIZE_LINE_BYTES: usize = 256;
pub const MAX_HTTP_TRAILER_BYTES: usize = 4 * 1024;
pub const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(15);
pub const RESPONSE_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
pub const MAX_CONCURRENT_CONNECTIONS: usize = 32;
/// 主并发信号量耗尽时，允许同时处理 503 拒绝响应的最大连接数。
pub const MAX_REJECT_CONNECTIONS: usize = 8;
/// 过载拒绝响应最多等待时间。
pub const REJECT_RESPONSE_TIMEOUT: Duration = Duration::from_millis(500);
/// 停服后等待在途连接完成的最长时间。
pub const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
/// 单次 `/mcp` JSON-RPC/工具分发执行超时。
pub const MCP_DISPATCH_TIMEOUT: Duration = Duration::from_secs(60);

type AuthToken = Arc<RwLock<Option<String>>>;

/// 持久化的 MCP 服务设置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct McpSettings {
    pub enabled: bool,
    pub auto_start: bool,
    pub port: u16,
    pub auth_token: Option<String>,
}

impl Default for McpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_start: false,
            port: DEFAULT_MCP_PORT,
            auth_token: None,
        }
    }
}

impl McpSettings {
    /// 校验监听端口在 `1024..=65535`，且非空 `authToken` 不含空白或控制字符。
    pub fn validate(&self) -> Result<(), String> {
        if self.port < MIN_MCP_PORT {
            return Err(format!(
                "MCP 端口必须在 {MIN_MCP_PORT}..=65535 之间（当前为 {}）",
                self.port
            ));
        }
        if let Some(token) = &self.auth_token {
            if !token.is_empty()
                && token
                    .chars()
                    .any(|ch| ch.is_whitespace() || ch.is_control())
            {
                return Err("MCP authToken 不能包含空白或控制字符".to_string());
            }
        }
        Ok(())
    }
}

/// 更新设置时对 MCP Bearer Token 的显式意图。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum McpAuthTokenAction {
    Keep,
    Set { token: String },
    Clear,
}

/// 字段级 MCP 设置更新请求：仅 `Some` 字段参与合并。
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpSettingsUpdate {
    pub enabled: Option<bool>,
    pub auto_start: Option<bool>,
    pub port: Option<u16>,
    pub auth_token_action: Option<McpAuthTokenAction>,
}

fn validate_explicit_auth_token(token: &str) -> Result<(), String> {
    if token.is_empty()
        || token
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err("MCP authToken 不能为空且不能包含空白或控制字符".to_string());
    }
    Ok(())
}

fn effective_auth_token(settings: &McpSettings) -> Option<String> {
    settings
        .auth_token
        .as_deref()
        .filter(|token| !token.is_empty())
        .map(str::to_string)
}

/// 读取 `<data_dir>/mcp-settings.json`；文件不存在、损坏或端口非法时回退默认值。
pub fn load_settings(paths: &AppPaths) -> McpSettings {
    let path = paths.data_dir.join(MCP_SETTINGS_FILE);
    let Ok(bytes) = std::fs::read(&path) else {
        return McpSettings::default();
    };
    match serde_json::from_slice::<McpSettings>(&bytes) {
        Ok(settings) if settings.validate().is_ok() => settings,
        _ => McpSettings::default(),
    }
}

/// 校验后先写同目录临时文件再原子 rename，避免半写损坏。
pub fn save_settings(paths: &AppPaths, settings: &McpSettings) -> Result<(), String> {
    settings.validate()?;
    std::fs::create_dir_all(&paths.data_dir)
        .map_err(|error| format!("创建数据目录失败：{error}"))?;
    let target = paths.data_dir.join(MCP_SETTINGS_FILE);
    let bytes = serde_json::to_vec_pretty(settings)
        .map_err(|error| format!("序列化 MCP 设置失败：{error}"))?;
    let temp_path = paths
        .data_dir
        .join(format!("{MCP_SETTINGS_FILE}.tmp-{}", uuid::Uuid::new_v4()));

    let write_result = (|| -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp_path)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("写入 MCP 设置临时文件失败：{error}"));
    }
    if let Err(error) = std::fs::rename(&temp_path, &target) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("保存 MCP 设置失败：{error}"));
    }
    Ok(())
}

/// 工具摘要（状态接口使用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSummary {
    pub name: String,
    pub description: String,
}

/// MCP 服务状态快照（camelCase，便于直接回传本机桌面设置页）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatusSnapshot {
    pub enabled: bool,
    pub auto_start: bool,
    pub port: u16,
    pub has_auth_token: bool,
    pub running: bool,
    pub endpoint_url: String,
    pub last_error: Option<String>,
    pub tool_count: usize,
    pub tools: Vec<McpToolSummary>,
}

/// 管理器持有的共享业务上下文（不包含任意 URL 代理客户端）。
#[derive(Clone)]
pub struct McpContext {
    pub app_version: String,
    pub paths: AppPaths,
    pub pgs: Arc<PgsJobManager>,
}

struct RuntimeHandle {
    port: u16,
    shutdown_tx: watch::Sender<bool>,
    #[cfg(test)]
    draining_rx: watch::Receiver<bool>,
    task: tokio::task::JoinHandle<()>,
}

struct ManagerState {
    settings: McpSettings,
    runtime: Option<RuntimeHandle>,
    last_error: Option<String>,
}

/// 线程安全管理器；管理方法均为异步并在应用级 Tokio runtime 上运行监听任务。
pub struct McpServerManager {
    ctx: McpContext,
    state: Mutex<ManagerState>,
    op_lock: tokio::sync::Mutex<()>,
    auth_token: AuthToken,
    connections: Arc<Semaphore>,
    reject_connections: Arc<Semaphore>,
    blocking_permits: Arc<Semaphore>,
    dispatch_timeout: Mutex<Duration>,
    shutting_down_app: AtomicBool,
}

impl McpServerManager {
    /// 构造时加载持久化设置，但不自动绑定端口。
    pub fn new(ctx: McpContext) -> Self {
        let settings = load_settings(&ctx.paths);
        let auth_token = effective_auth_token(&settings);
        Self {
            ctx,
            state: Mutex::new(ManagerState {
                settings,
                runtime: None,
                last_error: None,
            }),
            op_lock: tokio::sync::Mutex::new(()),
            auth_token: Arc::new(RwLock::new(auth_token)),
            connections: Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS)),
            reject_connections: Arc::new(Semaphore::new(MAX_REJECT_CONNECTIONS)),
            blocking_permits: Arc::new(Semaphore::new(protocol::MAX_BLOCKING_TASKS)),
            dispatch_timeout: Mutex::new(MCP_DISPATCH_TIMEOUT),
            shutting_down_app: AtomicBool::new(false),
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, ManagerState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn tool_summaries() -> Vec<McpToolSummary> {
        protocol::tool_infos()
            .into_iter()
            .map(|tool| McpToolSummary {
                name: tool.name.to_string(),
                description: tool.description.to_string(),
            })
            .collect()
    }

    fn snapshot_locked(&self, state: &ManagerState) -> McpStatusSnapshot {
        let tools = Self::tool_summaries();
        let running = state.runtime.is_some();
        let port = state
            .runtime
            .as_ref()
            .map(|runtime| runtime.port)
            .unwrap_or(state.settings.port);
        McpStatusSnapshot {
            enabled: state.settings.enabled,
            auto_start: state.settings.auto_start,
            port,
            has_auth_token: effective_auth_token(&state.settings).is_some(),
            running,
            endpoint_url: format!("http://127.0.0.1:{port}/mcp"),
            last_error: state.last_error.clone(),
            tool_count: tools.len(),
            tools,
        }
    }

    fn app_shutting_down(&self) -> bool {
        self.shutting_down_app.load(Ordering::SeqCst)
    }

    /// 同步只读轻量状态快照。
    pub fn status(&self) -> McpStatusSnapshot {
        let state = self.lock_state();
        self.snapshot_locked(&state)
    }

    /// 若持久化设置启用且配置了自动启动，则尝试启动监听；失败仅记录 `last_error`。
    pub async fn auto_start_if_configured(&self) -> McpStatusSnapshot {
        if self.app_shutting_down() {
            return self.status();
        }
        let _op_guard = self.op_lock.lock().await;
        if self.app_shutting_down() {
            return self.status();
        }
        let (settings, already_running) = {
            let state = self.lock_state();
            (state.settings.clone(), state.runtime.is_some())
        };
        if settings.enabled && settings.auto_start && !already_running {
            match bind_local(settings.port).await {
                Ok((listener, bound_port)) => {
                    let token = effective_auth_token(&settings);
                    self.set_auth_token(token);
                    let runtime = self.spawn_listener(listener, bound_port);
                    let mut state = self.lock_state();
                    state.runtime = Some(runtime);
                    state.last_error = None;
                }
                Err(error) => {
                    let mut state = self.lock_state();
                    state.last_error = Some(error);
                }
            }
        }
        self.status()
    }

    /// 校验端口、持久化设置，并按需启动/停止/重启监听。
    ///
    /// 端口切换时先在 `127.0.0.1:<new_port>` 预绑定；绑定失败不停止旧服务、
    /// 不覆盖磁盘配置且保持原运行状态。
    pub async fn update_settings(&self, next: McpSettings) -> Result<McpStatusSnapshot, String> {
        if self.app_shutting_down() {
            return Err("应用正在退出，无法更新 MCP 设置".to_string());
        }
        next.validate()?;
        let _op_guard = self.op_lock.lock().await;
        if self.app_shutting_down() {
            return Err("应用正在退出，无法更新 MCP 设置".to_string());
        }
        self.update_settings_locked(next).await
    }

    /// 按字段级更新意图合并当前已提交设置，再沿用预绑定回滚语义应用。
    pub async fn apply_settings_update(
        &self,
        patch: McpSettingsUpdate,
    ) -> Result<McpStatusSnapshot, String> {
        if self.app_shutting_down() {
            return Err("应用正在退出，无法更新 MCP 设置".to_string());
        }
        let _op_guard = self.op_lock.lock().await;
        if self.app_shutting_down() {
            return Err("应用正在退出，无法更新 MCP 设置".to_string());
        }
        let mut next = self.lock_state().settings.clone();
        if let Some(enabled) = patch.enabled {
            next.enabled = enabled;
        }
        if let Some(auto_start) = patch.auto_start {
            next.auto_start = auto_start;
        }
        if let Some(port) = patch.port {
            next.port = port;
        }
        match patch.auth_token_action {
            None | Some(McpAuthTokenAction::Keep) => {}
            Some(McpAuthTokenAction::Set { token }) => {
                validate_explicit_auth_token(&token)?;
                next.auth_token = Some(token);
            }
            Some(McpAuthTokenAction::Clear) => next.auth_token = None,
        }
        next.validate()?;
        self.update_settings_locked(next).await
    }

    async fn update_settings_locked(
        &self,
        next: McpSettings,
    ) -> Result<McpStatusSnapshot, String> {
        let (runtime_port, has_runtime) = {
            let state = self.lock_state();
            (
                state.runtime.as_ref().map(|runtime| runtime.port),
                state.runtime.is_some(),
            )
        };

        if next.enabled {
            let needs_rebind = !has_runtime || runtime_port != Some(next.port);
            if needs_rebind {
                // 先预绑定新端口；失败则直接返回，旧服务与磁盘配置原封不动。
                let (listener, bound_port) = bind_local(next.port).await?;
                persist_settings(self.ctx.paths.clone(), next.clone()).await?;
                self.stop_runtime().await;
                self.set_auth_token(effective_auth_token(&next));
                let runtime = self.spawn_listener(listener, bound_port);
                let mut state = self.lock_state();
                state.settings = next;
                state.runtime = Some(runtime);
                state.last_error = None;
                return Ok(self.snapshot_locked(&state));
            }

            persist_settings(self.ctx.paths.clone(), next.clone()).await?;
            self.set_auth_token(effective_auth_token(&next));
            let mut state = self.lock_state();
            state.settings = next;
            state.last_error = None;
            Ok(self.snapshot_locked(&state))
        } else {
            persist_settings(self.ctx.paths.clone(), next.clone()).await?;
            self.stop_runtime().await;
            self.set_auth_token(effective_auth_token(&next));
            let mut state = self.lock_state();
            state.settings = next;
            state.runtime = None;
            state.last_error = None;
            Ok(self.snapshot_locked(&state))
        }
    }

    /// 停止监听并等待 accept 任务退出；不永久封口，用户之后仍可重新开启。
    pub async fn shutdown(&self) {
        let _op_guard = self.op_lock.lock().await;
        self.stop_runtime().await;
    }

    /// 应用退出专用封口：先永久拒绝后续启动/更新，再排空停服且不改写磁盘配置。
    pub async fn shutdown_for_app_exit(&self) {
        self.shutting_down_app.store(true, Ordering::SeqCst);
        let _op_guard = self.op_lock.lock().await;
        self.stop_runtime().await;
    }

    /// 内部测试入口：允许 `port == 0` 由操作系统分配随机空闲端口。
    #[cfg(test)]
    pub(crate) async fn start_ephemeral_for_test(
        &self,
    ) -> Result<McpStatusSnapshot, String> {
        let _op_guard = self.op_lock.lock().await;
        self.stop_runtime().await;
        let (listener, bound_port) = bind_local(0).await?;
        let runtime = self.spawn_listener(listener, bound_port);
        let mut state = self.lock_state();
        state.runtime = Some(runtime);
        state.last_error = None;
        Ok(self.snapshot_locked(&state))
    }

    #[cfg(test)]
    pub(crate) async fn start_ephemeral_with_timeout_for_test(
        &self,
        dispatch_timeout: Duration,
    ) -> Result<McpStatusSnapshot, String> {
        {
            let mut guard = self
                .dispatch_timeout
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = dispatch_timeout;
        }
        self.start_ephemeral_for_test().await
    }

    #[cfg(test)]
    pub(crate) fn draining_watch_for_test(&self) -> Option<watch::Receiver<bool>> {
        self.lock_state()
            .runtime
            .as_ref()
            .map(|runtime| runtime.draining_rx.clone())
    }

    #[cfg(test)]
    pub(crate) fn available_blocking_permits_for_test(&self) -> usize {
        self.blocking_permits.available_permits()
    }

    fn set_auth_token(&self, token: Option<String>) {
        let mut guard = self
            .auth_token
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = token;
    }

    fn current_dispatch_timeout(&self) -> Duration {
        *self
            .dispatch_timeout
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    async fn stop_runtime(&self) {
        let runtime = { self.lock_state().runtime.take() };
        if let Some(runtime) = runtime {
            let _ = runtime.shutdown_tx.send(true);
            let mut task = runtime.task;
            if tokio::time::timeout(Duration::from_secs(5), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
    }

    fn spawn_listener(&self, listener: TcpListener, port: u16) -> RuntimeHandle {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (draining_tx, _draining_rx) = watch::channel(false);
        let ctx = self.ctx.clone();
        let connections = Arc::clone(&self.connections);
        let reject_connections = Arc::clone(&self.reject_connections);
        let blocking_permits = Arc::clone(&self.blocking_permits);
        let auth_token = Arc::clone(&self.auth_token);
        let dispatch_timeout = self.current_dispatch_timeout();
        let task = tokio::spawn(serve(
            listener,
            ctx,
            connections,
            reject_connections,
            blocking_permits,
            auth_token,
            shutdown_rx,
            draining_tx,
            dispatch_timeout,
        ));
        RuntimeHandle {
            port,
            shutdown_tx,
            #[cfg(test)]
            draining_rx: _draining_rx,
            task,
        }
    }
}

async fn bind_local(port: u16) -> Result<(TcpListener, u16), String> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| format!("绑定 127.0.0.1:{port} 失败：{error}"))?;
    let bound_port = listener
        .local_addr()
        .map_err(|error| format!("读取 MCP 监听端口失败：{error}"))?
        .port();
    Ok((listener, bound_port))
}

async fn persist_settings(paths: AppPaths, settings: McpSettings) -> Result<(), String> {
    tokio::task::spawn_blocking(move || save_settings(&paths, &settings))
        .await
        .map_err(|error| format!("保存 MCP 设置任务失败：{error}"))?
}

#[allow(clippy::too_many_arguments)]
async fn serve(
    listener: TcpListener,
    ctx: McpContext,
    connections: Arc<Semaphore>,
    reject_connections: Arc<Semaphore>,
    blocking_permits: Arc<Semaphore>,
    auth_token: AuthToken,
    mut shutdown: watch::Receiver<bool>,
    draining_tx: watch::Sender<bool>,
    dispatch_timeout: Duration,
) {
    let mut tasks: JoinSet<()> = JoinSet::new();
    let server_cancel = protocol::CancelSource::new();
    loop {
        // 每次 accept 循环唤醒都顺带回收已结束连接，避免 JoinSet 条目持续堆积。
        while tasks.try_join_next().is_some() {}
        if *shutdown.borrow() {
            break;
        }
        tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((mut stream, _address)) => {
                        match connections.clone().try_acquire_owned() {
                            Ok(permit) => {
                                let ctx = ctx.clone();
                                let auth_token = Arc::clone(&auth_token);
                                let connection_shutdown = shutdown.clone();
                                let blocking_permits = Arc::clone(&blocking_permits);
                                let server_cancel = server_cancel.clone();
                                tasks.spawn(async move {
                                    let _permit = permit;
                                    handle_connection(
                                        stream,
                                        ctx,
                                        auth_token,
                                        connection_shutdown,
                                        blocking_permits,
                                        server_cancel,
                                        dispatch_timeout,
                                    )
                                    .await;
                                });
                            }
                            Err(_) => {
                                // 过载拒绝同样有界：最多 8 个拒绝任务，每个短超时 500ms 回 503。
                                match reject_connections.clone().try_acquire_owned() {
                                    Ok(reject_permit) => {
                                        tasks.spawn(async move {
                                            let _reject_permit = reject_permit;
                                            let _ = tokio::time::timeout(
                                                REJECT_RESPONSE_TIMEOUT,
                                                send_response(
                                                    &mut stream,
                                                    503,
                                                    &[("Retry-After", "1")],
                                                    Some(br#"{"error":"too_many_connections"}"#),
                                                ),
                                            )
                                            .await;
                                        });
                                    }
                                    Err(_) => {
                                        // 连拒绝并发也已耗尽：直接关闭连接，不派生无界任务。
                                        drop(stream);
                                    }
                                }
                            }
                        }
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                }
            }
        }
    }

    // 进入排空前先显式释放监听套接字，确保旧端口不再完成新 TCP 握手。
    drop(listener);
    let _ = draining_tx.send(true);

    // 停服：限时等待已准入请求完成；超时后同步取消未提交操作并中止剩余连接。
    let drain = async {
        while tasks.join_next().await.is_some() {}
    };
    if tokio::time::timeout(SHUTDOWN_DRAIN_TIMEOUT, drain)
        .await
        .is_err()
    {
        server_cancel.cancel();
        let grace = async {
            while tasks.join_next().await.is_some() {}
        };
        if tokio::time::timeout(Duration::from_millis(50), grace)
            .await
            .is_err()
        {
            tasks.abort_all();
            while tasks.join_next().await.is_some() {}
        }
    }
}

struct RequestHead {
    method: String,
    path: String,
    headers: HashMap<String, Vec<String>>,
    leftover: Vec<u8>,
}

#[derive(Clone, Copy)]
enum BodyFraming {
    None,
    ContentLength(usize),
    Chunked,
}

enum Route {
    Health,
    McpPost,
    MethodNotAllowed(&'static str),
    NotFound,
}

enum HttpError {
    Closed,
    Io,
    BadRequest,
    HeadersTooLarge,
    PayloadTooLarge,
    UnsupportedTransferEncoding,
    ExpectationFailed,
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn is_header_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

async fn read_head(stream: &mut TcpStream) -> Result<RequestHead, HttpError> {
    let mut buffer: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(index) = find_subsequence(&buffer, b"\r\n\r\n") {
            if index > MAX_HTTP_HEADER_BYTES {
                return Err(HttpError::HeadersTooLarge);
            }
            break index;
        }
        if buffer.len() > MAX_HTTP_HEADER_BYTES {
            return Err(HttpError::HeadersTooLarge);
        }
        let read = stream.read(&mut chunk).await.map_err(|_| HttpError::Io)?;
        if read == 0 {
            if buffer.is_empty() {
                return Err(HttpError::Closed);
            }
            return Err(HttpError::BadRequest);
        }
        buffer.extend_from_slice(&chunk[..read]);
    };

    let head_text =
        std::str::from_utf8(&buffer[..header_end]).map_err(|_| HttpError::BadRequest)?;
    let mut lines = head_text.split("\r\n");
    let request_line = lines.next().ok_or(HttpError::BadRequest)?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .filter(|part| !part.is_empty())
        .ok_or(HttpError::BadRequest)?
        .to_string();
    let target = parts.next().ok_or(HttpError::BadRequest)?;
    let version = parts.next().ok_or(HttpError::BadRequest)?;
    if parts.next().is_some()
        || !(version == "HTTP/1.1" || version == "HTTP/1.0")
        || !target.starts_with('/')
    {
        return Err(HttpError::BadRequest);
    }

    let mut headers: HashMap<String, Vec<String>> = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = line.split_once(':').ok_or(HttpError::BadRequest)?;
        if name.is_empty() || !name.bytes().all(is_header_name_byte) {
            return Err(HttpError::BadRequest);
        }
        if value
            .bytes()
            .any(|byte| (byte < 0x20 && byte != b'\t') || byte == 0x7f)
        {
            return Err(HttpError::BadRequest);
        }
        headers
            .entry(name.to_ascii_lowercase())
            .or_default()
            .push(value.trim().to_string());
    }

    let path = target.split('?').next().unwrap_or(target).to_string();
    let leftover = buffer[header_end + 4..].to_vec();
    Ok(RequestHead {
        method,
        path,
        headers,
        leftover,
    })
}

fn first_header<'a>(headers: &'a HashMap<String, Vec<String>>, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|values| values.first())
        .map(String::as_str)
}

fn validate_framing(headers: &HashMap<String, Vec<String>>) -> Result<BodyFraming, HttpError> {
    for name in [
        "host",
        "origin",
        "content-length",
        "transfer-encoding",
        "authorization",
        "expect",
    ] {
        if headers
            .get(name)
            .map(|values| values.len() > 1)
            .unwrap_or(false)
        {
            return Err(HttpError::BadRequest);
        }
    }

    let has_te = headers.contains_key("transfer-encoding");
    let has_cl = headers.contains_key("content-length");
    if has_te && has_cl {
        return Err(HttpError::BadRequest);
    }
    if has_te {
        let raw = first_header(headers, "transfer-encoding").unwrap_or("");
        if raw.trim().eq_ignore_ascii_case("chunked") {
            return Ok(BodyFraming::Chunked);
        }
        return Err(HttpError::UnsupportedTransferEncoding);
    }
    if has_cl {
        let raw = first_header(headers, "content-length")
            .unwrap_or("")
            .trim();
        if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(HttpError::BadRequest);
        }
        let length: u64 = raw.parse().map_err(|_| HttpError::BadRequest)?;
        if length > MAX_HTTP_BODY_BYTES as u64 {
            return Err(HttpError::PayloadTooLarge);
        }
        return Ok(BodyFraming::ContentLength(length as usize));
    }
    Ok(BodyFraming::None)
}

fn expect_continue(headers: &HashMap<String, Vec<String>>) -> Result<bool, HttpError> {
    let Some(raw) = first_header(headers, "expect") else {
        return Ok(false);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    if trimmed
        .split(',')
        .all(|part| part.trim().eq_ignore_ascii_case("100-continue"))
    {
        Ok(true)
    } else {
        Err(HttpError::ExpectationFailed)
    }
}

async fn read_body(
    stream: &mut TcpStream,
    framing: BodyFraming,
    leftover: Vec<u8>,
) -> Result<Vec<u8>, HttpError> {
    match framing {
        BodyFraming::None => Ok(Vec::new()),
        BodyFraming::ContentLength(length) => read_content_length_body(stream, length, leftover).await,
        BodyFraming::Chunked => read_chunked_body(stream, leftover).await,
    }
}

async fn read_content_length_body(
    stream: &mut TcpStream,
    length: usize,
    mut leftover: Vec<u8>,
) -> Result<Vec<u8>, HttpError> {
    if leftover.len() > length {
        leftover.truncate(length);
    }
    let mut body = leftover;
    let mut chunk = [0u8; 8192];
    while body.len() < length {
        let read = stream.read(&mut chunk).await.map_err(|_| HttpError::Io)?;
        if read == 0 {
            return Err(HttpError::BadRequest);
        }
        let remaining = length - body.len();
        let take = read.min(remaining);
        body.extend_from_slice(&chunk[..take]);
    }
    Ok(body)
}

async fn read_more_chunked(
    stream: &mut TcpStream,
    buffer: &mut Vec<u8>,
    wire_total: &mut usize,
    chunk: &mut [u8; 8192],
) -> Result<(), HttpError> {
    let read = stream.read(chunk).await.map_err(|_| HttpError::Io)?;
    if read == 0 {
        return Err(HttpError::BadRequest);
    }
    *wire_total = (*wire_total).saturating_add(read);
    if *wire_total > MAX_HTTP_CHUNKED_WIRE_BYTES {
        return Err(HttpError::PayloadTooLarge);
    }
    buffer.extend_from_slice(&chunk[..read]);
    Ok(())
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    initial: Vec<u8>,
) -> Result<Vec<u8>, HttpError> {
    let mut buffer = initial;
    let mut wire_total = buffer.len();
    if wire_total > MAX_HTTP_CHUNKED_WIRE_BYTES {
        return Err(HttpError::PayloadTooLarge);
    }
    let mut pos = 0usize;
    let mut output = Vec::new();
    let mut chunk = [0u8; 8192];

    loop {
        // 增量偏移扫描 chunk-size 行，避免重复扫描已读字节。
        let mut scan = pos;
        let line_end = loop {
            if scan < pos {
                scan = pos;
            }
            if let Some(relative) = find_subsequence(&buffer[scan..], b"\r\n") {
                let end = scan + relative;
                if end - pos > MAX_HTTP_CHUNK_SIZE_LINE_BYTES {
                    return Err(HttpError::BadRequest);
                }
                break end;
            }
            if buffer.len().saturating_sub(pos) > MAX_HTTP_CHUNK_SIZE_LINE_BYTES + 2 {
                return Err(HttpError::BadRequest);
            }
            scan = buffer.len().saturating_sub(1).max(pos);
            read_more_chunked(stream, &mut buffer, &mut wire_total, &mut chunk).await?;
        };
        let line_text =
            std::str::from_utf8(&buffer[pos..line_end]).map_err(|_| HttpError::BadRequest)?;
        let size_text = line_text.split(';').next().unwrap_or("").trim();
        if size_text.is_empty()
            || size_text.len() > 16
            || !size_text.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(HttpError::BadRequest);
        }
        let chunk_size =
            usize::from_str_radix(size_text, 16).map_err(|_| HttpError::BadRequest)?;
        pos = line_end + 2;

        if chunk_size == 0 {
            let trailer_start = pos;
            loop {
                let line_start = pos;
                let mut trailer_scan = line_start;
                let trailer_end = loop {
                    if trailer_scan < line_start {
                        trailer_scan = line_start;
                    }
                    if let Some(relative) = find_subsequence(&buffer[trailer_scan..], b"\r\n") {
                        let end = trailer_scan + relative;
                        let consumed = end + 2 - trailer_start;
                        if consumed > MAX_HTTP_TRAILER_BYTES {
                            return Err(HttpError::HeadersTooLarge);
                        }
                        break end;
                    }
                    if buffer.len().saturating_sub(trailer_start) > MAX_HTTP_TRAILER_BYTES + 2 {
                        return Err(HttpError::HeadersTooLarge);
                    }
                    trailer_scan = buffer.len().saturating_sub(1).max(line_start);
                    read_more_chunked(stream, &mut buffer, &mut wire_total, &mut chunk).await?;
                };
                let is_blank = trailer_end == line_start;
                pos = trailer_end + 2;
                if is_blank {
                    return Ok(output);
                }
            }
        }

        if chunk_size > MAX_HTTP_BODY_BYTES
            || output.len().saturating_add(chunk_size) > MAX_HTTP_BODY_BYTES
        {
            return Err(HttpError::PayloadTooLarge);
        }
        let needed = pos
            .checked_add(chunk_size)
            .and_then(|value| value.checked_add(2))
            .ok_or(HttpError::PayloadTooLarge)?;
        while buffer.len() < needed {
            read_more_chunked(stream, &mut buffer, &mut wire_total, &mut chunk).await?;
        }
        if &buffer[pos + chunk_size..pos + chunk_size + 2] != b"\r\n" {
            return Err(HttpError::BadRequest);
        }
        output.extend_from_slice(&buffer[pos..pos + chunk_size]);
        pos = needed;
        if pos > 64 * 1024 {
            buffer.drain(..pos);
            pos = 0;
        }
    }
}

fn is_allowed_host(raw: &str) -> bool {
    let host = raw.trim().to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    let (name, port) = match host.rsplit_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host.as_str(), None),
    };
    if !matches!(name, "127.0.0.1" | "localhost") {
        return false;
    }
    if let Some(port) = port {
        return !port.is_empty()
            && port.chars().all(|ch| ch.is_ascii_digit())
            && port.parse::<u16>().is_ok();
    }
    true
}

fn is_allowed_origin(raw: &str) -> bool {
    let origin = raw.trim().to_ascii_lowercase();
    if origin == "tauri://localhost" {
        return true;
    }
    let rest = if let Some(rest) = origin.strip_prefix("http://127.0.0.1") {
        rest
    } else if let Some(rest) = origin.strip_prefix("http://localhost") {
        rest
    } else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    let Some(port) = rest.strip_prefix(':') else {
        return false;
    };
    !port.is_empty()
        && port.chars().all(|ch| ch.is_ascii_digit())
        && port.parse::<u16>().is_ok()
}

fn security_check(headers: &HashMap<String, Vec<String>>) -> bool {
    let host_ok = first_header(headers, "host")
        .map(is_allowed_host)
        .unwrap_or(false);
    if !host_ok {
        return false;
    }
    match first_header(headers, "origin") {
        Some(origin) => is_allowed_origin(origin),
        None => true,
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right) {
        diff |= a ^ b;
    }
    diff == 0
}

fn authorization_matches(headers: &HashMap<String, Vec<String>>, token: &str) -> bool {
    let Some(raw) = first_header(headers, "authorization") else {
        return false;
    };
    let mut parts = raw.split_whitespace();
    let Some(scheme) = parts.next() else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return false;
    }
    let Some(candidate) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    constant_time_eq(candidate.as_bytes(), token.as_bytes())
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    extra_headers: &[(&str, &str)],
    body: Option<&[u8]>,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        417 => "Expectation Failed",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "OK",
    };
    let body_len = body.map(|bytes| bytes.len()).unwrap_or(0);
    let mut head = String::new();
    head.push_str(&format!("HTTP/1.1 {status} {reason}\r\n"));
    if body.is_some() {
        head.push_str("Content-Type: application/json; charset=utf-8\r\n");
    }
    head.push_str(&format!("Content-Length: {body_len}\r\n"));
    head.push_str("Connection: close\r\n");
    for (name, value) in extra_headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if let Some(body) = body {
        if !body.is_empty() {
            stream.write_all(body).await?;
        }
    }
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

async fn send_response(
    stream: &mut TcpStream,
    status: u16,
    extra_headers: &[(&str, &str)],
    body: Option<&[u8]>,
) {
    let _ = tokio::time::timeout(
        RESPONSE_WRITE_TIMEOUT,
        write_response(stream, status, extra_headers, body),
    )
    .await;
}

async fn write_http_error(stream: &mut TcpStream, error: HttpError) {
    match error {
        HttpError::Closed | HttpError::Io => {}
        HttpError::BadRequest => {
            send_response(stream, 400, &[], Some(br#"{"error":"bad_request"}"#)).await;
        }
        HttpError::HeadersTooLarge => {
            send_response(
                stream,
                431,
                &[],
                Some(br#"{"error":"headers_too_large"}"#),
            )
            .await;
        }
        HttpError::PayloadTooLarge => {
            send_response(
                stream,
                413,
                &[],
                Some(br#"{"error":"payload_too_large"}"#),
            )
            .await;
        }
        HttpError::UnsupportedTransferEncoding => {
            send_response(
                stream,
                501,
                &[],
                Some(br#"{"error":"unsupported_transfer_encoding"}"#),
            )
            .await;
        }
        HttpError::ExpectationFailed => {
            send_response(
                stream,
                417,
                &[],
                Some(br#"{"error":"expectation_failed"}"#),
            )
            .await;
        }
    }
}

async fn send_continue(stream: &mut TcpStream) -> Result<(), HttpError> {
    let write = async {
        stream
            .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
            .await
            .map_err(|_| HttpError::Io)?;
        stream.flush().await.map_err(|_| HttpError::Io)
    };
    match tokio::time::timeout(RESPONSE_WRITE_TIMEOUT, write).await {
        Ok(result) => result,
        Err(_) => Err(HttpError::Io),
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    ctx: McpContext,
    auth_token: AuthToken,
    shutdown_rx: watch::Receiver<bool>,
    blocking_permits: Arc<Semaphore>,
    server_cancel: protocol::CancelSource,
    dispatch_timeout: Duration,
) {
    let deadline = tokio::time::Instant::now() + REQUEST_READ_TIMEOUT;
    let head = match tokio::time::timeout_at(deadline, read_head(&mut stream)).await {
        Ok(Ok(head)) => head,
        Ok(Err(HttpError::Closed)) => return,
        Ok(Err(error)) => {
            write_http_error(&mut stream, error).await;
            return;
        }
        Err(_) => {
            send_response(
                &mut stream,
                408,
                &[],
                Some(br#"{"error":"request_timeout"}"#),
            )
            .await;
            return;
        }
    };

    // 1) 严格头与分帧合法性校验（重复敏感头 / TE+CL / 非法分帧 -> 400）。
    let framing = match validate_framing(&head.headers) {
        Ok(framing) => framing,
        Err(error) => {
            write_http_error(&mut stream, error).await;
            return;
        }
    };

    // 2) Host / Origin 安全边界校验。
    if !security_check(&head.headers) {
        send_response(&mut stream, 403, &[], Some(br#"{"error":"forbidden"}"#)).await;
        return;
    }

    let RequestHead {
        method,
        path,
        headers,
        leftover,
    } = head;

    // 3) `/mcp` 可选 Bearer Token 鉴权（仅配置了非空 token 时启用）。
    if path == "/mcp" {
        let token = {
            let guard = auth_token
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clone()
        };
        if let Some(token) = token {
            if !authorization_matches(&headers, &token) {
                send_response(
                    &mut stream,
                    401,
                    &[("WWW-Authenticate", "Bearer")],
                    Some(br#"{"error":"unauthorized"}"#),
                )
                .await;
                return;
            }
        }
    }

    // 4) 路由与方法校验。
    let route = match (method.as_str(), path.as_str()) {
        ("GET", "/health") => Route::Health,
        ("POST", "/mcp") => Route::McpPost,
        (_, "/health") => Route::MethodNotAllowed("GET"),
        (_, "/mcp") => Route::MethodNotAllowed("POST"),
        _ => Route::NotFound,
    };

    match route {
        Route::Health => {
            let payload = serde_json::json!({
                "ok": true,
                "service": protocol::SERVER_NAME,
                "version": ctx.app_version,
                "running": true
            });
            let bytes =
                serde_json::to_vec(&payload).unwrap_or_else(|_| br#"{"ok":true}"#.to_vec());
            send_response(&mut stream, 200, &[], Some(&bytes)).await;
        }
        Route::MethodNotAllowed(allow) => {
            send_response(&mut stream, 405, &[("Allow", allow)], None).await;
        }
        Route::NotFound => {
            send_response(&mut stream, 404, &[], Some(br#"{"error":"not_found"}"#)).await;
        }
        Route::McpPost => {
            // 5) 全部安全/路由/分帧检查通过后，才处理 Expect 并发送 100 Continue。
            let continue_expected = match expect_continue(&headers) {
                Ok(value) => value,
                Err(error) => {
                    write_http_error(&mut stream, error).await;
                    return;
                }
            };
            if continue_expected {
                if let Err(error) = send_continue(&mut stream).await {
                    write_http_error(&mut stream, error).await;
                    return;
                }
            }

            let body = match tokio::time::timeout_at(
                deadline,
                read_body(&mut stream, framing, leftover),
            )
            .await
            {
                Ok(Ok(body)) => body,
                Ok(Err(error)) => {
                    write_http_error(&mut stream, error).await;
                    return;
                }
                Err(_) => {
                    send_response(
                        &mut stream,
                        408,
                        &[],
                        Some(br#"{"error":"request_timeout"}"#),
                    )
                    .await;
                    return;
                }
            };

            // 在 JSON-RPC 工具分发前再次确认服务尚未停机，关闭分发准入并拒绝旧连接继续派发新任务。
            if *shutdown_rx.borrow() {
                send_response(
                    &mut stream,
                    503,
                    &[("Retry-After", "1")],
                    Some(br#"{"error":"shutting_down"}"#),
                )
                .await;
                return;
            }

            let request_cancel = server_cancel.new_child();
            let control = protocol::DispatchControl::new(
                blocking_permits,
                request_cancel,
                dispatch_timeout,
            );
            let response = protocol::handle_json_rpc_with_control(&ctx, &body, control).await;
            send_response(&mut stream, response.status, &[], response.body.as_deref()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pgs::{
        EngineRenderResult, PgsEngineConfig, PgsEngineError, PgsEngineId, PgsFps, PgsJobInput,
        PgsJobStatus, PgsLimits, PgsRenderer, PgsResolution,
    };
    use serde_json::{json, Value};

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

    fn test_context_with_renderer(renderer: Option<PgsRenderer>) -> (tempfile::TempDir, McpContext) {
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
        let ctx = McpContext {
            app_version: "1.0.0-test".to_string(),
            paths,
            pgs,
        };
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

    async fn post_rpc(client: &reqwest::Client, url: &str, body: Value) -> reqwest::Response {
        client
            .post(url)
            .json(&body)
            .send()
            .await
            .expect("send rpc request")
    }

    async fn call_tool(
        client: &reqwest::Client,
        url: &str,
        name: &str,
        arguments: Value,
    ) -> Value {
        let response = post_rpc(
            client,
            url,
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

    async fn raw_request(port: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect raw");
        stream
            .write_all(request.as_bytes())
            .await
            .expect("write raw request");
        let mut response = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut response))
            .await;
        String::from_utf8_lossy(&response).into_owned()
    }

    #[test]
    fn settings_persist_and_recover_from_corruption() {
        let (_dir, ctx) = test_context();
        let paths = &ctx.paths;
        assert_eq!(load_settings(paths), McpSettings::default());
        assert_eq!(McpSettings::default().port, 8901);
        assert_eq!(McpSettings::default().auth_token, None);

        let saved = McpSettings {
            enabled: true,
            auto_start: true,
            port: 9123,
            auth_token: Some("local-secret".to_string()),
        };
        save_settings(paths, &saved).expect("save settings");
        assert_eq!(load_settings(paths), saved);
        let raw = std::fs::read_to_string(paths.data_dir.join(MCP_SETTINGS_FILE)).unwrap();
        assert!(raw.contains("\"autoStart\""));
        assert!(raw.contains("\"enabled\""));
        assert!(raw.contains("\"port\""));
        assert!(raw.contains("\"authToken\""));
        assert!(raw.contains("\"local-secret\""));
        let leftovers: Vec<_> = std::fs::read_dir(&paths.data_dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "原子写后不应残留临时文件");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(paths.data_dir.join(MCP_SETTINGS_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "MCP 配置文件应仅当前用户可读写");
        }

        // 兼容旧配置：缺少 authToken 时默认 None。
        std::fs::write(
            paths.data_dir.join(MCP_SETTINGS_FILE),
            br#"{"enabled":true,"autoStart":false,"port":9124}"#,
        )
        .unwrap();
        let legacy = load_settings(paths);
        assert_eq!(legacy.port, 9124);
        assert_eq!(legacy.auth_token, None);

        let invalid = McpSettings {
            enabled: true,
            auto_start: false,
            port: 80,
            auth_token: None,
        };
        assert!(save_settings(paths, &invalid).is_err());
        assert_eq!(load_settings(paths).port, 9124);

        // 含空白/控制字符的 authToken 保存与加载均视为无效。
        let bad_token = McpSettings {
            enabled: true,
            auto_start: false,
            port: 9124,
            auth_token: Some("bad token".to_string()),
        };
        assert!(bad_token.validate().is_err());
        assert!(save_settings(paths, &bad_token).is_err());
        let mut control_token = bad_token.clone();
        control_token.auth_token = Some("bad\ntoken".to_string());
        assert!(save_settings(paths, &control_token).is_err());
        assert_eq!(load_settings(paths).port, 9124);
        std::fs::write(
            paths.data_dir.join(MCP_SETTINGS_FILE),
            br#"{"enabled":true,"autoStart":false,"port":9124,"authToken":"bad token"}"#,
        )
        .unwrap();
        let loaded_invalid_token = load_settings(paths);
        assert_eq!(loaded_invalid_token.auth_token, None);
        assert_eq!(loaded_invalid_token, McpSettings::default());

        std::fs::write(paths.data_dir.join(MCP_SETTINGS_FILE), b"{broken").unwrap();
        assert_eq!(load_settings(paths), McpSettings::default());

        std::fs::write(
            paths.data_dir.join(MCP_SETTINGS_FILE),
            br#"{"enabled":true,"autoStart":true,"port":80}"#,
        )
        .unwrap();
        assert_eq!(load_settings(paths), McpSettings::default());
    }

    #[tokio::test]
    async fn end_to_end_http_mcp_protocol_tools_batch_and_security() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let started = manager
            .start_ephemeral_for_test()
            .await
            .expect("start ephemeral");
        assert!(started.running);
        assert_ne!(started.port, 0);
        assert_eq!(started.tool_count, 11);
        assert_eq!(started.tools.len(), 11);
        let base = format!("http://127.0.0.1:{}", started.port);
        let url = format!("{base}/mcp");
        assert_eq!(started.endpoint_url, url);

        let client = reqwest::Client::new();

        let health = client.get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(health.status().as_u16(), 200);
        let health_json: Value = health.json().await.unwrap();
        assert_eq!(health_json["ok"].as_bool(), Some(true));

        let init = post_rpc(
            &client,
            &url,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "test", "version": "1"}
                }
            }),
        )
        .await;
        assert_eq!(init.status().as_u16(), 200);
        let init_json: Value = init.json().await.unwrap();
        assert_eq!(init_json["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init_json["result"]["serverInfo"]["name"], "subtitle-master");
        assert_eq!(init_json["result"]["serverInfo"]["version"], ctx.app_version);
        assert!(init_json["result"]["capabilities"]["tools"].is_object());

        let bad_init = post_rpc(
            &client,
            &url,
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "initialize",
                "params": []
            }),
        )
        .await;
        let bad_init_json: Value = bad_init.json().await.unwrap();
        assert_eq!(bad_init_json["error"]["code"].as_i64(), Some(-32602));

        let notified = post_rpc(
            &client,
            &url,
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        )
        .await;
        assert_eq!(notified.status().as_u16(), 202);
        assert!(notified.text().await.unwrap().is_empty());

        let listed = post_rpc(
            &client,
            &url,
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        )
        .await;
        let listed_json: Value = listed.json().await.unwrap();
        let tools = listed_json["result"]["tools"].as_array().expect("tools array");
        assert_eq!(tools.len(), 11);
        for tool in tools {
            assert!(tool["name"].as_str().is_some());
            assert!(tool["description"].as_str().is_some_and(|text| !text.is_empty()));
            assert_eq!(tool["inputSchema"]["type"], "object");
        }
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        for expected in [
            "subtitle_app_info",
            "subtitle_list_fonts",
            "subtitle_clean_srt",
            "subtitle_srt_to_ass",
            "subtitle_pgs_capabilities",
            "subtitle_pgs_normalize_ass",
            "subtitle_pgs_check_fonts",
            "subtitle_pgs_create_job",
            "subtitle_pgs_get_job",
            "subtitle_pgs_cancel_job",
            "subtitle_pgs_save_job_sup",
        ] {
            assert!(names.contains(&expected), "缺少工具 {expected}");
        }
        assert!(!names.contains(&"subtitle_llm_complete"));
        let save_schema = tools
            .iter()
            .find(|tool| tool["name"] == "subtitle_pgs_save_job_sup")
            .expect("save schema");
        assert!(save_schema["inputSchema"]["properties"]["fileName"].is_object());
        assert!(save_schema["inputSchema"]["properties"]["overwrite"].is_object());
        assert!(save_schema["inputSchema"]["properties"].get("destPath").is_none());

        let info = tool_payload(&call_tool(&client, &url, "subtitle_app_info", json!({})).await);
        assert_eq!(info["appVersion"], ctx.app_version);
        assert_eq!(info["toolCount"], 11);
        assert_eq!(info["portable"], true);

        let cleaned = tool_payload(
            &call_tool(
                &client,
                &url,
                "subtitle_clean_srt",
                json!({"srt": "1\n00:00:01,000 --> 00:00:02,000\n<i>[music]</i> Hello\n"}),
            )
            .await,
        );
        assert!(cleaned["srt"].as_str().unwrap().contains("Hello"));
        assert!(!cleaned["srt"].as_str().unwrap().contains("music"));
        assert_eq!(cleaned["cleanedCueCount"], 1);

        let ass = tool_payload(
            &call_tool(
                &client,
                &url,
                "subtitle_srt_to_ass",
                json!({"srt": "1\n00:00:01,000 --> 00:00:02,000\nHello\n"}),
            )
            .await,
        );
        assert!(ass["ass"].as_str().unwrap().contains("[Script Info]"));
        assert_eq!(ass["dialogueCount"], 1);

        let capabilities = tool_payload(
            &call_tool(&client, &url, "subtitle_pgs_capabilities", json!({})).await,
        );
        assert!(capabilities["engines"].is_array());
        assert!(capabilities["limits"].is_object());

        let normalized = tool_payload(
            &call_tool(
                &client,
                &url,
                "subtitle_pgs_normalize_ass",
                json!({"assContent": sample_ass()}),
            )
            .await,
        );
        assert_eq!(normalized["valid"], true);
        assert!(normalized["normalizedAss"]
            .as_str()
            .unwrap()
            .contains("&H00FFFFFF,"));
        assert!(!normalized["normalizedAss"]
            .as_str()
            .unwrap()
            .contains("&H00FFFFFF&,"));
        assert!(normalized["sections"].as_array().is_some_and(|items| !items.is_empty()));
        assert!(normalized["fonts"].as_array().is_some_and(|items| !items.is_empty()));
        assert_eq!(normalized["normalizedColorCount"], 1);
        assert_eq!(normalized["styleCount"], 1);

        let checked = tool_payload(
            &call_tool(
                &client,
                &url,
                "subtitle_pgs_check_fonts",
                json!({"assContent": sample_ass()}),
            )
            .await,
        );
        assert!(checked["matched"].is_array());
        assert!(checked["missing"].is_array());
        assert!(checked["availableFonts"].is_array());

        let fonts = tool_payload(&call_tool(&client, &url, "subtitle_list_fonts", json!({})).await);
        assert!(fonts["fonts"].is_array());
        assert!(fonts["dirs"].is_object());

        let missing_job = call_tool(&client, &url, "subtitle_pgs_get_job", json!({"id": "nope"})).await;
        assert_eq!(missing_job["isError"].as_bool(), Some(true));
        assert!(missing_job["content"][0]["text"].as_str().unwrap().contains("不存在"));

        // 无参工具拒绝未知字段 -32602。
        let unknown_arg = post_rpc(
            &client,
            &url,
            json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": {"name": "subtitle_app_info", "arguments": {"unexpected": 1}}
            }),
        )
        .await;
        let unknown_arg_json: Value = unknown_arg.json().await.unwrap();
        assert_eq!(unknown_arg_json["error"]["code"].as_i64(), Some(-32602));

        let unknown_tool = post_rpc(
            &client,
            &url,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "subtitle_missing", "arguments": {}}
            }),
        )
        .await;
        let unknown_tool_json: Value = unknown_tool.json().await.unwrap();
        assert_eq!(unknown_tool_json["error"]["code"].as_i64(), Some(-32602));

        let bad_json = client
            .post(&url)
            .header("Content-Type", "application/json")
            .body("{not valid json")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_json.status().as_u16(), 200);
        let bad_json_value: Value = bad_json.json().await.unwrap();
        assert_eq!(bad_json_value["error"]["code"].as_i64(), Some(-32700));

        let invalid_request = post_rpc(&client, &url, json!({"jsonrpc": "2.0", "id": 4})).await;
        let invalid_request_json: Value = invalid_request.json().await.unwrap();
        assert_eq!(invalid_request_json["error"]["code"].as_i64(), Some(-32600));

        let unknown_method = post_rpc(
            &client,
            &url,
            json!({"jsonrpc": "2.0", "id": 5, "method": "does/not/exist"}),
        )
        .await;
        let unknown_method_json: Value = unknown_method.json().await.unwrap();
        assert_eq!(unknown_method_json["error"]["code"].as_i64(), Some(-32601));

        let invalid_params = post_rpc(
            &client,
            &url,
            json!({"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {}}),
        )
        .await;
        let invalid_params_json: Value = invalid_params.json().await.unwrap();
        assert_eq!(invalid_params_json["error"]["code"].as_i64(), Some(-32602));

        // JSON-RPC batch：全通知 -> 202 空体；含请求 -> JSON 数组；空数组 -> -32600。
        let all_notifications = post_rpc(
            &client,
            &url,
            json!([
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "method": "ping"}
            ]),
        )
        .await;
        assert_eq!(all_notifications.status().as_u16(), 202);
        assert!(all_notifications.text().await.unwrap().is_empty());

        let batch = post_rpc(
            &client,
            &url,
            json!([
                {"jsonrpc": "2.0", "id": 21, "method": "ping"},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 22, "method": "tools/list"}
            ]),
        )
        .await;
        assert_eq!(batch.status().as_u16(), 200);
        let batch_json: Value = batch.json().await.unwrap();
        let batch_items = batch_json.as_array().expect("batch response array");
        assert_eq!(batch_items.len(), 2);
        assert_eq!(batch_items[0]["id"], 21);
        assert_eq!(batch_items[0]["result"], json!({}));
        assert_eq!(batch_items[1]["id"], 22);
        assert_eq!(
            batch_items[1]["result"]["tools"]
                .as_array()
                .map(Vec::len),
            Some(11)
        );

        let empty_batch = post_rpc(&client, &url, json!([])).await;
        let empty_batch_json: Value = empty_batch.json().await.unwrap();
        assert_eq!(empty_batch_json["error"]["code"].as_i64(), Some(-32600));

        // batch 条目超过 32 条直接拒绝。
        let too_many_items: Vec<Value> = (0..=protocol::MAX_JSONRPC_BATCH_ITEMS)
            .map(|id| json!({"jsonrpc": "2.0", "id": id, "method": "ping"}))
            .collect();
        assert_eq!(too_many_items.len(), 33);
        let too_many = post_rpc(&client, &url, Value::Array(too_many_items)).await;
        assert_eq!(too_many.status().as_u16(), 200);
        let too_many_json: Value = too_many.json().await.unwrap();
        assert_eq!(too_many_json["error"]["code"].as_i64(), Some(-32600));

        // 安全防线：外部 Host / Origin 一律 403。
        let bad_host = client
            .get(format!("{base}/health"))
            .header("Host", "evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_host.status().as_u16(), 403);
        let bad_origin = client
            .get(format!("{base}/health"))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_origin.status().as_u16(), 403);
        let allowed_origin = client
            .get(format!("{base}/health"))
            .header("Origin", "http://127.0.0.1:1420")
            .send()
            .await
            .unwrap();
        assert_eq!(allowed_origin.status().as_u16(), 200);
        let tauri_origin = client
            .get(format!("{base}/health"))
            .header("Origin", "tauri://localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(tauri_origin.status().as_u16(), 200);
        let localhost_origin = client
            .get(format!("{base}/health"))
            .header("Origin", "http://localhost:1420")
            .send()
            .await
            .unwrap();
        assert_eq!(localhost_origin.status().as_u16(), 200);

        let get_mcp = client.get(&url).send().await.unwrap();
        assert_eq!(get_mcp.status().as_u16(), 405);
        assert_eq!(
            get_mcp.headers().get("allow").and_then(|value| value.to_str().ok()),
            Some("POST")
        );
        let not_found = client.get(format!("{base}/unknown")).send().await.unwrap();
        assert_eq!(not_found.status().as_u16(), 404);

        manager.shutdown().await;
        assert!(!manager.status().running);
    }

    #[tokio::test]
    async fn save_job_sup_exports_safely_and_enforces_overwrite_and_symlinks() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let started = manager
            .start_ephemeral_for_test()
            .await
            .expect("start ephemeral");
        let url = format!("http://127.0.0.1:{}/mcp", started.port);
        let client = reqwest::Client::new();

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
            "subtitle_pgs_save_job_sup",
            json!({"id": job.id, "fileName": "custom-name.sup", "overwrite": true}),
        )
        .await;
        assert_eq!(overwritten["isError"].as_bool(), Some(false), "{overwritten}");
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
                "subtitle_pgs_save_job_sup",
                json!({"id": job.id, "fileName": "link.sup", "overwrite": true}),
            )
            .await;
            assert_eq!(result["isError"].as_bool(), Some(true), "{result}");
            assert_eq!(std::fs::read(&outside).unwrap(), b"SAFE");
        }

        manager.shutdown().await;
    }

    #[tokio::test]
    async fn optional_bearer_token_and_http_header_hardening() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let port = free_port().await;
        let started = manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port,
                auth_token: Some("s3cret".to_string()),
            })
            .await
            .expect("start with auth");
        assert!(started.running);
        let base = format!("http://127.0.0.1:{port}");
        let mcp_url = format!("{base}/mcp");
        let client = reqwest::Client::new();

        // /health 不受 /mcp Bearer 鉴权限制。
        let health = client.get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(health.status().as_u16(), 200);

        let missing = post_rpc(
            &client,
            &mcp_url,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(missing.status().as_u16(), 401);
        assert_eq!(
            missing
                .headers()
                .get("www-authenticate")
                .and_then(|value| value.to_str().ok()),
            Some("Bearer")
        );

        let wrong = client
            .post(&mcp_url)
            .bearer_auth("wrong")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status().as_u16(), 401);

        let ok = client
            .post(&mcp_url)
            .bearer_auth("s3cret")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status().as_u16(), 200);

        // 重复敏感头、TE+CL 等严格头校验返回 400，非法 TE 返回 501。
        let duplicate_host = raw_request(
            port,
            &format!(
                "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nHost: localhost\r\n\r\n"
            ),
        )
        .await;
        assert!(
            duplicate_host.starts_with("HTTP/1.1 400"),
            "{duplicate_host}"
        );

        let duplicate_cl = raw_request(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        )
        .await;
        assert!(duplicate_cl.starts_with("HTTP/1.1 400"), "{duplicate_cl}");

        let duplicate_origin = raw_request(
            port,
            &format!(
                "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://localhost\r\nOrigin: http://127.0.0.1\r\n\r\n"
            ),
        )
        .await;
        assert!(
            duplicate_origin.starts_with("HTTP/1.1 400"),
            "{duplicate_origin}"
        );

        let te_and_cl = raw_request(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
            ),
        )
        .await;
        assert!(te_and_cl.starts_with("HTTP/1.1 400"), "{te_and_cl}");

        let duplicate_te = raw_request(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
            ),
        )
        .await;
        assert!(duplicate_te.starts_with("HTTP/1.1 400"), "{duplicate_te}");

        let unsupported_te = raw_request(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nTransfer-Encoding: gzip\r\n\r\n"
            ),
        )
        .await;
        assert!(
            unsupported_te.starts_with("HTTP/1.1 501"),
            "{unsupported_te}"
        );

        // 安全校验失败时不得提前发送 100 Continue。
        let expect_bad_origin = raw_request(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n"
            ),
        )
        .await;
        assert!(
            expect_bad_origin.starts_with("HTTP/1.1 403"),
            "{expect_bad_origin}"
        );
        assert!(!expect_bad_origin.contains("100 Continue"));

        // 同端口热更新 token，无需重启监听。
        let rotated = manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port,
                auth_token: Some("rotated".to_string()),
            })
            .await
            .expect("rotate token");
        assert!(rotated.running);
        assert_eq!(rotated.port, port);
        let old_token = client
            .post(&mcp_url)
            .bearer_auth("s3cret")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(old_token.status().as_u16(), 401);
        let new_token = client
            .post(&mcp_url)
            .bearer_auth("rotated")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(new_token.status().as_u16(), 200);

        // 清空 token 后恢复开箱即用（无 Authorization 也可调用）。
        manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port,
                auth_token: None,
            })
            .await
            .expect("clear token");
        let no_auth = post_rpc(
            &client,
            &mcp_url,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(no_auth.status().as_u16(), 200);

        manager.shutdown().await;
    }

    #[tokio::test]
    async fn http_supports_chunked_expect_continue_and_limits() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx);
        let started = manager
            .start_ephemeral_for_test()
            .await
            .expect("start ephemeral");
        let port = started.port;

        // Transfer-Encoding: chunked
        {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let body = r#"{"jsonrpc":"2.0","id":11,"method":"ping"}"#;
            let (first, second) = body.split_at(12);
            let request = format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{first}\r\n{:x}\r\n{second}\r\n0\r\n\r\n",
                first.len(),
                second.len()
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut response = Vec::new();
            tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut response))
                .await
                .expect("chunked response timeout")
                .unwrap();
            let text = String::from_utf8_lossy(&response);
            assert!(text.starts_with("HTTP/1.1 200 OK"), "响应：{text}");
            let body_text = text.split("\r\n\r\n").nth(1).unwrap_or("");
            let value: Value = serde_json::from_str(body_text).expect("chunked json body");
            assert_eq!(value["id"], 11);
            assert_eq!(value["result"], json!({}));
        }

        // Expect: 100-continue
        {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let body = r#"{"jsonrpc":"2.0","id":12,"method":"ping"}"#;
            let head = format!(
                "POST /mcp HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nExpect: 100-continue\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).await.unwrap();
            let mut interim = [0u8; 64];
            let read = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut interim))
                .await
                .expect("100 continue timeout")
                .unwrap();
            let interim_text = String::from_utf8_lossy(&interim[..read]);
            assert!(
                interim_text.starts_with("HTTP/1.1 100 Continue\r\n\r\n"),
                "中间响应：{interim_text}"
            );
            stream.write_all(body.as_bytes()).await.unwrap();
            let mut response = Vec::new();
            tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut response))
                .await
                .expect("expect response timeout")
                .unwrap();
            let text = String::from_utf8_lossy(&response);
            assert!(text.starts_with("HTTP/1.1 200 OK"), "响应：{text}");
            let body_text = text.split("\r\n\r\n").nth(1).unwrap_or("");
            let value: Value = serde_json::from_str(body_text).expect("expect json body");
            assert_eq!(value["id"], 12);
        }

        // 超过 12MB 的 Content-Length 直接 413。
        {
            let oversized = MAX_HTTP_BODY_BYTES + 1;
            let response = raw_request(
                port,
                &format!(
                    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {oversized}\r\n\r\n"
                ),
            )
            .await;
            assert!(
                response.starts_with("HTTP/1.1 413 Payload Too Large"),
                "响应：{response}"
            );
        }

        // 单 chunk-size 行超过 256 字节直接 400。
        {
            let huge_line = "a".repeat(MAX_HTTP_CHUNK_SIZE_LINE_BYTES + 10);
            let response = raw_request(
                port,
                &format!(
                    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nTransfer-Encoding: chunked\r\n\r\n{huge_line}\r\n"
                ),
            )
            .await;
            assert!(response.starts_with("HTTP/1.1 400"), "响应：{response}");
        }

        // trailer 累计超过 4KB 返回 431。
        {
            let big_trailer = "X-Trailer: ".to_string() + &"x".repeat(MAX_HTTP_TRAILER_BYTES + 16);
            let response = raw_request(
                port,
                &format!(
                    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n{big_trailer}"
                ),
            )
            .await;
            assert!(
                response.starts_with("HTTP/1.1 431"),
                "响应：{response}"
            );
        }

        manager.shutdown().await;
    }

// __TESTS_MORE2__

    #[tokio::test]
    async fn port_switch_bind_failure_rolls_back_and_keeps_old_service() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let port_a = free_port().await;
        let started = manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port: port_a,
                auth_token: None,
            })
            .await
            .expect("start on port A");
        assert!(started.running);
        assert_eq!(started.port, port_a);
        assert_eq!(load_settings(&ctx.paths).port, port_a);

        // 占用目标端口 B。
        let blocker = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port_b = blocker.local_addr().unwrap().port();
        assert_ne!(port_a, port_b);

        let failed = manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port: port_b,
                auth_token: None,
            })
            .await;
        assert!(failed.is_err(), "端口冲突应返回错误");
        let status = manager.status();
        assert!(status.running, "旧服务必须保留");
        assert_eq!(status.port, port_a);
        assert_eq!(load_settings(&ctx.paths).port, port_a, "失败不得覆盖磁盘配置");

        let client = reqwest::Client::new();
        let health = client
            .get(format!("http://127.0.0.1:{port_a}/health"))
            .send()
            .await
            .expect("old service still alive");
        assert_eq!(health.status().as_u16(), 200);

        // 关闭阻塞后切换到一个新的可用端口。
        drop(blocker);
        let mut switched: Option<McpStatusSnapshot> = None;
        let mut switched_port = 0u16;
        for _ in 0..5 {
            let candidate = free_port().await;
            match manager
                .update_settings(McpSettings {
                    enabled: true,
                    auto_start: false,
                    port: candidate,
                    auth_token: None,
                })
                .await
            {
                Ok(snapshot) => {
                    switched = Some(snapshot);
                    switched_port = candidate;
                    break;
                }
                Err(error) if error.contains("Address already in use") => continue,
                Err(error) => panic!("switch port failed: {error}"),
            }
        }
        let switched = switched.expect("switch to available port");
        assert!(switched.running);
        assert_eq!(switched.port, switched_port);
        assert_eq!(load_settings(&ctx.paths).port, switched_port);
        let health_b = client
            .get(format!("http://127.0.0.1:{switched_port}/health"))
            .send()
            .await
            .unwrap();
        assert_eq!(health_b.status().as_u16(), 200);

        manager.shutdown().await;
        assert!(!manager.status().running);
    }

    #[tokio::test]
    async fn auto_start_and_bind_failure_records_last_error() {
        let (_dir, ctx) = test_context();
        let port = free_port().await;
        save_settings(
            &ctx.paths,
            &McpSettings {
                enabled: true,
                auto_start: true,
                port,
                auth_token: None,
            },
        )
        .unwrap();
        let manager = McpServerManager::new(ctx.clone());
        let initial = manager.status();
        assert!(!initial.running);
        let started = manager.auto_start_if_configured().await;
        assert!(started.running);
        assert_eq!(started.port, port);
        assert!(started.last_error.is_none());
        manager.shutdown().await;
        assert!(!manager.status().running);

        // 目标端口已被占用时仅记录 last_error，不进入 running。
        let blocker = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let blocked_port = blocker.local_addr().unwrap().port();
        save_settings(
            &ctx.paths,
            &McpSettings {
                enabled: true,
                auto_start: true,
                port: blocked_port,
                auth_token: None,
            },
        )
        .unwrap();
        let failing = McpServerManager::new(ctx);
        let result = failing.auto_start_if_configured().await;
        assert!(!result.running);
        assert!(result.last_error.is_some());
        assert!(failing.status().last_error.is_some());
        drop(blocker);
    }

    #[tokio::test]
    async fn disabling_mcp_does_not_break_other_tokio_tasks() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx);
        let port = free_port().await;
        manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port,
                auth_token: None,
            })
            .await
            .expect("start");
        let (tx, rx) = tokio::sync::oneshot::channel::<u32>();
        let task = tokio::spawn(async move {
            let value = rx.await.unwrap_or(0);
            value + 1
        });
        manager
            .update_settings(McpSettings {
                enabled: false,
                auto_start: false,
                port,
                auth_token: None,
            })
            .await
            .expect("disable");
        assert!(!manager.status().running);
        tx.send(41).unwrap();
        let value = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("runtime 应保持存活")
            .expect("task join");
        assert_eq!(value, 42);

        // 已停用的实例即使 auto_start=true 也不启动。
        let restarted = manager
            .update_settings(McpSettings {
                enabled: false,
                auto_start: true,
                port,
                auth_token: None,
            })
            .await
            .expect("save disabled");
        assert!(!restarted.running);
        let snapshot = manager.auto_start_if_configured().await;
        assert!(!snapshot.running);
    }

    #[tokio::test]
    async fn connection_limit_returns_503_when_exceeded() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx);
        let started = manager
            .start_ephemeral_for_test()
            .await
            .expect("start ephemeral");
        let port = started.port;

        let mut idle = Vec::new();
        for _ in 0..MAX_CONCURRENT_CONNECTIONS {
            let stream = TcpStream::connect(("127.0.0.1", port))
                .await
                .expect("connect idle");
            idle.push(stream);
        }
        // 等待服务端接受这些连接并占用并发许可。
        tokio::time::sleep(Duration::from_millis(150)).await;

        let rejected = raw_request(
            port,
            &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        )
        .await;
        assert!(
            rejected.starts_with("HTTP/1.1 503 Service Unavailable"),
            "超过连接上限应返回 503：{rejected}"
        );

        drop(idle);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let ok = raw_request(
            port,
            &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        )
        .await;
        assert!(ok.starts_with("HTTP/1.1 200 OK"), "释放后应恢复：{ok}");

        manager.shutdown().await;
    }

    #[tokio::test]
    async fn update_settings_rejects_invalid_port_without_touching_state() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let err = manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port: 80,
                auth_token: None,
            })
            .await;
        assert!(err.is_err());
        assert!(!manager.status().running);
        assert!(!ctx.paths.data_dir.join(MCP_SETTINGS_FILE).exists());
    }

    #[tokio::test]
    async fn update_settings_rejects_whitespace_auth_token() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        for bad in ["bad token", "bad\ttoken", "bad\ntoken", "\u{0000}x"] {
            let err = manager
                .update_settings(McpSettings {
                    enabled: true,
                    auto_start: false,
                    port: 9123,
                    auth_token: Some(bad.to_string()),
                })
                .await;
            assert!(err.is_err(), "含空白/控制字符 token 应被拒绝：{bad:?}");
            assert!(!manager.status().running);
            assert!(!ctx.paths.data_dir.join(MCP_SETTINGS_FILE).exists());
        }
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
    async fn save_job_sup_rejects_directory_identity_change_without_touching_replacement_or_original()
    {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let started = manager
            .start_ephemeral_for_test()
            .await
            .expect("start ephemeral");
        let url = format!("http://127.0.0.1:{}/mcp", started.port);
        let client = reqwest::Client::new();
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
                    std::fs::write(exports_path.join("sentinel.txt"), b"KEEP-REPLACEMENT")
                        .unwrap();
                    std::fs::write(exports_path.join(fixed_temp), b"REPLACEMENT-TEMP-SENTINEL")
                        .unwrap();
                })),
                ..Default::default()
            },
        );

        let result = call_tool(
            &client,
            &url,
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

        manager.shutdown().await;
    }

    #[tokio::test]
    async fn save_job_sup_preserves_existing_sentinel_temp_file_on_create_new_failure() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let started = manager
            .start_ephemeral_for_test()
            .await
            .expect("start ephemeral");
        let url = format!("http://127.0.0.1:{}/mcp", started.port);
        let client = reqwest::Client::new();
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

        manager.shutdown().await;
    }

    #[tokio::test]
    async fn mcp_dispatch_lifecycle_cancels_uncommitted_export_on_shutdown_and_timeout() {
        // 场景 A：停服排空超时取消尚未进入提交的导出，并在排空预算内返回；释放屏障后目标仍未发布。
        {
            let (_dir, ctx) = test_context();
            let manager = Arc::new(McpServerManager::new(ctx.clone()));
            let started = manager
                .start_ephemeral_for_test()
                .await
                .expect("start ephemeral");
            let url = format!("http://127.0.0.1:{}/mcp", started.port);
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

            let client = reqwest::Client::new();
            let req_task = tokio::spawn(async move {
                let _ = post_rpc(
                    &client,
                    &url,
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
            manager.shutdown().await;
            let shutdown_elapsed = shutdown_start.elapsed();
            assert!(
                shutdown_elapsed <= SHUTDOWN_DRAIN_TIMEOUT + Duration::from_millis(800),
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
            let leftovers: Vec<_> = std::fs::read_dir(&exports_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                .collect();
            assert!(leftovers.is_empty(), "取消后临时文件必须被清理");
        }

        // 场景 B：分发超时触发取消；释放屏障后目标仍未发布。
        {
            let (_dir, ctx) = test_context();
            let manager = McpServerManager::new(ctx.clone());
            let started = manager
                .start_ephemeral_with_timeout_for_test(Duration::from_millis(120))
                .await
                .expect("start ephemeral with short timeout");
            let url = format!("http://127.0.0.1:{}/mcp", started.port);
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

            let client = reqwest::Client::new();
            let resp = post_rpc(
                &client,
                &url,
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
            let leftovers: Vec<_> = std::fs::read_dir(&exports_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                .collect();
            assert!(leftovers.is_empty(), "超时取消后临时文件必须被清理");
            protocol::clear_export_test_hooks(&job_id);
            manager.shutdown().await;
        }

        // 场景 C：提交已获准后才触发超时，必须跟踪并回传真实提交成功结果，不得误报已取消。
        {
            let (_dir, ctx) = test_context();
            let manager = McpServerManager::new(ctx.clone());
            let started = manager
                .start_ephemeral_with_timeout_for_test(Duration::from_millis(500))
                .await
                .expect("start ephemeral with short timeout");
            let url = format!("http://127.0.0.1:{}/mcp", started.port);
            let job_id = create_completed_pgs_job(&ctx, "COMMITTED-RACE").await;

            let after_commit_approved_triggered = Arc::new(AtomicBool::new(false));
            let after_commit_approved_triggered_hook =
                Arc::clone(&after_commit_approved_triggered);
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

            let client = reqwest::Client::new();
            let resp = post_rpc(
                &client,
                &url,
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
            assert!(ctx.paths.data_dir.join("exports/COMMITTED-RACE.sup").exists());
            manager.shutdown().await;
        }
    }

    #[tokio::test]
    async fn mcp_dispatch_lifecycle_closes_listener_on_drain_while_completing_admitted_connection(
    ) {
        let (_dir, ctx) = test_context();
        let manager = Arc::new(McpServerManager::new(ctx.clone()));
        let started = manager
            .start_ephemeral_for_test()
            .await
            .expect("start ephemeral");
        let port = started.port;
        let url = format!("http://127.0.0.1:{port}/mcp");
        let mut draining_rx = manager.draining_watch_for_test().expect("draining watch");
        let job_id = create_completed_pgs_job(&ctx, "DRAIN-ADMITTED").await;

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

        let client = reqwest::Client::new();
        let job_id_req = job_id.clone();
        let in_flight = tokio::spawn(async move {
            post_rpc(
                &client,
                &url,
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
            manager_shutdown.shutdown().await;
        });

        // 等待监听器进入排空（listener 已 drop）。
        draining_rx.changed().await.expect("draining signal");
        assert!(*draining_rx.borrow());

        // 排空期间旧端口不得再接受新 TCP 握手。
        let new_conn = TcpStream::connect(("127.0.0.1", port)).await;
        assert!(
            new_conn.is_err(),
            "进入排空后旧端口必须已停止监听，不应完成新握手"
        );

        // 放行在途已准入连接：应在 2s 排空预算内顺利完成并返回 200 OK。
        drop(release_tx);
        let response = tokio::time::timeout(Duration::from_secs(2), in_flight)
            .await
            .expect("admitted connection completed in drain budget")
            .expect("join task");
        assert_eq!(response.status().as_u16(), 200);
        let payload: Value = response.json().await.unwrap();
        assert_eq!(payload["result"]["isError"].as_bool(), Some(false));
        assert!(ctx.paths.data_dir.join("exports/DRAIN-ADMITTED.sup").exists());

        tokio::time::timeout(Duration::from_secs(2), shutdown_task)
            .await
            .expect("shutdown completed")
            .expect("join shutdown");
        protocol::clear_export_test_hooks(&job_id);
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
            let manager = McpServerManager::new(ctx.clone());
            let started = manager
                .start_ephemeral_with_timeout_for_test(Duration::from_millis(80))
                .await
                .expect("start ephemeral with short timeout");
            let url = format!("http://127.0.0.1:{}/mcp", started.port);
            let job_id = create_completed_pgs_job(&ctx, "PRECHECK-TIMEOUT").await;

            let (mut barrier, hook) = TimedPrecheckBarrier::new(watchdog_fallback);
            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    during_precheck: Some(hook),
                    ..Default::default()
                },
            );

            let client = reqwest::Client::new();
            let start = std::time::Instant::now();
            let resp = tokio::time::timeout(
                Duration::from_secs(1),
                post_rpc(
                    &client,
                    &url,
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
            let leftovers: Vec<_> = std::fs::read_dir(&exports_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                .collect();
            assert!(leftovers.is_empty(), "释放屏障后不应残留临时文件");
            protocol::clear_export_test_hooks(&job_id);
            manager.shutdown().await;
        }

        // 2) 屏障卡在提交前校验中 + 停服排空：停服排空早于兜底且早于主动释放完成取消与返回，许可归还后目标仍未发布且无临时残留。
        {
            let (_dir, ctx) = test_context();
            let manager = McpServerManager::new(ctx.clone());
            let started = manager
                .start_ephemeral_for_test()
                .await
                .expect("start ephemeral");
            let url = format!("http://127.0.0.1:{}/mcp", started.port);
            let job_id = create_completed_pgs_job(&ctx, "PRECHECK-SHUTDOWN").await;

            let (mut barrier, hook) = TimedPrecheckBarrier::new(watchdog_fallback);
            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    during_precheck: Some(hook),
                    ..Default::default()
                },
            );

            let client = reqwest::Client::new();
            let job_id_req = job_id.clone();
            let req_task = tokio::spawn(async move {
                let _ = post_rpc(
                    &client,
                    &url,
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
            manager.shutdown().await;
            let shutdown_elapsed = shutdown_start.elapsed();
            assert!(
                shutdown_elapsed <= SHUTDOWN_DRAIN_TIMEOUT + Duration::from_millis(800),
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
            let leftovers: Vec<_> = std::fs::read_dir(&exports_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                .collect();
            assert!(leftovers.is_empty(), "释放屏障后不应残留临时文件");
            protocol::clear_export_test_hooks(&job_id);
        }
    }

    #[tokio::test]
    async fn mcp_token_update_keeps_saved_token_unless_explicitly_changed() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let port = free_port().await;
        let started = manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port,
                auth_token: Some("test-token".to_string()),
            })
            .await
            .expect("start with saved token");
        assert!(started.running);
        assert!(started.has_auth_token);

        // 仅更新 autoStart，未传 token：必须保留已保存 token。
        let updated = manager
            .apply_settings_update(McpSettingsUpdate {
                auto_start: Some(true),
                ..Default::default()
            })
            .await
            .expect("update autoStart only");
        assert!(updated.running);
        assert!(updated.auto_start);
        assert!(updated.has_auth_token);
        assert_eq!(
            load_settings(&ctx.paths).auth_token.as_deref(),
            Some("test-token")
        );

        let mcp_url = format!("http://127.0.0.1:{port}/mcp");
        let client = reqwest::Client::new();
        let missing = post_rpc(
            &client,
            &mcp_url,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(missing.status().as_u16(), 401);
        let authorized = client
            .post(&mcp_url)
            .bearer_auth("test-token")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(authorized.status().as_u16(), 200);
        manager.shutdown().await;

        // 已保存 test-token 但当前未启用，仅传 enabled=true 也必须保留 token。
        let (_dir2, ctx2) = test_context();
        let port2 = free_port().await;
        save_settings(
            &ctx2.paths,
            &McpSettings {
                enabled: false,
                auto_start: false,
                port: port2,
                auth_token: Some("test-token".to_string()),
            },
        )
        .unwrap();
        let manager2 = McpServerManager::new(ctx2.clone());
        let before = manager2.status();
        assert!(!before.enabled);
        assert!(!before.running);
        assert!(before.has_auth_token);
        let enabled = manager2
            .apply_settings_update(McpSettingsUpdate {
                enabled: Some(true),
                ..Default::default()
            })
            .await
            .expect("enable with saved token");
        assert!(enabled.running);
        assert!(enabled.has_auth_token);
        assert_eq!(
            load_settings(&ctx2.paths).auth_token.as_deref(),
            Some("test-token")
        );

        let mcp_url2 = format!("http://127.0.0.1:{port2}/mcp");
        let missing2 = post_rpc(
            &client,
            &mcp_url2,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(missing2.status().as_u16(), 401);
        let authorized2 = client
            .post(&mcp_url2)
            .bearer_auth("test-token")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(authorized2.status().as_u16(), 200);
        manager2.shutdown().await;
    }

    #[tokio::test]
    async fn mcp_token_update_clear_and_rejects_invalid_set() {
        let (_dir, ctx) = test_context();
        let manager = McpServerManager::new(ctx.clone());
        let port = free_port().await;
        manager
            .update_settings(McpSettings {
                enabled: true,
                auto_start: false,
                port,
                auth_token: Some("test-token".to_string()),
            })
            .await
            .expect("start with token");

        let cleared = manager
            .apply_settings_update(McpSettingsUpdate {
                auth_token_action: Some(McpAuthTokenAction::Clear),
                ..Default::default()
            })
            .await
            .expect("clear token");
        assert!(!cleared.has_auth_token);
        assert_eq!(
            serde_json::to_value(&cleared).unwrap()["hasAuthToken"],
            json!(false)
        );
        assert_eq!(load_settings(&ctx.paths).auth_token, None);
        let reloaded = McpServerManager::new(ctx.clone());
        assert!(!reloaded.status().has_auth_token);

        let mcp_url = format!("http://127.0.0.1:{port}/mcp");
        let client = reqwest::Client::new();
        let open = post_rpc(
            &client,
            &mcp_url,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(open.status().as_u16(), 200);

        let restored = manager
            .apply_settings_update(McpSettingsUpdate {
                auth_token_action: Some(McpAuthTokenAction::Set {
                    token: "original".to_string(),
                }),
                ..Default::default()
            })
            .await
            .expect("set token");
        assert!(restored.has_auth_token);

        for bad in ["", "bad token", "bad\ttoken", "bad\ntoken", "\u{0000}x"] {
            let failed = manager
                .apply_settings_update(McpSettingsUpdate {
                    auth_token_action: Some(McpAuthTokenAction::Set {
                        token: bad.to_string(),
                    }),
                    ..Default::default()
                })
                .await;
            assert!(failed.is_err(), "非法 token 应被拒绝：{bad:?}");
            assert_eq!(
                load_settings(&ctx.paths).auth_token.as_deref(),
                Some("original")
            );
            assert!(manager.status().has_auth_token);
        }

        let missing = post_rpc(
            &client,
            &mcp_url,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(missing.status().as_u16(), 401);
        let authorized = client
            .post(&mcp_url)
            .bearer_auth("original")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(authorized.status().as_u16(), 200);
        manager.shutdown().await;
    }
}
