//! MCP JSON-RPC 2.0 协议与字幕大师 11 个核心工具。
//!
//! 服务明确实现为 MCP Streamable HTTP `2025-03-26`（见 `PROTOCOL_VERSION`）。
//! 仅依赖既有 `serde_json` / 业务模块，不引入额外 crate。

use std::fs::{File, Metadata};
#[cfg(not(unix))]
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant as StdInstant};

use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::sync::{watch, Notify, Semaphore};
use tokio::time::Instant as TokioInstant;

use crate::fonts::list_app_fonts;
use crate::pgs::normalize::{
    extract_ass_fonts, find_ass_sections, normalize_style_colors, sanitize_base_name,
    validate_ass_content, AssValidationResult, STANDARD_STYLE_COLUMNS,
};
use crate::pgs::types::{PgsEngineId, PgsFps, PgsJobInput, PgsResolution};
use crate::pgs::{PgsCancelResult, SupReadResult};
use crate::subtitle::{clean_srt, srt_to_ass, CleanSrtOptions, SrtToAssOptions};

use super::McpContext;

/// 固定实现并返回的 MCP Streamable HTTP 协议版本。
pub const PROTOCOL_VERSION: &str = "2025-03-26";
pub const SERVER_NAME: &str = "subtitle-master";

const EXPORTS_DIR_NAME: &str = "exports";
const MAX_EXPORT_FILE_NAME_BYTES: usize = 200;
/// JSON-RPC batch 数组条目数上限。
pub const MAX_JSONRPC_BATCH_ITEMS: usize = 32;
/// 单次 HTTP 响应序列化后的字节上限（16 MiB）。
pub const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
/// 阻塞型同步工具与大包解析并发额度上限。
pub const MAX_BLOCKING_TASKS: usize = 8;
/// 超过该请求体或 ASS 字节数时，将 JSON 解析/校验卸载到有界阻塞池。
const LARGE_PAYLOAD_BLOCKING_THRESHOLD: usize = 64 * 1024;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 =
    windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
const STYLE_SECTION_NAMES: [&str; 2] = ["v4+ styles", "v4 styles"];
const STYLE_COLOR_FIELDS: [&str; 4] = [
    "primarycolour",
    "secondarycolour",
    "outlinecolour",
    "backcolour",
];
const STYLE_COLOR_FALLBACK_INDICES: [usize; 4] = [3, 4, 5, 6];

/// 对外的工具描述（`inputSchema` 使用 camelCase 字段名）。
#[derive(Debug, Clone, Serialize)]
pub struct McpToolInfo {
    pub name: &'static str,
    pub description: &'static str,
    #[serde(rename = "inputSchema")]
    pub input_schema: Value,
}

/// 一次 JSON-RPC 处理结果：HTTP 状态 + 可选 JSON 响应体。
#[derive(Debug, Clone)]
pub struct RpcHttpResponse {
    pub status: u16,
    pub body: Option<Value>,
}

/// 已完成有界序列化且通过 16 MiB 预算的 JSON-RPC HTTP 响应。
#[derive(Debug, Clone)]
pub struct RpcSerializedResponse {
    pub status: u16,
    pub body: Option<Vec<u8>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AbortReason {
    Timeout,
    Cancelled,
}

impl AbortReason {
    fn message(self) -> &'static str {
        match self {
            Self::Timeout => "工具执行超时（60 秒）",
            Self::Cancelled => "服务正在停机，请求已取消",
        }
    }
}

struct CancelSourceInner {
    cancelled: AtomicBool,
    notify_tx: watch::Sender<bool>,
    notify_rx: watch::Receiver<bool>,
    commits: Mutex<Vec<Weak<CommitGate>>>,
    children: Mutex<Vec<Weak<CancelSourceInner>>>,
}

#[derive(Clone)]
pub(crate) struct CancelSource {
    inner: Arc<CancelSourceInner>,
}

#[derive(Clone)]
pub(crate) struct CancelToken {
    inner: Arc<CancelSourceInner>,
    notify_rx: watch::Receiver<bool>,
}

impl CancelToken {
    pub(crate) fn is_cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::Acquire)
    }

    pub(crate) async fn cancelled(&mut self) {
        if self.is_cancelled() {
            return;
        }
        loop {
            if self.notify_rx.changed().await.is_err() {
                if self.is_cancelled() {
                    return;
                }
                std::future::pending::<()>().await;
            }
            if self.is_cancelled() || *self.notify_rx.borrow() {
                return;
            }
        }
    }
}

impl CancelSource {
    pub(crate) fn new() -> Self {
        let (notify_tx, notify_rx) = watch::channel(false);
        Self {
            inner: Arc::new(CancelSourceInner {
                cancelled: AtomicBool::new(false),
                notify_tx,
                notify_rx,
                commits: Mutex::new(Vec::new()),
                children: Mutex::new(Vec::new()),
            }),
        }
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::Acquire)
    }

    pub(crate) fn token(&self) -> CancelToken {
        CancelToken {
            inner: Arc::clone(&self.inner),
            notify_rx: self.inner.notify_rx.clone(),
        }
    }

    pub(crate) fn new_child(&self) -> Self {
        let child = Self::new();
        {
            let mut guard = self
                .inner
                .children
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.retain(|weak| weak.strong_count() > 0);
            guard.push(Arc::downgrade(&child.inner));
        }
        if self.is_cancelled() {
            child.cancel();
        }
        child
    }

    pub(crate) fn register_commit(&self, gate: &Arc<CommitGate>) {
        {
            let mut guard = self
                .inner
                .commits
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.retain(|weak| weak.strong_count() > 0);
            guard.push(Arc::downgrade(gate));
        }
        if self.is_cancelled() {
            gate.try_cancel();
        }
    }

    pub(crate) fn cancel(&self) {
        if self.inner.cancelled.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.inner.notify_tx.send(true);
        let commits = {
            let mut guard = self
                .inner
                .commits
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.retain(|weak| weak.strong_count() > 0);
            guard
                .iter()
                .filter_map(Weak::upgrade)
                .collect::<Vec<_>>()
        };
        for gate in commits {
            gate.try_cancel();
        }
        let children = {
            let mut guard = self
                .inner
                .children
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.retain(|weak| weak.strong_count() > 0);
            guard
                .iter()
                .filter_map(Weak::upgrade)
                .collect::<Vec<_>>()
        };
        for child in children {
            Self { inner: child }.cancel();
        }
    }
}

#[derive(Clone)]
enum ExportCommitOutcome {
    Ok(Value),
    Err(String),
}

enum CommitState {
    Pending,
    Cancelled,
    Committing,
    Completed(ExportCommitOutcome),
}

pub(crate) struct CommitGate {
    state: Mutex<CommitState>,
    done_notify: Notify,
}

struct CommitGuard<'a> {
    gate: &'a CommitGate,
    finished: bool,
}

impl Drop for CommitGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.gate
                .finish_commit(ExportCommitOutcome::Err("导出提交异常中止".to_string()));
        }
    }
}

impl CommitGate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(CommitState::Pending),
            done_notify: Notify::new(),
        })
    }

    fn try_cancel(&self) -> bool {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if matches!(*guard, CommitState::Pending) {
            *guard = CommitState::Cancelled;
            drop(guard);
            self.done_notify.notify_waiters();
            true
        } else {
            false
        }
    }

    /// 在极短互斥临界区内只做纯内存状态与截止时间判定，绝不执行阻塞 I/O，
    /// 确保超时/停服调用 `try_cancel` 永不被慢 I/O 阻塞，且跨过截止时间后绝不获准提交。
    fn try_begin_commit(
        &self,
        deadline: Option<StdInstant>,
    ) -> Result<CommitGuard<'_>, ExportStepError> {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match &*guard {
            CommitState::Cancelled => return Err(ExportStepError::Cancelled),
            CommitState::Committing | CommitState::Completed(_) => {
                return Err(ExportStepError::Message("导出状态重复提交".to_string()));
            }
            CommitState::Pending => {}
        }
        if deadline.is_some_and(|d| StdInstant::now() >= d) {
            *guard = CommitState::Cancelled;
            drop(guard);
            self.done_notify.notify_waiters();
            return Err(ExportStepError::Cancelled);
        }
        *guard = CommitState::Committing;
        Ok(CommitGuard {
            gate: self,
            finished: false,
        })
    }

    fn finish_commit(&self, outcome: ExportCommitOutcome) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = CommitState::Completed(outcome);
        drop(guard);
        self.done_notify.notify_waiters();
    }

    /// 中止时调用：若尚未获准提交则返回 `None`；若已获准提交则等待并返回真实提交结果。
    async fn cancel_or_wait_result(&self) -> Option<ExportCommitOutcome> {
        self.try_cancel();
        loop {
            let notified = self.done_notify.notified();
            {
                let mut guard = self
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                match &*guard {
                    CommitState::Pending => {
                        *guard = CommitState::Cancelled;
                        return None;
                    }
                    CommitState::Cancelled => return None,
                    CommitState::Committing => {}
                    CommitState::Completed(outcome) => return Some(outcome.clone()),
                }
            }
            notified.await;
        }
    }
}

enum ExportStepError {
    Message(String),
    Cancelled,
}

#[derive(Clone)]
pub(crate) struct DispatchControl {
    pub(crate) blocking_permits: Arc<Semaphore>,
    pub(crate) cancel: CancelSource,
    pub(crate) deadline: TokioInstant,
}

impl DispatchControl {
    pub(crate) fn new(
        blocking_permits: Arc<Semaphore>,
        cancel: CancelSource,
        timeout: Duration,
    ) -> Self {
        Self {
            blocking_permits,
            cancel,
            deadline: TokioInstant::now() + timeout,
        }
    }

    fn for_direct_call() -> Self {
        static DIRECT_PERMITS: OnceLock<Arc<Semaphore>> = OnceLock::new();
        let permits = Arc::clone(
            DIRECT_PERMITS.get_or_init(|| Arc::new(Semaphore::new(MAX_BLOCKING_TASKS))),
        );
        Self::new(permits, CancelSource::new(), Duration::from_secs(60))
    }

    fn std_deadline(&self) -> StdInstant {
        let remaining = self.deadline.saturating_duration_since(TokioInstant::now());
        StdInstant::now() + remaining
    }

    fn check_active(&self) -> Result<(), AbortReason> {
        if self.cancel.is_cancelled() {
            return Err(AbortReason::Cancelled);
        }
        if TokioInstant::now() >= self.deadline {
            self.cancel.cancel();
            return Err(AbortReason::Timeout);
        }
        Ok(())
    }
}

#[derive(Debug)]
struct RpcError {
    code: i64,
    message: String,
}

impl RpcError {
    fn method_not_found(message: impl Into<String>) -> Self {
        Self {
            code: -32601,
            message: message.into(),
        }
    }

    fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: -32602,
            message: message.into(),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            code: -32603,
            message: message.into(),
        }
    }
}

/// 11 个核心工具定义（顺序稳定）。
pub fn tool_infos() -> Vec<McpToolInfo> {
    vec![
        McpToolInfo {
            name: "subtitle_app_info",
            description: "获取字幕大师应用信息（版本、便携模式与各运行期目录）。",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: "subtitle_list_fonts",
            description: "列出内置与自定义字体目录中可用的字体及目录计数。",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: "subtitle_clean_srt",
            description: "清理 SRT 字幕文本：移除 SDH 标注、HTML/ASS 标签，规范化空白并统计清理结果。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要清理的 SRT 字幕文本"
                    },
                    "options": {
                        "type": "object",
                        "description": "可选清理选项：stripSdh、stripAllBrackets、stripHtmlTags、stripAssOverrideTags、stripSpeakerLabels、normalizeWhitespace、dropEmptyCues",
                        "additionalProperties": true
                    }
                },
                "required": ["srt"]
            }),
        },
        McpToolInfo {
            name: "subtitle_srt_to_ass",
            description: "将 SRT 字幕转换为 ASS 字幕，支持字体、颜色、分辨率、双语拆分等样式选项。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要转换为 ASS 的 SRT 字幕文本"
                    },
                    "options": {
                        "type": "object",
                        "description": "可选转换选项：title、playResX、playResY、primaryFont、primaryFontSize、secondaryFont、secondaryFontSize、primaryColor、outlineColor、backColor、outline、shadow、marginV、alignment、bilingualSplit",
                        "additionalProperties": true
                    }
                },
                "required": ["srt"]
            }),
        },
        McpToolInfo {
            name: "subtitle_pgs_capabilities",
            description: "探测 ASS→PGS 渲染引擎能力、可用分辨率/帧率、字体数量与队列限制。",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: "subtitle_pgs_normalize_ass",
            description: "校验并规范化 ASS 文本，返回区块、字体、颜色统计与规范化结果。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "assContent": {
                        "type": "string",
                        "description": "需要校验并规范化的 ASS 字幕文本"
                    }
                },
                "required": ["assContent"]
            }),
        },
        McpToolInfo {
            name: "subtitle_pgs_check_fonts",
            description: "检查 ASS 字幕引用的字体是否在可用字体池中，返回命中/缺失字体与可用字体列表。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "assContent": {
                        "type": "string",
                        "description": "待检查字体的 ASS 字幕文本"
                    }
                },
                "required": ["assContent"]
            }),
        },
        McpToolInfo {
            name: "subtitle_pgs_create_job",
            description: "创建 ASS→PGS 渲染任务并入队，返回任务快照。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "assContent": {
                        "type": "string",
                        "description": "ASS 字幕文本"
                    },
                    "fileName": {
                        "type": "string",
                        "description": "输出文件名（可选，会清洗为安全基名）"
                    },
                    "baseName": {
                        "type": "string",
                        "description": "输出基名（fileName 的别名，可选）"
                    },
                    "engine": {
                        "type": "string",
                        "enum": ["mkvtool", "ass2bdnxml"],
                        "description": "渲染引擎（可选，默认使用可用默认引擎）"
                    },
                    "resolution": {
                        "type": "string",
                        "enum": ["1920x1080", "3840x2160", "1280x720"],
                        "description": "输出分辨率"
                    },
                    "fps": {
                        "type": "string",
                        "enum": ["23.976", "24", "25", "29.97", "30", "50", "59.94", "60"],
                        "description": "输出帧率"
                    },
                    "fallbackFont": {
                        "type": "string",
                        "description": "缺失字体时的回退字体（可选）"
                    }
                },
                "required": ["assContent", "resolution", "fps"]
            }),
        },
        McpToolInfo {
            name: "subtitle_pgs_get_job",
            description: "按任务 ID 查询 ASS→PGS 渲染任务状态与快照。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "渲染任务 ID"
                    }
                },
                "required": ["id"]
            }),
        },
        McpToolInfo {
            name: "subtitle_pgs_cancel_job",
            description: "按任务 ID 取消排队中或渲染中的 ASS→PGS 任务。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "渲染任务 ID"
                    }
                },
                "required": ["id"]
            }),
        },
        McpToolInfo {
            name: "subtitle_pgs_save_job_sup",
            description: "将已完成渲染任务的 .sup 安全导出到应用托管 exports 目录，返回最终保存路径与字节数。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "已完成渲染任务 ID"
                    },
                    "fileName": {
                        "type": "string",
                        "description": "exports 目录下的安全文件名（可选，默认使用任务默认输出名；禁止路径分隔符、..、NUL 与 Windows 保留名，自动补 .sup 扩展名）"
                    },
                    "overwrite": {
                        "type": "boolean",
                        "description": "目标文件已存在时是否允许覆盖（默认 false，使用原子 create_new 拒绝覆盖）"
                    }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
    ]
}

/// 入口：解析请求体并执行 JSON-RPC 2.0 分发（支持单请求与 batch 数组），
/// 直接返回通过 16 MiB 实时字节预算校验的序列化字节。
pub async fn handle_json_rpc(ctx: &McpContext, payload: &[u8]) -> RpcSerializedResponse {
    handle_json_rpc_with_control(ctx, payload, DispatchControl::for_direct_call()).await
}

pub(crate) async fn handle_json_rpc_with_control(
    ctx: &McpContext,
    payload: &[u8],
    control: DispatchControl,
) -> RpcSerializedResponse {
    handle_json_rpc_inner(ctx, payload, &control, MAX_RESPONSE_BYTES).await
}

/// 兼容旧调用方的解析型入口：内部仍严格走 `BoundedJsonWriter` 流式序列化与 16 MiB 预算。
pub async fn handle_request_body(ctx: &McpContext, payload: &[u8]) -> RpcHttpResponse {
    let serialized = handle_json_rpc(ctx, payload).await;
    RpcHttpResponse {
        status: serialized.status,
        body: serialized
            .body
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()),
    }
}

#[derive(Debug)]
struct BudgetExceededError;

impl std::fmt::Display for BudgetExceededError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("响应体超出 16 MiB 上限")
    }
}

impl std::error::Error for BudgetExceededError {}

fn budget_exceeded_io_error() -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, BudgetExceededError)
}

#[cfg(test)]
thread_local! {
    static WRITER_PEAK_PROBE: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
}

#[cfg(test)]
fn record_writer_probe(len: usize, cap: usize) {
    WRITER_PEAK_PROBE.with(|cell| {
        let (prev_len, prev_cap) = cell.get();
        cell.set((prev_len.max(len), prev_cap.max(cap)));
    });
}

#[cfg(test)]
pub(crate) fn reset_writer_probe() {
    WRITER_PEAK_PROBE.with(|cell| cell.set((0, 0)));
}

#[cfg(test)]
pub(crate) fn writer_probe_peaks() -> (usize, usize) {
    WRITER_PEAK_PROBE.with(std::cell::Cell::get)
}

/// 实时受字节上限约束的 `std::io::Write` 缓冲器：
/// 在每次写入和扩容前严格检验上限，绝不产生越界分配或越界输出。
struct BoundedJsonWriter {
    buf: Vec<u8>,
    limit: usize,
    peak_len: usize,
    peak_cap: usize,
}

impl BoundedJsonWriter {
    fn new(limit: usize) -> Self {
        Self {
            buf: Vec::new(),
            limit,
            peak_len: 0,
            peak_cap: 0,
        }
    }

    fn into_inner(self) -> Vec<u8> {
        self.buf
    }

    fn observe(&mut self) {
        self.peak_len = self.peak_len.max(self.buf.len());
        self.peak_cap = self.peak_cap.max(self.buf.capacity());
        #[cfg(test)]
        record_writer_probe(self.peak_len, self.peak_cap);
    }
}

impl Write for BoundedJsonWriter {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<usize> {
        let Some(new_len) = self.buf.len().checked_add(chunk.len()) else {
            return Err(budget_exceeded_io_error());
        };
        if new_len > self.limit {
            return Err(budget_exceeded_io_error());
        }
        if new_len > self.buf.capacity() {
            let target_cap = self
                .buf
                .capacity()
                .saturating_mul(2)
                .max(new_len)
                .min(self.limit);
            let additional = target_cap.saturating_sub(self.buf.len());
            self.buf.reserve_exact(additional);
        }
        self.buf.extend_from_slice(chunk);
        self.observe();
        Ok(chunk.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// 将内层 JSON 序列化流实时转义写入外层 JSON 字符串字面量，避免先构造超限中间 `String`。
struct JsonEscapingWriter<'a> {
    inner: &'a mut BoundedJsonWriter,
}

impl Write for JsonEscapingWriter<'_> {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<usize> {
        let mut start = 0usize;
        for (idx, &byte) in chunk.iter().enumerate() {
            let escaped: Option<&[u8]> = match byte {
                b'"' => Some(br#"\""#),
                b'\\' => Some(br#"\\"#),
                b'\x08' => Some(br#"\b"#),
                b'\x0c' => Some(br#"\f"#),
                b'\n' => Some(br#"\n"#),
                b'\r' => Some(br#"\r"#),
                b'\t' => Some(br#"\t"#),
                0x00..=0x1f => None,
                _ => continue,
            };
            if start < idx {
                self.inner.write_all(&chunk[start..idx])?;
            }
            if let Some(seq) = escaped {
                self.inner.write_all(seq)?;
            } else {
                let hex = format!("\\u{byte:04x}");
                self.inner.write_all(hex.as_bytes())?;
            }
            start = idx + 1;
        }
        if start < chunk.len() {
            self.inner.write_all(&chunk[start..])?;
        }
        Ok(chunk.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

#[derive(Debug)]
enum ToolOutcome {
    SuccessJson(Value),
    Error(String),
}

#[derive(Debug)]
enum DispatchOutcome {
    Json(Value),
    Tool(ToolOutcome),
}

#[derive(Debug)]
enum RpcItem {
    Result { id: Value, outcome: DispatchOutcome },
    Error { id: Value, code: i64, message: String },
}

fn serialize_rpc_item_into(
    writer: &mut BoundedJsonWriter,
    item: &RpcItem,
) -> std::io::Result<()> {
    match item {
        RpcItem::Result { id, outcome } => {
            writer.write_all(br#"{"jsonrpc":"2.0","id":"#)?;
            serde_json::to_writer(&mut *writer, id).map_err(serde_error_to_io)?;
            writer.write_all(br#","result":"#)?;
            match outcome {
                DispatchOutcome::Json(val) => {
                    serde_json::to_writer(&mut *writer, val).map_err(serde_error_to_io)?;
                }
                DispatchOutcome::Tool(ToolOutcome::SuccessJson(val)) => {
                    writer.write_all(br#"{"content":[{"type":"text","text":""#)?;
                    {
                        let mut esc = JsonEscapingWriter { inner: writer };
                        serde_json::to_writer(&mut esc, val).map_err(serde_error_to_io)?;
                    }
                    writer.write_all(br#""}],"isError":false}"#)?;
                }
                DispatchOutcome::Tool(ToolOutcome::Error(message)) => {
                    writer.write_all(br#"{"content":[{"type":"text","text":"#)?;
                    serde_json::to_writer(&mut *writer, message).map_err(serde_error_to_io)?;
                    writer.write_all(br#"}],"isError":true}"#)?;
                }
            }
            writer.write_all(b"}")
        }
        RpcItem::Error { id, code, message } => {
            writer.write_all(br#"{"jsonrpc":"2.0","id":"#)?;
            serde_json::to_writer(&mut *writer, id).map_err(serde_error_to_io)?;
            writer.write_all(br#","error":{"code":"#)?;
            serde_json::to_writer(&mut *writer, code).map_err(serde_error_to_io)?;
            writer.write_all(br#","message":"#)?;
            serde_json::to_writer(&mut *writer, message).map_err(serde_error_to_io)?;
            writer.write_all(b"}}")
        }
    }
}

fn serde_error_to_io(error: serde_json::Error) -> std::io::Error {
    if error.is_io() {
        std::io::Error::from(error)
    } else {
        std::io::Error::new(std::io::ErrorKind::InvalidData, error)
    }
}

fn serialize_single_item_with_limit(item: &RpcItem, limit: usize) -> RpcSerializedResponse {
    let mut writer = BoundedJsonWriter::new(limit);
    match serialize_rpc_item_into(&mut writer, item) {
        Ok(()) => RpcSerializedResponse {
            status: 200,
            body: Some(writer.into_inner()),
        },
        Err(_) => budget_exceeded_serialized_response(),
    }
}

fn budget_exceeded_serialized_response() -> RpcSerializedResponse {
    internal_error_serialized_response("响应体超出 16 MiB 上限")
}

/// 协议层内部错误响应（已序列化字节，供超时等基础设施错误复用）。
pub fn internal_error_serialized_response(message: &str) -> RpcSerializedResponse {
    let item = RpcItem::Error {
        id: Value::Null,
        code: -32603,
        message: message.to_string(),
    };
    let mut writer = BoundedJsonWriter::new(MAX_RESPONSE_BYTES);
    match serialize_rpc_item_into(&mut writer, &item) {
        Ok(()) => RpcSerializedResponse {
            status: 200,
            body: Some(writer.into_inner()),
        },
        Err(_) => RpcSerializedResponse {
            status: 200,
            body: Some(
                br#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"internal error"}}"#
                    .to_vec(),
            ),
        },
    }
}

/// 协议层内部错误响应（兼容接口，供外部调用方复用）。
pub fn internal_error_response(message: &str) -> RpcHttpResponse {
    jsonrpc_error_response(Value::Null, -32603, message)
}

async fn run_blocking_with_control<T, F>(
    control: &DispatchControl,
    work: F,
) -> Result<T, AbortReason>
where
    T: Send + 'static,
    F: FnOnce(CancelToken, StdInstant) -> T + Send + 'static,
{
    control.check_active()?;
    let mut cancel_token = control.cancel.token();
    let permit = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return Err(AbortReason::Cancelled),
        _ = tokio::time::sleep_until(control.deadline) => {
            control.cancel.cancel();
            return Err(AbortReason::Timeout);
        }
        res = control.blocking_permits.clone().acquire_owned() => {
            res.map_err(|_| AbortReason::Cancelled)?
        }
    };
    let worker_token = control.cancel.token();
    let std_deadline = control.std_deadline();
    let mut handle = tokio::task::spawn_blocking(move || {
        // 并发额度由实际阻塞工作持有至执行结束，不随连接/异步任务退出提前释放。
        let _permit = permit;
        work(worker_token, std_deadline)
    });
    tokio::select! {
        biased;
        res = &mut handle => res.map_err(|_| AbortReason::Cancelled),
        _ = cancel_token.cancelled() => {
            control.cancel.cancel();
            Err(AbortReason::Cancelled)
        }
        _ = tokio::time::sleep_until(control.deadline) => {
            control.cancel.cancel();
            Err(AbortReason::Timeout)
        }
    }
}

async fn await_with_control<T, Fut>(
    control: &DispatchControl,
    fut: Fut,
) -> Result<T, AbortReason>
where
    Fut: std::future::Future<Output = T>,
{
    control.check_active()?;
    let mut cancel_token = control.cancel.token();
    tokio::select! {
        biased;
        output = fut => Ok(output),
        _ = cancel_token.cancelled() => Err(AbortReason::Cancelled),
        _ = tokio::time::sleep_until(control.deadline) => {
            control.cancel.cancel();
            Err(AbortReason::Timeout)
        }
    }
}

async fn handle_json_rpc_inner(
    ctx: &McpContext,
    payload: &[u8],
    control: &DispatchControl,
    response_limit: usize,
) -> RpcSerializedResponse {
    let parsed = if payload.len() > LARGE_PAYLOAD_BLOCKING_THRESHOLD {
        let owned = payload.to_vec();
        match run_blocking_with_control(control, move |_token, _deadline| {
            serde_json::from_slice::<Value>(&owned)
        })
        .await
        {
            Ok(res) => res,
            Err(reason) => return internal_error_serialized_response(reason.message()),
        }
    } else {
        serde_json::from_slice::<Value>(payload)
    };

    let value = match parsed {
        Ok(value) => value,
        Err(_) => {
            return serialize_single_item_with_limit(
                &RpcItem::Error {
                    id: Value::Null,
                    code: -32700,
                    message: "JSON 解析失败".to_string(),
                },
                response_limit,
            );
        }
    };

    match value {
        Value::Array(items) => handle_batch(ctx, items, control, response_limit).await,
        Value::Object(_) => match process_item(ctx, value, control).await {
            Ok(Some(item)) => serialize_single_item_with_limit(&item, response_limit),
            Ok(None) => RpcSerializedResponse {
                status: 202,
                body: None,
            },
            Err(reason) => internal_error_serialized_response(reason.message()),
        },
        _ => serialize_single_item_with_limit(
            &RpcItem::Error {
                id: Value::Null,
                code: -32600,
                message: "无效的 JSON-RPC 请求".to_string(),
            },
            response_limit,
        ),
    }
}

async fn handle_batch(
    ctx: &McpContext,
    items: Vec<Value>,
    control: &DispatchControl,
    response_limit: usize,
) -> RpcSerializedResponse {
    if items.is_empty() {
        return serialize_single_item_with_limit(
            &RpcItem::Error {
                id: Value::Null,
                code: -32600,
                message: "空的 JSON-RPC batch 数组".to_string(),
            },
            response_limit,
        );
    }
    if items.len() > MAX_JSONRPC_BATCH_ITEMS {
        return serialize_single_item_with_limit(
            &RpcItem::Error {
                id: Value::Null,
                code: -32600,
                message: "JSON-RPC batch 数组条目超过上限（最多 32 条）".to_string(),
            },
            response_limit,
        );
    }

    let mut writer = BoundedJsonWriter::new(response_limit);
    let mut wrote_any = false;
    for item in items {
        if let Err(reason) = control.check_active() {
            return internal_error_serialized_response(reason.message());
        }
        let processed = match process_item(ctx, item, control).await {
            Ok(item) => item,
            Err(reason) => return internal_error_serialized_response(reason.message()),
        };
        if let Some(response_item) = processed {
            let prefix = if !wrote_any { b"[" } else { b"," };
            wrote_any = true;
            if writer.write_all(prefix).is_err()
                || serialize_rpc_item_into(&mut writer, &response_item).is_err()
            {
                return budget_exceeded_serialized_response();
            }
        }
    }
    // 全通知 batch：202 空体；只要包含任意请求/错误项就写入闭合 `]` 并返回 200。
    if !wrote_any {
        RpcSerializedResponse {
            status: 202,
            body: None,
        }
    } else if writer.write_all(b"]").is_err() {
        budget_exceeded_serialized_response()
    } else {
        RpcSerializedResponse {
            status: 200,
            body: Some(writer.into_inner()),
        }
    }
}

async fn process_item(
    ctx: &McpContext,
    value: Value,
    control: &DispatchControl,
) -> Result<Option<RpcItem>, AbortReason> {
    let Some(obj) = value.as_object() else {
        return Ok(Some(RpcItem::Error {
            id: Value::Null,
            code: -32600,
            message: "无效的 JSON-RPC 请求".to_string(),
        }));
    };

    let has_id = obj.contains_key("id");
    let id = obj.get("id").cloned().unwrap_or(Value::Null);
    if has_id && !(id.is_null() || id.is_string() || id.is_number()) {
        return Ok(Some(RpcItem::Error {
            id: Value::Null,
            code: -32600,
            message: "无效的请求 id".to_string(),
        }));
    }

    let jsonrpc_ok = obj.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
    let method = obj.get("method").and_then(Value::as_str);
    let (true, Some(method)) = (jsonrpc_ok, method) else {
        return Ok(Some(RpcItem::Error {
            id: if has_id { id } else { Value::Null },
            code: -32600,
            message: "无效的 JSON-RPC 请求".to_string(),
        }));
    };
    if method.is_empty() {
        return Ok(Some(RpcItem::Error {
            id: if has_id { id } else { Value::Null },
            code: -32600,
            message: "无效的 JSON-RPC 请求".to_string(),
        }));
    }

    // 任意不带 id 的通知（含 notifications/initialized）均不产生响应体。
    if !has_id {
        return Ok(None);
    }

    let params = obj.get("params").cloned().unwrap_or(Value::Null);
    match dispatch(ctx, method, params, control).await? {
        Ok(outcome) => Ok(Some(RpcItem::Result { id, outcome })),
        Err(error) => Ok(Some(RpcItem::Error {
            id,
            code: error.code,
            message: error.message,
        })),
    }
}

fn error_response(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
}

fn jsonrpc_error_response(id: Value, code: i64, message: &str) -> RpcHttpResponse {
    RpcHttpResponse {
        status: 200,
        body: Some(error_response(id, code, message)),
    }
}

async fn dispatch(
    ctx: &McpContext,
    method: &str,
    params: Value,
    control: &DispatchControl,
) -> Result<Result<DispatchOutcome, RpcError>, AbortReason> {
    match method {
        "initialize" => Ok(initialize(ctx, params).map(DispatchOutcome::Json)),
        "notifications/initialized" => Ok(Ok(DispatchOutcome::Json(json!({})))),
        "ping" => Ok(Ok(DispatchOutcome::Json(json!({})))),
        "tools/list" => Ok(Ok(DispatchOutcome::Json(json!({ "tools": tool_infos() })))),
        "tools/call" => call_tool(ctx, params, control)
            .await
            .map(|res| res.map(DispatchOutcome::Tool)),
        _ => Ok(Err(RpcError::method_not_found(format!("未知方法：{method}")))),
    }
}

/// 本服务固定实现为 Streamable HTTP `2025-03-26`，初始化成功后始终返回该版本。
fn initialize(ctx: &McpContext, params: Value) -> Result<Value, RpcError> {
    let Some(obj) = params.as_object() else {
        return Err(RpcError::invalid_params("initialize 参数必须是对象"));
    };
    if !matches!(obj.get("protocolVersion"), Some(Value::String(_))) {
        return Err(RpcError::invalid_params(
            "initialize 缺少字符串 protocolVersion",
        ));
    }
    if let Some(capabilities) = obj.get("capabilities") {
        if !capabilities.is_object() {
            return Err(RpcError::invalid_params(
                "initialize.capabilities 必须是对象",
            ));
        }
    }
    if let Some(client_info) = obj.get("clientInfo") {
        let Some(client_obj) = client_info.as_object() else {
            return Err(RpcError::invalid_params("initialize.clientInfo 必须是对象"));
        };
        for key in ["name", "version"] {
            if let Some(value) = client_obj.get(key) {
                if !value.is_string() {
                    return Err(RpcError::invalid_params(format!(
                        "initialize.clientInfo.{key} 必须是字符串"
                    )));
                }
            }
        }
    }

    Ok(json!({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {
            "tools": {
                "listChanged": false
            }
        },
        "serverInfo": {
            "name": SERVER_NAME,
            "version": ctx.app_version
        },
        "instructions": "字幕大师本机 MCP 服务：提供 SRT 清理/转 ASS、字体与 ASS→PGS 渲染等本地字幕处理工具。"
    }))
}

async fn call_tool(
    ctx: &McpContext,
    params: Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let Some(params_obj) = params.as_object() else {
        return Ok(Err(RpcError::invalid_params("tools/call 参数必须是对象")));
    };
    let Some(name) = params_obj.get("name").and_then(Value::as_str) else {
        return Ok(Err(RpcError::invalid_params("缺少工具名称 name")));
    };
    let arguments = match params_obj.get("arguments") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(Value::Object(map)) => Value::Object(map.clone()),
        Some(_) => return Ok(Err(RpcError::invalid_params("arguments 必须是对象"))),
    };

    match name {
        "subtitle_app_info" => {
            if let Err(err) = ensure_no_arguments(name, &arguments) {
                return Ok(Err(err));
            }
            Ok(Ok(ToolOutcome::SuccessJson(app_info(ctx))))
        }
        "subtitle_list_fonts" => {
            if let Err(err) = ensure_no_arguments(name, &arguments) {
                return Ok(Err(err));
            }
            tool_list_fonts(ctx, control).await
        }
        "subtitle_clean_srt" => tool_clean_srt(&arguments, control).await,
        "subtitle_srt_to_ass" => tool_srt_to_ass(&arguments, control).await,
        "subtitle_pgs_capabilities" => {
            if let Err(err) = ensure_no_arguments(name, &arguments) {
                return Ok(Err(err));
            }
            tool_pgs_capabilities(ctx, control).await
        }
        "subtitle_pgs_normalize_ass" => tool_pgs_normalize_ass(ctx, &arguments, control).await,
        "subtitle_pgs_check_fonts" => tool_pgs_check_fonts(ctx, &arguments, control).await,
        "subtitle_pgs_create_job" => tool_pgs_create_job(ctx, &arguments, control).await,
        "subtitle_pgs_get_job" => Ok(tool_pgs_get_job(ctx, &arguments)),
        "subtitle_pgs_cancel_job" => Ok(tool_pgs_cancel_job(ctx, &arguments)),
        "subtitle_pgs_save_job_sup" => tool_pgs_save_job_sup(ctx, &arguments, control).await,
        _ => Ok(Err(RpcError::invalid_params(format!("未知工具：{name}")))),
    }
}

fn ensure_no_arguments(name: &str, args: &Value) -> Result<(), RpcError> {
    if let Some(obj) = args.as_object() {
        if let Some(key) = obj.keys().next() {
            return Err(RpcError::invalid_params(format!(
                "工具 {name} 不接受参数（发现未知字段 {key}）"
            )));
        }
    }
    Ok(())
}

fn to_json<T: Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(|error| RpcError::internal(format!("序列化失败：{error}")))
}

fn optional_string_arg(args: &Value, names: &[&str]) -> Result<Option<String>, RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    for name in names {
        if let Some(value) = obj.get(*name) {
            if value.is_null() {
                continue;
            }
            let Some(text) = value.as_str() else {
                return Err(RpcError::invalid_params(format!(
                    "参数 {name} 必须是字符串"
                )));
            };
            return Ok(Some(text.to_string()));
        }
    }
    Ok(None)
}

fn required_string_arg(args: &Value, names: &[&str]) -> Result<String, RpcError> {
    optional_string_arg(args, names)?
        .ok_or_else(|| RpcError::invalid_params(format!("缺少必填参数 {}", names[0])))
}

fn optional_bool_arg(args: &Value, name: &str) -> Result<bool, RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    match obj.get(name) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(RpcError::invalid_params(format!("参数 {name} 必须是布尔值"))),
    }
}

fn display_path(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

fn app_info(ctx: &McpContext) -> Value {
    json!({
        "productName": "字幕大师",
        "version": ctx.app_version,
        "appVersion": ctx.app_version,
        "portable": ctx.paths.portable,
        "dataDir": display_path(&ctx.paths.data_dir),
        "customFontsDir": display_path(&ctx.paths.custom_fonts_dir),
        "builtinFontsDir": display_path(&ctx.paths.builtin_fonts_dir),
        "pgsTmpDir": display_path(&ctx.paths.pgs_tmp_dir),
        "webviewDataDir": ctx.paths.webview_data_dir.as_ref().map(|path| display_path(path)),
        "toolCount": tool_infos().len()
    })
}

async fn tool_list_fonts(
    ctx: &McpContext,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let paths = ctx.paths.clone();
    let catalog = run_blocking_with_control(control, move |_token, _deadline| {
        list_app_fonts(&paths)
    })
    .await?;
    Ok(to_json(catalog).map(ToolOutcome::SuccessJson))
}

async fn tool_clean_srt(
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let srt = match required_string_arg(args, &["srt", "input", "text", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let options = match args.get("options") {
        None | Some(Value::Null) => CleanSrtOptions::default(),
        Some(value) => match serde_json::from_value::<CleanSrtOptions>(value.clone()) {
            Ok(opts) => opts,
            Err(error) => {
                return Ok(Err(RpcError::invalid_params(format!(
                    "options 参数无效：{error}"
                ))));
            }
        },
    };
    let result = run_blocking_with_control(control, move |_token, _deadline| {
        clean_srt(&srt, &options)
    })
    .await?;
    Ok(to_json(result).map(ToolOutcome::SuccessJson))
}

async fn tool_srt_to_ass(
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let srt = match required_string_arg(args, &["srt", "input", "text", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let options = match args.get("options") {
        None | Some(Value::Null) => SrtToAssOptions::default(),
        Some(value) => match serde_json::from_value::<SrtToAssOptions>(value.clone()) {
            Ok(opts) => opts,
            Err(error) => {
                return Ok(Err(RpcError::invalid_params(format!(
                    "options 参数无效：{error}"
                ))));
            }
        },
    };
    let result = run_blocking_with_control(control, move |_token, _deadline| {
        srt_to_ass(&srt, &options)
    })
    .await?;
    Ok(to_json(result).map(ToolOutcome::SuccessJson))
}

async fn tool_pgs_capabilities(
    ctx: &McpContext,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let capabilities = await_with_control(control, ctx.pgs.capabilities()).await?;
    Ok(to_json(capabilities).map(ToolOutcome::SuccessJson))
}

fn format_pgs_error(error: &crate::pgs::PgsApiError) -> String {
    match &error.code {
        Some(code) => format!("{}（{}）", error.message, code),
        None => error.message.clone(),
    }
}

async fn tool_pgs_check_fonts(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let ass_content = match required_string_arg(args, &["assContent", "ass", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    match await_with_control(control, ctx.pgs.check_fonts(&ass_content)).await? {
        Ok(result) => Ok(to_json(result).map(ToolOutcome::SuccessJson)),
        Err(error) => Ok(Ok(ToolOutcome::Error(format_pgs_error(&error)))),
    }
}

async fn tool_pgs_create_job(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let ass_raw = match required_string_arg(args, &["assContent", "ass", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_name = match optional_string_arg(args, &["fileName", "baseName"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let resolution_raw = match required_string_arg(args, &["resolution"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let fps_raw = match required_string_arg(args, &["fps"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let engine_raw = match optional_string_arg(args, &["engine"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let fallback_font = match optional_string_arg(args, &["fallbackFont"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };

    let max_bytes = ctx.pgs.limits().max_ass_bytes;
    let validation = if ass_raw.len() > LARGE_PAYLOAD_BLOCKING_THRESHOLD {
        run_blocking_with_control(control, move |_token, _deadline| {
            validate_ass_content(Some(&ass_raw), max_bytes)
        })
        .await?
    } else {
        validate_ass_content(Some(&ass_raw), max_bytes)
    };
    let ass_content = match validation {
        AssValidationResult::Ok { text } => text,
        AssValidationResult::Err { code, message } => {
            return Ok(Ok(ToolOutcome::Error(format!("{code}: {message}"))));
        }
    };

    let Some(resolution) = PgsResolution::parse(resolution_raw.trim()) else {
        return Ok(Err(RpcError::invalid_params("不支持的分辨率")));
    };
    let Some(fps) = PgsFps::parse(fps_raw.trim()) else {
        return Ok(Err(RpcError::invalid_params("不支持的帧率")));
    };
    let engine = match engine_raw.as_deref() {
        Some(raw) => match PgsEngineId::parse(raw.trim()) {
            Some(engine) => engine,
            None => return Ok(Err(RpcError::invalid_params("不支持的渲染引擎"))),
        },
        None => match await_with_control(control, ctx.pgs.capabilities())
            .await?
            .default_engine
        {
            Some(engine) => engine,
            None => return Ok(Ok(ToolOutcome::Error("没有可用的 PGS 渲染引擎".to_string()))),
        },
    };

    let base_name = sanitize_base_name(file_name.as_deref().unwrap_or(""));
    let fallback_font = fallback_font
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    let input = PgsJobInput {
        ass_content,
        base_name,
        engine,
        resolution,
        fps,
        fallback_font,
    };
    match ctx.pgs.create_job(input) {
        Ok(snapshot) => Ok(to_json(snapshot).map(ToolOutcome::SuccessJson)),
        Err(error) => Ok(Ok(ToolOutcome::Error(format_pgs_error(&error)))),
    }
}

fn tool_pgs_get_job(ctx: &McpContext, args: &Value) -> Result<ToolOutcome, RpcError> {
    let id = required_string_arg(args, &["id"])?;
    match ctx.pgs.get_job(&id) {
        Some(snapshot) => Ok(ToolOutcome::SuccessJson(to_json(snapshot)?)),
        None => Ok(ToolOutcome::Error("任务不存在或已过期".to_string())),
    }
}

fn tool_pgs_cancel_job(ctx: &McpContext, args: &Value) -> Result<ToolOutcome, RpcError> {
    let id = required_string_arg(args, &["id"])?;
    match ctx.pgs.cancel_job(&id) {
        PgsCancelResult::Ok(snapshot) => Ok(ToolOutcome::SuccessJson(to_json(snapshot)?)),
        PgsCancelResult::Terminal(_) => Ok(ToolOutcome::Error("任务已结束，无法取消".to_string())),
        PgsCancelResult::NotFound => Ok(ToolOutcome::Error("任务不存在或已过期".to_string())),
    }
}

async fn tool_pgs_save_job_sup(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let Some(obj) = args.as_object() else {
        return Ok(Err(RpcError::invalid_params("arguments 必须是对象")));
    };
    for key in obj.keys() {
        if !matches!(key.as_str(), "id" | "fileName" | "overwrite") {
            return Ok(Err(RpcError::invalid_params(format!("未知参数：{key}"))));
        }
    }
    let id = match required_string_arg(args, &["id"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_name = match optional_string_arg(args, &["fileName"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let overwrite = match optional_bool_arg(args, "overwrite") {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };

    let gate = CommitGate::new();
    control.cancel.register_commit(&gate);
    let gate_worker = Arc::clone(&gate);
    let ctx_clone = ctx.clone();

    match run_blocking_with_control(control, move |token, deadline| {
        export_job_sup_controlled(
            &ctx_clone,
            &id,
            file_name.as_deref(),
            overwrite,
            &token,
            deadline,
            &gate_worker,
        )
    })
    .await
    {
        Ok(Ok(payload)) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
        Ok(Err(ExportStepError::Message(message))) => Ok(Ok(ToolOutcome::Error(message))),
        Ok(Err(ExportStepError::Cancelled)) => match gate.cancel_or_wait_result().await {
            Some(ExportCommitOutcome::Ok(payload)) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
            Some(ExportCommitOutcome::Err(message)) => Ok(Ok(ToolOutcome::Error(message))),
            None => Err(AbortReason::Cancelled),
        },
        Err(abort_reason) => match gate.cancel_or_wait_result().await {
            // 若提交在取消/超时发生前已获准，必须跟踪并返回其真实结果，不得误报已取消。
            Some(ExportCommitOutcome::Ok(payload)) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
            Some(ExportCommitOutcome::Err(message)) => Ok(Ok(ToolOutcome::Error(message))),
            None => Err(abort_reason),
        },
    }
}

fn is_ass_color(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("&h") else {
        return false;
    };
    let hex = rest.strip_suffix('&').unwrap_or(rest);
    (1..=8).contains(&hex.len()) && hex.chars().all(|ch| ch.is_ascii_hexdigit())
}

fn has_trailing_amp_color(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("&h") else {
        return false;
    };
    let Some(hex) = rest.strip_suffix('&') else {
        return false;
    };
    (1..=8).contains(&hex.len()) && hex.chars().all(|ch| ch.is_ascii_hexdigit())
}

fn split_limited(line: &str, limit: usize) -> Vec<&str> {
    let limit = limit.max(1);
    let mut parts = Vec::new();
    let mut cursor = 0usize;
    for _ in 0..limit - 1 {
        let Some(next) = line[cursor..].find(',') else {
            break;
        };
        parts.push(&line[cursor..cursor + next]);
        cursor += next + 1;
    }
    parts.push(&line[cursor..]);
    parts
}

fn style_payload(trimmed_line: &str) -> Option<&str> {
    let colon = trimmed_line.find(':')?;
    if trimmed_line[..colon].trim().eq_ignore_ascii_case("style") {
        Some(&trimmed_line[colon + 1..])
    } else {
        None
    }
}

fn read_format_columns(section_lines: &[&str]) -> Vec<String> {
    for line in section_lines {
        let trimmed = line.trim();
        let Some(colon) = trimmed.find(':') else {
            continue;
        };
        if !trimmed[..colon].trim().eq_ignore_ascii_case("format") {
            continue;
        }
        return trimmed[colon + 1..]
            .split(',')
            .map(|item| item.trim().to_lowercase())
            .collect();
    }
    Vec::new()
}

/// 仅统计 `[V4+ Styles]` / `[V4 Styles]` 区块内 Style 行颜色列：
/// 返回 `(Style 行数, 颜色字段总数, 实际去除尾部 & 的颜色列数量)`。
fn count_style_color_stats(text: &str) -> (usize, usize, usize) {
    let lines: Vec<&str> = text.split('\n').collect();
    let sections = find_ass_sections(text);
    let mut style_count = 0usize;
    let mut color_field_count = 0usize;
    let mut normalized_color_count = 0usize;

    for section in sections
        .iter()
        .filter(|section| STYLE_SECTION_NAMES.contains(&section.name.as_str()))
    {
        let end = section.end_line.min(lines.len());
        if section.start_line + 1 > end {
            continue;
        }
        let section_lines: Vec<&str> = lines[section.start_line + 1..end].to_vec();
        let columns = read_format_columns(&section_lines);
        let color_indices: Vec<usize> = if columns.is_empty() {
            STYLE_COLOR_FALLBACK_INDICES.to_vec()
        } else {
            STYLE_COLOR_FIELDS
                .iter()
                .filter_map(|name| columns.iter().position(|column| column == name))
                .collect()
        };
        let column_count = if columns.is_empty() {
            STANDARD_STYLE_COLUMNS
        } else {
            columns.len()
        };

        for line in &section_lines {
            let trimmed = line.trim();
            let Some(payload) = style_payload(trimmed) else {
                continue;
            };
            style_count += 1;
            let fields = split_limited(payload, column_count);
            for color_index in &color_indices {
                let Some(field) = fields.get(*color_index) else {
                    continue;
                };
                let value = field.trim();
                if is_ass_color(value) {
                    color_field_count += 1;
                }
                if has_trailing_amp_color(value) {
                    normalized_color_count += 1;
                }
            }
        }
    }

    (style_count, color_field_count, normalized_color_count)
}

async fn tool_pgs_normalize_ass(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let ass_content = match required_string_arg(args, &["assContent", "ass", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let max_bytes = ctx.pgs.limits().max_ass_bytes;
    run_blocking_with_control(control, move |token, deadline| {
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        let validated = match validate_ass_content(Some(&ass_content), max_bytes) {
            AssValidationResult::Ok { text } => text,
            AssValidationResult::Err { code, message } => {
                return Ok(Ok(ToolOutcome::Error(format!("{code}: {message}"))));
            }
        };
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }

        let normalized = normalize_style_colors(&validated);
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        let sections = find_ass_sections(&normalized);
        let section_values: Vec<Value> = sections
            .iter()
            .map(|section| {
                json!({
                    "name": section.name,
                    "startLine": section.start_line,
                    "endLine": section.end_line
                })
            })
            .collect();
        let section_names: Vec<&str> = sections.iter().map(|section| section.name.as_str()).collect();
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        let fonts = extract_ass_fonts(&normalized);
        let font_values: Vec<Value> = fonts
            .iter()
            .map(|font| serde_json::to_value(font.to_issue()).unwrap_or(Value::Null))
            .collect();
        let font_count = font_values.len();
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        let (style_count, color_field_count, normalized_color_count) =
            count_style_color_stats(&validated);

        Ok(Ok(ToolOutcome::SuccessJson(json!({
            "valid": true,
            "ass": normalized.clone(),
            "normalizedAss": normalized,
            "sections": section_values,
            "sectionNames": section_names,
            "fonts": font_values,
            "fontCount": font_count,
            "styleCount": style_count,
            "colorFieldCount": color_field_count,
            "normalizedColorCount": normalized_color_count
        }))))
    })
    .await?
}

fn is_windows_reserved_name(stem_upper: &str) -> bool {
    if matches!(
        stem_upper,
        "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let Some(suffix) = stem_upper
        .strip_prefix("COM")
        .or_else(|| stem_upper.strip_prefix("LPT"))
    else {
        return false;
    };
    matches!(
        suffix,
        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
    )
}

/// 严格校验导出文件名（仅允许 exports 目录下的单层安全文件名），并自动补齐 `.sup`。
fn validate_export_file_name(raw: &str) -> Result<String, String> {
    if raw.trim().is_empty() {
        return Err("文件名非法：文件名不能为空".to_string());
    }
    if raw.contains('/') || raw.contains('\\') {
        return Err("文件名非法：不允许包含路径分隔符".to_string());
    }
    if raw.contains("..") {
        return Err("文件名非法：不允许包含 ..".to_string());
    }
    if raw.contains('\0') {
        return Err("文件名非法：不允许包含 NUL 字符".to_string());
    }
    if raw.chars().any(|ch| ch.is_control()) {
        return Err("文件名非法：不允许包含控制字符".to_string());
    }
    if raw
        .chars()
        .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err("文件名非法：包含 Windows 非法字符".to_string());
    }
    if raw != raw.trim() {
        return Err("文件名非法：首尾不允许空白".to_string());
    }
    if raw.ends_with('.') || raw.ends_with(' ') {
        return Err("文件名非法：不允许以 . 或空格结尾".to_string());
    }
    if raw.starts_with('.') {
        return Err("文件名非法：不允许以 . 开头".to_string());
    }
    if raw.len() > MAX_EXPORT_FILE_NAME_BYTES {
        return Err("文件名非法：文件名过长".to_string());
    }
    let reserved_stem = raw.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
    if is_windows_reserved_name(&reserved_stem) {
        return Err("文件名非法：不允许使用 Windows 保留文件名".to_string());
    }

    let lower = raw.to_ascii_lowercase();
    let ensured = if lower.ends_with(".sup") {
        format!("{}.sup", &raw[..raw.len() - 4])
    } else {
        format!("{raw}.sup")
    };
    let stem = &ensured[..ensured.len() - 4];
    if stem.trim().is_empty() {
        return Err("文件名非法：缺少文件名主体".to_string());
    }
    Ok(ensured)
}

#[cfg(test)]
#[derive(Clone, Default)]
pub(crate) struct ExportTestHooks {
    pub(crate) fixed_temp_name: Option<String>,
    pub(crate) before_commit: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
    pub(crate) during_precheck: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
    pub(crate) after_commit_approved: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
}

#[cfg(test)]
fn export_hooks_store() -> &'static Mutex<std::collections::HashMap<String, ExportTestHooks>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, ExportTestHooks>>> =
        OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

#[cfg(test)]
pub(crate) fn set_export_test_hooks(job_id: &str, hooks: ExportTestHooks) {
    let mut guard = export_hooks_store()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(job_id.to_string(), hooks);
}

#[cfg(test)]
pub(crate) fn clear_export_test_hooks(job_id: &str) {
    let mut guard = export_hooks_store()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.remove(job_id);
}

#[cfg(test)]
fn get_export_test_hooks(job_id: &str) -> Option<ExportTestHooks> {
    let guard = export_hooks_store()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get(job_id).cloned()
}

fn is_symlink_or_reparse(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
mod unix_exports {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd, RawFd};

    fn path_to_cstring(path: &Path, label: &str) -> Result<CString, String> {
        CString::new(path.as_os_str().as_bytes())
            .map_err(|_| format!("{label} 包含非法 NUL 字节"))
    }

    fn name_to_cstring(name: &str, label: &str) -> Result<CString, String> {
        CString::new(name.as_bytes()).map_err(|_| format!("{label} 包含非法 NUL 字节"))
    }

    fn fstat_fd(fd: RawFd, label: &str) -> Result<libc::stat, String> {
        let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
        let rc = unsafe { libc::fstat(fd, st.as_mut_ptr()) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("检查 {label} 失败：{err}"));
        }
        Ok(unsafe { st.assume_init() })
    }

    fn fstatat_no_follow(
        dir_fd: RawFd,
        name: &CString,
    ) -> Result<Option<libc::stat>, std::io::Error> {
        let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
        let rc = unsafe {
            libc::fstatat(
                dir_fd,
                name.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc == 0 {
            Ok(Some(unsafe { st.assume_init() }))
        } else {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                Ok(None)
            } else {
                Err(err)
            }
        }
    }

    fn stat_identity(st: &libc::stat) -> FileIdentity {
        FileIdentity {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
        }
    }

    fn is_regular_stat(st: &libc::stat) -> bool {
        (st.st_mode & libc::S_IFMT) == libc::S_IFREG
    }

    fn is_symlink_stat(st: &libc::stat) -> bool {
        (st.st_mode & libc::S_IFMT) == libc::S_IFLNK
    }

    fn is_dir_stat(st: &libc::stat) -> bool {
        (st.st_mode & libc::S_IFMT) == libc::S_IFDIR
    }

    fn open_dir_nofollow(path: &Path) -> Result<(OwnedFd, FileIdentity), String> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|error| format!("检查 exports 目录失败：{error}"))?;
        if is_symlink_or_reparse(&meta) {
            return Err("exports 目录是符号链接或重解析点，拒绝写入".to_string());
        }
        if !meta.is_dir() {
            return Err("exports 路径不是目录".to_string());
        }
        let c_path = path_to_cstring(path, "exports 目录")?;
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ELOOP) {
                return Err("exports 目录是符号链接或重解析点，拒绝写入".to_string());
            }
            return Err(format!("打开 exports 目录失败：{err}"));
        }
        let owned = unsafe { OwnedFd::from_raw_fd(fd) };
        let st = fstat_fd(owned.as_raw_fd(), "exports 目录")?;
        if !is_dir_stat(&st) {
            return Err("exports 路径不是目录".to_string());
        }
        Ok((owned, stat_identity(&st)))
    }

    pub(super) struct VerifiedExportsDir {
        exports_dir: PathBuf,
        root: PathBuf,
        dir_fd: OwnedFd,
        dir_id: FileIdentity,
    }

    pub(super) struct TempExportGuard<'a> {
        dir: &'a VerifiedExportsDir,
        c_name: CString,
        file_id: FileIdentity,
        armed: bool,
    }

    impl Drop for TempExportGuard<'_> {
        fn drop(&mut self) {
            if !self.armed {
                return;
            }
            // 仅在目录句柄上核对与创建时完全一致的 (st_dev, st_ino) 后才执行 unlinkat。
            if let Ok(Some(st)) = fstatat_no_follow(self.dir.dir_fd.as_raw_fd(), &self.c_name) {
                if is_regular_stat(&st) && stat_identity(&st) == self.file_id {
                    unsafe {
                        libc::unlinkat(self.dir.dir_fd.as_raw_fd(), self.c_name.as_ptr(), 0);
                    }
                }
            }
        }
    }

    impl VerifiedExportsDir {
        pub(super) fn open(exports_dir: &Path, data_dir: &Path) -> Result<Self, String> {
            let data_root = std::fs::canonicalize(data_dir)
                .map_err(|error| format!("解析数据目录失败：{error}"))?;
            let (dir_fd, dir_id) = open_dir_nofollow(exports_dir)?;
            let root = std::fs::canonicalize(exports_dir)
                .map_err(|error| format!("解析 exports 目录失败：{error}"))?;
            if !root.starts_with(&data_root) {
                return Err("exports 目录逃逸数据目录，拒绝写入".to_string());
            }
            let root_meta = std::fs::metadata(&root)
                .map_err(|error| format!("检查 exports 目录失败：{error}"))?;
            let root_id = FileIdentity {
                dev: root_meta.dev(),
                ino: root_meta.ino(),
            };
            if root_id != dir_id {
                return Err("exports 目录在校验期间发生变化，拒绝写入".to_string());
            }
            Ok(Self {
                exports_dir: exports_dir.to_path_buf(),
                root,
                dir_fd,
                dir_id,
            })
        }

        pub(super) fn root(&self) -> &Path {
            &self.root
        }

        pub(super) fn verify_still_same_dir(&self) -> Result<(), String> {
            let (_cur_fd, cur_id) = open_dir_nofollow(&self.exports_dir)?;
            if cur_id != self.dir_id {
                return Err("exports 目录在写入期间发生变化，拒绝写入".to_string());
            }
            let canonical = std::fs::canonicalize(&self.exports_dir)
                .map_err(|error| format!("解析 exports 目录失败：{error}"))?;
            if canonical != self.root {
                return Err("exports 目录在写入期间发生变化，拒绝写入".to_string());
            }
            Ok(())
        }

        pub(super) fn verify_target_slot(
            &self,
            target_name: &str,
            allow_existing: bool,
        ) -> Result<(), String> {
            let c_target = name_to_cstring(target_name, "目标文件名")?;
            match fstatat_no_follow(self.dir_fd.as_raw_fd(), &c_target) {
                Ok(Some(st)) => {
                    if is_symlink_stat(&st) {
                        return Err("目标路径是符号链接或重解析点，拒绝写入".to_string());
                    }
                    if !is_regular_stat(&st) {
                        return Err("目标路径不是普通文件，拒绝写入".to_string());
                    }
                    if !allow_existing {
                        return Err(
                            "目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string()
                        );
                    }
                    Ok(())
                }
                Ok(None) => Ok(()),
                Err(error) => Err(format!("检查目标路径失败：{error}")),
            }
        }

        /// 在已验证目录句柄上以 `O_CREAT | O_EXCL | O_NOFOLLOW` 独占创建临时文件。
        /// 创建失败时绝不构建 `TempExportGuard`，确保不清理非本次创建的既有条目。
        pub(super) fn create_temp_file(
            &self,
            temp_name: &str,
        ) -> Result<(File, TempExportGuard<'_>), String> {
            let c_name = name_to_cstring(temp_name, "临时文件名")?;
            let fd = unsafe {
                libc::openat(
                    self.dir_fd.as_raw_fd(),
                    c_name.as_ptr(),
                    libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    0o600,
                )
            };
            if fd < 0 {
                let err = std::io::Error::last_os_error();
                return Err(format!("创建导出临时文件失败：{err}"));
            }
            let file = unsafe { File::from_raw_fd(fd) };
            let st = match fstat_fd(file.as_raw_fd(), "导出临时文件") {
                Ok(st) => st,
                Err(err) => {
                    drop(file);
                    return Err(err);
                }
            };
            let file_id = stat_identity(&st);
            let guard = TempExportGuard {
                dir: self,
                c_name,
                file_id,
                armed: true,
            };
            if !is_regular_stat(&st) {
                return Err("导出临时文件不是安全普通文件，拒绝写入".to_string());
            }
            Ok((file, guard))
        }

        pub(super) fn verify_temp_entry(
            &self,
            guard: &TempExportGuard<'_>,
        ) -> Result<(), String> {
            match fstatat_no_follow(self.dir_fd.as_raw_fd(), &guard.c_name) {
                Ok(Some(st)) => {
                    if is_symlink_stat(&st) || !is_regular_stat(&st) {
                        return Err("导出临时文件是符号链接或重解析点，拒绝替换".to_string());
                    }
                    if stat_identity(&st) != guard.file_id {
                        return Err("导出临时文件身份在提交前发生变化，拒绝替换".to_string());
                    }
                    Ok(())
                }
                Ok(None) => Err("导出临时文件在提交前丢失，拒绝替换".to_string()),
                Err(error) => Err(format!("检查导出临时文件失败：{error}")),
            }
        }

        pub(super) fn publish_overwrite(
            &self,
            file: File,
            mut guard: TempExportGuard<'_>,
            target_name: &str,
        ) -> Result<(), String> {
            let c_target = name_to_cstring(target_name, "目标文件名")?;
            let rc = unsafe {
                libc::renameat(
                    self.dir_fd.as_raw_fd(),
                    guard.c_name.as_ptr(),
                    self.dir_fd.as_raw_fd(),
                    c_target.as_ptr(),
                )
            };
            if rc != 0 {
                let err = std::io::Error::last_os_error();
                drop(file);
                return Err(format!("替换导出文件失败：{err}"));
            }
            guard.armed = false;
            drop(file);
            match fstatat_no_follow(self.dir_fd.as_raw_fd(), &c_target) {
                Ok(Some(st)) if is_regular_stat(&st) && stat_identity(&st) == guard.file_id => {
                    Ok(())
                }
                Ok(Some(_)) => Err("导出目标在替换后身份异常，拒绝确认".to_string()),
                Ok(None) => Err("导出目标在替换后缺失".to_string()),
                Err(error) => Err(format!("校验最终导出文件失败：{error}")),
            }
        }

        pub(super) fn publish_create_new(
            &self,
            file: File,
            guard: TempExportGuard<'_>,
            target_name: &str,
            bytes: &[u8],
        ) -> Result<(), String> {
            let c_target = name_to_cstring(target_name, "目标文件名")?;
            let rc = unsafe {
                libc::linkat(
                    self.dir_fd.as_raw_fd(),
                    guard.c_name.as_ptr(),
                    self.dir_fd.as_raw_fd(),
                    c_target.as_ptr(),
                    0,
                )
            };
            if rc == 0 {
                drop(file);
                return match fstatat_no_follow(self.dir_fd.as_raw_fd(), &c_target) {
                    Ok(Some(st))
                        if is_regular_stat(&st) && stat_identity(&st) == guard.file_id =>
                    {
                        // guard 析构时负责核对 inode 后清理临时名
                        Ok(())
                    }
                    Ok(Some(_)) => Err("导出目标在提交后身份异常".to_string()),
                    Ok(None) => Err("导出目标在提交后缺失".to_string()),
                    Err(error) => Err(format!("校验最终导出文件失败：{error}")),
                };
            }
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::AlreadyExists {
                drop(file);
                return Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string());
            }
            // 对不支持硬链接的文件系统回退到在已验证 dir_fd 上原子 O_CREAT | O_EXCL 写入。
            let raw_err = err.raw_os_error();
            if raw_err == Some(libc::EPERM)
                || raw_err == Some(libc::ENOTSUP)
                || raw_err == Some(libc::EOPNOTSUPP)
                || raw_err == Some(libc::ENOSYS)
            {
                drop(file);
                let fd = unsafe {
                    libc::openat(
                        self.dir_fd.as_raw_fd(),
                        c_target.as_ptr(),
                        libc::O_WRONLY
                            | libc::O_CREAT
                            | libc::O_EXCL
                            | libc::O_NOFOLLOW
                            | libc::O_CLOEXEC,
                        0o600,
                    )
                };
                if fd < 0 {
                    let open_err = std::io::Error::last_os_error();
                    if open_err.kind() == std::io::ErrorKind::AlreadyExists {
                        return Err(
                            "目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string()
                        );
                    }
                    return Err(format!("创建导出文件失败：{open_err}"));
                }
                let mut target_file = unsafe { File::from_raw_fd(fd) };
                let st = fstat_fd(target_file.as_raw_fd(), "导出文件")?;
                let target_id = stat_identity(&st);
                let target_guard = TempExportGuard {
                    dir: self,
                    c_name: c_target,
                    file_id: target_id,
                    armed: true,
                };
                if !is_regular_stat(&st) {
                    return Err("导出目标不是安全普通文件，拒绝写入".to_string());
                }
                target_file
                    .write_all(bytes)
                    .map_err(|error| format!("写入 .sup 失败：{error}"))?;
                target_file
                    .sync_all()
                    .map_err(|error| format!("同步 .sup 文件失败：{error}"))?;
                // 目标写入成功，解除 target_guard 清理，保留 temp guard 清理临时文件。
                let mut target_guard = target_guard;
                target_guard.armed = false;
                return Ok(());
            }
            drop(file);
            Err(format!("创建导出文件失败：{err}"))
        }
    }
}

#[cfg(windows)]
mod windows_exports {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
    use windows_sys::Win32::Foundation::{
        GENERIC_WRITE, HANDLE, OBJ_CASE_INSENSITIVE, STATUS_OBJECT_NAME_COLLISION,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        DELETE, FILE_ADD_FILE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_RENAME_INFO,
        FILE_RENAME_INFO_0, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
        FileDispositionInfo, FileRenameInfo, SYNCHRONIZE,
    };

    const FILE_CREATE: u32 = 2;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    #[repr(C)]
    struct UNICODE_STRING {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    #[repr(C)]
    struct OBJECT_ATTRIBUTES {
        length: u32,
        root_directory: HANDLE,
        object_name: *const UNICODE_STRING,
        attributes: u32,
        security_descriptor: *const c_void,
        security_quality_of_service: *const c_void,
    }

    #[repr(C)]
    union IO_STATUS_BLOCK_0 {
        status: i32,
        pointer: *mut c_void,
    }

    #[repr(C)]
    struct IO_STATUS_BLOCK {
        anonymous: IO_STATUS_BLOCK_0,
        information: usize,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file_handle: *mut HANDLE,
            desired_access: u32,
            object_attributes: *const OBJECT_ATTRIBUTES,
            io_status_block: *mut IO_STATUS_BLOCK,
            allocation_size: *const i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *const c_void,
            ea_length: u32,
        ) -> i32;
        fn RtlNtStatusToDosError(status: i32) -> u32;
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct WinFileIdentity {
        volume_serial: u32,
        index_high: u32,
        index_low: u32,
    }

    fn query_handle_info(handle: HANDLE, label: &str) -> Result<BY_HANDLE_FILE_INFORMATION, String> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("获取 {label} 句柄信息失败：{err}"));
        }
        Ok(info)
    }

    fn identity_from_info(info: &BY_HANDLE_FILE_INFORMATION) -> WinFileIdentity {
        WinFileIdentity {
            volume_serial: info.dwVolumeSerialNumber,
            index_high: info.nFileIndexHigh,
            index_low: info.nFileIndexLow,
        }
    }

    fn mark_handle_for_deletion(handle: HANDLE) -> Result<(), std::io::Error> {
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        let ok = unsafe {
            SetFileInformationByHandle(
                handle,
                FileDispositionInfo,
                (&info as *const FILE_DISPOSITION_INFO).cast::<c_void>(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn open_dir_no_reparse(path: &Path) -> Result<(File, WinFileIdentity), String> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|error| format!("检查 exports 目录失败：{error}"))?;
        if is_symlink_or_reparse(&meta) {
            return Err("exports 目录是符号链接或重解析点，拒绝写入".to_string());
        }
        if !meta.is_dir() {
            return Err("exports 路径不是目录".to_string());
        }
        let mut options = OpenOptions::new();
        options
            .read(true)
            .access_mode(
                FILE_LIST_DIRECTORY
                    | FILE_ADD_FILE
                    | FILE_TRAVERSE
                    | FILE_READ_ATTRIBUTES
                    | SYNCHRONIZE,
            )
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        let handle = options
            .open(path)
            .map_err(|error| format!("打开 exports 目录失败：{error}"))?;
        let info = query_handle_info(handle.as_raw_handle() as HANDLE, "exports 目录")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err("exports 目录是符号链接或重解析点，拒绝写入".to_string());
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            return Err("exports 路径不是目录".to_string());
        }
        Ok((handle, identity_from_info(&info)))
    }

    pub(super) struct VerifiedExportsDir {
        exports_dir: PathBuf,
        root: PathBuf,
        dir_handle: File,
        dir_id: WinFileIdentity,
    }

    pub(super) struct TempExportGuard {
        cleanup_handle: Option<File>,
        file_id: WinFileIdentity,
        armed: bool,
    }

    impl Drop for TempExportGuard {
        fn drop(&mut self) {
            if !self.armed {
                return;
            }
            // 直接对已打开的临时文件句柄调用 FileDispositionInfo 标记删除，
            // 无论外部目录路径是否被移走或替换，只删除本次创建的同一个文件对象。
            if let Some(cleanup_file) = self.cleanup_handle.take() {
                let handle = cleanup_file.as_raw_handle() as HANDLE;
                if let Ok(info) = query_handle_info(handle, "导出临时文件") {
                    let is_reparse = info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0;
                    let is_dir = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
                    if !is_reparse && !is_dir && identity_from_info(&info) == self.file_id {
                        let _ = mark_handle_for_deletion(handle);
                    }
                }
                drop(cleanup_file);
            }
        }
    }

    impl VerifiedExportsDir {
        pub(super) fn open(exports_dir: &Path, data_dir: &Path) -> Result<Self, String> {
            let data_root = std::fs::canonicalize(data_dir)
                .map_err(|error| format!("解析数据目录失败：{error}"))?;
            let (dir_handle, dir_id) = open_dir_no_reparse(exports_dir)?;
            let root = std::fs::canonicalize(exports_dir)
                .map_err(|error| format!("解析 exports 目录失败：{error}"))?;
            if !root.starts_with(&data_root) {
                return Err("exports 目录逃逸数据目录，拒绝写入".to_string());
            }
            let (_root_handle, root_id) = open_dir_no_reparse(&root)?;
            if root_id != dir_id {
                return Err("exports 目录在校验期间发生变化，拒绝写入".to_string());
            }
            Ok(Self {
                exports_dir: exports_dir.to_path_buf(),
                root,
                dir_handle,
                dir_id,
            })
        }

        pub(super) fn root(&self) -> &Path {
            &self.root
        }

        pub(super) fn verify_still_same_dir(&self) -> Result<(), String> {
            let (_cur_handle, cur_id) = open_dir_no_reparse(&self.exports_dir)?;
            if cur_id != self.dir_id {
                return Err("exports 目录在写入期间发生变化，拒绝写入".to_string());
            }
            let canonical = std::fs::canonicalize(&self.exports_dir)
                .map_err(|error| format!("解析 exports 目录失败：{error}"))?;
            if canonical != self.root {
                return Err("exports 目录在写入期间发生变化，拒绝写入".to_string());
            }
            Ok(())
        }

        pub(super) fn verify_target_slot(
            &self,
            target_name: &str,
            allow_existing: bool,
        ) -> Result<(), String> {
            let target = self.root.join(target_name);
            match std::fs::symlink_metadata(&target) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) {
                        return Err("目标路径是符号链接或重解析点，拒绝写入".to_string());
                    }
                    if !meta.is_file() {
                        return Err("目标路径不是普通文件，拒绝写入".to_string());
                    }
                    if !allow_existing {
                        return Err(
                            "目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string()
                        );
                    }
                    Ok(())
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(format!("检查目标路径失败：{error}")),
            }
        }

        /// 通过 `NtCreateFile` 以 `RootDirectory = self.dir_handle`、`FILE_CREATE (2)`
        /// 相对已验证目录句柄独占创建临时文件；创建冲突或失败时绝不构建 `TempExportGuard`。
        pub(super) fn create_temp_file(
            &self,
            temp_name: &str,
        ) -> Result<(File, TempExportGuard), String> {
            if temp_name.is_empty()
                || temp_name.contains('\0')
                || temp_name.contains('/')
                || temp_name.contains('\\')
            {
                return Err("导出临时文件名非法".to_string());
            }
            let mut name_utf16: Vec<u16> = std::ffi::OsStr::new(temp_name)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let length = u16::try_from((name_utf16.len() - 1) * std::mem::size_of::<u16>())
                .map_err(|_| "导出临时文件名过长".to_string())?;
            let maximum_length = u16::try_from(name_utf16.len() * std::mem::size_of::<u16>())
                .map_err(|_| "导出临时文件名过长".to_string())?;
            let unicode_name = UNICODE_STRING {
                length,
                maximum_length,
                buffer: name_utf16.as_mut_ptr(),
            };
            let object_attributes = OBJECT_ATTRIBUTES {
                length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
                root_directory: self.dir_handle.as_raw_handle() as HANDLE,
                object_name: &unicode_name,
                attributes: OBJ_CASE_INSENSITIVE,
                security_descriptor: std::ptr::null(),
                security_quality_of_service: std::ptr::null(),
            };
            let mut io_status = IO_STATUS_BLOCK {
                anonymous: IO_STATUS_BLOCK_0 { status: 0 },
                information: 0,
            };
            let mut raw_handle: HANDLE = std::ptr::null_mut();
            let status = unsafe {
                NtCreateFile(
                    &mut raw_handle,
                    GENERIC_WRITE | FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE,
                    &object_attributes,
                    &mut io_status,
                    std::ptr::null(),
                    FILE_ATTRIBUTE_NORMAL,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    FILE_CREATE,
                    FILE_NON_DIRECTORY_FILE
                        | FILE_SYNCHRONOUS_IO_NONALERT
                        | FILE_OPEN_REPARSE_POINT,
                    std::ptr::null(),
                    0,
                )
            };
            // `name_utf16`、`unicode_name`、`object_attributes` 在 `NtCreateFile` 返回后才结束生命周期。
            drop(name_utf16);
            if status < 0 {
                if status == STATUS_OBJECT_NAME_COLLISION {
                    return Err("创建导出临时文件失败：目标临时文件已存在".to_string());
                }
                let dos_err = unsafe { RtlNtStatusToDosError(status) };
                let err = std::io::Error::from_raw_os_error(dos_err as i32);
                return Err(format!("创建导出临时文件失败：{err}"));
            }
            if raw_handle.is_null() {
                return Err("创建导出临时文件失败：返回空句柄".to_string());
            }
            let file = unsafe { File::from_raw_handle(raw_handle as RawHandle) };
            let info = match query_handle_info(file.as_raw_handle() as HANDLE, "导出临时文件") {
                Ok(info) => info,
                Err(err) => {
                    let _ = mark_handle_for_deletion(file.as_raw_handle() as HANDLE);
                    return Err(err);
                }
            };
            let file_id = identity_from_info(&info);
            let cleanup_handle = match file.try_clone() {
                Ok(cloned) => cloned,
                Err(error) => {
                    let _ = mark_handle_for_deletion(file.as_raw_handle() as HANDLE);
                    return Err(format!("复制导出临时文件句柄失败：{error}"));
                }
            };
            let guard = TempExportGuard {
                cleanup_handle: Some(cleanup_handle),
                file_id,
                armed: true,
            };
            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
            {
                return Err("导出临时文件不是安全普通文件，拒绝写入".to_string());
            }
            Ok((file, guard))
        }

        pub(super) fn verify_temp_entry(&self, guard: &TempExportGuard) -> Result<(), String> {
            let Some(cleanup_file) = guard.cleanup_handle.as_ref() else {
                return Err("导出临时文件句柄不可用".to_string());
            };
            let info =
                query_handle_info(cleanup_file.as_raw_handle() as HANDLE, "导出临时文件")?;
            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
            {
                return Err("导出临时文件是符号链接或重解析点，拒绝替换".to_string());
            }
            if identity_from_info(&info) != guard.file_id {
                return Err("导出临时文件身份在提交前发生变化，拒绝替换".to_string());
            }
            Ok(())
        }

        fn rename_handle_to_target(
            &self,
            file: &File,
            target_name: &str,
            replace_if_exists: bool,
        ) -> Result<(), std::io::Error> {
            let utf16_name: Vec<u16> = std::ffi::OsStr::new(target_name).encode_wide().collect();
            let name_bytes = utf16_name.len() * std::mem::size_of::<u16>();
            let header_offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
            let total_bytes =
                (header_offset + name_bytes).max(std::mem::size_of::<FILE_RENAME_INFO>());
            let u64_len = total_bytes.div_ceil(std::mem::size_of::<u64>());
            let mut buffer = vec![0u64; u64_len];
            unsafe {
                let info_ptr = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
                (*info_ptr).Anonymous = FILE_RENAME_INFO_0 {
                    ReplaceIfExists: replace_if_exists,
                };
                (*info_ptr).RootDirectory = self.dir_handle.as_raw_handle() as HANDLE;
                (*info_ptr).FileNameLength = name_bytes as u32;
                let dst = buffer
                    .as_mut_ptr()
                    .cast::<u8>()
                    .add(header_offset)
                    .cast::<u16>();
                std::ptr::copy_nonoverlapping(utf16_name.as_ptr(), dst, utf16_name.len());
            }
            let ok = unsafe {
                SetFileInformationByHandle(
                    file.as_raw_handle() as HANDLE,
                    FileRenameInfo,
                    buffer.as_ptr().cast::<c_void>(),
                    total_bytes as u32,
                )
            };
            if ok == 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        }

        pub(super) fn publish_overwrite(
            &self,
            file: File,
            mut guard: TempExportGuard,
            target_name: &str,
        ) -> Result<(), String> {
            self.verify_temp_entry(&guard)?;
            self.rename_handle_to_target(&file, target_name, true)
                .map_err(|error| format!("替换导出文件失败：{error}"))?;
            let info = query_handle_info(file.as_raw_handle() as HANDLE, "最终导出文件")?;
            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
                || identity_from_info(&info) != guard.file_id
            {
                return Err("导出目标在替换后身份异常，拒绝确认".to_string());
            }
            guard.armed = false;
            drop(guard);
            drop(file);
            Ok(())
        }

        pub(super) fn publish_create_new(
            &self,
            file: File,
            mut guard: TempExportGuard,
            target_name: &str,
            _bytes: &[u8],
        ) -> Result<(), String> {
            self.verify_temp_entry(&guard)?;
            match self.rename_handle_to_target(&file, target_name, false) {
                Ok(()) => {
                    let info =
                        query_handle_info(file.as_raw_handle() as HANDLE, "最终导出文件")?;
                    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                        || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
                        || identity_from_info(&info) != guard.file_id
                    {
                        return Err("导出目标在提交后身份异常".to_string());
                    }
                    guard.armed = false;
                    drop(guard);
                    drop(file);
                    Ok(())
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string())
                }
                Err(error) => Err(format!("创建导出文件失败：{error}")),
            }
        }
    }
}

#[cfg(not(any(unix, windows)))]
mod fallback_exports {
    use super::*;

    fn open_dir_no_reparse(path: &Path) -> Result<File, String> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|error| format!("检查 exports 目录失败：{error}"))?;
        if is_symlink_or_reparse(&meta) {
            return Err("exports 目录是符号链接或重解析点，拒绝写入".to_string());
        }
        if !meta.is_dir() {
            return Err("exports 路径不是目录".to_string());
        }
        let handle = OpenOptions::new()
            .read(true)
            .open(path)
            .map_err(|error| format!("打开 exports 目录失败：{error}"))?;
        let handle_meta = handle
            .metadata()
            .map_err(|error| format!("检查 exports 目录句柄失败：{error}"))?;
        if is_symlink_or_reparse(&handle_meta) || !handle_meta.is_dir() {
            return Err("exports 目录是符号链接或重解析点，拒绝写入".to_string());
        }
        Ok(handle)
    }

    fn open_new_no_reparse(path: &Path) -> Result<File, std::io::Error> {
        OpenOptions::new().write(true).create_new(true).open(path)
    }

    pub(super) struct VerifiedExportsDir {
        exports_dir: PathBuf,
        root: PathBuf,
        _dir_handle: File,
    }

    pub(super) struct TempExportGuard {
        path: PathBuf,
        armed: bool,
    }

    impl Drop for TempExportGuard {
        fn drop(&mut self) {
            if self.armed {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }

    impl VerifiedExportsDir {
        pub(super) fn open(exports_dir: &Path, data_dir: &Path) -> Result<Self, String> {
            let data_root = std::fs::canonicalize(data_dir)
                .map_err(|error| format!("解析数据目录失败：{error}"))?;
            let handle = open_dir_no_reparse(exports_dir)?;
            let root = std::fs::canonicalize(exports_dir)
                .map_err(|error| format!("解析 exports 目录失败：{error}"))?;
            if !root.starts_with(&data_root) {
                return Err("exports 目录逃逸数据目录，拒绝写入".to_string());
            }
            Ok(Self {
                exports_dir: exports_dir.to_path_buf(),
                root,
                _dir_handle: handle,
            })
        }

        pub(super) fn root(&self) -> &Path {
            &self.root
        }

        pub(super) fn verify_still_same_dir(&self) -> Result<(), String> {
            let _handle = open_dir_no_reparse(&self.exports_dir)?;
            let canonical = std::fs::canonicalize(&self.exports_dir)
                .map_err(|error| format!("解析 exports 目录失败：{error}"))?;
            if canonical != self.root {
                return Err("exports 目录在写入期间发生变化，拒绝写入".to_string());
            }
            Ok(())
        }

        pub(super) fn verify_target_slot(
            &self,
            target_name: &str,
            allow_existing: bool,
        ) -> Result<(), String> {
            let target = self.root.join(target_name);
            match std::fs::symlink_metadata(&target) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) {
                        return Err("目标路径是符号链接或重解析点，拒绝写入".to_string());
                    }
                    if !meta.is_file() {
                        return Err("目标路径不是普通文件，拒绝写入".to_string());
                    }
                    if !allow_existing {
                        return Err(
                            "目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string()
                        );
                    }
                    Ok(())
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(format!("检查目标路径失败：{error}")),
            }
        }

        pub(super) fn create_temp_file(
            &self,
            temp_name: &str,
        ) -> Result<(File, TempExportGuard), String> {
            let temp_path = self.root.join(temp_name);
            let file = open_new_no_reparse(&temp_path)
                .map_err(|error| format!("创建导出临时文件失败：{error}"))?;
            let guard = TempExportGuard {
                path: temp_path,
                armed: true,
            };
            let meta = file
                .metadata()
                .map_err(|error| format!("检查导出临时文件失败：{error}"))?;
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err("导出临时文件不是安全普通文件，拒绝写入".to_string());
            }
            Ok((file, guard))
        }

        pub(super) fn verify_temp_entry(&self, guard: &TempExportGuard) -> Result<(), String> {
            let meta = std::fs::symlink_metadata(&guard.path)
                .map_err(|error| format!("检查导出临时文件失败：{error}"))?;
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err("导出临时文件是符号链接或重解析点，拒绝替换".to_string());
            }
            Ok(())
        }

        pub(super) fn publish_overwrite(
            &self,
            file: File,
            mut guard: TempExportGuard,
            target_name: &str,
        ) -> Result<(), String> {
            drop(file);
            self.verify_temp_entry(&guard)?;
            let target = self.root.join(target_name);
            std::fs::rename(&guard.path, &target)
                .map_err(|error| format!("替换导出文件失败：{error}"))?;
            guard.armed = false;
            Ok(())
        }

        pub(super) fn publish_create_new(
            &self,
            file: File,
            guard: TempExportGuard,
            target_name: &str,
            bytes: &[u8],
        ) -> Result<(), String> {
            drop(file);
            let target = self.root.join(target_name);
            match std::fs::hard_link(&guard.path, &target) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string())
                }
                Err(_) => {
                    let mut target_file = match open_new_no_reparse(&target) {
                        Ok(file) => file,
                        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                            return Err(
                                "目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string()
                            );
                        }
                        Err(error) => return Err(format!("创建导出文件失败：{error}")),
                    };
                    let meta = target_file
                        .metadata()
                        .map_err(|error| format!("检查导出文件失败：{error}"))?;
                    if is_symlink_or_reparse(&meta) || !meta.is_file() {
                        drop(target_file);
                        let _ = std::fs::remove_file(&target);
                        return Err("导出目标不是安全普通文件，拒绝写入".to_string());
                    }
                    if let Err(error) = target_file
                        .write_all(bytes)
                        .and_then(|()| target_file.sync_all())
                    {
                        drop(target_file);
                        let _ = std::fs::remove_file(&target);
                        return Err(format!("写入 .sup 失败：{error}"));
                    }
                    Ok(())
                }
            }
        }
    }
}

#[cfg(unix)]
use unix_exports::VerifiedExportsDir;
#[cfg(windows)]
use windows_exports::VerifiedExportsDir;
#[cfg(not(any(unix, windows)))]
use fallback_exports::VerifiedExportsDir;

/// 将已完成任务的 `.sup` 安全导出到 `<data_dir>/exports/`，
/// 把创建、提交与清理全部锚定在经校验的目录句柄上，并与取消/超时门控同步互斥。
fn export_job_sup_controlled(
    ctx: &McpContext,
    id: &str,
    requested_name: Option<&str>,
    overwrite: bool,
    token: &CancelToken,
    deadline: StdInstant,
    commit_gate: &CommitGate,
) -> Result<Value, ExportStepError> {
    if token.is_cancelled() || StdInstant::now() >= deadline {
        return Err(ExportStepError::Cancelled);
    }

    let (default_file_name, bytes) = match ctx.pgs.read_job_sup(id) {
        SupReadResult::Ok { file_name, bytes } => (file_name, bytes),
        SupReadResult::NotFound => return Err(ExportStepError::Message("任务不存在或已过期".to_string())),
        SupReadResult::NotReady(_) => {
            return Err(ExportStepError::Message("任务尚未完成，无法导出 .sup".to_string()));
        }
        SupReadResult::Expired(_) => {
            return Err(ExportStepError::Message("产物文件已过期或被清理，请重新渲染".to_string()));
        }
    };

    let raw_name = requested_name.unwrap_or(default_file_name.as_str());
    let file_name = validate_export_file_name(raw_name).map_err(ExportStepError::Message)?;

    let exports_dir = ctx.paths.data_dir.join(EXPORTS_DIR_NAME);
    std::fs::create_dir_all(&exports_dir)
        .map_err(|error| ExportStepError::Message(format!("创建 exports 目录失败：{error}")))?;

    let dir = VerifiedExportsDir::open(&exports_dir, &ctx.paths.data_dir)
        .map_err(ExportStepError::Message)?;
    dir.verify_target_slot(&file_name, overwrite)
        .map_err(ExportStepError::Message)?;

    #[cfg(test)]
    let test_hooks = get_export_test_hooks(id);

    #[cfg(test)]
    let temp_name = test_hooks
        .as_ref()
        .and_then(|hooks| hooks.fixed_temp_name.clone())
        .unwrap_or_else(|| format!(".export-{}.tmp", uuid::Uuid::new_v4()));
    #[cfg(not(test))]
    let temp_name = format!(".export-{}.tmp", uuid::Uuid::new_v4());

    let (mut file, temp_guard) = dir
        .create_temp_file(&temp_name)
        .map_err(ExportStepError::Message)?;

    file.write_all(&bytes)
        .map_err(|error| ExportStepError::Message(format!("写入 .sup 失败：{error}")))?;
    file.sync_all()
        .map_err(|error| ExportStepError::Message(format!("同步 .sup 文件失败：{error}")))?;

    #[cfg(test)]
    if let Some(hooks) = test_hooks.as_ref() {
        if let Some(before_commit) = hooks.before_commit.as_ref() {
            before_commit(&exports_dir);
        }
    }

    if token.is_cancelled() || StdInstant::now() >= deadline {
        return Err(ExportStepError::Cancelled);
    }

    // 提交前文件系统一致性校验放在 `CommitGate` 互斥锁之外，避免慢 I/O 阻塞超时/停服取消。
    dir.verify_still_same_dir()
        .map_err(ExportStepError::Message)?;
    #[cfg(test)]
    if let Some(hooks) = test_hooks.as_ref() {
        if let Some(during_precheck) = hooks.during_precheck.as_ref() {
            during_precheck(&exports_dir);
        }
    }
    dir.verify_temp_entry(&temp_guard)
        .map_err(ExportStepError::Message)?;
    dir.verify_target_slot(&file_name, overwrite)
        .map_err(ExportStepError::Message)?;

    let mut commit_guard = commit_gate.try_begin_commit(Some(deadline))?;

    #[cfg(test)]
    if let Some(hooks) = test_hooks.as_ref() {
        if let Some(after_approved) = hooks.after_commit_approved.as_ref() {
            after_approved(&exports_dir);
        }
    }

    let publish_result = if overwrite {
        dir.publish_overwrite(file, temp_guard, &file_name)
    } else {
        dir.publish_create_new(file, temp_guard, &file_name, &bytes)
    };

    match publish_result {
        Ok(()) => {
            let saved = dir.root().join(&file_name);
            let payload = json!({
                "savedPath": saved.to_string_lossy(),
                "sizeBytes": bytes.len() as u64,
                "fileName": file_name
            });
            commit_gate.finish_commit(ExportCommitOutcome::Ok(payload.clone()));
            commit_guard.finished = true;
            Ok(payload)
        }
        Err(message) => {
            commit_gate.finish_commit(ExportCommitOutcome::Err(message.clone()));
            commit_guard.finished = true;
            Err(ExportStepError::Message(message))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_response_budget_enforces_exact_16mib_and_never_exceeds_buffer_limit() {
        let sample_item = RpcItem::Result {
            id: json!(1),
            outcome: DispatchOutcome::Tool(ToolOutcome::SuccessJson(json!({
                "payload": ""
            }))),
        };
        let empty_bytes = match serialize_single_item_with_limit(&sample_item, MAX_RESPONSE_BYTES)
            .body
        {
            Some(bytes) => bytes.len(),
            None => panic!("expected response body"),
        };
        assert!(empty_bytes < MAX_RESPONSE_BYTES);
        let remaining = MAX_RESPONSE_BYTES - empty_bytes;
        // 每个 `\"` 经双层 JSON 编码后占用 `\\"` -> `\\\\\"` 等，先以纯 'a' + 尾部可转义字符精确凑齐 16 MiB。
        // 其中 1 个 `"` 字符在内层为 `\"` (2 字节)，外层转义为 `\\\"` (4 字节)；1 个 `a` 占 1 字节。
        let escaped_count = 16usize;
        let escaped_encoded_bytes = escaped_count * 4;
        let filler_len = remaining - escaped_encoded_bytes;
        let mut content = "a".repeat(filler_len);
        content.push_str(&"\"".repeat(escaped_count));

        let exact_item = RpcItem::Result {
            id: json!(1),
            outcome: DispatchOutcome::Tool(ToolOutcome::SuccessJson(json!({
                "payload": content
            }))),
        };
        reset_writer_probe();
        let ok_res = serialize_single_item_with_limit(&exact_item, MAX_RESPONSE_BYTES);
        let (peak_len, peak_cap) = writer_probe_peaks();
        let ok_bytes = ok_res.body.expect("exact 16 MiB should succeed");
        assert_eq!(ok_bytes.len(), MAX_RESPONSE_BYTES);
        assert!(peak_len <= MAX_RESPONSE_BYTES);
        assert!(peak_cap <= MAX_RESPONSE_BYTES);

        // +1 字节（含需转义字符 `"`）：必须立即中止，返回小型 -32603 错误且缓冲从未超过 16 MiB。
        let mut exact_plus_one = "a".repeat(filler_len + 1);
        exact_plus_one.push_str(&"\"".repeat(escaped_count));
        let over_item = RpcItem::Result {
            id: json!(1),
            outcome: DispatchOutcome::Tool(ToolOutcome::SuccessJson(json!({
                "payload": exact_plus_one
            }))),
        };
        reset_writer_probe();
        let err_res = serialize_single_item_with_limit(&over_item, MAX_RESPONSE_BYTES);
        let (over_peak_len, over_peak_cap) = writer_probe_peaks();
        assert!(
            over_peak_len <= MAX_RESPONSE_BYTES,
            "写入长度不得越过 16 MiB: {over_peak_len}"
        );
        assert!(
            over_peak_cap <= MAX_RESPONSE_BYTES,
            "缓冲容量不得越过 16 MiB: {over_peak_cap}"
        );
        let err_bytes = err_res.body.expect("error body");
        assert!(err_bytes.len() < 512, "超限应返回小型错误响应");
        let parsed: Value = serde_json::from_slice(&err_bytes).expect("valid error json");
        assert_eq!(parsed["error"]["code"].as_i64(), Some(-32603));
    }

    #[tokio::test]
    async fn mcp_response_budget_enforces_batch_combined_limit_without_partial_json() {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = crate::paths::AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("dirs");
        let engine_config = crate::pgs::PgsEngineConfig::from_map(
            &std::collections::HashMap::new(),
            &paths.pgs_tmp_dir,
            "x86_64-unknown-linux-gnu",
        );
        let pgs = Arc::new(crate::pgs::PgsJobManager::new(
            paths.clone(),
            paths.pgs_tmp_dir.clone(),
            crate::pgs::PgsLimits::default(),
            engine_config,
            None,
        ));
        let ctx = McpContext {
            app_version: "1.0.0-test".to_string(),
            paths,
            pgs,
        };

        // 构造两条各自低于 16 MiB（约 9 MiB），但合在同一 batch 后超过 16 MiB 的响应。
        let half_srt = format!(
            "1\n00:00:01,000 --> 00:00:02,000\n{}\n",
            "x".repeat(9 * 1024 * 1024)
        );
        // 用内部自定义 budget=1024*1024 测试两条各 ~600 KiB（含转义字符）合并后超限，且走真实 handle_json_rpc_inner 流式 batch！
        let item_srt = format!(
            "1\n00:00:01,000 --> 00:00:02,000\n{}\n",
            "a\"b".repeat(100 * 1024)
        );
        let batch_payload = serde_json::to_vec(&json!([
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"srt": item_srt}}
            },
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"srt": item_srt}}
            }
        ]))
        .unwrap();

        // 先验证单条响应合法且未超 1 MiB
        let single_payload = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "subtitle_clean_srt", "arguments": {"srt": item_srt}}
        }))
        .unwrap();
        let control = DispatchControl::for_direct_call();
        let single_res = handle_json_rpc_inner(&ctx, &single_payload, &control, 1024 * 1024).await;
        let single_bytes = single_res.body.expect("single body");
        let single_json: Value = serde_json::from_slice(&single_bytes).unwrap();
        assert!(single_json.get("result").is_some(), "单条应合规通过");
        assert!(single_bytes.len() <= 1024 * 1024);

        // 两条合并超过 1 MiB 时，必须返回完整可解析的小型 -32603 错误，绝不发送半截 JSON
        reset_writer_probe();
        let batch_res = handle_json_rpc_inner(&ctx, &batch_payload, &control, 1024 * 1024).await;
        let (peak_len, peak_cap) = writer_probe_peaks();
        assert!(peak_len <= 1024 * 1024);
        assert!(peak_cap <= 1024 * 1024);
        let batch_bytes = batch_res.body.expect("batch error body");
        let batch_json: Value =
            serde_json::from_slice(&batch_bytes).expect("不得发送半截 JSON");
        assert_eq!(batch_json["error"]["code"].as_i64(), Some(-32603));

        // 同时用默认 16 MiB 限额对真实大 batch（两项各 ~9.5 MiB）做全量验证
        let big_batch = serde_json::to_vec(&json!([
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"srt": half_srt}}
            },
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"srt": half_srt}}
            }
        ]))
        .unwrap();
        // 注意：若单条 9.5 MiB，两条 19 MiB 会超出 16 MiB 预算
        let full_single = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "subtitle_clean_srt", "arguments": {"srt": half_srt}}
        }))
        .unwrap();
        let full_single_res = handle_json_rpc(&ctx, &full_single).await;
        let full_single_bytes = full_single_res.body.unwrap();
        assert!(full_single_bytes.len() <= MAX_RESPONSE_BYTES);
        assert!(
            serde_json::from_slice::<Value>(&full_single_bytes)
                .unwrap()
                .get("result")
                .is_some()
        );
        // 测试用两条各 9.5 MiB 的批处理（直接构造请求，即便超过 12MB HTTP 上限也能直接验证 protocol 层 16 MiB 预算）
        reset_writer_probe();
        let full_batch_res = handle_json_rpc(&ctx, &big_batch).await;
        let (full_peak_len, full_peak_cap) = writer_probe_peaks();
        assert!(full_peak_len <= MAX_RESPONSE_BYTES);
        assert!(full_peak_cap <= MAX_RESPONSE_BYTES);
        let full_batch_bytes = full_batch_res.body.unwrap();
        let full_batch_json: Value =
            serde_json::from_slice(&full_batch_bytes).expect("batch 超限后不得输出半截 JSON");
        assert_eq!(full_batch_json["error"]["code"].as_i64(), Some(-32603));
    }
}
