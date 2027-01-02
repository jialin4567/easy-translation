//! MCP JSON-RPC 2.0 协议与字幕大师核心工具。
//!
//! 服务实现 MCP Streamable HTTP `2025-06-18`，并兼容协商 `2025-03-26`。
//! 仅依赖既有 `serde_json` / 业务模块，不引入额外 crate。

#[cfg(not(unix))]
use std::fs::OpenOptions;
use std::fs::{File, Metadata};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant as StdInstant};

use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::sync::{oneshot, watch, Notify, Semaphore};
use tokio::time::Instant as TokioInstant;

use crate::ai_jobs::{
    AiCancelResult, AiJobKind, AiJobResultData, AiJobResultLookup, AiReviewJobInput,
    AiTranslateJobInput, AiTranslateOutputMode, AiTranslateResult,
};
use crate::fonts::list_app_fonts;
use crate::paths::display_path_without_verbatim;
use crate::pgs::normalize::{
    extract_ass_fonts, find_ass_sections, normalize_style_colors, sanitize_base_name,
    validate_ass_content, AssValidationResult, STANDARD_STYLE_COLUMNS,
};
use crate::pgs::types::{PgsEngineId, PgsFps, PgsJobInput, PgsResolution};
use crate::pgs::{PgsCancelResult, SupReadResult};
use crate::presets::{
    find_ass_style_preset, is_builtin_ass_style_preset_id, is_builtin_ass_style_preset_name,
    AssLineStyle, AssStylePreset,
};
use crate::subtitle::{clean_srt, srt_to_ass, CleanSrtOptions, SrtToAssOptions};
use crate::vault::{
    AppPresetsStore, AuthorizedVaultError, CustomStylePreset, PresetsSyncState, VaultError,
    VaultScope,
};
use crate::subtitle_ops::{
    adjust_srt_timeline, derive_bilingual_subtitles, validate_srt_timeline, AdjustTimelineOptions,
    BilingualFormat, BilingualMode, BilingualOrder, BilingualVariantSpec, DeriveBilingualInput,
    FpsRational, NegativeTimePolicy,
};

use super::fs_policy;
use super::types::{
    AuthorizationRequirements, McpAccessMode, McpAuthSnapshot, McpPermissionTier, McpPermissions,
    McpPolicySnapshot, McpToolCatalogItem,
};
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
/// `subtitle_ai_get_job_result` 单次内联返回的序列化 JSON 字节上限。
pub const MAX_AI_RESULT_INLINE_BYTES: usize = 8 * 1024 * 1024;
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

pub(crate) trait IntoAuthorizationRequirements {
    fn into_requirements(self) -> AuthorizationRequirements;
}

impl IntoAuthorizationRequirements for AuthorizationRequirements {
    fn into_requirements(self) -> Self {
        self
    }
}

impl IntoAuthorizationRequirements for McpAccessMode {
    fn into_requirements(self) -> AuthorizationRequirements {
        match self {
            McpAccessMode::ReadWrite => AuthorizationRequirements::local_process(),
            McpAccessMode::ReadOnly => AuthorizationRequirements::read_info(),
        }
    }
}

struct AuthGateState {
    accepting: bool,
    policy: McpPolicySnapshot,
    snapshot: Option<Arc<McpAuthSnapshot>>,
    generation_cancel: CancelSource,
}

/// 鉴权代次/策略权限与写操作准入的原子闸门。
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
        let policy = McpPolicySnapshot::new(
            McpPermissions::from_legacy_access_mode(access_mode),
            Vec::new(),
            generation.max(1),
        );
        Self::new_with_policy(root_cancel, policy)
    }

    pub(crate) fn new_with_policy(root_cancel: CancelSource, policy: McpPolicySnapshot) -> Self {
        let generation_cancel = root_cancel.new_child();
        Self {
            root_cancel,
            state: Mutex::new(AuthGateState {
                accepting: true,
                policy,
                snapshot: None,
                generation_cancel,
            }),
        }
    }

    pub(crate) fn new_with_snapshot(
        root_cancel: CancelSource,
        snapshot: Arc<McpAuthSnapshot>,
    ) -> Self {
        let policy = snapshot.policy();
        let generation_cancel = root_cancel.new_child();
        Self {
            root_cancel,
            state: Mutex::new(AuthGateState {
                accepting: true,
                policy,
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

    pub(crate) fn current_policy(&self) -> McpPolicySnapshot {
        self.lock_state().policy.clone()
    }

    pub(crate) fn replace_auth_snapshot(
        &self,
        mut next: McpAuthSnapshot,
    ) -> Result<Arc<McpAuthSnapshot>, String> {
        let (published, old_cancel) = {
            let mut guard = self.lock_state();
            let next_generation = guard
                .policy
                .generation
                .checked_add(1)
                .ok_or_else(|| "MCP auth generation exhausted".to_string())?;
            next.generation = next_generation;
            let published = Arc::new(next);
            guard.policy = published.policy();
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
        let fixed_policy = McpPolicySnapshot::new(
            McpPermissions::from_legacy_access_mode(fixed_access_mode),
            Vec::new(),
            fixed_generation.max(1),
        );
        self.admit_request_with_policy(fixed_generation, &fixed_policy)
            .map_err(|(reject, _)| reject)
    }

    #[allow(dead_code)]
    pub(crate) fn admit_request_with_snapshot(
        &self,
        fixed_generation: u64,
        fixed_access_mode: McpAccessMode,
    ) -> Result<CancelSource, (AdmissionReject, Option<Arc<McpAuthSnapshot>>)> {
        let fixed_policy = McpPolicySnapshot::new(
            McpPermissions::from_legacy_access_mode(fixed_access_mode),
            Vec::new(),
            fixed_generation.max(1),
        );
        self.admit_request_with_policy(fixed_generation, &fixed_policy)
    }

    pub(crate) fn admit_request_with_policy(
        &self,
        fixed_generation: u64,
        fixed_policy: &McpPolicySnapshot,
    ) -> Result<CancelSource, (AdmissionReject, Option<Arc<McpAuthSnapshot>>)> {
        let guard = self.lock_state();
        if !guard.accepting {
            return Err((AdmissionReject::Stopped, guard.snapshot.clone()));
        }
        if guard.policy.generation != fixed_generation {
            return Err((AdmissionReject::GenerationMismatch, guard.snapshot.clone()));
        }
        if guard.policy.permissions != fixed_policy.permissions
            || guard.policy.allowed_directories != fixed_policy.allowed_directories
        {
            return Err((AdmissionReject::AccessModeMismatch, guard.snapshot.clone()));
        }
        Ok(guard.generation_cancel.new_child())
    }

    #[allow(dead_code)]
    pub(crate) fn advance_auth(&self, new_generation: u64, new_access_mode: McpAccessMode) {
        let new_policy = McpPolicySnapshot::new(
            McpPermissions::from_legacy_access_mode(new_access_mode),
            Vec::new(),
            new_generation.max(1),
        );
        self.advance_policy(new_policy);
    }

    #[allow(dead_code)]
    pub(crate) fn advance_policy(&self, new_policy: McpPolicySnapshot) {
        let old_cancel = {
            let mut guard = self.lock_state();
            guard.policy = new_policy;
            let fresh = self.root_cancel.new_child();
            std::mem::replace(&mut guard.generation_cancel, fresh)
        };
        old_cancel.cancel();
    }

    pub(crate) fn stop_accepting(&self) {
        let mut guard = self.lock_state();
        guard.accepting = false;
    }

    fn status_for_policy(
        &self,
        fixed_generation: u64,
        fixed_policy: &McpPolicySnapshot,
    ) -> AuthGateStatus {
        let guard = self.lock_state();
        if guard.policy.generation != fixed_generation
            || guard.policy.permissions != fixed_policy.permissions
            || guard.policy.allowed_directories != fixed_policy.allowed_directories
        {
            AuthGateStatus::Revoked
        } else if !guard.accepting {
            AuthGateStatus::ShuttingDown
        } else {
            AuthGateStatus::Authorized
        }
    }

    #[allow(dead_code)]
    fn status_for(&self, fixed_generation: u64, fixed_access_mode: McpAccessMode) -> AuthGateStatus {
        let policy = McpPolicySnapshot::new(
            McpPermissions::from_legacy_access_mode(fixed_access_mode),
            Vec::new(),
            fixed_generation.max(1),
        );
        self.status_for_policy(fixed_generation, &policy)
    }

    pub(crate) fn try_admit_side_effect<'a, R: IntoAuthorizationRequirements>(
        &self,
        fixed_generation: u64,
        required: R,
        req_cancel: &CancelSource,
        deadline: TokioInstant,
        commit_gate: Option<&'a CommitGate>,
    ) -> Result<Option<CommitGuard<'a>>, SideEffectReject> {
        let requirements = required.into_requirements();
        let guard = self.lock_state();
        if !guard.accepting || guard.policy.generation != fixed_generation {
            return Err(SideEffectReject::Unauthorized);
        }
        if !guard.policy.satisfies(&requirements) {
            return Err(SideEffectReject::Unauthorized);
        }
        if TokioInstant::now() >= deadline {
            return Err(SideEffectReject::Timeout);
        }
        if req_cancel.is_cancelled() {
            return Err(SideEffectReject::Cancelled);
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

    /// 在同一闸门互斥锁内完成授权复核并执行不可逆的快速提交闭包。
    ///
    /// `replace_auth_snapshot` / `advance_*` 与提交闭包竞争同一把锁：撤销先持锁则
    /// 闭包不会执行并返回未授权（暂存文件由调用方 guard 清理）；提交先持锁则完整
    /// 执行闭包并返回真实结果。闭包内只能做极快的最终发布或内存状态变更，严禁慢 I/O。
    pub(crate) fn execute_authorized_commit<T, F>(
        &self,
        fixed_generation: u64,
        required: &AuthorizationRequirements,
        req_cancel: &CancelSource,
        deadline: TokioInstant,
        commit: F,
    ) -> Result<T, SideEffectReject>
    where
        F: FnOnce() -> T,
    {
        let guard = self.lock_state();
        if !guard.accepting || guard.policy.generation != fixed_generation {
            return Err(SideEffectReject::Unauthorized);
        }
        if !guard.policy.satisfies(required) {
            return Err(SideEffectReject::Unauthorized);
        }
        if TokioInstant::now() >= deadline {
            return Err(SideEffectReject::Timeout);
        }
        if req_cancel.is_cancelled() {
            return Err(SideEffectReject::Cancelled);
        }
        // `guard` 必须存活到 `commit()` 返回之后，确保授权复核与提交原子串行。
        let result = commit();
        drop(guard);
        Ok(result)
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
    /// 直调路径（`auth_gate: None`）的提交互斥锁：最终发布 + `written` 回执记录
    /// 与超时/中止后的进度快照共享同一把锁，保证已发布文件不会被漏报。
    pub(crate) direct_commit_lock: Arc<Mutex<()>>,
    pub(crate) fixed_generation: u64,
    pub(crate) fixed_policy: McpPolicySnapshot,
    pub(crate) protocol_version: McpProtocolVersion,
    #[cfg(test)]
    pub(crate) blocking_permits_wait_hook: Option<Arc<Notify>>,
    #[cfg(test)]
    pub(crate) before_admit_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(test)]
    pub(crate) before_commit_lock_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(test)]
    pub(crate) after_export_publish_hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
    #[cfg(test)]
    pub(crate) before_publish_receipt_hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
    #[cfg(test)]
    pub(crate) before_cancel_cleanup_hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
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
            direct_commit_lock: Arc::new(Mutex::new(())),
            fixed_generation: 1,
            fixed_policy: McpPolicySnapshot::new(McpPermissions::all(), Vec::new(), 1),
            protocol_version: McpProtocolVersion::V2025_03_26,
            #[cfg(test)]
            blocking_permits_wait_hook: None,
            #[cfg(test)]
            before_admit_hook: None,
            #[cfg(test)]
            before_commit_lock_hook: None,
            #[cfg(test)]
            after_export_publish_hook: None,
            #[cfg(test)]
            before_publish_receipt_hook: None,
            #[cfg(test)]
            before_cancel_cleanup_hook: None,
        }
    }

    #[allow(dead_code, clippy::too_many_arguments)]
    pub(crate) fn new_with_auth(
        blocking_permits: Arc<Semaphore>,
        cancel: CancelSource,
        timeout: Duration,
        auth_gate: Arc<AuthAdmissionGate>,
        fixed_generation: u64,
        fixed_access_mode: McpAccessMode,
        protocol_version: McpProtocolVersion,
    ) -> Self {
        let fixed_policy = McpPolicySnapshot::new(
            McpPermissions::from_legacy_access_mode(fixed_access_mode),
            Vec::new(),
            fixed_generation.max(1),
        );
        Self::new_with_policy(
            blocking_permits,
            cancel,
            timeout,
            auth_gate,
            fixed_generation,
            fixed_policy,
            protocol_version,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new_with_policy(
        blocking_permits: Arc<Semaphore>,
        cancel: CancelSource,
        timeout: Duration,
        auth_gate: Arc<AuthAdmissionGate>,
        fixed_generation: u64,
        fixed_policy: McpPolicySnapshot,
        protocol_version: McpProtocolVersion,
    ) -> Self {
        Self {
            blocking_permits,
            cancel,
            deadline: TokioInstant::now() + timeout,
            auth_gate: Some(auth_gate),
            direct_commit_lock: Arc::new(Mutex::new(())),
            fixed_generation,
            fixed_policy,
            protocol_version,
            #[cfg(test)]
            blocking_permits_wait_hook: None,
            #[cfg(test)]
            before_admit_hook: None,
            #[cfg(test)]
            before_commit_lock_hook: None,
            #[cfg(test)]
            after_export_publish_hook: None,
            #[cfg(test)]
            before_publish_receipt_hook: None,
            #[cfg(test)]
            before_cancel_cleanup_hook: None,
        }
    }

    fn current_policy(&self) -> McpPolicySnapshot {
        match &self.auth_gate {
            Some(gate) => gate.current_policy(),
            None => self.fixed_policy.clone(),
        }
    }

    #[allow(dead_code)]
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
        self.auth_gate.as_ref().map(|gate| {
            gate.status_for_policy(self.fixed_generation, &self.fixed_policy)
        })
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

    fn try_admit_side_effect<'a, R: IntoAuthorizationRequirements>(
        &self,
        required: R,
        commit_gate: Option<&'a CommitGate>,
    ) -> Result<Option<CommitGuard<'a>>, SideEffectReject> {
        let requirements = required.into_requirements();
        #[cfg(test)]
        if let Some(hook) = &self.before_admit_hook {
            hook();
        }
        if let Some(gate) = &self.auth_gate {
            return gate.try_admit_side_effect(
                self.fixed_generation,
                requirements,
                &self.cancel,
                self.deadline,
                commit_gate,
            );
        }
        if !self.fixed_policy.satisfies(&requirements) {
            return Err(SideEffectReject::Unauthorized);
        }
        if TokioInstant::now() >= self.deadline {
            self.cancel.cancel();
            return Err(SideEffectReject::Timeout);
        }
        if self.cancel.is_cancelled() {
            return Err(SideEffectReject::Cancelled);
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

    /// 在鉴权闸门锁内完成最终策略复核并执行快速不可逆提交闭包。
    /// 慢操作必须留在闭包外；闭包内只允许最终发布或内存队列变更。
    fn execute_authorized_commit<T, F>(
        &self,
        required: impl IntoAuthorizationRequirements,
        commit: F,
    ) -> Result<T, SideEffectReject>
    where
        F: FnOnce() -> T,
    {
        let requirements = required.into_requirements();
        #[cfg(test)]
        if let Some(hook) = &self.before_commit_lock_hook {
            hook();
        }
        if let Some(gate) = &self.auth_gate {
            return gate.execute_authorized_commit(
                self.fixed_generation,
                &requirements,
                &self.cancel,
                self.deadline,
                commit,
            );
        }
        let _direct_guard = self
            .direct_commit_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !self.fixed_policy.satisfies(&requirements) {
            return Err(SideEffectReject::Unauthorized);
        }
        if TokioInstant::now() >= self.deadline {
            self.cancel.cancel();
            return Err(SideEffectReject::Timeout);
        }
        if self.cancel.is_cancelled() {
            return Err(SideEffectReject::Cancelled);
        }
        Ok(commit())
    }

    /// 与最终发布提交共享同一鉴权闸门锁读取派生导出进度：任何已经完成
    /// `publish()` 的条目，其 `written` 记录必已在释放闸门锁前写入进度向量。
    ///
    /// 该快照可能等待正被阻塞型导出 worker 持有的闸门锁，故卸载到阻塞线程池，
    /// 避免在 Tokio worker 线程上同步阻塞导致 runtime 驱动饥饿。
    async fn snapshot_derive_progress(
        &self,
        progress: &Arc<Mutex<Vec<DerivedExportFileReport>>>,
    ) -> Vec<DerivedExportFileReport> {
        let control = self.clone();
        let progress = Arc::clone(progress);
        match tokio::task::spawn_blocking(move || {
            control.snapshot_derive_progress_blocking(&progress)
        })
        .await
        {
            Ok(snapshot) => snapshot,
            Err(_) => Vec::new(),
        }
    }

    fn snapshot_derive_progress_blocking(
        &self,
        progress: &Mutex<Vec<DerivedExportFileReport>>,
    ) -> Vec<DerivedExportFileReport> {
        let read = || {
            progress
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        };
        if let Some(gate) = &self.auth_gate {
            let _guard = gate.lock_state();
            read()
        } else {
            let _direct_guard = self
                .direct_commit_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            read()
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

/// `SrtToAssOptions` 对应的 JSON Schema properties（字段与类型严格对齐 Rust 结构体）。
fn srt_to_ass_options_schema_properties() -> Value {
    json!({
        "title": {
            "type": ["string", "null"],
            "description": "ASS 标题"
        },
        "playResX": {
            "type": "integer",
            "minimum": 0,
            "description": "画布宽度 PlayResX"
        },
        "playResY": {
            "type": "integer",
            "minimum": 0,
            "description": "画布高度 PlayResY"
        },
        "primaryFont": {
            "type": "string",
            "description": "主样式（Default）字体"
        },
        "primaryFontSize": {
            "type": "integer",
            "minimum": 0,
            "description": "主样式（Default）字号"
        },
        "primaryScaleX": {
            "type": "number",
            "minimum": 20,
            "maximum": 300,
            "description": "主样式（Default）水平缩放 ScaleX（20..=300，默认 100）"
        },
        "secondaryFont": {
            "type": ["string", "null"],
            "description": "次要样式（Secondary）字体"
        },
        "secondaryFontSize": {
            "type": ["integer", "null"],
            "minimum": 0,
            "description": "次要样式（Secondary）字号"
        },
        "secondaryScaleX": {
            "type": ["number", "null"],
            "minimum": 20,
            "maximum": 300,
            "description": "次要样式（Secondary）水平缩放 ScaleX（缺省复用 primaryScaleX）"
        },
        "primaryColor": {
            "type": "string",
            "description": "主样式主色（&HAABBGGRR 或 #RRGGBB）"
        },
        "secondaryColor": {
            "type": ["string", "null"],
            "description": "次要样式主色"
        },
        "outlineColor": {
            "type": "string",
            "description": "主样式描边颜色"
        },
        "secondaryOutlineColor": {
            "type": ["string", "null"],
            "description": "次要样式描边颜色"
        },
        "backColor": {
            "type": "string",
            "description": "阴影/背景颜色"
        },
        "outline": {
            "type": "number",
            "description": "主样式描边宽度"
        },
        "secondaryOutline": {
            "type": ["number", "null"],
            "description": "次要样式描边宽度"
        },
        "shadow": {
            "type": "number",
            "description": "主样式阴影"
        },
        "secondaryShadow": {
            "type": ["number", "null"],
            "description": "次要样式阴影"
        },
        "primaryBold": {
            "type": "boolean",
            "description": "主样式是否粗体"
        },
        "primaryItalic": {
            "type": "boolean",
            "description": "主样式是否斜体"
        },
        "secondaryBold": {
            "type": ["boolean", "null"],
            "description": "次要样式是否粗体"
        },
        "secondaryItalic": {
            "type": ["boolean", "null"],
            "description": "次要样式是否斜体"
        },
        "marginL": {
            "type": "integer",
            "minimum": 0,
            "description": "左边距 MarginL"
        },
        "marginR": {
            "type": "integer",
            "minimum": 0,
            "description": "右边距 MarginR"
        },
        "marginV": {
            "type": "integer",
            "minimum": 0,
            "description": "基础垂直边距 MarginV（Secondary 缺省复用）"
        },
        "gap": {
            "type": "integer",
            "minimum": 0,
            "description": "双语拆分时主/次样式垂直间距"
        },
        "primaryMarginV": {
            "type": ["integer", "null"],
            "minimum": 0,
            "description": "显式覆盖 Default 样式 MarginV"
        },
        "secondaryMarginV": {
            "type": ["integer", "null"],
            "minimum": 0,
            "description": "显式覆盖 Secondary 样式 MarginV"
        },
        "autoFitLongLine": {
            "type": "boolean",
            "description": "是否对超长行自动微缩（\\fscx / \\fs）"
        },
        "alignment": {
            "type": "integer",
            "minimum": 1,
            "maximum": 9,
            "description": "ASS 对齐方式（1..=9，默认 2 底部居中）"
        },
        "encoding": {
            "type": "integer",
            "minimum": 0,
            "description": "样式编码（默认 1）"
        },
        "bilingualSplit": {
            "type": "boolean",
            "description": "是否将双语字幕条拆分为 Default（中文）与 Secondary（外语）事件"
        }
    })
}

/// 单个 `AssLineStyle` 的 JSON Schema properties（供保存自定义样式预设工具复用）。
fn ass_line_style_schema_properties() -> Value {
    json!({
        "font": {
            "type": "string",
            "minLength": 1,
            "description": "字体名（去首尾空白后非空）"
        },
        "fontSize": {
            "type": "number",
            "minimum": 8,
            "maximum": 300,
            "description": "字号（8..=300）"
        },
        "scaleX": {
            "type": "number",
            "minimum": 20,
            "maximum": 300,
            "description": "水平缩放 ScaleX（20..=300，默认 100）"
        },
        "color": {
            "type": "string",
            "description": "主色（#RRGGBB / #RRGGBBAA / &HAABBGGRR）"
        },
        "outlineColor": {
            "type": "string",
            "description": "描边颜色（#RRGGBB / #RRGGBBAA / &HAABBGGRR）"
        },
        "outlineWidth": {
            "type": "number",
            "minimum": 0,
            "maximum": 20,
            "description": "描边宽度（0..=20）"
        },
        "shadow": {
            "type": "number",
            "minimum": 0,
            "maximum": 20,
            "description": "阴影（0..=20）"
        },
        "bold": {
            "type": "boolean",
            "description": "是否粗体"
        },
        "italic": {
            "type": "boolean",
            "description": "是否斜体"
        }
    })
}

/// 核心工具定义（顺序稳定）。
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
            description: "清理 SRT 字幕文本：移除 SDH 标注、HTML/ASS 标签，规范化空白并统计清理结果；支持内联 srt 或白名单 filePath。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要清理的 SRT 字幕文本"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与内联 srt 二选一）"
                    },
                    "options": {
                        "type": "object",
                        "description": "可选清理选项：stripSdh、stripAllBrackets、stripHtmlTags、stripAssOverrideTags、stripSpeakerLabels、normalizeWhitespace、dropEmptyCues",
                        "additionalProperties": true
                    }
                }
            }),
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_srt_to_ass",
            description: "将 SRT 字幕转换为 ASS 字幕，支持样式预设、字体、颜色、分辨率、双语拆分等样式选项；支持内联 srt 或白名单 filePath。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要转换为 ASS 的 SRT 字幕文本"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与内联 srt 二选一）"
                    },
                    "preset": {
                        "type": "string",
                        "description": "可选 ASS 样式预设 ID 或展示名（可被 options 显式字段覆盖）"
                    },
                    "options": {
                        "type": "object",
                        "description": "可选转换选项：title、playResX、playResY、primaryFont、primaryFontSize、secondaryFont、secondaryFontSize、primaryColor、secondaryColor、outlineColor、secondaryOutlineColor、backColor、outline、secondaryOutline、shadow、secondaryShadow、primaryBold、primaryItalic、secondaryBold、secondaryItalic、marginL、marginR、marginV、gap、primaryMarginV、secondaryMarginV、alignment、encoding、bilingualSplit、autoFitLongLine",
                        "properties": srt_to_ass_options_schema_properties(),
                        "additionalProperties": false
                    }
                }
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
            description: "校验并规范化 ASS 文本，返回区块、字体、颜色统计与规范化结果；支持内联 assContent 或白名单 filePath。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "assContent": {
                        "type": "string",
                        "description": "需要校验并规范化的 ASS 字幕文本"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与内联 assContent 二选一）"
                    }
                }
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
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与内联 assContent 二选一）"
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
                "required": ["resolution", "fps"]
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
                    },
                    "outputDir": {
                        "type": "string",
                        "description": "可选白名单目录内的导出目录；提供时需 local_process + file_access 权限，省略时沿用托管 exports 目录"
                    }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_list_style_presets",
            description: "列出内置与已同步自定义 ASS 样式预设（只读）。",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_save_style_preset",
            description: "新建或更新自定义 ASS 样式预设（支持多套自定义方案）；可用 basePreset 指定基础预设并覆盖部分字段，支持 isDefault 设默认/清除默认；拒绝覆写内置预设与重名方案，所有字段严格校验；至少需提供 name、basePreset、isDefault 或样式字段之一。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "可选；自定义预设 ID（ASCII [A-Za-z0-9_-]，1..=64 字符）。提供时匹配已有自定义预设（忽略大小写）原位更新，或将新建此 ID；省略且同时省略 name 时沿用旧版 custom 槽位；省略但提供 name 时自动生成唯一 ID；拒绝内置预设 ID/名称"
                    },
                    "name": {
                        "type": "string",
                        "description": "可选；自定义展示名（去首尾空白后 1..=64 个字符；更新时省略保留原名称，创建且 id=custom 时默认「自定义」，其他新建省略时使用 id）；拒绝内置预设名称"
                    },
                    "basePreset": {
                        "type": "string",
                        "description": "可选；作为样式基底的内置或自定义预设 ID/名称，新建设省略时使用内置 default，更新时省略沿用当前方案样式；未知预设将被拒绝"
                    },
                    "isDefault": {
                        "type": "boolean",
                        "description": "可选；true 设为默认，false 在本方案为当前默认时清除默认并回退内置 default，省略保持默认不变"
                    },
                    "primaryMarginV": {
                        "type": ["integer", "null"],
                        "minimum": 0,
                        "maximum": 2000,
                        "description": "显式覆盖中文 Default 样式 MarginV（0..=2000），null 清除覆盖"
                    },
                    "secondaryMarginV": {
                        "type": ["integer", "null"],
                        "minimum": 0,
                        "maximum": 2000,
                        "description": "显式覆盖外语 Secondary 样式 MarginV（0..=2000），null 清除覆盖"
                    },
                    "autoFitLongLine": {
                        "type": ["boolean", "null"],
                        "description": "超长行自动微缩开关，null 清除显式设置"
                    },
                    "bilingualSeparateLayers": {
                        "type": ["boolean", "null"],
                        "description": "双语字幕是否拆分独立图层，null 清除显式设置"
                    },
                    "align": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 9,
                        "description": "ASS 对齐方式（1..=9）"
                    },
                    "marginV": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 2000,
                        "description": "基础垂直边距 MarginV（0..=2000）"
                    },
                    "marginL": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 2000,
                        "description": "左边距 MarginL（0..=2000）"
                    },
                    "marginR": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 2000,
                        "description": "右边距 MarginR（0..=2000）"
                    },
                    "gap": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 2000,
                        "description": "双语拆分主/次样式垂直间距（0..=2000）"
                    },
                    "resX": {
                        "type": "integer",
                        "minimum": 320,
                        "maximum": 7680,
                        "description": "画布宽度 PlayResX（320..=7680）"
                    },
                    "resY": {
                        "type": "integer",
                        "minimum": 320,
                        "maximum": 7680,
                        "description": "画布高度 PlayResY（320..=7680）"
                    },
                    "encoding": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 255,
                        "description": "样式编码（0..=255）"
                    },
                    "zh": {
                        "type": "object",
                        "description": "主样式（中文 Default）字段，可部分覆盖",
                        "properties": ass_line_style_schema_properties(),
                        "additionalProperties": false
                    },
                    "other": {
                        "type": "object",
                        "description": "次要样式（外语 Secondary）字段，可部分覆盖",
                        "properties": ass_line_style_schema_properties(),
                        "additionalProperties": false
                    }
                },
                "anyOf": [
                    { "required": ["name"] },
                    { "required": ["basePreset"] },
                    { "required": ["isDefault"] },
                    { "required": ["align"] },
                    { "required": ["marginV"] },
                    { "required": ["primaryMarginV"] },
                    { "required": ["secondaryMarginV"] },
                    { "required": ["marginL"] },
                    { "required": ["marginR"] },
                    { "required": ["gap"] },
                    { "required": ["resX"] },
                    { "required": ["resY"] },
                    { "required": ["encoding"] },
                    { "required": ["autoFitLongLine"] },
                    { "required": ["bilingualSeparateLayers"] },
                    {
                        "required": ["zh"],
                        "properties": {
                            "zh": { "minProperties": 1 }
                        }
                    },
                    {
                        "required": ["other"],
                        "properties": {
                            "other": { "minProperties": 1 }
                        }
                    }
                ],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::NON_DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_delete_style_preset",
            description: "按 ID 删除指定自定义 ASS 样式预设；仅允许删除 builtIn=false 的方案，拒绝内置预设与不存在的 ID；若删除的是当前默认方案则自动回退内置默认预设。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "要删除的自定义样式预设 ID（忽略 ASCII 大小写）"
                    }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_validate_timeline",
            description: "严格校验 SRT 时间轴（空块、错乱索引、时间码、重叠等），返回结构化问题列表；支持内联 srt 或白名单 filePath。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要校验的 SRT 字幕文本"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与内联 srt 二选一）"
                    }
                }
            }),
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_adjust_timeline",
            description: "按毫秒偏移与源/目标帧率换算调整 SRT 时间轴；支持内联 srt 或白名单 filePath。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要调整时间轴的 SRT 字幕文本"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与内联 srt 二选一）"
                    },
                    "offsetMs": {
                        "type": "integer",
                        "description": "时间轴整体平移毫秒数（默认 0，可为负）"
                    },
                    "sourceFps": {
                        "type": "string",
                        "description": "源帧率（如 23.976、25、30000/1001，可选）"
                    },
                    "targetFps": {
                        "type": "string",
                        "description": "目标帧率（如 23.976、25、30000/1001，可选）"
                    },
                    "negativePolicy": {
                        "type": "string",
                        "enum": ["clamp_to_zero", "drop_cue", "error"],
                        "description": "负时间戳处理策略（默认 clamp_to_zero）"
                    }
                }
            }),
            annotations: McpToolAnnotations::NON_DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_derive_bilingual",
            description: "从双语 SRT、原文+译文 SRT 或 AI 翻译/审阅结果派生多个字幕版本并受控导出，支持逐文件部分失败报告。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bilingualSrt": {
                        "type": "string",
                        "description": "双语 SRT 文本（与 filePath、originalSrt+translatedSrt、aiJobId 四选一）"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的双语 SRT 文件路径"
                    },
                    "originalSrt": {
                        "type": "string",
                        "description": "原文 SRT（需与 translatedSrt 成对提供）"
                    },
                    "translatedSrt": {
                        "type": "string",
                        "description": "译文 SRT（需与 originalSrt 成对提供）"
                    },
                    "aiJobId": {
                        "type": "string",
                        "description": "已完成的 AI 任务 ID（需 ai_tools 权限）"
                    },
                    "variants": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string", "description": "版本 ID（用于输出文件名后缀；省略时自动生成）"},
                                "fileName": {
                                    "type": "string",
                                    "description": "可选导出文件名（需与 format 扩展名一致，不含路径分隔符）"
                                },
                                "format": {"type": "string", "enum": ["srt", "ass"]},
                                "mode": {
                                    "type": "string",
                                    "enum": ["target_only", "original_only", "bilingual"],
                                    "description": "输出语言模式，默认 bilingual"
                                },
                                "contentMode": {
                                    "type": "string",
                                    "enum": ["target_only", "original_only", "bilingual"],
                                    "description": "输出语言模式别名（等同 mode）"
                                },
                                "bilingualOrder": {
                                    "type": "string",
                                    "enum": ["target_first", "original_first"],
                                    "description": "双语行顺序，默认 target_first"
                                },
                                "stripChinesePunctuation": {"type": "boolean"},
                                "normalizePunctuation": {"type": "boolean"},
                                "stripFillerWords": {"type": "boolean"},
                                "cleanup": {
                                    "type": "object",
                                    "description": "字幕清理规则",
                                    "properties": {
                                        "stripHtmlTags": {"type": "boolean"},
                                        "stripAssTags": {"type": "boolean"},
                                        "collapseLines": {"type": "boolean"}
                                    },
                                    "additionalProperties": false
                                },
                                "zhPunctuation": {
                                    "type": "object",
                                    "description": "中文标点规则",
                                    "properties": {
                                        "mode": {
                                            "type": "string",
                                            "enum": ["keep_all", "keepAll", "strip_all", "stripAll", "keep_only", "keepOnly"]
                                        },
                                        "keepChars": {"type": "string"}
                                    },
                                    "additionalProperties": false
                                },
                                "enPunctuation": {
                                    "type": "object",
                                    "description": "英文标点规则",
                                    "properties": {
                                        "mode": {
                                            "type": "string",
                                            "enum": ["keep_all", "keepAll", "strip_all", "stripAll", "keep_only", "keepOnly"]
                                        },
                                        "keepChars": {"type": "string"},
                                        "preserveContractionApostrophe": {"type": "boolean"},
                                        "replaceSeparatorsWithSpace": {"type": "boolean"}
                                    },
                                    "additionalProperties": false
                                },
                                "stylePreset": {
                                    "type": "string",
                                    "description": "ASS 样式预设 ID、展示名或 custom（custom 表示基于默认选项）"
                                },
                                "assOptions": {
                                    "type": "object",
                                    "description": "ASS 转换选项补丁（覆盖 stylePreset 字段）",
                                    "properties": srt_to_ass_options_schema_properties(),
                                    "additionalProperties": false
                                }
                            },
                            "additionalProperties": false
                        },
                        "description": "可选派生版本配置；省略时默认输出纯中文带标点 .srt 与中英双语中文去标点 .ass"
                    },
                    "outputDir": {
                        "type": "string",
                        "description": "可选白名单内导出目录（默认 <dataDir>/exports/）"
                    },
                    "baseFileName": {
                        "type": "string",
                        "description": "可选输出基名（默认取 filePath 文件名主体或 subtitles）"
                    },
                    "overwrite": {
                        "type": "boolean",
                        "description": "目标文件已存在时是否允许覆盖（默认 false）"
                    }
                }
            }),
            annotations: McpToolAnnotations::DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_video_probe",
            description: "探测白名单内视频文件的宽高、帧率、时长与编码信息（只读，需 file_access）。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的视频文件路径"
                    }
                },
                "required": ["filePath"],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_export_file",
            description: "统一原子导出 .srt/.ass/.sup：支持内联 content+format、AI 任务产物变体或 PGS 任务 .sup，可导出到托管 exports 或白名单 outputDir。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "content": {
                        "type": "string",
                        "description": "内联字幕文本（需同时提供 format）"
                    },
                    "format": {
                        "type": "string",
                        "enum": ["srt", "ass"],
                        "description": "内联字幕格式"
                    },
                    "aiJobId": {
                        "type": "string",
                        "description": "AI 任务 ID（需 ai_tools 权限，并配合 variant）"
                    },
                    "variant": {
                        "type": "string",
                        "enum": ["primary", "bilingual", "target_only", "reviewed"],
                        "description": "AI 产物变体"
                    },
                    "pgsJobId": {
                        "type": "string",
                        "description": "已完成 PGS 渲染任务 ID（导出 .sup）"
                    },
                    "fileName": {
                        "type": "string",
                        "description": "导出文件名（不含路径分隔符）"
                    },
                    "outputDir": {
                        "type": "string",
                        "description": "可选白名单内导出目录（默认 <dataDir>/exports/）"
                    },
                    "overwrite": {
                        "type": "boolean",
                        "description": "目标文件已存在时是否允许覆盖（默认 false）"
                    }
                },
                "required": ["fileName"],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_ai_list_profiles",
            description: "列出脱敏后的 AI 模型方案（绝不含 API Key/API URL）、翻译提示词预设元数据与术语表元数据（只读）。",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_ai_create_review_job",
            description: "创建 AI 字幕审阅任务并入队，返回脱敏任务快照；支持内联 srt 或白名单 filePath（需 ai_tools，filePath 额外需 file_access）。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要 AI 审阅的 SRT 字幕文本（与 filePath 二选一）"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与 srt 二选一，需 ai_tools + file_access）"
                    },
                    "profile": {
                        "type": "string",
                        "description": "可选模型方案 ID 或名称：支持 \"cleaner\" / \"清理页 AI 审阅\" 使用清理页独立配置，或任意已配置的翻译方案 ID/名称；未找到时返回错误，不会回退到清理页配置"
                    },
                    "language": {
                        "type": "string",
                        "description": "字幕语言（可选，默认 English）"
                    },
                    "allCapsToNormal": {
                        "type": "boolean",
                        "description": "是否将全大写字幕转为常规大小写（默认 false）"
                    },
                    "customRules": {
                        "type": "string",
                        "description": "可选自定义审阅规则"
                    },
                    "batchSize": {
                        "type": "integer",
                        "description": "每批字幕条数（可选）"
                    },
                    "concurrency": {
                        "type": "integer",
                        "description": "并发批次数（可选）"
                    },
                    "idempotencyKey": {
                        "type": "string",
                        "description": "可选幂等键；相同参数重复提交返回同一任务"
                    }
                }
            }),
            annotations: McpToolAnnotations::NON_DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_ai_create_translate_job",
            description: "创建 AI 字幕翻译任务并入队，返回脱敏任务快照；支持内联 srt 或白名单 filePath（需 ai_tools，filePath 额外需 file_access）。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "srt": {
                        "type": "string",
                        "description": "需要 AI 翻译的 SRT 字幕文本（与 filePath 二选一）"
                    },
                    "filePath": {
                        "type": "string",
                        "description": "白名单目录下的 .srt/.ass 文件路径（与 srt 二选一，需 ai_tools + file_access）"
                    },
                    "profile": {
                        "type": "string",
                        "description": "可选翻译模型方案 ID 或名称"
                    },
                    "promptPreset": {
                        "type": "string",
                        "description": "可选翻译提示词预设 ID 或名称"
                    },
                    "customStylePrompt": {
                        "type": "string",
                        "description": "可选自定义翻译风格提示词"
                    },
                    "glossaryName": {
                        "type": "string",
                        "description": "可选术语表 ID 或名称"
                    },
                    "inlineGlossary": {
                        "type": "string",
                        "description": "可选内联术语表文本"
                    },
                    "targetLanguage": {
                        "type": "string",
                        "description": "目标语言（可选，默认简体中文）"
                    },
                    "outputMode": {
                        "type": "string",
                        "enum": ["bilingual", "target_only", "both"],
                        "description": "翻译输出模式（默认 bilingual）"
                    },
                    "bilingualOrder": {
                        "type": "string",
                        "enum": ["target_first", "original_first"],
                        "description": "双语顺序（默认 target_first）"
                    },
                    "stripChinesePunctuation": {
                        "type": "boolean",
                        "description": "是否去除中文译文标点（默认 true）"
                    },
                    "stripFillerWords": {
                        "type": "boolean",
                        "description": "是否按提示词清理语气词（默认 false）"
                    },
                    "batchSize": {
                        "type": "integer",
                        "description": "每批字幕条数（可选）"
                    },
                    "concurrency": {
                        "type": "integer",
                        "description": "并发批次数（可选）"
                    },
                    "contextLines": {
                        "type": "integer",
                        "description": "批前上下文条数（可选）"
                    },
                    "contextAfterLines": {
                        "type": "integer",
                        "description": "批后上下文条数（可选）"
                    },
                    "idempotencyKey": {
                        "type": "string",
                        "description": "可选幂等键；相同参数重复提交返回同一任务"
                    }
                }
            }),
            annotations: McpToolAnnotations::NON_DESTRUCTIVE_WRITE,
        },
        McpToolInfo {
            name: "subtitle_ai_get_job",
            description: "按任务 ID 查询 AI 审阅/翻译任务状态与脱敏快照（只读）。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "jobId": {
                        "type": "string",
                        "description": "AI 任务 ID"
                    }
                },
                "required": ["jobId"],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_ai_get_job_result",
            description: "读取 AI 审阅/翻译任务产物（需 ai_tools）；支持选择变体、按 cueOffset/cueLimit 分页返回字幕 cues，单次内联 JSON 上限 8 MiB。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "jobId": {
                        "type": "string",
                        "description": "已完成的 AI 任务 ID"
                    },
                    "variant": {
                        "type": "string",
                        "enum": ["all", "primary", "bilingual", "target_only", "reviewed"],
                        "description": "产物变体（可选，默认 all）"
                    },
                    "includeCues": {
                        "type": "boolean",
                        "description": "是否返回逐条翻译字幕 cues（默认 false）"
                    },
                    "cueOffset": {
                        "type": "integer",
                        "description": "cues 分页起始偏移（默认 0）"
                    },
                    "cueLimit": {
                        "type": "integer",
                        "description": "cues 分页条数上限（可选，省略返回剩余全部）"
                    }
                },
                "required": ["jobId"],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::READ_ONLY,
        },
        McpToolInfo {
            name: "subtitle_ai_cancel_job",
            description: "按任务 ID 取消 AI 审阅/翻译任务（local_process 或 ai_tools 任一权限即可）；返回取消状态与脱敏快照。",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "jobId": {
                        "type": "string",
                        "description": "AI 任务 ID"
                    }
                },
                "required": ["jobId"],
                "additionalProperties": false
            }),
            annotations: McpToolAnnotations::DESTRUCTIVE_WRITE,
        },
    ]
}

/// 返回工具的 4 档授权需求；未知工具返回 `None`。
pub fn tool_authorization_requirements(name: &str) -> Option<AuthorizationRequirements> {
    match name {
        "subtitle_app_info"
        | "subtitle_list_fonts"
        | "subtitle_pgs_capabilities"
        | "subtitle_pgs_check_fonts"
        | "subtitle_pgs_get_job"
        | "subtitle_list_style_presets"
        | "subtitle_validate_timeline"
        | "subtitle_ai_list_profiles"
        | "subtitle_ai_get_job" => Some(AuthorizationRequirements::read_info()),
        "subtitle_ai_create_review_job"
        | "subtitle_ai_create_translate_job"
        | "subtitle_ai_get_job_result" => Some(requirements_with_ai_tools()),
        "subtitle_ai_cancel_job" => Some(AuthorizationRequirements::local_process_or_ai_tools()),
        "subtitle_video_probe" => Some(AuthorizationRequirements {
            base_tier: McpPermissionTier::ReadInfo,
            alternate_base_tier: None,
            requires_file_access: true,
            requires_output_dir: false,
        }),
        "subtitle_clean_srt"
        | "subtitle_srt_to_ass"
        | "subtitle_pgs_normalize_ass"
        | "subtitle_pgs_create_job"
        | "subtitle_pgs_cancel_job"
        | "subtitle_pgs_save_job_sup"
        | "subtitle_adjust_timeline"
        | "subtitle_derive_bilingual"
        | "subtitle_export_file"
        | "subtitle_save_style_preset"
        | "subtitle_delete_style_preset" => Some(AuthorizationRequirements::local_process()),
        _ => None,
    }
}

/// 兼容旧调用方的二值权限视图；未知工具返回 `None`。
pub fn tool_required_access(name: &str) -> Option<McpAccessMode> {
    tool_authorization_requirements(name).map(|requirements| match requirements.base_tier {
        McpPermissionTier::ReadInfo => McpAccessMode::ReadOnly,
        _ => McpAccessMode::ReadWrite,
    })
}

/// 供状态 DTO/设置页展示的工具目录（含访问级别与 4 档权限层级）。
pub fn tool_catalog_items() -> Vec<McpToolCatalogItem> {
    tool_infos()
        .into_iter()
        .map(|tool| {
            let requirements = tool_authorization_requirements(tool.name)
                .unwrap_or_else(AuthorizationRequirements::read_info);
            McpToolCatalogItem {
                name: tool.name.to_string(),
                description: tool.description.to_string(),
                access: tool_required_access(tool.name).unwrap_or(McpAccessMode::ReadOnly),
                tier: requirements.base_tier,
            }
        })
        .collect()
}

fn permission_denied_message(
    name: &str,
    requirements: &AuthorizationRequirements,
    policy: &McpPolicySnapshot,
) -> String {
    let base_ok = policy
        .permissions
        .tier_enabled(requirements.base_tier);
    let alternate_ok = requirements
        .alternate_base_tier
        .is_some_and(|tier| policy.permissions.tier_enabled(tier));
    if !base_ok && !alternate_ok {
        if let Some(alternate) = requirements.alternate_base_tier {
            return format!(
                "MCP 权限不足：工具 {name} 需要 `{}`（{}）或 `{}`（{}）任一权限，当前策略已禁用对应档位（只读模式仅允许 `read_info` 工具）",
                requirements.base_tier.as_str(),
                requirements.base_tier.label(),
                alternate.as_str(),
                alternate.label(),
            );
        }
        return format!(
            "MCP 权限不足：工具 {name} 需要 `{}`（{}）权限，当前策略已禁用 `{}`（{}）档位（只读模式仅允许 `read_info` 工具）",
            requirements.base_tier.as_str(),
            requirements.base_tier.label(),
            requirements.base_tier.as_str(),
            requirements.base_tier.label(),
        );
    }
    let missing_tier = if requirements.requires_file_access
        && !policy.permissions.file_access
    {
        McpPermissionTier::FileAccess
    } else if requirements.requires_output_dir
        && !policy.permissions.file_access
    {
        McpPermissionTier::FileAccess
    } else {
        McpPermissionTier::FileAccess
    };
    format!(
        "MCP 权限不足：工具 {name} 需要 `{}`（{}）权限，当前策略已禁用 `{}`（{}）档位（只读模式仅允许 `read_info` 工具）",
        requirements.base_tier.as_str(),
        requirements.base_tier.label(),
        missing_tier.as_str(),
        missing_tier.label(),
    )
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
    /// 结构化工具错误：`text` 字段仍是合法 JSON，同时外层 `result.isError` 为 `true`。
    ErrorJson(Value),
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
                DispatchOutcome::Tool(ToolOutcome::ErrorJson(val)) => {
                    writer.write_all(br#"{"content":[{"type":"text","text":""#)?;
                    {
                        let mut esc = JsonEscapingWriter { inner: writer };
                        serde_json::to_writer(&mut esc, val).map_err(serde_error_to_io)?;
                    }
                    writer.write_all(br#""}],"isError":true}"#)?;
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
                .saturating_add(request_arg_string_len(args, "outputDir"))
                .saturating_add(snapshot_bytes)
                .saturating_add(data_dir_source)
                .saturating_add(WRITE_TOOL_STRUCTURAL_RESERVE)
        }
        "subtitle_derive_bilingual" => {
            let variant_count = args
                .and_then(|args| args.get("variants"))
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(2)
                .max(1);
            let data_dir_source = ctx.paths.data_dir.to_string_lossy().len();
            let output_dir_len = request_arg_string_len(args, "outputDir");
            let per_variant = data_dir_source
                .saturating_add(output_dir_len)
                .saturating_add(MAX_EXPORT_FILE_NAME_BYTES + 4)
                .saturating_add(1024);
            request_arg_string_len(args, "baseFileName")
                .saturating_add(output_dir_len)
                .saturating_add(variant_count.saturating_mul(per_variant))
                .saturating_add(WRITE_TOOL_STRUCTURAL_RESERVE)
        }
        "subtitle_export_file" => {
            let data_dir_source = ctx.paths.data_dir.to_string_lossy().len();
            request_arg_string_len(args, "fileName")
                .max(request_arg_string_len(args, "outputDir"))
                .saturating_add(data_dir_source)
                .saturating_add(MAX_EXPORT_FILE_NAME_BYTES + 4)
                .saturating_add(WRITE_TOOL_STRUCTURAL_RESERVE)
        }
        "subtitle_ai_create_review_job" | "subtitle_ai_create_translate_job" => {
            request_arg_string_len(args, "profile")
                .saturating_add(WRITE_TOOL_STRUCTURAL_RESERVE)
        }
        "subtitle_ai_cancel_job" => {
            let job_id = args
                .and_then(|args| args.get("jobId"))
                .and_then(Value::as_str);
            let snapshot_bytes = job_id
                .and_then(|id| ctx.ai_jobs.get_job(id))
                .and_then(|snapshot| serde_json::to_vec(&snapshot).ok())
                .map(|bytes| bytes.len())
                .unwrap_or(0);
            job_id
                .map_or(0, str::len)
                .saturating_add(snapshot_bytes)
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

const PRESET_COMMIT_PENDING: u8 = 0;
const PRESET_COMMIT_COMMITTED: u8 = 1;
const PRESET_COMMIT_ABORTED: u8 = 2;

async fn run_blocking_core<T, F>(
    control: &DispatchControl,
    commit_phase: Option<&Arc<AtomicU8>>,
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
    let abort_reason = tokio::select! {
        biased;
        res = &mut handle => {
            return res.map_err(|_| control.classify_abort(AbortReason::Cancelled));
        }
        _ = cancel_token.cancelled() => {
            control.cancel.cancel();
            control.classify_cancel()
        }
        _ = tokio::time::sleep_until(control.deadline) => {
            control.cancel.cancel();
            AbortReason::Timeout
        }
    };
    if let Some(phase) = commit_phase {
        // 无锁 CAS 线性化判定：成功抢先将 PENDING -> ABORTED 则立即中止返回
        // （不依赖 blocking threadpool 或锁，max_blocking_threads(1) 下也不会卡死）；
        // 若发布端已抢先完成 PENDING -> COMMITTED，则等待不可逆提交结束并返回真实结果。
        if phase
            .compare_exchange(
                PRESET_COMMIT_PENDING,
                PRESET_COMMIT_ABORTED,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_err()
        {
            return handle
                .await
                .map_err(|_| control.classify_abort(AbortReason::Cancelled));
        }
    }
    Err(abort_reason)
}

async fn run_blocking_with_control<T, F>(
    control: &DispatchControl,
    work: F,
) -> Result<T, AbortReason>
where
    T: Send + 'static,
    F: FnOnce(CancelToken, StdInstant) -> T + Send + 'static,
{
    run_blocking_core(control, None, work).await
}

async fn run_blocking_authorized_commit<T, F>(
    control: &DispatchControl,
    commit_phase: Arc<AtomicU8>,
    work: F,
) -> Result<T, AbortReason>
where
    T: Send + 'static,
    F: FnOnce(CancelToken, StdInstant) -> T + Send + 'static,
{
    run_blocking_core(control, Some(&commit_phase), work).await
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
            if control.fixed_policy.permissions.local_process && is_write_tool_call(&value) {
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
        if control.fixed_policy.permissions.local_process {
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

    let Some(requirements) = tool_authorization_requirements(name) else {
        return Ok(Err(RpcError::invalid_params(format!("未知工具：{name}"))));
    };
    let policy = control.current_policy();
    if !policy.satisfies(&requirements) {
        return Ok(Ok(ToolOutcome::Error(permission_denied_message(
            name,
            &requirements,
            &policy,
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
        "subtitle_srt_to_ass" => tool_srt_to_ass(ctx, &arguments, control).await,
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
        "subtitle_list_style_presets" => {
            if let Err(err) = ensure_no_arguments(name, &arguments) {
                return Ok(Err(err));
            }
            tool_list_style_presets(ctx, control).await
        }
        "subtitle_save_style_preset" => {
            tool_save_style_preset(ctx, &arguments, control).await
        }
        "subtitle_delete_style_preset" => {
            tool_delete_style_preset(ctx, &arguments, control).await
        }
        "subtitle_validate_timeline" => tool_validate_timeline(ctx, &arguments, control).await,
        "subtitle_adjust_timeline" => tool_adjust_timeline(ctx, &arguments, control).await,
        "subtitle_derive_bilingual" => tool_derive_bilingual(ctx, &arguments, control).await,
        "subtitle_video_probe" => tool_video_probe(ctx, &arguments, control).await,
        "subtitle_export_file" => tool_export_file(ctx, &arguments, control).await,
        "subtitle_ai_list_profiles" => {
            if let Err(err) = ensure_no_arguments(name, &arguments) {
                return Ok(Err(err));
            }
            tool_ai_list_profiles(ctx, control).await
        }
        "subtitle_ai_create_review_job" => {
            tool_ai_create_review_job(ctx, &arguments, control).await
        }
        "subtitle_ai_create_translate_job" => {
            tool_ai_create_translate_job(ctx, &arguments, control).await
        }
        "subtitle_ai_get_job" => Ok(tool_ai_get_job(ctx, &arguments)),
        "subtitle_ai_get_job_result" => Ok(tool_ai_get_job_result(ctx, &arguments)),
        "subtitle_ai_cancel_job" => tool_ai_cancel_job(ctx, &arguments, control),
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
    Ok(optional_bool_opt_arg(args, name)?.unwrap_or(false))
}

fn optional_bool_opt_arg(args: &Value, name: &str) -> Result<Option<bool>, RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    match obj.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(RpcError::invalid_params(format!(
            "参数 {name} 必须是布尔值"
        ))),
    }
}

fn optional_usize_arg(args: &Value, name: &str) -> Result<Option<usize>, RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    match obj.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => {
            let Some(value) = number.as_u64() else {
                return Err(RpcError::invalid_params(format!(
                    "参数 {name} 必须是非负整数"
                )));
            };
            let value = usize::try_from(value).map_err(|_| {
                RpcError::invalid_params(format!("参数 {name} 超出范围"))
            })?;
            Ok(Some(value))
        }
        Some(_) => Err(RpcError::invalid_params(format!(
            "参数 {name} 必须是非负整数"
        ))),
    }
}

fn reject_unknown_args(args: &Value, allowed: &[&str]) -> Result<(), RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(RpcError::invalid_params(format!("未知参数：{key}")));
        }
    }
    Ok(())
}

fn display_path(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

fn app_info(ctx: &McpContext) -> Value {
    let fonts_snapshot = ctx.paths.custom_fonts_dir_snapshot();
    json!({
        "productName": "字幕大师",
        "version": ctx.app_version,
        "appVersion": ctx.app_version,
        "portable": ctx.paths.portable,
        "dataDir": display_path(&ctx.paths.data_dir),
        "customFontsDir": display_path_without_verbatim(&fonts_snapshot.effective_dir),
        "customFontsDirs": fonts_snapshot
            .scan_dirs
            .iter()
            .map(|path| display_path_without_verbatim(path))
            .collect::<Vec<_>>(),
        "defaultCustomFontsDir": display_path_without_verbatim(&fonts_snapshot.default_dir),
        "customFontsDirOverridden": fonts_snapshot.overridden,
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

enum ResolvedInputError {
    Rpc(RpcError),
    Tool(ToolOutcome),
}

fn requirements_with_file_access(base_tier: McpPermissionTier) -> AuthorizationRequirements {
    AuthorizationRequirements {
        base_tier,
        alternate_base_tier: None,
        requires_file_access: true,
        requires_output_dir: false,
    }
}

fn requirements_with_output_dir(base_tier: McpPermissionTier) -> AuthorizationRequirements {
    AuthorizationRequirements {
        base_tier,
        alternate_base_tier: None,
        requires_file_access: true,
        requires_output_dir: true,
    }
}

fn requirements_with_ai_tools() -> AuthorizationRequirements {
    AuthorizationRequirements {
        base_tier: McpPermissionTier::AiTools,
        alternate_base_tier: None,
        requires_file_access: false,
        requires_output_dir: false,
    }
}

fn check_dynamic_permission(
    tool_name: &str,
    requirements: AuthorizationRequirements,
    control: &DispatchControl,
) -> Result<McpPolicySnapshot, ToolOutcome> {
    let policy = control.current_policy();
    if !policy.satisfies(&requirements) {
        return Err(ToolOutcome::Error(permission_denied_message(
            tool_name,
            &requirements,
            &policy,
        )));
    }
    Ok(policy)
}

async fn read_subtitle_file_with_policy(
    tool_name: &str,
    raw_path: String,
    base_tier: McpPermissionTier,
    control: &DispatchControl,
) -> Result<Result<String, ResolvedInputError>, AbortReason> {
    let requirements = requirements_with_file_access(base_tier);
    let policy = match check_dynamic_permission(tool_name, requirements, control) {
        Ok(policy) => policy,
        Err(outcome) => return Ok(Err(ResolvedInputError::Tool(outcome))),
    };
    let path = PathBuf::from(raw_path);
    let result = run_blocking_with_control(control, move |token, deadline| -> Result<Result<String, String>, AbortReason> {
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        Ok(fs_policy::read_whitelisted_subtitle_text(&policy, &path)
            .map(|file| file.content)
            .map_err(|error| format!("读取字幕文件失败：{error}")))
    })
    .await?;
    match result {
        Ok(Ok(text)) => Ok(Ok(text)),
        Ok(Err(message)) => Ok(Err(ResolvedInputError::Tool(ToolOutcome::Error(message)))),
        Err(reason) => Err(reason),
    }
}

async fn resolve_inline_or_file_subtitle_input(
    tool_name: &str,
    inline: Option<String>,
    file_path: Option<String>,
    base_tier: McpPermissionTier,
    control: &DispatchControl,
) -> Result<Result<String, ResolvedInputError>, AbortReason> {
    match (inline, file_path) {
        (Some(_), Some(_)) => Ok(Err(ResolvedInputError::Rpc(RpcError::invalid_params(
            "参数冲突：内联字幕文本与 filePath 只能提供一个",
        )))),
        (None, None) => Ok(Err(ResolvedInputError::Rpc(RpcError::invalid_params(
            "缺少字幕输入：必须提供内联字幕文本或 filePath",
        )))),
        (Some(text), None) => Ok(Ok(text)),
        (None, Some(path)) => {
            read_subtitle_file_with_policy(tool_name, path, base_tier, control).await
        }
    }
}

fn merge_srt_to_ass_options(
    base: SrtToAssOptions,
    options: Option<&Value>,
) -> Result<SrtToAssOptions, RpcError> {
    let Some(value) = options else {
        return Ok(base);
    };
    if value.is_null() {
        return Ok(base);
    }
    let Some(overrides) = value.as_object() else {
        return Err(RpcError::invalid_params("options 参数必须是对象"));
    };
    let mut merged = match serde_json::to_value(&base) {
        Ok(Value::Object(map)) => map,
        Ok(_) => return Err(RpcError::internal("序列化 SRT→ASS 选项失败")),
        Err(error) => {
            return Err(RpcError::internal(format!(
                "序列化 SRT→ASS 选项失败：{error}"
            )))
        }
    };
    for (key, value) in overrides {
        if !merged.contains_key(key) {
            return Err(RpcError::invalid_params(format!(
                "options 参数包含未知字段：{key}"
            )));
        }
        merged.insert(key.clone(), value.clone());
    }
    serde_json::from_value::<SrtToAssOptions>(Value::Object(merged))
        .map_err(|error| RpcError::invalid_params(format!("options 参数无效：{error}")))
}

async fn tool_clean_srt(
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let inline_srt = match optional_string_arg(args, &["srt", "input", "text", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_path = match optional_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let srt = match resolve_inline_or_file_subtitle_input(
        "subtitle_clean_srt",
        inline_srt,
        file_path,
        McpPermissionTier::LocalProcess,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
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
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let inline_srt = match optional_string_arg(args, &["srt", "input", "text", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_path = match optional_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let preset_name = match optional_string_arg(args, &["preset"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let srt = match resolve_inline_or_file_subtitle_input(
        "subtitle_srt_to_ass",
        inline_srt,
        file_path,
        McpPermissionTier::LocalProcess,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
    };
    let base_options = match preset_name {
        Some(name) => {
            let presets = Arc::clone(&ctx.presets);
            let lookup_name = name.clone();
            let lookup = run_blocking_with_control(control, move |_token, _deadline| {
                presets.find_style_preset(&lookup_name)
            })
            .await?;
            match lookup {
                Ok(Some(preset)) => preset.to_srt_to_ass_options(),
                Ok(None) if name.trim().eq_ignore_ascii_case("custom") => {
                    SrtToAssOptions::default()
                }
                Ok(None) => {
                    return Ok(Ok(ToolOutcome::Error(format!(
                        "未知样式预设：{name}"
                    ))))
                }
                Err(error) => {
                    return Ok(Ok(ToolOutcome::Error(format!(
                        "读取样式预设失败：{error}"
                    ))))
                }
            }
        }
        None => SrtToAssOptions::default(),
    };
    let options = match merge_srt_to_ass_options(base_options, args.get("options")) {
        Ok(options) => options,
        Err(err) => return Ok(Err(err)),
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
    let inline_ass = match optional_string_arg(args, &["assContent", "ass", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_path = match optional_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let ass_raw = match resolve_inline_or_file_subtitle_input(
        "subtitle_pgs_create_job",
        inline_ass,
        file_path,
        McpPermissionTier::LocalProcess,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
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
    if let Err(reject) = control.try_admit_side_effect(AuthorizationRequirements::local_process(), None) {
        return Err(side_effect_reject_to_abort(reject));
    }
    let (created, cleanup_dirs) = control
        .execute_authorized_commit(AuthorizationRequirements::local_process(), || {
            ctx.pgs.create_job_deferred_cleanup(input)
        })
        .map_err(side_effect_reject_to_abort)?;
    // 仅在内存状态变更成功并释放闸门锁后，才执行可能阻塞的过期目录清理。
    for dir in cleanup_dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
    match created {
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
    if let Err(reject) = control.try_admit_side_effect(AuthorizationRequirements::local_process(), None) {
        return Err(side_effect_reject_to_abort(reject));
    }
    let (cancelled, cleanup_dirs) = control
        .execute_authorized_commit(AuthorizationRequirements::local_process(), || {
            ctx.pgs.cancel_job_deferred_cleanup(&id)
        })
        .map_err(side_effect_reject_to_abort)?;
    // 仅在内存状态变更成功并释放闸门锁后，才执行可能阻塞的临时目录清理（含被淘汰历史终态目录）。
    for dir in cleanup_dirs {
        #[cfg(test)]
        if let Some(hook) = &control.before_cancel_cleanup_hook {
            hook(&dir);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
    let outcome = match cancelled {
        PgsCancelResult::Ok(snapshot) => to_json(snapshot).map(ToolOutcome::SuccessJson),
        PgsCancelResult::Terminal(_) => Ok(ToolOutcome::Error("任务已结束，无法取消".to_string())),
        PgsCancelResult::NotFound => Ok(ToolOutcome::Error("任务不存在或已过期".to_string())),
    };
    Ok(outcome)
}

const COMMIT_REJECT_UNAUTHORIZED: &str = "__mcp_commit_unauthorized__";
const COMMIT_REJECT_CANCELLED: &str = "__mcp_commit_cancelled__";
const COMMIT_REJECT_TIMEOUT: &str = "__mcp_commit_timeout__";

#[derive(Debug)]
enum ControlledExportError {
    Unauthorized,
    Cancelled,
    Timeout,
    Failed(String),
}

fn side_effect_reject_to_controlled_export_error(
    reject: SideEffectReject,
) -> ControlledExportError {
    match reject {
        SideEffectReject::Unauthorized => ControlledExportError::Unauthorized,
        SideEffectReject::Cancelled => ControlledExportError::Cancelled,
        SideEffectReject::Timeout => ControlledExportError::Timeout,
        SideEffectReject::Commit(message) => ControlledExportError::Failed(message),
    }
}

fn map_fs_policy_export_error(error: fs_policy::FsPolicyError) -> ControlledExportError {
    match error {
        fs_policy::FsPolicyError::CommitRejected(reason) => match reason.as_str() {
            COMMIT_REJECT_UNAUTHORIZED => ControlledExportError::Unauthorized,
            COMMIT_REJECT_CANCELLED => ControlledExportError::Cancelled,
            COMMIT_REJECT_TIMEOUT => ControlledExportError::Timeout,
            _ => ControlledExportError::Failed(reason),
        },
        fs_policy::FsPolicyError::PermissionDenied => ControlledExportError::Unauthorized,
        other => ControlledExportError::Failed(other.to_string()),
    }
}

fn export_error_to_handler(
    error: ControlledExportError,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    match error {
        ControlledExportError::Unauthorized => Err(AbortReason::Unauthorized),
        ControlledExportError::Cancelled => Err(AbortReason::Cancelled),
        ControlledExportError::Timeout => Err(AbortReason::Timeout),
        ControlledExportError::Failed(message) => Ok(Ok(ToolOutcome::Error(message))),
    }
}

type PublishedExportCallback = Box<dyn FnOnce(String, String, u64) + Send>;

#[allow(clippy::too_many_arguments)]
fn write_export_target_controlled(
    control: &DispatchControl,
    policy: &McpPolicySnapshot,
    data_dir: &Path,
    output_dir: Option<&Path>,
    file_name: &str,
    bytes: &[u8],
    overwrite: bool,
    allowed_extensions: &[&str],
    default_ext: &str,
    requirements: AuthorizationRequirements,
    on_published: Option<PublishedExportCallback>,
) -> Result<Value, ControlledExportError> {
    if let Err(reject) = control.try_admit_side_effect(requirements, None) {
        return Err(side_effect_reject_to_controlled_export_error(reject));
    }
    let target = fs_policy::resolve_export_target(
        policy,
        data_dir,
        output_dir,
        file_name,
        allowed_extensions,
        default_ext,
    )
    .map_err(map_fs_policy_export_error)?;
    let mut on_published = on_published;
    let commit_hook =
        |publish: &dyn Fn() -> Result<(), fs_policy::FsPolicyError>| -> Result<(), fs_policy::FsPolicyError> {
            let commit_result = control.execute_authorized_commit(requirements, || {
                publish()?;
                #[cfg(test)]
                if let Some(hook) = &control.before_publish_receipt_hook {
                    hook(target.target_path());
                }
                // 发布可见后立即在闸门锁内记录 written，避免释放锁到调用方记录之间的竞态窗口。
                if let Some(callback) = on_published.take() {
                    callback(
                        target.target_path().to_string_lossy().into_owned(),
                        target.file_name().to_string(),
                        bytes.len() as u64,
                    );
                }
                Ok(())
            });
            match commit_result {
                Ok(Ok(())) => Ok(()),
                Ok(Err(error)) => Err(error),
                Err(SideEffectReject::Unauthorized) => Err(fs_policy::FsPolicyError::CommitRejected(
                    COMMIT_REJECT_UNAUTHORIZED.to_string(),
                )),
                Err(SideEffectReject::Cancelled) => Err(fs_policy::FsPolicyError::CommitRejected(
                    COMMIT_REJECT_CANCELLED.to_string(),
                )),
                Err(SideEffectReject::Timeout) => Err(fs_policy::FsPolicyError::CommitRejected(
                    COMMIT_REJECT_TIMEOUT.to_string(),
                )),
                Err(SideEffectReject::Commit(message)) => {
                    Err(fs_policy::FsPolicyError::CommitRejected(message))
                }
            }
        };
    fs_policy::write_controlled_export_file(&target, bytes, overwrite, commit_hook)
        .map_err(map_fs_policy_export_error)?;
    #[cfg(test)]
    if let Some(hook) = &control.after_export_publish_hook {
        hook(target.target_path());
    }
    Ok(json!({
        "savedPath": target.target_path().to_string_lossy(),
        "fileName": target.file_name(),
        "sizeBytes": bytes.len() as u64,
        "extension": target.extension(),
    }))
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
        if !matches!(key.as_str(), "id" | "fileName" | "overwrite" | "outputDir") {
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
    let output_dir = match optional_string_arg(args, &["outputDir"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let overwrite = match optional_bool_arg(args, "overwrite") {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };

    if let Some(output_dir_raw) = output_dir {
        let requirements = requirements_with_output_dir(McpPermissionTier::LocalProcess);
        let policy = match check_dynamic_permission(
            "subtitle_pgs_save_job_sup",
            requirements,
            control,
        ) {
            Ok(policy) => policy,
            Err(outcome) => return Ok(Ok(outcome)),
        };
        let ctx_clone = ctx.clone();
        let control_worker = control.clone();
        let output_dir_path = PathBuf::from(output_dir_raw);
        let result = run_blocking_with_control(control, move |_token, _deadline| {
            let (default_file_name, bytes) = match ctx_clone.pgs.read_job_sup(&id) {
                SupReadResult::Ok { file_name, bytes } => (file_name, bytes),
                SupReadResult::NotFound => {
                    return Err(ControlledExportError::Failed(
                        "任务不存在或已过期".to_string(),
                    ))
                }
                SupReadResult::NotReady(_) => {
                    return Err(ControlledExportError::Failed(
                        "任务尚未完成，无法导出 .sup".to_string(),
                    ))
                }
                SupReadResult::Expired(_) => {
                    return Err(ControlledExportError::Failed(
                        "产物文件已过期或被清理，请重新渲染".to_string(),
                    ))
                }
            };
            let raw_name = file_name.unwrap_or(default_file_name);
            write_export_target_controlled(
                &control_worker,
                &policy,
                &ctx_clone.paths.data_dir,
                Some(&output_dir_path),
                &raw_name,
                &bytes,
                overwrite,
                &[".sup"],
                ".sup",
                requirements,
                None,
            )
        })
        .await?;
        return match result {
            Ok(payload) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
            Err(error) => export_error_to_handler(error),
        };
    }

    if let Err(reject) = control.try_admit_side_effect(AuthorizationRequirements::local_process(), None) {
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

/// 列表、保存与删除响应共用的样式预设 JSON 结构，保证各处对同一预设逐字段一致。
fn style_preset_item(
    id: &str,
    name: &str,
    preset: &AssStylePreset,
    built_in: bool,
    is_default: bool,
) -> Result<Value, serde_json::Error> {
    let mut object = match serde_json::to_value(preset)? {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    object.insert("id".to_string(), Value::String(id.to_string()));
    object.insert("name".to_string(), Value::String(name.to_string()));
    object.insert("builtIn".to_string(), Value::Bool(built_in));
    object.insert("isDefault".to_string(), Value::Bool(is_default));
    Ok(Value::Object(object))
}

fn effective_default_style_preset_id(state: &PresetsSyncState) -> String {
    state
        .default_style_preset_id
        .clone()
        .unwrap_or_else(|| "default".to_string())
}

fn find_snapshot_style_preset(
    snapshot: &PresetsSyncState,
    needle: &str,
) -> Option<AssStylePreset> {
    let trimmed = needle.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(preset) = find_ass_style_preset(trimmed) {
        return Some(preset.clone());
    }
    let key = trimmed.to_lowercase();
    let custom_alias_key = "自定义".to_lowercase();
    snapshot
        .custom_style_presets
        .iter()
        .find(|custom| {
            custom.id.to_lowercase() == key
                || custom.name.to_lowercase() == key
                || (custom.id.eq_ignore_ascii_case("custom") && key == custom_alias_key)
        })
        .map(|custom| custom.style.clone())
}

fn is_style_preset_id_available(snapshot: &PresetsSyncState, candidate: &str) -> bool {
    let key = candidate.trim().to_lowercase();
    let builtin_collision = find_ass_style_preset(candidate).is_some()
        || is_builtin_ass_style_preset_id(candidate)
        || is_builtin_ass_style_preset_name(candidate);
    let custom_collision = snapshot.custom_style_presets.iter().any(|preset| {
        preset.id.trim().to_lowercase() == key || preset.name.trim().to_lowercase() == key
    });
    !builtin_collision && !custom_collision
}

fn generate_unique_style_preset_id(snapshot: &PresetsSyncState) -> String {
    for _ in 0..32 {
        let uuid = uuid::Uuid::new_v4().simple().to_string();
        let candidate = format!("preset_{}", &uuid[..8]);
        if is_style_preset_id_available(snapshot, &candidate) {
            return candidate;
        }
    }
    loop {
        let candidate = format!("preset_{}", uuid::Uuid::new_v4().simple());
        if is_style_preset_id_available(snapshot, &candidate) {
            return candidate;
        }
    }
}

async fn tool_list_style_presets(
    ctx: &McpContext,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let presets_store = Arc::clone(&ctx.presets);
    let listed =
        run_blocking_with_control(control, move |_token, _deadline| {
            presets_store.list_style_preset_entries()
        })
        .await?;
    match listed {
        Ok(entries) => {
            let default_preset_id = entries
                .iter()
                .find(|entry| entry.is_default)
                .map(|entry| entry.id.clone())
                .unwrap_or_else(|| "default".to_string());
            let mut presets = Vec::with_capacity(entries.len());
            for entry in entries {
                match style_preset_item(
                    &entry.id,
                    &entry.name,
                    &entry.preset,
                    entry.built_in,
                    entry.is_default,
                ) {
                    Ok(item) => presets.push(item),
                    Err(error) => {
                        return Ok(Err(RpcError::internal(format!(
                            "序列化样式预设失败：{error}"
                        ))))
                    }
                }
            }
            let count = presets.len();
            Ok(to_json(json!({
                "count": count,
                "defaultPresetId": default_preset_id,
                "presets": presets
            }))
            .map(ToolOutcome::SuccessJson))
        }
        Err(error) => Ok(Ok(ToolOutcome::Error(format!(
            "读取样式预设失败：{error}"
        )))),
    }
}

#[derive(Clone, Default)]
struct AssLineStylePatch {
    font: Option<String>,
    font_size: Option<f64>,
    scale_x: Option<f64>,
    color: Option<String>,
    outline_color: Option<String>,
    outline_width: Option<f64>,
    shadow: Option<f64>,
    bold: Option<bool>,
    italic: Option<bool>,
}

impl AssLineStylePatch {
    fn has_any_field(&self) -> bool {
        self.font.is_some()
            || self.font_size.is_some()
            || self.scale_x.is_some()
            || self.color.is_some()
            || self.outline_color.is_some()
            || self.outline_width.is_some()
            || self.shadow.is_some()
            || self.bold.is_some()
            || self.italic.is_some()
    }

    fn apply_to(&self, target: &mut AssLineStyle) {
        if let Some(font) = &self.font {
            target.font = font.clone();
        }
        if let Some(value) = self.font_size {
            target.font_size = value;
        }
        if let Some(value) = self.scale_x {
            target.scale_x = value;
        }
        if let Some(color) = &self.color {
            target.color = color.clone();
        }
        if let Some(color) = &self.outline_color {
            target.outline_color = color.clone();
        }
        if let Some(value) = self.outline_width {
            target.outline_width = value;
        }
        if let Some(value) = self.shadow {
            target.shadow = value;
        }
        if let Some(value) = self.bold {
            target.bold = value;
        }
        if let Some(value) = self.italic {
            target.italic = value;
        }
    }
}

#[derive(Clone, Default)]
struct AssStylePresetPatch {
    align: Option<u8>,
    margin_v: Option<u32>,
    primary_margin_v: Option<Option<u32>>,
    secondary_margin_v: Option<Option<u32>>,
    margin_l: Option<u32>,
    margin_r: Option<u32>,
    gap: Option<u32>,
    res_x: Option<u32>,
    res_y: Option<u32>,
    encoding: Option<u32>,
    auto_fit_long_line: Option<Option<bool>>,
    bilingual_separate_layers: Option<Option<bool>>,
    zh: Option<AssLineStylePatch>,
    other: Option<AssLineStylePatch>,
}

impl AssStylePresetPatch {
    fn has_any_style_field(&self) -> bool {
        self.align.is_some()
            || self.margin_v.is_some()
            || self.primary_margin_v.is_some()
            || self.secondary_margin_v.is_some()
            || self.margin_l.is_some()
            || self.margin_r.is_some()
            || self.gap.is_some()
            || self.res_x.is_some()
            || self.res_y.is_some()
            || self.encoding.is_some()
            || self.auto_fit_long_line.is_some()
            || self.bilingual_separate_layers.is_some()
            || self
                .zh
                .as_ref()
                .is_some_and(AssLineStylePatch::has_any_field)
            || self
                .other
                .as_ref()
                .is_some_and(AssLineStylePatch::has_any_field)
    }

    fn apply_to(&self, preset: &mut AssStylePreset) {
        if let Some(value) = self.align {
            preset.align = value;
        }
        if let Some(value) = self.margin_v {
            preset.margin_v = value;
        }
        if let Some(value) = self.primary_margin_v {
            preset.primary_margin_v = value;
        }
        if let Some(value) = self.secondary_margin_v {
            preset.secondary_margin_v = value;
        }
        if let Some(value) = self.margin_l {
            preset.margin_l = value;
        }
        if let Some(value) = self.margin_r {
            preset.margin_r = value;
        }
        if let Some(value) = self.gap {
            preset.gap = value;
        }
        if let Some(value) = self.res_x {
            preset.res_x = value;
        }
        if let Some(value) = self.res_y {
            preset.res_y = value;
        }
        if let Some(value) = self.encoding {
            preset.encoding = value;
        }
        if let Some(value) = self.auto_fit_long_line {
            preset.auto_fit_long_line = value;
        }
        if let Some(value) = self.bilingual_separate_layers {
            preset.bilingual_separate_layers = value;
        }
        if let Some(zh) = &self.zh {
            zh.apply_to(&mut preset.zh);
        }
        if let Some(other) = &self.other {
            other.apply_to(&mut preset.other);
        }
    }
}

#[derive(Clone)]
struct StylePresetSaveRequest {
    id: Option<String>,
    name: Option<String>,
    base_preset: Option<String>,
    is_default: Option<bool>,
    style_patch: AssStylePresetPatch,
}

fn parse_patch_f64(value: &Value, field: &str, min: f64, max: f64) -> Result<f64, RpcError> {
    let Some(number) = value.as_f64() else {
        return Err(RpcError::invalid_params(format!("参数 {field} 必须是数字")));
    };
    if !number.is_finite() {
        return Err(RpcError::invalid_params(format!(
            "参数 {field} 必须是有限数字"
        )));
    }
    if number < min || number > max {
        return Err(RpcError::invalid_params(format!(
            "参数 {field} 超出范围（{min}..={max}）"
        )));
    }
    Ok(number)
}

fn parse_patch_u32(
    value: &Value,
    field: &str,
    min: u32,
    max: u32,
) -> Result<u32, RpcError> {
    let Some(number) = value.as_f64() else {
        return Err(RpcError::invalid_params(format!("参数 {field} 必须是整数")));
    };
    if !number.is_finite() || number.fract() != 0.0 {
        return Err(RpcError::invalid_params(format!("参数 {field} 必须是整数")));
    }
    if number < min as f64 || number > max as f64 {
        return Err(RpcError::invalid_params(format!(
            "参数 {field} 超出范围（{min}..={max}）"
        )));
    }
    Ok(number as u32)
}

fn parse_patch_bool(value: &Value, field: &str) -> Result<bool, RpcError> {
    value
        .as_bool()
        .ok_or_else(|| RpcError::invalid_params(format!("参数 {field} 必须是布尔值")))
}

fn is_valid_ass_color_input(input: &str) -> bool {
    let trimmed = input.trim();
    if let Some(hex) = trimmed.strip_prefix('#') {
        return matches!(hex.len(), 6 | 8)
            && hex.chars().all(|ch| ch.is_ascii_hexdigit());
    }
    let Some(rest) = trimmed
        .strip_prefix("&H")
        .or_else(|| trimmed.strip_prefix("&h"))
    else {
        return false;
    };
    let hex = rest.strip_suffix('&').unwrap_or(rest);
    (1..=8).contains(&hex.len()) && hex.chars().all(|ch| ch.is_ascii_hexdigit())
}

fn parse_patch_color(
    value: &Value,
    field: &str,
) -> Result<String, RpcError> {
    let Some(text) = value.as_str() else {
        return Err(RpcError::invalid_params(format!(
            "参数 {field} 必须是颜色字符串"
        )));
    };
    let trimmed = text.trim();
    if !is_valid_ass_color_input(trimmed) {
        return Err(RpcError::invalid_params(format!(
            "参数 {field} 不是合法颜色（支持 #RRGGBB / #RRGGBBAA / &HAABBGGRR）"
        )));
    }
    Ok(trimmed.to_string())
}

fn parse_line_style_patch(
    value: &Value,
    field: &str,
) -> Result<AssLineStylePatch, RpcError> {
    let Some(obj) = value.as_object() else {
        return Err(RpcError::invalid_params(format!("参数 {field} 必须是对象")));
    };
    const ALLOWED: [&str; 9] = [
        "font",
        "fontSize",
        "scaleX",
        "color",
        "outlineColor",
        "outlineWidth",
        "shadow",
        "bold",
        "italic",
    ];
    for key in obj.keys() {
        if !ALLOWED.contains(&key.as_str()) {
            return Err(RpcError::invalid_params(format!(
                "参数 {field} 包含未知字段：{key}"
            )));
        }
    }
    let mut patch = AssLineStylePatch::default();
    if let Some(value) = obj.get("font") {
        let Some(text) = value.as_str() else {
            return Err(RpcError::invalid_params(format!(
                "参数 {field}.font 必须是字符串"
            )));
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(RpcError::invalid_params(format!(
                "参数 {field}.font 不能为空"
            )));
        }
        patch.font = Some(trimmed.to_string());
    }
    if let Some(value) = obj.get("fontSize") {
        patch.font_size = Some(parse_patch_f64(
            value,
            &format!("{field}.fontSize"),
            8.0,
            300.0,
        )?);
    }
    if let Some(value) = obj.get("scaleX") {
        patch.scale_x = Some(parse_patch_f64(
            value,
            &format!("{field}.scaleX"),
            20.0,
            300.0,
        )?);
    }
    if let Some(value) = obj.get("color") {
        patch.color = Some(parse_patch_color(value, &format!("{field}.color"))?);
    }
    if let Some(value) = obj.get("outlineColor") {
        patch.outline_color = Some(parse_patch_color(
            value,
            &format!("{field}.outlineColor"),
        )?);
    }
    if let Some(value) = obj.get("outlineWidth") {
        patch.outline_width = Some(parse_patch_f64(
            value,
            &format!("{field}.outlineWidth"),
            0.0,
            20.0,
        )?);
    }
    if let Some(value) = obj.get("shadow") {
        patch.shadow = Some(parse_patch_f64(
            value,
            &format!("{field}.shadow"),
            0.0,
            20.0,
        )?);
    }
    if let Some(value) = obj.get("bold") {
        patch.bold = Some(parse_patch_bool(value, &format!("{field}.bold"))?);
    }
    if let Some(value) = obj.get("italic") {
        patch.italic = Some(parse_patch_bool(value, &format!("{field}.italic"))?);
    }
    Ok(patch)
}

fn parse_nullable_patch_u32(
    value: &Value,
    field: &str,
    min: u32,
    max: u32,
) -> Result<Option<u32>, RpcError> {
    if value.is_null() {
        return Ok(None);
    }
    Ok(Some(parse_patch_u32(value, field, min, max)?))
}

fn parse_nullable_patch_bool(value: &Value, field: &str) -> Result<Option<bool>, RpcError> {
    if value.is_null() {
        return Ok(None);
    }
    Ok(Some(parse_patch_bool(value, field)?))
}

fn parse_style_preset_save_request(args: &Value) -> Result<StylePresetSaveRequest, RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    if obj.is_empty() {
        return Err(RpcError::invalid_params(
            "至少需要提供一个样式预设字段（name、basePreset、isDefault 或样式字段）",
        ));
    }
    const ALLOWED: [&str; 18] = [
        "id",
        "name",
        "basePreset",
        "isDefault",
        "align",
        "marginV",
        "primaryMarginV",
        "secondaryMarginV",
        "marginL",
        "marginR",
        "gap",
        "resX",
        "resY",
        "encoding",
        "autoFitLongLine",
        "bilingualSeparateLayers",
        "zh",
        "other",
    ];
    for key in obj.keys() {
        if !ALLOWED.contains(&key.as_str()) {
            return Err(RpcError::invalid_params(format!("未知参数：{key}")));
        }
    }
    let id = match obj.get("id") {
        Some(value) => {
            let Some(text) = value.as_str() else {
                return Err(RpcError::invalid_params("参数 id 必须是字符串"));
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Err(RpcError::invalid_params("参数 id 不能为空"));
            }
            if find_ass_style_preset(trimmed).is_some()
                || is_builtin_ass_style_preset_id(trimmed)
                || is_builtin_ass_style_preset_name(trimmed)
            {
                return Err(RpcError::invalid_params(format!(
                    "不能覆盖内置样式预设：{trimmed}"
                )));
            }
            if trimmed.len() > 64 {
                return Err(RpcError::invalid_params(format!(
                    "参数 id 过长（最多 64 个字符）：{trimmed}"
                )));
            }
            if !trimmed
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
            {
                return Err(RpcError::invalid_params(format!(
                    "参数 id 仅允许 ASCII 字母、数字、下划线与连字符：{trimmed}"
                )));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let name = match obj.get("name") {
        Some(value) => {
            let Some(text) = value.as_str() else {
                return Err(RpcError::invalid_params("参数 name 必须是字符串"));
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Err(RpcError::invalid_params("参数 name 不能为空"));
            }
            if trimmed.chars().count() > 64 {
                return Err(RpcError::invalid_params(format!(
                    "参数 name 过长（最多 64 个字符）：{trimmed}"
                )));
            }
            if find_ass_style_preset(trimmed).is_some()
                || is_builtin_ass_style_preset_id(trimmed)
                || is_builtin_ass_style_preset_name(trimmed)
            {
                return Err(RpcError::invalid_params(format!(
                    "自定义样式预设名称不能使用内置预设：{trimmed}"
                )));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let base_preset = match obj.get("basePreset") {
        Some(value) => {
            let Some(text) = value.as_str() else {
                return Err(RpcError::invalid_params("参数 basePreset 必须是字符串"));
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Err(RpcError::invalid_params("参数 basePreset 不能为空"));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let is_default = match obj.get("isDefault") {
        Some(value) => Some(parse_patch_bool(value, "isDefault")?),
        None => None,
    };
    let mut patch = AssStylePresetPatch::default();
    if let Some(value) = obj.get("align") {
        patch.align = Some(parse_patch_u32(value, "align", 1, 9)? as u8);
    }
    if let Some(value) = obj.get("marginV") {
        patch.margin_v = Some(parse_patch_u32(value, "marginV", 0, 2000)?);
    }
    if let Some(value) = obj.get("primaryMarginV") {
        patch.primary_margin_v = Some(parse_nullable_patch_u32(
            value,
            "primaryMarginV",
            0,
            2000,
        )?);
    }
    if let Some(value) = obj.get("secondaryMarginV") {
        patch.secondary_margin_v = Some(parse_nullable_patch_u32(
            value,
            "secondaryMarginV",
            0,
            2000,
        )?);
    }
    if let Some(value) = obj.get("marginL") {
        patch.margin_l = Some(parse_patch_u32(value, "marginL", 0, 2000)?);
    }
    if let Some(value) = obj.get("marginR") {
        patch.margin_r = Some(parse_patch_u32(value, "marginR", 0, 2000)?);
    }
    if let Some(value) = obj.get("gap") {
        patch.gap = Some(parse_patch_u32(value, "gap", 0, 2000)?);
    }
    if let Some(value) = obj.get("resX") {
        patch.res_x = Some(parse_patch_u32(value, "resX", 320, 7680)?);
    }
    if let Some(value) = obj.get("resY") {
        patch.res_y = Some(parse_patch_u32(value, "resY", 320, 7680)?);
    }
    if let Some(value) = obj.get("encoding") {
        patch.encoding = Some(parse_patch_u32(value, "encoding", 0, 255)?);
    }
    if let Some(value) = obj.get("autoFitLongLine") {
        patch.auto_fit_long_line = Some(parse_nullable_patch_bool(value, "autoFitLongLine")?);
    }
    if let Some(value) = obj.get("bilingualSeparateLayers") {
        patch.bilingual_separate_layers =
            Some(parse_nullable_patch_bool(value, "bilingualSeparateLayers")?);
    }
    if let Some(value) = obj.get("zh") {
        patch.zh = Some(parse_line_style_patch(value, "zh")?);
    }
    if let Some(value) = obj.get("other") {
        patch.other = Some(parse_line_style_patch(value, "other")?);
    }
    if name.is_none()
        && base_preset.is_none()
        && is_default.is_none()
        && !patch.has_any_style_field()
    {
        return Err(RpcError::invalid_params(
            "至少需要提供一个可保存的样式预设字段（name、basePreset、isDefault 或样式字段；仅 id 或空 zh/other 对象无效）",
        ));
    }
    Ok(StylePresetSaveRequest {
        id,
        name,
        base_preset,
        is_default,
        style_patch: patch,
    })
}

enum StylePresetBlockingStep<T> {
    Done(T),
    RpcError(RpcError),
    ToolError(String),
    VaultError(VaultError),
}

fn map_authorized_preset_result<T>(
    result: Result<T, AuthorizedVaultError<SideEffectReject>>,
) -> Result<StylePresetBlockingStep<T>, AbortReason> {
    match result {
        Ok(value) => Ok(StylePresetBlockingStep::Done(value)),
        Err(AuthorizedVaultError::Rejected(reject)) => Err(side_effect_reject_to_abort(reject)),
        Err(AuthorizedVaultError::Vault(err)) => Ok(StylePresetBlockingStep::VaultError(err)),
    }
}

fn authorize_tracked_preset_publish(
    ctrl: &DispatchControl,
    req: AuthorizationRequirements,
    commit_phase: &Arc<AtomicU8>,
    publish: crate::vault::StagedPresetsPublish<'_>,
) -> Result<Result<(), VaultError>, SideEffectReject> {
    match ctrl.execute_authorized_commit(req, move || {
        if commit_phase
            .compare_exchange(
                PRESET_COMMIT_PENDING,
                PRESET_COMMIT_COMMITTED,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_err()
        {
            return Err(SideEffectReject::Cancelled);
        }
        Ok(publish.commit())
    }) {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(reject)) | Err(reject) => Err(reject),
    }
}

async fn run_authorized_presets_loop<T, F>(
    presets_store: &Arc<AppPresetsStore>,
    control: &DispatchControl,
    requirements: AuthorizationRequirements,
    action_label: &str,
    op: F,
) -> Result<Result<T, Result<ToolOutcome, RpcError>>, AbortReason>
where
    T: Send + 'static,
    F: Fn(
            &AppPresetsStore,
            &PresetsSyncState,
            &DispatchControl,
            AuthorizationRequirements,
            &Arc<AtomicU8>,
        ) -> Result<StylePresetBlockingStep<T>, AbortReason>
        + Clone
        + Send
        + Sync
        + 'static,
{
    let mut attempt = 0u8;
    loop {
        // 每次尝试（含 RevisionConflict 重试）都须在读取快照与提交前重新准入。
        if let Err(reject) = control.try_admit_side_effect(requirements, None) {
            return Err(side_effect_reject_to_abort(reject));
        }
        let store = Arc::clone(presets_store);
        let ctrl = control.clone();
        let op_fn = op.clone();
        let commit_phase = Arc::new(AtomicU8::new(PRESET_COMMIT_PENDING));
        let commit_phase_worker = Arc::clone(&commit_phase);
        let step = run_blocking_authorized_commit(control, commit_phase, move |token, deadline| {
            if StdInstant::now() >= deadline {
                return Err(AbortReason::Timeout);
            }
            if token.is_cancelled() {
                return Err(ctrl.classify_cancel());
            }
            let snapshot = match store.load_snapshot() {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    return Ok(StylePresetBlockingStep::ToolError(format!(
                        "读取样式预设失败：{error}"
                    )));
                }
            };
            op_fn(&store, &snapshot, &ctrl, requirements, &commit_phase_worker)
        })
        .await??;
        match step {
            StylePresetBlockingStep::Done(value) => return Ok(Ok(value)),
            StylePresetBlockingStep::VaultError(VaultError::RevisionConflict { .. })
                if attempt == 0 =>
            {
                attempt += 1;
            }
            StylePresetBlockingStep::VaultError(VaultError::InvalidInput(message)) => {
                return Ok(Err(Err(RpcError::invalid_params(format!(
                    "{action_label}失败：{message}"
                )))));
            }
            StylePresetBlockingStep::VaultError(error) => {
                return Ok(Err(Ok(ToolOutcome::Error(format!(
                    "{action_label}失败：{error}"
                )))));
            }
            StylePresetBlockingStep::RpcError(err) => return Ok(Err(Err(err))),
            StylePresetBlockingStep::ToolError(message) => {
                return Ok(Err(Ok(ToolOutcome::Error(message))));
            }
        }
    }
}

async fn tool_save_style_preset(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let request = match parse_style_preset_save_request(args) {
        Ok(request) => request,
        Err(err) => return Ok(Err(err)),
    };
    let Some(default_preset) = find_ass_style_preset("default").cloned() else {
        return Ok(Ok(ToolOutcome::Error(
            "缺少内置 default 样式预设".to_string(),
        )));
    };
    let requirements = AuthorizationRequirements::local_process();
    let saved = match run_authorized_presets_loop(
        &ctx.presets,
        control,
        requirements,
        "保存样式预设",
        move |store, snapshot, ctrl, req, commit_phase| {
            let legacy_custom_target = request.id.is_none() && request.name.is_none();
            let existing = if let Some(id) = request.id.as_deref() {
                snapshot
                    .custom_style_presets
                    .iter()
                    .find(|entry| entry.id.eq_ignore_ascii_case(id))
            } else if legacy_custom_target {
                snapshot
                    .custom_style_presets
                    .iter()
                    .find(|entry| entry.id.eq_ignore_ascii_case("custom"))
            } else {
                None
            };
            let created = existing.is_none();
            let target_id = if let Some(id) = request.id.as_deref() {
                existing.map(|entry| entry.id.clone()).unwrap_or_else(|| {
                    if id.eq_ignore_ascii_case("custom") {
                        "custom".to_string()
                    } else {
                        id.to_string()
                    }
                })
            } else if request.name.is_some() {
                generate_unique_style_preset_id(snapshot)
            } else {
                existing
                    .map(|entry| entry.id.clone())
                    .unwrap_or_else(|| "custom".to_string())
            };
            let mut style = if let Some(base) = request.base_preset.as_deref() {
                match find_snapshot_style_preset(snapshot, base) {
                    Some(preset) => preset,
                    None => {
                        return Ok(StylePresetBlockingStep::RpcError(RpcError::invalid_params(
                            format!("未知的 basePreset 样式预设：{base}"),
                        )));
                    }
                }
            } else if let Some(entry) = existing {
                entry.style.clone()
            } else {
                default_preset.clone()
            };
            request.style_patch.apply_to(&mut style);
            let name = match &request.name {
                Some(name) => name.clone(),
                None => existing.map(|entry| entry.name.clone()).unwrap_or_else(|| {
                    if target_id.eq_ignore_ascii_case("custom") {
                        "自定义".to_string()
                    } else {
                        target_id.clone()
                    }
                }),
            };
            style.name = None;
            let expected_revision = snapshot.revision;
            let preset_for_save = CustomStylePreset {
                id: target_id,
                name,
                style,
            };
            let result = store.upsert_custom_style_preset_authorized(
                preset_for_save,
                request.is_default,
                expected_revision,
                |publish| authorize_tracked_preset_publish(ctrl, req, commit_phase, publish),
            );
            map_authorized_preset_result(result.map(|(preset, state)| (preset, state, created)))
        },
    )
    .await?
    {
        Ok(saved) => saved,
        Err(early) => return Ok(early),
    };
    let (preset, state, created) = saved;
    let default_preset_id = effective_default_style_preset_id(&state);
    let is_default = preset.id.eq_ignore_ascii_case(&default_preset_id);
    match style_preset_item(
        &preset.id,
        &preset.name,
        &preset.style,
        false,
        is_default,
    ) {
        Ok(item) => Ok(to_json(json!({
            "preset": item,
            "created": created,
            "defaultPresetId": default_preset_id,
            "revision": state.revision
        }))
        .map(ToolOutcome::SuccessJson)),
        Err(error) => Ok(Err(RpcError::internal(format!(
            "序列化样式预设失败：{error}"
        )))),
    }
}

fn parse_delete_style_preset_id(args: &Value) -> Result<String, RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    for key in obj.keys() {
        if key != "id" {
            return Err(RpcError::invalid_params(format!("未知参数：{key}")));
        }
    }
    let Some(value) = obj.get("id") else {
        return Err(RpcError::invalid_params("缺少必填参数 id"));
    };
    let Some(text) = value.as_str() else {
        return Err(RpcError::invalid_params("参数 id 必须是字符串"));
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(RpcError::invalid_params("参数 id 不能为空"));
    }
    if find_ass_style_preset(trimmed).is_some()
        || is_builtin_ass_style_preset_id(trimmed)
        || is_builtin_ass_style_preset_name(trimmed)
    {
        return Err(RpcError::invalid_params(format!(
            "不能删除内置样式预设：{trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

async fn tool_delete_style_preset(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let requested_id = match parse_delete_style_preset_id(args) {
        Ok(id) => id,
        Err(err) => return Ok(Err(err)),
    };
    let requirements = AuthorizationRequirements::local_process();
    let deleted = match run_authorized_presets_loop(
        &ctx.presets,
        control,
        requirements,
        "删除样式预设",
        move |store, snapshot, ctrl, req, commit_phase| {
            let Some(existing) = snapshot
                .custom_style_presets
                .iter()
                .find(|entry| entry.id.eq_ignore_ascii_case(&requested_id))
            else {
                return Ok(StylePresetBlockingStep::RpcError(RpcError::invalid_params(
                    format!("找不到自定义样式预设：{requested_id}"),
                )));
            };
            let target_id = existing.id.clone();
            let was_default = snapshot
                .default_style_preset_id
                .as_deref()
                .unwrap_or("default")
                .eq_ignore_ascii_case(&target_id);
            let expected_revision = snapshot.revision;
            let result = store.delete_custom_style_preset_authorized(
                &target_id,
                expected_revision,
                |publish| authorize_tracked_preset_publish(ctrl, req, commit_phase, publish),
            );
            map_authorized_preset_result(
                result.map(|(removed, state)| (removed, state, was_default)),
            )
        },
    )
    .await?
    {
        Ok(deleted) => deleted,
        Err(early) => return Ok(early),
    };
    let (removed, state, was_default) = deleted;
    let default_preset_id = effective_default_style_preset_id(&state);
    match style_preset_item(
        &removed.id,
        &removed.name,
        &removed.style,
        false,
        was_default,
    ) {
        Ok(item) => Ok(to_json(json!({
            "deletedPreset": item,
            "defaultPresetId": default_preset_id,
            "revision": state.revision
        }))
        .map(ToolOutcome::SuccessJson)),
        Err(error) => Ok(Err(RpcError::internal(format!(
            "序列化样式预设失败：{error}"
        )))),
    }
}

async fn tool_validate_timeline(
    _ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let inline_srt = match optional_string_arg(args, &["srt", "input", "text", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_path = match optional_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let srt = match resolve_inline_or_file_subtitle_input(
        "subtitle_validate_timeline",
        inline_srt,
        file_path,
        McpPermissionTier::ReadInfo,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
    };
    let result = run_blocking_with_control(control, move |token, deadline| {
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        Ok(validate_srt_timeline(&srt))
    })
    .await?;
    match result {
        Ok(validation) => Ok(to_json(validation).map(ToolOutcome::SuccessJson)),
        Err(reason) => Err(reason),
    }
}

fn optional_string_or_number_arg(args: &Value, name: &str) -> Result<Option<String>, RpcError> {
    let Some(obj) = args.as_object() else {
        return Err(RpcError::invalid_params("arguments 必须是对象"));
    };
    match obj.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(Value::Number(number)) => Ok(Some(number.to_string())),
        Some(_) => Err(RpcError::invalid_params(format!(
            "参数 {name} 必须是字符串或数字"
        ))),
    }
}

async fn tool_adjust_timeline(
    _ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let inline_srt = match optional_string_arg(args, &["srt", "input", "text", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_path = match optional_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let offset_ms = match args.get("offsetMs") {
        None | Some(Value::Null) => 0i64,
        Some(Value::Number(number)) => match number.as_i64() {
            Some(value) => value,
            None => return Ok(Err(RpcError::invalid_params("offsetMs 必须是整数"))),
        },
        Some(_) => return Ok(Err(RpcError::invalid_params("offsetMs 必须是整数"))),
    };
    let defaults = AdjustTimelineOptions::default();
    let source_fps_raw = match optional_string_or_number_arg(args, "sourceFps") {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let target_fps_raw = match optional_string_or_number_arg(args, "targetFps") {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let source_fps = match source_fps_raw {
        Some(raw) => match FpsRational::parse(&raw) {
            Ok(value) => value,
            Err(error) => {
                return Ok(Err(RpcError::invalid_params(format!(
                    "sourceFps 无效：{error}"
                ))))
            }
        },
        None => defaults.source_fps,
    };
    let target_fps = match target_fps_raw {
        Some(raw) => match FpsRational::parse(&raw) {
            Ok(value) => value,
            Err(error) => {
                return Ok(Err(RpcError::invalid_params(format!(
                    "targetFps 无效：{error}"
                ))))
            }
        },
        None => defaults.target_fps,
    };
    let negative_policy = match optional_string_arg(args, &["negativePolicy", "negative_policy"]) {
        Ok(None) => NegativeTimePolicy::default(),
        Ok(Some(raw)) => match raw.trim() {
            "clamp_to_zero" | "clampToZero" | "ClampToZero" => NegativeTimePolicy::ClampToZero,
            "drop_cue" | "dropCue" | "DropCue" => NegativeTimePolicy::DropCue,
            "error" | "Error" => NegativeTimePolicy::Error,
            _ => {
                return Ok(Err(RpcError::invalid_params(
                    "negativePolicy 必须是 clamp_to_zero、drop_cue 或 error",
                )))
            }
        },
        Err(err) => return Ok(Err(err)),
    };
    let srt = match resolve_inline_or_file_subtitle_input(
        "subtitle_adjust_timeline",
        inline_srt,
        file_path,
        McpPermissionTier::LocalProcess,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
    };
    let options = AdjustTimelineOptions {
        source_fps,
        target_fps,
        offset_ms,
        negative_time_policy: negative_policy,
    };
    let result = run_blocking_with_control(control, move |token, deadline| {
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        Ok(adjust_srt_timeline(&srt, &options).map_err(|error| error.to_string()))
    })
    .await?;
    match result {
        Ok(Ok(adjusted)) => Ok(to_json(adjusted).map(ToolOutcome::SuccessJson)),
        Ok(Err(message)) => Ok(Ok(ToolOutcome::Error(message))),
        Err(reason) => Err(reason),
    }
}

fn default_derive_variants() -> Vec<BilingualVariantSpec> {
    vec![
        BilingualVariantSpec {
            id: "target_only_srt".to_string(),
            format: BilingualFormat::Srt,
            file_name: None,
            mode: BilingualMode::TargetOnly,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: true,
            strip_filler_words: false,
            style_preset: None,
            ass_options: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        },
        BilingualVariantSpec {
            id: "bilingual_ass".to_string(),
            format: BilingualFormat::Ass,
            file_name: None,
            mode: BilingualMode::Bilingual,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: true,
            normalize_punctuation: true,
            strip_filler_words: false,
            style_preset: None,
            ass_options: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        },
    ]
}

#[derive(Clone, Debug)]
struct DerivedExportFileReport {
    id: String,
    format: String,
    path: Option<String>,
    file_name: String,
    size_bytes: Option<u64>,
    status: &'static str,
    error: Option<String>,
}

impl DerivedExportFileReport {
    fn written(
        id: String,
        format: String,
        path: Option<String>,
        file_name: String,
        size_bytes: Option<u64>,
    ) -> Self {
        Self {
            id,
            format,
            path,
            file_name,
            size_bytes,
            status: "written",
            error: None,
        }
    }

    fn failed(id: String, format: String, file_name: String, error: String) -> Self {
        Self {
            id,
            format,
            path: None,
            file_name,
            size_bytes: None,
            status: "failed",
            error: Some(error),
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "format": self.format,
            "path": self.path,
            "fileName": self.file_name,
            "sizeBytes": self.size_bytes,
            "status": self.status,
            "error": self.error,
        })
    }
}

#[cfg(any(windows, test))]
fn windows_batch_target_key(path: &str) -> String {
    // 与 Windows NTFS $UpCase 的 BMP UTF-16 单码元映射保持一致：仅对 BMP 内 1 对 1 大写映射折叠，
    // 避免 ß -> SS 多字符展开及补充平面字符（如 U+10400/U+10428）被误判为同文件冲突。
    path.chars()
        .map(|c| {
            if (c as u32) > 0xFFFF {
                return c;
            }
            let mut upper = c.to_uppercase();
            match (upper.next(), upper.next()) {
                (Some(single), None) if (single as u32) <= 0xFFFF => single,
                _ => c,
            }
        })
        .collect()
}

fn derive_abort_message(reason: AbortReason) -> &'static str {
    match reason {
        AbortReason::Unauthorized => "权限已撤销，已停止导出",
        AbortReason::Cancelled => "请求已取消，已停止导出",
        AbortReason::Timeout => "工具执行超时，已停止导出",
    }
}

fn build_derive_bilingual_report_payload(
    cue_count: usize,
    files: &[DerivedExportFileReport],
    force_error: bool,
) -> (Value, bool) {
    let written_count = files
        .iter()
        .filter(|file| file.status == "written")
        .count();
    let failed_count = files
        .iter()
        .filter(|file| file.status == "failed")
        .count();
    let partial_failure = failed_count > 0 || force_error;
    let all_written = !partial_failure;
    let payload = json!({
        "cueCount": cue_count,
        "files": files.iter().map(DerivedExportFileReport::to_json).collect::<Vec<_>>(),
        "writtenCount": written_count,
        "failedCount": failed_count,
        "allWritten": all_written,
        "partialFailure": partial_failure,
        "isError": partial_failure,
    });
    (payload, partial_failure)
}

enum DeriveWorkResult {
    Done { payload: Value, partial_failure: bool },
    ToolError(String),
    Abort(AbortReason),
}

async fn tool_derive_bilingual(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let bilingual_srt = match optional_string_arg(args, &["bilingualSrt"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_path = match optional_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let original_srt = match optional_string_arg(args, &["originalSrt"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let translated_srt = match optional_string_arg(args, &["translatedSrt"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let ai_job_id = match optional_string_arg(args, &["aiJobId"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let output_dir = match optional_string_arg(args, &["outputDir"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let base_file_name = match optional_string_arg(args, &["baseFileName"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let overwrite = match optional_bool_arg(args, "overwrite") {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let variants = match args.get("variants") {
        None | Some(Value::Null) => default_derive_variants(),
        Some(value) => match serde_json::from_value::<Vec<BilingualVariantSpec>>(value.clone()) {
            Ok(list) if !list.is_empty() => list,
            Ok(_) => return Ok(Err(RpcError::invalid_params("variants 不能为空数组"))),
            Err(error) => {
                return Ok(Err(RpcError::invalid_params(format!(
                    "variants 参数无效：{error}"
                ))))
            }
        },
    };

    let pair_present = original_srt.is_some() || translated_srt.is_some();
    if pair_present && (original_srt.is_none() || translated_srt.is_none()) {
        return Ok(Err(RpcError::invalid_params(
            "originalSrt 与 translatedSrt 必须成对提供",
        )));
    }
    let source_count = [
        bilingual_srt.is_some(),
        file_path.is_some(),
        pair_present,
        ai_job_id.is_some(),
    ]
    .into_iter()
    .filter(|present| *present)
    .count();
    if source_count != 1 {
        return Ok(Err(RpcError::invalid_params(
            "必须且只能提供一种输入：bilingualSrt、filePath、originalSrt+translatedSrt 或 aiJobId",
        )));
    }

    if file_path.is_some() {
        if let Err(outcome) = check_dynamic_permission(
            "subtitle_derive_bilingual",
            requirements_with_file_access(McpPermissionTier::LocalProcess),
            control,
        ) {
            return Ok(Ok(outcome));
        }
    }
    if output_dir.is_some() {
        if let Err(outcome) = check_dynamic_permission(
            "subtitle_derive_bilingual",
            requirements_with_output_dir(McpPermissionTier::LocalProcess),
            control,
        ) {
            return Ok(Ok(outcome));
        }
    }
    if ai_job_id.is_some() {
        if let Err(outcome) = check_dynamic_permission(
            "subtitle_derive_bilingual",
            requirements_with_ai_tools(),
            control,
        ) {
            return Ok(Ok(outcome));
        }
    }

    let input = if let Some(text) = bilingual_srt {
        DeriveBilingualInput {
            bilingual_srt: Some(text),
            ..DeriveBilingualInput::default()
        }
    } else if let Some(raw_path) = file_path.clone() {
        let text = match read_subtitle_file_with_policy(
            "subtitle_derive_bilingual",
            raw_path,
            McpPermissionTier::LocalProcess,
            control,
        )
        .await?
        {
            Ok(value) => value,
            Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
            Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
        };
        DeriveBilingualInput {
            bilingual_srt: Some(text),
            ..DeriveBilingualInput::default()
        }
    } else if let (Some(original), Some(translated)) = (original_srt, translated_srt) {
        DeriveBilingualInput {
            bilingual_srt: None,
            original_srt: Some(original),
            translated_srt: Some(translated),
        }
    } else if let Some(id) = ai_job_id {
        let text = match ctx.ai_jobs.get_job_result(&id) {
            AiJobResultLookup::Ready(payload) => match payload.result {
                AiJobResultData::Translate(result) => result.bilingual_srt,
                AiJobResultData::Review(result) => result.reviewed_srt,
            },
            AiJobResultLookup::NotReady(_) => {
                return Ok(Ok(ToolOutcome::Error(
                    "AI 任务尚未完成，无法派生双语字幕".to_string(),
                )))
            }
            AiJobResultLookup::Expired(_) => {
                return Ok(Ok(ToolOutcome::Error(
                    "AI 任务产物已过期或被清理，请重新运行任务".to_string(),
                )))
            }
            AiJobResultLookup::NotFound => {
                return Ok(Ok(ToolOutcome::Error(
                    "AI 任务不存在或已过期".to_string(),
                )))
            }
        };
        DeriveBilingualInput {
            bilingual_srt: Some(text),
            ..DeriveBilingualInput::default()
        }
    } else {
        return Ok(Err(RpcError::invalid_params("缺少有效的字幕输入")));
    };

    let base_name = match base_file_name {
        Some(name) => name,
        None => file_path
            .as_deref()
            .and_then(|raw| Path::new(raw).file_stem())
            .and_then(|stem| stem.to_str())
            .filter(|stem| !stem.is_empty())
            .unwrap_or("subtitles")
            .to_string(),
    };
    let policy = control.current_policy();
    let control_worker = control.clone();
    let ctx_worker = ctx.clone();
    let data_dir = ctx.paths.data_dir.clone();
    let output_dir_path = output_dir.map(PathBuf::from);
    let requirements = if output_dir_path.is_some() {
        requirements_with_output_dir(McpPermissionTier::LocalProcess)
    } else {
        AuthorizationRequirements::local_process()
    };
    let progress = Arc::new(Mutex::new(Vec::<DerivedExportFileReport>::new()));
    let cue_count = Arc::new(AtomicUsize::new(0));
    let planned_files = Arc::new(Mutex::new(Vec::<(String, String, String)>::new()));
    let progress_worker = Arc::clone(&progress);
    let cue_count_worker = Arc::clone(&cue_count);
    let planned_files_worker = Arc::clone(&planned_files);

    let work_result = run_blocking_with_control(control, move |token, deadline| {
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return DeriveWorkResult::Abort(AbortReason::Cancelled);
        }
        let preset_lookup = |name: &str| ctx_worker.presets.find_style_preset(name).ok().flatten();
        let derived = match derive_bilingual_subtitles(&input, &variants, Some(&preset_lookup)) {
            Ok(result) => result,
            Err(error) => return DeriveWorkResult::ToolError(format!("派生字幕失败：{error}")),
        };
        let derived_plan: Vec<(String, String, String)> = derived
            .variants
            .iter()
            .map(|variant| {
                let format_name = match variant.format {
                    BilingualFormat::Srt => "srt",
                    BilingualFormat::Ass => "ass",
                };
                let file_name = variant.file_name.clone().unwrap_or_else(|| {
                    format!(
                        "{base_name}.{}.{}",
                        variant.id, variant.suggested_extension
                    )
                });
                (variant.id.clone(), format_name.to_string(), file_name)
            })
            .collect();
        {
            let mut plan = planned_files_worker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            plan.clear();
            plan.extend(derived_plan.iter().cloned());
        }
        cue_count_worker.store(derived.cue_count, Ordering::SeqCst);
        let mut written_targets: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        let mut stop_message: Option<String> = None;
        for (variant, planned) in derived.variants.iter().zip(derived_plan.iter()) {
            let planned_id = planned.0.clone();
            let format_name = planned.1.clone();
            let file_name = planned.2.clone();
            let allowed_extensions: &[&str] = match variant.format {
                BilingualFormat::Srt => &[".srt"],
                BilingualFormat::Ass => &[".ass"],
            };
            let default_ext = match variant.format {
                BilingualFormat::Srt => ".srt",
                BilingualFormat::Ass => ".ass",
            };
            if let Some(message) = stop_message.clone() {
                progress_worker
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(DerivedExportFileReport::failed(
                        planned_id,
                        format_name,
                        file_name,
                        message,
                    ));
                continue;
            }
            let resolved_target_key = match fs_policy::resolve_export_target(
                &policy,
                &data_dir,
                output_dir_path.as_deref(),
                &file_name,
                allowed_extensions,
                default_ext,
            ) {
                Ok(target) => {
                    let raw_path = target.target_path().to_string_lossy().into_owned();
                    #[cfg(windows)]
                    let key = windows_batch_target_key(&raw_path);
                    #[cfg(not(windows))]
                    let key = raw_path;
                    Some(key)
                }
                Err(_) => None,
            };
            if let Some(key) = &resolved_target_key {
                if written_targets.contains(key) {
                    progress_worker
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push(DerivedExportFileReport::failed(
                            planned_id,
                            format_name,
                            file_name,
                            "同批次导出目标文件冲突，拒绝覆盖前序变体产物".to_string(),
                        ));
                    continue;
                }
            }
            let report_id = planned_id.clone();
            let report_format = format_name.clone();
            let progress_callback = Arc::clone(&progress_worker);
            let on_published = Some(Box::new(
                move |saved_path: String, confirmed_file_name: String, size_bytes: u64| {
                    progress_callback
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push(DerivedExportFileReport::written(
                            report_id,
                            report_format,
                            Some(saved_path),
                            confirmed_file_name,
                            Some(size_bytes),
                        ));
                },
            ) as PublishedExportCallback);
            match write_export_target_controlled(
                &control_worker,
                &policy,
                &data_dir,
                output_dir_path.as_deref(),
                &file_name,
                variant.content.as_bytes(),
                overwrite,
                allowed_extensions,
                default_ext,
                requirements,
                on_published,
            ) {
                Ok(_payload) => {
                    // written 回执已由 on_published 在发布提交闸门锁内记录。
                    if let Some(key) = resolved_target_key {
                        written_targets.insert(key);
                    }
                }
                Err(ControlledExportError::Failed(message)) => {
                    let already_written = progress_worker
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .iter()
                        .any(|file| {
                            file.id == planned_id
                                && file.status == "written"
                        });
                    if !already_written {
                        progress_worker
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .push(DerivedExportFileReport::failed(
                                planned_id.clone(),
                                format_name.clone(),
                                file_name.clone(),
                                message,
                            ));
                    }
                }
                Err(error) => {
                    let abort_reason = match error {
                        ControlledExportError::Unauthorized => AbortReason::Unauthorized,
                        ControlledExportError::Cancelled => AbortReason::Cancelled,
                        ControlledExportError::Timeout => AbortReason::Timeout,
                        ControlledExportError::Failed(_) => unreachable!("handled above"),
                    };
                    let (written_count, already_reported) = {
                        let reports = progress_worker
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        (
                            reports
                                .iter()
                                .filter(|file| file.status == "written")
                                .count(),
                            reports.iter().any(|file| file.id == planned_id),
                        )
                    };
                    if written_count == 0 {
                        return DeriveWorkResult::Abort(abort_reason);
                    }
                    // 已有文件成功发布：不得继续尝试后续发布，保留已完成结果并报告剩余失败。
                    let message = derive_abort_message(abort_reason).to_string();
                    if !already_reported {
                        progress_worker
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .push(DerivedExportFileReport::failed(
                                planned_id.clone(),
                                format_name.clone(),
                                file_name.clone(),
                                message.clone(),
                            ));
                    }
                    stop_message = Some(message);
                }
            }
        }
        let reports = progress_worker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let (payload, partial_failure) =
            build_derive_bilingual_report_payload(derived.cue_count, &reports, false);
        DeriveWorkResult::Done {
            payload,
            partial_failure,
        }
    })
    .await;
    let work = match work_result {
        Ok(work) => work,
        Err(reason) => {
            let mut confirmed = control.snapshot_derive_progress(&progress).await;
            if confirmed.is_empty() {
                return Err(reason);
            }
            let message = derive_abort_message(reason).to_string();
            let planned = planned_files
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            for (id, format, file_name) in planned.iter().skip(confirmed.len()) {
                confirmed.push(DerivedExportFileReport::failed(
                    id.clone(),
                    format.clone(),
                    file_name.clone(),
                    message.clone(),
                ));
            }
            let cue_count = cue_count.load(Ordering::SeqCst);
            let (payload, _) =
                build_derive_bilingual_report_payload(cue_count, &confirmed, true);
            return Ok(Ok(ToolOutcome::ErrorJson(payload)));
        }
    };
    match work {
        DeriveWorkResult::Done {
            payload,
            partial_failure: false,
        } => Ok(Ok(ToolOutcome::SuccessJson(payload))),
        DeriveWorkResult::Done {
            payload,
            partial_failure: true,
        } => Ok(Ok(ToolOutcome::ErrorJson(payload))),
        DeriveWorkResult::ToolError(message) => Ok(Ok(ToolOutcome::Error(message))),
        DeriveWorkResult::Abort(reason) => Err(reason),
    }
}

async fn tool_video_probe(
    _ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let file_path = match required_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let requirements = AuthorizationRequirements {
        base_tier: McpPermissionTier::ReadInfo,
        alternate_base_tier: None,
        requires_file_access: true,
        requires_output_dir: false,
    };
    let policy = match check_dynamic_permission("subtitle_video_probe", requirements, control) {
        Ok(policy) => policy,
        Err(outcome) => return Ok(Ok(outcome)),
    };
    let path = PathBuf::from(file_path);
    let validated = run_blocking_with_control(control, move |token, deadline| -> Result<Result<PathBuf, String>, AbortReason> {
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(AbortReason::Cancelled);
        }
        Ok(fs_policy::validate_whitelisted_read_path(
            &policy,
            &path,
            fs_policy::VIDEO_PROBE_EXTENSIONS,
        )
        .map_err(|error| format!("视频路径校验失败：{error}")))
    })
    .await?;
    let validated_path = match validated {
        Ok(Ok(path)) => path,
        Ok(Err(message)) => return Ok(Ok(ToolOutcome::Error(message))),
        Err(reason) => return Err(reason),
    };

    let mut cancel_token = control.cancel.token();
    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    let cancel_task = tokio::spawn(async move {
        if cancel_token.is_cancelled() {
            let _ = cancel_tx.send(());
            return;
        }
        cancel_token.cancelled().await;
        let _ = cancel_tx.send(());
    });
    let remaining = control
        .std_deadline()
        .saturating_duration_since(StdInstant::now());
    let timeout = crate::media::MCP_VIDEO_PROBE_TIMEOUT
        .min(remaining.max(Duration::from_millis(1)));
    let probe_result = await_with_control(
        control,
        crate::media::probe_video_for_mcp(&validated_path, timeout, Some(cancel_rx), None),
    )
    .await;
    cancel_task.abort();
    let probe_result = probe_result?;
    match probe_result {
        Ok(result) => Ok(to_json(result).map(ToolOutcome::SuccessJson)),
        Err(error) => Ok(Ok(ToolOutcome::Error(format!(
            "视频探测失败（{}）：{error}",
            error.code()
        )))),
    }
}

fn extract_export_ai_text(
    payload: crate::ai_jobs::AiJobResultPayload,
    variant: &str,
) -> Result<String, String> {
    match payload.result {
        AiJobResultData::Translate(result) => match variant {
            "primary" => Ok(result.primary_srt),
            "bilingual" => Ok(result.bilingual_srt),
            "target_only" => Ok(result.target_only_srt),
            "reviewed" => Err("翻译任务不支持 reviewed 变体".to_string()),
            _ => Err(format!("未知 AI 产物变体：{variant}")),
        },
        AiJobResultData::Review(result) => match variant {
            "reviewed" | "primary" => Ok(result.reviewed_srt),
            "bilingual" => Err("审阅任务不支持 bilingual 变体".to_string()),
            "target_only" => Err("审阅任务不支持 target_only 变体".to_string()),
            _ => Err(format!("未知 AI 产物变体：{variant}")),
        },
    }
}

async fn tool_export_file(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let Some(obj) = args.as_object() else {
        return Ok(Err(RpcError::invalid_params("arguments 必须是对象")));
    };
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "content"
                | "format"
                | "aiJobId"
                | "variant"
                | "pgsJobId"
                | "fileName"
                | "outputDir"
                | "overwrite"
        ) {
            return Ok(Err(RpcError::invalid_params(format!("未知参数：{key}"))));
        }
    }
    let content = match optional_string_arg(args, &["content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let format = match optional_string_arg(args, &["format"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let ai_job_id = match optional_string_arg(args, &["aiJobId"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let variant = match optional_string_arg(args, &["variant"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let pgs_job_id = match optional_string_arg(args, &["pgsJobId"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_name = match required_string_arg(args, &["fileName"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let output_dir = match optional_string_arg(args, &["outputDir"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let overwrite = match optional_bool_arg(args, "overwrite") {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };

    let inline_present = content.is_some() || format.is_some();
    let source_count = [
        inline_present,
        ai_job_id.is_some(),
        pgs_job_id.is_some(),
    ]
    .into_iter()
    .filter(|present| *present)
    .count();
    if source_count != 1 {
        return Ok(Err(RpcError::invalid_params(
            "必须且只能提供一种导出源：content+format、aiJobId 或 pgsJobId",
        )));
    }
    if inline_present {
        if content.is_none() || format.is_none() {
            return Ok(Err(RpcError::invalid_params(
                "内联导出必须同时提供 content 与 format",
            )));
        }
        if !matches!(format.as_deref(), Some("srt") | Some("ass")) {
            return Ok(Err(RpcError::invalid_params(
                "format 必须为 srt 或 ass",
            )));
        }
        if variant.is_some() {
            return Ok(Err(RpcError::invalid_params(
                "variant 仅适用于 aiJobId 导出",
            )));
        }
    }
    if ai_job_id.is_some() {
        if variant.is_none() {
            return Ok(Err(RpcError::invalid_params(
                "aiJobId 导出必须提供 variant",
            )));
        }
    } else if variant.is_some() {
        return Ok(Err(RpcError::invalid_params(
            "variant 仅适用于 aiJobId 导出",
        )));
    }

    if output_dir.is_some() {
        if let Err(outcome) = check_dynamic_permission(
            "subtitle_export_file",
            requirements_with_output_dir(McpPermissionTier::LocalProcess),
            control,
        ) {
            return Ok(Ok(outcome));
        }
    }
    if ai_job_id.is_some() {
        if let Err(outcome) = check_dynamic_permission(
            "subtitle_export_file",
            requirements_with_ai_tools(),
            control,
        ) {
            return Ok(Ok(outcome));
        }
    }

    enum ExportSource {
        Inline { content: String, format: String },
        Ai { id: String, variant: String },
        Pgs { id: String },
    }
    let source = if let Some(content) = content {
        ExportSource::Inline {
            content,
            format: format.unwrap_or_else(|| "srt".to_string()),
        }
    } else if let Some(id) = ai_job_id {
        ExportSource::Ai {
            id,
            variant: variant.unwrap_or_else(|| "primary".to_string()),
        }
    } else if let Some(id) = pgs_job_id {
        ExportSource::Pgs { id }
    } else {
        return Ok(Err(RpcError::invalid_params("缺少导出源")));
    };

    let requirements = if output_dir.is_some() {
        requirements_with_output_dir(McpPermissionTier::LocalProcess)
    } else {
        AuthorizationRequirements::local_process()
    };
    let policy = control.current_policy();
    let control_worker = control.clone();
    let ctx_worker = ctx.clone();
    let data_dir = ctx.paths.data_dir.clone();
    let output_dir_path = output_dir.map(PathBuf::from);

    let result = run_blocking_with_control(control, move |token, deadline| {
        if token.is_cancelled() || StdInstant::now() >= deadline {
            return Err(ControlledExportError::Cancelled);
        }
        let prepared: (Vec<u8>, &'static [&'static str], &'static str) = match source {
            ExportSource::Inline { content, format } => match format.as_str() {
                "srt" => (content.into_bytes(), &[".srt"], ".srt"),
                "ass" => (content.into_bytes(), &[".ass"], ".ass"),
                other => {
                    return Err(ControlledExportError::Failed(format!(
                        "不支持的导出格式：{other}"
                    )))
                }
            },
            ExportSource::Ai { id, variant } => match ctx_worker.ai_jobs.get_job_result(&id) {
                AiJobResultLookup::Ready(payload) => match extract_export_ai_text(payload, &variant)
                {
                    Ok(text) => (text.into_bytes(), &[".srt"], ".srt"),
                    Err(message) => return Err(ControlledExportError::Failed(message)),
                },
                AiJobResultLookup::NotReady(_) => {
                    return Err(ControlledExportError::Failed(
                        "AI 任务尚未完成，无法导出".to_string(),
                    ))
                }
                AiJobResultLookup::Expired(_) => {
                    return Err(ControlledExportError::Failed(
                        "AI 任务产物已过期或被清理，请重新运行任务".to_string(),
                    ))
                }
                AiJobResultLookup::NotFound => {
                    return Err(ControlledExportError::Failed(
                        "AI 任务不存在或已过期".to_string(),
                    ))
                }
            },
            ExportSource::Pgs { id } => match ctx_worker.pgs.read_job_sup(&id) {
                SupReadResult::Ok { bytes, .. } => (bytes, &[".sup"], ".sup"),
                SupReadResult::NotFound => {
                    return Err(ControlledExportError::Failed(
                        "任务不存在或已过期".to_string(),
                    ))
                }
                SupReadResult::NotReady(_) => {
                    return Err(ControlledExportError::Failed(
                        "任务尚未完成，无法导出 .sup".to_string(),
                    ))
                }
                SupReadResult::Expired(_) => {
                    return Err(ControlledExportError::Failed(
                        "产物文件已过期或被清理，请重新渲染".to_string(),
                    ))
                }
            },
        };
        let (bytes, allowed_extensions, default_ext) = prepared;
        write_export_target_controlled(
            &control_worker,
            &policy,
            &data_dir,
            output_dir_path.as_deref(),
            &file_name,
            &bytes,
            overwrite,
            allowed_extensions,
            default_ext,
            requirements,
            None,
        )
    })
    .await?;
    match result {
        Ok(payload) => Ok(Ok(ToolOutcome::SuccessJson(payload))),
        Err(error) => export_error_to_handler(error),
    }
}

async fn tool_ai_list_profiles(
    ctx: &McpContext,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let vault = Arc::clone(&ctx.vault);
    let presets = Arc::clone(&ctx.presets);
    let loaded = run_blocking_with_control(control, move |_token, _deadline| {
        let view = vault.list_sanitized_profiles()?;
        let prompt_presets = presets.list_all_prompt_presets()?;
        let glossaries = presets.list_glossaries()?;
        let prompt_items: Vec<Value> = prompt_presets
            .into_iter()
            .map(|preset| {
                json!({
                    "id": preset.id,
                    "name": preset.name,
                    "description": preset.description,
                    "isBuiltIn": preset.is_built_in,
                })
            })
            .collect();
        let glossary_items: Vec<Value> = glossaries
            .into_iter()
            .map(|glossary| {
                json!({
                    "id": glossary.id,
                    "name": glossary.name,
                })
            })
            .collect();
        Ok::<Value, crate::vault::VaultError>(json!({
            "ready": view.ready,
            "revision": view.revision,
            "activeTranslationProfileId": view.active_translation_profile_id,
            "profiles": view.profiles,
            "cleaner": view.cleaner,
            "promptPresets": prompt_items,
            "glossaries": glossary_items,
        }))
    })
    .await?;
    match loaded {
        Ok(value) => Ok(Ok(ToolOutcome::SuccessJson(value))),
        Err(error) => Ok(Ok(ToolOutcome::Error(format!(
            "读取 AI 配置失败：{error}"
        )))),
    }
}

async fn tool_ai_create_review_job(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let parsed = (|| -> Result<_, RpcError> {
        reject_unknown_args(
            args,
            &[
                "srt",
                "filePath",
                "profile",
                "language",
                "allCapsToNormal",
                "customRules",
                "batchSize",
                "concurrency",
                "idempotencyKey",
            ],
        )?;
        Ok((
            optional_string_arg(args, &["srt"])?,
            optional_string_arg(args, &["filePath"])?,
            optional_string_arg(args, &["profile"])?,
            optional_string_arg(args, &["language"])?,
            optional_bool_arg(args, "allCapsToNormal")?,
            optional_string_arg(args, &["customRules"])?,
            optional_usize_arg(args, "batchSize")?,
            optional_usize_arg(args, "concurrency")?,
            optional_string_arg(args, &["idempotencyKey"])?,
        ))
    })();
    let (
        inline_srt,
        file_path,
        profile,
        language,
        all_caps_to_normal,
        custom_rules,
        batch_size,
        concurrency,
        idempotency_key,
    ) = match parsed {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };

    let requires_file_access = file_path.is_some();
    let srt = match resolve_inline_or_file_subtitle_input(
        "subtitle_ai_create_review_job",
        inline_srt,
        file_path,
        McpPermissionTier::AiTools,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
    };

    let config = match ctx
        .vault
        .resolve_execution_config(VaultScope::Cleaner, profile.as_deref())
    {
        Ok(config) => config,
        Err(error) => {
            return Ok(Ok(ToolOutcome::Error(format!(
                "解析 AI 模型配置失败：{error}"
            ))))
        }
    };

    let profile_id = config.profile_id.clone();
    let mut input = AiReviewJobInput::default();
    input.srt = srt;
    if let Some(language) = language {
        input.language = language;
    }
    input.all_caps_to_normal = all_caps_to_normal;
    input.custom_rules = custom_rules;
    input.profile_id_or_name = profile;
    if let Some(batch_size) = batch_size {
        input.batch_size = batch_size;
    }
    if let Some(concurrency) = concurrency {
        input.concurrency = concurrency;
    }
    input.idempotency_key = idempotency_key;

    let requirements = if requires_file_access {
        requirements_with_file_access(McpPermissionTier::AiTools)
    } else {
        requirements_with_ai_tools()
    };
    if let Err(reject) = control.try_admit_side_effect(requirements, None) {
        return Err(side_effect_reject_to_abort(reject));
    }
    let ai_jobs = Arc::clone(&ctx.ai_jobs);
    let created = control
        .execute_authorized_commit(requirements, move || {
            ai_jobs.create_review_job(input, config)
        })
        .map_err(side_effect_reject_to_abort)?;
    match created {
        Ok(snapshot) => Ok(to_json(snapshot).map(|mut payload| {
            if let Some(object) = payload.as_object_mut() {
                object.insert("profileId".to_string(), json!(profile_id));
            }
            ToolOutcome::SuccessJson(payload)
        })),
        Err(error) => Ok(Ok(ToolOutcome::Error(format!(
            "创建 AI 审阅任务失败：{error}"
        )))),
    }
}

async fn tool_ai_create_translate_job(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let parsed = (|| -> Result<_, RpcError> {
        reject_unknown_args(
            args,
            &[
                "srt",
                "filePath",
                "profile",
                "promptPreset",
                "customStylePrompt",
                "glossaryName",
                "inlineGlossary",
                "targetLanguage",
                "outputMode",
                "bilingualOrder",
                "stripChinesePunctuation",
                "stripFillerWords",
                "batchSize",
                "concurrency",
                "contextLines",
                "contextAfterLines",
                "idempotencyKey",
            ],
        )?;
        let output_mode = match optional_string_arg(args, &["outputMode"])? {
            None => None,
            Some(raw) => Some(
                serde_json::from_value::<AiTranslateOutputMode>(Value::String(raw))
                    .map_err(|_| {
                        RpcError::invalid_params(
                            "outputMode 必须是 bilingual、target_only 或 both",
                        )
                    })?,
            ),
        };
        let bilingual_order = match optional_string_arg(args, &["bilingualOrder"])? {
            None => None,
            Some(raw) => Some(
                serde_json::from_value::<BilingualOrder>(Value::String(raw)).map_err(|_| {
                    RpcError::invalid_params(
                        "bilingualOrder 必须是 target_first 或 original_first",
                    )
                })?,
            ),
        };
        Ok((
            optional_string_arg(args, &["srt"])?,
            optional_string_arg(args, &["filePath"])?,
            optional_string_arg(args, &["profile"])?,
            optional_string_arg(args, &["promptPreset"])?,
            optional_string_arg(args, &["customStylePrompt"])?,
            optional_string_arg(args, &["glossaryName"])?,
            optional_string_arg(args, &["inlineGlossary"])?,
            optional_string_arg(args, &["targetLanguage"])?,
            output_mode,
            bilingual_order,
            optional_bool_opt_arg(args, "stripChinesePunctuation")?,
            optional_bool_opt_arg(args, "stripFillerWords")?,
            optional_usize_arg(args, "batchSize")?,
            optional_usize_arg(args, "concurrency")?,
            optional_usize_arg(args, "contextLines")?,
            optional_usize_arg(args, "contextAfterLines")?,
            optional_string_arg(args, &["idempotencyKey"])?,
        ))
    })();
    let (
        inline_srt,
        file_path,
        profile,
        prompt_preset,
        custom_style_prompt,
        glossary_name,
        inline_glossary,
        target_language,
        output_mode,
        bilingual_order,
        strip_chinese_punctuation,
        strip_filler_words,
        batch_size,
        concurrency,
        context_lines,
        context_after_lines,
        idempotency_key,
    ) = match parsed {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };

    let requires_file_access = file_path.is_some();
    let srt = match resolve_inline_or_file_subtitle_input(
        "subtitle_ai_create_translate_job",
        inline_srt,
        file_path,
        McpPermissionTier::AiTools,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
    };

    let config = match ctx
        .vault
        .resolve_execution_config(VaultScope::Translation, profile.as_deref())
    {
        Ok(config) => config,
        Err(error) => {
            return Ok(Ok(ToolOutcome::Error(format!(
                "解析 AI 模型配置失败：{error}"
            ))))
        }
    };

    let preset_content = match prompt_preset.as_deref() {
        None => None,
        Some(selector) => match ctx.presets.find_prompt_preset(selector) {
            Ok(Some(preset)) => Some(preset.content),
            Ok(None) => {
                return Ok(Ok(ToolOutcome::Error(format!(
                    "未知提示词预设：{selector}"
                ))))
            }
            Err(error) => {
                return Ok(Ok(ToolOutcome::Error(format!(
                    "读取提示词预设失败：{error}"
                ))))
            }
        },
    };
    let glossary_from_name = match glossary_name.as_deref() {
        None => None,
        Some(selector) => match ctx.presets.find_glossary(selector) {
            Ok(Some(glossary)) => Some(glossary.content),
            Ok(None) => {
                return Ok(Ok(ToolOutcome::Error(format!(
                    "未知术语表：{selector}"
                ))))
            }
            Err(error) => {
                return Ok(Ok(ToolOutcome::Error(format!(
                    "读取术语表失败：{error}"
                ))))
            }
        },
    };

    let custom_has_content = custom_style_prompt
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty());
    let style_prompt = if custom_has_content {
        None
    } else {
        preset_content
    };
    let mut glossary_parts: Vec<String> = Vec::new();
    if let Some(content) = glossary_from_name {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            glossary_parts.push(trimmed.to_string());
        }
    }
    if let Some(content) = inline_glossary.as_deref() {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            glossary_parts.push(trimmed.to_string());
        }
    }
    let glossary = if glossary_parts.is_empty() {
        None
    } else {
        Some(glossary_parts.join("\n"))
    };

    let mut input = AiTranslateJobInput::default();
    input.srt = srt;
    input.profile_id_or_name = profile;
    input.prompt_preset = prompt_preset;
    input.custom_style_prompt = custom_style_prompt;
    input.glossary_name = glossary_name;
    input.inline_glossary = inline_glossary;
    if let Some(target_language) = target_language {
        input.target_language = target_language;
    }
    if let Some(output_mode) = output_mode {
        input.output_mode = output_mode;
    }
    if let Some(bilingual_order) = bilingual_order {
        input.bilingual_order = bilingual_order;
    }
    if let Some(strip) = strip_chinese_punctuation {
        input.strip_chinese_punctuation = strip;
    }
    if let Some(strip) = strip_filler_words {
        input.strip_filler_words = strip;
    }
    if let Some(batch_size) = batch_size {
        input.batch_size = batch_size;
    }
    if let Some(concurrency) = concurrency {
        input.concurrency = concurrency;
    }
    if let Some(context_lines) = context_lines {
        input.context_lines = context_lines;
    }
    if let Some(context_after_lines) = context_after_lines {
        input.context_after_lines = context_after_lines;
    }
    input.idempotency_key = idempotency_key;

    let requirements = if requires_file_access {
        requirements_with_file_access(McpPermissionTier::AiTools)
    } else {
        requirements_with_ai_tools()
    };
    if let Err(reject) = control.try_admit_side_effect(requirements, None) {
        return Err(side_effect_reject_to_abort(reject));
    }
    let ai_jobs = Arc::clone(&ctx.ai_jobs);
    let created = control
        .execute_authorized_commit(requirements, move || {
            ai_jobs.create_translate_job(input, config, style_prompt, glossary)
        })
        .map_err(side_effect_reject_to_abort)?;
    match created {
        Ok(snapshot) => Ok(to_json(snapshot).map(ToolOutcome::SuccessJson)),
        Err(error) => Ok(Ok(ToolOutcome::Error(format!(
            "创建 AI 翻译任务失败：{error}"
        )))),
    }
}

fn tool_ai_get_job(ctx: &McpContext, args: &Value) -> Result<ToolOutcome, RpcError> {
    let job_id = (|| -> Result<String, RpcError> {
        reject_unknown_args(args, &["jobId"])?;
        required_string_arg(args, &["jobId"])
    })()?;
    match ctx.ai_jobs.get_job(&job_id) {
        Some(snapshot) => Ok(ToolOutcome::SuccessJson(to_json(snapshot)?)),
        None => Ok(ToolOutcome::Error(format!(
            "AI 任务不存在或已过期：{job_id}"
        ))),
    }
}

fn ai_status_name(status: crate::ai_jobs::AiJobStatus) -> String {
    serde_json::to_value(status)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| format!("{status:?}"))
}

fn ai_result_too_large_error(
    job_id: &str,
    job_kind: AiJobKind,
    variant: &str,
    size_bytes: usize,
) -> Value {
    let suggested_variant = match variant {
        "all" => match job_kind {
            AiJobKind::AiReview => "reviewed",
            AiJobKind::AiTranslate => "primary",
        },
        explicit => explicit,
    };
    let file_name = "ai-result.srt";
    let export_arguments = json!({
        "aiJobId": job_id,
        "variant": suggested_variant,
        "fileName": file_name,
    });
    let message = format!(
        "AI 任务结果内联序列化大小 {size_bytes} 字节超过上限 {MAX_AI_RESULT_INLINE_BYTES} 字节"
    );
    json!({
        "error": message,
        "code": "result_too_large",
        "jobId": job_id,
        "aiJobId": job_id,
        "requestedVariant": variant,
        "variant": suggested_variant,
        "fileName": file_name,
        "sizeBytes": size_bytes,
        "maxInlineBytes": MAX_AI_RESULT_INLINE_BYTES,
        "exportArguments": export_arguments,
        "suggestions": [
            "设置 includeCues: false 仅获取字幕文本字段",
            "使用 cueOffset 与 cueLimit 分页读取 cues",
            format!(
                "或调用 subtitle_export_file(aiJobId=\"{job_id}\", variant=\"{suggested_variant}\", fileName=\"{file_name}\") 直接导出到文件"
            ),
            "subtitle_export_file 需要 local_process 权限（导出 AI 产物还需 ai_tools 权限），缺少权限时请先在 MCP 设置中开启",
        ],
    })
}

fn tool_ai_get_job_result(
    ctx: &McpContext,
    args: &Value,
) -> Result<ToolOutcome, RpcError> {
    let parsed = (|| -> Result<_, RpcError> {
        reject_unknown_args(
            args,
            &["jobId", "variant", "includeCues", "cueOffset", "cueLimit"],
        )?;
        let job_id = required_string_arg(args, &["jobId"])?;
        let variant = optional_string_arg(args, &["variant"])?
            .unwrap_or_else(|| "all".to_string());
        let include_cues = optional_bool_arg(args, "includeCues")?;
        let cue_offset = optional_usize_arg(args, "cueOffset")?.unwrap_or(0);
        let cue_limit = optional_usize_arg(args, "cueLimit")?;
        Ok((job_id, variant, include_cues, cue_offset, cue_limit))
    })();
    let (job_id, requested_variant, include_cues, cue_offset, cue_limit) = parsed?;
    if !matches!(
        requested_variant.as_str(),
        "all" | "primary" | "bilingual" | "target_only" | "reviewed"
    ) {
        return Err(RpcError::invalid_params(
            "variant 必须是 all、primary、bilingual、target_only 或 reviewed",
        ));
    }

    let payload = match ctx.ai_jobs.get_job_result(&job_id) {
        AiJobResultLookup::Ready(payload) => payload,
        AiJobResultLookup::NotReady(snapshot) => {
            return Ok(ToolOutcome::Error(format!(
                "AI 任务尚未完成，结果尚不可用（当前状态：{}）",
                ai_status_name(snapshot.status)
            )))
        }
        AiJobResultLookup::Expired(_) => {
            return Ok(ToolOutcome::Error(
                "AI 任务产物已过期或被清理，请重新运行任务".to_string(),
            ))
        }
        AiJobResultLookup::NotFound => {
            return Ok(ToolOutcome::Error(
                "AI 任务不存在或已过期".to_string(),
            ))
        }
    };
    let snapshot = match ctx.ai_jobs.get_job(&job_id) {
        Some(snapshot) => snapshot,
        None => {
            return Ok(ToolOutcome::Error(
                "AI 任务不存在或已过期".to_string(),
            ))
        }
    };

    let mut object = Map::new();
    object.insert("jobId".to_string(), Value::String(job_id.clone()));
    object.insert("kind".to_string(), to_json(snapshot.kind)?);
    object.insert("status".to_string(), to_json(snapshot.status)?);
    object.insert(
        "variant".to_string(),
        Value::String(requested_variant.clone()),
    );
    object.insert(
        "artifactId".to_string(),
        Value::String(payload.artifact_id),
    );
    object.insert("sizeBytes".to_string(), json!(payload.size_bytes));

    match payload.result {
        AiJobResultData::Review(result) => {
            if !matches!(
                requested_variant.as_str(),
                "all" | "reviewed" | "primary"
            ) {
                return Ok(ToolOutcome::Error(format!(
                    "审阅任务不支持 variant={requested_variant}"
                )));
            }
            object.insert(
                "reviewedSrt".to_string(),
                Value::String(result.reviewed_srt.clone()),
            );
            if requested_variant != "all" {
                object.insert("srt".to_string(), Value::String(result.reviewed_srt));
            }
            object.insert(
                "suggestions".to_string(),
                to_json(result.suggestions)?,
            );
            object.insert("appliedCount".to_string(), json!(result.applied_count));
            object.insert("totalCues".to_string(), json!(result.total_cues));
            object.insert("failedBatches".to_string(), json!(result.failed_batches));
        }
        AiJobResultData::Translate(result) => {
            if !matches!(
                requested_variant.as_str(),
                "all" | "primary" | "bilingual" | "target_only"
            ) {
                return Ok(ToolOutcome::Error(format!(
                    "翻译任务不支持 variant={requested_variant}"
                )));
            }
            let AiTranslateResult {
                target_only_srt,
                bilingual_srt,
                primary_srt,
                output_mode,
                translated_count,
                failed_count,
                total_cues,
                cues,
            } = result;
            match requested_variant.as_str() {
                "all" => {
                    object.insert(
                        "primarySrt".to_string(),
                        Value::String(primary_srt),
                    );
                    object.insert(
                        "bilingualSrt".to_string(),
                        Value::String(bilingual_srt),
                    );
                    object.insert(
                        "targetOnlySrt".to_string(),
                        Value::String(target_only_srt),
                    );
                }
                "primary" => {
                    object.insert(
                        "primarySrt".to_string(),
                        Value::String(primary_srt.clone()),
                    );
                    object.insert("srt".to_string(), Value::String(primary_srt));
                }
                "bilingual" => {
                    object.insert(
                        "bilingualSrt".to_string(),
                        Value::String(bilingual_srt.clone()),
                    );
                    object.insert("srt".to_string(), Value::String(bilingual_srt));
                }
                "target_only" => {
                    object.insert(
                        "targetOnlySrt".to_string(),
                        Value::String(target_only_srt.clone()),
                    );
                    object.insert("srt".to_string(), Value::String(target_only_srt));
                }
                _ => unreachable!("variant validated above"),
            }
            object.insert("outputMode".to_string(), to_json(output_mode)?);
            object.insert("translatedCount".to_string(), json!(translated_count));
            object.insert("failedCount".to_string(), json!(failed_count));
            object.insert("totalCues".to_string(), json!(total_cues));
            if include_cues {
                let total = cues.len();
                let offset = cue_offset.min(total);
                let remaining = total.saturating_sub(offset);
                let limit = cue_limit.unwrap_or(remaining);
                let end = offset.saturating_add(limit).min(total);
                let selected = cues.get(offset..end).unwrap_or(&[]);
                object.insert("cues".to_string(), to_json(selected)?);
                object.insert("cueOffset".to_string(), json!(cue_offset));
                if let Some(limit) = cue_limit {
                    object.insert("cueLimit".to_string(), json!(limit));
                }
            }
        }
    }

    let value = Value::Object(object);
    let serialized_len = serde_json::to_vec(&value)
        .map_err(|error| RpcError::internal(format!("序列化 AI 任务结果失败：{error}")))?
        .len();
    if serialized_len > MAX_AI_RESULT_INLINE_BYTES {
        return Ok(ToolOutcome::ErrorJson(ai_result_too_large_error(
            &job_id,
            snapshot.kind,
            &requested_variant,
            serialized_len,
        )));
    }
    Ok(ToolOutcome::SuccessJson(value))
}

fn tool_ai_cancel_job(
    ctx: &McpContext,
    args: &Value,
    control: &DispatchControl,
) -> Result<Result<ToolOutcome, RpcError>, AbortReason> {
    let parsed = (|| -> Result<String, RpcError> {
        reject_unknown_args(args, &["jobId"])?;
        required_string_arg(args, &["jobId"])
    })();
    let job_id = match parsed {
        Ok(job_id) => job_id,
        Err(err) => return Ok(Err(err)),
    };
    let requirements = AuthorizationRequirements::local_process_or_ai_tools();
    if let Err(reject) = control.try_admit_side_effect(requirements, None) {
        return Err(side_effect_reject_to_abort(reject));
    }
    let ai_jobs = Arc::clone(&ctx.ai_jobs);
    let id_for_commit = job_id.clone();
    let cancelled = control
        .execute_authorized_commit(requirements, move || {
            ai_jobs.cancel_job(&id_for_commit)
        })
        .map_err(side_effect_reject_to_abort)?;
    let (cancel_status, snapshot) = match cancelled {
        AiCancelResult::Cancelled(snapshot) => ("cancelled", snapshot),
        AiCancelResult::Cancelling(snapshot) => ("cancelling", snapshot),
        AiCancelResult::AlreadyTerminal(snapshot) => ("already_terminal", snapshot),
        AiCancelResult::NotFound => {
            return Ok(Ok(ToolOutcome::Error(format!(
                "AI 任务不存在或已过期：{job_id}"
            ))))
        }
    };
    Ok(to_json(json!({
        "cancelStatus": cancel_status,
        "snapshot": snapshot,
    }))
    .map(ToolOutcome::SuccessJson))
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
    let inline_ass = match optional_string_arg(args, &["assContent", "ass", "content"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let file_path = match optional_string_arg(args, &["filePath"]) {
        Ok(value) => value,
        Err(err) => return Ok(Err(err)),
    };
    let ass_content = match resolve_inline_or_file_subtitle_input(
        "subtitle_pgs_normalize_ass",
        inline_ass,
        file_path,
        McpPermissionTier::LocalProcess,
        control,
    )
    .await?
    {
        Ok(value) => value,
        Err(ResolvedInputError::Rpc(err)) => return Ok(Err(err)),
        Err(ResolvedInputError::Tool(outcome)) => return Ok(Ok(outcome)),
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
    pub(crate) before_publish_commit: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
    pub(crate) before_sync_dir: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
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

        pub(super) fn sync_dir(&self) {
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
            _bytes: &[u8],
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
            drop(file);
            if err.kind() == std::io::ErrorKind::AlreadyExists {
                return Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string());
            }
            Err(format!(
                "文件系统不支持原子独占发布（硬链接不可用）：{err}"
            ))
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
        FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ADD_FILE, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        FILE_TRAVERSE, SYNCHRONIZE,
    };

    const FILE_CREATE: u32 = 2;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_RENAME_INFORMATION_CLASS: u32 = 10;
    const ERROR_ALREADY_EXISTS: i32 = 183;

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
        fn NtSetInformationFile(
            file_handle: HANDLE,
            io_status_block: *mut IO_STATUS_BLOCK,
            file_information: *const c_void,
            length: u32,
            file_information_class: u32,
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

        pub(super) fn sync_dir(&self) {}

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
            let target_name = crate::mcp::fs_policy::validate_windows_relative_rename_name(
                target_name,
            )
            .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
            let dir_handle = self.dir_handle.as_raw_handle() as HANDLE;
            let dir_info = query_handle_info(dir_handle, "exports 目录")
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))?;
            if dir_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || dir_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
                || identity_from_info(&dir_info) != self.dir_id
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "exports 目录在提交前身份异常，拒绝重命名",
                ));
            }
            let utf16_name: Vec<u16> = target_name.encode_utf16().collect();
            let header_offset =
                std::mem::offset_of!(crate::mcp::fs_policy::NtFileRenameInformation, file_name);
            let (name_bytes, total_bytes) =
                crate::mcp::fs_policy::compute_file_rename_buffer_layout(
                    header_offset,
                    std::mem::size_of::<crate::mcp::fs_policy::NtFileRenameInformation>(),
                    utf16_name.len(),
                )
                .map_err(|message| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, message)
                })?;
            let u64_len = total_bytes.div_ceil(std::mem::size_of::<u64>());
            let mut buffer = vec![0u64; u64_len];
            unsafe {
                let info_ptr = buffer
                    .as_mut_ptr()
                    .cast::<crate::mcp::fs_policy::NtFileRenameInformation>();
                (*info_ptr).replace_if_exists = if replace_if_exists { 1 } else { 0 };
                (*info_ptr).root_directory = dir_handle;
                (*info_ptr).file_name_length = name_bytes;
                let dst = buffer
                    .as_mut_ptr()
                    .cast::<u8>()
                    .add(header_offset)
                    .cast::<u16>();
                std::ptr::copy_nonoverlapping(utf16_name.as_ptr(), dst, utf16_name.len());
            }
            let mut io_status = IO_STATUS_BLOCK {
                anonymous: IO_STATUS_BLOCK_0 { status: 0 },
                information: 0,
            };
            let status = unsafe {
                NtSetInformationFile(
                    file.as_raw_handle() as HANDLE,
                    &mut io_status,
                    buffer.as_ptr().cast::<c_void>(),
                    total_bytes as u32,
                    FILE_RENAME_INFORMATION_CLASS,
                )
            };
            if status >= 0 {
                Ok(())
            } else if status == STATUS_OBJECT_NAME_COLLISION {
                Err(std::io::Error::from_raw_os_error(ERROR_ALREADY_EXISTS))
            } else {
                let dos_err = unsafe { RtlNtStatusToDosError(status) };
                Err(std::io::Error::from_raw_os_error(dos_err as i32))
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

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::fs;
        use tempfile::tempdir;

        fn file_identity(path: &Path) -> WinFileIdentity {
            let file = File::open(path).unwrap();
            let info = query_handle_info(file.as_raw_handle() as HANDLE, "测试文件").unwrap();
            identity_from_info(&info)
        }

        #[test]
        fn windows_publish_overwrite_stays_bound_to_verified_dir_on_path_swap() {
            let dir = tempdir().unwrap();
            let data_dir = dir.path().join("data");
            let exports_dir = data_dir.join("exports");
            fs::create_dir_all(&exports_dir).unwrap();
            fs::write(exports_dir.join("same.srt"), b"ORIGINAL-INSIDE").unwrap();

            let stage_root = VerifiedExportsDir::open(&exports_dir, &data_dir).unwrap();
            let target_dir = VerifiedExportsDir::open(&exports_dir, &data_dir).unwrap();
            let (mut file, guard) = stage_root.create_temp_file(".export-test.tmp").unwrap();
            file.write_all(b"REPLACED-INSIDE").unwrap();
            file.sync_all().unwrap();

            let moved_dir = data_dir.join("exports-original");
            fs::rename(&exports_dir, &moved_dir).unwrap();
            fs::create_dir_all(&exports_dir).unwrap();
            let sentinel = exports_dir.join("same.srt");
            fs::write(&sentinel, b"SENTINEL-OUTSIDE").unwrap();
            let sentinel_id = file_identity(&sentinel);

            stage_root
                .publish_overwrite_into(&target_dir, file, guard, "same.srt")
                .unwrap();

            assert_eq!(fs::read(&sentinel).unwrap(), b"SENTINEL-OUTSIDE");
            assert_eq!(file_identity(&sentinel), sentinel_id);
            assert_eq!(
                fs::read(moved_dir.join("same.srt")).unwrap(),
                b"REPLACED-INSIDE"
            );
            let leftovers: Vec<String> = fs::read_dir(&moved_dir)
                .unwrap()
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| name.starts_with(".export-"))
                .collect();
            assert!(leftovers.is_empty(), "不应残留临时文件：{leftovers:?}");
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

        pub(super) fn sync_dir(&self) {}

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
            _bytes: &[u8],
        ) -> Result<(), String> {
            drop(file);
            let target = target_dir.root().join(target_name);
            match std::fs::hard_link(&guard.path, &target) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    Err("目标文件已存在；如需覆盖请显式传入 overwrite=true".to_string())
                }
                Err(error) => Err(format!(
                    "文件系统不支持原子独占发布（硬链接不可用）：{error}"
                )),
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

enum ExportCommitTarget {
    Existing,
    New(VerifiedExportsDir),
}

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

    // 最终发布锁前钩子：测试可在此暂停并撤销策略，随后的提交锁将拒绝发布
    // 并保留调用方 guard 对暂存文件的清理能力。
    #[cfg(test)]
    if let Some(hooks) = test_hooks.as_ref() {
        if let Some(before_publish) = hooks.before_publish_commit.as_ref() {
            before_publish(&exports_dir);
        }
    }

    #[cfg(test)]
    let mut commit_approved = false;
    let committed = control.execute_authorized_commit(
        AuthorizationRequirements::local_process(),
        || -> Result<(Value, ExportCommitTarget), ExportStepError> {
            let mut commit_guard = commit_gate.try_begin_commit_tokio(control.deadline)?;
            #[cfg(test)]
            {
                commit_approved = true;
            }
            // 闸门锁内仅做原子目录项发布；目录 fsync 与后续钩子均移到锁外执行。
            let publish_result: Result<(PathBuf, Option<VerifiedExportsDir>), String> =
                match existing_exports_dir.as_ref() {
                    Some(dir) => {
                        let res = if overwrite {
                            stage_root.publish_overwrite_into(dir, file, temp_guard, &file_name)
                        } else {
                            stage_root.publish_create_new_into(
                                dir,
                                file,
                                temp_guard,
                                &file_name,
                                &bytes,
                            )
                        };
                        res.map(|()| (dir.root().join(&file_name), None))
                    }
                    None => match VerifiedExportsDir::ensure_and_open(
                        &exports_dir,
                        &ctx.paths.data_dir,
                    ) {
                        Ok(dir) => match dir.verify_target_slot(&file_name, overwrite) {
                            Ok(()) => {
                                let res = if overwrite {
                                    stage_root.publish_overwrite_into(
                                        &dir,
                                        file,
                                        temp_guard,
                                        &file_name,
                                    )
                                } else {
                                    stage_root.publish_create_new_into(
                                        &dir,
                                        file,
                                        temp_guard,
                                        &file_name,
                                        &bytes,
                                    )
                                };
                                res.map(|()| (dir.root().join(&file_name), Some(dir)))
                            }
                            Err(message) => Err(message),
                        },
                        Err(message) => Err(message),
                    },
                };

            match publish_result {
                Ok((saved, new_target_dir)) => {
                    let payload = json!({
                        "savedPath": saved.to_string_lossy(),
                        "sizeBytes": bytes.len() as u64,
                        "fileName": file_name
                    });
                    let target = match new_target_dir {
                        Some(dir) => ExportCommitTarget::New(dir),
                        None => ExportCommitTarget::Existing,
                    };
                    commit_gate.finish_commit(ExportCommitOutcome::Ok(payload.clone()));
                    commit_guard.finished = true;
                    Ok((payload, target))
                }
                Err(message) => {
                    commit_gate.finish_commit(ExportCommitOutcome::Err(message.clone()));
                    commit_guard.finished = true;
                    Err(ExportStepError::Message(message))
                }
            }
        },
    );

    let commit_result = match committed {
        Ok(result) => result,
        Err(SideEffectReject::Unauthorized) => return Err(ExportStepError::Unauthorized),
        Err(SideEffectReject::Cancelled) => return Err(ExportStepError::Cancelled),
        Err(SideEffectReject::Timeout) => return Err(ExportStepError::Timeout),
        Err(SideEffectReject::Commit(message)) => {
            return Err(ExportStepError::Message(message))
        }
    };

    let result = match commit_result {
        Ok((payload, target)) => {
            let target_dir = match &target {
                ExportCommitTarget::Existing => existing_exports_dir
                    .as_ref()
                    .expect("existing exports dir must be initialized"),
                ExportCommitTarget::New(dir) => dir,
            };
            #[cfg(test)]
            if let Some(hooks) = test_hooks.as_ref() {
                if let Some(before_sync) = hooks.before_sync_dir.as_ref() {
                    before_sync(&exports_dir);
                }
            }
            // 目录 fsync 在闸门锁释放后执行：撤销无需等待慢 I/O，已提交结果不受影响。
            target_dir.sync_dir();
            Ok(payload)
        }
        Err(error) => Err(error),
    };

    // 提交已批准后钩子位于提交锁之外：允许超时/停服在真实提交完成后跟踪并
    // 返回真实结果，同时不会阻塞撤销/停服获取闸门锁。
    #[cfg(test)]
    if commit_approved {
        if let Some(hooks) = test_hooks.as_ref() {
            if let Some(after_approved) = hooks.after_commit_approved.as_ref() {
                after_approved(&exports_dir);
            }
        }
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::AtomicUsize;

    use crate::ai_jobs::{AiJobLimits, AiJobManager, AiJobSnapshot, AiJobStatus, AiLlmExecutor};
    use crate::llm::{LlmError, LlmRequest, LlmResponse};
    use crate::vault::{
        CustomPromptTemplate, SyncedGlossary, VaultLlmConfig, VaultLlmProfile,
        VaultMigrationPayload,
    };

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
        let ctx = McpContext::for_test("1.0.0-test", paths, pgs);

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
        protocol_test_context_with_limits_and_renderer(
            crate::pgs::PgsLimits::default(),
            renderer,
        )
    }

    fn protocol_test_context_with_limits_and_renderer(
        limits: crate::pgs::PgsLimits,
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
            limits,
            engine_config,
            renderer,
        ));
        let ctx = McpContext::for_test("1.0.0-test", paths, pgs);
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

    fn gated_control_with_policy(
        root_cancel: CancelSource,
        policy: McpPolicySnapshot,
    ) -> (Arc<AuthAdmissionGate>, DispatchControl) {
        let generation = policy.generation;
        let gate = Arc::new(AuthAdmissionGate::new_with_policy(root_cancel, policy.clone()));
        let request_cancel = gate
            .admit_request_with_policy(generation, &policy)
            .expect("admit request");
        let control = DispatchControl::new_with_policy(
            Arc::new(Semaphore::new(MAX_BLOCKING_TASKS)),
            request_cancel,
            Duration::from_secs(60),
            Arc::clone(&gate),
            generation,
            policy,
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
            Some(25)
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

        let expected: [(&str, McpAccessMode, McpPermissionTier, bool, bool, bool); 25] = [
            ("subtitle_app_info", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_list_fonts", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_pgs_capabilities", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_pgs_check_fonts", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_pgs_get_job", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_clean_srt", ReadWrite, McpPermissionTier::LocalProcess, true, false, false),
            ("subtitle_srt_to_ass", ReadWrite, McpPermissionTier::LocalProcess, true, false, false),
            ("subtitle_pgs_normalize_ass", ReadWrite, McpPermissionTier::LocalProcess, true, false, false),
            ("subtitle_pgs_create_job", ReadWrite, McpPermissionTier::LocalProcess, false, false, false),
            ("subtitle_pgs_cancel_job", ReadWrite, McpPermissionTier::LocalProcess, false, true, false),
            ("subtitle_pgs_save_job_sup", ReadWrite, McpPermissionTier::LocalProcess, false, true, false),
            ("subtitle_list_style_presets", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_save_style_preset", ReadWrite, McpPermissionTier::LocalProcess, false, false, false),
            ("subtitle_delete_style_preset", ReadWrite, McpPermissionTier::LocalProcess, false, true, false),
            ("subtitle_validate_timeline", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_adjust_timeline", ReadWrite, McpPermissionTier::LocalProcess, false, false, false),
            ("subtitle_derive_bilingual", ReadWrite, McpPermissionTier::LocalProcess, false, true, false),
            ("subtitle_video_probe", ReadOnly, McpPermissionTier::ReadInfo, true, false, true),
            ("subtitle_export_file", ReadWrite, McpPermissionTier::LocalProcess, false, true, false),
            ("subtitle_ai_list_profiles", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_ai_create_review_job", ReadWrite, McpPermissionTier::AiTools, false, false, false),
            ("subtitle_ai_create_translate_job", ReadWrite, McpPermissionTier::AiTools, false, false, false),
            ("subtitle_ai_get_job", ReadOnly, McpPermissionTier::ReadInfo, true, false, false),
            ("subtitle_ai_get_job_result", ReadWrite, McpPermissionTier::AiTools, true, false, false),
            ("subtitle_ai_cancel_job", ReadWrite, McpPermissionTier::LocalProcess, false, true, false),
        ];
        let tools = tool_infos();
        assert_eq!(tools.len(), 25);
        for (name, access, tier, read_only_hint, destructive_hint, requires_file_access) in expected {
            let tool = tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("missing tool {name}"));
            assert_eq!(tool.annotations.read_only_hint, read_only_hint);
            assert_eq!(tool.annotations.destructive_hint, destructive_hint);
            assert_eq!(tool_required_access(name), Some(access));
            let requirements = tool_authorization_requirements(name).unwrap();
            assert_eq!(requirements.base_tier, tier);
            assert_eq!(requirements.requires_file_access, requires_file_access);
            assert!(!requirements.requires_output_dir);
            let json = serde_json::to_value(tool).unwrap();
            assert_eq!(json["annotations"]["readOnlyHint"], read_only_hint);
            assert_eq!(json["annotations"]["destructiveHint"], destructive_hint);
        }
        assert_eq!(tool_required_access("subtitle_missing"), None);
        assert_eq!(tool_authorization_requirements("subtitle_missing"), None);
        let cancel_req = tool_authorization_requirements("subtitle_ai_cancel_job").unwrap();
        assert_eq!(cancel_req.base_tier, McpPermissionTier::LocalProcess);
        assert_eq!(cancel_req.alternate_base_tier, Some(McpPermissionTier::AiTools));
        assert!(cancel_req.is_satisfied_by(&McpPermissions {
            read_info: true,
            local_process: false,
            ai_tools: true,
            file_access: false,
        }));
        assert!(!cancel_req.is_satisfied_by(&McpPermissions {
            read_info: true,
            local_process: false,
            ai_tools: false,
            file_access: true,
        }));

        let catalog = tool_catalog_items();
        assert_eq!(catalog.len(), 25);
        for (name, access, tier, _, _, _) in expected {
            let item = catalog.iter().find(|item| item.name == name).unwrap();
            assert_eq!(item.access, access);
            assert_eq!(item.tier, tier);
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

        // 只读模式同样必须拒绝保存自定义样式预设且无副作用。
        let (_, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_save_style_preset",
                    "arguments": {"zh": {"scaleX": 88}}
                }
            }),
        )
        .await;
        let result = &body.unwrap()["result"];
        assert_eq!(result["isError"], true, "{result}");
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("subtitle_save_style_preset"), "{text}");
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 0);
        assert!(snapshot.custom_ass_style.is_none());
    }

    #[tokio::test]
    async fn policy_snapshot_gates_read_info_and_local_process_tools() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);

        // 仅 read_info：读信息工具放行，local_process 工具被明确拒绝且无副作用。
        let read_only_permissions = McpPermissions {
            read_info: true,
            local_process: false,
            ai_tools: false,
            file_access: false,
        };
        let policy = McpPolicySnapshot::new(read_only_permissions, Vec::new(), 1);
        let (_gate, control) = gated_control_with_policy(CancelSource::new(), policy);

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "subtitle_app_info", "arguments": {}}
            }),
        )
        .await;
        assert_eq!(status, 200);
        let result = &body.unwrap()["result"];
        assert_eq!(result["isError"], false);
        let text = result["content"][0]["text"].as_str().unwrap();
        let info: Value = serde_json::from_str(text).unwrap();
        assert_eq!(info["appVersion"], "1.0.0-test");

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"content": "1\n00:00:01,000 --> 00:00:02,000\nhello"}}
            }),
        )
        .await;
        assert_eq!(status, 200);
        let result = &body.unwrap()["result"];
        assert_eq!(result["isError"], true);
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("subtitle_clean_srt"), "{text}");
        assert!(text.contains("local_process"), "{text}");
        assert!(text.contains("只读"), "{text}");

        // local_process: false 时 subtitle_save_style_preset 必须被拒绝且零副作用。
        let (_, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_save_style_preset",
                    "arguments": {"zh": {"scaleX": 88}}
                }
            }),
        )
        .await;
        let result = &body.unwrap()["result"];
        assert_eq!(result["isError"], true, "{result}");
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("subtitle_save_style_preset"), "{text}");
        assert!(text.contains("local_process"), "{text}");
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 0);
        assert!(snapshot.custom_ass_style.is_none());

        // 同时拥有 read_info + local_process：两类工具均可调用。
        let rw_policy = McpPolicySnapshot::new(McpPermissions::default(), Vec::new(), 1);
        let (_gate, control) = gated_control_with_policy(CancelSource::new(), rw_policy);
        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "subtitle_clean_srt", "arguments": {"content": "1\n00:00:01,000 --> 00:00:02,000\nhello"}}
            }),
        )
        .await;
        assert_eq!(status, 200);
        let result = &body.unwrap()["result"];
        assert_eq!(result["isError"], false);
    }

    #[tokio::test]
    async fn local_process_revocation_blocks_commit_gate_export() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "LOCAL-REVOKED").await;
        let policy = McpPolicySnapshot::new(McpPermissions::default(), Vec::new(), 1);
        let (gate, control) = gated_control_with_policy(CancelSource::new(), policy);
        let gate_hook = Arc::clone(&gate);
        set_export_test_hooks(
            &job_id,
            ExportTestHooks {
                during_precheck: Some(Arc::new(move |_| {
                    // 同代次仅撤掉 local_process，CommitGate 准入必须拒绝提交。
                    gate_hook.advance_policy(McpPolicySnapshot::new(
                        McpPermissions {
                            read_info: true,
                            local_process: false,
                            ai_tools: false,
                            file_access: false,
                        },
                        Vec::new(),
                        1,
                    ));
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
                    "arguments": {"id": job_id, "fileName": "LOCAL-REVOKED.sup"}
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
                .join("exports/LOCAL-REVOKED.sup")
                .exists(),
            "local_process 撤销后 CommitGate 不得发布导出文件"
        );
        assert!(
            !ctx.paths.data_dir.join("exports").exists(),
            "local_process 撤销后不得创建 exports 目录"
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
    async fn revoked_before_commit_blocks_export_at_precheck_and_before_publish_lock() {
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

        // 撤销发生在最终发布锁之前（before_publish_commit 钩子此时尚未持锁）：
        // 提交闭包必须拿到锁后复核到 live policy 已撤销，拒绝发布且不创建目标文件。
        {
            let job_id = create_completed_pgs_job(&ctx, "REVOKE-BEFORE-PUBLISH").await;
            let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
            let gate_hook = Arc::clone(&gate);
            set_export_test_hooks(
                &job_id,
                ExportTestHooks {
                    before_publish_commit: Some(Arc::new(move |_| {
                        gate_hook
                            .replace_auth_snapshot(McpAuthSnapshot::new_with_permissions(
                                "token",
                                McpPermissions {
                                    read_info: true,
                                    local_process: false,
                                    ai_tools: false,
                                    file_access: false,
                                },
                                Vec::new(),
                                Vec::new(),
                            ))
                            .expect("replace auth snapshot");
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
                        "arguments": {"id": job_id, "fileName": "REVOKE-BEFORE-PUBLISH.sup"}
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
                    .join("exports/REVOKE-BEFORE-PUBLISH.sup")
                    .exists(),
                "最终发布锁前撤销 local_process 不得发布目标 .sup 文件"
            );
            assert!(
                !ctx.paths.data_dir.join("exports").exists(),
                "最终发布锁前撤销不得创建 exports 目录"
            );
            assert_eq!(
                std::fs::read_dir(&ctx.paths.data_dir)
                    .unwrap()
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().starts_with(".export-"))
                    .count(),
                0,
                "拒绝提交后必须清理暂存临时文件"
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
    async fn pgs_cancel_job_revocation_before_commit_lock_preserves_job_status() {
        let blocking_renderer: crate::pgs::PgsRenderer =
            Arc::new(|context: crate::pgs::PgsRenderContext| {
                Box::pin(async move {
                    let mut cancel = context.cancel.clone();
                    let _ = cancel.changed().await;
                    Err(crate::pgs::PgsEngineError::new(
                        crate::pgs::PgsEngineErrorCode::EngineCancelled,
                        "渲染任务已取消",
                    ))
                })
            });
        let (_dir, ctx) = protocol_test_context_with_renderer(Some(blocking_renderer));
        let job = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: "CANCEL-RACE".to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create job directly");
        let job_id = job.id;
        let status_before = ctx.pgs.get_job(&job_id).expect("job snapshot").status;
        assert_eq!(status_before, crate::pgs::PgsJobStatus::Rendering);

        let (gate, mut control) =
            gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        control.before_commit_lock_hook = Some(Arc::new(move || {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = release_rx.lock().unwrap().take() {
                let _ = rx.recv();
            }
        }));

        let ctx_worker = ctx.clone();
        let control_worker = control.clone();
        let job_id_worker = job_id.clone();
        let worker = std::thread::spawn(move || {
            tool_pgs_cancel_job(
                &ctx_worker,
                &json!({"id": job_id_worker}),
                &control_worker,
            )
        });

        entered_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("cancel_job 未在最终提交锁前暂停");
        // 初始准入检查已通过；在最终提交锁之前撤销 local_process。
        gate.advance_policy(McpPolicySnapshot::new(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: false,
            },
            Vec::new(),
            1,
        ));
        release_tx.send(()).expect("放行 cancel_job 提交");
        let result = worker.join().expect("cancel_job worker join");
        assert_eq!(result.unwrap_err(), AbortReason::Unauthorized);

        let after = ctx.pgs.get_job(&job_id).expect("job snapshot after reject");
        assert_eq!(after.status, status_before, "未授权取消不得改变任务状态");
        assert_eq!(after.finished_at, None, "未授权取消不得写入完成时间");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn export_commit_sync_dir_runs_after_gate_lock_released() {
        let (_dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "SYNC-AFTER-LOCK").await;
        let (gate, control) = gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        set_export_test_hooks(
            &job_id,
            ExportTestHooks {
                before_sync_dir: Some(Arc::new(move |_| {
                    if let Some(tx) = entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_rx.lock().unwrap().take() {
                        let _ = rx.recv_timeout(Duration::from_secs(5));
                    }
                })),
                ..Default::default()
            },
        );

        let ctx_worker = ctx.clone();
        let control_worker = control.clone();
        let job_id_worker = job_id.clone();
        let worker = tokio::spawn(async move {
            run_rpc(
                &ctx_worker,
                &control_worker,
                json!({
                    "jsonrpc": "2.0",
                    "id": 77,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_pgs_save_job_sup",
                        "arguments": {"id": job_id_worker, "fileName": "SYNC-AFTER-LOCK.sup"}
                    }
                }),
            )
            .await
        });

        entered_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("导出未在持锁发布后暂停于 sync_dir 钩子");
        let (revoked_tx, revoked_rx) = std::sync::mpsc::channel();
        let gate_revoke = Arc::clone(&gate);
        let revoke_thread = std::thread::spawn(move || {
            let result = gate_revoke.replace_auth_snapshot(McpAuthSnapshot::new_with_permissions(
                "token",
                McpPermissions {
                    read_info: true,
                    local_process: false,
                    ai_tools: false,
                    file_access: false,
                },
                Vec::new(),
                Vec::new(),
            ));
            let _ = revoked_tx.send(result.map(|_| ()));
        });
        let revoke_result = revoked_rx.recv_timeout(Duration::from_secs(2));
        let _ = release_tx.send(());
        let _ = revoke_thread.join();
        let (status, body) = worker.await.expect("export worker join");
        clear_export_test_hooks(&job_id);
        let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while control.blocking_permits.available_permits() < MAX_BLOCKING_TASKS {
            assert!(
                tokio::time::Instant::now() < cleanup_deadline,
                "等待导出阻塞工作清理超时"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        revoke_result
            .expect("撤销被持锁后的 sync_dir 钩子阻塞")
            .expect("replace auth snapshot");
        assert_eq!(status, 200);
        let body = body.expect("response body");
        assert_eq!(body["result"]["isError"], false, "{body}");
        let content = std::fs::read(ctx.paths.data_dir.join("exports/SYNC-AFTER-LOCK.sup"))
            .expect("读取已发布导出文件");
        assert_eq!(content, b"SUP-DATA");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pgs_cancel_job_cleanup_runs_after_gate_lock_released() {
        let blocking_renderer: crate::pgs::PgsRenderer =
            Arc::new(|context: crate::pgs::PgsRenderContext| {
                Box::pin(async move {
                    let mut cancel = context.cancel.clone();
                    let _ = cancel.changed().await;
                    Err(crate::pgs::PgsEngineError::new(
                        crate::pgs::PgsEngineErrorCode::EngineCancelled,
                        "渲染任务已取消",
                    ))
                })
            });
        let (_dir, ctx) = protocol_test_context_with_renderer(Some(blocking_renderer));
        let running = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: "CLEANUP-RUNNING".to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create running job");
        let queued = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: "CLEANUP-QUEUED".to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create queued job");
        assert_eq!(
            ctx.pgs.get_job(&running.id).expect("running snapshot").status,
            crate::pgs::PgsJobStatus::Rendering
        );
        assert_eq!(
            ctx.pgs.get_job(&queued.id).expect("queued snapshot").status,
            crate::pgs::PgsJobStatus::Queued
        );
        let queued_id = queued.id;

        let (gate, mut control) =
            gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        control.before_cancel_cleanup_hook = Some(Arc::new(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = release_rx.lock().unwrap().take() {
                let _ = rx.recv_timeout(Duration::from_secs(5));
            }
        }));

        let ctx_worker = ctx.clone();
        let control_worker = control.clone();
        let queued_id_worker = queued_id.clone();
        let runtime = tokio::runtime::Handle::current();
        let worker = std::thread::spawn(move || {
            let _runtime_guard = runtime.enter();
            tool_pgs_cancel_job(
                &ctx_worker,
                &json!({"id": queued_id_worker}),
                &control_worker,
            )
        });

        entered_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("取消任务未在持锁状态转换后暂停于清理钩子");
        let (revoked_tx, revoked_rx) = std::sync::mpsc::channel();
        let gate_revoke = Arc::clone(&gate);
        let revoke_thread = std::thread::spawn(move || {
            let result = gate_revoke.replace_auth_snapshot(McpAuthSnapshot::new_with_permissions(
                "token",
                McpPermissions {
                    read_info: true,
                    local_process: false,
                    ai_tools: false,
                    file_access: false,
                },
                Vec::new(),
                Vec::new(),
            ));
            let _ = revoked_tx.send(result.map(|_| ()));
        });
        let revoke_result = revoked_rx.recv_timeout(Duration::from_secs(2));
        let _ = release_tx.send(());
        let _ = revoke_thread.join();
        let cancel_result = worker.join().expect("cancel worker join");

        revoke_result
            .expect("撤销被持锁后的 remove_dir_all 清理钩子阻塞")
            .expect("replace auth snapshot");
        let outcome = cancel_result
            .expect("cancel worker abort")
            .expect("cancel rpc result");
        match outcome {
            ToolOutcome::SuccessJson(snapshot) => {
                assert_eq!(snapshot["id"], queued_id.as_str());
                assert_eq!(snapshot["status"], "cancelled");
            }
            ToolOutcome::Error(message) => panic!("取消应成功，实际错误：{message}"),
            ToolOutcome::ErrorJson(value) => panic!("取消应成功，实际错误：{value}"),
        }
        let after = ctx.pgs.get_job(&queued_id).expect("job snapshot after cancel");
        assert_eq!(after.status, crate::pgs::PgsJobStatus::Cancelled);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pgs_cancel_job_evicted_terminal_cleanup_runs_after_gate_lock_released() {
        let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter_clone = Arc::clone(&counter);
        let renderer: crate::pgs::PgsRenderer =
            Arc::new(move |context: crate::pgs::PgsRenderContext| {
                let idx = counter_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async move {
                    let _ = std::fs::create_dir_all(&context.work_dir);
                    if idx == 0 {
                        let output_path = context.work_dir.join("old.sup");
                        let _ = std::fs::write(&output_path, b"OLD-SUP");
                        Ok(crate::pgs::EngineRenderResult {
                            output_path,
                            size_bytes: 7,
                        })
                    } else {
                        let mut cancel = context.cancel.clone();
                        let _ = cancel.changed().await;
                        Err(crate::pgs::PgsEngineError::new(
                            crate::pgs::PgsEngineErrorCode::EngineCancelled,
                            "渲染任务已取消",
                        ))
                    }
                })
            });
        let limits = crate::pgs::PgsLimits {
            max_terminal_jobs: 1,
            ..crate::pgs::PgsLimits::default()
        };
        let (_dir, ctx) = protocol_test_context_with_limits_and_renderer(limits, Some(renderer));

        let old_done = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: "EVICT-OLD-DONE".to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create old done job");
        let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if ctx
                .pgs
                .peek_job_readonly(&old_done.id)
                .is_some_and(|snapshot| snapshot.status == crate::pgs::PgsJobStatus::Done)
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < wait_deadline,
                "等待前置完成任务超时"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let old_done_dir = ctx.paths.pgs_tmp_dir.join(&old_done.id);
        assert!(old_done_dir.exists(), "前置完成任务目录应已在磁盘存在");
        // 确保新取消任务的时间戳严格晚于前置完成任务，稳定触发旧终态记录淘汰。
        tokio::time::sleep(Duration::from_millis(5)).await;

        let running = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: "EVICT-RUNNING".to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create running job");
        let running_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if ctx
                .pgs
                .peek_job_readonly(&running.id)
                .is_some_and(|snapshot| snapshot.status == crate::pgs::PgsJobStatus::Rendering)
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < running_deadline,
                "等待运行中任务启动超时"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let queued = ctx
            .pgs
            .create_job(crate::pgs::PgsJobInput {
                ass_content: protocol_sample_ass(),
                base_name: "EVICT-QUEUED".to_string(),
                engine: crate::pgs::PgsEngineId::Mkvtool,
                resolution: crate::pgs::PgsResolution::P1920x1080,
                fps: crate::pgs::PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("create queued job");
        assert_eq!(
            ctx.pgs
                .peek_job_readonly(&queued.id)
                .expect("queued snapshot")
                .status,
            crate::pgs::PgsJobStatus::Queued
        );
        let queued_id = queued.id;
        let queued_dir = ctx.paths.pgs_tmp_dir.join(&queued_id);
        std::fs::create_dir_all(&queued_dir).expect("create queued work dir");
        std::fs::write(queued_dir.join("staged.ass"), b"staged").expect("write queued dummy file");
        assert!(queued_dir.exists());

        let (gate, mut control) =
            gated_control(CancelSource::new(), 1, McpAccessMode::ReadWrite);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        let hook_evicted_dir = old_done_dir.clone();
        let hook_seen_dirs = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
        let hook_seen_dirs_clone = Arc::clone(&hook_seen_dirs);
        control.before_cancel_cleanup_hook = Some(Arc::new(move |dir| {
            hook_seen_dirs_clone.lock().unwrap().push(dir.to_path_buf());
            if dir == hook_evicted_dir.as_path() {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().unwrap().take() {
                    let _ = rx.recv_timeout(Duration::from_secs(5));
                }
            }
        }));

        let ctx_worker = ctx.clone();
        let control_worker = control.clone();
        let queued_id_worker = queued_id.clone();
        let runtime = tokio::runtime::Handle::current();
        let worker = std::thread::spawn(move || {
            let _runtime_guard = runtime.enter();
            tool_pgs_cancel_job(
                &ctx_worker,
                &json!({"id": queued_id_worker}),
                &control_worker,
            )
        });

        entered_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("取消任务未在释放闸门锁后暂停于淘汰目录清理钩子");
        assert!(
            old_done_dir.exists(),
            "释放清理钩子前被淘汰的历史终态目录尚未删除"
        );
        let (revoked_tx, revoked_rx) = std::sync::mpsc::channel();
        let gate_revoke = Arc::clone(&gate);
        let revoke_thread = std::thread::spawn(move || {
            let result = gate_revoke.replace_auth_snapshot(McpAuthSnapshot::new_with_permissions(
                "token",
                McpPermissions {
                    read_info: true,
                    local_process: false,
                    ai_tools: false,
                    file_access: false,
                },
                Vec::new(),
                Vec::new(),
            ));
            let _ = revoked_tx.send(result.map(|_| ()));
        });
        let revoke_result = revoked_rx.recv_timeout(Duration::from_secs(2));
        revoke_result
            .expect("撤销被淘汰终态目录清理钩子阻塞")
            .expect("replace auth snapshot");
        let _ = release_tx.send(());
        let _ = revoke_thread.join();
        let cancel_result = worker.join().expect("cancel worker join");

        let outcome = cancel_result
            .expect("cancel worker abort")
            .expect("cancel rpc result");
        match outcome {
            ToolOutcome::SuccessJson(snapshot) => {
                assert_eq!(snapshot["id"], queued_id.as_str());
                assert_eq!(snapshot["status"], "cancelled");
            }
            ToolOutcome::Error(message) => panic!("取消应成功，实际错误：{message}"),
            ToolOutcome::ErrorJson(value) => panic!("取消应成功，实际错误：{value}"),
        }
        let after = ctx
            .pgs
            .peek_job_readonly(&queued_id)
            .expect("job snapshot after cancel");
        assert_eq!(after.status, crate::pgs::PgsJobStatus::Cancelled);
        assert!(
            ctx.pgs.peek_job_readonly(&old_done.id).is_none(),
            "历史终态任务记录应已被淘汰"
        );
        assert!(
            !old_done_dir.exists(),
            "被淘汰的历史终态工作目录应已在锁外删除"
        );
        assert!(
            !queued_dir.exists(),
            "被取消的排队任务工作目录应已在锁外删除"
        );
        let seen_dirs = hook_seen_dirs.lock().unwrap().clone();
        assert!(seen_dirs.contains(&old_done_dir));
        assert!(seen_dirs.contains(&queued_dir));
        assert_eq!(
            ctx.pgs
                .peek_job_readonly(&running.id)
                .expect("running snapshot")
                .status,
            crate::pgs::PgsJobStatus::Rendering
        );
        let _ = ctx.pgs.cancel_job(&running.id);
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
                // 首次保存在提交发布完成后才撤销后续代次，已完成结果必须保留。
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
                before_publish_commit: Some(Arc::new(move |exports_path| {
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

    async fn call_tool_result(
        ctx: &McpContext,
        control: &DispatchControl,
        name: &str,
        arguments: Value,
    ) -> Value {
        let (status, body) = run_rpc(
            ctx,
            control,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments}
            }),
        )
        .await;
        assert_eq!(status, 200);
        let body = body.expect("response body");
        assert!(
            body.get("error").is_none(),
            "工具 {name} 不应返回协议错误：{body}"
        );
        body["result"].clone()
    }

    async fn call_tool_protocol_error(
        ctx: &McpContext,
        control: &DispatchControl,
        name: &str,
        arguments: Value,
    ) -> (i64, String) {
        let (status, body) = run_rpc(
            ctx,
            control,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments}
            }),
        )
        .await;
        assert_eq!(status, 200);
        let body = body.expect("response body");
        let code = body["error"]["code"]
            .as_i64()
            .unwrap_or_else(|| panic!("expected JSON-RPC error, got {body}"));
        let message = body["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        (code, message)
    }

    fn success_payload(result: &Value) -> Value {
        assert_eq!(
            result["isError"].as_bool(),
            Some(false),
            "工具应成功：{result}"
        );
        let text = result["content"][0]["text"].as_str().expect("text content");
        serde_json::from_str(text).expect("tool payload JSON")
    }

    fn tool_error_text(result: &Value) -> String {
        assert_eq!(
            result["isError"].as_bool(),
            Some(true),
            "工具应失败：{result}"
        );
        result["content"][0]["text"]
            .as_str()
            .expect("error text")
            .to_string()
    }

    fn policy_control(
        permissions: McpPermissions,
        allowed: Vec<std::path::PathBuf>,
    ) -> DispatchControl {
        let policy = McpPolicySnapshot::new(permissions, allowed, 1);
        let (_gate, control) = gated_control_with_policy(CancelSource::new(), policy);
        control
    }

    fn full_file_permissions() -> McpPermissions {
        McpPermissions {
            read_info: true,
            local_process: true,
            ai_tools: false,
            file_access: true,
        }
    }

    fn local_no_file_permissions() -> McpPermissions {
        McpPermissions {
            read_info: true,
            local_process: true,
            ai_tools: false,
            file_access: false,
        }
    }

    const SAMPLE_SRT: &str = "1\n00:00:01,000 --> 00:00:02,000\nHello <i>world</i>\n";
    const SAMPLE_BILINGUAL_SRT: &str =
        "1\n00:00:01,000 --> 00:00:02,000\n你好，世界！\nHello world!\n";

    #[tokio::test]
    async fn style_presets_timeline_tools_and_srt_to_ass_preset() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());

        // 样式预设：内置 4 个 + 同步的自定义预设。
        let listed = success_payload(
            &call_tool_result(&ctx, &control, "subtitle_list_style_presets", json!({})).await,
        );
        assert_eq!(listed["count"].as_u64(), Some(4));
        let presets = listed["presets"].as_array().expect("presets array");
        for id in ["box", "cinematic", "default", "large"] {
            let item = presets
                .iter()
                .find(|item| item["id"] == id)
                .unwrap_or_else(|| panic!("missing builtin preset {id}"));
            assert_eq!(item["builtIn"], true);
        }
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        let mut custom = crate::presets::find_ass_style_preset("box")
            .expect("builtin box preset")
            .clone();
        custom.align = 8;
        ctx.presets
            .save_custom_ass_style(Some(custom), snapshot.revision)
            .expect("save custom preset");
        let listed_custom = success_payload(
            &call_tool_result(&ctx, &control, "subtitle_list_style_presets", json!({})).await,
        );
        assert_eq!(listed_custom["count"].as_u64(), Some(5));
        let custom_item = listed_custom["presets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "custom")
            .expect("custom preset entry");
        assert_eq!(custom_item["builtIn"], false);
        assert_eq!(custom_item["align"], 8);

        // 时间轴校验（内联）。
        let valid = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_validate_timeline",
                json!({"srt": SAMPLE_SRT}),
            )
            .await,
        );
        assert_eq!(valid["valid"], true);
        assert_eq!(valid["validCues"].as_u64(), Some(1));
        let invalid_srt = "1\n00:00:02,000 --> 00:00:01,000\nbad\n";
        let invalid = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_validate_timeline",
                json!({"srt": invalid_srt}),
            )
            .await,
        );
        assert_eq!(invalid["valid"], false);
        assert!(invalid["issueCount"].as_u64().unwrap_or(0) > 0);

        // 时间轴调整（内联偏移 + 负时间策略）。
        let adjusted = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_adjust_timeline",
                json!({"srt": SAMPLE_SRT, "offsetMs": 500}),
            )
            .await,
        );
        assert!(
            adjusted["srt"]
                .as_str()
                .unwrap()
                .contains("00:00:01,500 --> 00:00:02,500"),
            "adjusted={adjusted}"
        );
        assert_eq!(adjusted["outputCues"].as_u64(), Some(1));
        let dropped = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_adjust_timeline",
                json!({
                    "srt": SAMPLE_SRT,
                    "offsetMs": -5000,
                    "negativePolicy": "drop_cue"
                }),
            )
            .await,
        );
        assert_eq!(dropped["outputCues"].as_u64(), Some(0));
        assert_eq!(dropped["droppedCues"].as_u64(), Some(1));
        let negative_error = call_tool_result(
            &ctx,
            &control,
            "subtitle_adjust_timeline",
            json!({
                "srt": SAMPLE_SRT,
                "offsetMs": -5000,
                "negativePolicy": "error"
            }),
        )
        .await;
        assert_eq!(negative_error["isError"], true);

        // srt_to_ass：预设作为基底，显式 options 覆盖预设字段。
        let preset_ass = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_srt_to_ass",
                json!({"srt": SAMPLE_SRT, "preset": "default"}),
            )
            .await,
        );
        let preset_text = preset_ass["ass"].as_str().unwrap();
        assert!(preset_text.contains("PlayResX: 384"), "{preset_text}");
        assert!(preset_text.contains("Style: Default,Noto Sans SC,20,"), "{preset_text}");
        let overridden = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_srt_to_ass",
                json!({
                    "srt": SAMPLE_SRT,
                    "preset": "default",
                    "options": {"playResX": 1280, "primaryFontSize": 55}
                }),
            )
            .await,
        );
        let overridden_text = overridden["ass"].as_str().unwrap();
        assert!(overridden_text.contains("PlayResX: 1280"), "{overridden_text}");
        assert!(
            overridden_text.contains("Style: Default,Noto Sans SC,55,"),
            "{overridden_text}"
        );
        let unknown_preset = call_tool_result(
            &ctx,
            &control,
            "subtitle_srt_to_ass",
            json!({"srt": SAMPLE_SRT, "preset": "does-not-exist"}),
        )
        .await;
        assert_eq!(unknown_preset["isError"], true);
    }

    #[tokio::test]
    async fn save_style_preset_persists_scale_x_and_merges_partial_updates() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());
        let initial = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(initial.revision, 0);
        assert!(initial.custom_ass_style.is_none());

        let saved = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({
                    "id": "Custom",
                    "name": " 我的自定义 ",
                    "zh": {"scaleX": 88},
                    "other": {"scaleX": 96}
                }),
            )
            .await,
        );
        assert_eq!(saved["revision"].as_u64(), Some(1));
        assert_eq!(saved["preset"]["id"], "custom");
        assert_eq!(saved["preset"]["builtIn"], false);
        assert_eq!(saved["preset"]["name"], "我的自定义");
        assert_eq!(saved["preset"]["zh"]["scaleX"].as_f64(), Some(88.0));
        assert_eq!(saved["preset"]["other"]["scaleX"].as_f64(), Some(96.0));
        assert_eq!(saved["preset"]["zh"]["font"], "Noto Sans SC");
        assert_eq!(saved["preset"]["other"]["font"], "Roboto");

        // 重新打开持久化存储：名称必须落盘，且 list 的 custom 项与 save 返回的 preset 完全一致。
        let reopened_store = Arc::new(crate::vault::AppPresetsStore::new(&ctx.paths.data_dir));
        let reopened_ctx = McpContext {
            presets: reopened_store,
            ..ctx.clone()
        };
        let listed = success_payload(
            &call_tool_result(
                &reopened_ctx,
                &control,
                "subtitle_list_style_presets",
                json!({}),
            )
            .await,
        );
        assert_eq!(listed["count"].as_u64(), Some(5));
        let custom_item = listed["presets"]
            .as_array()
            .expect("presets array")
            .iter()
            .find(|item| item["id"] == "custom")
            .expect("custom preset entry");
        assert_eq!(custom_item["builtIn"], false);
        assert_eq!(custom_item["name"], "我的自定义");
        assert_eq!(custom_item["zh"]["scaleX"].as_f64(), Some(88.0));
        assert_eq!(custom_item["other"]["scaleX"].as_f64(), Some(96.0));
        assert_eq!(custom_item, &saved["preset"]);

        let converted = success_payload(
            &call_tool_result(
                &reopened_ctx,
                &control,
                "subtitle_srt_to_ass",
                json!({
                    "srt": "1\n00:00:01,000 --> 00:00:02,000\n中文\nEnglish\n",
                    "preset": "custom"
                }),
            )
            .await,
        );
        let ass = converted["ass"].as_str().expect("ass text");
        let default_line = ass
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .expect("default style");
        let secondary_line = ass
            .lines()
            .find(|line| line.starts_with("Style: Secondary,"))
            .expect("secondary style");
        assert!(default_line.contains(",88,100,"), "{default_line}");
        assert_eq!(default_line.split(',').nth(11), Some("88"));
        assert_eq!(default_line.split(',').nth(12), Some("100"));
        assert!(secondary_line.contains(",96,100,"), "{secondary_line}");
        assert_eq!(secondary_line.split(',').nth(11), Some("96"));
        assert_eq!(secondary_line.split(',').nth(12), Some("100"));

        let updated = success_payload(
            &call_tool_result(
                &reopened_ctx,
                &control,
                "subtitle_save_style_preset",
                json!({
                    "align": 8,
                    "zh": {"fontSize": 30},
                    "other": {"color": "#112233"}
                }),
            )
            .await,
        );
        assert_eq!(updated["revision"].as_u64(), Some(2));
        assert_eq!(updated["preset"]["name"], "我的自定义");
        assert_eq!(updated["preset"]["align"], 8);
        assert_eq!(updated["preset"]["zh"]["fontSize"].as_f64(), Some(30.0));
        assert_eq!(updated["preset"]["zh"]["scaleX"].as_f64(), Some(88.0));
        assert_eq!(updated["preset"]["other"]["scaleX"].as_f64(), Some(96.0));
        assert_eq!(updated["preset"]["other"]["color"], "#112233");
        assert_eq!(updated["preset"]["zh"]["font"], "Noto Sans SC");

        let listed_after_update = success_payload(
            &call_tool_result(
                &reopened_ctx,
                &control,
                "subtitle_list_style_presets",
                json!({}),
            )
            .await,
        );
        let updated_custom_item = listed_after_update["presets"]
            .as_array()
            .expect("presets array")
            .iter()
            .find(|item| item["id"] == "custom")
            .expect("custom preset entry");
        assert_eq!(updated_custom_item["name"], "我的自定义");
        assert_eq!(updated_custom_item, &updated["preset"]);
    }

    #[tokio::test]
    async fn save_style_preset_revocation() {
        let read_only_policy = || {
            McpPolicySnapshot::new(
                McpPermissions {
                    read_info: true,
                    local_process: false,
                    ai_tools: false,
                    file_access: false,
                },
                Vec::new(),
                1,
            )
        };

        // 1) 快照读取后、首次提交前撤销 local_process：必须拒绝且零副作用。
        {
            let (_dir, ctx) = protocol_test_context_with_renderer(None);
            let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
            let (gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
            let calls = Arc::new(AtomicUsize::new(0));
            let hook_gate = Arc::clone(&gate);
            let hook_calls = Arc::clone(&calls);
            control.before_commit_lock_hook = Some(Arc::new(move || {
                if hook_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    hook_gate.advance_policy(read_only_policy());
                }
            }));
            let result = tool_save_style_preset(
                &ctx,
                &json!({"zh": {"scaleX": 88}}),
                &control,
            )
            .await;
            assert!(matches!(result, Err(AbortReason::Unauthorized)));
            let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
            assert_eq!(snapshot.revision, 0);
            assert!(snapshot.custom_ass_style.is_none());
            assert!(!std::fs::read_dir(&ctx.paths.data_dir).unwrap().any(|entry| {
                entry
                    .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                    .unwrap_or(false)
            }));
        }

        // 2a) 首次提交因并发更新触发 RevisionConflict；第二次准入前撤销 local_process：
        //     RevisionConflict 在进入最终提交锁之前即被发现，重试在准入阶段被拒绝、
        //     不得进入提交锁，只有并发更新落盘。
        {
            let (_dir, ctx) = protocol_test_context_with_renderer(None);
            let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
            let (gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
            let admit_calls = Arc::new(AtomicUsize::new(0));
            let commit_calls = Arc::new(AtomicUsize::new(0));
            let mutate_calls = Arc::new(AtomicUsize::new(0));
            let hook_gate = Arc::clone(&gate);
            let hook_store = Arc::clone(&ctx.presets);
            let hook_admit_calls = Arc::clone(&admit_calls);
            let hook_commit_calls = Arc::clone(&commit_calls);
            let hook_mutate_calls = Arc::clone(&mutate_calls);
            control.before_admit_hook = Some(Arc::new(move || {
                if hook_admit_calls.fetch_add(1, Ordering::SeqCst) == 1 {
                    hook_gate.advance_policy(read_only_policy());
                }
            }));
            control.before_commit_lock_hook = Some(Arc::new(move || {
                hook_commit_calls.fetch_add(1, Ordering::SeqCst);
            }));
            ctx.presets
                .set_before_mutate_lock_hook(Some(Arc::new(move || {
                    if hook_mutate_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                        let snapshot = hook_store
                            .load_snapshot()
                            .expect("snapshot for concurrent save");
                        let mut concurrent = find_ass_style_preset("box")
                            .expect("box preset")
                            .clone();
                        concurrent.align = 8;
                        concurrent.name = Some("并发更新".to_string());
                        hook_store
                            .save_custom_ass_style(Some(concurrent), snapshot.revision)
                            .expect("concurrent save");
                    }
                })));
            let result = tool_save_style_preset(
                &ctx,
                &json!({"id": "custom", "name": "我的补丁", "zh": {"scaleX": 88}}),
                &control,
            )
            .await;
            assert!(matches!(result, Err(AbortReason::Unauthorized)));
            assert_eq!(
                admit_calls.load(Ordering::SeqCst),
                2,
                "RevisionConflict 重试必须重新进入准入"
            );
            assert_eq!(
                commit_calls.load(Ordering::SeqCst),
                0,
                "RevisionConflict 与被撤销重试均不得进入最终提交锁"
            );
            let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
            assert_eq!(snapshot.revision, 1, "被撤销的重试不得提升 revision");
            assert!(snapshot.custom_ass_style.is_none());
            let custom = snapshot
                .custom_style_presets
                .iter()
                .find(|preset| preset.id == "custom")
                .expect("concurrent custom");
            assert_eq!(custom.style.align, 8);
            assert_eq!(custom.name, "并发更新");
            assert_eq!(custom.style.zh.scale_x, 100.0, "被撤销的补丁不得应用");
        }

        // 2b) 未撤销：RevisionConflict 重试重新准入并再次提交，合并并发更新与本次补丁。
        {
            let (_dir, ctx) = protocol_test_context_with_renderer(None);
            let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
            let (_gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
            let admit_calls = Arc::new(AtomicUsize::new(0));
            let commit_calls = Arc::new(AtomicUsize::new(0));
            let mutate_calls = Arc::new(AtomicUsize::new(0));
            let hook_store = Arc::clone(&ctx.presets);
            let hook_admit_calls = Arc::clone(&admit_calls);
            let hook_commit_calls = Arc::clone(&commit_calls);
            let hook_mutate_calls = Arc::clone(&mutate_calls);
            control.before_admit_hook = Some(Arc::new(move || {
                hook_admit_calls.fetch_add(1, Ordering::SeqCst);
            }));
            control.before_commit_lock_hook = Some(Arc::new(move || {
                hook_commit_calls.fetch_add(1, Ordering::SeqCst);
            }));
            ctx.presets
                .set_before_mutate_lock_hook(Some(Arc::new(move || {
                    if hook_mutate_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                        let snapshot = hook_store
                            .load_snapshot()
                            .expect("snapshot for concurrent save");
                        let mut concurrent = find_ass_style_preset("box")
                            .expect("box preset")
                            .clone();
                        concurrent.align = 8;
                        concurrent.name = Some("并发更新".to_string());
                        hook_store
                            .save_custom_ass_style(Some(concurrent), snapshot.revision)
                            .expect("concurrent save");
                    }
                })));
            let result = tool_save_style_preset(
                &ctx,
                &json!({"marginV": 77, "zh": {"scaleX": 88}}),
                &control,
            )
            .await;
            let payload = match result {
                Ok(Ok(ToolOutcome::SuccessJson(value))) => value,
                _ => panic!("expected save success after retry"),
            };
            assert_eq!(
                admit_calls.load(Ordering::SeqCst),
                2,
                "RevisionConflict 重试必须重新进入准入"
            );
            assert_eq!(
                commit_calls.load(Ordering::SeqCst),
                1,
                "仅通过修订号校验的重试尝试进入最终提交锁"
            );
            assert_eq!(payload["revision"].as_u64(), Some(2));
            assert_eq!(payload["preset"]["align"], 8);
            assert_eq!(payload["preset"]["marginV"], 77);
            assert_eq!(payload["preset"]["name"], "并发更新");
            assert_eq!(payload["preset"]["zh"]["scaleX"].as_f64(), Some(88.0));
            let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
            assert_eq!(snapshot.revision, 2);
            assert!(snapshot.custom_ass_style.is_none());
            let custom = snapshot
                .custom_style_presets
                .iter()
                .find(|preset| preset.id == "custom")
                .expect("custom preset");
            assert_eq!(custom.style.align, 8);
            assert_eq!(custom.style.margin_v, 77);
            assert_eq!(custom.name, "并发更新");
            assert_eq!(custom.style.zh.scale_x, 88.0);
        }
    }

    #[tokio::test]
    async fn save_style_preset_rejects_invalid_arguments_without_side_effects() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());
        let save_schema = tool_infos()
            .into_iter()
            .find(|info| info.name == "subtitle_save_style_preset")
            .expect("save style preset tool schema")
            .input_schema;

        fn schema_value_matches(schema: &Value, value: &Value) -> bool {
            fn type_matches(schema_type: &Value, value: &Value) -> bool {
                fn one(kind: &str, v: &Value) -> bool {
                    match kind {
                        "string" => v.is_string(),
                        "integer" => v.is_i64() || v.is_u64(),
                        "number" => v.is_number(),
                        "boolean" => v.is_boolean(),
                        "null" => v.is_null(),
                        "object" => v.is_object(),
                        "array" => v.is_array(),
                        _ => true,
                    }
                }
                match schema_type {
                    Value::String(kind) => one(kind, value),
                    Value::Array(items) => items
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|kind| one(kind, value)),
                    _ => true,
                }
            }
            if let Some(schema_type) = schema.get("type") {
                if !type_matches(schema_type, value) {
                    return false;
                }
            }
            if let Some(text) = value.as_str() {
                if let Some(min_len) = schema.get("minLength").and_then(Value::as_u64) {
                    if (text.chars().count() as u64) < min_len {
                        return false;
                    }
                }
            }
            if let Some(number) = value.as_f64() {
                if let Some(min) = schema.get("minimum").and_then(Value::as_f64) {
                    if number < min {
                        return false;
                    }
                }
                if let Some(max) = schema.get("maximum").and_then(Value::as_f64) {
                    if number > max {
                        return false;
                    }
                }
            }
            if let Some(obj) = value.as_object() {
                if let Some(min_props) = schema.get("minProperties").and_then(Value::as_u64) {
                    if (obj.len() as u64) < min_props {
                        return false;
                    }
                }
                if let Some(required) = schema.get("required").and_then(Value::as_array) {
                    if required
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|key| !obj.contains_key(key))
                    {
                        return false;
                    }
                }
                let props = schema.get("properties").and_then(Value::as_object);
                let deny_unknown =
                    schema.get("additionalProperties").and_then(Value::as_bool) == Some(false);
                for (key, val) in obj {
                    let Some(prop_schema) = props.and_then(|p| p.get(key)) else {
                        if deny_unknown {
                            return false;
                        }
                        continue;
                    };
                    if !schema_value_matches(prop_schema, val) {
                        return false;
                    }
                }
            }
            if let Some(any_of) = schema.get("anyOf").and_then(Value::as_array) {
                if !any_of.iter().any(|sub| schema_value_matches(sub, value)) {
                    return false;
                }
            }
            true
        }

        // 边界反例 1：`{"id":"p1","zh":{},"other":{}}` 必须同时被 JSON Schema 与解析器拒绝且不递增 revision。
        for noop_args in [
            json!({"id": "p1", "zh": {}, "other": {}}),
            json!({"id": "CUSTOM"}),
            json!({"id": "preset_abc"}),
            json!({"zh": {}, "other": {}}),
            json!({}),
        ] {
            assert!(
                !schema_value_matches(&save_schema, &noop_args),
                "JSON Schema 必须拒绝无意义空补丁：{noop_args}"
            );
            let (code, message) = call_tool_protocol_error(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                noop_args,
            )
            .await;
            assert_eq!(code, -32602, "{message}");
            assert!(message.contains("至少"), "{message}");
        }

        for (args, expected_fragment) in [
            (json!({"id": "default", "align": 2}), "内置"),
            (json!({"id": "cinematic", "align": 2}), "内置"),
            (json!({"id": "默认", "align": 2}), "内置"),
            (json!({"name": "默认", "align": 2}), "内置"),
            (json!({"name": "大字号", "align": 2}), "内置"),
            (json!({"id": "bad id", "align": 2}), "id"),
            (json!({"id": "bad.id", "align": 2}), "id"),
            (json!({"id": "a".repeat(65), "align": 2}), "id"),
            (json!({"name": "名".repeat(65), "align": 2}), "name"),
            (json!({"unknownKey": 1}), "未知参数"),
            (json!({"zh": {"notAField": 1}}), "未知字段"),
            (json!({"other": {"scaleX": 10}}), "scaleX"),
            (json!({"zh": {"scaleX": 301}}), "scaleX"),
            (json!({"zh": {"fontSize": 7}}), "fontSize"),
            (json!({"other": {"fontSize": 301}}), "fontSize"),
            (json!({"align": 0}), "align"),
            (json!({"resX": 319}), "resX"),
            (json!({"marginV": 2001}), "marginV"),
            (json!({"primaryMarginV": 2001}), "primaryMarginV"),
            (json!({"secondaryMarginV": -1}), "secondaryMarginV"),
            (json!({"autoFitLongLine": "yes"}), "autoFitLongLine"),
            (json!({"bilingualSeparateLayers": 1}), "bilingualSeparateLayers"),
            (json!({"isDefault": "yes"}), "isDefault"),
            (json!({"basePreset": 123}), "basePreset"),
            (json!({"basePreset": "  "}), "basePreset"),
            (json!({"encoding": 256}), "encoding"),
            (json!({"name": "   "}), "name"),
            (json!({"zh": {"color": "red"}}), "color"),
            (json!({"zh": {"font": "  "}}), "font"),
            (json!({"zh": {"bold": "yes"}}), "bold"),
        ] {
            let (code, message) = call_tool_protocol_error(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                args,
            )
            .await;
            assert_eq!(code, -32602, "{message}");
            assert!(
                message.contains(expected_fragment),
                "期望错误信息包含 {expected_fragment}，实际：{message}"
            );
        }
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 0);
        assert!(snapshot.custom_ass_style.is_none());

        // 边界反例 2：`{"id":"p1","primaryMarginV":null,"zh":{}}` 必须同时被 JSON Schema 与解析器接受，
        // 并把既有 `p1.primaryMarginV=120` 清除为 `None`。
        let seed_p1 = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({"id": "p1", "name": "方案一", "primaryMarginV": 120}),
            )
            .await,
        );
        assert_eq!(seed_p1["preset"]["primaryMarginV"], 120);
        let clear_args = json!({"id": "p1", "primaryMarginV": null, "zh": {}});
        assert!(
            schema_value_matches(&save_schema, &clear_args),
            "JSON Schema 必须接受含有效可保存字段及空 zh 对象的补丁：{clear_args}"
        );
        let cleared_p1 = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                clear_args,
            )
            .await,
        );
        assert!(
            cleared_p1["preset"].get("primaryMarginV").is_none(),
            "primaryMarginV: null 应清除覆写：{}",
            cleared_p1["preset"]
        );
        let snapshot_after_clear = ctx.presets.load_snapshot().expect("presets snapshot");
        let p1_after = snapshot_after_clear
            .custom_style_presets
            .iter()
            .find(|preset| preset.id == "p1")
            .expect("p1");
        assert_eq!(p1_after.style.primary_margin_v, None);
        assert_eq!(snapshot_after_clear.revision, 2);

        // #RRGGBBAA 与 ASS &H 颜色均合法，且在无既有 custom 时回退内置 default 预设。
        let accepted = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({
                    "zh": {"color": "#112233FF", "outlineColor": "&H00FF00FF&"},
                    "other": {"color": "#AABBCC"}
                }),
            )
            .await,
        );
        assert_eq!(accepted["preset"]["zh"]["color"], "#112233FF");
        assert_eq!(accepted["preset"]["zh"]["outlineColor"], "&H00FF00FF&");
        assert_eq!(accepted["preset"]["other"]["color"], "#AABBCC");
        assert_eq!(accepted["preset"]["zh"]["font"], "Noto Sans SC");
    }

    #[tokio::test]
    async fn save_style_preset_renders_css_alpha_colors() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());
        let saved = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({
                    "zh": {
                        "color": "#112233FF",
                        "outlineColor": "#44556600"
                    }
                }),
            )
            .await,
        );
        assert_eq!(saved["preset"]["zh"]["color"], "#112233FF");
        assert_eq!(saved["preset"]["zh"]["outlineColor"], "#44556600");

        let converted = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_srt_to_ass",
                json!({
                    "srt": "1\n00:00:01,000 --> 00:00:02,000\n中文\n",
                    "preset": "custom"
                }),
            )
            .await,
        );
        let ass = converted["ass"].as_str().expect("ass text");
        let default_line = ass
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .expect("default style");
        let columns: Vec<&str> = default_line.split(',').collect();
        assert_eq!(columns[3], "&H00332211", "{default_line}");
        assert_eq!(columns[5], "&HFF665544", "{default_line}");
    }

    #[tokio::test]
    async fn multi_style_presets_save_and_list_roundtrip() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());

        let listed = success_payload(
            &call_tool_result(&ctx, &control, "subtitle_list_style_presets", json!({})).await,
        );
        assert_eq!(listed["count"].as_u64(), Some(4));
        assert_eq!(listed["defaultPresetId"], "default");
        let initial_items = listed["presets"].as_array().expect("presets array");
        assert_eq!(initial_items.len(), 4);
        for (id, name) in [
            ("default", "默认"),
            ("cinematic", "电影感"),
            ("large", "大字号"),
            ("box", "底框"),
        ] {
            let item = initial_items
                .iter()
                .find(|item| item["id"] == id)
                .unwrap_or_else(|| panic!("missing builtin preset {id}"));
            assert_eq!(item["name"], name);
            assert_eq!(item["builtIn"], true);
            assert_eq!(item["isDefault"], id == "default");
        }

        let created = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({
                    "id": "cinema_4k_custom",
                    "name": " 4K 自定义 ",
                    "basePreset": "cinematic",
                    "isDefault": true,
                    "primaryMarginV": 130,
                    "secondaryMarginV": 44,
                    "autoFitLongLine": true,
                    "bilingualSeparateLayers": false,
                    "zh": {"scaleX": 90}
                }),
            )
            .await,
        );
        assert_eq!(created["created"], true);
        assert_eq!(created["defaultPresetId"], "cinema_4k_custom");
        assert_eq!(created["revision"].as_u64(), Some(1));
        assert_eq!(created["preset"]["id"], "cinema_4k_custom");
        assert_eq!(created["preset"]["name"], "4K 自定义");
        assert_eq!(created["preset"]["builtIn"], false);
        assert_eq!(created["preset"]["isDefault"], true);
        assert_eq!(created["preset"]["resX"], 1920);
        assert_eq!(created["preset"]["resY"], 1080);
        assert_eq!(created["preset"]["marginV"], 30);
        assert_eq!(created["preset"]["primaryMarginV"], 130);
        assert_eq!(created["preset"]["secondaryMarginV"], 44);
        assert_eq!(created["preset"]["autoFitLongLine"], true);
        assert_eq!(created["preset"]["bilingualSeparateLayers"], false);
        assert_eq!(created["preset"]["zh"]["font"], "Noto Sans SC");
        assert_eq!(created["preset"]["zh"]["scaleX"].as_f64(), Some(90.0));
        assert_eq!(created["preset"]["other"]["font"], "Roboto");
        assert_eq!(created["preset"]["other"]["scaleX"].as_f64(), Some(100.0));

        let auto = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({"name": "自动命名方案", "align": 8}),
            )
            .await,
        );
        assert_eq!(auto["created"], true);
        assert_eq!(auto["revision"].as_u64(), Some(2));
        assert_eq!(auto["defaultPresetId"], "cinema_4k_custom");
        let auto_id = auto["preset"]["id"].as_str().expect("auto id");
        assert!(auto_id.starts_with("preset_"), "{auto_id}");
        assert_eq!(auto_id.len(), 15, "{auto_id}");
        assert!(auto_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'));
        assert_eq!(auto["preset"]["name"], "自动命名方案");
        assert_eq!(auto["preset"]["align"], 8);
        assert_eq!(auto["preset"]["marginV"], 22);
        assert_eq!(auto["preset"]["isDefault"], false);

        let updated = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({
                    "id": "CINEMA_4K_CUSTOM",
                    "name": "4K 改名",
                    "primaryMarginV": null,
                    "zh": {"fontSize": 160}
                }),
            )
            .await,
        );
        assert_eq!(updated["created"], false);
        assert_eq!(updated["revision"].as_u64(), Some(3));
        assert_eq!(updated["defaultPresetId"], "cinema_4k_custom");
        assert_eq!(updated["preset"]["id"], "cinema_4k_custom");
        assert_eq!(updated["preset"]["name"], "4K 改名");
        assert_eq!(updated["preset"]["isDefault"], true);
        assert_eq!(updated["preset"]["zh"]["fontSize"].as_f64(), Some(160.0));
        assert_eq!(updated["preset"]["zh"]["scaleX"].as_f64(), Some(90.0));
        assert_eq!(updated["preset"]["other"]["scaleX"].as_f64(), Some(100.0));
        assert!(
            updated["preset"].get("primaryMarginV").is_none(),
            "null 应清除 primaryMarginV：{}",
            updated["preset"]
        );

        let listed_after = success_payload(
            &call_tool_result(&ctx, &control, "subtitle_list_style_presets", json!({})).await,
        );
        assert_eq!(listed_after["count"].as_u64(), Some(6));
        assert_eq!(listed_after["defaultPresetId"], "cinema_4k_custom");
        let items = listed_after["presets"].as_array().expect("presets array");
        assert_eq!(items.iter().filter(|item| item["builtIn"] == true).count(), 4);
        assert_eq!(items.iter().filter(|item| item["builtIn"] == false).count(), 2);
        let default_items: Vec<&str> = items
            .iter()
            .filter(|item| item["isDefault"] == true)
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert_eq!(default_items, vec!["cinema_4k_custom"]);
        let custom_item = items
            .iter()
            .find(|item| item["id"] == "cinema_4k_custom")
            .expect("custom preset entry");
        assert_eq!(custom_item, &updated["preset"]);
        let auto_item = items
            .iter()
            .find(|item| item["id"] == auto_id)
            .expect("auto id preset entry");
        assert_eq!(auto_item["builtIn"], false);
        assert_eq!(auto_item["isDefault"], false);
        assert_eq!(auto_item["name"], "自动命名方案");

        let cleared = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({"id": "cinema_4k_custom", "isDefault": false}),
            )
            .await,
        );
        assert_eq!(cleared["created"], false);
        assert_eq!(cleared["revision"].as_u64(), Some(4));
        assert_eq!(cleared["defaultPresetId"], "default");
        assert_eq!(cleared["preset"]["isDefault"], false);
        let listed_cleared = success_payload(
            &call_tool_result(&ctx, &control, "subtitle_list_style_presets", json!({})).await,
        );
        assert_eq!(listed_cleared["defaultPresetId"], "default");
        let cleared_items = listed_cleared["presets"].as_array().expect("presets array");
        let default_item = cleared_items
            .iter()
            .find(|item| item["id"] == "default")
            .expect("default preset item");
        assert_eq!(default_item["isDefault"], true);
        assert_eq!(
            cleared_items
                .iter()
                .filter(|item| item["isDefault"] == true)
                .count(),
            1
        );

        // 内置 ID / 名称、重名、未知 basePreset、空补丁均以 -32602 拒绝且不提升 revision。
        for (args, expected_fragment) in [
            (json!({"id": "cinematic", "align": 2}), "内置"),
            (json!({"name": "电影感", "align": 2}), "内置"),
            (
                json!({"id": "duplicate_id", "name": "4K 改名", "align": 2}),
                "重复",
            ),
            (
                json!({"name": "未知基底方案", "basePreset": "not-exists", "align": 2}),
                "basePreset",
            ),
            (json!({"id": "cinema_4k_custom"}), "至少"),
        ] {
            let (code, message) = call_tool_protocol_error(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                args,
            )
            .await;
            assert_eq!(code, -32602, "{message}");
            assert!(
                message.contains(expected_fragment),
                "期望错误信息包含 {expected_fragment}，实际：{message}"
            );
        }
        assert_eq!(
            ctx.presets.load_snapshot().unwrap().revision,
            4,
            "被拒绝的保存不得提升 revision"
        );

        // 旧版省略 id 与 name 的调用仍原地维护 custom 槽位。
        let legacy_first = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({"align": 3, "marginV": 33, "zh": {"fontSize": 24}}),
            )
            .await,
        );
        assert_eq!(legacy_first["created"], true);
        assert_eq!(legacy_first["preset"]["id"], "custom");
        assert_eq!(legacy_first["preset"]["name"], "自定义");
        let legacy_second = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({"marginV": 44}),
            )
            .await,
        );
        assert_eq!(legacy_second["created"], false);
        assert_eq!(legacy_second["revision"].as_u64(), Some(6));
        assert_eq!(legacy_second["preset"]["id"], "custom");
        assert_eq!(legacy_second["preset"]["name"], "自定义");
        assert_eq!(legacy_second["preset"]["marginV"], 44);
        assert_eq!(legacy_second["preset"]["align"], 3);
        assert_eq!(
            legacy_second["preset"]["zh"]["fontSize"].as_f64(),
            Some(24.0)
        );
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.custom_style_presets.len(), 3);
    }

    #[tokio::test]
    async fn delete_style_preset_handles_default_fallback_and_guards() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());

        let first = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({
                    "id": "p1",
                    "name": "方案一",
                    "align": 3,
                    "isDefault": true
                }),
            )
            .await,
        );
        assert_eq!(first["defaultPresetId"], "p1");
        let second = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({"id": "p2", "name": "方案二", "marginV": 55}),
            )
            .await,
        );
        assert_eq!(second["revision"].as_u64(), Some(2));
        assert_eq!(second["defaultPresetId"], "p1");

        // 参数缺失 / 空 id / 未知字段均以 -32602 拒绝。
        for (args, expected_fragment) in [
            (json!({}), "id"),
            (json!({"id": "   "}), "id"),
            (json!({"id": 123}), "id"),
            (json!({"id": "p1", "extra": true}), "未知参数"),
        ] {
            let (code, message) = call_tool_protocol_error(
                &ctx,
                &control,
                "subtitle_delete_style_preset",
                args,
            )
            .await;
            assert_eq!(code, -32602, "{message}");
            assert!(
                message.contains(expected_fragment),
                "期望错误信息包含 {expected_fragment}，实际：{message}"
            );
        }

        // 内置预设（ID 与中文名）与不存在的 ID 均明确拒绝且无副作用。
        for (args, expected_fragment) in [
            (json!({"id": "default"}), "内置"),
            (json!({"id": "CINEMATIC"}), "内置"),
            (json!({"id": "默认"}), "内置"),
            (json!({"id": "底框"}), "内置"),
            (json!({"id": "missing"}), "找不到"),
        ] {
            let (code, message) = call_tool_protocol_error(
                &ctx,
                &control,
                "subtitle_delete_style_preset",
                args,
            )
            .await;
            assert_eq!(code, -32602, "{message}");
            assert!(
                message.contains(expected_fragment),
                "期望错误信息包含 {expected_fragment}，实际：{message}"
            );
        }
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 2);
        assert_eq!(snapshot.custom_style_presets.len(), 2);

        // 删除当前默认自定义方案：deletedPreset 保留删除前 isDefault，默认回退内置 default。
        let deleted_default = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_delete_style_preset",
                json!({"id": "P1"}),
            )
            .await,
        );
        assert_eq!(deleted_default["revision"].as_u64(), Some(3));
        assert_eq!(deleted_default["defaultPresetId"], "default");
        assert_eq!(deleted_default["deletedPreset"]["id"], "p1");
        assert_eq!(deleted_default["deletedPreset"]["name"], "方案一");
        assert_eq!(deleted_default["deletedPreset"]["builtIn"], false);
        assert_eq!(deleted_default["deletedPreset"]["isDefault"], true);
        assert_eq!(deleted_default["deletedPreset"]["align"], 3);

        let listed = success_payload(
            &call_tool_result(&ctx, &control, "subtitle_list_style_presets", json!({})).await,
        );
        assert_eq!(listed["count"].as_u64(), Some(5));
        assert_eq!(listed["defaultPresetId"], "default");
        let items = listed["presets"].as_array().expect("presets array");
        assert!(items.iter().all(|item| item["id"] != "p1"));
        let default_item = items
            .iter()
            .find(|item| item["id"] == "default")
            .expect("default item");
        assert_eq!(default_item["isDefault"], true);

        // 删除非默认方案：默认保持 default，id 忽略 ASCII 大小写。
        let deleted_other = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_delete_style_preset",
                json!({"id": "P2"}),
            )
            .await,
        );
        assert_eq!(deleted_other["revision"].as_u64(), Some(4));
        assert_eq!(deleted_other["defaultPresetId"], "default");
        assert_eq!(deleted_other["deletedPreset"]["id"], "p2");
        assert_eq!(deleted_other["deletedPreset"]["name"], "方案二");
        assert_eq!(deleted_other["deletedPreset"]["marginV"], 55);
        assert_eq!(deleted_other["deletedPreset"]["isDefault"], false);
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert!(snapshot.custom_style_presets.is_empty());
    }

    #[tokio::test]
    async fn delete_style_preset_enforces_permission_and_retries_revision_conflict() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());
        let saved = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_save_style_preset",
                json!({"id": "p1", "name": "方案一"}),
            )
            .await,
        );
        assert_eq!(saved["revision"].as_u64(), Some(1));

        // 仅 read_info：删除必须被权限矩阵拒绝且零副作用。
        let read_only_policy = McpPolicySnapshot::new(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: false,
            },
            Vec::new(),
            1,
        );
        let (_gate, restricted_control) =
            gated_control_with_policy(CancelSource::new(), read_only_policy);
        let restricted = call_tool_result(
            &ctx,
            &restricted_control,
            "subtitle_delete_style_preset",
            json!({"id": "p1"}),
        )
        .await;
        assert_eq!(restricted["isError"], true, "{restricted}");
        let text = restricted["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("subtitle_delete_style_preset"), "{text}");
        assert!(text.contains("local_process"), "{text}");
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 1);
        assert_eq!(snapshot.custom_style_presets.len(), 1);

        // 首次提交因并发更新触发 RevisionConflict，重试读取新快照并完成删除。
        let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
        let (_gate, mut retry_control) =
            gated_control_with_policy(CancelSource::new(), policy);
        let admit_calls = Arc::new(AtomicUsize::new(0));
        let commit_calls = Arc::new(AtomicUsize::new(0));
        let mutate_calls = Arc::new(AtomicUsize::new(0));
        let hook_store = Arc::clone(&ctx.presets);
        let hook_admit_calls = Arc::clone(&admit_calls);
        let hook_commit_calls = Arc::clone(&commit_calls);
        let hook_mutate_calls = Arc::clone(&mutate_calls);
        retry_control.before_admit_hook = Some(Arc::new(move || {
            hook_admit_calls.fetch_add(1, Ordering::SeqCst);
        }));
        retry_control.before_commit_lock_hook = Some(Arc::new(move || {
            hook_commit_calls.fetch_add(1, Ordering::SeqCst);
        }));
        ctx.presets
            .set_before_mutate_lock_hook(Some(Arc::new(move || {
                if hook_mutate_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    let snapshot = hook_store
                        .load_snapshot()
                        .expect("snapshot for concurrent save");
                    hook_store
                        .set_default_style_preset("p1", snapshot.revision)
                        .expect("concurrent default change");
                }
            })));
        let deleted = success_payload(
            &call_tool_result(
                &ctx,
                &retry_control,
                "subtitle_delete_style_preset",
                json!({"id": "p1"}),
            )
            .await,
        );
        assert_eq!(
            admit_calls.load(Ordering::SeqCst),
            2,
            "RevisionConflict 重试必须重新进入准入"
        );
        assert_eq!(
            commit_calls.load(Ordering::SeqCst),
            1,
            "仅通过修订号校验的重试尝试进入最终提交锁"
        );
        assert_eq!(deleted["revision"].as_u64(), Some(3));
        assert_eq!(deleted["defaultPresetId"], "default");
        assert_eq!(deleted["deletedPreset"]["id"], "p1");
        assert_eq!(
            deleted["deletedPreset"]["isDefault"], true,
            "重试时新快照已把 p1 设为默认，删除后应回退内置 default"
        );
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 3);
        assert!(snapshot.custom_style_presets.is_empty());
    }

    #[tokio::test]
    async fn srt_to_ass_merges_extended_options_and_custom_preset() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(McpPermissions::all(), Vec::new());
        let long_english = "a".repeat(55);
        let srt = format!("1\n00:00:01,000 --> 00:00:02,000\n中文\n{long_english}\n");

        let merged = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_srt_to_ass",
                json!({
                    "srt": srt,
                    "preset": "default",
                    "options": {
                        "primaryMarginV": 88,
                        "secondaryMarginV": 24,
                        "secondaryOutline": 5.5,
                        "secondaryShadow": 3.0,
                        "autoFitLongLine": true
                    }
                }),
            )
            .await,
        );
        let merged_ass = merged["ass"].as_str().expect("ass text");
        let default_line = merged_ass
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .expect("default style");
        assert_eq!(default_line.split(',').nth(21), Some("88"));
        let secondary_line = merged_ass
            .lines()
            .find(|line| line.starts_with("Style: Secondary,"))
            .expect("secondary style");
        assert_eq!(secondary_line.split(',').nth(16), Some("5.5"));
        assert_eq!(secondary_line.split(',').nth(17), Some("3"));
        assert_eq!(secondary_line.split(',').nth(21), Some("24"));
        assert!(
            merged_ass.contains(&format!(",,{{\\fscx80\\fs12}}{long_english}")),
            "{merged_ass}"
        );

        let custom = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_srt_to_ass",
                json!({
                    "srt": "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
                    "preset": "custom",
                    "options": {"playResX": 1280, "primaryMarginV": 55, "gap": 10}
                }),
            )
            .await,
        );
        let custom_ass = custom["ass"].as_str().expect("custom ass text");
        assert!(custom_ass.contains("PlayResX: 1280\n"), "{custom_ass}");
        let custom_default = custom_ass
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .expect("custom default style");
        assert_eq!(custom_default.split(',').nth(21), Some("55"));

        let (status, body) = run_rpc(
            &ctx,
            &control,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_srt_to_ass",
                    "arguments": {
                        "srt": "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
                        "options": {"notARealField": true}
                    }
                }
            }),
        )
        .await;
        assert_eq!(status, 200);
        let body = body.expect("response body");
        assert_eq!(body["error"]["code"].as_i64(), Some(-32602), "{body}");
    }

    #[tokio::test]
    async fn file_path_inputs_enforce_whitelist_and_file_access() {
        let (dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let allowed_dir = dir.path().join("allowed");
        let outside_dir = dir.path().join("outside");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        let allowed_canonical = std::fs::canonicalize(&allowed_dir).unwrap();
        let srt_path = allowed_dir.join("sample.srt");
        let ass_path = allowed_dir.join("sample.ass");
        let outside_path = outside_dir.join("outside.srt");
        std::fs::write(&srt_path, SAMPLE_SRT).unwrap();
        std::fs::write(&ass_path, protocol_sample_ass()).unwrap();
        std::fs::write(&outside_path, SAMPLE_SRT).unwrap();

        let control = policy_control(
            full_file_permissions(),
            vec![allowed_canonical.clone()],
        );
        let srt_path_str = srt_path.to_string_lossy().to_string();
        let ass_path_str = ass_path.to_string_lossy().to_string();
        let outside_path_str = outside_path.to_string_lossy().to_string();

        // clean_srt 从白名单 filePath 读取。
        let cleaned = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_clean_srt",
                json!({"filePath": srt_path_str}),
            )
            .await,
        );
        assert!(cleaned["srt"].as_str().unwrap().contains("Hello world"));
        assert!(!cleaned["srt"].as_str().unwrap().contains("<i>"));

        // srt_to_ass 也支持 filePath。
        let converted = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_srt_to_ass",
                json!({"filePath": srt_path_str}),
            )
            .await,
        );
        assert!(converted["ass"].as_str().unwrap().contains("Dialogue:"));

        // pgs_normalize_ass 支持 filePath。
        let normalized = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_pgs_normalize_ass",
                json!({"filePath": ass_path_str}),
            )
            .await,
        );
        assert_eq!(normalized["valid"], true);

        // pgs_create_job 支持 filePath。
        let created = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_pgs_create_job",
                json!({
                    "filePath": ass_path_str,
                    "resolution": "1920x1080",
                    "fps": "23.976",
                    "engine": "mkvtool"
                }),
            )
            .await,
        );
        assert!(created["id"].as_str().is_some_and(|id| !id.is_empty()));

        // validate/adjust/derive 支持白名单 filePath。
        let validated = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_validate_timeline",
                json!({"filePath": srt_path_str}),
            )
            .await,
        );
        assert_eq!(validated["valid"], true);
        let adjusted = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_adjust_timeline",
                json!({"filePath": srt_path_str, "offsetMs": 1000}),
            )
            .await,
        );
        assert!(
            adjusted["srt"]
                .as_str()
                .unwrap()
                .contains("00:00:02,000 --> 00:00:03,000")
        );
        let derived = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_derive_bilingual",
                json!({"filePath": srt_path_str}),
            )
            .await,
        );
        assert_eq!(derived["allWritten"], true);
        assert_eq!(derived["files"].as_array().map(Vec::len), Some(2));

        // 白名单外路径一律拒绝。
        for (tool, args) in [
            ("subtitle_clean_srt", json!({"filePath": outside_path_str})),
            ("subtitle_srt_to_ass", json!({"filePath": outside_path_str})),
            ("subtitle_pgs_normalize_ass", json!({"filePath": outside_path_str})),
            ("subtitle_validate_timeline", json!({"filePath": outside_path_str})),
            ("subtitle_adjust_timeline", json!({"filePath": outside_path_str})),
            ("subtitle_derive_bilingual", json!({"filePath": outside_path_str})),
        ] {
            let result = call_tool_result(&ctx, &control, tool, args).await;
            assert_eq!(result["isError"], true, "{tool} 应拒绝白名单外路径");
        }

        // file_access=false：任何 filePath 输入必须被动态拒绝，即使 local_process 已开启。
        let no_file_control = policy_control(
            local_no_file_permissions(),
            vec![allowed_canonical.clone()],
        );
        for (tool, args) in [
            ("subtitle_clean_srt", json!({"filePath": srt_path_str})),
            ("subtitle_srt_to_ass", json!({"filePath": srt_path_str})),
            ("subtitle_pgs_normalize_ass", json!({"filePath": ass_path_str})),
            ("subtitle_pgs_create_job", json!({"filePath": ass_path_str, "resolution": "1920x1080", "fps": "23.976", "engine": "mkvtool"})),
            ("subtitle_validate_timeline", json!({"filePath": srt_path_str})),
            ("subtitle_adjust_timeline", json!({"filePath": srt_path_str})),
            ("subtitle_derive_bilingual", json!({"filePath": srt_path_str})),
        ] {
            let result = call_tool_result(&ctx, &no_file_control, tool, args).await;
            let message = tool_error_text(&result);
            assert!(
                message.contains("file_access"),
                "{tool} 无 file_access 应拒绝：{message}"
            );
        }

        // 同时提供内联与 filePath、或两者都不提供，均为协议参数错误。
        for (tool, args) in [
            ("subtitle_clean_srt", json!({"srt": SAMPLE_SRT, "filePath": srt_path_str})),
            ("subtitle_clean_srt", json!({})),
            ("subtitle_srt_to_ass", json!({"srt": SAMPLE_SRT, "filePath": srt_path_str})),
            ("subtitle_pgs_normalize_ass", json!({})),
            ("subtitle_pgs_create_job", json!({"resolution": "1920x1080", "fps": "23.976"})),
            ("subtitle_validate_timeline", json!({})),
            ("subtitle_adjust_timeline", json!({})),
            ("subtitle_derive_bilingual", json!({})),
        ] {
            let (status, body) = run_rpc(
                &ctx,
                &control,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {"name": tool, "arguments": args}
                }),
            )
            .await;
            assert_eq!(status, 200);
            let body = body.unwrap();
            assert_eq!(
                body["error"]["code"].as_i64(),
                Some(-32602),
                "{tool} 参数冲突/缺失应为 -32602：{body}"
            );
        }
    }

    #[tokio::test]
    async fn video_probe_requires_file_access_whitelist_and_video_extension() {
        let (dir, ctx) = protocol_test_context_with_renderer(None);
        let allowed_dir = dir.path().join("allowed");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        let allowed_canonical = std::fs::canonicalize(&allowed_dir).unwrap();
        let txt_path = allowed_dir.join("notes.txt");
        let mp4_path = allowed_dir.join("clip.mp4");
        std::fs::write(&txt_path, b"not a video").unwrap();
        std::fs::write(&mp4_path, b"not a video").unwrap();
        let outside_mp4 = dir.path().join("outside.mp4");
        std::fs::write(&outside_mp4, b"outside").unwrap();

        let control = policy_control(full_file_permissions(), vec![allowed_canonical.clone()]);
        let outside_result = call_tool_result(
            &ctx,
            &control,
            "subtitle_video_probe",
            json!({"filePath": outside_mp4.to_string_lossy()}),
        )
        .await;
        assert_eq!(outside_result["isError"], true);

        let txt_result = call_tool_result(
            &ctx,
            &control,
            "subtitle_video_probe",
            json!({"filePath": txt_path.to_string_lossy()}),
        )
        .await;
        assert_eq!(txt_result["isError"], true);

        let no_file_control = policy_control(
            local_no_file_permissions(),
            vec![allowed_canonical],
        );
        let denied = call_tool_result(
            &ctx,
            &no_file_control,
            "subtitle_video_probe",
            json!({"filePath": mp4_path.to_string_lossy()}),
        )
        .await;
        let message = tool_error_text(&denied);
        assert!(message.contains("file_access"), "{message}");
    }

    #[tokio::test]
    async fn export_file_handles_inline_pgs_overwrite_and_custom_output_dir() {
        let (dir, ctx) = protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let control = policy_control(local_no_file_permissions(), Vec::new());

        // 默认导出到 <data_dir>/exports/，默认不覆盖。
        let first = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_export_file",
                json!({
                    "content": SAMPLE_SRT,
                    "format": "srt",
                    "fileName": "inline-export"
                }),
            )
            .await,
        );
        let saved = first["savedPath"].as_str().expect("savedPath");
        assert!(saved.ends_with("inline-export.srt"), "saved={saved}");
        assert_eq!(std::fs::read(saved).unwrap(), SAMPLE_SRT.as_bytes());

        let duplicate = call_tool_result(
            &ctx,
            &control,
            "subtitle_export_file",
            json!({
                "content": SAMPLE_SRT,
                "format": "srt",
                "fileName": "inline-export.srt"
            }),
        )
        .await;
        assert_eq!(duplicate["isError"], true);
        assert_eq!(std::fs::read(saved).unwrap(), SAMPLE_SRT.as_bytes());

        let overwritten = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_export_file",
                json!({
                    "content": "1\n00:00:01,000 --> 00:00:02,000\nnew\n",
                    "format": "srt",
                    "fileName": "inline-export.srt",
                    "overwrite": true
                }),
            )
            .await,
        );
        assert_eq!(
            overwritten["savedPath"].as_str(),
            Some(saved),
            "overwrite should replace same path"
        );
        assert!(std::fs::read_to_string(saved).unwrap().contains("new"));

        // PGS 任务产物可直接导出 .sup。
        let job_id = create_completed_pgs_job(&ctx, "EXPORT-SUP").await;
        let pgs_export = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_export_file",
                json!({"pgsJobId": job_id, "fileName": "pgs-copy"}),
            )
            .await,
        );
        let pgs_path = pgs_export["savedPath"].as_str().unwrap();
        assert!(pgs_path.ends_with("pgs-copy.sup"), "saved={pgs_path}");
        assert_eq!(std::fs::read(pgs_path).unwrap(), b"SUP-DATA");

        // aiJobId 需要 ai_tools：无权限时动态拒绝。
        let ai_denied = call_tool_result(
            &ctx,
            &control,
            "subtitle_export_file",
            json!({
                "aiJobId": "missing-job",
                "variant": "primary",
                "fileName": "ai-out.srt"
            }),
        )
        .await;
        let ai_denied_msg = tool_error_text(&ai_denied);
        assert!(ai_denied_msg.contains("ai_tools"), "{ai_denied_msg}");

        // 自定义白名单 outputDir：成功；无 file_access 或白名单外均失败。
        let custom_dir = dir.path().join("allowed");
        std::fs::create_dir_all(&custom_dir).unwrap();
        let custom_canonical = std::fs::canonicalize(&custom_dir).unwrap();
        let custom_control = policy_control(
            full_file_permissions(),
            vec![custom_canonical.clone()],
        );
        let custom = success_payload(
            &call_tool_result(
                &ctx,
                &custom_control,
                "subtitle_export_file",
                json!({
                    "content": protocol_sample_ass(),
                    "format": "ass",
                    "fileName": "custom-out.ass",
                    "outputDir": custom_dir.to_string_lossy()
                }),
            )
            .await,
        );
        let custom_path = std::fs::canonicalize(custom["savedPath"].as_str().unwrap()).unwrap();
        assert_eq!(custom_path, custom_canonical.join("custom-out.ass"));
        assert!(std::fs::read_to_string(&custom_path)
            .unwrap()
            .contains("[Script Info]"));

        let custom_no_file = policy_control(
            local_no_file_permissions(),
            vec![custom_canonical.clone()],
        );
        let denied_dir = call_tool_result(
            &ctx,
            &custom_no_file,
            "subtitle_export_file",
            json!({
                "content": SAMPLE_SRT,
                "format": "srt",
                "fileName": "denied.srt",
                "outputDir": custom_dir.to_string_lossy()
            }),
        )
        .await;
        let denied_msg = tool_error_text(&denied_dir);
        assert!(denied_msg.contains("file_access"), "{denied_msg}");

        let outside_dir = dir.path().join("outside");
        std::fs::create_dir_all(&outside_dir).unwrap();
        let outside_result = call_tool_result(
            &ctx,
            &custom_control,
            "subtitle_export_file",
            json!({
                "content": SAMPLE_SRT,
                "format": "srt",
                "fileName": "outside.srt",
                "outputDir": outside_dir.to_string_lossy()
            }),
        )
        .await;
        assert_eq!(outside_result["isError"], true);
        assert!(!outside_dir.join("outside.srt").exists());

        // 导出源组合校验。
        for args in [
            json!({"fileName": "x.srt"}),
            json!({"content": SAMPLE_SRT, "fileName": "x.srt"}),
            json!({"content": SAMPLE_SRT, "format": "vtt", "fileName": "x.vtt"}),
            json!({"aiJobId": "job", "fileName": "x.srt"}),
            json!({"variant": "primary", "fileName": "x.srt"}),
            json!({"pgsJobId": job_id, "variant": "primary", "fileName": "x.sup"}),
        ] {
            let (status, body) = run_rpc(
                &ctx,
                &control,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {"name": "subtitle_export_file", "arguments": args}
                }),
            )
            .await;
            assert_eq!(status, 200);
            let body = body.unwrap();
            assert_eq!(
                body["error"]["code"].as_i64(),
                Some(-32602),
                "非法导出源组合应返回 -32602：{body}"
            );
        }
    }

    #[tokio::test]
    async fn derive_bilingual_default_variants_and_partial_failure_report() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(local_no_file_permissions(), Vec::new());

        // 默认输出：纯中文带标点 .srt + 双语中文去标点 .ass。
        let result = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_derive_bilingual",
                json!({"bilingualSrt": SAMPLE_BILINGUAL_SRT}),
            )
            .await,
        );
        assert_eq!(result["allWritten"], true);
        assert_eq!(result["partialFailure"], false);
        assert_eq!(result["isError"], false);
        assert_eq!(result["writtenCount"].as_u64(), Some(2));
        assert_eq!(result["failedCount"].as_u64(), Some(0));
        let files = result["files"].as_array().expect("files array");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["id"], "target_only_srt");
        assert_eq!(files[0]["format"], "srt");
        assert_eq!(files[0]["status"], "written");
        assert_eq!(files[1]["id"], "bilingual_ass");
        assert_eq!(files[1]["format"], "ass");
        assert_eq!(files[1]["status"], "written");
        let target_srt =
            std::fs::read_to_string(files[0]["path"].as_str().unwrap()).expect("target srt");
        assert!(target_srt.contains("你好"));
        assert!(!target_srt.contains("Hello"));
        let bilingual_ass =
            std::fs::read_to_string(files[1]["path"].as_str().unwrap()).expect("bilingual ass");
        assert!(bilingual_ass.contains("你好"));
        assert!(bilingual_ass.contains("Hello"));
        let absolute_exports = ctx.paths.data_dir.join("exports");
        assert!(files[0]["path"]
            .as_str()
            .unwrap()
            .starts_with(&absolute_exports.to_string_lossy().to_string()));

        // 原文 + 译文配对输入。
        let original = "1\n00:00:01,000 --> 00:00:02,000\nHello world!\n";
        let translated = "1\n00:00:01,000 --> 00:00:02,000\n你好，世界！\n";
        let paired = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_derive_bilingual",
                json!({
                    "originalSrt": original,
                    "translatedSrt": translated,
                    "baseFileName": "paired"
                }),
            )
            .await,
        );
        assert_eq!(paired["allWritten"], true);
        assert_eq!(paired["writtenCount"].as_u64(), Some(2));

        // 多文件部分失败：第二目标已存在且 overwrite=false，必须报告逐文件状态。
        let exports_dir = ctx.paths.data_dir.join("exports");
        std::fs::create_dir_all(&exports_dir).unwrap();
        let existing = exports_dir.join("partial.b.srt");
        std::fs::write(&existing, b"KEEP-EXISTING").unwrap();
        let partial_result = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                "baseFileName": "partial",
                "variants": [
                    {"id": "a", "format": "srt"},
                    {"id": "b", "format": "srt"}
                ]
            }),
        )
        .await;
        assert_eq!(
            partial_result["isError"], true,
            "多文件部分失败外层必须 isError=true：{partial_result}"
        );
        let partial_text = partial_result["content"][0]["text"]
            .as_str()
            .expect("partial error json");
        let partial: Value = serde_json::from_str(partial_text).expect("partial error payload");
        assert_eq!(partial["allWritten"], false);
        assert_eq!(partial["partialFailure"], true);
        assert_eq!(partial["isError"], true);
        assert_eq!(partial["writtenCount"].as_u64(), Some(1));
        assert_eq!(partial["failedCount"].as_u64(), Some(1));
        let partial_files = partial["files"].as_array().expect("partial files");
        assert_eq!(partial_files.len(), 2);
        assert_eq!(partial_files[0]["id"], "a");
        assert_eq!(partial_files[0]["status"], "written");
        assert!(partial_files[0]["error"].is_null());
        assert_eq!(partial_files[1]["id"], "b");
        assert_eq!(partial_files[1]["format"], "srt");
        assert_eq!(partial_files[1]["status"], "failed");
        assert!(partial_files[1]["error"].as_str().is_some_and(|msg| !msg.is_empty()));
        assert!(exports_dir.join("partial.a.srt").exists());
        assert_eq!(std::fs::read(&existing).unwrap(), b"KEEP-EXISTING");

        // aiJobId 需要 ai_tools；无权限时明确拒绝。
        let ai_denied = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({"aiJobId": "missing-job"}),
        )
        .await;
        let message = tool_error_text(&ai_denied);
        assert!(message.contains("ai_tools"), "{message}");

        // 输入组合错误为协议参数错误。
        for args in [
            json!({}),
            json!({"bilingualSrt": SAMPLE_BILINGUAL_SRT, "originalSrt": original, "translatedSrt": translated}),
            json!({"originalSrt": original}),
            json!({"bilingualSrt": SAMPLE_BILINGUAL_SRT, "variants": []}),
        ] {
            let (status, body) = run_rpc(
                &ctx,
                &control,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {"name": "subtitle_derive_bilingual", "arguments": args}
                }),
            )
            .await;
            assert_eq!(status, 200);
            let body = body.unwrap();
            assert_eq!(
                body["error"]["code"].as_i64(),
                Some(-32602),
                "非法派生输入组合应返回 -32602：{body}"
            );
        }
    }

    #[tokio::test]
    async fn derive_bilingual_variant_merges_preset_and_ass_options() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(local_no_file_permissions(), Vec::new());

        let result = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_derive_bilingual",
                json!({
                    "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                    "baseFileName": "merged",
                    "variants": [
                        {
                            "id": "ass-merged",
                            "format": "ass",
                            "mode": "bilingual",
                            "stylePreset": "default",
                            "assOptions": {
                                "primaryMarginV": 88,
                                "secondaryMarginV": 24,
                                "secondaryOutline": 5.5,
                                "secondaryShadow": 3.0,
                                "autoFitLongLine": true
                            }
                        },
                        {
                            "id": "ass-custom",
                            "format": "ass",
                            "mode": "target_only",
                            "stylePreset": "custom",
                            "assOptions": {
                                "playResX": 1280,
                                "primaryMarginV": 66
                            }
                        }
                    ]
                }),
            )
            .await,
        );
        assert_eq!(result["allWritten"], true, "{result}");
        let files = result["files"].as_array().expect("files");
        assert_eq!(files.len(), 2);

        let merged_ass =
            std::fs::read_to_string(files[0]["path"].as_str().unwrap()).expect("merged ass");
        let default_line = merged_ass
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .expect("default style");
        assert_eq!(default_line.split(',').nth(21), Some("88"));
        let secondary_line = merged_ass
            .lines()
            .find(|line| line.starts_with("Style: Secondary,"))
            .expect("secondary style");
        assert_eq!(secondary_line.split(',').nth(16), Some("5.5"));
        assert_eq!(secondary_line.split(',').nth(17), Some("3"));
        assert_eq!(secondary_line.split(',').nth(21), Some("24"));

        let custom_ass =
            std::fs::read_to_string(files[1]["path"].as_str().unwrap()).expect("custom ass");
        assert!(custom_ass.contains("PlayResX: 1280\n"), "{custom_ass}");
        let custom_default = custom_ass
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .expect("custom default style");
        assert_eq!(custom_default.split(',').nth(21), Some("66"));

        let invalid = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                "baseFileName": "invalid-options",
                "variants": [
                    {"id": "bad", "format": "ass", "assOptions": {"notARealField": 1}}
                ]
            }),
        )
        .await;
        assert_eq!(invalid["isError"], true, "{invalid}");
        let message = tool_error_text(&invalid);
        assert!(message.contains("assOptions"), "{message}");

        // MCP schema：variants.items.properties.assOptions 必须声明完整 properties 且禁止未知字段。
        let infos = tool_infos();
        let derive_schema = &infos
            .iter()
            .find(|info| info.name == "subtitle_derive_bilingual")
            .expect("derive tool schema")
            .input_schema;
        let ass_options_schema =
            &derive_schema["properties"]["variants"]["items"]["properties"]["assOptions"];
        assert_eq!(ass_options_schema["type"], "object");
        assert_eq!(ass_options_schema["additionalProperties"], false);
        let props = ass_options_schema["properties"]
            .as_object()
            .expect("assOptions.properties");
        for key in [
            "primaryMarginV",
            "secondaryMarginV",
            "secondaryOutline",
            "secondaryShadow",
            "autoFitLongLine",
            "gap",
            "primaryScaleX",
            "secondaryFont",
            "secondaryFontSize",
            "secondaryScaleX",
            "secondaryColor",
            "secondaryOutlineColor",
            "secondaryBold",
            "secondaryItalic",
        ] {
            assert!(props.contains_key(key), "assOptions schema missing {key}");
        }
        let mut expected_keys: Vec<String> = serde_json::to_value(SrtToAssOptions::default())
            .expect("serialize options")
            .as_object()
            .expect("options object")
            .keys()
            .cloned()
            .collect();
        expected_keys.sort();
        let mut actual_keys: Vec<String> = props.keys().cloned().collect();
        actual_keys.sort();
        assert_eq!(actual_keys, expected_keys, "assOptions schema fields must match SrtToAssOptions");

        let srt_to_ass_schema = &infos
            .iter()
            .find(|info| info.name == "subtitle_srt_to_ass")
            .expect("srt_to_ass tool schema")
            .input_schema;
        assert_eq!(
            srt_to_ass_schema["properties"]["options"]["properties"],
            ass_options_schema["properties"]
        );
        assert_eq!(
            srt_to_ass_schema["properties"]["options"]["additionalProperties"],
            false
        );

        fn type_matches(schema_type: &Value, value: &Value) -> bool {
            fn one(t: &str, v: &Value) -> bool {
                match t {
                    "string" => v.is_string(),
                    "integer" => v.is_i64() || v.is_u64(),
                    "number" => v.is_number(),
                    "boolean" => v.is_boolean(),
                    "null" => v.is_null(),
                    "object" => v.is_object(),
                    "array" => v.is_array(),
                    _ => true,
                }
            }
            match schema_type {
                Value::String(s) => one(s, value),
                Value::Array(items) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|s| one(s, value)),
                _ => true,
            }
        }
        fn validates_object_schema(schema: &Value, value: &Value) -> bool {
            let Some(obj) = value.as_object() else {
                return false;
            };
            let props = schema.get("properties").and_then(Value::as_object);
            let deny_unknown =
                schema.get("additionalProperties").and_then(Value::as_bool) == Some(false);
            for (key, val) in obj {
                let Some(prop_schema) = props.and_then(|p| p.get(key)) else {
                    if deny_unknown {
                        return false;
                    }
                    continue;
                };
                if !type_matches(&prop_schema["type"], val) {
                    return false;
                }
            }
            true
        }
        assert!(
            validates_object_schema(ass_options_schema, &json!({"primaryMarginV": 77})),
            "valid assOptions should pass schema"
        );
        assert!(
            !validates_object_schema(ass_options_schema, &json!({"notARealField": 1})),
            "unknown assOptions field should be rejected by schema"
        );
    }

    #[tokio::test]
    async fn derive_bilingual_unified_rules_and_file_names_end_to_end() {
        let (dir, ctx) = protocol_test_context_with_renderer(None);
        let output_dir = dir.path().join("allowed-output");
        std::fs::create_dir_all(&output_dir).unwrap();
        let canonical_output = std::fs::canonicalize(&output_dir).unwrap();
        let control = policy_control(full_file_permissions(), vec![canonical_output.clone()]);

        let bilingual_srt = "1\n00:00:01,000 --> 00:00:02,000\n{\\an8}<i>你好,世界，，再见。</i>\n<i>Hello, world! Wait--what?</i>\n\n2\n00:00:02,000 --> 00:00:03,000\n<i>圆周率 3.14，时间 12:30，</i>\n<i>don't stop! a,b...c</i>\n";
        let result = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_derive_bilingual",
                json!({
                    "bilingualSrt": bilingual_srt,
                    "outputDir": output_dir.to_string_lossy(),
                    "variants": [
                        {
                            "fileName": "生化危机：爆发夜 (2026).chs.srt",
                            "format": "srt",
                            "contentMode": "target_only",
                            "cleanup": { "stripHtmlTags": true, "stripAssTags": true },
                            "zhPunctuation": { "mode": "keep_only", "keepChars": "，？！" }
                        },
                        {
                            "fileName": "生化危机：爆发夜 (2026).chs&eng.4k.ass",
                            "format": "ass",
                            "contentMode": "bilingual",
                            "bilingualOrder": "target_first",
                            "cleanup": { "stripHtmlTags": true, "stripAssTags": true, "collapseLines": true },
                            "zhPunctuation": { "mode": "strip_all" },
                            "enPunctuation": {
                                "mode": "keep_only",
                                "keepChars": "!?",
                                "preserveContractionApostrophe": true,
                                "replaceSeparatorsWithSpace": true
                            },
                            "stylePreset": "custom"
                        }
                    ]
                }),
            )
            .await,
        );
        assert_eq!(result["allWritten"], true, "{result}");
        assert_eq!(result["writtenCount"].as_u64(), Some(2));
        let files = result["files"].as_array().expect("files");
        assert_eq!(files.len(), 2);
        let first_id = files[0]["id"].as_str().expect("auto id");
        let second_id = files[1]["id"].as_str().expect("auto id");
        assert!(!first_id.is_empty(), "{result}");
        assert!(!second_id.is_empty(), "{result}");
        assert_ne!(first_id, second_id, "{result}");

        let srt_path = canonical_output.join("生化危机：爆发夜 (2026).chs.srt");
        let ass_path = canonical_output.join("生化危机：爆发夜 (2026).chs&eng.4k.ass");
        assert_eq!(
            files[0]["path"].as_str().map(std::path::PathBuf::from),
            Some(srt_path.clone())
        );
        assert_eq!(
            files[1]["path"].as_str().map(std::path::PathBuf::from),
            Some(ass_path.clone())
        );

        let srt_content = std::fs::read_to_string(&srt_path).expect("derived srt");
        assert!(srt_content.contains("你好，世界，再见"), "{srt_content}");
        assert!(
            srt_content.contains("圆周率 3.14，时间 12:30"),
            "{srt_content}"
        );
        assert!(!srt_content.contains("<i>"), "{srt_content}");
        assert!(!srt_content.contains("{\\an8}"), "{srt_content}");
        assert!(!srt_content.contains("Hello"), "{srt_content}");

        let ass_content = std::fs::read_to_string(&ass_path).expect("derived ass");
        assert!(ass_content.contains("[Script Info]"), "{ass_content}");
        assert!(ass_content.contains("你好 世界 再见"), "{ass_content}");
        assert!(ass_content.contains("Hello world! Wait what?"), "{ass_content}");
        assert!(
            ass_content.contains("圆周率 3.14 时间 12:30"),
            "{ass_content}"
        );
        assert!(
            ass_content.contains("don't stop! a b c"),
            "{ass_content}"
        );
        assert!(!ass_content.contains("<i>"), "{ass_content}");
        assert!(!ass_content.contains("{\\an8}"), "{ass_content}");

        // fileName 仍必须经过导出目标校验：扩展名与 format 不一致时拒绝写入。
        let wrong_ext = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": bilingual_srt,
                "outputDir": output_dir.to_string_lossy(),
                "variants": [
                    {
                        "fileName": "wrong-ext.ass",
                        "format": "srt",
                        "contentMode": "target_only"
                    }
                ]
            }),
        )
        .await;
        assert_eq!(wrong_ext["isError"], true, "{wrong_ext}");
        assert!(!canonical_output.join("wrong-ext.ass").exists());

        // MCP schema：variants 项及清理/标点规则字段必须显式声明并禁止未知字段。
        let infos = tool_infos();
        let derive_schema = &infos
            .iter()
            .find(|info| info.name == "subtitle_derive_bilingual")
            .expect("derive tool schema")
            .input_schema;
        let items = &derive_schema["properties"]["variants"]["items"];
        assert_eq!(items["additionalProperties"], false);
        let props = items["properties"].as_object().expect("variant properties");
        for key in [
            "fileName",
            "contentMode",
            "cleanup",
            "zhPunctuation",
            "enPunctuation",
        ] {
            assert!(props.contains_key(key), "variant schema missing {key}");
        }
        let cleanup_schema = &props["cleanup"];
        assert_eq!(cleanup_schema["additionalProperties"], false);
        let cleanup_props = cleanup_schema["properties"]
            .as_object()
            .expect("cleanup properties");
        for key in ["stripHtmlTags", "stripAssTags", "collapseLines"] {
            assert!(cleanup_props.contains_key(key), "cleanup schema missing {key}");
        }
        let zh_schema = &props["zhPunctuation"];
        assert_eq!(zh_schema["additionalProperties"], false);
        let zh_props = zh_schema["properties"].as_object().expect("zh properties");
        for key in ["mode", "keepChars"] {
            assert!(zh_props.contains_key(key), "zhPunctuation schema missing {key}");
        }
        let en_schema = &props["enPunctuation"];
        assert_eq!(en_schema["additionalProperties"], false);
        let en_props = en_schema["properties"].as_object().expect("en properties");
        for key in [
            "mode",
            "keepChars",
            "preserveContractionApostrophe",
            "replaceSeparatorsWithSpace",
        ] {
            assert!(en_props.contains_key(key), "enPunctuation schema missing {key}");
        }
    }

    #[tokio::test]
    async fn derive_bilingual_mixed_auto_explicit_ids_and_duplicate_file_names() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let control = policy_control(local_no_file_permissions(), Vec::new());

        // 自动 ID 必须预保留后续显式 ID，避免冲突。
        let result = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_derive_bilingual",
                json!({
                    "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                    "baseFileName": "mixed",
                    "variants": [
                        {"format": "srt", "mode": "bilingual"},
                        {"id": "srt_bilingual_0", "format": "srt", "mode": "bilingual"}
                    ]
                }),
            )
            .await,
        );
        assert_eq!(result["allWritten"], true, "{result}");
        let files = result["files"].as_array().expect("files");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["id"], "srt_bilingual_0_2");
        assert_eq!(files[1]["id"], "srt_bilingual_0");
        let path0 = files[0]["path"].as_str().expect("path0");
        let path1 = files[1]["path"].as_str().expect("path1");
        assert_ne!(path0, path1);
        assert!(path0.ends_with("mixed.srt_bilingual_0_2.srt"), "{path0}");
        assert!(path1.ends_with("mixed.srt_bilingual_0.srt"), "{path1}");
        assert!(std::path::Path::new(path0).exists());
        assert!(std::path::Path::new(path1).exists());

        // fileName 推导的自动 ID 同时避开显式 movie / movie_2。
        let result = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_derive_bilingual",
                json!({
                    "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                    "baseFileName": "ids",
                    "variants": [
                        {"fileName": "movie.srt", "format": "srt"},
                        {"id": "movie", "format": "srt"},
                        {"id": "movie_2", "format": "srt"}
                    ]
                }),
            )
            .await,
        );
        assert_eq!(result["allWritten"], true, "{result}");
        let files = result["files"].as_array().expect("files");
        assert_eq!(files.len(), 3);
        assert_eq!(files[0]["id"], "movie_3");
        assert_eq!(files[1]["id"], "movie");
        assert_eq!(files[2]["id"], "movie_2");
        assert!(files[0]["path"]
            .as_str()
            .is_some_and(|path| path.ends_with("movie.srt")));

        // 多个变体解析到同一目标文件名时逐文件报告，首次成功、第二次失败。
        let duplicate_target = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                "variants": [
                    {"fileName": "same-target.srt", "format": "srt"},
                    {"fileName": "same-target.srt", "format": "srt"}
                ]
            }),
        )
        .await;
        assert_eq!(duplicate_target["isError"], true, "{duplicate_target}");
        let payload_text = duplicate_target["content"][0]["text"]
            .as_str()
            .expect("duplicate target payload");
        let payload: Value =
            serde_json::from_str(payload_text).expect("duplicate target payload json");
        assert_eq!(payload["allWritten"], false);
        assert_eq!(payload["writtenCount"].as_u64(), Some(1));
        assert_eq!(payload["failedCount"].as_u64(), Some(1));
        let files = payload["files"].as_array().expect("files");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["status"], "written");
        assert_eq!(files[1]["status"], "failed");
        assert_ne!(files[0]["id"], files[1]["id"]);
        let exports_dir = ctx.paths.data_dir.join("exports");
        assert!(exports_dir.join("same-target.srt").exists());

        // overwrite: true 下同批次两个变体目标相同：必须拒绝覆盖前序变体产物。
        let same_target_conflict = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                "variants": [
                    {"fileName": "same-target.srt", "format": "srt", "mode": "target_only"},
                    {"fileName": "same-target.srt", "format": "srt", "mode": "original_only"}
                ],
                "overwrite": true
            }),
        )
        .await;
        assert_eq!(
            same_target_conflict["isError"], true,
            "{same_target_conflict}"
        );
        let payload_text = same_target_conflict["content"][0]["text"]
            .as_str()
            .expect("same target conflict payload");
        let payload: Value =
            serde_json::from_str(payload_text).expect("same target conflict payload json");
        assert_eq!(payload["allWritten"], false);
        assert_eq!(payload["writtenCount"].as_u64(), Some(1));
        assert_eq!(payload["failedCount"].as_u64(), Some(1));
        let same_target_path = exports_dir.join("same-target.srt");
        let content = std::fs::read_to_string(&same_target_path).expect("same-target content");
        assert!(content.contains("你好，世界！"), "{content}");
        assert!(!content.contains("Hello"), "{content}");

        // 省略 fileName 的默认目标与显式 fileName 相同，同样必须拒绝覆盖。
        let derived_name_conflict = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                "baseFileName": "mixed",
                "variants": [
                    {"id": "one", "format": "srt", "mode": "target_only"},
                    {"fileName": "mixed.one.srt", "format": "srt", "mode": "original_only"}
                ],
                "overwrite": true
            }),
        )
        .await;
        assert_eq!(
            derived_name_conflict["isError"], true,
            "{derived_name_conflict}"
        );
        let payload_text = derived_name_conflict["content"][0]["text"]
            .as_str()
            .expect("derived name conflict payload");
        let payload: Value =
            serde_json::from_str(payload_text).expect("derived name conflict payload json");
        assert_eq!(payload["allWritten"], false);
        assert_eq!(payload["writtenCount"].as_u64(), Some(1));
        assert_eq!(payload["failedCount"].as_u64(), Some(1));
        let mixed_path = exports_dir.join("mixed.one.srt");
        let content = std::fs::read_to_string(&mixed_path).expect("mixed.one.srt content");
        assert!(content.contains("你好，世界！"), "{content}");
        assert!(!content.contains("Hello"), "{content}");

        // 重复显式 ID 必须明确报错。
        let duplicate_ids = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                "variants": [
                    {"id": "dup", "format": "srt"},
                    {"id": "dup", "format": "srt"}
                ]
            }),
        )
        .await;
        let message = tool_error_text(&duplicate_ids);
        assert!(message.contains("dup"), "{message}");

        // Windows 下非 ASCII 大小写别名（如 Ä.srt 与 ä.srt）在同批次 overwrite: true 下也必须判定冲突。
        #[cfg(windows)]
        {
            let upper_alias_path = exports_dir.join("Ä.srt");
            assert!(!upper_alias_path.exists());

            for stage in ["fresh_dir", "preexisting_target"] {
                if stage == "preexisting_target" {
                    std::fs::write(&upper_alias_path, "stale").expect("seed preexisting Ä.srt");
                }
                let unicode_alias_conflict = call_tool_result(
                    &ctx,
                    &control,
                    "subtitle_derive_bilingual",
                    json!({
                        "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                        "variants": [
                            {"fileName": "Ä.srt", "format": "srt", "mode": "target_only"},
                            {"fileName": "ä.srt", "format": "srt", "mode": "original_only"}
                        ],
                        "overwrite": true
                    }),
                )
                .await;
                assert_eq!(
                    unicode_alias_conflict["isError"], true,
                    "{stage}: {unicode_alias_conflict}"
                );
                let payload_text = unicode_alias_conflict["content"][0]["text"]
                    .as_str()
                    .expect("unicode alias conflict payload");
                let payload: Value =
                    serde_json::from_str(payload_text).expect("unicode alias conflict json");
                assert_eq!(payload["allWritten"], false, "{stage}: {payload}");
                assert_eq!(payload["writtenCount"].as_u64(), Some(1), "{stage}: {payload}");
                assert_eq!(payload["failedCount"].as_u64(), Some(1), "{stage}: {payload}");
                let files = payload["files"].as_array().expect("files");
                assert_eq!(files.len(), 2, "{stage}: {payload}");
                assert_eq!(files[0]["status"], "written", "{stage}: {payload}");
                assert_eq!(files[1]["status"], "failed", "{stage}: {payload}");
                let content =
                    std::fs::read_to_string(&upper_alias_path).expect("Ä.srt content");
                assert!(content.contains("你好，世界！"), "{stage}: {content}");
                assert!(!content.contains("Hello"), "{stage}: {content}");
            }
        }
    }

    #[test]
    fn windows_batch_target_key_folds_unicode_case_aliases() {
        assert_eq!(
            windows_batch_target_key(r"F:\out\Ä.srt"),
            windows_batch_target_key(r"F:\out\ä.srt")
        );
        assert_ne!(
            windows_batch_target_key(r"F:\out\ß.srt"),
            windows_batch_target_key(r"F:\out\ss.srt")
        );
        assert_ne!(
            windows_batch_target_key(r"F:\out\Ä.srt"),
            windows_batch_target_key(r"F:\out\Ö.srt")
        );
    }

    #[tokio::test]
    async fn derive_bilingual_revocation_after_first_file_reports_partial_failure() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
        let (gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_hook = Arc::clone(&calls);
        let gate_hook = Arc::clone(&gate);
        control.before_commit_lock_hook = Some(Arc::new(move || {
            if calls_hook.fetch_add(1, Ordering::SeqCst) == 1 {
                // 第二个文件发布前撤销 local_process：提交闭包不得再执行。
                gate_hook.advance_auth(2, McpAccessMode::ReadOnly);
            }
        }));

        let result = call_tool_result(
            &ctx,
            &control,
            "subtitle_derive_bilingual",
            json!({
                "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                "baseFileName": "mixed",
                "variants": [
                    {"id": "a", "format": "srt", "mode": "bilingual"},
                    {"format": "srt", "mode": "bilingual"},
                    {"id": "srt_bilingual_1", "format": "srt", "mode": "bilingual"}
                ]
            }),
        )
        .await;
        assert_eq!(
            result["isError"], true,
            "部分发布后撤销必须外层 isError=true：{result}"
        );
        let text = result["content"][0]["text"]
            .as_str()
            .expect("revocation partial error json");
        let payload: Value = serde_json::from_str(text).expect("revocation partial payload");
        assert_eq!(payload["isError"], true);
        assert_eq!(payload["allWritten"], false);
        assert_eq!(payload["partialFailure"], true);
        assert_eq!(payload["writtenCount"].as_u64(), Some(1));
        assert_eq!(payload["failedCount"].as_u64(), Some(2));
        let files = payload["files"].as_array().expect("files");
        assert_eq!(files.len(), 3);
        assert_eq!(files[0]["id"], "a");
        assert_eq!(files[0]["status"], "written");
        assert_eq!(files[1]["id"], "srt_bilingual_1_2");
        assert_eq!(files[1]["fileName"], "mixed.srt_bilingual_1_2.srt");
        assert_eq!(files[1]["status"], "failed");
        assert_eq!(files[2]["id"], "srt_bilingual_1");
        assert_eq!(files[2]["fileName"], "mixed.srt_bilingual_1.srt");
        assert_eq!(files[2]["status"], "failed");
        let error1 = files[1]["error"].as_str().expect("failed error message 1");
        assert!(error1.contains("权限已撤销"), "{error1}");
        let error2 = files[2]["error"].as_str().expect("failed error message 2");
        assert!(error2.contains("权限已撤销"), "{error2}");

        let exports_dir = ctx.paths.data_dir.join("exports");
        assert!(exports_dir.join("mixed.a.srt").exists());
        assert!(
            !exports_dir.join("mixed.srt_bilingual_1_2.srt").exists(),
            "撤销后不得继续发布后续文件"
        );
        assert!(
            !exports_dir.join("mixed.srt_bilingual_1.srt").exists(),
            "撤销后不得继续发布后续文件"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn derive_bilingual_timeout_after_first_file_reports_partial_failure() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
        let (_gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
        let publish_calls = Arc::new(AtomicUsize::new(0));
        let publish_calls_hook = Arc::clone(&publish_calls);
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_holder = Mutex::new(Some(entered_tx));
        let release_holder = Mutex::new(Some(release_rx));
        control.after_export_publish_hook = Some(Arc::new(move |_path| {
            if publish_calls_hook.fetch_add(1, Ordering::SeqCst) == 0 {
                // 断点位于 a.srt 已发布可见、write_export_target_controlled 尚未返回时。
                if let Some(tx) = entered_holder.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_holder.lock().unwrap().take() {
                    let _ = rx.recv();
                }
            }
        }));
        control.deadline = TokioInstant::now() + Duration::from_millis(500);
        let blocking_permits = Arc::clone(&control.blocking_permits);
        let ctx_task = ctx.clone();
        let control_task = control.clone();
        let task = tokio::spawn(async move {
            call_tool_result(
                &ctx_task,
                &control_task,
                "subtitle_derive_bilingual",
                json!({
                    "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                    "baseFileName": "timeout-partial",
                    "variants": [
                        {"id": "a", "format": "srt"},
                        {"id": "b", "format": "srt"}
                    ]
                }),
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .expect("worker 应停在首个文件发布之后")
            .expect("entered");
        let exports_dir = ctx.paths.data_dir.join("exports");
        assert!(
            exports_dir.join("timeout-partial.a.srt").exists(),
            "钩子触发时 a.srt 应已发布可见"
        );

        // 尚未释放发布后钩子，截止时间到期后请求必须立即返回，并保留 a 的 written 回执。
        let result = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("请求应在截止时间返回，而不是等待阻塞 worker")
            .expect("join");
        assert_eq!(
            result["isError"], true,
            "首个文件已发布后超时必须外层 isError=true：{result}"
        );
        let text = result["content"][0]["text"]
            .as_str()
            .expect("timeout partial json");
        let payload: Value = serde_json::from_str(text).expect("timeout partial payload");
        assert_eq!(payload["isError"], true);
        assert_eq!(payload["allWritten"], false);
        assert_eq!(payload["partialFailure"], true);
        assert_eq!(payload["writtenCount"].as_u64(), Some(1));
        assert_eq!(payload["failedCount"].as_u64(), Some(1));
        let files = payload["files"].as_array().expect("files");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["id"], "a");
        assert_eq!(files[0]["status"], "written");
        assert_eq!(files[1]["id"], "b");
        assert_eq!(files[1]["status"], "failed");
        assert!(files[1]["error"]
            .as_str()
            .is_some_and(|message| message.contains("超时")));

        let _ = release_tx.send(());
        let deadline = TokioInstant::now() + Duration::from_secs(2);
        while blocking_permits.available_permits() < MAX_BLOCKING_TASKS {
            assert!(TokioInstant::now() < deadline, "阻塞 worker 未在预期时间内结束");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(exports_dir.join("timeout-partial.a.srt").exists());
        assert!(
            !exports_dir.join("timeout-partial.b.srt").exists(),
            "截止时间后放行 worker 也不得发布第二个文件"
        );
        assert_eq!(publish_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn direct_call_timeout_after_publish_before_receipt_waits_and_reports_partial_failure() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let mut control = DispatchControl::new(
            Arc::new(Semaphore::new(MAX_BLOCKING_TASKS)),
            CancelSource::new(),
            Duration::from_secs(60),
        );
        assert!(control.auth_gate.is_none(), "边界反例必须走直调路径");

        let receipt_hook_calls = Arc::new(AtomicUsize::new(0));
        let receipt_hook_calls_hook = Arc::clone(&receipt_hook_calls);
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_holder = Mutex::new(Some(entered_tx));
        let release_holder = Mutex::new(Some(release_rx));
        control.before_publish_receipt_hook = Some(Arc::new(move |path: &Path| {
            if receipt_hook_calls_hook.fetch_add(1, Ordering::SeqCst) == 0 {
                assert!(
                    path.exists(),
                    "暂停时首个导出文件应已发布可见：{}",
                    path.display()
                );
                if let Some(tx) = entered_holder.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_holder.lock().unwrap().take() {
                    let _ = rx.recv();
                }
            }
        }));
        let deadline = TokioInstant::now() + Duration::from_millis(500);
        control.deadline = deadline;
        let blocking_permits = Arc::clone(&control.blocking_permits);
        let ctx_task = ctx.clone();
        let control_task = control.clone();
        let task = tokio::spawn(async move {
            call_tool_result(
                &ctx_task,
                &control_task,
                "subtitle_derive_bilingual",
                json!({
                    "bilingualSrt": SAMPLE_BILINGUAL_SRT,
                    "baseFileName": "direct-timeout",
                    "variants": [
                        {"id": "a", "format": "srt"},
                        {"id": "b", "format": "srt"}
                    ]
                }),
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("直调 worker 应停在首个文件发布后、written 回执记录前")
            .expect("entered");
        let exports_dir = ctx.paths.data_dir.join("exports");
        assert!(
            exports_dir.join("direct-timeout.a.srt").exists(),
            "暂停时 a.srt 应已落盘可见"
        );

        // 截止时间已过且回调仍持锁：请求必须阻塞在共享提交锁上，不得在回执记录前返回。
        tokio::time::sleep_until(deadline + Duration::from_millis(100)).await;
        assert!(
            !task.is_finished(),
            "超时请求在 written 回执记录前不得返回，否则会漏报已发布的 a.srt"
        );

        // 放行回执记录，请求应立即完成并报告部分失败。
        let _ = release_tx.send(());
        let result = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("放行回执后请求应返回")
            .expect("join");
        assert_eq!(
            result["isError"], true,
            "直调路径部分发布后超时必须外层 isError=true：{result}"
        );
        let text = result["content"][0]["text"]
            .as_str()
            .expect("direct timeout partial json");
        let payload: Value = serde_json::from_str(text).expect("direct timeout partial payload");
        assert_eq!(payload["isError"], true);
        assert_eq!(payload["allWritten"], false);
        assert_eq!(payload["partialFailure"], true);
        assert_eq!(payload["writtenCount"].as_u64(), Some(1));
        assert_eq!(payload["failedCount"].as_u64(), Some(1));
        let files = payload["files"].as_array().expect("files");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["id"], "a");
        assert_eq!(files[0]["status"], "written");
        assert_eq!(files[1]["id"], "b");
        assert_eq!(files[1]["status"], "failed");
        assert!(files[1]["error"]
            .as_str()
            .is_some_and(|message| message.contains("超时")));

        let wait_deadline = TokioInstant::now() + Duration::from_secs(2);
        while blocking_permits.available_permits() < MAX_BLOCKING_TASKS {
            assert!(
                TokioInstant::now() < wait_deadline,
                "阻塞 worker 未在预期时间内结束"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(exports_dir.join("direct-timeout.a.srt").exists());
        assert!(
            !exports_dir.join("direct-timeout.b.srt").exists(),
            "超时后不得继续发布第二个文件"
        );
        assert_eq!(receipt_hook_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn save_job_sup_output_dir_requires_file_access_and_whitelist() {
        let (dir, ctx) =
            protocol_test_context_with_renderer(Some(protocol_mock_renderer(b"SUP-DATA")));
        let job_id = create_completed_pgs_job(&ctx, "OUTPUT-DIR").await;
        let target_dir = dir.path().join("allowed");
        let outside_dir = dir.path().join("outside");
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        let target_canonical = std::fs::canonicalize(&target_dir).unwrap();
        let control =
            policy_control(full_file_permissions(), vec![target_canonical.clone()]);

        let exported = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_pgs_save_job_sup",
                json!({
                    "id": job_id,
                    "fileName": "custom-dir",
                    "outputDir": target_dir.to_string_lossy()
                }),
            )
            .await,
        );
        let exported_path = std::fs::canonicalize(exported["savedPath"].as_str().unwrap()).unwrap();
        assert_eq!(exported_path, target_canonical.join("custom-dir.sup"));
        assert_eq!(std::fs::read(&exported_path).unwrap(), b"SUP-DATA");

        let no_file_control = policy_control(
            local_no_file_permissions(),
            vec![target_canonical.clone()],
        );
        let denied = call_tool_result(
            &ctx,
            &no_file_control,
            "subtitle_pgs_save_job_sup",
            json!({
                "id": job_id,
                "fileName": "denied",
                "outputDir": target_dir.to_string_lossy()
            }),
        )
        .await;
        let denied_msg = tool_error_text(&denied);
        assert!(denied_msg.contains("file_access"), "{denied_msg}");

        let outside = call_tool_result(
            &ctx,
            &control,
            "subtitle_pgs_save_job_sup",
            json!({
                "id": job_id,
                "fileName": "outside",
                "outputDir": outside_dir.to_string_lossy()
            }),
        )
        .await;
        assert_eq!(outside["isError"], true);
        assert!(!outside_dir.join("outside.sup").exists());
    }

    const SAMPLE_AI_MULTI_SRT: &str = "1\n00:00:01,000 --> 00:00:02,000\nHello one\n\n2\n00:00:03,000 --> 00:00:04,000\nGoodbye two\n\n3\n00:00:05,000 --> 00:00:06,000\nThird line\n";

    struct ProtocolMockAiExecutor<F> {
        handler: F,
    }

    impl<F> AiLlmExecutor for ProtocolMockAiExecutor<F>
    where
        F: Fn(LlmRequest) -> Result<LlmResponse, LlmError> + Send + Sync,
    {
        fn execute<'a>(
            &'a self,
            req: LlmRequest,
            _cancel_rx: tokio::sync::oneshot::Receiver<()>,
        ) -> Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'a>> {
            Box::pin(async move { (self.handler)(req) })
        }
    }

    struct ProtocolPendingAiExecutor;

    impl AiLlmExecutor for ProtocolPendingAiExecutor {
        fn execute<'a>(
            &'a self,
            _req: LlmRequest,
            _cancel_rx: tokio::sync::oneshot::Receiver<()>,
        ) -> Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'a>> {
            Box::pin(async move {
                std::future::pending::<Result<LlmResponse, LlmError>>().await
            })
        }
    }

    fn mock_ai_openai_response(content: &str) -> LlmResponse {
        let body = json!({
            "choices": [{ "message": { "content": content } }],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "total_tokens": 15
            }
        })
        .to_string();
        LlmResponse {
            status: 200,
            content_type: "application/json".to_string(),
            body,
            retry_after: None,
        }
    }

    fn mock_ai_chat_content(req: &LlmRequest) -> String {
        req.payload
            .get("messages")
            .and_then(Value::as_array)
            .and_then(|messages| messages.last())
            .and_then(|message| message.get("content"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    }

    fn mock_ai_smart_handler(req: LlmRequest) -> Result<LlmResponse, LlmError> {
        let user = mock_ai_chat_content(&req);
        let content = if user.contains("<l id=\"") {
            let mut lines = Vec::new();
            for line in user.lines() {
                let line = line.trim();
                let Some(rest) = line.strip_prefix("<l id=\"") else {
                    continue;
                };
                let Some(close) = rest.find('"') else {
                    continue;
                };
                let id = &rest[..close];
                if !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) {
                    lines.push(format!("<l id=\"{id}\">译文 {id}</l>"));
                }
            }
            if lines.is_empty() {
                "[]".to_string()
            } else {
                lines.join("\n")
            }
        } else {
            "[]".to_string()
        };
        Ok(mock_ai_openai_response(&content))
    }

    fn install_mock_ai_jobs(ctx: &mut McpContext) {
        let executor = Arc::new(ProtocolMockAiExecutor {
            handler: mock_ai_smart_handler,
        });
        ctx.ai_jobs = Arc::new(AiJobManager::new(
            executor,
            AiJobLimits {
                backoff_base_ms: 1,
                ..AiJobLimits::default()
            },
        ));
    }

    fn ai_tools_only_permissions() -> McpPermissions {
        McpPermissions {
            read_info: true,
            local_process: false,
            ai_tools: true,
            file_access: false,
        }
    }

    fn ai_tools_file_permissions() -> McpPermissions {
        McpPermissions {
            read_info: true,
            local_process: false,
            ai_tools: true,
            file_access: true,
        }
    }

    fn sample_ai_config(api_key: &str) -> VaultLlmConfig {
        VaultLlmConfig {
            provider_id: "deepseek".to_string(),
            api_url: "https://api.deepseek.com/v1/chat/completions".to_string(),
            api_key: api_key.to_string(),
            model: "deepseek-chat".to_string(),
            temperature: 0.3,
            max_tokens: 2048,
            send_system_prompt: true,
            low_latency_mode: None,
            stream_keep_alive: None,
        }
    }

    fn seed_ai_vault(ctx: &McpContext) {
        let state = ctx
            .vault
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![
                    VaultLlmProfile {
                        id: "p1".to_string(),
                        name: "DeepSeek 主力".to_string(),
                        config: sample_ai_config("sk-translate-secret"),
                    },
                    VaultLlmProfile {
                        id: "local1".to_string(),
                        name: "本地 Ollama".to_string(),
                        config: VaultLlmConfig {
                            provider_id: "ollama".to_string(),
                            api_url: "http://127.0.0.1:11434/v1/chat/completions".to_string(),
                            api_key: String::new(),
                            model: "qwen2.5:14b".to_string(),
                            temperature: 0.3,
                            max_tokens: 2048,
                            send_system_prompt: true,
                            low_latency_mode: None,
                            stream_keep_alive: None,
                        },
                    },
                ],
                cleaner_config: sample_ai_config("sk-cleaner-secret"),
            })
            .expect("migrate vault");
        assert_eq!(state.revision, 1);
    }

    fn seed_ai_presets(ctx: &McpContext) {
        let state = ctx
            .presets
            .save_custom_prompt_templates(
                vec![CustomPromptTemplate {
                    id: "my-preset".to_string(),
                    name: "我的翻译风格".to_string(),
                    description: "简洁风格".to_string(),
                    content: "请使用简洁中文翻译。".to_string(),
                }],
                0,
            )
            .expect("save prompt template");
        let state = ctx
            .presets
            .save_glossaries(
                vec![SyncedGlossary {
                    id: "g1".to_string(),
                    name: "人名表".to_string(),
                    content: "Alice=爱丽丝".to_string(),
                }],
                state.revision,
            )
            .expect("save glossary");
        assert_eq!(state.revision, 2);
    }

    async fn wait_ai_terminal(ctx: &McpContext, job_id: &str) -> AiJobSnapshot {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let snapshot = ctx.ai_jobs.get_job(job_id).expect("job snapshot");
            if snapshot.status.is_terminal() {
                return snapshot;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("等待 AI 任务终态超时：{snapshot:?}");
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn ai_list_profiles_redacts_secrets_and_returns_preset_metadata() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        seed_ai_vault(&ctx);
        seed_ai_presets(&ctx);
        let control = policy_control(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: false,
            },
            Vec::new(),
        );

        let result = call_tool_result(&ctx, &control, "subtitle_ai_list_profiles", json!({})).await;
        let payload = success_payload(&result);
        let text = result["content"][0]["text"].as_str().expect("text");
        for secret in [
            "sk-translate-secret",
            "sk-cleaner-secret",
            "apiKey",
            "apiUrl",
            "api_key",
            "api_url",
            "https://api.deepseek.com",
        ] {
            assert!(!text.contains(secret), "脱敏结果泄漏了 {secret}：{text}");
        }

        assert_eq!(payload["ready"], true);
        assert_eq!(payload["activeTranslationProfileId"], "p1");
        let profiles = payload["profiles"].as_array().expect("profiles");
        assert_eq!(profiles.len(), 2);
        assert_eq!(profiles[0]["id"], "p1");
        assert_eq!(profiles[0]["name"], "DeepSeek 主力");
        assert_eq!(profiles[0]["scope"], "translation");
        assert_eq!(profiles[0]["providerId"], "deepseek");
        assert_eq!(profiles[0]["model"], "deepseek-chat");
        assert_eq!(profiles[0]["hasApiKey"], true);
        assert_eq!(profiles[0]["isActive"], true);
        assert!(profiles[0].get("apiKey").is_none());
        assert!(profiles[0].get("apiUrl").is_none());
        assert_eq!(profiles[1]["id"], "local1");
        assert_eq!(profiles[1]["hasApiKey"], false);
        assert_eq!(profiles[1]["isActive"], false);
        assert_eq!(payload["cleaner"]["id"], "cleaner");
        assert_eq!(payload["cleaner"]["scope"], "cleaner");
        assert_eq!(payload["cleaner"]["hasApiKey"], true);

        let prompt_presets = payload["promptPresets"].as_array().expect("promptPresets");
        assert!(prompt_presets.iter().any(|preset| preset["isBuiltIn"] == true));
        let custom_prompt = prompt_presets
            .iter()
            .find(|preset| preset["id"] == "my-preset")
            .expect("custom prompt preset");
        assert_eq!(custom_prompt["name"], "我的翻译风格");
        assert_eq!(custom_prompt["description"], "简洁风格");
        assert_eq!(custom_prompt["isBuiltIn"], false);
        assert!(custom_prompt.get("content").is_none());
        assert!(prompt_presets
            .iter()
            .all(|preset| preset.get("content").is_none()));

        let glossaries = payload["glossaries"].as_array().expect("glossaries");
        assert_eq!(glossaries.len(), 1);
        assert_eq!(glossaries[0]["id"], "g1");
        assert_eq!(glossaries[0]["name"], "人名表");
        assert!(glossaries[0].get("content").is_none());
    }

    #[tokio::test]
    async fn ai_create_review_job_profile_selection_and_missing_profile_error() {
        let (_dir, mut ctx) = protocol_test_context_with_renderer(None);
        seed_ai_vault(&ctx);
        install_mock_ai_jobs(&mut ctx);
        let control = policy_control(ai_tools_only_permissions(), Vec::new());

        for profile in ["local1", "本地 Ollama"] {
            let created = success_payload(
                &call_tool_result(
                    &ctx,
                    &control,
                    "subtitle_ai_create_review_job",
                    json!({
                        "srt": SAMPLE_AI_MULTI_SRT,
                        "profile": profile,
                        "batchSize": 3,
                        "concurrency": 1,
                    }),
                )
                .await,
            );
            assert_eq!(created["kind"], "ai_review", "{profile}");
            assert_eq!(created["profileId"], "local1", "{profile}");
            assert_eq!(created["profileName"], "本地 Ollama", "{profile}");
            assert_eq!(created["model"], "qwen2.5:14b", "{profile}");
            let job_id = created["jobId"].as_str().expect("review job id").to_string();
            let done = wait_ai_terminal(&ctx, &job_id).await;
            assert_eq!(done.status, AiJobStatus::Done, "{profile}: {done:?}");
        }

        let missing = call_tool_result(
            &ctx,
            &control,
            "subtitle_ai_create_review_job",
            json!({
                "srt": SAMPLE_AI_MULTI_SRT,
                "profile": "nonexistent-profile",
            }),
        )
        .await;
        assert_eq!(missing["isError"], true);
        let missing_message = tool_error_text(&missing);
        assert!(
            missing_message.contains("找不到指定的模型方案")
                && missing_message.contains("nonexistent-profile"),
            "{missing_message}"
        );

        for args in [
            json!({"srt": SAMPLE_AI_MULTI_SRT}),
            json!({"srt": SAMPLE_AI_MULTI_SRT, "profile": "cleaner"}),
            json!({"srt": SAMPLE_AI_MULTI_SRT, "profile": "清理页 AI 审阅"}),
        ] {
            let created = success_payload(
                &call_tool_result(
                    &ctx,
                    &control,
                    "subtitle_ai_create_review_job",
                    args.clone(),
                )
                .await,
            );
            assert_eq!(created["kind"], "ai_review", "{args}");
            assert!(created["profileId"].is_null(), "{args}");
            assert_eq!(created["profileName"], "清理页 AI 审阅", "{args}");
            assert_eq!(created["model"], "deepseek-chat", "{args}");
            let job_id = created["jobId"].as_str().expect("review job id").to_string();
            let done = wait_ai_terminal(&ctx, &job_id).await;
            assert_eq!(done.status, AiJobStatus::Done, "{args}: {done:?}");
        }

        ctx.vault
            .save_translation_store(
                "dup1",
                vec![
                    VaultLlmProfile {
                        id: "dup1".to_string(),
                        name: "重名方案".to_string(),
                        config: sample_ai_config("sk-dup1"),
                    },
                    VaultLlmProfile {
                        id: "dup2".to_string(),
                        name: "重名方案".to_string(),
                        config: sample_ai_config("sk-dup2"),
                    },
                ],
                1,
            )
            .unwrap();
        let ambiguous = call_tool_result(
            &ctx,
            &control,
            "subtitle_ai_create_review_job",
            json!({
                "srt": SAMPLE_AI_MULTI_SRT,
                "profile": " 重名方案 ",
            }),
        )
        .await;
        assert_eq!(ambiguous["isError"], true);
        assert!(ambiguous.get("jobId").is_none());
        let ambiguous_message = tool_error_text(&ambiguous);
        assert!(
            ambiguous_message.contains("不唯一") && ambiguous_message.contains("重名方案"),
            "{ambiguous_message}"
        );
    }

    #[tokio::test]
    async fn ai_create_jobs_enforce_ai_tools_idempotency_and_preset_lookup() {
        let (_dir, mut ctx) = protocol_test_context_with_renderer(None);
        seed_ai_vault(&ctx);
        seed_ai_presets(&ctx);
        install_mock_ai_jobs(&mut ctx);

        let no_ai = policy_control(full_file_permissions(), Vec::new());
        for (tool, args) in [
            (
                "subtitle_ai_create_review_job",
                json!({"srt": SAMPLE_SRT}),
            ),
            (
                "subtitle_ai_create_translate_job",
                json!({"srt": SAMPLE_SRT}),
            ),
        ] {
            let denied = call_tool_result(&ctx, &no_ai, tool, args).await;
            let message = tool_error_text(&denied);
            assert!(message.contains("ai_tools"), "{tool}: {message}");
        }

        let ai_only = policy_control(ai_tools_only_permissions(), Vec::new());

        let review_args = json!({
            "srt": SAMPLE_AI_MULTI_SRT,
            "language": "English",
            "allCapsToNormal": true,
            "customRules": "检查拼写错误",
            "batchSize": 2,
            "concurrency": 1,
            "idempotencyKey": "rev-1"
        });
        let review_first = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_review_job",
                review_args.clone(),
            )
            .await,
        );
        assert_eq!(review_first["kind"], "ai_review");
        assert_eq!(review_first["profileName"], "清理页 AI 审阅");
        assert_eq!(review_first["model"], "deepseek-chat");
        assert_eq!(review_first["totalItems"], 3);
        let review_id = review_first["jobId"]
            .as_str()
            .expect("review job id")
            .to_string();
        let review_second = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_review_job",
                review_args.clone(),
            )
            .await,
        );
        assert_eq!(review_second["jobId"], review_id);
        let mut review_changed = review_args.clone();
        review_changed["language"] = json!("Chinese");
        let review_conflict = call_tool_result(
            &ctx,
            &ai_only,
            "subtitle_ai_create_review_job",
            review_changed,
        )
        .await;
        assert_eq!(review_conflict["isError"], true);
        let conflict_message = tool_error_text(&review_conflict);
        assert!(
            conflict_message.contains("不一致") || conflict_message.contains("幂等"),
            "{conflict_message}"
        );

        let translate_args = json!({
            "srt": SAMPLE_AI_MULTI_SRT,
            "profile": "p1",
            "promptPreset": "my-preset",
            "glossaryName": "g1",
            "inlineGlossary": "Bob=鲍勃",
            "targetLanguage": "简体中文",
            "outputMode": "bilingual",
            "bilingualOrder": "original_first",
            "stripChinesePunctuation": false,
            "stripFillerWords": true,
            "batchSize": 2,
            "concurrency": 1,
            "contextLines": 1,
            "contextAfterLines": 1,
            "idempotencyKey": "tr-1"
        });
        let translate_first = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_translate_job",
                translate_args.clone(),
            )
            .await,
        );
        assert_eq!(translate_first["kind"], "ai_translate");
        assert_eq!(translate_first["profileName"], "DeepSeek 主力");
        assert_eq!(translate_first["model"], "deepseek-chat");
        assert_eq!(translate_first["totalItems"], 3);
        let translate_id = translate_first["jobId"]
            .as_str()
            .expect("translate job id")
            .to_string();
        let translate_second = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_translate_job",
                translate_args.clone(),
            )
            .await,
        );
        assert_eq!(translate_second["jobId"], translate_id);
        let mut translate_changed = translate_args.clone();
        translate_changed["targetLanguage"] = json!("English");
        let translate_conflict = call_tool_result(
            &ctx,
            &ai_only,
            "subtitle_ai_create_translate_job",
            translate_changed,
        )
        .await;
        assert_eq!(translate_conflict["isError"], true);
        let translate_conflict_message = tool_error_text(&translate_conflict);
        assert!(
            translate_conflict_message.contains("不一致")
                || translate_conflict_message.contains("幂等"),
            "{translate_conflict_message}"
        );

        for (args, expected) in [
            (
                json!({"srt": SAMPLE_SRT, "promptPreset": "missing-preset"}),
                "未知提示词预设",
            ),
            (
                json!({"srt": SAMPLE_SRT, "glossaryName": "missing-glossary"}),
                "未知术语表",
            ),
        ] {
            let result = call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_translate_job",
                args,
            )
            .await;
            let message = tool_error_text(&result);
            assert!(message.contains(expected), "{message}");
        }

        let (status, body) = run_rpc(
            &ctx,
            &ai_only,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_ai_create_translate_job",
                    "arguments": {"srt": SAMPLE_SRT, "outputMode": "invalid"}
                }
            }),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body.unwrap()["error"]["code"].as_i64(), Some(-32602));

        let review_done = wait_ai_terminal(&ctx, &review_id).await;
        assert_eq!(review_done.status, AiJobStatus::Done);
        let translate_done = wait_ai_terminal(&ctx, &translate_id).await;
        assert_eq!(translate_done.status, AiJobStatus::Done, "{translate_done:?}");
    }

    #[tokio::test]
    async fn ai_create_jobs_file_path_requires_file_access_and_whitelist() {
        let (dir, mut ctx) = protocol_test_context_with_renderer(None);
        seed_ai_vault(&ctx);
        install_mock_ai_jobs(&mut ctx);

        let allowed_dir = dir.path().join("allowed");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        let srt_path = allowed_dir.join("input.srt");
        std::fs::write(&srt_path, SAMPLE_AI_MULTI_SRT).unwrap();
        let allowed_canonical = std::fs::canonicalize(&allowed_dir).unwrap();
        let srt_path_str = srt_path.to_string_lossy().to_string();

        let without_file_access = policy_control(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: true,
                file_access: false,
            },
            vec![allowed_canonical.clone()],
        );
        for tool in [
            "subtitle_ai_create_review_job",
            "subtitle_ai_create_translate_job",
        ] {
            let denied = call_tool_result(
                &ctx,
                &without_file_access,
                tool,
                json!({"filePath": srt_path_str}),
            )
            .await;
            let message = tool_error_text(&denied);
            assert!(message.contains("file_access"), "{tool}: {message}");
        }

        let with_file_access =
            policy_control(ai_tools_file_permissions(), vec![allowed_canonical]);
        let review = success_payload(
            &call_tool_result(
                &ctx,
                &with_file_access,
                "subtitle_ai_create_review_job",
                json!({"filePath": srt_path_str}),
            )
            .await,
        );
        let review_id = review["jobId"].as_str().expect("review id").to_string();
        let review_done = wait_ai_terminal(&ctx, &review_id).await;
        assert_eq!(review_done.status, AiJobStatus::Done);

        let translate = success_payload(
            &call_tool_result(
                &ctx,
                &with_file_access,
                "subtitle_ai_create_translate_job",
                json!({"filePath": srt_path_str, "outputMode": "target_only"}),
            )
            .await,
        );
        let translate_id = translate["jobId"]
            .as_str()
            .expect("translate id")
            .to_string();
        let translate_done = wait_ai_terminal(&ctx, &translate_id).await;
        assert_eq!(translate_done.status, AiJobStatus::Done, "{translate_done:?}");

        for args in [
            json!({"srt": SAMPLE_SRT, "filePath": srt_path_str}),
            json!({}),
        ] {
            let (status, body) = run_rpc(
                &ctx,
                &with_file_access,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_ai_create_review_job",
                        "arguments": args
                    }
                }),
            )
            .await;
            assert_eq!(status, 200);
            assert_eq!(body.unwrap()["error"]["code"].as_i64(), Some(-32602));
        }
    }

    #[tokio::test]
    async fn ai_get_job_and_results_respect_permissions_variants_and_pagination() {
        let (_dir, mut ctx) = protocol_test_context_with_renderer(None);
        seed_ai_vault(&ctx);
        install_mock_ai_jobs(&mut ctx);

        let ai_control = policy_control(ai_tools_only_permissions(), Vec::new());
        let read_control = policy_control(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: false,
            },
            Vec::new(),
        );

        let created = success_payload(
            &call_tool_result(
                &ctx,
                &ai_control,
                "subtitle_ai_create_translate_job",
                json!({
                    "srt": SAMPLE_AI_MULTI_SRT,
                    "batchSize": 3,
                    "concurrency": 1
                }),
            )
            .await,
        );
        let job_id = created["jobId"]
            .as_str()
            .expect("translate job id")
            .to_string();
        let done = wait_ai_terminal(&ctx, &job_id).await;
        assert_eq!(done.status, AiJobStatus::Done);

        let job = call_tool_result(
            &ctx,
            &read_control,
            "subtitle_ai_get_job",
            json!({"jobId": job_id}),
        )
        .await;
        let job_payload = success_payload(&job);
        let job_text = job["content"][0]["text"].as_str().expect("job text");
        assert!(!job_text.contains("sk-translate-secret"));
        assert!(!job_text.contains("apiKey"));
        assert_eq!(job_payload["jobId"], job_id);
        assert_eq!(job_payload["kind"], "ai_translate");
        assert_eq!(job_payload["status"], "done");
        assert_eq!(job_payload["resultAvailable"], true);
        assert_eq!(job_payload["totalItems"], 3);

        let missing_job = call_tool_result(
            &ctx,
            &read_control,
            "subtitle_ai_get_job",
            json!({"jobId": "missing-job"}),
        )
        .await;
        let missing_job_message = tool_error_text(&missing_job);
        assert!(missing_job_message.contains("不存在"), "{missing_job_message}");

        for job_id_arg in [job_id.as_str(), "missing-job"] {
            let sealed = call_tool_result(
                &ctx,
                &read_control,
                "subtitle_ai_get_job_result",
                json!({"jobId": job_id_arg}),
            )
            .await;
            let message = tool_error_text(&sealed);
            assert!(message.contains("ai_tools"), "{message}");
        }

        let all = success_payload(
            &call_tool_result(
                &ctx,
                &ai_control,
                "subtitle_ai_get_job_result",
                json!({"jobId": job_id}),
            )
            .await,
        );
        assert_eq!(all["jobId"], job_id);
        assert_eq!(all["kind"], "ai_translate");
        assert_eq!(all["status"], "done");
        assert_eq!(all["variant"], "all");
        assert_eq!(all["outputMode"], "bilingual");
        assert_eq!(all["translatedCount"], 3);
        assert_eq!(all["failedCount"], 0);
        assert_eq!(all["totalCues"], 3);
        assert!(all["primarySrt"].as_str().unwrap().contains("Hello one"));
        assert!(all["bilingualSrt"].as_str().unwrap().contains("Hello one"));
        assert!(all["bilingualSrt"].as_str().unwrap().contains("译文 1"));
        assert!(all["targetOnlySrt"].as_str().unwrap().contains("译文 1"));
        assert!(!all["targetOnlySrt"].as_str().unwrap().contains("Hello one"));
        assert!(all.get("srt").is_none());
        assert!(all.get("cues").is_none());

        for (variant, field) in [
            ("primary", "primarySrt"),
            ("bilingual", "bilingualSrt"),
            ("target_only", "targetOnlySrt"),
        ] {
            let selected = success_payload(
                &call_tool_result(
                    &ctx,
                    &ai_control,
                    "subtitle_ai_get_job_result",
                    json!({"jobId": job_id, "variant": variant}),
                )
                .await,
            );
            assert_eq!(selected["variant"], variant);
            assert_eq!(selected["srt"], selected[field]);
            assert!(selected.get("cues").is_none());
        }

        let paged = success_payload(
            &call_tool_result(
                &ctx,
                &ai_control,
                "subtitle_ai_get_job_result",
                json!({
                    "jobId": job_id,
                    "variant": "target_only",
                    "includeCues": true,
                    "cueOffset": 1,
                    "cueLimit": 1
                }),
            )
            .await,
        );
        assert_eq!(paged["cueOffset"], 1);
        assert_eq!(paged["cueLimit"], 1);
        let cues = paged["cues"].as_array().expect("cues");
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0]["index"], 2);
        assert_eq!(cues[0]["original"], "Goodbye two");
        assert_eq!(cues[0]["translated"], "译文 2");
        assert_eq!(cues[0]["failed"], false);

        let remaining = success_payload(
            &call_tool_result(
                &ctx,
                &ai_control,
                "subtitle_ai_get_job_result",
                json!({
                    "jobId": job_id,
                    "variant": "target_only",
                    "includeCues": true,
                    "cueOffset": 2
                }),
            )
            .await,
        );
        let remaining_cues = remaining["cues"].as_array().expect("remaining cues");
        assert_eq!(remaining_cues.len(), 1);
        assert_eq!(remaining_cues[0]["index"], 3);
        assert!(remaining.get("cueLimit").is_none());

        let unsupported_variant = call_tool_result(
            &ctx,
            &ai_control,
            "subtitle_ai_get_job_result",
            json!({"jobId": job_id, "variant": "reviewed"}),
        )
        .await;
        assert_eq!(unsupported_variant["isError"], true);
        let unsupported_message = tool_error_text(&unsupported_variant);
        assert!(unsupported_message.contains("不支持"), "{unsupported_message}");

        let (status, body) = run_rpc(
            &ctx,
            &ai_control,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_ai_get_job_result",
                    "arguments": {"jobId": job_id, "variant": "weird"}
                }
            }),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body.unwrap()["error"]["code"].as_i64(), Some(-32602));

        let missing_result = call_tool_result(
            &ctx,
            &ai_control,
            "subtitle_ai_get_job_result",
            json!({"jobId": "missing-job"}),
        )
        .await;
        assert_eq!(missing_result["isError"], true);
        let missing_result_message = tool_error_text(&missing_result);
        assert!(missing_result_message.contains("不存在"), "{missing_result_message}");

        let review_created = success_payload(
            &call_tool_result(
                &ctx,
                &ai_control,
                "subtitle_ai_create_review_job",
                json!({"srt": SAMPLE_AI_MULTI_SRT}),
            )
            .await,
        );
        let review_id = review_created["jobId"]
            .as_str()
            .expect("review id")
            .to_string();
        let review_done = wait_ai_terminal(&ctx, &review_id).await;
        assert_eq!(review_done.status, AiJobStatus::Done);

        let review_all = success_payload(
            &call_tool_result(
                &ctx,
                &ai_control,
                "subtitle_ai_get_job_result",
                json!({"jobId": review_id}),
            )
            .await,
        );
        assert_eq!(review_all["kind"], "ai_review");
        assert_eq!(review_all["variant"], "all");
        assert!(review_all["reviewedSrt"]
            .as_str()
            .unwrap()
            .contains("Hello one"));
        assert_eq!(review_all["appliedCount"], 0);
        assert_eq!(review_all["totalCues"], 3);
        assert_eq!(review_all["failedBatches"], 0);
        assert!(review_all["suggestions"].is_array());
        assert!(review_all.get("srt").is_none());

        let review_selected = success_payload(
            &call_tool_result(
                &ctx,
                &ai_control,
                "subtitle_ai_get_job_result",
                json!({"jobId": review_id, "variant": "reviewed"}),
            )
            .await,
        );
        assert_eq!(review_selected["srt"], review_selected["reviewedSrt"]);

        let review_bad_variant = call_tool_result(
            &ctx,
            &ai_control,
            "subtitle_ai_get_job_result",
            json!({"jobId": review_id, "variant": "bilingual"}),
        )
        .await;
        assert_eq!(review_bad_variant["isError"], true);
        let review_bad_message = tool_error_text(&review_bad_variant);
        assert!(review_bad_message.contains("不支持"), "{review_bad_message}");
    }

    #[tokio::test]
    async fn ai_get_job_result_rejects_oversized_inline_payload_with_structured_error() {
        let (_dir, mut ctx) = protocol_test_context_with_renderer(None);
        seed_ai_vault(&ctx);
        let huge_translation = "译".repeat(1_000_000);
        let executor = Arc::new(ProtocolMockAiExecutor {
            handler: move |_req: LlmRequest| {
                let content = format!("<l id=\"1\">{huge_translation}</l>");
                Ok(mock_ai_openai_response(&content))
            },
        });
        ctx.ai_jobs = Arc::new(AiJobManager::new(
            executor,
            AiJobLimits {
                backoff_base_ms: 1,
                ..AiJobLimits::default()
            },
        ));
        let control = policy_control(
            McpPermissions {
                read_info: true,
                local_process: true,
                ai_tools: true,
                file_access: false,
            },
            Vec::new(),
        );
        let big_input = format!(
            "1\n00:00:01,000 --> 00:00:02,000\n{}\n",
            "a".repeat(1024 * 1024)
        );
        let created = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_ai_create_translate_job",
                json!({"srt": big_input, "outputMode": "bilingual"}),
            )
            .await,
        );
        let job_id = created["jobId"].as_str().expect("job id").to_string();
        let done = wait_ai_terminal(&ctx, &job_id).await;
        assert_eq!(done.status, AiJobStatus::Done);

        let oversized = call_tool_result(
            &ctx,
            &control,
            "subtitle_ai_get_job_result",
            json!({"jobId": job_id}),
        )
        .await;
        assert_eq!(oversized["isError"], true);
        let text = oversized["content"][0]["text"]
            .as_str()
            .expect("oversize structured json");
        let payload: Value = serde_json::from_str(text).expect("oversize payload json");
        assert_eq!(payload["code"], "result_too_large");
        assert_eq!(payload["jobId"], job_id);
        assert_eq!(payload["maxInlineBytes"], MAX_AI_RESULT_INLINE_BYTES);
        let size_bytes = payload["sizeBytes"].as_u64().expect("sizeBytes");
        assert!(
            size_bytes > MAX_AI_RESULT_INLINE_BYTES as u64,
            "sizeBytes={size_bytes}"
        );
        let suggestions = serde_json::to_string(&payload["suggestions"]).unwrap();
        assert!(suggestions.contains("includeCues"), "{suggestions}");
        assert!(suggestions.contains("cueOffset"), "{suggestions}");
        assert!(suggestions.contains("cueLimit"), "{suggestions}");
        assert!(suggestions.contains("subtitle_export_file"), "{suggestions}");
        assert!(suggestions.contains("aiJobId"), "{suggestions}");
        assert!(suggestions.contains("local_process"), "{suggestions}");
        assert!(payload["error"].as_str().is_some_and(|msg| !msg.is_empty()));

        assert_eq!(payload["requestedVariant"], "all");
        assert_eq!(payload["variant"], "primary");
        assert_eq!(payload["aiJobId"], job_id);
        assert_eq!(payload["fileName"], "ai-result.srt");
        let export_arguments = payload["exportArguments"].clone();
        assert_eq!(export_arguments["aiJobId"], job_id);
        assert_eq!(export_arguments["variant"], "primary");
        assert_eq!(export_arguments["fileName"], "ai-result.srt");

        let exported = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_export_file",
                export_arguments,
            )
            .await,
        );
        let saved_path = exported["savedPath"].as_str().expect("savedPath");
        let exported_text = std::fs::read_to_string(saved_path).expect("read exported file");
        let expected_primary = match ctx.ai_jobs.get_job_result(&job_id) {
            AiJobResultLookup::Ready(result_payload) => match result_payload.result {
                AiJobResultData::Translate(result) => result.primary_srt,
                AiJobResultData::Review(_) => panic!("应返回翻译任务结果"),
            },
            AiJobResultLookup::NotReady(_) => panic!("任务应已完成"),
            AiJobResultLookup::Expired(_) => panic!("任务产物不应过期"),
            AiJobResultLookup::NotFound => panic!("任务应存在"),
        };
        assert_eq!(exported_text, expected_primary);

        let smaller_variant = success_payload(
            &call_tool_result(
                &ctx,
                &control,
                "subtitle_ai_get_job_result",
                json!({
                    "jobId": job_id,
                    "variant": "target_only",
                    "includeCues": false
                }),
            )
            .await,
        );
        assert!(smaller_variant["targetOnlySrt"]
            .as_str()
            .unwrap()
            .contains('译'));
    }

    #[tokio::test]
    async fn ai_cancel_job_accepts_local_process_or_ai_tools_and_blocks_without_either() {
        let (_dir, mut ctx) = protocol_test_context_with_renderer(None);
        seed_ai_vault(&ctx);
        let manager = Arc::new(AiJobManager::new(
            Arc::new(ProtocolPendingAiExecutor),
            AiJobLimits {
                backoff_base_ms: 1,
                max_concurrent_jobs: 1,
                max_queue_size: 16,
                ..AiJobLimits::default()
            },
        ));
        ctx.ai_jobs = Arc::clone(&manager);

        let ai_only = policy_control(ai_tools_only_permissions(), Vec::new());
        let local_only = policy_control(
            McpPermissions {
                read_info: true,
                local_process: true,
                ai_tools: false,
                file_access: false,
            },
            Vec::new(),
        );
        let neither = policy_control(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: true,
            },
            Vec::new(),
        );

        let first = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_translate_job",
                json!({"srt": SAMPLE_SRT}),
            )
            .await,
        );
        let first_id = first["jobId"].as_str().expect("first id").to_string();
        assert_eq!(first["status"], "running");

        let second = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_translate_job",
                json!({"srt": SAMPLE_SRT}),
            )
            .await,
        );
        let second_id = second["jobId"].as_str().expect("second id").to_string();
        assert_eq!(second["status"], "queued");

        // local_process=true && ai_tools=false 仍可取消。
        let cancel_second = success_payload(
            &call_tool_result(
                &ctx,
                &local_only,
                "subtitle_ai_cancel_job",
                json!({"jobId": second_id}),
            )
            .await,
        );
        assert_eq!(cancel_second["cancelStatus"], "cancelled");
        assert_eq!(cancel_second["snapshot"]["jobId"], second_id);
        assert_eq!(cancel_second["snapshot"]["status"], "cancelled");

        let cancel_again = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_cancel_job",
                json!({"jobId": second_id}),
            )
            .await,
        );
        assert_eq!(cancel_again["cancelStatus"], "already_terminal");
        assert_eq!(cancel_again["snapshot"]["status"], "cancelled");

        // ai_tools=true && local_process=false 也可取消。
        let third = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_translate_job",
                json!({"srt": SAMPLE_SRT}),
            )
            .await,
        );
        let third_id = third["jobId"].as_str().expect("third id").to_string();
        assert_eq!(third["status"], "queued");
        let cancel_third = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_cancel_job",
                json!({"jobId": third_id}),
            )
            .await,
        );
        assert_eq!(cancel_third["cancelStatus"], "cancelled");
        assert_eq!(cancel_third["snapshot"]["status"], "cancelled");

        // 两者都关闭时拒绝且不得改变任务状态。
        let fourth = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_create_translate_job",
                json!({"srt": SAMPLE_SRT}),
            )
            .await,
        );
        let fourth_id = fourth["jobId"].as_str().expect("fourth id").to_string();
        assert_eq!(fourth["status"], "queued");
        let denied = call_tool_result(
            &ctx,
            &neither,
            "subtitle_ai_cancel_job",
            json!({"jobId": fourth_id}),
        )
        .await;
        assert_eq!(denied["isError"], true);
        let denied_message = tool_error_text(&denied);
        assert!(denied_message.contains("local_process"), "{denied_message}");
        assert!(denied_message.contains("ai_tools"), "{denied_message}");
        let still_queued = success_payload(
            &call_tool_result(
                &ctx,
                &ai_only,
                "subtitle_ai_get_job",
                json!({"jobId": fourth_id}),
            )
            .await,
        );
        assert_eq!(still_queued["status"], "queued");

        let missing = call_tool_result(
            &ctx,
            &local_only,
            "subtitle_ai_cancel_job",
            json!({"jobId": "missing-job"}),
        )
        .await;
        assert_eq!(missing["isError"], true);
        let missing_message = tool_error_text(&missing);
        assert!(missing_message.contains("不存在"), "{missing_message}");

        // 运行中的任务被取消时先返回 cancelling 快照。
        let cancel_first = success_payload(
            &call_tool_result(
                &ctx,
                &local_only,
                "subtitle_ai_cancel_job",
                json!({"jobId": first_id}),
            )
            .await,
        );
        assert_eq!(cancel_first["cancelStatus"], "cancelling");
        assert_eq!(cancel_first["snapshot"]["jobId"], first_id);
        assert_eq!(cancel_first["snapshot"]["status"], "cancelling");

        manager.cancel_all_active_jobs(crate::ai_jobs::AiCancelReason::UserRequested);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn delete_style_preset_barrier_allows_single_thread_tokio_progress_and_revocation() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let admin_control = policy_control(McpPermissions::all(), Vec::new());
        let saved = success_payload(
            &call_tool_result(
                &ctx,
                &admin_control,
                "subtitle_save_style_preset",
                json!({"id": "p1", "name": "方案一", "align": 3}),
            )
            .await,
        );
        assert_eq!(saved["revision"].as_u64(), Some(1));

        let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
        let (gate, control) = gated_control_with_policy(CancelSource::new(), policy);
        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        ctx.presets
            .set_before_authorize_publish_hook(Some(Arc::new(move || {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().unwrap().take() {
                    let _ = rx.recv();
                }
            })));

        let ctx_delete = ctx.clone();
        let control_delete = control.clone();
        let delete_task = tokio::spawn(async move {
            tool_delete_style_preset(&ctx_delete, &json!({"id": "p1"}), &control_delete).await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("delete 任务未在发布前屏障暂停")
            .expect("entered channel");

        // 1) 在单线程 Tokio runtime 上，独立任务必须仍能推进。
        let independent = tokio::spawn(async { 40usize + 2 });
        let independent_result = tokio::time::timeout(Duration::from_secs(2), independent)
            .await
            .expect("单线程 Tokio runtime 应持续推进")
            .expect("independent join");
        assert_eq!(independent_result, 42);

        // 2) 撤销授权不得与存储锁发生死锁，并能立即完成。
        gate.advance_policy(McpPolicySnapshot::new(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: false,
            },
            Vec::new(),
            1,
        ));

        release_tx.send(()).expect("放行发布前屏障");
        let delete_result = tokio::time::timeout(Duration::from_secs(3), delete_task)
            .await
            .expect("释放屏障后 delete 任务应退出")
            .expect("delete task join");
        assert!(matches!(delete_result, Err(AbortReason::Unauthorized)));

        // load_snapshot 会等待阻塞线程完成临时文件清理并释放存储锁。
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 1);
        assert_eq!(snapshot.custom_style_presets.len(), 1);
        assert_eq!(snapshot.custom_style_presets[0].id, "p1");
        assert!(!std::fs::read_dir(&ctx.paths.data_dir).unwrap().any(|entry| {
            entry
                .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                .unwrap_or(false)
        }));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn save_style_preset_barrier_deadline_expiry_aborts_without_side_effects() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
        let (_gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
        control.deadline = TokioInstant::now() + Duration::from_millis(80);

        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        ctx.presets
            .set_before_authorize_publish_hook(Some(Arc::new(move || {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().unwrap().take() {
                    let _ = rx.recv();
                }
            })));

        let ctx_save = ctx.clone();
        let control_save = control.clone();
        let save_task = tokio::spawn(async move {
            tool_save_style_preset(
                &ctx_save,
                &json!({"id": "deadline_p", "name": "超时方案", "align": 7}),
                &control_save,
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("save 任务未在发布前屏障暂停")
            .expect("entered channel");

        // 等待请求截止时间到期，并在放行屏障前确认单线程 Tokio 已感知超时中止。
        tokio::time::sleep(Duration::from_millis(120)).await;
        let save_result = tokio::time::timeout(Duration::from_secs(2), save_task)
            .await
            .expect("超过截止时间后 save 任务应立即返回超时")
            .expect("save task join");
        assert!(matches!(save_result, Err(AbortReason::Timeout)));

        release_tx.send(()).expect("放行发布前屏障");
        // load_snapshot 会等待阻塞线程完成临时文件清理并释放存储锁。
        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 0);
        assert!(snapshot.custom_style_presets.is_empty());
        assert!(!std::fs::read_dir(&ctx.paths.data_dir).unwrap().any(|entry| {
            entry
                .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                .unwrap_or(false)
        }));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn save_style_preset_barrier_post_publish_deadline_expiry_returns_committed_result() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let admin_control = policy_control(McpPermissions::all(), Vec::new());
        let seeded = success_payload(
            &call_tool_result(
                &ctx,
                &admin_control,
                "subtitle_save_style_preset",
                json!({"id": "p1", "name": "方案一", "align": 2}),
            )
            .await,
        );
        assert_eq!(seeded["revision"].as_u64(), Some(1));

        let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
        let (_gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
        control.deadline = TokioInstant::now() + Duration::from_millis(80);

        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        ctx.presets
            .set_before_sync_dir_hook(Some(Arc::new(move || {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().unwrap().take() {
                    let _ = rx.recv();
                }
            })));

        let ctx_save = ctx.clone();
        let control_save = control.clone();
        let save_task = tokio::spawn(async move {
            tool_save_style_preset(
                &ctx_save,
                &json!({"id": "p2", "name": "方案二", "align": 8}),
                &control_save,
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("save 任务未在 publish 后、sync_dir 前屏障暂停")
            .expect("entered channel");

        // 超过请求截止时间后放行 sync_dir：已进入不可逆提交，绝不可误报为 Timeout。
        tokio::time::sleep(Duration::from_millis(120)).await;
        release_tx.send(()).expect("放行 sync_dir 屏障");

        let save_result = tokio::time::timeout(Duration::from_secs(3), save_task)
            .await
            .expect("放行 sync_dir 后 save 任务应返回已提交结果")
            .expect("save task join");
        let payload = match save_result {
            Ok(Ok(ToolOutcome::SuccessJson(value))) => value,
            other => panic!("expected committed success, got {other:?}"),
        };
        assert_eq!(payload["revision"].as_u64(), Some(2));
        assert_eq!(payload["preset"]["id"], "p2");
        assert_eq!(payload["preset"]["align"], 8);

        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 2);
        assert!(snapshot.custom_style_presets.iter().any(|p| p.id == "p2"));
        let reloaded = AppPresetsStore::new(&ctx.paths.data_dir)
            .load_snapshot()
            .expect("reloaded snapshot");
        assert_eq!(reloaded.revision, 2);
        assert!(reloaded.custom_style_presets.iter().any(|p| p.id == "p2"));
        assert!(!std::fs::read_dir(&ctx.paths.data_dir).unwrap().any(|entry| {
            entry
                .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                .unwrap_or(false)
        }));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn save_style_preset_barrier_post_publish_cancel_with_sync_dir_failure_preserves_durability_unconfirmed() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let admin_control = policy_control(McpPermissions::all(), Vec::new());
        let seeded = success_payload(
            &call_tool_result(
                &ctx,
                &admin_control,
                "subtitle_save_style_preset",
                json!({"id": "p1", "name": "方案一", "align": 2}),
            )
            .await,
        );
        assert_eq!(seeded["revision"].as_u64(), Some(1));

        let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
        let (_gate, control) = gated_control_with_policy(CancelSource::new(), policy);

        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        ctx.presets
            .set_before_sync_dir_hook(Some(Arc::new(move || {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().unwrap().take() {
                    let _ = rx.recv();
                }
                // 在即将执行 staged.sync_dir() 的阻塞工作线程内注入目录同步失败。
                crate::vault::arm_dir_sync_failure_for_test();
            })));

        let ctx_save = ctx.clone();
        let control_save = control.clone();
        let save_task = tokio::spawn(async move {
            tool_save_style_preset(
                &ctx_save,
                &json!({"id": "p2", "name": "方案二", "align": 8}),
                &control_save,
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("save 任务未在 publish 后、sync_dir 前屏障暂停")
            .expect("entered channel");

        // 触发请求取消并让出调度确保已进入取消分支后，再放行 sync_dir：
        // 已进入不可逆提交且 sync_dir 失败，必须返回保留 DurabilityUnconfirmed 语义的工具错误，
        // 而非 AbortReason::Cancelled。
        control.cancel.cancel();
        tokio::time::sleep(Duration::from_millis(15)).await;
        release_tx.send(()).expect("放行 sync_dir 屏障");

        let save_result = tokio::time::timeout(Duration::from_secs(3), save_task)
            .await
            .expect("放行 sync_dir 后 save 任务应返回工具错误")
            .expect("save task join");
        match save_result {
            Ok(Ok(ToolOutcome::Error(message))) => {
                assert!(
                    message.contains("目录持久性未确认"),
                    "期望返回 DurabilityUnconfirmed 语义错误，实际：{message}"
                );
            }
            other => panic!("expected DurabilityUnconfirmed ToolOutcome::Error, got {other:?}"),
        }

        let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
        assert_eq!(snapshot.revision, 2);
        assert!(snapshot.custom_style_presets.iter().any(|p| p.id == "p2"));
        let reloaded = AppPresetsStore::new(&ctx.paths.data_dir)
            .load_snapshot()
            .expect("reloaded snapshot");
        assert_eq!(reloaded.revision, 2);
        assert!(reloaded.custom_style_presets.iter().any(|p| p.id == "p2"));
        assert!(!std::fs::read_dir(&ctx.paths.data_dir).unwrap().any(|entry| {
            entry
                .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                .unwrap_or(false)
        }));
    }

    #[test]
    fn style_preset_barrier_max_blocking_threads_1_aborts_before_release_without_stall() {
        struct BarrierReleaseGuard {
            tx: Option<std::sync::mpsc::Sender<()>>,
        }
        impl BarrierReleaseGuard {
            fn release(&mut self) {
                if let Some(tx) = self.tx.take() {
                    let _ = tx.send(());
                }
            }
        }
        impl Drop for BarrierReleaseGuard {
            fn drop(&mut self) {
                self.release();
            }
        }

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .expect("build max_blocking_threads(1) runtime");

        runtime.block_on(async {
            // (a) max_blocking_threads(1) 下超时：必须在放行屏障前立即返回 Timeout，不得在阻塞池排队卡死。
            {
                let (_dir, ctx) = protocol_test_context_with_renderer(None);
                let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
                let (_gate, mut control) = gated_control_with_policy(CancelSource::new(), policy);
                control.deadline = TokioInstant::now() + Duration::from_millis(60);

                let (entered_tx, entered_rx) = oneshot::channel::<()>();
                let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
                let mut release_guard = BarrierReleaseGuard {
                    tx: Some(release_tx),
                };
                let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
                let release_rx = Arc::new(Mutex::new(Some(release_rx)));
                ctx.presets
                    .set_before_authorize_publish_hook(Some(Arc::new(move || {
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_rx.lock().unwrap().take() {
                            let _ = rx.recv();
                        }
                    })));

                let ctx_save = ctx.clone();
                let control_save = control.clone();
                let save_task = tokio::spawn(async move {
                    tool_save_style_preset(
                        &ctx_save,
                        &json!({"id": "p_deadline", "name": "超时方案", "align": 7}),
                        &control_save,
                    )
                    .await
                });

                tokio::time::timeout(Duration::from_secs(3), entered_rx)
                    .await
                    .expect("save 任务未在发布前屏障暂停")
                    .expect("entered channel");

                let result = tokio::time::timeout(Duration::from_secs(2), save_task)
                    .await
                    .expect("max_blocking_threads(1) 下超过截止时间应在放行屏障前立即返回 Timeout")
                    .expect("save task join");
                assert!(matches!(result, Err(AbortReason::Timeout)));

                release_guard.release();
                let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
                assert_eq!(snapshot.revision, 0);
                assert!(snapshot.custom_style_presets.is_empty());
                let reloaded = AppPresetsStore::new(&ctx.paths.data_dir)
                    .load_snapshot()
                    .expect("reloaded snapshot");
                assert_eq!(reloaded.revision, 0);
                assert!(reloaded.custom_style_presets.is_empty());
                assert!(!std::fs::read_dir(&ctx.paths.data_dir).unwrap().any(|entry| {
                    entry
                        .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                        .unwrap_or(false)
                }));
            }

            // (b) max_blocking_threads(1) 下显式取消：必须在放行屏障前立即返回 Cancelled。
            {
                let (_dir, ctx) = protocol_test_context_with_renderer(None);
                let admin_control = policy_control(McpPermissions::all(), Vec::new());
                let seeded = success_payload(
                    &call_tool_result(
                        &ctx,
                        &admin_control,
                        "subtitle_save_style_preset",
                        json!({"id": "p1", "name": "方案一", "align": 3}),
                    )
                    .await,
                );
                assert_eq!(seeded["revision"].as_u64(), Some(1));

                let policy = McpPolicySnapshot::new(local_no_file_permissions(), Vec::new(), 1);
                let (_gate, control) = gated_control_with_policy(CancelSource::new(), policy);

                let (entered_tx, entered_rx) = oneshot::channel::<()>();
                let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
                let mut release_guard = BarrierReleaseGuard {
                    tx: Some(release_tx),
                };
                let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
                let release_rx = Arc::new(Mutex::new(Some(release_rx)));
                ctx.presets
                    .set_before_authorize_publish_hook(Some(Arc::new(move || {
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_rx.lock().unwrap().take() {
                            let _ = rx.recv();
                        }
                    })));

                let ctx_delete = ctx.clone();
                let control_delete = control.clone();
                let delete_task = tokio::spawn(async move {
                    tool_delete_style_preset(&ctx_delete, &json!({"id": "p1"}), &control_delete)
                        .await
                });

                tokio::time::timeout(Duration::from_secs(3), entered_rx)
                    .await
                    .expect("delete 任务未在发布前屏障暂停")
                    .expect("entered channel");

                control.cancel.cancel();
                let result = tokio::time::timeout(Duration::from_secs(2), delete_task)
                    .await
                    .expect("max_blocking_threads(1) 下显式取消应在放行屏障前立即返回 Cancelled")
                    .expect("delete task join");
                assert!(matches!(result, Err(AbortReason::Cancelled)));

                release_guard.release();
                let snapshot = ctx.presets.load_snapshot().expect("presets snapshot");
                assert_eq!(snapshot.revision, 1);
                assert_eq!(snapshot.custom_style_presets.len(), 1);
                assert_eq!(snapshot.custom_style_presets[0].id, "p1");
                let reloaded = AppPresetsStore::new(&ctx.paths.data_dir)
                    .load_snapshot()
                    .expect("reloaded snapshot");
                assert_eq!(reloaded.revision, 1);
                assert_eq!(reloaded.custom_style_presets.len(), 1);
                assert_eq!(reloaded.custom_style_presets[0].id, "p1");
                assert!(!std::fs::read_dir(&ctx.paths.data_dir).unwrap().any(|entry| {
                    entry
                        .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                        .unwrap_or(false)
                }));
            }
        });
    }

    #[tokio::test]
    async fn app_info_and_list_fonts_follow_live_custom_fonts_dir_override() {
        let (_dir, ctx) = protocol_test_context_with_renderer(None);
        let live = ctx.clone();
        let custom_dir = tempfile::tempdir().expect("custom fonts dir");
        let font_src = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fonts-builtin/Roboto-Medium.ttf");
        std::fs::copy(&font_src, custom_dir.path().join("Roboto-Medium.ttf"))
            .expect("copy sample font");
        let custom_str = custom_dir.path().to_str().unwrap().to_string();

        let control = policy_control(
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: false,
            },
            Vec::new(),
        );

        let initial_info =
            success_payload(&call_tool_result(&live, &control, "subtitle_app_info", json!({})).await);
        assert_eq!(initial_info["customFontsDirOverridden"], false);
        assert_eq!(
            initial_info["customFontsDir"],
            crate::paths::display_path_without_verbatim(&ctx.paths.custom_fonts_dir)
        );
        assert_eq!(
            initial_info["defaultCustomFontsDir"],
            crate::paths::display_path_without_verbatim(&ctx.paths.custom_fonts_dir)
        );
        assert_eq!(
            initial_info["customFontsDirs"],
            json!([crate::paths::display_path_without_verbatim(
                &ctx.paths.custom_fonts_dir
            )])
        );
        let initial_fonts =
            success_payload(&call_tool_result(&live, &control, "subtitle_list_fonts", json!({})).await);
        assert_eq!(initial_fonts["dirs"]["custom_count"], 0);

        // 通过原始 ctx 写入覆盖，现有的 live 克隆（模拟已在运行的 MCP 服务）应立即可见。
        ctx.paths
            .set_custom_fonts_dir_override(Some(&custom_str))
            .expect("set override");

        let info =
            success_payload(&call_tool_result(&live, &control, "subtitle_app_info", json!({})).await);
        assert_eq!(info["customFontsDir"], custom_str);
        assert_eq!(info["customFontsDirs"], json!([custom_str]));
        assert_eq!(
            info["defaultCustomFontsDir"],
            crate::paths::display_path_without_verbatim(&ctx.paths.custom_fonts_dir)
        );
        assert_eq!(info["customFontsDirOverridden"], true);

        let fonts =
            success_payload(&call_tool_result(&live, &control, "subtitle_list_fonts", json!({})).await);
        assert_eq!(fonts["dirs"]["custom_count"], 1);
        assert_eq!(fonts["fonts"][0]["source"], "custom");
        assert_eq!(fonts["fonts"][0]["file"], "Roboto-Medium.ttf");

        // 重置后同样立即反映到已存在的 live 上下文。
        ctx.paths
            .set_custom_fonts_dir_override(None)
            .expect("reset override");
        let reset_info =
            success_payload(&call_tool_result(&live, &control, "subtitle_app_info", json!({})).await);
        assert_eq!(reset_info["customFontsDirOverridden"], false);
        assert_eq!(
            reset_info["customFontsDir"],
            crate::paths::display_path_without_verbatim(&ctx.paths.custom_fonts_dir)
        );
        let reset_fonts =
            success_payload(&call_tool_result(&live, &control, "subtitle_list_fonts", json!({})).await);
        assert_eq!(reset_fonts["dirs"]["custom_count"], 0);
    }
}
