//! MCP JSON-RPC 2.0 协议与字幕大师 11 个核心工具。
//!
//! 服务实现 MCP Streamable HTTP `2025-06-18`，并兼容协商 `2025-03-26`。
//! 仅依赖既有 `serde_json` / 业务模块，不引入额外 crate。

#[cfg(not(unix))]
use std::fs::OpenOptions;
use std::fs::{File, Metadata};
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

use super::types::{McpAccessMode, McpAuthSnapshot, McpToolCatalogItem};
use super::McpContext;

/// 服务默认实现并优先协商的 MCP Streamable HTTP 协议版本。
pub const PROTOCOL_VERSION: &str = "2025-06-18";
/// 向后兼容的 MCP Streamable HTTP 协议版本。
pub const LEGACY_PROTOCOL_VERSION: &str = "2025-03-26";
pub const SERVER_NAME: &str = "subtitle-master";

/// 单次请求使用的 MCP 协议版本（由 `MCP-Protocol-Version` 请求头决定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum McpProtocolVersion {
    #[default]
    V2025_03_26,
    V2025_06_18,
}

impl McpProtocolVersion {
    /// 仅显式声明 `2025-06-18` 时启用新协议行为；缺省头与旧版本均走兼容模式。
    pub(crate) fn from_header(header: Option<&str>) -> Self {
        match header {
            Some(PROTOCOL_VERSION) => Self::V2025_06_18,
            _ => Self::V2025_03_26,
        }
    }
}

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

/// MCP 工具注解，供客户端区分只读/破坏性操作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct McpToolAnnotations {
    #[serde(rename = "readOnlyHint")]
    pub read_only_hint: bool,
    #[serde(rename = "destructiveHint")]
    pub destructive_hint: bool,
}

impl McpToolAnnotations {
    const READ_ONLY: Self = Self {
        read_only_hint: true,
        destructive_hint: false,
    };
    const NON_DESTRUCTIVE_WRITE: Self = Self {
        read_only_hint: false,
        destructive_hint: false,
    };
    const DESTRUCTIVE_WRITE: Self = Self {
        read_only_hint: false,
        destructive_hint: true,
    };
}

/// 对外的工具描述（`inputSchema` 使用 camelCase 字段名）。
#[derive(Debug, Clone, Serialize)]
pub struct McpToolInfo {
    pub name: &'static str,
    pub description: &'static str,
    #[serde(rename = "inputSchema")]
    pub input_schema: Value,
    pub annotations: McpToolAnnotations,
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
    Unauthorized,
}

impl AbortReason {
    fn message(self) -> &'static str {
        match self {
            Self::Timeout => "工具执行超时（60 秒）",
            Self::Cancelled => "服务正在停机，请求已取消",
            Self::Unauthorized => "Request no longer authorized",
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
            guard.iter().filter_map(Weak::upgrade).collect::<Vec<_>>()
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
            guard.iter().filter_map(Weak::upgrade).collect::<Vec<_>>()
        };
        for child in children {
            Self { inner: child }.cancel();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AdmissionReject {
    Stopped,
    GenerationMismatch,
    AccessModeMismatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuthGateStatus {
    Authorized,
    Revoked,
    ShuttingDown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SideEffectReject {
    Unauthorized,
    Cancelled,
    Timeout,
    Commit(String),
}

struct AuthGateState {
    accepting: bool,
    generation: u64,
    access_mode: McpAccessMode,
    snapshot: Option<Arc<McpAuthSnapshot>>,
    generation_cancel: CancelSource,
}

/// 鉴权代次/权限模式与写操作准入的原子闸门。
///
/// 所有状态判定都在同一个极短的标准库互斥锁内完成：撤销代次会切换
/// `generation_cancel` 并取消旧代次；写操作准入则在持锁期间完成授权复核与
/// `CommitGate` 提交批准，保证与撤销严格串行化。
pub(crate) struct AuthAdmissionGate {
    root_cancel: CancelSource,
    state: Mutex<AuthGateState>,
}

impl AuthAdmissionGate {
    #[allow(dead_code)]
    pub(crate) fn new(
        root_cancel: CancelSource,
        generation: u64,
        access_mode: McpAccessMode,
    ) -> Self {
        let generation_cancel = root_cancel.new_child();
        Self {
            root_cancel,
            state: Mutex::new(AuthGateState {
                accepting: true,
                generation,
                access_mode,
                snapshot: None,
                generation_cancel,
            }),
        }
    }

    pub(crate) fn new_with_snapshot(
        root_cancel: CancelSource,
        snapshot: Arc<McpAuthSnapshot>,
    ) -> Self {
        let generation_cancel = root_cancel.new_child();
        Self {
            root_cancel,
            state: Mutex::new(AuthGateState {
                accepting: true,
                generation: snapshot.generation,
                access_mode: snapshot.access_mode,
                snapshot: Some(snapshot),
                generation_cancel,
            }),
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, AuthGateState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn current_snapshot(&self) -> Option<Arc<McpAuthSnapshot>> {
        self.lock_state().snapshot.clone()
    }

    pub(crate) fn replace_auth_snapshot(
        &self,
        mut next: McpAuthSnapshot,
    ) -> Result<Arc<McpAuthSnapshot>, String> {
        let (published, old_cancel) = {
            let mut guard = self.lock_state();
            let next_generation = guard
                .generation
                .checked_add(1)
                .ok_or_else(|| "MCP auth generation exhausted".to_string())?;
            next.generation = next_generation;
            let published = Arc::new(next);
            guard.generation = published.generation;
            guard.access_mode = published.access_mode;
            guard.snapshot = Some(Arc::clone(&published));
            let fresh = self.root_cancel.new_child();
            let old_cancel = std::mem::replace(&mut guard.generation_cancel, fresh);
            (published, old_cancel)
        };
        old_cancel.cancel();
        Ok(published)
    }

    #[allow(dead_code)]
    pub(crate) fn admit_request(
        &self,
        fixed_generation: u64,
        fixed_access_mode: McpAccessMode,
    ) -> Result<CancelSource, AdmissionReject> {
        self.admit_request_with_snapshot(fixed_generation, fixed_access_mode)
            .map_err(|(reject, _)| reject)
    }

    pub(crate) fn admit_request_with_snapshot(
        &self,
        fixed_generation: u64,
        fixed_access_mode: McpAccessMode,
    ) -> Result<CancelSource, (AdmissionReject, Option<Arc<McpAuthSnapshot>>)> {
        let guard = self.lock_state();
        if !guard.accepting {
            return Err((AdmissionReject::Stopped, guard.snapshot.clone()));
        }
        if guard.generation != fixed_generation {
            return Err((AdmissionReject::GenerationMismatch, guard.snapshot.clone()));
        }
        if guard.access_mode != fixed_access_mode {
            return Err((AdmissionReject::AccessModeMismatch, guard.snapshot.clone()));
        }
        Ok(guard.generation_cancel.new_child())
    }

    #[allow(dead_code)]
    pub(crate) fn advance_auth(&self, new_generation: u64, new_access_mode: McpAccessMode) {
        let old_cancel = {
            let mut guard = self.lock_state();
            guard.generation = new_generation;
            guard.access_mode = new_access_mode;
            let fresh = self.root_cancel.new_child();
            std::mem::replace(&mut guard.generation_cancel, fresh)
        };
        old_cancel.cancel();
    }

    pub(crate) fn stop_accepting(&self) {
        let mut guard = self.lock_state();
        guard.accepting = false;
    }

    fn status_for(
        &self,
        fixed_generation: u64,
        fixed_access_mode: McpAccessMode,
    ) -> AuthGateStatus {
        let guard = self.lock_state();
        if guard.generation != fixed_generation || guard.access_mode != fixed_access_mode {
            AuthGateStatus::Revoked
        } else if !guard.accepting {
            AuthGateStatus::ShuttingDown
        } else {
            AuthGateStatus::Authorized
        }
    }

    pub(crate) fn try_admit_side_effect<'a>(
        &self,
        fixed_generation: u64,
        required_access: McpAccessMode,
        req_cancel: &CancelSource,
        deadline: TokioInstant,
        commit_gate: Option<&'a CommitGate>,
    ) -> Result<Option<CommitGuard<'a>>, SideEffectReject> {
        let guard = self.lock_state();
        if !guard.accepting || guard.generation != fixed_generation {
            return Err(SideEffectReject::Unauthorized);
        }
        if required_access == McpAccessMode::ReadWrite
            && guard.access_mode != McpAccessMode::ReadWrite
        {
            return Err(SideEffectReject::Unauthorized);
        }
        if req_cancel.is_cancelled() {
            return Err(SideEffectReject::Cancelled);
        }
        if TokioInstant::now() >= deadline {
            return Err(SideEffectReject::Timeout);
        }
        match commit_gate {
            Some(gate) => match gate.try_begin_commit_tokio(deadline) {
                Ok(commit_guard) => Ok(Some(commit_guard)),
                Err(ExportStepError::Cancelled) => Err(SideEffectReject::Cancelled),
                Err(ExportStepError::Timeout) => Err(SideEffectReject::Timeout),
                Err(ExportStepError::Unauthorized) => Err(SideEffectReject::Unauthorized),
                Err(ExportStepError::Message(message)) => Err(SideEffectReject::Commit(message)),
            },
            None => Ok(None),
        }
    }
}

#[derive(Clone, Debug)]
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

pub(crate) struct CommitGuard<'a> {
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
    fn try_begin_commit_tokio(
        &self,
        deadline: TokioInstant,
    ) -> Result<CommitGuard<'_>, ExportStepError> {
        self.try_begin_commit_with(|| TokioInstant::now() >= deadline)
    }

    fn try_begin_commit_with(
        &self,
        expired: impl FnOnce() -> bool,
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
        if expired() {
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
    Timeout,
    Unauthorized,
}

#[derive(Clone)]
pub(crate) struct DispatchControl {
    pub(crate) blocking_permits: Arc<Semaphore>,
    pub(crate) cancel: CancelSource,
    pub(crate) deadline: TokioInstant,
    pub(crate) auth_gate: Option<Arc<AuthAdmissionGate>>,
    pub(crate) fixed_generation: u64,
    pub(crate) fixed_access_mode: McpAccessMode,
    pub(crate) protocol_version: McpProtocolVersion,
    #[cfg(test)]
    pub(crate) blocking_permits_wait_hook: Option<Arc<Notify>>,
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
            auth_gate: None,
            fixed_generation: 1,
            fixed_access_mode: McpAccessMode::ReadWrite,
            protocol_version: McpProtocolVersion::V2025_03_26,
            #[cfg(test)]
            blocking_permits_wait_hook: None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new_with_auth(
        blocking_permits: Arc<Semaphore>,
        cancel: CancelSource,
        timeout: Duration,
        auth_gate: Arc<AuthAdmissionGate>,
        fixed_generation: u64,
        fixed_access_mode: McpAccessMode,
        protocol_version: McpProtocolVersion,
    ) -> Self {
        Self {
            blocking_permits,
            cancel,
            deadline: TokioInstant::now() + timeout,
            auth_gate: Some(auth_gate),
            fixed_generation,
            fixed_access_mode,
            protocol_version,
            #[cfg(test)]
            blocking_permits_wait_hook: None,
        }
    }

    pub(crate) fn with_protocol_version(mut self, protocol_version: McpProtocolVersion) -> Self {
        self.protocol_version = protocol_version;
        self
    }

    fn for_direct_call() -> Self {
        static DIRECT_PERMITS: OnceLock<Arc<Semaphore>> = OnceLock::new();
        let permits =
            Arc::clone(DIRECT_PERMITS.get_or_init(|| Arc::new(Semaphore::new(MAX_BLOCKING_TASKS))));
        Self::new(permits, CancelSource::new(), Duration::from_secs(60))
    }

    fn std_deadline(&self) -> StdInstant {
        let remaining = self.deadline.saturating_duration_since(TokioInstant::now());
        StdInstant::now() + remaining
    }

    fn auth_gate_status(&self) -> Option<AuthGateStatus> {
        self.auth_gate
            .as_ref()
            .map(|gate| gate.status_for(self.fixed_generation, self.fixed_access_mode))
    }

    /// 将取消/中止统一归类：撤销代次或权限失效优先判定为未授权；
    /// 同代次真正停服保留 Cancelled；截止时间已过且未撤销时保留 Timeout。
    fn classify_cancel(&self) -> AbortReason {
        match self.auth_gate_status() {
            Some(AuthGateStatus::Revoked) => AbortReason::Unauthorized,
            Some(AuthGateStatus::ShuttingDown) => AbortReason::Cancelled,
            Some(AuthGateStatus::Authorized) | None => {
                if TokioInstant::now() >= self.deadline {
                    AbortReason::Timeout
                } else {
                    AbortReason::Cancelled
                }
            }
        }
    }

    fn check_active(&self) -> Result<(), AbortReason> {
        match self.auth_gate_status() {
            Some(AuthGateStatus::Revoked) => return Err(AbortReason::Unauthorized),
            Some(AuthGateStatus::ShuttingDown) => return Err(AbortReason::Cancelled),
            Some(AuthGateStatus::Authorized) | None => {}
        }
        if self.cancel.is_cancelled() {
            return Err(self.classify_cancel());
        }
        if TokioInstant::now() >= self.deadline {
            self.cancel.cancel();
            return Err(AbortReason::Timeout);
        }
        Ok(())
    }

    fn classify_abort(&self, reason: AbortReason) -> AbortReason {
        match self.auth_gate_status() {
            Some(AuthGateStatus::Revoked) => AbortReason::Unauthorized,
            Some(AuthGateStatus::ShuttingDown) => match reason {
                AbortReason::Timeout => AbortReason::Timeout,
                _ => AbortReason::Cancelled,
            },
            Some(AuthGateStatus::Authorized) | None => match reason {
                AbortReason::Cancelled if TokioInstant::now() >= self.deadline => {
                    AbortReason::Timeout
                }
                other => other,
            },
        }
    }

    fn try_admit_side_effect<'a>(
        &self,
        required_access: McpAccessMode,
        commit_gate: Option<&'a CommitGate>,
    ) -> Result<Option<CommitGuard<'a>>, SideEffectReject> {
        if let Some(gate) = &self.auth_gate {
            return gate.try_admit_side_effect(
                self.fixed_generation,
                required_access,
                &self.cancel,
                self.deadline,
                commit_gate,
            );
        }
        if required_access == McpAccessMode::ReadWrite
            && self.fixed_access_mode != McpAccessMode::ReadWrite
        {
            return Err(SideEffectReject::Unauthorized);
        }
        if self.cancel.is_cancelled() {
            return Err(SideEffectReject::Cancelled);
        }
        if TokioInstant::now() >= self.deadline {
            self.cancel.cancel();
            return Err(SideEffectReject::Timeout);
        }
        match commit_gate {
            Some(gate) => match gate.try_begin_commit_tokio(self.deadline) {
                Ok(guard) => Ok(Some(guard)),
                Err(ExportStepError::Cancelled) => Err(SideEffectReject::Cancelled),
                Err(ExportStepError::Timeout) => Err(SideEffectReject::Timeout),
                Err(ExportStepError::Unauthorized) => Err(SideEffectReject::Unauthorized),
                Err(ExportStepError::Message(message)) => Err(SideEffectReject::Commit(message)),
            },
            None => Ok(None),
        }
    }
}

fn side_effect_reject_to_abort(reject: SideEffectReject) -> AbortReason {
    match reject {
        SideEffectReject::Unauthorized => AbortReason::Unauthorized,
        SideEffectReject::Cancelled => AbortReason::Cancelled,
        SideEffectReject::Timeout => AbortReason::Timeout,
        SideEffectReject::Commit(_) => AbortReason::Unauthorized,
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
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_list_fonts",
            description: "列出内置与自定义字体目录中可用的字体及目录计数。",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::READ_ONLY,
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
            annotations: McpToolAnnotations::READ_ONLY,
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
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_pgs_capabilities",
            description: "探测 ASS→PGS 渲染引擎能力、可用分辨率/帧率、字体数量与队列限制。",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::READ_ONLY,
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
            annotations: McpToolAnnotations::READ_ONLY,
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
            annotations: McpToolAnnotations::READ_ONLY,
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
            annotations: McpToolAnnotations::NON_DESTRUCTIVE_WRITE,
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
            annotations: McpToolAnnotations::READ_ONLY,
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
            annotations: McpToolAnnotations::DESTRUCTIVE_WRITE,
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
            annotations: McpToolAnnotations::DESTRUCTIVE_WRITE,
        },
    ]
}

/// 返回工具所需的访问权限级别；未知工具返回 `None`。
pub fn tool_required_access(name: &str) -> Option<McpAccessMode> {
    match name {
        "subtitle_app_info"
        | "subtitle_list_fonts"
        | "subtitle_clean_srt"
        | "subtitle_srt_to_ass"
        | "subtitle_pgs_capabilities"
        | "subtitle_pgs_normalize_ass"
        | "subtitle_pgs_check_fonts"
        | "subtitle_pgs_get_job" => Some(McpAccessMode::ReadOnly),
        "subtitle_pgs_create_job" | "subtitle_pgs_cancel_job" | "subtitle_pgs_save_job_sup" => {
            Some(McpAccessMode::ReadWrite)
        }
        _ => None,
    }
}

/// 供状态 DTO/设置页展示的工具目录（含访问级别）。
pub fn tool_catalog_items() -> Vec<McpToolCatalogItem> {
    tool_infos()
        .into_iter()
        .map(|tool| McpToolCatalogItem {
            name: tool.name.to_string(),
            description: tool.description.to_string(),
            access: tool_required_access(tool.name).unwrap_or(McpAccessMode::ReadOnly),
        })
        .collect()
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

    fn len(&self) -> usize {
        self.buf.len()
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
    Result {
        id: Value,
        outcome: DispatchOutcome,
    },
    Error {
        id: Value,
        code: i64,
        message: String,
    },
}

fn serialize_rpc_item_into(writer: &mut BoundedJsonWriter, item: &RpcItem) -> std::io::Result<()> {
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

fn serialize_rpc_item_to_vec(item: &RpcItem, limit: usize) -> Result<Vec<u8>, ()> {
    let mut writer = BoundedJsonWriter::new(limit);
    serialize_rpc_item_into(&mut writer, item).map_err(|_| ())?;
    Ok(writer.into_inner())
}

fn serialize_single_item_with_limit(item: &RpcItem, limit: usize) -> RpcSerializedResponse {
    match serialize_rpc_item_to_vec(item, limit) {
        Ok(bytes) => RpcSerializedResponse {
            status: 200,
            body: Some(bytes),
        },
        Err(()) => budget_exceeded_serialized_response(),
    }
}

const RESPONSE_BUDGET_ERROR_MESSAGE: &str = "响应体超出 16 MiB 上限";
/// 工具结果会被序列化进 MCP `text` 字符串，再作为外层 JSON 字符串转义一次；
/// 12 倍足以覆盖所有单字节输入在双层转义下的最坏膨胀（含控制字符 `\u00XX`）。
const JSON_IN_JSON_ESCAPE_MULTIPLIER: usize = 12;
/// 覆盖快照固定字段、数值、失败详情（引擎日志尾部上限约 3.2 KiB）与固定错误消息。
const WRITE_TOOL_STRUCTURAL_RESERVE: usize = 16 * 1024;
/// 覆盖工具结果包装、JSON-RPC 信封、错误响应等非转义结构开销。
const WRITE_TOOL_ENVELOPE_RESERVE: usize = 512;
const PGS_JOB_ID_BOUND: usize = 64;
const FILL_ERROR_MESSAGES: [&str; 4] = [
    "Request no longer authorized",
    "工具执行超时（60 秒）",
    "服务正在停机，请求已取消",
    RESPONSE_BUDGET_ERROR_MESSAGE,
];

fn budget_exceeded_serialized_response() -> RpcSerializedResponse {
    internal_error_serialized_response(RESPONSE_BUDGET_ERROR_MESSAGE)
}

struct ValidatedEnvelope<'a> {
    method: &'a str,
    has_id: bool,
    id: Value,
    params: Option<&'a Value>,
}

struct EnvelopeError {
    id: Value,
    message: &'static str,
}

/// 统一的 JSON-RPC 信封结构校验：单请求与旧版 batch 分类/预算估算共用，
/// 仅当结构完全合法时才允许归类为静默通知。
fn validate_envelope(value: &Value) -> Result<ValidatedEnvelope<'_>, EnvelopeError> {
    let Some(obj) = value.as_object() else {
        return Err(EnvelopeError {
            id: Value::Null,
            message: "无效的 JSON-RPC 请求",
        });
    };
    let raw_id = obj.get("id");
    let id = match raw_id {
        Some(id) if id.is_string() || id.is_number() => id.clone(),
        Some(_) => {
            return Err(EnvelopeError {
                id: Value::Null,
                message: "无效的请求 id",
            });
        }
        None => Value::Null,
    };
    let has_id = raw_id.is_some();
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(EnvelopeError {
            id,
            message: "无效的 JSON-RPC 请求",
        });
    }
    let Some(method) = obj
        .get("method")
        .and_then(Value::as_str)
        .filter(|method| !method.is_empty())
    else {
        return Err(EnvelopeError {
            id,
            message: "无效的 JSON-RPC 请求",
        });
    };
    let params = obj.get("params");
    if let Some(params) = params {
        if !matches!(params, Value::Object(_) | Value::Array(_)) {
            return Err(EnvelopeError {
                id,
                message: "无效的 JSON-RPC 请求",
            });
        }
    }
    Ok(ValidatedEnvelope {
        method,
        has_id,
        id,
        params,
    })
}

fn is_legacy_batch_notification(value: &Value) -> bool {
    match validate_envelope(value) {
        Ok(envelope) => !envelope.has_id,
        Err(_) => false,
    }
}

fn raw_response_id(value: &Value) -> Value {
    value
        .as_object()
        .and_then(|obj| obj.get("id"))
        .filter(|id| id.is_string() || id.is_number())
        .cloned()
        .unwrap_or(Value::Null)
}

fn snapshot_echo_source_bytes(snapshot: &crate::pgs::types::PgsJobSnapshot) -> usize {
    let optional_len = |value: &Option<String>| value.as_deref().map_or(0, str::len);
    snapshot
        .id
        .len()
        .saturating_add(snapshot.file_name.len())
        .saturating_add(snapshot.output_file_name.len())
        .saturating_add(optional_len(&snapshot.fallback_font))
        .saturating_add(optional_len(&snapshot.error))
        .saturating_add(optional_len(&snapshot.error_code))
        .saturating_add(optional_len(&snapshot.error_detail))
}

fn request_arg_string_len(args: Option<&Value>, key: &str) -> usize {
    args.and_then(|args| args.get(key))
        .and_then(Value::as_str)
        .map_or(0, str::len)
}

fn is_write_tool_call(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || obj.get("method").and_then(Value::as_str) != Some("tools/call")
        || !obj
            .get("id")
            .is_some_and(|id| id.is_string() || id.is_number())
    {
        return false;
    }
    let Some(name) = obj
        .get("params")
        .and_then(Value::as_object)
        .and_then(|params| params.get("name"))
        .and_then(Value::as_str)
    else {
        return false;
    };
    tool_required_access(name) == Some(McpAccessMode::ReadWrite)
}

/// 若该请求是写工具调用，则返回其序列化 JSON-RPC 响应的保守最坏情况上界。
///
/// 必须在任何准入/副作用之前计算：把可能回显的用户字符串与固定结构预留统一乘以
/// 双层 JSON 转义上界倍数，再加精确的原始 RPC `id` 序列化字节与信封开销。
fn write_tool_response_bound(ctx: &McpContext, value: &Value) -> Option<usize> {
    let obj = value.as_object()?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || obj.get("method").and_then(Value::as_str) != Some("tools/call")
        || !obj
            .get("id")
            .is_some_and(|id| id.is_string() || id.is_number())
    {
        return None;
    }
    let params = obj.get("params")?.as_object()?;
    let name = params.get("name").and_then(Value::as_str)?;
    let args = params.get("arguments");

    let source_bytes = match name {
        "subtitle_pgs_create_job" => {
            let fallback_len = request_arg_string_len(args, "fallbackFont");
            let file_name_len = request_arg_string_len(args, "fileName")
                .max(request_arg_string_len(args, "baseName"));
            // 快照同时回显 `fileName = base_name + ".ass"` 与
            // `outputFileName = base_name + ".sup"`。
            let base_name_echo = file_name_len.saturating_add(4).saturating_mul(2);
            fallback_len
                .saturating_add(base_name_echo)
                .saturating_add(PGS_JOB_ID_BOUND)
                .saturating_add(WRITE_TOOL_STRUCTURAL_RESERVE)
        }
        "subtitle_pgs_cancel_job" => {
            let job_id = args.and_then(|args| args.get("id")).and_then(Value::as_str);
            let snapshot_bytes = job_id
                .and_then(|id| ctx.pgs.peek_job_readonly(id))
                .map(|snapshot| snapshot_echo_source_bytes(&snapshot))
                .unwrap_or(0);
            job_id
                .map_or(0, str::len)
                .saturating_add(snapshot_bytes)
                .saturating_add(WRITE_TOOL_STRUCTURAL_RESERVE)
        }
        "subtitle_pgs_save_job_sup" => {
            let job_id = args.and_then(|args| args.get("id")).and_then(Value::as_str);
            let snapshot_bytes = job_id
                .and_then(|id| ctx.pgs.peek_job_readonly(id))
                .map(|snapshot| snapshot_echo_source_bytes(&snapshot))
                .unwrap_or(0);
            let data_dir_source = ctx
                .paths
                .data_dir
                .to_string_lossy()
                .len()
                .saturating_mul(4)
                .saturating_add(4096)
                .saturating_add("/exports/".len())
                .saturating_add(MAX_EXPORT_FILE_NAME_BYTES + 4);
            job_id
                .map_or(0, str::len)
                .saturating_add(request_arg_string_len(args, "fileName"))
                .saturating_add(snapshot_bytes)
                .saturating_add(data_dir_source)
                .saturating_add(WRITE_TOOL_STRUCTURAL_RESERVE)
        }
        _ => return None,
    };
    if tool_required_access(name) != Some(McpAccessMode::ReadWrite) {
        return None;
    }

    let id_bytes = serde_json::to_vec(&raw_response_id(value))
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX);
    Some(
        source_bytes
            .saturating_mul(JSON_IN_JSON_ESCAPE_MULTIPLIER)
            .saturating_add(id_bytes)
            .saturating_add(WRITE_TOOL_ENVELOPE_RESERVE),
    )
}

fn batch_item_worst_error_len(value: &Value) -> usize {
    if is_legacy_batch_notification(value) {
        return 0;
    }
    let id = raw_response_id(value);
    FILL_ERROR_MESSAGES
        .iter()
        .map(|message| {
            let item = RpcItem::Error {
                id: id.clone(),
                code: -32603,
                message: (*message).to_string(),
            };
            serialize_rpc_item_to_vec(&item, MAX_RESPONSE_BYTES)
                .map(|bytes| bytes.len())
                .unwrap_or(MAX_RESPONSE_BYTES)
        })
        .max()
        .unwrap_or(0)
}

fn append_batch_bytes(
    writer: &mut BoundedJsonWriter,
    wrote_any: &mut bool,
    bytes: &[u8],
    response_limit: usize,
) -> bool {
    if writer
        .len()
        .saturating_add(1)
        .saturating_add(bytes.len())
        .saturating_add(1)
        > response_limit
    {
        return false;
    }
    let prefix = if *wrote_any { b"," } else { b"[" };
    if writer.write_all(prefix).is_err() || writer.write_all(bytes).is_err() {
        return false;
    }
    *wrote_any = true;
    true
}

fn append_abort_errors(
    writer: &mut BoundedJsonWriter,
    wrote_any: &mut bool,
    raw_items: &[Value],
    message: &str,
    response_limit: usize,
) {
    for raw in raw_items {
        if is_legacy_batch_notification(raw) {
            continue;
        }
        let id = raw_response_id(raw);
        let item = RpcItem::Error {
            id,
            code: -32603,
            message: message.to_string(),
        };
        if let Ok(bytes) = serialize_rpc_item_to_vec(&item, response_limit) {
            if append_batch_bytes(writer, wrote_any, &bytes, response_limit) {
                continue;
            }
        }
        let fallback = RpcItem::Error {
            id: Value::Null,
            code: -32603,
            message: message.to_string(),
        };
        let Ok(bytes) = serialize_rpc_item_to_vec(&fallback, response_limit) else {
            break;
        };
        if !append_batch_bytes(writer, wrote_any, &bytes, response_limit) {
            break;
        }
    }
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
    #[cfg(test)]
    if control.blocking_permits.available_permits() == 0 {
        if let Some(hook) = &control.blocking_permits_wait_hook {
            hook.notify_one();
        }
    }
    let permit = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return Err(control.classify_cancel()),
        _ = tokio::time::sleep_until(control.deadline) => {
            control.cancel.cancel();
            return Err(AbortReason::Timeout);
        }
        res = control.blocking_permits.clone().acquire_owned() => {
            res.map_err(|_| control.classify_cancel())?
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
        res = &mut handle => res.map_err(|_| control.classify_abort(AbortReason::Cancelled)),
        _ = cancel_token.cancelled() => {
            control.cancel.cancel();
            Err(control.classify_cancel())
        }
        _ = tokio::time::sleep_until(control.deadline) => {
            control.cancel.cancel();
            Err(AbortReason::Timeout)
        }
    }
}

async fn await_with_control<T, Fut>(control: &DispatchControl, fut: Fut) -> Result<T, AbortReason>
where
    Fut: std::future::Future<Output = T>,
{
    control.check_active()?;
    let mut cancel_token = control.cancel.token();
    tokio::select! {
        biased;
        output = fut => Ok(output),
        _ = cancel_token.cancelled() => Err(control.classify_cancel()),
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
        Value::Object(_) => {
            let response_id = raw_response_id(&value);
            if control.fixed_access_mode == McpAccessMode::ReadWrite && is_write_tool_call(&value) {
                if let Err(reason) = control.check_active() {
                    return serialize_single_item_with_limit(
                        &RpcItem::Error {
                            id: response_id,
                            code: -32603,
                            message: control.classify_abort(reason).message().to_string(),
                        },
                        response_limit,
                    );
                }
                if let Some(write_bound) = write_tool_response_bound(ctx, &value) {
                    if write_bound > response_limit {
                        return serialize_single_item_with_limit(
                            &RpcItem::Error {
                                id: response_id,
                                code: -32603,
                                message: RESPONSE_BUDGET_ERROR_MESSAGE.to_string(),
                            },
                            response_limit,
                        );
                    }
                }
            }
            match process_item(ctx, &value, control, false).await {
                Ok(Some(item)) => serialize_single_item_with_limit(&item, response_limit),
                Ok(None) => RpcSerializedResponse {
                    status: 202,
                    body: None,
                },
                Err(reason) => serialize_single_item_with_limit(
                    &RpcItem::Error {
                        id: response_id,
                        code: -32603,
                        message: control.classify_abort(reason).message().to_string(),
                    },
                    response_limit,
                ),
            }
        }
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
    if control.protocol_version == McpProtocolVersion::V2025_06_18 {
        return serialize_single_item_with_limit(
            &RpcItem::Error {
                id: Value::Null,
                code: -32600,
                message: "Invalid Request".to_string(),
            },
            response_limit,
        );
    }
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

    // 为当前条目之后的所有未处理条目预留最坏情况下的紧凑 -32603 错误信封与分隔符，
    // 确保任何中途撤销/超限都不会丢弃已完成响应或产生半截 JSON。
    let total = items.len();
    let mut suffix_reserve = vec![0usize; total + 1];
    for idx in (0..total).rev() {
        let entry_reserve = if is_legacy_batch_notification(&items[idx]) {
            0
        } else {
            1usize.saturating_add(batch_item_worst_error_len(&items[idx]))
        };
        suffix_reserve[idx] = suffix_reserve[idx + 1].saturating_add(entry_reserve);
    }

    let mut writer = BoundedJsonWriter::new(response_limit);
    let mut wrote_any = false;
    let mut aborted = false;

    for idx in 0..total {
        let raw = &items[idx];
        if is_legacy_batch_notification(raw) {
            continue;
        }
        let remaining_reserve = suffix_reserve[idx + 1];
        if let Err(reason) = control.check_active() {
            append_abort_errors(
                &mut writer,
                &mut wrote_any,
                &items[idx..],
                control.classify_abort(reason).message(),
                response_limit,
            );
            aborted = true;
            break;
        }
        if control.fixed_access_mode == McpAccessMode::ReadWrite {
            if let Some(write_bound) = write_tool_response_bound(ctx, raw) {
                let available = response_limit.saturating_sub(
                    writer
                        .len()
                        .saturating_add(1)
                        .saturating_add(1)
                        .saturating_add(remaining_reserve),
                );
                if available < write_bound {
                    append_abort_errors(
                        &mut writer,
                        &mut wrote_any,
                        &items[idx..],
                        RESPONSE_BUDGET_ERROR_MESSAGE,
                        response_limit,
                    );
                    aborted = true;
                    break;
                }
            }
        }

        let processed = match process_item(ctx, raw, control, true).await {
            Ok(item) => item,
            Err(reason) => {
                append_abort_errors(
                    &mut writer,
                    &mut wrote_any,
                    &items[idx..],
                    control.classify_abort(reason).message(),
                    response_limit,
                );
                aborted = true;
                break;
            }
        };
        let Some(response_item) = processed else {
            continue;
        };
        let available = response_limit.saturating_sub(
            writer
                .len()
                .saturating_add(1)
                .saturating_add(1)
                .saturating_add(remaining_reserve),
        );
        match serialize_rpc_item_to_vec(&response_item, available) {
            Ok(bytes)
                if append_batch_bytes(&mut writer, &mut wrote_any, &bytes, response_limit) => {}
            _ => {
                append_abort_errors(
                    &mut writer,
                    &mut wrote_any,
                    &items[idx..],
                    RESPONSE_BUDGET_ERROR_MESSAGE,
                    response_limit,
                );
                aborted = true;
                break;
            }
        }
    }

    // 全通知 batch：202 空体；只要包含任意请求/错误项就写入闭合 `]` 并返回 200。
    if !wrote_any {
        if aborted {
            return serialize_single_item_with_limit(
                &RpcItem::Error {
                    id: Value::Null,
                    code: -32603,
                    message: RESPONSE_BUDGET_ERROR_MESSAGE.to_string(),
                },
                response_limit,
            );
        }
        return RpcSerializedResponse {
            status: 202,
            body: None,
        };
    }
    if writer.write_all(b"]").is_err() {
        return budget_exceeded_serialized_response();
    }
    RpcSerializedResponse {
        status: 200,
        body: Some(writer.into_inner()),
    }
}

async fn process_item(
    ctx: &McpContext,
    value: &Value,
    control: &DispatchControl,
    legacy_batch: bool,
) -> Result<Option<RpcItem>, AbortReason> {
    let envelope = match validate_envelope(value) {
        Ok(envelope) => envelope,
        Err(error) => {
            return Ok(Some(RpcItem::Error {
                id: error.id,
                code: -32600,
                message: error.message.to_string(),
            }));
        }
    };
    let ValidatedEnvelope {
        method,
        has_id,
        id,
        params,
    } = envelope;

    if matches!(
        method,
        "notifications/initialized" | "notifications/cancelled"
    ) {
        if has_id {
            return Ok(Some(RpcItem::Error {
                id,
                code: -32600,
                message: "通知不允许携带 id".to_string(),
            }));
        }
        return Ok(None);
    }

    if !has_id {
        if legacy_batch {
            // 兼容旧版 2025-03-26 batch 历史行为：结构合法的无 id 条目按通知跳过。
            return Ok(None);
        }
        if matches!(method, "initialize" | "ping" | "tools/list" | "tools/call") {
            return Ok(Some(RpcItem::Error {
                id: Value::Null,
                code: -32600,
                message: "请求缺少 id".to_string(),
            }));
        }
        return Ok(None);
    }

    control.check_active()?;
    let params = params.cloned().unwrap_or(Value::Null);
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
        _ => Ok(Err(RpcError::method_not_found(format!(
            "未知方法：{method}"
        )))),
    }
}

/// 协商 MCP 协议版本：请求 `2025-03-26` 时保持旧版本，其余有效请求升级到 `2025-06-18`。
fn initialize(ctx: &McpContext, params: Value) -> Result<Value, RpcError> {
    let Some(obj) = params.as_object() else {
        return Err(RpcError::invalid_params("initialize 参数必须是对象"));
    };
    let requested = obj
        .get("protocolVersion")
        .and_then(Value::as_str)
        .filter(|version| !version.trim().is_empty())
        .ok_or_else(|| RpcError::invalid_params("initialize 缺少非空字符串 protocolVersion"))?;
    let Some(capabilities) = obj.get("capabilities") else {
        return Err(RpcError::invalid_params(
            "initialize 缺少必填对象 capabilities",
        ));
    };
    if !capabilities.is_object() {
        return Err(RpcError::invalid_params(
            "initialize.capabilities 必须是对象",
        ));
    }
    let Some(client_info) = obj.get("clientInfo") else {
        return Err(RpcError::invalid_params(
            "initialize 缺少必填对象 clientInfo",
        ));
    };
    let Some(client_obj) = client_info.as_object() else {
        return Err(RpcError::invalid_params("initialize.clientInfo 必须是对象"));
    };
    let Some(name) = client_obj.get("name") else {
        return Err(RpcError::invalid_params(
            "initialize.clientInfo 缺少必填非空字符串 name",
        ));
    };
    if !name.as_str().is_some_and(|text| !text.trim().is_empty()) {
        return Err(RpcError::invalid_params(
            "initialize.clientInfo.name 必须是非空字符串",
        ));
    }
    let Some(version) = client_obj.get("version") else {
        return Err(RpcError::invalid_params(
            "initialize.clientInfo 缺少必填字符串 version",
        ));
    };
    if !version.is_string() {
        return Err(RpcError::invalid_params(
            "initialize.clientInfo.version 必须是字符串",
        ));
    }

    let negotiated = if requested == LEGACY_PROTOCOL_VERSION {
        LEGACY_PROTOCOL_VERSION
    } else {
        PROTOCOL_VERSION
    };
    Ok(json!({
        "protocolVersion": negotiated,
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

    let Some(required_access) = tool_required_access(name) else {
        return Ok(Err(RpcError::invalid_params(format!("未知工具：{name}"))));
    };
    if required_access == McpAccessMode::ReadWrite
        && control.fixed_access_mode == McpAccessMode::ReadOnly
    {
        return Ok(Ok(ToolOutcome::Error(format!(
            "只读模式（read-only）禁止调用写入/控制类工具：{name}"
        ))));
    }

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
        "subtitle_pgs_cancel_job" => tool_pgs_cancel_job(ctx, &arguments, control),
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
        Some(_) => Err(RpcError::invalid_params(format!(
            "参数 {name} 必须是布尔值"
        ))),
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
    let catalog =
        run_blocking_with_control(control, move |_token, _deadline| list_app_fonts(&paths)).await?;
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
    let result =
        run_blocking_with_control(control, move |_token, _deadline| clean_srt(&srt, &options))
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
    let result =
        run_blocking_with_control(control, move |_token, _deadline| srt_to_ass(&srt, &options))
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
            None => {
                return Ok(Ok(ToolOutcome::Error(
                    "没有可用的 PGS 渲染引擎".to_string(),
                )))
            }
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
    if let Err(reject) = control.try_admit_side_effect(McpAccessMode::ReadWrite, None) {
        return Err(side_effect_reject_to_abort(reject));
    }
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

fn tool_pgs_cancel_job(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let id = match required_string_arg(args, &["id"]) {
        Ok(id) => id,
        Err(err) => return Ok(Err(err)),
    };
    if let Err(reject) = control.try_admit_side_effect(McpAccessMode::ReadWrite, None) {
        return Err(side_effect_reject_to_abort(reject));
    }
    let outcome = match ctx.pgs.cancel_job(&id) {
        PgsCancelResult::Ok(snapshot) => to_json(snapshot).map(ToolOutcome::SuccessJson),
        PgsCancelResult::Terminal(_) => Ok(ToolOutcome::Error("任务已结束，无法取消".to_string())),
        PgsCancelResult::NotFound => Ok(ToolOutcome::Error("任务不存在或已过期".to_string())),
    };
    Ok(outcome)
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

    if let Err(reject) = control.try_admit_side_effect(McpAccessMode::ReadWrite, None) {
        return Err(side_effect_reject_to_abort(reject));
    }

    let gate = CommitGate::new();
    control.cancel.register_commit(&gate);
    let gate_worker = Arc::clone(&gate);
    let ctx_clone = ctx.clone();
    let control_worker = control.clone();

    match run_blocking_with_control(control, move |token, deadline| {
        export_job_sup_controlled(
            &ctx_clone,
            &id,
            file_name.as_deref(),
            overwrite,
            &token,
            deadline,
            &gate_worker,
            &control_worker,
        )
    })
    .await
    {
        Ok(Ok(payload)) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
        Ok(Err(ExportStepError::Message(message))) => Ok(Ok(ToolOutcome::Error(message))),
        Ok(Err(ExportStepError::Unauthorized)) => Err(AbortReason::Unauthorized),
        Ok(Err(ExportStepError::Timeout)) => {
            let _ = gate.cancel_or_wait_result().await;
            Err(control.classify_abort(AbortReason::Timeout))
        }
        Ok(Err(ExportStepError::Cancelled)) => match gate.cancel_or_wait_result().await {
            Some(ExportCommitOutcome::Ok(payload)) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
            Some(ExportCommitOutcome::Err(message)) => Ok(Ok(ToolOutcome::Error(message))),
            None => Err(control.classify_abort(AbortReason::Cancelled)),
        },
        Err(abort_reason) => match gate.cancel_or_wait_result().await {
            // 若提交在取消/超时发生前已获准，必须跟踪并返回其真实结果，不得误报已取消。
            Some(ExportCommitOutcome::Ok(payload)) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
            Some(ExportCommitOutcome::Err(message)) => Ok(Ok(ToolOutcome::Error(message))),
            None => Err(control.classify_abort(abort_reason)),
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
        let section_names: Vec<&str> = sections
            .iter()
            .map(|section| section.name.as_str())
            .collect();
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
    let reserved_stem = raw
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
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
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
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
        CString::new(path.as_os_str().as_bytes()).map_err(|_| format!("{label} 包含非法 NUL 字节"))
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

        pub(super) fn open_existing(
            exports_dir: &Path,
            data_dir: &Path,
        ) -> Result<Option<Self>, String> {
            match std::fs::symlink_metadata(exports_dir) {
                Ok(_) => Self::open(exports_dir, data_dir).map(Some),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(format!("检查 exports 目录失败：{error}")),
            }
        }

        pub(super) fn open_staging_dir(data_dir: &Path) -> Result<Self, String> {
            let data_root = std::fs::canonicalize(data_dir)
                .map_err(|error| format!("解析数据目录失败：{error}"))?;
            Self::open(&data_root, &data_root)
        }

        pub(super) fn ensure_and_open(exports_dir: &Path, data_dir: &Path) -> Result<Self, String> {
            match std::fs::create_dir(exports_dir) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(format!("创建 exports 目录失败：{error}")),
            }
            Self::open(exports_dir, data_dir)
        }

        fn sync_dir(&self) {
            unsafe {
                libc::fsync(self.dir_fd.as_raw_fd());
            }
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
                        return Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string());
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
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_CLOEXEC,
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

        pub(super) fn verify_temp_entry(&self, guard: &TempExportGuard<'_>) -> Result<(), String> {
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

        pub(super) fn publish_overwrite_into(
            &self,
            target_dir: &VerifiedExportsDir,
            file: File,
            mut guard: TempExportGuard<'_>,
            target_name: &str,
        ) -> Result<(), String> {
            let c_target = name_to_cstring(target_name, "目标文件名")?;
            let rc = unsafe {
                libc::renameat(
                    self.dir_fd.as_raw_fd(),
                    guard.c_name.as_ptr(),
                    target_dir.dir_fd.as_raw_fd(),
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
            target_dir.sync_dir();
            match fstatat_no_follow(target_dir.dir_fd.as_raw_fd(), &c_target) {
                Ok(Some(st)) if is_regular_stat(&st) && stat_identity(&st) == guard.file_id => {
                    Ok(())
                }
                Ok(Some(_)) => Err("导出目标在替换后身份异常，拒绝确认".to_string()),
                Ok(None) => Err("导出目标在替换后缺失".to_string()),
                Err(error) => Err(format!("校验最终导出文件失败：{error}")),
            }
        }

        pub(super) fn publish_create_new_into(
            &self,
            target_dir: &VerifiedExportsDir,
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
                    target_dir.dir_fd.as_raw_fd(),
                    c_target.as_ptr(),
                    0,
                )
            };
            if rc == 0 {
                drop(file);
                target_dir.sync_dir();
                return match fstatat_no_follow(target_dir.dir_fd.as_raw_fd(), &c_target) {
                    Ok(Some(st)) if is_regular_stat(&st) && stat_identity(&st) == guard.file_id => {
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
            // 对不支持硬链接的文件系统回退到在已验证 target_dir.dir_fd 上原子 O_CREAT | O_EXCL 写入。
            let raw_err = err.raw_os_error();
            if raw_err == Some(libc::EPERM)
                || raw_err == Some(libc::ENOTSUP)
                || raw_err == Some(libc::EOPNOTSUPP)
                || raw_err == Some(libc::ENOSYS)
            {
                drop(file);
                let fd = unsafe {
                    libc::openat(
                        target_dir.dir_fd.as_raw_fd(),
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
                        return Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string());
                    }
                    return Err(format!("创建导出文件失败：{open_err}"));
                }
                let mut target_file = unsafe { File::from_raw_fd(fd) };
                let st = fstat_fd(target_file.as_raw_fd(), "导出文件")?;
                let target_id = stat_identity(&st);
                let target_guard = TempExportGuard {
                    dir: target_dir,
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
                target_dir.sync_dir();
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
        FileDispositionInfo, FileRenameInfo, GetFileInformationByHandle,
        SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ADD_FILE,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_RENAME_INFO, FILE_RENAME_INFO_0,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, SYNCHRONIZE,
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

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
    pub(super) struct WinFileIdentity {
        volume_serial: u32,
        index_high: u32,
        index_low: u32,
    }

    fn query_handle_info(
        handle: HANDLE,
        label: &str,
    ) -> Result<BY_HANDLE_FILE_INFORMATION, String> {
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

        pub(super) fn open_existing(
            exports_dir: &Path,
            data_dir: &Path,
        ) -> Result<Option<Self>, String> {
            match std::fs::symlink_metadata(exports_dir) {
                Ok(_) => Self::open(exports_dir, data_dir).map(Some),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(format!("检查 exports 目录失败：{error}")),
            }
        }

        pub(super) fn open_staging_dir(data_dir: &Path) -> Result<Self, String> {
            let data_root = std::fs::canonicalize(data_dir)
                .map_err(|error| format!("解析数据目录失败：{error}"))?;
            Self::open(&data_root, &data_root)
        }

        pub(super) fn ensure_and_open(exports_dir: &Path, data_dir: &Path) -> Result<Self, String> {
            match std::fs::create_dir(exports_dir) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(format!("创建 exports 目录失败：{error}")),
            }
            Self::open(exports_dir, data_dir)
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
                        return Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string());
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
            let info = match query_handle_info(file.as_raw_handle() as HANDLE, "导出临时文件")
            {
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
            let info = query_handle_info(cleanup_file.as_raw_handle() as HANDLE, "导出临时文件")?;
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

        pub(super) fn publish_overwrite_into(
            &self,
            target_dir: &VerifiedExportsDir,
            file: File,
            mut guard: TempExportGuard,
            target_name: &str,
        ) -> Result<(), String> {
            self.verify_temp_entry(&guard)?;
            target_dir
                .rename_handle_to_target(&file, target_name, true)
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

        pub(super) fn publish_create_new_into(
            &self,
            target_dir: &VerifiedExportsDir,
            file: File,
            mut guard: TempExportGuard,
            target_name: &str,
            _bytes: &[u8],
        ) -> Result<(), String> {
            self.verify_temp_entry(&guard)?;
            match target_dir.rename_handle_to_target(&file, target_name, false) {
                Ok(()) => {
                    let info = query_handle_info(file.as_raw_handle() as HANDLE, "最终导出文件")?;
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

        pub(super) fn open_existing(
            exports_dir: &Path,
            data_dir: &Path,
        ) -> Result<Option<Self>, String> {
            match std::fs::symlink_metadata(exports_dir) {
                Ok(_) => Self::open(exports_dir, data_dir).map(Some),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(format!("检查 exports 目录失败：{error}")),
            }
        }

        pub(super) fn open_staging_dir(data_dir: &Path) -> Result<Self, String> {
            let data_root = std::fs::canonicalize(data_dir)
                .map_err(|error| format!("解析数据目录失败：{error}"))?;
            Self::open(&data_root, &data_root)
        }

        pub(super) fn ensure_and_open(exports_dir: &Path, data_dir: &Path) -> Result<Self, String> {
            match std::fs::create_dir(exports_dir) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(format!("创建 exports 目录失败：{error}")),
            }
            Self::open(exports_dir, data_dir)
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
                        return Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string());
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

        pub(super) fn publish_overwrite_into(
            &self,
            target_dir: &VerifiedExportsDir,
            file: File,
            mut guard: TempExportGuard,
            target_name: &str,
        ) -> Result<(), String> {
            drop(file);
            self.verify_temp_entry(&guard)?;
            let target = target_dir.root().join(target_name);
            std::fs::rename(&guard.path, &target)
                .map_err(|error| format!("替换导出文件失败：{error}"))?;
            guard.armed = false;
            Ok(())
        }

        pub(super) fn publish_create_new_into(
            &self,
            target_dir: &VerifiedExportsDir,
            file: File,
            guard: TempExportGuard,
            target_name: &str,
            bytes: &[u8],
        ) -> Result<(), String> {
            drop(file);
            let target = target_dir.root().join(target_name);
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

#[cfg(not(any(unix, windows)))]
use fallback_exports::VerifiedExportsDir;
#[cfg(unix)]
use unix_exports::VerifiedExportsDir;
#[cfg(windows)]
use windows_exports::VerifiedExportsDir;

/// 将已完成任务的 `.sup` 安全导出到 `<data_dir>/exports/`：
/// - 若 `exports/` 已存在，在已校验目录句柄内独占暂存并在提交前复核目录身份；
/// - 若 `exports/` 尚不存在，先在同文件系统的 `data_dir` 内独占暂存，直到通过 `CommitGate`
///   准入（`Pending -> Committing`）后才创建 `exports/` 并原子发布，彻底消除未提交撤销的删目录 TOCTOU。
fn export_job_sup_controlled(
    ctx: &McpContext,
    id: &str,
    requested_name: Option<&str>,
    overwrite: bool,
    token: &CancelToken,
    deadline: StdInstant,
    commit_gate: &CommitGate,
    control: &DispatchControl,
) -> Result<Value, ExportStepError> {
    if token.is_cancelled() || StdInstant::now() >= deadline {
        return Err(ExportStepError::Cancelled);
    }

    let (default_file_name, bytes) = match ctx.pgs.read_job_sup(id) {
        SupReadResult::Ok { file_name, bytes } => (file_name, bytes),
        SupReadResult::NotFound => {
            return Err(ExportStepError::Message("任务不存在或已过期".to_string()))
        }
        SupReadResult::NotReady(_) => {
            return Err(ExportStepError::Message(
                "任务尚未完成，无法导出 .sup".to_string(),
            ));
        }
        SupReadResult::Expired(_) => {
            return Err(ExportStepError::Message(
                "产物文件已过期或被清理，请重新渲染".to_string(),
            ));
        }
    };

    let raw_name = requested_name.unwrap_or(default_file_name.as_str());
    let file_name = validate_export_file_name(raw_name).map_err(ExportStepError::Message)?;

    let exports_dir = ctx.paths.data_dir.join(EXPORTS_DIR_NAME);
    std::fs::create_dir_all(&ctx.paths.data_dir)
        .map_err(|error| ExportStepError::Message(format!("创建数据目录失败：{error}")))?;

    let (existing_exports_dir, staging_dir) =
        match VerifiedExportsDir::open_existing(&exports_dir, &ctx.paths.data_dir)
            .map_err(ExportStepError::Message)?
        {
            Some(dir) => {
                dir.verify_target_slot(&file_name, overwrite)
                    .map_err(ExportStepError::Message)?;
                (Some(dir), None)
            }
            None => {
                let staging = VerifiedExportsDir::open_staging_dir(&ctx.paths.data_dir)
                    .map_err(ExportStepError::Message)?;
                (None, Some(staging))
            }
        };
    let stage_root = existing_exports_dir
        .as_ref()
        .or(staging_dir.as_ref())
        .expect("stage root is initialized");

    #[cfg(test)]
    let test_hooks = get_export_test_hooks(id);

    #[cfg(test)]
    let temp_name = test_hooks
        .as_ref()
        .and_then(|hooks| hooks.fixed_temp_name.clone())
        .unwrap_or_else(|| format!(".export-{}.tmp", uuid::Uuid::new_v4()));
    #[cfg(not(test))]
    let temp_name = format!(".export-{}.tmp", uuid::Uuid::new_v4());

    let (mut file, temp_guard) = stage_root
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
    if let Some(dir) = existing_exports_dir.as_ref() {
        dir.verify_still_same_dir()
            .map_err(ExportStepError::Message)?;
    } else if let Some(external_dir) =
        VerifiedExportsDir::open_existing(&exports_dir, &ctx.paths.data_dir)
            .map_err(ExportStepError::Message)?
    {
        external_dir
            .verify_target_slot(&file_name, overwrite)
            .map_err(ExportStepError::Message)?;
    }
    #[cfg(test)]
    if let Some(hooks) = test_hooks.as_ref() {
        if let Some(during_precheck) = hooks.during_precheck.as_ref() {
            during_precheck(&exports_dir);
        }
    }
    stage_root
        .verify_temp_entry(&temp_guard)
        .map_err(ExportStepError::Message)?;
    if let Some(dir) = existing_exports_dir.as_ref() {
        dir.verify_target_slot(&file_name, overwrite)
            .map_err(ExportStepError::Message)?;
    }

    let mut commit_guard = match control
        .try_admit_side_effect(McpAccessMode::ReadWrite, Some(commit_gate))
    {
        Ok(Some(guard)) => guard,
        Ok(None) => return Err(ExportStepError::Message("导出提交状态异常".to_string())),
        Err(SideEffectReject::Unauthorized) => return Err(ExportStepError::Unauthorized),
        Err(SideEffectReject::Cancelled) => return Err(ExportStepError::Cancelled),
        Err(SideEffectReject::Timeout) => return Err(ExportStepError::Timeout),
        Err(SideEffectReject::Commit(message)) => return Err(ExportStepError::Message(message)),
    };

    #[cfg(test)]
    if let Some(hooks) = test_hooks.as_ref() {
        if let Some(after_approved) = hooks.after_commit_approved.as_ref() {
            after_approved(&exports_dir);
        }
    }

    let post_commit_target_dir;
    let target_result = match existing_exports_dir.as_ref() {
        Some(dir) => Ok(dir),
        None => match VerifiedExportsDir::ensure_and_open(&exports_dir, &ctx.paths.data_dir) {
            Ok(dir) => {
                post_commit_target_dir = dir;
                post_commit_target_dir
                    .verify_target_slot(&file_name, overwrite)
                    .map(|()| &post_commit_target_dir)
            }
            Err(message) => Err(message),
        },
    };

    let publish_result = match target_result {
        Ok(target_dir) => {
            let res = if overwrite {
                stage_root.publish_overwrite_into(target_dir, file, temp_guard, &file_name)
            } else {
                stage_root.publish_create_new_into(target_dir, file, temp_guard, &file_name, &bytes)
            };
            res.map(|()| target_dir.root().join(&file_name))
        }
        Err(message) => Err(message),
    };

    match publish_result {
        Ok(saved) => {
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
        let empty_bytes =
            match serialize_single_item_with_limit(&sample_item, MAX_RESPONSE_BYTES).body {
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
            },
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "ping"
            },
            {
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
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
        let batch_bytes = batch_res.body.expect("batch response body");
        let batch_json: Value = serde_json::from_slice(&batch_bytes).expect("不得发送半截 JSON");
        let batch_items = batch_json.as_array().expect("batch 响应必须是完整数组");
        assert_eq!(batch_items.len(), 3);
        assert_eq!(batch_items[0]["id"], 1);
        assert!(batch_items[0].get("result").is_some(), "已完成结果必须保留");
        assert_eq!(batch_items[1]["id"], 2);
        assert_eq!(batch_items[1]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(batch_items[2]["id"], 3);
        assert_eq!(batch_items[2]["error"]["code"].as_i64(), Some(-32603));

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
        assert!(serde_json::from_slice::<Value>(&full_single_bytes)
            .unwrap()
            .get("result")
            .is_some());
        // 测试用两条各 9.5 MiB 的批处理（直接构造请求，即便超过 12MB HTTP 上限也能直接验证 protocol 层 16 MiB 预算）
        reset_writer_probe();
        let full_batch_res = handle_json_rpc(&ctx, &big_batch).await;
        let (full_peak_len, full_peak_cap) = writer_probe_peaks();
        assert!(full_peak_len <= MAX_RESPONSE_BYTES);
        assert!(full_peak_cap <= MAX_RESPONSE_BYTES);
        let full_batch_bytes = full_batch_res.body.unwrap();
        let full_batch_json: Value =
            serde_json::from_slice(&full_batch_bytes).expect("batch 超限后不得输出半截 JSON");
        let full_batch_items = full_batch_json
            .as_array()
            .expect("batch 超限后仍须是完整数组");
        assert_eq!(full_batch_items.len(), 2);
        assert_eq!(full_batch_items[0]["id"], 1);
        assert!(full_batch_items[0].get("result").is_some());
        assert_eq!(full_batch_items[1]["id"], 2);
        assert_eq!(full_batch_items[1]["error"]["code"].as_i64(), Some(-32603));
    }

    fn protocol_sample_ass() -> String {
        "[Script Info]\nTitle: sample\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Microsoft YaHei,64,&H00FFFFFF&,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,20,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello\n".to_string()
    }

    fn protocol_mock_renderer(content: &'static [u8]) -> crate::pgs::PgsRenderer {
        Arc::new(move |context: crate::pgs::PgsRenderContext| {
            Box::pin(async move {
                let output_path = context.work_dir.join("render.sup");
                tokio::fs::write(&output_path, content).await.unwrap();
                Ok::<crate::pgs::EngineRenderResult, crate::pgs::PgsEngineError>(
                    crate::pgs::EngineRenderResult {
                        output_path,
                        size_bytes: content.len() as u64,
                    },
                )
            })
        })
    }

    fn protocol_test_context_with_renderer(
        renderer: Option<crate::pgs::PgsRenderer>,
    ) -> (tempfile::TempDir, McpContext) {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = crate::paths::AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("runtime dirs");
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
            renderer,
        ));
        let ctx = McpContext {
            app_version: "1.0.0-test".to_string(),
            paths,
            pgs,
        };
        (dir, ctx)
    }

    async fn create_completed_pgs_job(ctx: &McpContext, base_name: &str) -> String {
        let job = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: base_name.to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create job");
        let job_id = job.id;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if ctx
                .pgs
                .get_job(&job_id)
                .is_some_and(|snapshot| snapshot.status == crate::pgs::PgsJobStatus::Done)
            {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "等待任务完成超时");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        job_id
    }

    async fn run_rpc(
        ctx: &McpContext,
        control: &DispatchControl,
        payload: Value,
    ) -> (u16, Option<Value>) {
        let bytes = serde_json::to_vec(&payload).expect("serialize payload");
        let response = handle_json_rpc_inner(ctx, &bytes, control, MAX_RESPONSE_BYTES).await;
        let body = response
            .body
            .map(|bytes| serde_json::from_slice::<Value>(&bytes).expect("valid JSON response"));
        (response.status, body)
    }

    fn gated_control(
        root_cancel: CancelSource,
        generation: u64,
        access_mode: McpAccessMode,
    ) -> (Arc<AuthAdmissionGate>, DispatchControl) {
        let gate = Arc::new(AuthAdmissionGate::new(root_cancel, generation, access_mode));
        let request_cancel = gate
            .admit_request(generation, access_mode)
            .expect("admit request");
        let control = DispatchControl::new_with_auth(
            Arc::new(Semaphore::new(MAX_BLOCKING_TASKS)),
            request_cancel,
            Duration::from_secs(60),
            Arc::clone(&gate),
            generation,
            access_mode,
            McpProtocolVersion::V2025_03_26,
        );
        (gate, control)
    }

    #[tokio::test]
    async fn protocol_negotiation_strict_envelope_and_versioned_batch() {
        assert_eq!(PROTOCOL_VERSION, "2025-06-18");
        assert_eq!(LEGACY_PROTOCOL_VERSION, "2025-03-26");
        assert_eq!(
            McpProtocolVersion::from_header(None),
            McpProtocolVersion::V2025_03_26
        );
        assert_eq!(
            McpProtocolVersion::from_header(Some("2025-03-26")),
            McpProtocolVersion::V2025_03_26
        );
        assert_eq!(
            McpProtocolVersion::from_header(Some("2025-06-18")),
            McpProtocolVersion::V2025_06_18
        );

        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let modern = DispatchControl::for_direct_call()
            .with_protocol_version(McpProtocolVersion::V2025_06_18);
        let legacy = DispatchControl::for_direct_call()
            .with_protocol_version(McpProtocolVersion::V2025_03_26);

        for (requested, expected) in [
            ("2025-03-26", "2025-03-26"),
            ("2025-06-18", "2025-06-18"),
            ("2024-11-05", "2025-06-18"),
        ] {
            let (status, body) = run_rpc(
                &ctx,
                &modern,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": requested,
                        "capabilities": {},
                        "clientInfo": {"name": "test", "version": "1"}
                    }
                }),
            )
            .await;
            assert_eq!(status, 200);
            assert_eq!(body.unwrap()["result"]["protocolVersion"], expected);
        }

        for bad_params in [
            json!([]),
            json!({"protocolVersion": ""}),
            json!({"protocolVersion": "   "}),
            json!({"protocolVersion": 123}),
            json!({"protocolVersion": "2025-06-18"}),
            json!({"protocolVersion": "2025-06-18", "capabilities": {}}),
            json!({
                "protocolVersion": "2025-06-18",
                "clientInfo": {"name": "test"}
            }),
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "test"}
            }),
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "test", "version": 123}
            }),
            json!({"protocolVersion": "2025-06-18", "capabilities": []}),
            json!({"protocolVersion": "2025-06-18", "clientInfo": []}),
            json!({
                "protocolVersion": "2025-06-18",
                "clientInfo": {"name": ""}
            }),
            json!({
                "protocolVersion": "2025-06-18",
                "clientInfo": {"name": 1}
            }),
        ] {
            let (_, body) = run_rpc(
                &ctx,
                &modern,
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "initialize",
                    "params": bad_params
                }),
            )
            .await;
            assert_eq!(
                body.unwrap()["error"]["code"].as_i64(),
                Some(-32602),
                "invalid initialize params must be rejected"
            );
        }

        // 严格 id 类型校验：null / bool / array / object 均为 -32600。
        for bad_id in [Value::Null, json!(true), json!([]), json!({})] {
            let (_, body) = run_rpc(
                &ctx,
                &modern,
                json!({"jsonrpc": "2.0", "id": bad_id, "method": "ping"}),
            )
            .await;
            let body = body.unwrap();
            assert_eq!(body["error"]["code"].as_i64(), Some(-32600));
            assert_eq!(body["id"], Value::Null);
        }

        for method in ["initialize", "ping", "tools/list", "tools/call"] {
            let (_, body) = run_rpc(
                &ctx,
                &modern,
                json!({"jsonrpc": "2.0", "method": method, "params": {}}),
            )
            .await;
            assert_eq!(
                body.unwrap()["error"]["code"].as_i64(),
                Some(-32600),
                "request method {method} without id must fail"
            );
        }

        for method in ["notifications/initialized", "notifications/cancelled"] {
            let (_, body) = run_rpc(
                &ctx,
                &modern,
                json!({"jsonrpc": "2.0", "id": 9, "method": method}),
            )
            .await;
            let body = body.unwrap();
            assert_eq!(body["error"]["code"].as_i64(), Some(-32600));
            assert_eq!(body["id"], 9);
        }

        let (status, body) = run_rpc(
            &ctx,
            &modern,
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        )
        .await;
        assert_eq!(status, 202);
        assert!(body.is_none());

        // 标量或显式 null params 的通知非法：单请求返回 -32600 且 id 为 null，不得被静默吞掉。
        for bad_params in [json!(true), Value::Null] {
            let invalid_notification = json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized",
                "params": bad_params
            });
            let (status, body) = run_rpc(&ctx, &modern, invalid_notification.clone()).await;
            assert_eq!(status, 200);
            let body = body.unwrap();
            assert_eq!(body["id"], Value::Null);
            assert_eq!(body["error"]["code"].as_i64(), Some(-32600));

            // 旧版 batch 中同样必须产出错误项，而不是当作通知跳过。
            let (status, body) = run_rpc(
                &ctx,
                &legacy,
                json!([
                    invalid_notification,
                    {"jsonrpc": "2.0", "id": 7, "method": "ping"}
                ]),
            )
            .await;
            assert_eq!(status, 200);
            let batch = body.unwrap();
            let batch = batch.as_array().expect("legacy batch array");
            assert_eq!(batch.len(), 2);
            assert_eq!(batch[0]["id"], Value::Null);
            assert_eq!(batch[0]["error"]["code"].as_i64(), Some(-32600));
            assert_eq!(batch[1]["id"], 7);
            assert_eq!(batch[1]["result"], json!({}));
        }

        // 2025-06-18 拒绝任何 JSON-RPC 数组 batch。
        let (status, body) = run_rpc(
            &ctx,
            &modern,
            json!([{"jsonrpc": "2.0", "id": 1, "method": "ping"}]),
        )
        .await;
        assert_eq!(status, 200);
        let body = body.unwrap();
        assert_eq!(body["error"]["code"].as_i64(), Some(-32600));
        assert_eq!(body["error"]["message"], "Invalid Request");
        assert!(body.get("result").is_none());

        // 2025-03-26 保留 batch，并兼容旧测试中无 id 的 ping 通知。
        let (status, body) = run_rpc(
            &ctx,
            &legacy,
            json!([
                {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                {"jsonrpc": "2.0", "method": "ping"},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
            ]),
        )
        .await;
        assert_eq!(status, 200);
        let batch = body.unwrap();
        let batch = batch.as_array().expect("legacy batch array");
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0]["id"], 1);
        assert_eq!(batch[0]["result"], json!({}));
        assert_eq!(batch[1]["id"], 2);
        assert_eq!(
            batch[1]["result"]["tools"].as_array().map(Vec::len),
            Some(11)
        );

        let (status, body) = run_rpc(
            &ctx,
            &legacy,
            json!([
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "method": "ping"}
            ]),
        )
        .await;
        assert_eq!(status, 202);
        assert!(body.is_none());

        let (_, body) = run_rpc(&ctx, &legacy, json!([])).await;
        assert_eq!(body.unwrap()["error"]["code"].as_i64(), Some(-32600));

        let too_many: Vec<Value> = (0..=MAX_JSONRPC_BATCH_ITEMS)
            .map(|id| json!({"jsonrpc": "2.0", "id": id, "method": "ping"}))
            .collect();
        let (_, body) = run_rpc(&ctx, &legacy, Value::Array(too_many)).await;
        assert_eq!(body.unwrap()["error"]["code"].as_i64(), Some(-32600));
    }

    #[test]
    fn tool_annotations_permission_and_catalog_matrix() {
        use McpAccessMode::{ReadOnly, ReadWrite};

        let expected: [(&str, McpAccessMode, bool, bool); 11] = [
            ("subtitle_app_info", ReadOnly, true, false),
            ("subtitle_list_fonts", ReadOnly, true, false),
            ("subtitle_clean_srt", ReadOnly, true, false),
            ("subtitle_srt_to_ass", ReadOnly, true, false),
            ("subtitle_pgs_capabilities", ReadOnly, true, false),
            ("subtitle_pgs_normalize_ass", ReadOnly, true, false),
            ("subtitle_pgs_check_fonts", ReadOnly, true, false),
            ("subtitle_pgs_get_job", ReadOnly, true, false),
            ("subtitle_pgs_create_job", ReadWrite, false, false),
            ("subtitle_pgs_cancel_job", ReadWrite, false, true),
            ("subtitle_pgs_save_job_sup", ReadWrite, false, true),
        ];
        let tools = tool_infos();
        assert_eq!(tools.len(), 11);
        for (name, access, read_only_hint, destructive_hint) in expected {
            let tool = tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("missing tool {name}"));
            assert_eq!(tool.annotations.read_only_hint, read_only_hint);
            assert_eq!(tool.annotations.destructive_hint, destructive_hint);
            assert_eq!(tool_required_access(name), Some(access));
            let json = serde_json::to_value(tool).unwrap();
            assert_eq!(json["annotations"]["readOnlyHint"], read_only_hint);
            assert_eq!(json["annotations"]["destructiveHint"], destructive_hint);
        }
        assert_eq!(tool_required_access("subtitle_missing"), None);

        let catalog = tool_catalog_items();
        assert_eq!(catalog.len(), 11);
        for (name, access, _, _) in expected {
            let item = catalog.iter().find(|item| item.name == name).unwrap();
            assert_eq!(item.access, access);
            assert!(!item.description.is_empty());
        }
    }

    #[tokio::test]
    async fn readonly_mode_blocks_write_tools_without_side_effects() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadOnly);
        let _keep_gate_alive = gate;

        let create_request = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "subtitle_pgs_create_job",
                "arguments": {
                    "assContent": protocol_sample_ass(),
                    "resolution": "1920x1080",
                    "fps": "23.976",
                    "engine": "mkvtool"
                }
            }
        });
        let (status, body) = run_rpc(&ctx, &control, create_request).await;
        assert_eq!(status, 200);
        let result = &body.unwrap()["result"];
        assert_eq!(result["isError"], true);
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("subtitle_pgs_create_job"), "{text}");
        assert!(
            text.contains("只读") || text.contains("read-only"),
            "{text}"
        );
        assert_eq!(ctx.pgs.job_count(), 0, "只读模式不得创建任务");

        let completed_job = create_completed_pgs_job(&ctx, "READONLY").await;
        for (tool_name, arguments) in [
            ("subtitle_pgs_cancel_job", json!({"id": completed_job})),
            (
                "subtitle_pgs_save_job_sup",
                json!({"id": completed_job, "fileName": "READONLY.sup"}),
            ),
        ] {
            let (_, body) = run_rpc(
                &ctx,
                &control,
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {"name": tool_name, "arguments": arguments}
                }),
            )
            .await;
            let result = &body.unwrap()["result"];
            assert_eq!(result["isError"], true, "{tool_name}");
            let text = result["content"][0]["text"].as_str().unwrap();
            assert!(text.contains(tool_name), "{text}");
        }
        assert!(
            !ctx.paths.data_dir.join("exports/READONLY.sup").exists(),
            "只读模式不得写入 exports"
        );
    }

    #[tokio::test]
    async fn auth_admission_gate_revokes_generations_and_serializes_side_effects() {
        let root = CancelSource::new();
        let gate = AuthAdmissionGate::new(root.clone(), 1, McpAccessMode::ReadWrite);
        assert!(matches!(
            gate.admit_request(2, McpAccessMode::ReadWrite),
            Err(AdmissionReject::GenerationMismatch)
        ));
        assert!(matches!(
            gate.admit_request(1, McpAccessMode::ReadOnly),
            Err(AdmissionReject::AccessModeMismatch)
        ));
        let request_cancel = gate
            .admit_request(1, McpAccessMode::ReadWrite)
            .expect("admit old generation");
        assert!(!request_cancel.is_cancelled());

        gate.advance_auth(2, McpAccessMode::ReadOnly);
        assert!(request_cancel.is_cancelled(), "旧代次请求必须被撤销取消");
        assert!(!root.is_cancelled(), "只撤销旧代次，不取消根取消源");
        assert!(matches!(
            gate.admit_request(1, McpAccessMode::ReadWrite),
            Err(AdmissionReject::GenerationMismatch)
        ));
        let next_cancel = gate
            .admit_request(2, McpAccessMode::ReadOnly)
            .expect("admit new generation");
        assert!(!next_cancel.is_cancelled());
        gate.stop_accepting();
        assert!(matches!(
            gate.admit_request(2, McpAccessMode::ReadOnly),
            Err(AdmissionReject::Stopped)
        ));

        // 写操作准入必须在同一闸门锁内完成授权检查与 CommitGate 提交批准。
        let gate = AuthAdmissionGate::new(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let request_cancel = gate
            .admit_request(1, McpAccessMode::ReadWrite)
            .expect("admit request");
        let commit_gate = CommitGate::new();
        let deadline = TokioInstant::now() + Duration::from_secs(30);
        let mut commit_guard = gate
            .try_admit_side_effect(
                1,
                McpAccessMode::ReadWrite,
                &request_cancel,
                deadline,
                Some(&commit_gate),
            )
            .expect("admit side effect")
            .expect("commit guard");
        gate.advance_auth(2, McpAccessMode::ReadOnly);
        assert!(request_cancel.is_cancelled());
        // 已获准提交后，撤销不得把提交翻回未提交。
        assert!(commit_gate.try_cancel() == false);
        commit_gate.finish_commit(ExportCommitOutcome::Ok(json!({"ok": true})));
        commit_guard.finished = true;
        drop(commit_guard);
        match commit_gate.cancel_or_wait_result().await {
            Some(ExportCommitOutcome::Ok(value)) => assert_eq!(value["ok"], true),
            other => panic!("committed outcome must be preserved: {other:?}"),
        }

        // 已撤销代次在提交闸门之前被拒绝，CommitGate 保持未提交。
        let revoked_gate = AuthAdmissionGate::new(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let revoked_cancel = revoked_gate
            .admit_request(1, McpAccessMode::ReadWrite)
            .expect("admit request");
        let untouched_commit = CommitGate::new();
        revoked_gate.advance_auth(2, McpAccessMode::ReadOnly);
        match revoked_gate.try_admit_side_effect(
            1,
            McpAccessMode::ReadWrite,
            &revoked_cancel,
            deadline,
            Some(&untouched_commit),
        ) {
            Err(SideEffectReject::Unauthorized) => {}
            Ok(_) => panic!("revoked generation must be rejected"),
            Err(other) => panic!("unexpected reject: {other:?}"),
        }
        assert!(untouched_commit.cancel_or_wait_result().await.is_none());

        let read_only_gate =
            AuthAdmissionGate::new(CancelSource::new(), 1, McpAccessMode::ReadOnly);
        let read_only_cancel = read_only_gate
            .admit_request(1, McpAccessMode::ReadOnly)
            .expect("admit readonly");
        match read_only_gate.try_admit_side_effect(
            1,
            McpAccessMode::ReadWrite,
            &read_only_cancel,
            deadline,
            None,
        ) {
            Err(SideEffectReject::Unauthorized) => {}
            _ => panic!("readonly mode must reject write side effect"),
        }

        let cancelled_gate =
            AuthAdmissionGate::new(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let cancelled = cancelled_gate
            .admit_request(1, McpAccessMode::ReadWrite)
            .expect("admit request");
        cancelled.cancel();
        match cancelled_gate.try_admit_side_effect(
            1,
            McpAccessMode::ReadWrite,
            &cancelled,
            deadline,
            None,
        ) {
            Err(SideEffectReject::Cancelled) => {}
            _ => panic!("cancelled request must reject side effect"),
        }

        let timeout_gate = AuthAdmissionGate::new(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let timeout_cancel = timeout_gate
            .admit_request(1, McpAccessMode::ReadWrite)
            .expect("admit request");
        match timeout_gate.try_admit_side_effect(
            1,
            McpAccessMode::ReadWrite,
            &timeout_cancel,
            TokioInstant::now(),
            None,
        ) {
            Err(SideEffectReject::Timeout) => {}
            _ => panic!("expired deadline must reject side effect"),
        }

        let stopped_gate = AuthAdmissionGate::new(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let stopped_cancel = stopped_gate
            .admit_request(1, McpAccessMode::ReadWrite)
            .expect("admit request");
        stopped_gate.stop_accepting();
        match stopped_gate.try_admit_side_effect(
            1,
            McpAccessMode::ReadWrite,
            &stopped_cancel,
            deadline,
            None,
        ) {
            Err(SideEffectReject::Unauthorized) => {}
            _ => panic!("stopped gate must reject side effect"),
        }
    }

    #[tokio::test]
    async fn revoked_request_returns_unauthorized_and_batch_keeps_original_ids() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let (gate, control) = gated_control(CancelSource::new(), 5, McpAccessMode::ReadWrite);
        gate.advance_auth(6, McpAccessMode::ReadWrite);

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({"jsonrpc": "2.0", "id": 7, "method": "ping"}),
        )
        .await;
        assert_eq!(status, 200);
        let body = body.unwrap();
        assert_eq!(body["id"], 7);
        assert_eq!(body["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(body["error"]["message"], "Request no longer authorized");

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!([
                {"jsonrpc": "2.0", "id": "first", "method": "ping"},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": "second", "method": "ping"}
            ]),
        )
        .await;
        assert_eq!(status, 200);
        let body = body.unwrap();
        let items = body.as_array().expect("batch array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "first");
        assert_eq!(items[0]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(items[0]["error"]["message"], "Request no longer authorized");
        assert_eq!(items[1]["id"], "second");
        assert_eq!(items[1]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(items[1]["error"]["message"], "Request no longer authorized");
    }

    #[tokio::test]
    async fn revoked_before_commit_blocks_export_and_after_commit_preserves_real_outcome() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));

        // 撤销发生在提交批准之前：不得发布目标文件，并返回 -32603 未授权。
        {
            let job_id = create_completed_pgs_job(&ctx, "REVOKE-BEFORE").await;
            let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
            assert!(
                !ctx.paths.data_dir.join("exports").exists(),
                "初始不得存在 exports 目录"
            );
            let gate_hook = Arc::clone(&gate);
            set_export_test_hooks(
                &job_id,
                ExportTestHooks {
                    during_precheck: Some(Arc::new(move |_| {
                        gate_hook.advance_auth(2, McpAccessMode::ReadOnly);
                    })),
                    ..Default::default()
                },
            );
            let (status, body) = run_rpc(
                &ctx,
                &control,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_id, "fileName": "REVOKE-BEFORE.sup"}
                    }
                }),
            )
            .await;
            clear_export_test_hooks(&job_id);
            let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while control.blocking_permits.available_permits() < MAX_BLOCKING_TASKS {
                assert!(
                    tokio::time::Instant::now() < cleanup_deadline,
                    "等待导出阻塞工作清理超时"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert_eq!(status, 200);
            let body = body.unwrap();
            assert_eq!(body["error"]["code"].as_i64(), Some(-32603));
            assert_eq!(body["error"]["message"], "Request no longer authorized");
            assert!(
                !ctx.paths
                    .data_dir
                    .join("exports/REVOKE-BEFORE.sup")
                    .exists(),
                "提交前撤销不得发布导出文件"
            );
            assert!(
                !ctx.paths.data_dir.join("exports").exists(),
                "提交前撤销时绝不得提前创建 exports 目录"
            );
            assert_eq!(
                std::fs::read_dir(&ctx.paths.data_dir)
                    .unwrap()
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                    .count(),
                0,
                "提交前撤销后不得残留 data_dir 暂存文件"
            );
        }

        // 撤销发生在提交批准之后：必须等待并返回真实提交成功结果。
        {
            let job_id = create_completed_pgs_job(&ctx, "REVOKE-AFTER").await;
            let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
            let gate_hook = Arc::clone(&gate);
            set_export_test_hooks(
                &job_id,
                ExportTestHooks {
                    after_commit_approved: Some(Arc::new(move |_| {
                        gate_hook.advance_auth(2, McpAccessMode::ReadOnly);
                    })),
                    ..Default::default()
                },
            );
            let (status, body) = run_rpc(
                &ctx,
                &control,
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_id, "fileName": "REVOKE-AFTER.sup"}
                    }
                }),
            )
            .await;
            clear_export_test_hooks(&job_id);
            assert_eq!(status, 200);
            let body = body.unwrap();
            assert_eq!(body["result"]["isError"], false, "{body}");
            assert!(
                ctx.paths.data_dir.join("exports/REVOKE-AFTER.sup").exists(),
                "已获准提交必须完成发布"
            );
        }
    }

    #[tokio::test]
    async fn revoked_generation_blocks_create_and_cancel_side_effects() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        gate.advance_auth(2, McpAccessMode::ReadOnly);

        let create_args = json!({
            "assContent": protocol_sample_ass(),
            "resolution": "1920x1080",
            "fps": "23.976",
            "engine": "mkvtool"
        });
        assert_eq!(
            tool_pgs_create_job(&ctx, &create_args, &control)
                .await
                .unwrap_err(),
            AbortReason::Unauthorized
        );
        assert_eq!(ctx.pgs.job_count(), 0);

        let job = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: "CANCEL-REVOKED".to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create job directly");
        assert_eq!(
            tool_pgs_cancel_job(&ctx, &json!({"id": job.id}), &control).unwrap_err(),
            AbortReason::Unauthorized
        );
    }

    #[tokio::test]
    async fn batch_preserves_completed_results_and_fills_remaining_on_revocation() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "BATCH-REVOKE").await;
        let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let gate_hook = Arc::clone(&gate);
        set_export_test_hooks(
            &job_id,
            ExportTestHooks {
                after_commit_approved: Some(Arc::new(move |_| {
                    gate_hook.advance_auth(2, McpAccessMode::ReadOnly);
                })),
                ..Default::default()
            },
        );
        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!([
                {
                    "jsonrpc": "2.0",
                    "id": "save-1",
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_id, "fileName": "BATCH-REVOKE.sup"}
                    }
                },
                {"jsonrpc": "2.0", "id": "ping-2", "method": "ping"},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": "ping-3", "method": "ping"}
            ]),
        )
        .await;
        clear_export_test_hooks(&job_id);
        assert_eq!(status, 200);
        let body = body.unwrap();
        let items = body.as_array().expect("batch array");
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["id"], "save-1");
        assert_eq!(items[0]["result"]["isError"], false, "{body}");
        assert_eq!(items[1]["id"], "ping-2");
        assert_eq!(items[1]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(items[1]["error"]["message"], "Request no longer authorized");
        assert_eq!(items[2]["id"], "ping-3");
        assert_eq!(items[2]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(items[2]["error"]["message"], "Request no longer authorized");
        assert!(ctx.paths.data_dir.join("exports/BATCH-REVOKE.sup").exists());
    }

    #[tokio::test]
    async fn batch_preserves_completed_results_and_classifies_permit_wait_revocation_as_unauthorized(
    ) {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let (gate, mut control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let wait_hook = Arc::new(Notify::new());
        control.blocking_permits_wait_hook = Some(Arc::clone(&wait_hook));

        // 预先耗尽全部阻塞并发额度，确保 create_job 的 ASS 校验停在等待许可处。
        let held_permits = control
            .blocking_permits
            .clone()
            .acquire_many_owned(MAX_BLOCKING_TASKS as u32)
            .await
            .expect("预占全部阻塞额度");
        assert_eq!(control.blocking_permits.available_permits(), 0);

        let big_ass = protocol_sample_ass().replace("Hello", &"x".repeat(70 * 1024));
        assert!(big_ass.len() > LARGE_PAYLOAD_BLOCKING_THRESHOLD);
        let items = vec![
            json!({"jsonrpc": "2.0", "id": "ping-1", "method": "ping"}),
            json!({
                "jsonrpc": "2.0",
                "id": "create-2",
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_create_job",
                    "arguments": {
                        "assContent": big_ass,
                        "resolution": "1920x1080",
                        "fps": "23.976",
                        "engine": "mkvtool"
                    }
                }
            }),
            json!({"jsonrpc": "2.0", "id": "ping-3", "method": "ping"}),
        ];
        let ctx_task = ctx.clone();
        let control_task = control.clone();
        let task = tokio::spawn(async move {
            handle_batch(&ctx_task, items, &control_task, MAX_RESPONSE_BYTES).await
        });
        tokio::time::timeout(Duration::from_secs(5), wait_hook.notified())
            .await
            .expect("create_job 未进入阻塞许可等待");

        gate.advance_auth(2, McpAccessMode::ReadOnly);
        let response = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("撤销后批处理未及时结束")
            .expect("batch task");
        drop(held_permits);

        assert_eq!(response.status, 200);
        let body: Value =
            serde_json::from_slice(&response.body.expect("batch body")).expect("valid batch JSON");
        let items = body.as_array().expect("batch array");
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["id"], "ping-1");
        assert_eq!(items[0]["result"], json!({}));
        assert_eq!(items[1]["id"], "create-2");
        assert_eq!(items[1]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(items[1]["error"]["message"], "Request no longer authorized");
        assert_eq!(items[2]["id"], "ping-3");
        assert_eq!(items[2]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(items[2]["error"]["message"], "Request no longer authorized");
        assert_eq!(ctx.pgs.job_count(), 0, "撤销后不得创建渲染任务");
    }

    #[tokio::test]
    async fn batch_budget_rejects_oversized_write_tool_echo_before_creation() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let control = DispatchControl::for_direct_call();

        // 5 MiB 引号作为 fallbackFont：请求经 JSON 转义后 < 12 MiB，
        // 但快照双层转义会超过 16 MiB，必须在创建任务前按保守上界拒绝。
        let oversized_fallback = "\"".repeat(5 * 1024 * 1024);
        let request = json!({
            "jsonrpc": "2.0",
            "id": "budget-create-id",
            "method": "tools/call",
            "params": {
                "name": "subtitle_pgs_create_job",
                "arguments": {
                    "assContent": protocol_sample_ass(),
                    "resolution": "1920x1080",
                    "fps": "23.976",
                    "engine": "mkvtool",
                    "fallbackFont": oversized_fallback
                }
            }
        });
        let payload = serde_json::to_vec(&json!([request])).expect("serialize batch request");
        assert!(payload.len() < 12 * 1024 * 1024);
        assert!(payload.len() > 10 * 1024 * 1024);

        let response = handle_json_rpc_inner(&ctx, &payload, &control, MAX_RESPONSE_BYTES).await;
        assert_eq!(response.status, 200);
        let body_bytes = response.body.expect("batch response body");
        assert!(body_bytes.len() <= MAX_RESPONSE_BYTES);
        let body: Value = serde_json::from_slice(&body_bytes).expect("valid JSON response");
        let items = body.as_array().expect("batch array");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "budget-create-id");
        assert_eq!(items[0]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(ctx.pgs.job_count(), 0, "超界请求不得创建任务");
    }

    #[tokio::test]
    async fn batch_budget_skips_write_tool_before_execution() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let control = DispatchControl::for_direct_call();
        let srt = format!("1\n00:00:01,000 --> 00:00:02,000\n{}\n", "x".repeat(800));
        let clean_request = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "subtitle_clean_srt", "arguments": {"srt": srt}}
        });
        let single_bytes = serde_json::to_vec(&clean_request).unwrap();
        let single = handle_json_rpc_inner(&ctx, &single_bytes, &control, 100_000).await;
        let single_body = single.body.expect("single clean body");
        let single_json: Value = serde_json::from_slice(&single_body).unwrap();
        assert!(single_json.get("result").is_some());
        let clean_len = single_body.len();
        assert!(clean_len > 400, "测试样本结果过小：{clean_len}");
        let limit = clean_len + 300;

        let batch_payload = serde_json::to_vec(&json!([
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"srt": srt}}
            },
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_create_job",
                    "arguments": {
                        "assContent": protocol_sample_ass(),
                        "resolution": "1920x1080",
                        "fps": "23.976",
                        "engine": "mkvtool"
                    }
                }
            }
        ]))
        .unwrap();
        reset_writer_probe();
        let response = handle_json_rpc_inner(&ctx, &batch_payload, &control, limit).await;
        let (peak_len, peak_cap) = writer_probe_peaks();
        assert!(peak_len <= limit);
        assert!(peak_cap <= limit);
        assert_eq!(response.status, 200);
        let body: Value =
            serde_json::from_slice(&response.body.expect("batch body")).expect("valid JSON");
        let items = body.as_array().expect("batch array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], 1);
        assert!(items[0].get("result").is_some(), "{body}");
        assert_eq!(items[1]["id"], 2);
        assert_eq!(items[1]["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(ctx.pgs.job_count(), 0, "预算不足时不得执行写工具");
    }

    #[tokio::test]
    async fn batch_budget_precheck_does_not_evict_expired_metadata_on_revoked_cancel() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "EXPIRED-META").await;
        ctx.pgs.expire_job_timestamps_for_test(&job_id, false, true);
        assert!(ctx.pgs.peek_job_readonly(&job_id).is_some());

        let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        gate.advance_auth(2, McpAccessMode::ReadWrite);

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": "revoked-cancel-1",
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_cancel_job",
                    "arguments": {"id": job_id}
                }
            }),
        )
        .await;
        assert_eq!(status, 200);
        let body = body.unwrap();
        assert_eq!(body["id"], "revoked-cancel-1");
        assert_eq!(body["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(body["error"]["message"], "Request no longer authorized");
        assert!(
            ctx.pgs.peek_job_readonly(&job_id).is_some(),
            "未授权单请求的预算预检不得触发过期任务元数据淘汰"
        );
    }

    #[tokio::test]
    async fn batch_budget_precheck_does_not_delete_expired_artifact_on_budget_reject() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "EXPIRED-ART").await;
        let artifact_path = ctx.paths.pgs_tmp_dir.join(&job_id).join("render.sup");
        assert!(artifact_path.exists());

        ctx.pgs.expire_job_timestamps_for_test(&job_id, true, false);
        let control = DispatchControl::for_direct_call();

        // 单请求预算不足：必须返回 -32603，且不得清理磁盘产物或改写过期标记。
        let single_payload = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": "single-budget-save",
            "method": "tools/call",
            "params": {
                "name": "subtitle_pgs_save_job_sup",
                "arguments": {"id": job_id, "fileName": "EXPIRED-ART.sup"}
            }
        }))
        .unwrap();
        let single_res = handle_json_rpc_inner(&ctx, &single_payload, &control, 512).await;
        assert_eq!(single_res.status, 200);
        let single_json: Value =
            serde_json::from_slice(&single_res.body.expect("single error body")).unwrap();
        assert_eq!(single_json["id"], "single-budget-save");
        assert_eq!(single_json["error"]["code"].as_i64(), Some(-32603));
        assert!(
            artifact_path.exists(),
            "单请求预算拒绝不得清理磁盘上的过期产物文件"
        );
        assert!(
            !ctx.pgs
                .peek_job_readonly(&job_id)
                .expect("job record still present")
                .artifact_expired,
            "单请求预算拒绝不得改写 artifact_expired 状态"
        );

        // batch 剩余预算不足：同样必须返回 -32603 并保留已完成前缀、磁盘产物与过期标记。
        let srt = format!("1\n00:00:01,000 --> 00:00:02,000\n{}\n", "x".repeat(800));
        let clean_bytes = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "subtitle_clean_srt", "arguments": {"srt": srt}}
        }))
        .unwrap();
        let clean_len = handle_json_rpc_inner(&ctx, &clean_bytes, &control, 100_000)
            .await
            .body
            .unwrap()
            .len();
        let limit = clean_len + 300;
        let batch_payload = serde_json::to_vec(&json!([
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"srt": srt}}
            },
            {
                "jsonrpc": "2.0",
                "id": "batch-budget-save",
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_save_job_sup",
                    "arguments": {"id": job_id, "fileName": "EXPIRED-ART.sup"}
                }
            }
        ]))
        .unwrap();
        let batch_res = handle_json_rpc_inner(&ctx, &batch_payload, &control, limit).await;
        assert_eq!(batch_res.status, 200);
        let batch_json: Value =
            serde_json::from_slice(&batch_res.body.expect("batch body")).unwrap();
        let items = batch_json.as_array().expect("batch array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], 1);
        assert!(items[0].get("result").is_some());
        assert_eq!(items[1]["id"], "batch-budget-save");
        assert_eq!(items[1]["error"]["code"].as_i64(), Some(-32603));
        assert!(
            artifact_path.exists(),
            "batch 预算拒绝不得清理磁盘上的过期产物文件"
        );
        assert!(
            !ctx.pgs
                .peek_job_readonly(&job_id)
                .expect("job record still present")
                .artifact_expired,
            "batch 预算拒绝不得改写 artifact_expired 状态"
        );
    }

    #[tokio::test]
    async fn revoked_before_commit_does_not_delete_replaced_empty_exports_dir() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "REPLACE-EMPTY").await;
        let exports_dir = ctx.paths.data_dir.join("exports");
        assert!(!exports_dir.exists());

        let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let gate_hook = Arc::clone(&gate);
        set_export_test_hooks(
            &job_id,
            ExportTestHooks {
                before_commit: Some(Arc::new(move |exports_path| {
                    // 外部进程在提交前于 exports 路径创建了空目录，随后请求被撤销。
                    std::fs::create_dir(exports_path).unwrap();
                    gate_hook.advance_auth(2, McpAccessMode::ReadOnly);
                })),
                ..Default::default()
            },
        );

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_save_job_sup",
                    "arguments": {"id": job_id, "fileName": "REPLACE-EMPTY.sup"}
                }
            }),
        )
        .await;
        clear_export_test_hooks(&job_id);
        let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while control.blocking_permits.available_permits() < MAX_BLOCKING_TASKS {
            assert!(tokio::time::Instant::now() < cleanup_deadline);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        assert_eq!(status, 200);
        let body = body.unwrap();
        assert_eq!(body["error"]["code"].as_i64(), Some(-32603));
        assert_eq!(body["error"]["message"], "Request no longer authorized");
        assert!(!exports_dir.join("REPLACE-EMPTY.sup").exists());
        assert_eq!(
            std::fs::read_dir(&ctx.paths.data_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                .count(),
            0,
            "data_dir 中的暂存临时文件必须被清理"
        );
        assert!(
            exports_dir.is_dir(),
            "外部在提交前创建的空 exports 目录绝对不能被误删"
        );
        assert_eq!(std::fs::read_dir(&exports_dir).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn revoked_before_commit_concurrent_exports_clean_up_empty_exports_dir() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let exports_dir = ctx.paths.data_dir.join("exports");
        assert!(!exports_dir.exists());

        let job_1 = create_completed_pgs_job(&ctx, "CONC-1").await;
        let job_2 = create_completed_pgs_job(&ctx, "CONC-2").await;
        let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);

        let (entered_1_tx, entered_1_rx) = std::sync::mpsc::channel::<()>();
        let (release_1_tx, release_1_rx) = std::sync::mpsc::channel::<()>();
        let (done_1_tx, done_1_rx) = std::sync::mpsc::channel::<()>();
        let entered_1_tx = Arc::new(Mutex::new(Some(entered_1_tx)));
        let release_1_rx = Arc::new(Mutex::new(Some(release_1_rx)));
        let done_1_tx = Arc::new(Mutex::new(Some(done_1_tx)));

        let (entered_2_tx, entered_2_rx) = std::sync::mpsc::channel::<()>();
        let (release_2_tx, release_2_rx) = std::sync::mpsc::channel::<()>();
        let (done_2_tx, done_2_rx) = std::sync::mpsc::channel::<()>();
        let entered_2_tx = Arc::new(Mutex::new(Some(entered_2_tx)));
        let release_2_rx = Arc::new(Mutex::new(Some(release_2_rx)));
        let done_2_tx = Arc::new(Mutex::new(Some(done_2_tx)));

        struct SignalOnDrop(Arc<Mutex<Option<std::sync::mpsc::Sender<()>>>>);
        impl Drop for SignalOnDrop {
            fn drop(&mut self) {
                if let Some(tx) = self.0.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }
        }

        set_export_test_hooks(
            &job_1,
            ExportTestHooks {
                before_commit: Some(Arc::new(move |_| {
                    let _done = SignalOnDrop(Arc::clone(&done_1_tx));
                    if let Some(tx) = entered_1_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_1_rx.lock().unwrap().take() {
                        let _ = rx.recv();
                    }
                })),
                ..Default::default()
            },
        );
        set_export_test_hooks(
            &job_2,
            ExportTestHooks {
                before_commit: Some(Arc::new(move |_| {
                    let _done = SignalOnDrop(Arc::clone(&done_2_tx));
                    if let Some(tx) = entered_2_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_2_rx.lock().unwrap().take() {
                        let _ = rx.recv();
                    }
                })),
                ..Default::default()
            },
        );

        let ctx_1 = ctx.clone();
        let control_1 = control.clone();
        let job_1_id = job_1.clone();
        let task_1 = tokio::spawn(async move {
            run_rpc(
                &ctx_1,
                &control_1,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_1_id, "fileName": "CONC-1.sup"}
                    }
                }),
            )
            .await
        });
        tokio::task::spawn_blocking(move || entered_1_rx.recv_timeout(Duration::from_secs(3)))
            .await
            .unwrap()
            .expect("first export entered before_commit");

        let ctx_2 = ctx.clone();
        let control_2 = control.clone();
        let job_2_id = job_2.clone();
        let task_2 = tokio::spawn(async move {
            run_rpc(
                &ctx_2,
                &control_2,
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_2_id, "fileName": "CONC-2.sup"}
                    }
                }),
            )
            .await
        });
        tokio::task::spawn_blocking(move || entered_2_rx.recv_timeout(Duration::from_secs(3)))
            .await
            .unwrap()
            .expect("second export entered before_commit");

        // 提交前两路均已暂存，但 exports 目录仍未创建。
        assert!(!exports_dir.exists());

        // 撤销两个未提交导出；先放行第一个，再放行第二个。
        gate.advance_auth(2, McpAccessMode::ReadOnly);

        drop(release_1_tx);
        tokio::task::spawn_blocking(move || done_1_rx.recv_timeout(Duration::from_secs(3)))
            .await
            .unwrap()
            .expect("first export exited");
        let (status_1, body_1) = task_1.await.unwrap();
        assert_eq!(status_1, 200);
        assert_eq!(body_1.unwrap()["error"]["code"].as_i64(), Some(-32603));
        assert!(!exports_dir.exists());

        drop(release_2_tx);
        tokio::task::spawn_blocking(move || done_2_rx.recv_timeout(Duration::from_secs(3)))
            .await
            .unwrap()
            .expect("second export exited");
        let (status_2, body_2) = task_2.await.unwrap();
        assert_eq!(status_2, 200);
        assert_eq!(body_2.unwrap()["error"]["code"].as_i64(), Some(-32603));

        let deadline_2 = tokio::time::Instant::now() + Duration::from_secs(3);
        while control.blocking_permits.available_permits() < MAX_BLOCKING_TASKS {
            assert!(tokio::time::Instant::now() < deadline_2);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        clear_export_test_hooks(&job_1);
        clear_export_test_hooks(&job_2);
        assert!(
            !exports_dir.exists(),
            "两个并发未提交导出全部撤销清理后，exports 目录必须仍不存在"
        );
        assert_eq!(
            std::fs::read_dir(&ctx.paths.data_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                .count(),
            0,
            "两个并发导出撤销后不得残留任何暂存文件"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn save_job_sup_first_export_rejects_post_commit_symlink_target() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "SYMLINK-POST-COMMIT").await;
        let exports_dir = ctx.paths.data_dir.join("exports");
        assert!(!exports_dir.exists());

        let outside_target = ctx.paths.data_dir.join("outside-sentinel.sup");
        std::fs::write(&outside_target, b"KEEP-OUTSIDE").unwrap();
        let outside_target_hook = outside_target.clone();

        let (_gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        set_export_test_hooks(
            &job_id,
            ExportTestHooks {
                after_commit_approved: Some(Arc::new(move |exports_path| {
                    std::fs::create_dir_all(exports_path).unwrap();
                    std::os::unix::fs::symlink(
                        &outside_target_hook,
                        exports_path.join("SYMLINK-POST-COMMIT.sup"),
                    )
                    .unwrap();
                })),
                ..Default::default()
            },
        );

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_pgs_save_job_sup",
                    "arguments": {
                        "id": job_id,
                        "fileName": "SYMLINK-POST-COMMIT.sup",
                        "overwrite": true
                    }
                }
            }),
        )
        .await;
        clear_export_test_hooks(&job_id);

        assert_eq!(status, 200);
        let body = body.unwrap();
        assert_eq!(body["result"]["isError"], json!(true), "{body}");

        let target_link = exports_dir.join("SYMLINK-POST-COMMIT.sup");
        let meta = std::fs::symlink_metadata(&target_link).expect("symlink must still exist");
        assert!(meta.file_type().is_symlink(), "目标仍须保持符号链接");
        assert_eq!(
            std::fs::read_link(&target_link).unwrap(),
            outside_target,
            "符号链接目标路径不得被改动"
        );
        assert_eq!(
            std::fs::read(&outside_target).unwrap(),
            b"KEEP-OUTSIDE",
            "外部目标文件内容不得被覆盖"
        );
        assert_eq!(
            std::fs::read_dir(&ctx.paths.data_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                .count(),
            0,
            "拒绝符号链接后暂存临时文件必须被清理"
        );
    }
}
