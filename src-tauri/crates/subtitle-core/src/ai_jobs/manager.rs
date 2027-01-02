//! AI 审阅 / AI 翻译异步任务管理器（对应原前端批量执行与任务队列）。
//!
//! 设计要点：
//! - 所有任务状态变更都在管理器互斥锁内完成；终态只提交一次，取消优先于完成。
//! - 审阅 / 翻译运行器均为纯离线可注入执行器，生产默认 `LiveLlmExecutor` 走 `LlmClient`。
//! - 所有对外错误均为固定脱敏文案，绝不包含 API Key 或上游原始响应体。
//! - 产物按序列化字节数计入全局预算，超预算时按终态时间淘汰最旧产物，元数据保留到 TTL。

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::{oneshot, watch, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;

use crate::llm::{LlmClient, LlmError, LlmRequest, LlmResponse};
use crate::subtitle::{parse_srt, SrtCue};
use crate::vault::ResolvedLlmConfig;

use super::protocol::{
    apply_review_suggestions, build_llm_payload, build_translation_placeholder_maps,
    classify_llm_extract_error, classify_llm_http_error,
    extract_llm_text_and_usage_from_response_detailed,
    finalize_and_format_translation_result, normalize_llm_api_url,
    parse_and_validate_review_response, parse_and_validate_translation_response,
    prepare_review_batch, prepare_review_batch_cues, prepare_translation_batch,
};
use super::types::{
    AiErrorClass, AiJobKind, AiJobSnapshot, AiJobStatus, AiReviewJobInput, AiReviewResult,
    AiReviewSuggestion, AiTranslateJobInput, AiTranslateResult, AiUsageSummary,
};

const DEFAULT_BATCH_SIZE: usize = 20;
const MAX_REVIEW_BATCH_SIZE: usize = 50;
const DEFAULT_CONCURRENCY: usize = 3;
const MAX_CONCURRENCY: usize = 5;
const DEFAULT_CANCEL_MESSAGE: &str = "任务已取消";
const SHUTDOWN_CANCEL_MESSAGE: &str = "应用正在退出，任务已取消";

/// 离线可注入的 LLM 执行器抽象。
pub trait AiLlmExecutor: Send + Sync {
    fn execute<'a>(
        &'a self,
        req: LlmRequest,
        cancel_rx: oneshot::Receiver<()>,
    ) -> Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'a>>;
}

/// 生产环境执行器：转调 `LlmClient::send_request_with_cancel`。
pub struct LiveLlmExecutor {
    client: Arc<LlmClient>,
}

impl LiveLlmExecutor {
    pub fn new(client: Arc<LlmClient>) -> Self {
        Self { client }
    }
}

impl AiLlmExecutor for LiveLlmExecutor {
    fn execute<'a>(
        &'a self,
        req: LlmRequest,
        cancel_rx: oneshot::Receiver<()>,
    ) -> Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'a>> {
        Box::pin(async move {
            self.client
                .send_request_with_cancel(req, cancel_rx)
                .await
        })
    }
}

/// AI 任务队列与产物预算限制。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiJobLimits {
    pub max_input_bytes: usize,
    pub max_queue_size: usize,
    pub max_concurrent_jobs: usize,
    pub max_global_http_concurrency: usize,
    pub max_terminal_jobs: usize,
    pub max_total_artifact_bytes: u64,
    pub artifact_ttl: Duration,
    pub metadata_ttl: Duration,
    pub backoff_base_ms: u64,
}

impl Default for AiJobLimits {
    fn default() -> Self {
        Self {
            max_input_bytes: 2 * 1024 * 1024,
            max_queue_size: 5,
            max_concurrent_jobs: 2,
            max_global_http_concurrency: 6,
            max_terminal_jobs: 50,
            max_total_artifact_bytes: 64 * 1024 * 1024,
            artifact_ttl: Duration::from_secs(3600),
            metadata_ttl: Duration::from_secs(86_400),
            backoff_base_ms: 250,
        }
    }
}

/// 创建任务时的校验 / 容量错误。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiJobError {
    InvalidInput(String),
    IdempotencyConflict,
    QueueFull,
    ShuttingDown,
}

impl fmt::Display for AiJobError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(message) => write!(f, "{message}"),
            Self::IdempotencyConflict => write!(f, "同一幂等键对应的任务参数不一致"),
            Self::QueueFull => write!(f, "AI 任务队列已满，请稍后重试"),
            Self::ShuttingDown => write!(f, "应用正在退出，无法创建 AI 任务"),
        }
    }
}

impl std::error::Error for AiJobError {}

/// 任务产物中的结果数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum AiJobResultData {
    Review(AiReviewResult),
    Translate(AiTranslateResult),
}

/// 可读取的任务产物载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiJobResultPayload {
    pub artifact_id: String,
    pub size_bytes: u64,
    pub result: AiJobResultData,
}

/// 读取任务结果的结果枚举。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiJobResultLookup {
    Ready(AiJobResultPayload),
    NotReady(AiJobSnapshot),
    Expired(AiJobSnapshot),
    NotFound,
}

/// 取消任务的结果枚举。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiCancelResult {
    Cancelled(AiJobSnapshot),
    Cancelling(AiJobSnapshot),
    AlreadyTerminal(AiJobSnapshot),
    NotFound,
}

/// 批量取消活动任务的受控原因，避免调用方任意文本进入任务快照。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiCancelReason {
    UserRequested,
    PermissionRevoked,
    ShuttingDown,
}

impl AiCancelReason {
    pub fn public_message(self) -> &'static str {
        match self {
            Self::UserRequested => DEFAULT_CANCEL_MESSAGE,
            Self::PermissionRevoked => "权限已变更，任务已取消",
            Self::ShuttingDown => SHUTDOWN_CANCEL_MESSAGE,
        }
    }
}

pub struct AiJobManager {
    executor: Arc<dyn AiLlmExecutor>,
    limits: AiJobLimits,
    http_semaphore: Arc<Semaphore>,
    inner: Mutex<Inner>,
    running_changed: watch::Sender<usize>,
}

#[derive(Default)]
struct Inner {
    jobs: HashMap<String, JobRuntime>,
    queue: VecDeque<String>,
    running_jobs: usize,
    shutting_down: bool,
    next_seq: u64,
}

struct JobRuntime {
    job_id: String,
    kind: AiJobKind,
    status: AiJobStatus,
    completed_items: usize,
    total_items: usize,
    failed_items: usize,
    progress_percent: u8,
    profile_name: Option<String>,
    model: String,
    created_at: u64,
    started_at: Option<u64>,
    finished_at: Option<u64>,
    error: Option<String>,
    error_code: Option<String>,
    usage: AiUsageSummary,
    artifact_id: Option<String>,
    result_available: bool,
    result_expired: bool,
    result_bytes: Option<u64>,
    artifact: Option<AiJobResultPayload>,
    artifact_expires_at_ms: Option<u64>,
    metadata_expires_at_ms: Option<u64>,
    seq: u64,
    idempotency_key: Option<String>,
    fingerprint: Option<String>,
    spec: Option<JobSpec>,
    cancel_tx: watch::Sender<bool>,
    cancel_reason: Option<String>,
    run_handle: Option<JoinHandle<()>>,
    worker_handles: Arc<tokio::sync::Mutex<Vec<JoinHandle<()>>>>,
}

enum JobSpec {
    Review(Arc<ReviewSpec>),
    Translate(Arc<TranslateSpec>),
}

struct ReviewSpec {
    cues: Vec<SrtCue>,
    input: AiReviewJobInput,
    config: ResolvedLlmConfig,
}

struct TranslateSpec {
    cues: Vec<SrtCue>,
    input: AiTranslateJobInput,
    config: ResolvedLlmConfig,
}

#[derive(Debug, Clone)]
struct JobFailure {
    class: AiErrorClass,
    code: String,
    message: String,
    fatal: bool,
}

impl JobFailure {
    fn from_class(class: AiErrorClass) -> Self {
        Self {
            class,
            code: class.as_str().to_string(),
            message: sanitized_class_message(class).to_string(),
            fatal: class.is_fatal(),
        }
    }
}

enum RunnerOutcome {
    Success {
        result: AiJobResultData,
    },
    Partial {
        result: AiJobResultData,
        failure: JobFailure,
    },
    Failed {
        failure: JobFailure,
    },
    Cancelled,
}

struct RunningJobGuard {
    manager: Arc<AiJobManager>,
    job_id: String,
}

impl Drop for RunningJobGuard {
    fn drop(&mut self) {
        let mut inner = self.manager.lock();
        inner.running_jobs = inner.running_jobs.saturating_sub(1);
        let _ = self.manager.running_changed.send_replace(inner.running_jobs);
        if let Some(job) = inner.jobs.get_mut(&self.job_id) {
            job.run_handle = None;
        }
        self.manager.pump_locked(&mut inner);
    }
}

impl AiJobManager {
    pub fn new(executor: Arc<dyn AiLlmExecutor>, limits: AiJobLimits) -> Self {
        let (running_changed, _) = watch::channel(0usize);
        let max_http = limits.max_global_http_concurrency.max(1);
        Self {
            executor,
            limits,
            http_semaphore: Arc::new(Semaphore::new(max_http)),
            inner: Mutex::new(Inner::default()),
            running_changed,
        }
    }

    pub fn limits(&self) -> &AiJobLimits {
        &self.limits
    }

    pub fn is_shutting_down(&self) -> bool {
        self.lock().shutting_down
    }

    pub fn job_count(&self) -> usize {
        let mut inner = self.lock();
        self.prune_expired_locked(&mut inner, now_ms());
        inner.jobs.len()
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn create_review_job(
        self: &Arc<Self>,
        mut input: AiReviewJobInput,
        resolved_llm_config: ResolvedLlmConfig,
    ) -> Result<AiJobSnapshot, AiJobError> {
        if input.srt.len() > self.limits.max_input_bytes {
            return Err(AiJobError::InvalidInput(format!(
                "输入字幕超过大小限制（最大 {} 字节）",
                self.limits.max_input_bytes
            )));
        }
        let raw_srt = input.srt.clone();
        let cues = parse_srt(&raw_srt);
        if cues.is_empty() {
            return Err(AiJobError::InvalidInput(
                "输入字幕不是有效的 SRT 或没有任何字幕条目".to_string(),
            ));
        }
        input.batch_size = clamp_batch_size(input.batch_size);
        input.concurrency = clamp_concurrency(input.concurrency);

        let idempotency_key = normalize_idempotency_key(input.idempotency_key.as_deref());
        let fingerprint = idempotency_key
            .as_ref()
            .map(|_| review_fingerprint(&raw_srt, &input, &resolved_llm_config));
        let total_items = cues.len();
        let profile_name = resolved_llm_config.profile_name.clone();
        let model = resolved_llm_config.model.clone();
        input.srt.clear();

        let spec = Arc::new(ReviewSpec {
            cues,
            input,
            config: resolved_llm_config,
        });
        self.enqueue_job(
            AiJobKind::AiReview,
            total_items,
            profile_name,
            model,
            idempotency_key,
            fingerprint,
            JobSpec::Review(spec),
        )
    }

    pub fn create_translate_job(
        self: &Arc<Self>,
        mut input: AiTranslateJobInput,
        resolved_llm_config: ResolvedLlmConfig,
        style_prompt: Option<String>,
        glossary: Option<String>,
    ) -> Result<AiJobSnapshot, AiJobError> {
        if input.srt.len() > self.limits.max_input_bytes {
            return Err(AiJobError::InvalidInput(format!(
                "输入字幕超过大小限制（最大 {} 字节）",
                self.limits.max_input_bytes
            )));
        }
        let raw_srt = input.srt.clone();
        let cues = parse_srt(&raw_srt);
        if cues.is_empty() {
            return Err(AiJobError::InvalidInput(
                "输入字幕不是有效的 SRT 或没有任何字幕条目".to_string(),
            ));
        }
        if let Some(style) = style_prompt
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            input.custom_style_prompt = Some(style.to_string());
        }
        if let Some(glossary) = glossary
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            input.inline_glossary = Some(glossary.to_string());
        }
        input.batch_size = clamp_batch_size(input.batch_size);
        input.concurrency = clamp_concurrency(input.concurrency);

        let idempotency_key = normalize_idempotency_key(input.idempotency_key.as_deref());
        let fingerprint = idempotency_key
            .as_ref()
            .map(|_| translate_fingerprint(&raw_srt, &input, &resolved_llm_config));
        let total_items = cues.len();
        let profile_name = resolved_llm_config.profile_name.clone();
        let model = resolved_llm_config.model.clone();
        input.srt.clear();

        let spec = Arc::new(TranslateSpec {
            cues,
            input,
            config: resolved_llm_config,
        });
        self.enqueue_job(
            AiJobKind::AiTranslate,
            total_items,
            profile_name,
            model,
            idempotency_key,
            fingerprint,
            JobSpec::Translate(spec),
        )
    }

    fn enqueue_job(
        self: &Arc<Self>,
        kind: AiJobKind,
        total_items: usize,
        profile_name: Option<String>,
        model: String,
        idempotency_key: Option<String>,
        fingerprint: Option<String>,
        spec: JobSpec,
    ) -> Result<AiJobSnapshot, AiJobError> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        let (cancel_tx, _cancel_rx) = watch::channel(false);
        let mut inner = self.lock();
        if inner.shutting_down {
            return Err(AiJobError::ShuttingDown);
        }
        self.prune_expired_locked(&mut inner, now);
        if let Some(key) = idempotency_key.as_deref() {
            if let Some(existing) = inner
                .jobs
                .values()
                .find(|job| {
                    job.kind == kind && job.idempotency_key.as_deref() == Some(key)
                })
            {
                if existing.fingerprint.as_deref() == fingerprint.as_deref() {
                    return Ok(snapshot_of(existing));
                }
                return Err(AiJobError::IdempotencyConflict);
            }
        }
        if inner.queue.len() >= self.limits.max_queue_size {
            return Err(AiJobError::QueueFull);
        }
        inner.next_seq = inner.next_seq.wrapping_add(1);
        let seq = inner.next_seq;
        let progress_percent = AiJobSnapshot::compute_progress_percent(0, total_items);
        let job = JobRuntime {
            job_id: id.clone(),
            kind,
            status: AiJobStatus::Queued,
            completed_items: 0,
            total_items,
            failed_items: 0,
            progress_percent,
            profile_name,
            model,
            created_at: now,
            started_at: None,
            finished_at: None,
            error: None,
            error_code: None,
            usage: AiUsageSummary::default(),
            artifact_id: None,
            result_available: false,
            result_expired: false,
            result_bytes: None,
            artifact: None,
            artifact_expires_at_ms: None,
            metadata_expires_at_ms: None,
            seq,
            idempotency_key,
            fingerprint,
            spec: Some(spec),
            cancel_tx,
            cancel_reason: None,
            run_handle: None,
            worker_handles: Arc::new(tokio::sync::Mutex::new(Vec::new())),
        };
        inner.jobs.insert(id.clone(), job);
        inner.queue.push_back(id.clone());
        self.pump_locked(&mut inner);
        inner
            .jobs
            .get(&id)
            .map(snapshot_of)
            .ok_or_else(|| AiJobError::InvalidInput("创建 AI 任务失败".to_string()))
    }

    fn pump_locked(self: &Arc<Self>, inner: &mut Inner) {
        if inner.shutting_down {
            return;
        }
        let max_concurrent = self.limits.max_concurrent_jobs.max(1);
        while inner.running_jobs < max_concurrent {
            let Some(id) = inner.queue.pop_front() else {
                break;
            };
            let Some(job) = inner.jobs.get_mut(&id) else {
                continue;
            };
            if job.status != AiJobStatus::Queued {
                continue;
            }
            let Some(spec) = job.spec.take() else {
                continue;
            };
            let now = now_ms();
            job.status = AiJobStatus::Running;
            job.started_at = Some(now);
            let receiver = job.cancel_tx.subscribe();
            let worker_handles = Arc::clone(&job.worker_handles);
            inner.running_jobs += 1;
            let _ = self.running_changed.send_replace(inner.running_jobs);
            let manager = Arc::clone(self);
            let job_id = id.clone();
            let guard = RunningJobGuard {
                manager: Arc::clone(&manager),
                job_id: job_id.clone(),
            };
            let handle = tokio::spawn(async move {
                Self::run_job(manager, job_id, spec, receiver, worker_handles, guard).await;
            });
            if let Some(job) = inner.jobs.get_mut(&id) {
                job.run_handle = Some(handle);
            }
        }
    }

    pub fn get_job(&self, id: &str) -> Option<AiJobSnapshot> {
        let now = now_ms();
        let mut inner = self.lock();
        self.prune_expired_locked(&mut inner, now);
        inner.jobs.get(id).map(snapshot_of)
    }

    pub fn get_job_result(&self, id: &str) -> AiJobResultLookup {
        let now = now_ms();
        let mut inner = self.lock();
        self.prune_expired_locked(&mut inner, now);
        let Some(job) = inner.jobs.get(id) else {
            return AiJobResultLookup::NotFound;
        };
        let snapshot = snapshot_of(job);
        if matches!(job.status, AiJobStatus::Done | AiJobStatus::PartialDone) {
            if job.result_available {
                if let Some(payload) = job.artifact.as_ref() {
                    return AiJobResultLookup::Ready(payload.clone());
                }
            }
            if job.result_expired {
                return AiJobResultLookup::Expired(snapshot);
            }
        }
        AiJobResultLookup::NotReady(snapshot)
    }

    pub fn cancel_job(&self, id: &str) -> AiCancelResult {
        let now = now_ms();
        let mut inner = self.lock();
        self.prune_expired_locked(&mut inner, now);
        let Some(status) = inner.jobs.get(id).map(|job| job.status) else {
            return AiCancelResult::NotFound;
        };
        if status.is_terminal() {
            return AiCancelResult::AlreadyTerminal(
                inner.jobs.get(id).map(snapshot_of).expect("job exists"),
            );
        }
        if status == AiJobStatus::Queued {
            let snapshot = {
                let job = inner.jobs.get_mut(id).expect("job exists");
                let reason = job
                    .cancel_reason
                    .clone()
                    .unwrap_or_else(|| DEFAULT_CANCEL_MESSAGE.to_string());
                job.status = AiJobStatus::Cancelled;
                job.finished_at = Some(now);
                job.metadata_expires_at_ms =
                    Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                job.artifact = None;
                job.artifact_id = None;
                job.result_available = false;
                job.result_expired = false;
                job.result_bytes = Some(0);
                job.artifact_expires_at_ms = None;
                job.error = Some(reason);
                job.error_code = Some("cancelled".to_string());
                job.run_handle = None;
                let _ = job.cancel_tx.send_replace(true);
                snapshot_of(job)
            };
            inner.queue.retain(|queued| queued != id);
            self.enforce_terminal_limit_locked(&mut inner);
            return AiCancelResult::Cancelled(snapshot);
        }
        let snapshot = {
            let job = inner.jobs.get_mut(id).expect("job exists");
            job.status = AiJobStatus::Cancelling;
            if job.cancel_reason.is_none() {
                job.cancel_reason = Some(DEFAULT_CANCEL_MESSAGE.to_string());
            }
            let _ = job.cancel_tx.send_replace(true);
            snapshot_of(job)
        };
        AiCancelResult::Cancelling(snapshot)
    }

    pub fn cancel_all_active_jobs(&self, reason: AiCancelReason) {
        let now = now_ms();
        let reason = reason.public_message().to_string();
        let mut inner = self.lock();
        self.prune_expired_locked(&mut inner, now);
        let mut queued_ids = Vec::new();
        for (id, job) in inner.jobs.iter_mut() {
            match job.status {
                AiJobStatus::Queued => {
                    job.status = AiJobStatus::Cancelled;
                    job.finished_at = Some(now);
                    job.metadata_expires_at_ms =
                        Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                    job.artifact = None;
                    job.artifact_id = None;
                    job.result_available = false;
                    job.result_expired = false;
                    job.result_bytes = Some(0);
                    job.artifact_expires_at_ms = None;
                    job.cancel_reason = Some(reason.clone());
                    job.error = Some(reason.clone());
                    job.error_code = Some("cancelled".to_string());
                    job.run_handle = None;
                    let _ = job.cancel_tx.send_replace(true);
                    queued_ids.push(id.clone());
                }
                AiJobStatus::Running | AiJobStatus::Cancelling => {
                    job.status = AiJobStatus::Cancelling;
                    if job.cancel_reason.is_none() {
                        job.cancel_reason = Some(reason.clone());
                    }
                    let _ = job.cancel_tx.send_replace(true);
                }
                _ => {}
            }
        }
        if !queued_ids.is_empty() {
            inner.queue.retain(|queued| !queued_ids.contains(queued));
            self.enforce_terminal_limit_locked(&mut inner);
        }
    }

    pub async fn shutdown_and_wait(&self, timeout: Duration) {
        let reason = AiCancelReason::ShuttingDown
            .public_message()
            .to_string();
        let mut handles: Vec<JoinHandle<()>> = Vec::new();
        let mut worker_handle_lists: Vec<Arc<tokio::sync::Mutex<Vec<JoinHandle<()>>>>> = Vec::new();
        {
            let now = now_ms();
            let mut inner = self.lock();
            inner.shutting_down = true;
            self.prune_expired_locked(&mut inner, now);
            let mut queued_ids = Vec::new();
            for (id, job) in inner.jobs.iter_mut() {
                if !job.status.is_terminal() {
                    if job.started_at.is_none() {
                        job.status = AiJobStatus::Cancelled;
                        job.finished_at = Some(now);
                        job.metadata_expires_at_ms =
                            Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                        job.artifact = None;
                        job.artifact_id = None;
                        job.result_available = false;
                        job.result_expired = false;
                        job.result_bytes = Some(0);
                        job.artifact_expires_at_ms = None;
                        job.cancel_reason = Some(reason.clone());
                        job.error = Some(reason.clone());
                        job.error_code = Some("cancelled".to_string());
                        job.run_handle = None;
                        let _ = job.cancel_tx.send_replace(true);
                        queued_ids.push(id.clone());
                    } else {
                        job.status = AiJobStatus::Cancelling;
                        if job.cancel_reason.is_none() {
                            job.cancel_reason = Some(reason.clone());
                        }
                        let _ = job.cancel_tx.send_replace(true);
                    }
                }
                if let Some(handle) = job.run_handle.take() {
                    handles.push(handle);
                }
                worker_handle_lists.push(Arc::clone(&job.worker_handles));
            }
            if !queued_ids.is_empty() {
                inner.queue.retain(|queued| !queued_ids.contains(queued));
                self.enforce_terminal_limit_locked(&mut inner);
            }
        }

        // 有界等待所有运行器与 worker 任务真正退出；超时则中止并逐个 await，绝不在任务退出前返回。
        let deadline = tokio::time::Instant::now() + timeout;
        let mut remaining = handles.into_iter();
        let mut pending = Vec::new();
        let mut timed_out = false;
        while let Some(mut handle) = remaining.next() {
            if tokio::time::timeout_at(deadline, &mut handle)
                .await
                .is_err()
            {
                timed_out = true;
                handle.abort();
                pending.push(handle);
                pending.extend(remaining);
                break;
            }
        }
        if timed_out {
            for handle in &pending {
                handle.abort();
            }
            for handle in pending {
                let _ = handle.await;
            }
        }
        for worker_handles in worker_handle_lists {
            drain_and_await_workers(&worker_handles, timed_out).await;
        }

        {
            let now = now_ms();
            let mut inner = self.lock();
            let mut queued_ids = Vec::new();
            for (id, job) in inner.jobs.iter_mut() {
                if job.status.is_terminal() {
                    continue;
                }
                job.status = AiJobStatus::Cancelled;
                job.finished_at = Some(now);
                job.metadata_expires_at_ms =
                    Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                if job.cancel_reason.is_none() {
                    job.cancel_reason = Some(reason.clone());
                }
                job.error = Some(
                    job.cancel_reason
                        .clone()
                        .unwrap_or_else(|| reason.clone()),
                );
                job.error_code = Some("cancelled".to_string());
                job.artifact = None;
                job.artifact_id = None;
                job.result_available = false;
                job.result_expired = false;
                job.result_bytes = Some(0);
                job.artifact_expires_at_ms = None;
                if job.started_at.is_none() {
                    queued_ids.push(id.clone());
                }
            }
            if !queued_ids.is_empty() {
                inner.queue.retain(|queued| !queued_ids.contains(queued));
            }
            inner.queue.clear();
            for job in inner.jobs.values_mut() {
                let had_artifact = job.artifact.take().is_some();
                if had_artifact || job.result_available {
                    job.result_available = false;
                    job.result_expired = true;
                    job.result_bytes = Some(0);
                }
                job.artifact_expires_at_ms = None;
            }
            self.enforce_terminal_limit_locked(&mut inner);
        }
    }

    fn prune_expired_locked(&self, inner: &mut Inner, now: u64) {
        let mut remove = Vec::new();
        for (id, job) in inner.jobs.iter_mut() {
            if job
                .metadata_expires_at_ms
                .is_some_and(|deadline| now >= deadline)
            {
                remove.push(id.clone());
                continue;
            }
            if job.artifact.is_some()
                && job
                    .artifact_expires_at_ms
                    .is_some_and(|deadline| now >= deadline)
            {
                job.artifact = None;
                job.result_available = false;
                job.result_expired = true;
                job.result_bytes = Some(0);
            }
        }
        for id in remove {
            if let Some(job) = inner.jobs.remove(&id) {
                if let Some(handle) = job.run_handle {
                    handle.abort();
                }
            }
            inner.queue.retain(|queued| queued != &id);
        }
    }

    fn enforce_terminal_limit_locked(&self, inner: &mut Inner) {
        let cap = self.limits.max_terminal_jobs;
        let mut terminal: Vec<(String, u64, u64, u64)> = inner
            .jobs
            .iter()
            .filter(|(_, job)| job.metadata_expires_at_ms.is_some())
            .map(|(id, job)| {
                (
                    id.clone(),
                    job.finished_at.unwrap_or(job.created_at),
                    job.created_at,
                    job.seq,
                )
            })
            .collect();
        if terminal.len() <= cap {
            return;
        }
        terminal.sort_by_key(|(_, finished, created, seq)| (*finished, *created, *seq));
        let remove_count = terminal.len() - cap;
        for (id, _, _, _) in terminal.into_iter().take(remove_count) {
            inner.jobs.remove(&id);
            inner.queue.retain(|queued| queued != &id);
        }
    }

    fn enforce_artifact_budget_locked(&self, inner: &mut Inner, protected_job_id: &str) {
        let max_bytes = self.limits.max_total_artifact_bytes;
        let mut total: u64 = inner
            .jobs
            .values()
            .filter_map(|job| job.artifact.as_ref().map(|payload| payload.size_bytes))
            .sum();
        if total <= max_bytes {
            return;
        }
        let mut candidates: Vec<(String, u64, u64, u64)> = inner
            .jobs
            .iter()
            .filter(|(id, job)| id.as_str() != protected_job_id && job.artifact.is_some())
            .map(|(id, job)| {
                (
                    id.clone(),
                    job.finished_at.unwrap_or(job.created_at),
                    job.created_at,
                    job.seq,
                )
            })
            .collect();
        candidates.sort_by_key(|(_, finished, created, seq)| (*finished, *created, *seq));
        for (id, _, _, _) in candidates {
            if total <= max_bytes {
                break;
            }
            if let Some(job) = inner.jobs.get_mut(&id) {
                if let Some(size_bytes) = expire_artifact(job) {
                    total = total.saturating_sub(size_bytes);
                }
            }
        }
        // 新产物自身就超过预算时，淘汰所有旧产物后仍需立即丢弃新产物，保持预算上限。
        if total > max_bytes {
            if let Some(job) = inner.jobs.get_mut(protected_job_id) {
                let _ = expire_artifact(job);
            }
        }
    }

    fn record_progress(&self, id: &str, completed_delta: usize, failed_delta: usize) {
        let mut inner = self.lock();
        let Some(job) = inner.jobs.get_mut(id) else {
            return;
        };
        if job.status.is_terminal() {
            return;
        }
        job.completed_items = job
            .completed_items
            .saturating_add(completed_delta)
            .min(job.total_items);
        job.failed_items = job
            .failed_items
            .saturating_add(failed_delta)
            .min(job.total_items);
        job.progress_percent =
            AiJobSnapshot::compute_progress_percent(job.completed_items, job.total_items);
    }

    fn add_usage(&self, id: &str, usage: AiUsageSummary) {
        let mut inner = self.lock();
        let Some(job) = inner.jobs.get_mut(id) else {
            return;
        };
        if job.status.is_terminal() {
            return;
        }
        job.usage.saturating_add(&usage);
    }

    async fn run_job(
        manager: Arc<Self>,
        job_id: String,
        spec: JobSpec,
        cancel: watch::Receiver<bool>,
        worker_handles: Arc<tokio::sync::Mutex<Vec<JoinHandle<()>>>>,
        guard: RunningJobGuard,
    ) {
        let outcome = match spec {
            JobSpec::Review(spec) => {
                run_review_job(&manager, &job_id, spec, cancel, worker_handles).await
            }
            JobSpec::Translate(spec) => {
                run_translate_job(&manager, &job_id, spec, cancel, worker_handles).await
            }
        };
        {
            let mut inner = manager.lock();
            manager.complete_job_locked(&mut inner, &job_id, outcome);
        }
        drop(guard);
    }

    fn complete_job_locked(&self, inner: &mut Inner, id: &str, outcome: RunnerOutcome) {
        let now = now_ms();
        let mut stored_artifact = false;
        {
            let Some(job) = inner.jobs.get_mut(id) else {
                return;
            };
            if job.status.is_terminal() {
                return;
            }
            let cancel_requested = *job.cancel_tx.borrow()
                || job.status == AiJobStatus::Cancelling
                || matches!(&outcome, RunnerOutcome::Cancelled);
            if cancel_requested {
                job.status = AiJobStatus::Cancelled;
                job.finished_at = Some(now);
                job.metadata_expires_at_ms =
                    Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                job.artifact = None;
                job.artifact_id = None;
                job.result_available = false;
                job.result_expired = false;
                job.result_bytes = Some(0);
                job.artifact_expires_at_ms = None;
                job.error = Some(
                    job.cancel_reason
                        .take()
                        .unwrap_or_else(|| DEFAULT_CANCEL_MESSAGE.to_string()),
                );
                job.error_code = Some("cancelled".to_string());
            } else {
                match outcome {
                    RunnerOutcome::Cancelled => {}
                    RunnerOutcome::Success { result } => {
                        store_artifact(job, result, now, self.limits.artifact_ttl);
                        job.status = AiJobStatus::Done;
                        job.completed_items = job.total_items;
                        job.failed_items = 0;
                        job.progress_percent = AiJobSnapshot::compute_progress_percent(
                            job.completed_items,
                            job.total_items,
                        );
                        job.error = None;
                        job.error_code = None;
                        job.finished_at = Some(now);
                        job.metadata_expires_at_ms =
                            Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                        stored_artifact = true;
                    }
                    RunnerOutcome::Partial { result, failure } => {
                        store_artifact(job, result, now, self.limits.artifact_ttl);
                        job.status = AiJobStatus::PartialDone;
                        job.error = Some(failure.message);
                        job.error_code = Some(failure.code);
                        job.finished_at = Some(now);
                        job.metadata_expires_at_ms =
                            Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                        stored_artifact = true;
                    }
                    RunnerOutcome::Failed { failure } => {
                        job.status = AiJobStatus::Failed;
                        job.error = Some(failure.message);
                        job.error_code = Some(failure.code);
                        job.finished_at = Some(now);
                        job.metadata_expires_at_ms =
                            Some(now.saturating_add(duration_ms(self.limits.metadata_ttl)));
                        job.artifact = None;
                        job.artifact_id = None;
                        job.result_available = false;
                        job.result_expired = false;
                        job.result_bytes = Some(0);
                        job.artifact_expires_at_ms = None;
                    }
                }
            }
        }
        if stored_artifact {
            self.enforce_artifact_budget_locked(inner, id);
        }
        self.enforce_terminal_limit_locked(inner);
    }
}

fn expire_artifact(job: &mut JobRuntime) -> Option<u64> {
    let payload = job.artifact.take()?;
    job.result_available = false;
    job.result_expired = true;
    job.result_bytes = Some(0);
    job.artifact_expires_at_ms = None;
    Some(payload.size_bytes)
}

fn store_artifact(
    job: &mut JobRuntime,
    result: AiJobResultData,
    now: u64,
    ttl: Duration,
) {
    let size = serde_json::to_vec(&result)
        .map(|bytes| bytes.len() as u64)
        .unwrap_or(0);
    let artifact_id = uuid::Uuid::new_v4().to_string();
    job.artifact = Some(AiJobResultPayload {
        artifact_id: artifact_id.clone(),
        size_bytes: size,
        result,
    });
    job.artifact_id = Some(artifact_id);
    job.result_available = true;
    job.result_expired = false;
    job.result_bytes = Some(size);
    job.artifact_expires_at_ms = Some(now.saturating_add(duration_ms(ttl)));
}

fn snapshot_of(job: &JobRuntime) -> AiJobSnapshot {
    AiJobSnapshot {
        job_id: job.job_id.clone(),
        kind: job.kind,
        status: job.status,
        completed_items: job.completed_items,
        total_items: job.total_items,
        failed_items: job.failed_items,
        progress_percent: job.progress_percent,
        profile_name: job.profile_name.clone(),
        model: job.model.clone(),
        created_at: job.created_at,
        started_at: job.started_at,
        finished_at: job.finished_at,
        error: job.error.clone(),
        error_code: job.error_code.clone(),
        usage: job.usage,
        artifact_id: job.artifact_id.clone(),
        result_available: job.result_available,
        result_expired: job.result_expired,
        result_bytes: job.result_bytes,
    }
}

fn clamp_batch_size(value: usize) -> usize {
    if value == 0 {
        DEFAULT_BATCH_SIZE
    } else {
        value.clamp(1, MAX_REVIEW_BATCH_SIZE)
    }
}

fn clamp_concurrency(value: usize) -> usize {
    if value == 0 {
        DEFAULT_CONCURRENCY
    } else {
        value.clamp(1, MAX_CONCURRENCY)
    }
}

fn normalize_idempotency_key(key: Option<&str>) -> Option<String> {
    key.map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn normalized_config_fingerprint(config: &ResolvedLlmConfig) -> serde_json::Value {
    json!({
        "profile_id": config.profile_id,
        "profile_name": config.profile_name,
        "provider_id": config.provider_id,
        "api_url": config.api_url,
        "model": config.model,
        "temperature": config.temperature.to_bits(),
        "max_tokens": config.max_tokens,
        "send_system_prompt": config.send_system_prompt,
        "low_latency_mode": config.low_latency_mode,
        "stream_keep_alive": config.stream_keep_alive.unwrap_or(false),
        "revision": config.revision,
    })
}

fn review_fingerprint(
    raw_srt: &str,
    input: &AiReviewJobInput,
    config: &ResolvedLlmConfig,
) -> String {
    let canonical = json!({
        "kind": "ai_review",
        "srt": raw_srt,
        "language": input.language,
        "all_caps_to_normal": input.all_caps_to_normal,
        "custom_rules": input.custom_rules,
        "profile_id_or_name": input.profile_id_or_name,
        "batch_size": input.batch_size,
        "concurrency": input.concurrency,
        "config": normalized_config_fingerprint(config),
    });
    sha256_hex(&canonical.to_string())
}

fn translate_fingerprint(
    raw_srt: &str,
    input: &AiTranslateJobInput,
    config: &ResolvedLlmConfig,
) -> String {
    let canonical = json!({
        "kind": "ai_translate",
        "srt": raw_srt,
        "profile_id_or_name": input.profile_id_or_name,
        "prompt_preset": input.prompt_preset,
        "custom_style_prompt": input.custom_style_prompt,
        "glossary_name": input.glossary_name,
        "inline_glossary": input.inline_glossary,
        "target_language": input.target_language,
        "output_mode": input.output_mode,
        "bilingual_order": input.bilingual_order,
        "strip_chinese_punctuation": input.strip_chinese_punctuation,
        "strip_filler_words": input.strip_filler_words,
        "batch_size": input.batch_size,
        "concurrency": input.concurrency,
        "context_lines": input.context_lines,
        "context_after_lines": input.context_after_lines,
        "config": normalized_config_fingerprint(config),
    });
    sha256_hex(&canonical.to_string())
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn duration_ms(duration: Duration) -> u64 {
    duration.as_millis().min(u64::MAX as u128) as u64
}

fn sanitized_class_message(class: AiErrorClass) -> &'static str {
    match class {
        AiErrorClass::PayloadTooLarge413 => "请求体超过上游接口大小限制（HTTP 413）",
        AiErrorClass::ResponseTooLarge => "上游响应体超过大小限制",
        AiErrorClass::GatewayTimeout504 => "上游大模型响应超时（HTTP 504）",
        AiErrorClass::TransientRateOr5xx => "上游服务暂时不可用或触发限流",
        AiErrorClass::FatalAuthOrForbidden => "上游鉴权失败或无权访问，请检查模型配置",
        AiErrorClass::Aborted => "请求已取消",
        AiErrorClass::ProtocolError => "模型返回内容未通过协议校验",
        AiErrorClass::UpstreamOther => "上游接口返回错误",
    }
}

enum CallAttempt<T> {
    Success {
        value: T,
        usage: Option<AiUsageSummary>,
    },
    Failure {
        failure: JobFailure,
        usage: Option<AiUsageSummary>,
    },
    Stopped,
}

#[derive(Default)]
struct ReviewAccum {
    suggestions: Vec<AiReviewSuggestion>,
    failed_batches: usize,
    succeeded_batches: usize,
    failure: Option<JobFailure>,
}

struct ReviewSegment {
    start: usize,
    end: usize,
    protocol_retries: u32,
    timeout_retries: u32,
    transient_retries: u32,
}

impl ReviewSegment {
    fn fresh(start: usize, end: usize) -> Self {
        Self {
            start,
            end,
            protocol_retries: 0,
            timeout_retries: 0,
            transient_retries: 0,
        }
    }

    fn len(&self) -> usize {
        self.end.saturating_sub(self.start)
    }
}

fn build_llm_request(
    config: &ResolvedLlmConfig,
    system: &str,
    user: &str,
    temperature_override: Option<f64>,
    low_latency_strip_level: u8,
) -> LlmRequest {
    let target_url = normalize_llm_api_url(&config.api_url);
    let mut payload_config = config.clone();
    payload_config.api_url = target_url.clone();
    let payload = build_llm_payload(
        &payload_config,
        system,
        user,
        temperature_override,
        low_latency_strip_level,
    );
    let trimmed_key = config.api_key.trim();
    let api_key = if trimmed_key.is_empty() {
        None
    } else {
        Some(trimmed_key.to_string())
    };
    LlmRequest {
        target_url,
        api_key,
        payload,
        extra_headers: None,
    }
}

fn stop_requested(cancel: &watch::Receiver<bool>, stop: &watch::Receiver<bool>) -> bool {
    *cancel.borrow() || *stop.borrow()
}

async fn acquire_http_permit(
    manager: &AiJobManager,
    cancel: &mut watch::Receiver<bool>,
    stop: &mut watch::Receiver<bool>,
) -> Option<OwnedSemaphorePermit> {
    if stop_requested(cancel, stop) {
        return None;
    }
    let semaphore = Arc::clone(&manager.http_semaphore);
    tokio::select! {
        biased;
        _ = cancel.changed() => None,
        _ = stop.changed() => None,
        permit = semaphore.acquire_owned() => permit.ok(),
    }
}

async fn wait_for_cancel(
    cancel: &mut watch::Receiver<bool>,
    stop: &mut watch::Receiver<bool>,
) {
    loop {
        if *cancel.borrow() || *stop.borrow() {
            return;
        }
        tokio::select! {
            changed = cancel.changed() => {
                if changed.is_err() {
                    return;
                }
            }
            changed = stop.changed() => {
                if changed.is_err() {
                    return;
                }
            }
        }
    }
}

async fn invoke_executor(
    manager: &AiJobManager,
    cancel: &watch::Receiver<bool>,
    stop: &watch::Receiver<bool>,
    request: LlmRequest,
) -> Result<LlmResponse, LlmError> {
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let mut cancel_watch = cancel.clone();
    let mut stop_watch = stop.clone();
    let execute_fut = manager.executor.execute(request, cancel_rx);
    tokio::pin!(execute_fut);
    if *cancel_watch.borrow() || *stop_watch.borrow() {
        let _ = cancel_tx.send(());
        return Err(LlmError::new(499, "ABORTED", "请求已取消"));
    }
    tokio::select! {
        biased;
        _ = wait_for_cancel(&mut cancel_watch, &mut stop_watch) => {
            let _ = cancel_tx.send(());
            Err(LlmError::new(499, "ABORTED", "请求已取消"))
        }
        result = &mut execute_fut => result,
    }
}

async fn drain_and_await_workers(
    worker_handles: &Arc<tokio::sync::Mutex<Vec<JoinHandle<()>>>>,
    abort: bool,
) {
    let mut handles = worker_handles.lock().await;
    if abort {
        for handle in handles.iter() {
            handle.abort();
        }
    }
    while let Some(handle) = handles.last_mut() {
        let _ = handle.await;
        handles.pop();
    }
}

async fn run_review_job(
    manager: &Arc<AiJobManager>,
    job_id: &str,
    spec: Arc<ReviewSpec>,
    cancel: watch::Receiver<bool>,
    worker_handles: Arc<tokio::sync::Mutex<Vec<JoinHandle<()>>>>,
) -> RunnerOutcome {
    if *cancel.borrow() {
        return RunnerOutcome::Cancelled;
    }
    let batch_size = spec.input.batch_size.max(1);
    let batches: Vec<(usize, usize)> = (0..spec.cues.len())
        .step_by(batch_size)
        .map(|start| (start, (start + batch_size).min(spec.cues.len())))
        .collect();
    let (stop_tx, stop_rx) = watch::channel(false);
    let next_index = Arc::new(AtomicUsize::new(0));
    let accum = Arc::new(Mutex::new(ReviewAccum::default()));
    let worker_count = spec.input.concurrency.max(1).min(batches.len());
    let mut done_rxs = Vec::with_capacity(worker_count);
    {
        let mut handles = worker_handles.lock().await;
        for _ in 0..worker_count {
            let (done_tx, done_rx) = oneshot::channel();
            done_rxs.push(done_rx);
            let manager = Arc::clone(manager);
            let job_id = job_id.to_string();
            let spec = Arc::clone(&spec);
            let batches = batches.clone();
            let next_index = Arc::clone(&next_index);
            let accum = Arc::clone(&accum);
            let stop_tx = stop_tx.clone();
            let mut cancel = cancel.clone();
            let mut stop = stop_rx.clone();
            handles.push(tokio::spawn(async move {
                loop {
                    if stop_requested(&cancel, &stop) {
                        break;
                    }
                    let batch_index = next_index.fetch_add(1, Ordering::SeqCst);
                    let Some(&(start, end)) = batches.get(batch_index) else {
                        break;
                    };
                    let status = process_review_batch(
                        &manager,
                        &job_id,
                        &spec,
                        start,
                        end,
                        &accum,
                        &mut cancel,
                        &mut stop,
                    )
                    .await;
                    match status {
                        WorkerStatus::Continue => {}
                        WorkerStatus::Fatal => {
                            let _ = stop_tx.send_replace(true);
                            break;
                        }
                        WorkerStatus::Stopped => break,
                    }
                }
                let _ = done_tx.send(());
            }));
        }
    }
    for done_rx in done_rxs {
        if done_rx.await.is_err() {
            let mut acc = accum
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if acc.failure.is_none() {
                acc.failure = Some(JobFailure::from_class(AiErrorClass::UpstreamOther));
            }
        }
    }
    drain_and_await_workers(&worker_handles, false).await;
    if *cancel.borrow() {
        return RunnerOutcome::Cancelled;
    }
    let (mut suggestions, failed_batches, succeeded_batches, failure) = {
        let mut acc = accum
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (
            std::mem::take(&mut acc.suggestions),
            acc.failed_batches,
            acc.succeeded_batches,
            acc.failure.take(),
        )
    };
    suggestions.sort_by_key(|item| (item.cue_position, item.cue_index));
    let (reviewed_srt, applied_count) = apply_review_suggestions(&spec.cues, &suggestions);
    let result = AiReviewResult {
        reviewed_srt,
        suggestions,
        applied_count,
        total_cues: spec.cues.len(),
        failed_batches,
    };
    if succeeded_batches > 0 && failed_batches == 0 {
        RunnerOutcome::Success {
            result: AiJobResultData::Review(result),
        }
    } else if succeeded_batches > 0 {
        let failure =
            failure.unwrap_or_else(|| JobFailure::from_class(AiErrorClass::UpstreamOther));
        RunnerOutcome::Partial {
            result: AiJobResultData::Review(result),
            failure,
        }
    } else {
        let failure =
            failure.unwrap_or_else(|| JobFailure::from_class(AiErrorClass::UpstreamOther));
        RunnerOutcome::Failed { failure }
    }
}

async fn process_review_batch(
    manager: &AiJobManager,
    job_id: &str,
    spec: &ReviewSpec,
    start: usize,
    end: usize,
    accum: &Arc<Mutex<ReviewAccum>>,
    cancel: &mut watch::Receiver<bool>,
    stop: &mut watch::Receiver<bool>,
) -> WorkerStatus {
    let mut stack = vec![ReviewSegment::fresh(start, end)];
    while let Some(mut segment) = stack.pop() {
        loop {
            if stop_requested(cancel, stop) {
                return WorkerStatus::Stopped;
            }
            let segment_len = segment.len();
            if segment_len == 0 {
                break;
            }
            let attempt = execute_review_batch(
                manager,
                spec,
                segment.start,
                segment.end,
                cancel,
                stop,
            )
            .await;
            match attempt {
                CallAttempt::Stopped => return WorkerStatus::Stopped,
                CallAttempt::Success { value, usage } => {
                    if let Some(usage) = usage {
                        manager.add_usage(job_id, usage);
                    }
                    manager.record_progress(job_id, segment_len, 0);
                    let mut acc = accum
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    acc.suggestions.extend(value);
                    acc.succeeded_batches += 1;
                    break;
                }
                CallAttempt::Failure { failure, usage } => {
                    if let Some(usage) = usage {
                        manager.add_usage(job_id, usage);
                    }
                    if failure.fatal {
                        record_review_failure(manager, job_id, accum, segment_len, failure);
                        return WorkerStatus::Fatal;
                    }
                    match failure.class {
                        AiErrorClass::PayloadTooLarge413 | AiErrorClass::ResponseTooLarge => {
                            if segment_len > 1 {
                                split_review_segment(&mut stack, segment);
                                break;
                            }
                            record_review_failure(manager, job_id, accum, segment_len, failure);
                            break;
                        }
                        AiErrorClass::GatewayTimeout504 => {
                            if segment.timeout_retries < 2 {
                                segment.timeout_retries += 1;
                                let delay = backoff_duration(
                                    manager.limits.backoff_base_ms,
                                    segment.timeout_retries,
                                );
                                if !cancellable_sleep(delay, cancel, stop).await {
                                    return WorkerStatus::Stopped;
                                }
                                continue;
                            }
                            if segment_len > 1 {
                                split_review_segment(&mut stack, segment);
                                break;
                            }
                            record_review_failure(manager, job_id, accum, segment_len, failure);
                            break;
                        }
                        AiErrorClass::TransientRateOr5xx | AiErrorClass::UpstreamOther => {
                            if segment.transient_retries < 2 {
                                segment.transient_retries += 1;
                                let delay = backoff_duration(
                                    manager.limits.backoff_base_ms,
                                    segment.transient_retries,
                                );
                                if !cancellable_sleep(delay, cancel, stop).await {
                                    return WorkerStatus::Stopped;
                                }
                                continue;
                            }
                            record_review_failure(manager, job_id, accum, segment_len, failure);
                            break;
                        }
                        AiErrorClass::ProtocolError => {
                            if segment.protocol_retries < 2 {
                                segment.protocol_retries += 1;
                                continue;
                            }
                            if segment_len > 1 {
                                split_review_segment(&mut stack, segment);
                                break;
                            }
                            record_review_failure(manager, job_id, accum, segment_len, failure);
                            break;
                        }
                        AiErrorClass::FatalAuthOrForbidden | AiErrorClass::Aborted => {
                            record_review_failure(manager, job_id, accum, segment_len, failure);
                            return WorkerStatus::Fatal;
                        }
                    }
                }
            }
        }
    }
    WorkerStatus::Continue
}

fn split_review_segment(stack: &mut Vec<ReviewSegment>, segment: ReviewSegment) {
    let segment_len = segment.len();
    let mid = (segment_len + 1) / 2;
    let split_at = segment.start + mid;
    stack.push(ReviewSegment::fresh(split_at, segment.end));
    stack.push(ReviewSegment::fresh(segment.start, split_at));
}

fn record_review_failure(
    manager: &AiJobManager,
    job_id: &str,
    accum: &Arc<Mutex<ReviewAccum>>,
    segment_len: usize,
    failure: JobFailure,
) {
    manager.record_progress(job_id, segment_len, segment_len);
    let mut acc = accum
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    acc.failed_batches += 1;
    if acc.failure.is_none() {
        acc.failure = Some(failure);
    }
}

async fn execute_review_batch(
    manager: &AiJobManager,
    spec: &ReviewSpec,
    start: usize,
    end: usize,
    cancel: &mut watch::Receiver<bool>,
    stop: &mut watch::Receiver<bool>,
) -> CallAttempt<Vec<AiReviewSuggestion>> {
    let prepared_cues = prepare_review_batch_cues(&spec.cues, start..end);
    let (system, user) = prepare_review_batch(
        &spec.cues,
        start..end,
        &spec.input.language,
        spec.input.all_caps_to_normal,
        spec.input.custom_rules.as_deref(),
    );
    let mut level = 0u8;
    loop {
        if stop_requested(cancel, stop) {
            return CallAttempt::Stopped;
        }
        let request = build_llm_request(&spec.config, &system, &user, Some(0.1), level);
        let Some(_permit) = acquire_http_permit(manager, cancel, stop).await else {
            return CallAttempt::Stopped;
        };
        let result = invoke_executor(manager, cancel, stop, request).await;
        drop(_permit);
        if stop_requested(cancel, stop) {
            return CallAttempt::Stopped;
        }
        match result {
            Ok(response) => {
                if (200..300).contains(&response.status) {
                    let (text, usage) = match extract_llm_text_and_usage_from_response_detailed(
                        &response.body,
                        Some(response.content_type.as_str()),
                        spec.config.stream_keep_alive.unwrap_or(false),
                    ) {
                        Ok(value) => value,
                        Err(error) => {
                            let class = classify_llm_extract_error(&error);
                            return CallAttempt::Failure {
                                failure: JobFailure::from_class(class),
                                usage: None,
                            };
                        }
                    };
                    return match parse_and_validate_review_response(&text, &prepared_cues) {
                        Ok(value) => CallAttempt::Success {
                            value,
                            usage: Some(usage),
                        },
                        Err(_) => CallAttempt::Failure {
                            failure: JobFailure::from_class(AiErrorClass::ProtocolError),
                            usage: Some(usage),
                        },
                    };
                }
                if response.status == 400
                    && spec.config.low_latency_mode == Some(true)
                    && level < 2
                {
                    level += 1;
                    continue;
                }
                let class = classify_llm_http_error(Some(response.status), None);
                return CallAttempt::Failure {
                    failure: JobFailure::from_class(class),
                    usage: None,
                };
            }
            Err(error) => {
                if error.status == 400
                    && spec.config.low_latency_mode == Some(true)
                    && level < 2
                {
                    level += 1;
                    continue;
                }
                let class =
                    classify_llm_http_error(Some(error.status), Some(error.code.as_str()));
                return CallAttempt::Failure {
                    failure: JobFailure::from_class(class),
                    usage: None,
                };
            }
        }
    }
}

struct TranslateShared {
    translations: HashMap<usize, String>,
    failed: HashMap<usize, String>,
    first_failure: Option<JobFailure>,
    fatal_failure: Option<JobFailure>,
}

impl Default for TranslateShared {
    fn default() -> Self {
        Self {
            translations: HashMap::new(),
            failed: HashMap::new(),
            first_failure: None,
            fatal_failure: None,
        }
    }
}

enum WorkerStatus {
    Continue,
    Fatal,
    Stopped,
}

struct TranslateSegment {
    indices: Vec<usize>,
    protocol_retries: u32,
    timeout_retries: u32,
    transient_retries: u32,
    context_after_allowed: bool,
}

impl TranslateSegment {
    fn fresh(indices: Vec<usize>) -> Self {
        Self {
            indices,
            protocol_retries: 0,
            timeout_retries: 0,
            transient_retries: 0,
            context_after_allowed: true,
        }
    }
}

async fn run_translate_job(
    manager: &Arc<AiJobManager>,
    job_id: &str,
    spec: Arc<TranslateSpec>,
    cancel: watch::Receiver<bool>,
    worker_handles: Arc<tokio::sync::Mutex<Vec<JoinHandle<()>>>>,
) -> RunnerOutcome {
    if *cancel.borrow() {
        return RunnerOutcome::Cancelled;
    }
    let batch_size = spec.input.batch_size.max(1);
    let positions: Vec<usize> = (0..spec.cues.len()).collect();
    let chunks: Vec<Vec<usize>> = positions
        .chunks(batch_size)
        .map(|chunk| chunk.to_vec())
        .collect();
    let (stop_tx, stop_rx) = watch::channel(false);
    let next_chunk = Arc::new(AtomicUsize::new(0));
    let shared = Arc::new(Mutex::new(TranslateShared::default()));
    let worker_count = spec.input.concurrency.max(1).min(chunks.len());
    let mut done_rxs = Vec::with_capacity(worker_count);
    {
        let mut handles = worker_handles.lock().await;
        for _ in 0..worker_count {
            let (done_tx, done_rx) = oneshot::channel();
            done_rxs.push(done_rx);
            let manager = Arc::clone(manager);
            let job_id = job_id.to_string();
            let spec = Arc::clone(&spec);
            let chunks = chunks.clone();
            let next_chunk = Arc::clone(&next_chunk);
            let shared = Arc::clone(&shared);
            let stop_tx = stop_tx.clone();
            let mut cancel = cancel.clone();
            let mut stop = stop_rx.clone();
            handles.push(tokio::spawn(async move {
                loop {
                    if stop_requested(&cancel, &stop) {
                        break;
                    }
                    let chunk_index = next_chunk.fetch_add(1, Ordering::SeqCst);
                    let Some(chunk) = chunks.get(chunk_index) else {
                        break;
                    };
                    let status = process_translate_chunk(
                        &manager,
                        &job_id,
                        &spec,
                        &shared,
                        chunk.clone(),
                        &mut cancel,
                        &mut stop,
                    )
                    .await;
                    match status {
                        WorkerStatus::Continue => {}
                        WorkerStatus::Fatal => {
                            let _ = stop_tx.send_replace(true);
                            break;
                        }
                        WorkerStatus::Stopped => break,
                    }
                }
                let _ = done_tx.send(());
            }));
        }
    }
    for done_rx in done_rxs {
        if done_rx.await.is_err() {
            let mut state = shared
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.first_failure.is_none() {
                state.first_failure = Some(JobFailure::from_class(AiErrorClass::UpstreamOther));
            }
        }
    }
    drain_and_await_workers(&worker_handles, false).await;
    if *cancel.borrow() {
        return RunnerOutcome::Cancelled;
    }
    let state = shared
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(failure) = state.fatal_failure.clone() {
        return RunnerOutcome::Failed { failure };
    }
    let result = finalize_and_format_translation_result(
        &spec.cues,
        &state.translations,
        &state.failed,
        &spec.input,
    );
    let failed_count = result.failed_count;
    let total_cues = result.total_cues;
    if failed_count == 0 {
        RunnerOutcome::Success {
            result: AiJobResultData::Translate(result),
        }
    } else if failed_count >= total_cues {
        let failure = state
            .first_failure
            .clone()
            .unwrap_or_else(|| JobFailure::from_class(AiErrorClass::UpstreamOther));
        RunnerOutcome::Failed { failure }
    } else {
        let failure = state
            .first_failure
            .clone()
            .unwrap_or_else(|| JobFailure::from_class(AiErrorClass::UpstreamOther));
        RunnerOutcome::Partial {
            result: AiJobResultData::Translate(result),
            failure,
        }
    }
}

async fn process_translate_chunk(
    manager: &AiJobManager,
    job_id: &str,
    spec: &TranslateSpec,
    shared: &Arc<Mutex<TranslateShared>>,
    chunk: Vec<usize>,
    cancel: &mut watch::Receiver<bool>,
    stop: &mut watch::Receiver<bool>,
) -> WorkerStatus {
    let mut stack = vec![TranslateSegment::fresh(chunk)];
    while let Some(mut segment) = stack.pop() {
        loop {
            if stop_requested(cancel, stop) {
                return WorkerStatus::Stopped;
            }
            let attempt = execute_translate_segment(
                manager,
                spec,
                shared,
                segment.indices.clone(),
                segment.context_after_allowed,
                cancel,
                stop,
            )
            .await;
            match attempt {
                CallAttempt::Stopped => return WorkerStatus::Stopped,
                CallAttempt::Success { value, usage } => {
                    if let Some(usage) = usage {
                        manager.add_usage(job_id, usage);
                    }
                    record_translate_success(
                        manager,
                        job_id,
                        shared,
                        &spec.cues,
                        &segment.indices,
                        value,
                    );
                    break;
                }
                CallAttempt::Failure { failure, usage } => {
                    if let Some(usage) = usage {
                        manager.add_usage(job_id, usage);
                    }
                    if failure.fatal {
                        let mut state = shared
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if state.fatal_failure.is_none() {
                            state.fatal_failure = Some(failure);
                        }
                        return WorkerStatus::Fatal;
                    }
                    match failure.class {
                        AiErrorClass::PayloadTooLarge413 | AiErrorClass::ResponseTooLarge => {
                            if segment.indices.len() > 1 {
                                split_segment(&mut stack, segment);
                                break;
                            }
                            if segment.context_after_allowed
                                && spec.input.context_after_lines > 0
                            {
                                segment.context_after_allowed = false;
                                continue;
                            }
                            record_translate_failure(
                                manager,
                                job_id,
                                shared,
                                &spec.cues,
                                &segment.indices,
                                failure,
                            );
                            break;
                        }
                        AiErrorClass::GatewayTimeout504 => {
                            if segment.timeout_retries < 2 {
                                segment.timeout_retries += 1;
                                let delay = backoff_duration(
                                    manager.limits.backoff_base_ms,
                                    segment.timeout_retries,
                                );
                                if !cancellable_sleep(delay, cancel, stop).await {
                                    return WorkerStatus::Stopped;
                                }
                                continue;
                            }
                            if segment.indices.len() > 1 {
                                split_segment(&mut stack, segment);
                                break;
                            }
                            record_translate_failure(
                                manager,
                                job_id,
                                shared,
                                &spec.cues,
                                &segment.indices,
                                failure,
                            );
                            break;
                        }
                        AiErrorClass::ProtocolError => {
                            if segment.protocol_retries < 2 {
                                segment.protocol_retries += 1;
                                continue;
                            }
                            if segment.indices.len() > 1 {
                                split_segment(&mut stack, segment);
                                break;
                            }
                            record_translate_failure(
                                manager,
                                job_id,
                                shared,
                                &spec.cues,
                                &segment.indices,
                                failure,
                            );
                            break;
                        }
                        AiErrorClass::TransientRateOr5xx | AiErrorClass::UpstreamOther => {
                            if segment.transient_retries < 2 {
                                segment.transient_retries += 1;
                                let delay = backoff_duration(
                                    manager.limits.backoff_base_ms,
                                    segment.transient_retries,
                                );
                                if !cancellable_sleep(delay, cancel, stop).await {
                                    return WorkerStatus::Stopped;
                                }
                                continue;
                            }
                            record_translate_failure(
                                manager,
                                job_id,
                                shared,
                                &spec.cues,
                                &segment.indices,
                                failure,
                            );
                            break;
                        }
                        AiErrorClass::FatalAuthOrForbidden | AiErrorClass::Aborted => {
                            return WorkerStatus::Fatal;
                        }
                    }
                }
            }
        }
    }
    WorkerStatus::Continue
}

fn split_segment(stack: &mut Vec<TranslateSegment>, segment: TranslateSegment) {
    let mid = (segment.indices.len() + 1) / 2;
    let right = segment.indices[mid..].to_vec();
    let left = segment.indices[..mid].to_vec();
    stack.push(TranslateSegment::fresh(right));
    stack.push(TranslateSegment::fresh(left));
}

async fn execute_translate_segment(
    manager: &AiJobManager,
    spec: &TranslateSpec,
    shared: &Arc<Mutex<TranslateShared>>,
    indices: Vec<usize>,
    context_after_allowed: bool,
    cancel: &mut watch::Receiver<bool>,
    stop: &mut watch::Receiver<bool>,
) -> CallAttempt<HashMap<usize, String>> {
    if stop_requested(cancel, stop) {
        return CallAttempt::Stopped;
    }
    let mut opts = spec.input.clone();
    if !context_after_allowed {
        opts.context_after_lines = 0;
    }
    let existing_translations = {
        let state = shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.translations.clone()
    };
    let (system, user) = prepare_translation_batch(&spec.cues, &indices, &existing_translations, &opts);
    let placeholder_maps = match build_translation_placeholder_maps(&spec.cues, &indices) {
        Ok(value) => value,
        Err(_) => {
            return CallAttempt::Failure {
                failure: JobFailure::from_class(AiErrorClass::ProtocolError),
                usage: None,
            }
        }
    };
    let expected_ids: Vec<usize> = (1..=indices.len()).collect();
    let request = build_llm_request(&spec.config, &system, &user, None, 0);
    let Some(_permit) = acquire_http_permit(manager, cancel, stop).await else {
        return CallAttempt::Stopped;
    };
    let result = invoke_executor(manager, cancel, stop, request).await;
    drop(_permit);
    if stop_requested(cancel, stop) {
        return CallAttempt::Stopped;
    }
    match result {
        Ok(response) => {
            if (200..300).contains(&response.status) {
                let (text, usage) = match extract_llm_text_and_usage_from_response_detailed(
                    &response.body,
                    Some(response.content_type.as_str()),
                    spec.config.stream_keep_alive.unwrap_or(false),
                ) {
                    Ok(value) => value,
                    Err(error) => {
                        let class = classify_llm_extract_error(&error);
                        return CallAttempt::Failure {
                            failure: JobFailure::from_class(class),
                            usage: None,
                        };
                    }
                };
                return match parse_and_validate_translation_response(
                    &text,
                    &expected_ids,
                    &placeholder_maps,
                ) {
                    Ok(value) => CallAttempt::Success {
                        value,
                        usage: Some(usage),
                    },
                    Err(_) => CallAttempt::Failure {
                        failure: JobFailure::from_class(AiErrorClass::ProtocolError),
                        usage: Some(usage),
                    },
                };
            }
            let class = classify_llm_http_error(Some(response.status), None);
            CallAttempt::Failure {
                failure: JobFailure::from_class(class),
                usage: None,
            }
        }
        Err(error) => {
            let class = classify_llm_http_error(Some(error.status), Some(error.code.as_str()));
            CallAttempt::Failure {
                failure: JobFailure::from_class(class),
                usage: None,
            }
        }
    }
}

fn record_translate_success(
    manager: &AiJobManager,
    job_id: &str,
    shared: &Arc<Mutex<TranslateShared>>,
    cues: &[SrtCue],
    indices: &[usize],
    translations_by_local: HashMap<usize, String>,
) {
    {
        let mut state = shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (offset, &position) in indices.iter().enumerate() {
            let local_id = offset + 1;
            let Some(text) = translations_by_local.get(&local_id) else {
                continue;
            };
            let Some(cue) = cues.get(position) else {
                continue;
            };
            state.translations.insert(cue.index, text.clone());
        }
    }
    manager.record_progress(job_id, indices.len(), 0);
}

fn record_translate_failure(
    manager: &AiJobManager,
    job_id: &str,
    shared: &Arc<Mutex<TranslateShared>>,
    cues: &[SrtCue],
    indices: &[usize],
    failure: JobFailure,
) {
    {
        let mut state = shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for &position in indices {
            if let Some(cue) = cues.get(position) {
                state
                    .failed
                    .insert(cue.index, failure.message.clone());
            }
        }
        if state.first_failure.is_none() {
            state.first_failure = Some(failure);
        }
    }
    manager.record_progress(job_id, indices.len(), indices.len());
}

fn backoff_duration(base_ms: u64, retry_number: u32) -> Duration {
    let shift = retry_number.saturating_sub(1).min(20);
    let multiplier = 1u64.checked_shl(shift).unwrap_or(1);
    Duration::from_millis(base_ms.saturating_mul(multiplier))
}

async fn cancellable_sleep(
    duration: Duration,
    cancel: &mut watch::Receiver<bool>,
    stop: &mut watch::Receiver<bool>,
) -> bool {
    if stop_requested(cancel, stop) {
        return false;
    }
    if duration.is_zero() {
        return !stop_requested(cancel, stop);
    }
    tokio::select! {
        biased;
        _ = cancel.changed() => false,
        _ = stop.changed() => false,
        _ = tokio::time::sleep(duration) => !stop_requested(cancel, stop),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;

    use serde_json::{json, Value};
    use tokio::sync::{oneshot, Notify, Semaphore as TokioSemaphore};

    use crate::vault::VaultScope;

    type BoxFuture = Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'static>>;

    struct SyncExecutor<F> {
        handler: F,
    }

    impl<F> AiLlmExecutor for SyncExecutor<F>
    where
        F: Fn(LlmRequest) -> Result<LlmResponse, LlmError> + Send + Sync,
    {
        fn execute<'a>(
            &'a self,
            req: LlmRequest,
            _cancel_rx: oneshot::Receiver<()>,
        ) -> Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'a>> {
            Box::pin(async move { (self.handler)(req) })
        }
    }

    fn sync_executor<F>(handler: F) -> Arc<dyn AiLlmExecutor>
    where
        F: Fn(LlmRequest) -> Result<LlmResponse, LlmError> + Send + Sync + 'static,
    {
        Arc::new(SyncExecutor { handler })
    }

    struct AsyncExecutor<F> {
        handler: F,
    }

    impl<F> AiLlmExecutor for AsyncExecutor<F>
    where
        F: Fn(LlmRequest, oneshot::Receiver<()>) -> BoxFuture + Send + Sync,
    {
        fn execute<'a>(
            &'a self,
            req: LlmRequest,
            cancel_rx: oneshot::Receiver<()>,
        ) -> Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'a>> {
            Box::pin(async move { (self.handler)(req, cancel_rx).await })
        }
    }

    fn async_executor<F>(handler: F) -> Arc<dyn AiLlmExecutor>
    where
        F: Fn(LlmRequest, oneshot::Receiver<()>) -> BoxFuture + Send + Sync + 'static,
    {
        Arc::new(AsyncExecutor { handler })
    }

    fn test_config() -> ResolvedLlmConfig {
        ResolvedLlmConfig {
            scope: VaultScope::Translation,
            profile_id: Some("profile-1".to_string()),
            profile_name: Some("测试方案".to_string()),
            provider_id: "custom".to_string(),
            api_url: "https://api.example.com/v1".to_string(),
            api_key: "sk-secret-key-should-never-leak".to_string(),
            model: "test-model".to_string(),
            temperature: 0.3,
            max_tokens: 2048,
            send_system_prompt: true,
            low_latency_mode: None,
            stream_keep_alive: None,
            revision: 1,
        }
    }

    fn fast_limits() -> AiJobLimits {
        AiJobLimits {
            backoff_base_ms: 1,
            ..AiJobLimits::default()
        }
    }

    fn manager_with(executor: Arc<dyn AiLlmExecutor>, limits: AiJobLimits) -> Arc<AiJobManager> {
        Arc::new(AiJobManager::new(executor, limits))
    }

    fn sample_srt(count: usize) -> String {
        let mut out = String::new();
        for i in 1..=count {
            let start = i * 2;
            let end = start + 1;
            out.push_str(&format!(
                "{i}\n00:00:{start:02},000 --> 00:00:{end:02},000\nLine {i}\n\n"
            ));
        }
        out
    }

    fn review_input(srt: &str, batch_size: usize, concurrency: usize) -> AiReviewJobInput {
        AiReviewJobInput {
            srt: srt.to_string(),
            batch_size,
            concurrency,
            ..AiReviewJobInput::default()
        }
    }

    fn translate_input(srt: &str, batch_size: usize, concurrency: usize) -> AiTranslateJobInput {
        AiTranslateJobInput {
            srt: srt.to_string(),
            batch_size,
            concurrency,
            ..AiTranslateJobInput::default()
        }
    }

    fn openai_response(content: &str) -> LlmResponse {
        let body = json!({
            "choices": [{ "message": { "content": content } }],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "total_tokens": 15,
                "completion_tokens_details": { "reasoning_tokens": 2 },
                "prompt_tokens_details": { "cached_tokens": 1 }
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

    fn http_response(status: u16, body: &str) -> LlmResponse {
        LlmResponse {
            status,
            content_type: "text/plain".to_string(),
            body: body.to_string(),
            retry_after: None,
        }
    }

    fn sse_chat_response(content: &str, content_type: &str) -> LlmResponse {
        let mut split = content.len() / 2;
        while split > 0 && !content.is_char_boundary(split) {
            split -= 1;
        }
        let (first, second) = content.split_at(split);
        let body = format!(
            ": keep-alive\n\n\
             data: {}\n\n\
             data: {}\n\n\
             data: {}\n\n\
             data: [DONE]\n\n",
            json!({ "choices": [{ "delta": { "content": first } }] }),
            json!({ "choices": [{ "delta": { "content": second } }] }),
            json!({
                "choices": [{ "delta": {}, "finish_reason": "stop" }],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 5,
                    "total_tokens": 15,
                    "completion_tokens_details": { "reasoning_tokens": 2 },
                    "prompt_tokens_details": { "cached_tokens": 1 }
                }
            }),
        );
        LlmResponse {
            status: 200,
            content_type: content_type.to_string(),
            body,
            retry_after: None,
        }
    }

    fn sse_error_response(status: u16, code: &str, message: &str) -> LlmResponse {
        let body = format!(
            "data: {}\n\n",
            json!({
                "error": {
                    "status": status,
                    "code": code,
                    "message": message
                }
            })
        );
        LlmResponse {
            status: 200,
            content_type: "text/event-stream".to_string(),
            body,
            retry_after: None,
        }
    }

    async fn spawn_open_chunked_sse_server(
        frame: &'static str,
    ) -> (u16, Arc<AtomicUsize>, Arc<StdMutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let connections = Arc::new(AtomicUsize::new(0));
        let bodies = Arc::new(StdMutex::new(Vec::<String>::new()));
        let connections_clone = Arc::clone(&connections);
        let bodies_clone = Arc::clone(&bodies);
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                connections_clone.fetch_add(1, Ordering::SeqCst);
                let bodies = Arc::clone(&bodies_clone);
                tokio::spawn(async move {
                    let mut buffer = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let mut header_end = None;
                    let mut content_length = 0usize;
                    loop {
                        match socket.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(read) => {
                                buffer.extend_from_slice(&chunk[..read]);
                                if header_end.is_none() {
                                    if let Some(end) = buffer
                                        .windows(4)
                                        .position(|window| window == b"\r\n\r\n")
                                    {
                                        let head = String::from_utf8_lossy(&buffer[..end]);
                                        content_length = head
                                            .lines()
                                            .find_map(|line| {
                                                let (name, value) = line.split_once(':')?;
                                                if name.eq_ignore_ascii_case("content-length") {
                                                    value.trim().parse::<usize>().ok()
                                                } else {
                                                    None
                                                }
                                            })
                                            .unwrap_or(0);
                                        header_end = Some(end);
                                    }
                                }
                                if let Some(end) = header_end {
                                    if buffer.len() >= end + 4 + content_length {
                                        let body = String::from_utf8_lossy(
                                            &buffer[end + 4..end + 4 + content_length],
                                        )
                                        .to_string();
                                        bodies
                                            .lock()
                                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                                            .push(body);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    let mut response = String::from(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                    );
                    response.push_str(&format!("{:x}\r\n{frame}\r\n", frame.len()));
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.flush().await;
                    // 保持连接与响应体打开，不发送零长度结束块。
                    tokio::time::sleep(Duration::from_secs(5)).await;
                });
            }
        });
        (port, connections, bodies)
    }

    struct RealSseErrorOutcome {
        snapshot: AiJobSnapshot,
        batch_counts: Vec<usize>,
        connections: usize,
    }

    async fn run_real_sse_error_case(is_review: bool, frame: &'static str) -> RealSseErrorOutcome {
        let (port, connections, bodies) = spawn_open_chunked_sse_server(frame).await;
        let client = Arc::new(LlmClient::new(5_000, 1024 * 1024).unwrap());
        let executor: Arc<dyn AiLlmExecutor> = Arc::new(LiveLlmExecutor::new(client));
        let manager = manager_with(executor, fast_limits());
        let mut config = test_config();
        config.api_url = format!("http://127.0.0.1:{port}/v1");
        let job = if is_review {
            manager
                .create_review_job(review_input(&sample_srt(2), 20, 1), config)
                .unwrap()
        } else {
            manager
                .create_translate_job(
                    translate_input(&sample_srt(2), 20, 1),
                    config,
                    None,
                    None,
                )
                .unwrap()
        };
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(2)).await;
        let bodies = bodies
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let batch_counts = bodies
            .iter()
            .map(|body| {
                let request = LlmRequest {
                    target_url: String::new(),
                    api_key: None,
                    payload: serde_json::from_str(body).expect("请求体应为 JSON"),
                    extra_headers: None,
                };
                if is_review {
                    review_request_cue_count(&request)
                } else {
                    translation_count_in_request(&request)
                }
            })
            .collect();
        RealSseErrorOutcome {
            snapshot,
            batch_counts,
            connections: connections.load(Ordering::SeqCst),
        }
    }

    fn user_content(req: &LlmRequest) -> String {
        req.payload
            .get("messages")
            .and_then(Value::as_array)
            .and_then(|messages| messages.last())
            .and_then(|message| message.get("content"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    }

    fn review_suggestions_for_request(req: &LlmRequest) -> String {
        let content = user_content(req);
        let mut suggestions = Vec::new();
        for line in content.lines() {
            let line = line.trim();
            if !line.starts_with('[') {
                continue;
            }
            let Some(close) = line.find(']') else {
                continue;
            };
            let Ok(id) = line[1..close].parse::<usize>() else {
                continue;
            };
            if id != 1 {
                continue;
            }
            let text = line[close + 1..].trim();
            if text.is_empty() {
                continue;
            }
            suggestions.push(json!({
                "id": id,
                "category": "spelling",
                "before": text,
                "after": format!("Fixed {text}"),
                "reason": "fix"
            }));
        }
        Value::Array(suggestions).to_string()
    }

    fn review_request_cue_count(req: &LlmRequest) -> usize {
        user_content(req)
            .lines()
            .filter(|line| {
                let trimmed = line.trim();
                let Some(rest) = trimmed.strip_prefix('[') else {
                    return false;
                };
                let Some(close) = rest.find(']') else {
                    return false;
                };
                rest[..close].parse::<usize>().is_ok()
            })
            .count()
    }

    fn translation_targets(req: &LlmRequest) -> Vec<(String, String)> {
        let content = user_content(req);
        let mut targets = Vec::new();
        for line in content.lines() {
            let trimmed = line.trim();
            let Some(rest) = trimmed.strip_prefix("<l id=\"") else {
                continue;
            };
            let Some(quote) = rest.find('"') else {
                continue;
            };
            let id = rest[..quote].to_string();
            let Some(after_quote) = rest.get(quote + 1..) else {
                continue;
            };
            let Some(inner) = after_quote.strip_prefix('>') else {
                continue;
            };
            let Some(text) = inner.strip_suffix("</l>") else {
                continue;
            };
            targets.push((id, text.to_string()));
        }
        targets
    }

    fn translation_count_in_request(req: &LlmRequest) -> usize {
        translation_targets(req).len()
    }

    fn translate_all_from_request(req: &LlmRequest) -> String {
        translation_targets(req)
            .into_iter()
            .map(|(id, _)| format!("<l id=\"{id}\">译文 {id}</l>"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    async fn wait_terminal(
        manager: &Arc<AiJobManager>,
        job_id: &str,
        timeout: Duration,
    ) -> AiJobSnapshot {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            match manager.get_job(job_id) {
                Some(snapshot) if snapshot.status.is_terminal() => return snapshot,
                other => {
                    if tokio::time::Instant::now() >= deadline {
                        panic!("等待任务进入终态超时：{other:?}");
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
        }
    }

    async fn wait_calls(calls: &Arc<AtomicUsize>, expected: usize, timeout: Duration) {
        let deadline = tokio::time::Instant::now() + timeout;
        while calls.load(Ordering::SeqCst) < expected {
            if tokio::time::Instant::now() >= deadline {
                panic!("等待执行器调用次数超时");
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[test]
    fn clamps_batch_size_and_concurrency_defaults_and_bounds() {
        assert_eq!(clamp_batch_size(0), 20);
        assert_eq!(clamp_batch_size(1), 1);
        assert_eq!(clamp_batch_size(999), 50);
        assert_eq!(clamp_concurrency(0), 3);
        assert_eq!(clamp_concurrency(1), 1);
        assert_eq!(clamp_concurrency(99), 5);
    }

    #[tokio::test]
    async fn review_end_to_end_success_and_payload_contract() {
        let calls = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(StdMutex::new(Vec::<LlmRequest>::new()));
        let calls_clone = Arc::clone(&calls);
        let captured_clone = Arc::clone(&captured);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            captured_clone
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(req.clone());
            Ok(openai_response(&review_suggestions_for_request(&req)))
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_review_job(review_input(&sample_srt(3), 2, 2), test_config())
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Done);
        assert_eq!(snapshot.kind, AiJobKind::AiReview);
        assert_eq!(snapshot.total_items, 3);
        assert_eq!(snapshot.completed_items, 3);
        assert_eq!(snapshot.failed_items, 0);
        assert_eq!(snapshot.progress_percent, 100);
        assert_eq!(snapshot.error, None);
        assert_eq!(snapshot.error_code, None);
        assert!(snapshot.result_available);
        assert!(!snapshot.result_expired);
        assert!(snapshot.artifact_id.is_some());
        assert_eq!(snapshot.usage.request_count, 2);
        assert_eq!(snapshot.usage.total_tokens, 30);
        assert_eq!(snapshot.usage.reasoning_tokens, 4);
        assert_eq!(snapshot.usage.cached_tokens, 2);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        {
            let requests = captured
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(requests.len(), 2);
            for req in requests.iter() {
                assert_eq!(
                    req.target_url,
                    "https://api.example.com/v1/chat/completions"
                );
                assert_eq!(
                    req.api_key.as_deref(),
                    Some("sk-secret-key-should-never-leak")
                );
                assert_eq!(req.payload["temperature"], 0.1);
            }
        }
        match manager.get_job_result(&job.job_id) {
            AiJobResultLookup::Ready(payload) => {
                assert_eq!(payload.size_bytes, snapshot.result_bytes.unwrap());
                match payload.result {
                    AiJobResultData::Review(result) => {
                        assert_eq!(result.total_cues, 3);
                        assert_eq!(result.suggestions.len(), 2);
                        assert_eq!(result.applied_count, 2);
                        assert_eq!(result.failed_batches, 0);
                        assert!(result.reviewed_srt.contains("Fixed Line 1"));
                        assert!(result.reviewed_srt.contains("Fixed Line 3"));
                    }
                    _ => panic!("应当返回审阅结果"),
                }
            }
            other => panic!("应当可读取结果：{other:?}"),
        }
        assert!(matches!(
            manager.cancel_job(&job.job_id),
            AiCancelResult::AlreadyTerminal(_)
        ));
    }

    #[test]
    fn normalized_config_fingerprint_distinguishes_stream_keep_alive() {
        let base = test_config();
        let mut none = base.clone();
        none.stream_keep_alive = None;
        let mut explicit_false = base.clone();
        explicit_false.stream_keep_alive = Some(false);
        let mut enabled = base.clone();
        enabled.stream_keep_alive = Some(true);

        assert_eq!(
            normalized_config_fingerprint(&none),
            normalized_config_fingerprint(&explicit_false)
        );
        assert_ne!(
            normalized_config_fingerprint(&none),
            normalized_config_fingerprint(&enabled)
        );

        let raw_srt = sample_srt(1);
        let input = review_input(&raw_srt, 20, 3);
        assert_ne!(
            review_fingerprint(&raw_srt, &input, &none),
            review_fingerprint(&raw_srt, &input, &enabled)
        );
    }

    #[tokio::test]
    async fn review_parses_sse_stream_with_keep_alive_enabled() {
        let captured = Arc::new(StdMutex::new(Vec::<LlmRequest>::new()));
        let captured_clone = Arc::clone(&captured);
        let executor = sync_executor(move |req| {
            captured_clone
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(req.clone());
            let content = review_suggestions_for_request(&req);
            Ok(sse_chat_response(&content, "text/event-stream"))
        });
        let manager = manager_with(executor, fast_limits());
        let mut config = test_config();
        config.stream_keep_alive = Some(true);
        let job = manager
            .create_review_job(review_input(&sample_srt(2), 20, 1), config)
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Done);
        assert_eq!(snapshot.completed_items, 2);
        assert_eq!(snapshot.failed_items, 0);
        assert_eq!(snapshot.usage.request_count, 1);
        assert_eq!(snapshot.usage.prompt_tokens, 10);
        assert_eq!(snapshot.usage.completion_tokens, 5);
        assert_eq!(snapshot.usage.total_tokens, 15);
        assert_eq!(snapshot.usage.reasoning_tokens, 2);
        assert_eq!(snapshot.usage.cached_tokens, 1);
        {
            let requests = captured
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(requests.len(), 1);
            assert_eq!(requests[0].payload["stream"], true);
            assert!(requests[0].payload.get("stream_options").is_none());
        }
        match manager.get_job_result(&job.job_id) {
            AiJobResultLookup::Ready(payload) => match payload.result {
                AiJobResultData::Review(result) => {
                    assert_eq!(result.suggestions.len(), 1);
                    assert_eq!(result.suggestions[0].cue_index, 1);
                    assert!(result.reviewed_srt.contains("Fixed Line 1"));
                }
                _ => panic!("应当返回审阅结果"),
            },
            other => panic!("应当可读取结果：{other:?}"),
        }
    }

    #[tokio::test]
    async fn translate_parses_sniffed_sse_stream_with_keep_alive_enabled() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            let content = translate_all_from_request(&req);
            // 故意返回非 SSE Content-Type，仅靠 `data:` 嗅探识别流式响应。
            let body = sse_chat_response(&content, "application/json").body;
            Ok(LlmResponse {
                status: 200,
                content_type: "application/json".to_string(),
                body: body.replacen(": keep-alive\n\n", "", 1),
                retry_after: None,
            })
        });
        let manager = manager_with(executor, fast_limits());
        let mut config = test_config();
        config.stream_keep_alive = Some(true);
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(2), 20, 1),
                config,
                None,
                None,
            )
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Done);
        assert_eq!(snapshot.usage.request_count, 1);
        assert_eq!(snapshot.usage.total_tokens, 15);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        match manager.get_job_result(&job.job_id) {
            AiJobResultLookup::Ready(payload) => match payload.result {
                AiJobResultData::Translate(result) => {
                    assert_eq!(result.translated_count, 2);
                    assert_eq!(result.failed_count, 0);
                    assert_eq!(result.cues[0].translated.as_deref(), Some("译文 1"));
                    assert_eq!(result.cues[1].translated.as_deref(), Some("译文 2"));
                }
                _ => panic!("应当返回翻译结果"),
            },
            other => panic!("应当可读取结果：{other:?}"),
        }
    }

    #[tokio::test]
    async fn review_sse_embedded_errors_preserve_rate_limit_and_auth_classification() {
        // 429 限流：走退避重试且不拆批。
        let calls = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(StdMutex::new(Vec::<usize>::new()));
        let calls_clone = Arc::clone(&calls);
        let captured_clone = Arc::clone(&captured);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            captured_clone
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(review_request_cue_count(&req));
            Ok(sse_error_response(
                429,
                "rate_limit_exceeded",
                "raw upstream rate limit sk-secret-key-should-never-leak",
            ))
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_review_job(review_input(&sample_srt(2), 20, 1), test_config())
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Failed);
        assert_eq!(
            snapshot.error_code.as_deref(),
            Some("transient_rate_or_5xx")
        );
        assert_eq!(
            snapshot.error.as_deref(),
            Some("上游服务暂时不可用或触发限流")
        );
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let counts = captured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(counts.as_slice(), &[2, 2, 2]);
        let message = snapshot.error.as_deref().unwrap_or("");
        assert!(!message.contains("sk-secret"));
        assert!(!message.contains("raw"));

        // 401 鉴权失败：首个失败后立即终止，不再重试或拆批。
        let calls = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(StdMutex::new(Vec::<usize>::new()));
        let calls_clone = Arc::clone(&calls);
        let captured_clone = Arc::clone(&captured);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            captured_clone
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(review_request_cue_count(&req));
            Ok(sse_error_response(
                401,
                "invalid_api_key",
                "raw upstream auth sk-secret-key-should-never-leak",
            ))
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_review_job(review_input(&sample_srt(2), 20, 1), test_config())
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Failed);
        assert_eq!(
            snapshot.error_code.as_deref(),
            Some("fatal_auth_or_forbidden")
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let counts = captured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(counts.as_slice(), &[2]);
        let message = snapshot.error.as_deref().unwrap_or("");
        assert!(!message.contains("sk-secret"));
        assert!(!message.contains("raw"));
    }

    #[tokio::test]
    async fn translate_sse_embedded_errors_preserve_rate_limit_and_auth_classification() {
        // 429 限流：走退避重试且不拆批。
        let calls = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(StdMutex::new(Vec::<usize>::new()));
        let calls_clone = Arc::clone(&calls);
        let captured_clone = Arc::clone(&captured);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            captured_clone
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(translation_count_in_request(&req));
            Ok(sse_error_response(
                429,
                "rate_limit_exceeded",
                "raw upstream rate limit sk-secret-key-should-never-leak",
            ))
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(2), 20, 1),
                test_config(),
                None,
                None,
            )
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Failed);
        assert_eq!(
            snapshot.error_code.as_deref(),
            Some("transient_rate_or_5xx")
        );
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let counts = captured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(counts.as_slice(), &[2, 2, 2]);
        let message = snapshot.error.as_deref().unwrap_or("");
        assert!(!message.contains("sk-secret"));
        assert!(!message.contains("raw"));

        // 401 鉴权失败：首个失败后立即终止，不再重试或拆批。
        let calls = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(StdMutex::new(Vec::<usize>::new()));
        let calls_clone = Arc::clone(&calls);
        let captured_clone = Arc::clone(&captured);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            captured_clone
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(translation_count_in_request(&req));
            Ok(sse_error_response(
                401,
                "invalid_api_key",
                "raw upstream auth sk-secret-key-should-never-leak",
            ))
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(2), 20, 1),
                test_config(),
                None,
                None,
            )
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Failed);
        assert_eq!(
            snapshot.error_code.as_deref(),
            Some("fatal_auth_or_forbidden")
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let counts = captured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(counts.as_slice(), &[2]);
        let message = snapshot.error.as_deref().unwrap_or("");
        assert!(!message.contains("sk-secret"));
        assert!(!message.contains("raw"));
    }

    #[tokio::test]
    async fn sse_embedded_errors_preserve_rate_limit_and_auth_classification() {
        const RATE_LIMIT_FRAME: &str =
            "data: {\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"secret-marker\"}}\n\n";
        const AUTH_ERROR_FRAMES: &[(&str, &str)] = &[
            (
                "event:error",
                "event: error\ndata: {\"status\":403,\"message\":\"secret-marker\"}\n\n",
            ),
            (
                "event:error_trailing_space",
                "event: error \ndata: {\"status\":403,\"message\":\"secret-marker\"}\n\n",
            ),
            (
                "json_type:error",
                "data: {\"type\":\"error\",\"status\":403,\"message\":\"secret-marker\"}\n\n",
            ),
            (
                "event:response.failed_shadowed_by_json_type",
                "event: response.failed \ndata: {\"type\":\"message\",\"status\":403,\"message\":\"secret-marker\"}\n\n",
            ),
        ];

        for is_review in [true, false] {
            let path = if is_review { "review" } else { "translate" };

            let rate_limit = run_real_sse_error_case(is_review, RATE_LIMIT_FRAME).await;
            assert_eq!(
                rate_limit.snapshot.status,
                AiJobStatus::Failed,
                "{path} 限流应失败"
            );
            assert_eq!(
                rate_limit.snapshot.error_code.as_deref(),
                Some("transient_rate_or_5xx"),
                "{path} 限流分类"
            );
            assert_eq!(rate_limit.connections, 3, "{path} 限流重试次数");
            assert_eq!(
                rate_limit.batch_counts,
                vec![2, 2, 2],
                "{path} 限流应按原批大小重试而非拆批"
            );
            let message = rate_limit.snapshot.error.as_deref().unwrap_or("");
            assert!(
                !message.contains("secret-marker"),
                "{path} 限流错误泄露上游消息：{message}"
            );

            for &(case_name, auth_frame) in AUTH_ERROR_FRAMES {
                let auth = run_real_sse_error_case(is_review, auth_frame).await;
                assert_eq!(
                    auth.snapshot.status,
                    AiJobStatus::Failed,
                    "{path}({case_name}) 鉴权失败应失败"
                );
                assert_eq!(
                    auth.snapshot.error_code.as_deref(),
                    Some("fatal_auth_or_forbidden"),
                    "{path}({case_name}) 鉴权分类"
                );
                assert_eq!(auth.connections, 1, "{path}({case_name}) 鉴权失败不应重试");
                assert_eq!(
                    auth.batch_counts,
                    vec![2],
                    "{path}({case_name}) 鉴权失败不应拆批"
                );
                let message = auth.snapshot.error.as_deref().unwrap_or("");
                assert!(
                    !message.contains("secret-marker"),
                    "{path}({case_name}) 鉴权错误泄露上游消息：{message}"
                );
            }
        }

        // 反例 ① 与 ②：`event: response.failed` 在携带 `data: [DONE]` 或无数据时，
        // 真实 HTTP 200 长连接均应在关闭前返回完整帧，且协议层必须返回带上游错误的 StreamError。
        const RESPONSE_FAILED_WITH_DONE: &str =
            "data: {\"choices\":[{\"delta\":{\"content\":\"[]\"}}]}\n\nevent: response.failed \ndata: [DONE]\n\n";
        const RESPONSE_FAILED_EMPTY: &str = "event: response.failed \n\n";
        for frame in [RESPONSE_FAILED_WITH_DONE, RESPONSE_FAILED_EMPTY] {
            let (port, _, _) = spawn_open_chunked_sse_server(frame).await;
            let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
            let req = LlmRequest {
                target_url: format!("http://127.0.0.1:{port}/v1/chat/completions"),
                api_key: None,
                payload: json!({"model": "x", "messages": [], "stream": true}),
                extra_headers: None,
            };
            let response = tokio::time::timeout(Duration::from_millis(1_000), client.request(req))
                .await
                .unwrap_or_else(|_| panic!("未关闭 HTTP 连接也应立即返回完整帧：{frame:?}"))
                .unwrap();
            assert_eq!(response.body, frame);
            let err = extract_llm_text_and_usage_from_response_detailed(
                &response.body,
                Some(response.content_type.as_str()),
                false,
            )
            .unwrap_err();
            assert!(err.is_upstream_error(), "应当保留上游错误标记：{err:?}");
            assert!(
                matches!(
                    err.protocol,
                    crate::ai_jobs::AiProtocolError::StreamError(_)
                ),
                "应当返回 StreamError：{err:?}"
            );
        }

        // 验证带有效前序内容 + `event: response.failed \ndata: [DONE]\n\n` 在审阅与翻译任务中不会误判成功。
        for is_review in [true, false] {
            let outcome = run_real_sse_error_case(is_review, RESPONSE_FAILED_WITH_DONE).await;
            assert_eq!(outcome.snapshot.status, AiJobStatus::Failed);
        }
    }

    #[tokio::test]
    async fn review_low_latency_400_downgrades_through_levels() {
        let calls = Arc::new(AtomicUsize::new(0));
        let payloads = Arc::new(StdMutex::new(Vec::<Value>::new()));
        let calls_clone = Arc::clone(&calls);
        let payloads_clone = Arc::clone(&payloads);
        let executor = sync_executor(move |req| {
            let count = calls_clone.fetch_add(1, Ordering::SeqCst) + 1;
            payloads_clone
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(req.payload.clone());
            if count <= 2 {
                Ok(http_response(400, "raw sk-secret-key-should-never-leak"))
            } else {
                Ok(openai_response("[]"))
            }
        });
        let mut config = test_config();
        config.low_latency_mode = Some(true);
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), config)
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Done);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let payloads = payloads
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(payloads[0]["reasoning_effort"], "low");
        assert_eq!(payloads[0]["enable_thinking"], false);
        assert_eq!(payloads[1]["reasoning_effort"], "low");
        assert!(payloads[1].get("enable_thinking").is_none());
        assert!(payloads[2].get("reasoning_effort").is_none());
        assert!(payloads[2].get("enable_thinking").is_none());
    }

    #[tokio::test]
    async fn review_fatal_error_aborts_and_keeps_successful_suggestions() {
        let fatal_gate = Arc::new(Notify::new());
        let success_semaphore = Arc::new(TokioSemaphore::new(0));
        let executor = async_executor({
            let fatal_gate = Arc::clone(&fatal_gate);
            let success_semaphore = Arc::clone(&success_semaphore);
            move |req, _cancel_rx| {
                let fatal_gate = Arc::clone(&fatal_gate);
                let success_semaphore = Arc::clone(&success_semaphore);
                Box::pin(async move {
                    if user_content(&req).contains("Line 2") {
                        fatal_gate.notified().await;
                        Ok(http_response(
                            401,
                            "unauthorized raw sk-secret-key-should-never-leak",
                        ))
                    } else {
                        success_semaphore.add_permits(1);
                        Ok(openai_response(&review_suggestions_for_request(&req)))
                    }
                })
            }
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_review_job(review_input(&sample_srt(2), 1, 2), test_config())
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), success_semaphore.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();
        fatal_gate.notify_one();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::PartialDone);
        assert_eq!(
            snapshot.error_code.as_deref(),
            Some("fatal_auth_or_forbidden")
        );
        let message = snapshot.error.as_deref().unwrap_or("");
        assert!(!message.contains("sk-secret"));
        assert!(!message.contains("raw"));
        assert_eq!(snapshot.failed_items, 1);
        assert_eq!(snapshot.completed_items, 2);
        match manager.get_job_result(&job.job_id) {
            AiJobResultLookup::Ready(payload) => match payload.result {
                AiJobResultData::Review(result) => {
                    assert_eq!(result.suggestions.len(), 1);
                    assert_eq!(result.suggestions[0].cue_index, 1);
                    assert_eq!(result.failed_batches, 1);
                    assert!(result.reviewed_srt.contains("Fixed Line 1"));
                    assert!(result.reviewed_srt.contains("Line 2"));
                }
                _ => panic!("应当返回审阅结果"),
            },
            other => panic!("部分完成应当保留产物：{other:?}"),
        }
    }

    #[tokio::test]
    async fn translate_protocol_retries_then_halves_and_marks_single_failed() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            let targets = translation_targets(&req);
            if targets.len() == 1 && targets[0].1 == "Line 1" {
                Ok(openai_response("<l id=\"1\">译文 1</l>"))
            } else {
                Ok(openai_response("invalid raw protocol body"))
            }
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(2), 2, 1),
                test_config(),
                None,
                None,
            )
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::PartialDone);
        assert_eq!(snapshot.error_code.as_deref(), Some("protocol_error"));
        assert_eq!(
            snapshot.error.as_deref(),
            Some("模型返回内容未通过协议校验")
        );
        assert_eq!(calls.load(Ordering::SeqCst), 7);
        assert_eq!(snapshot.completed_items, 2);
        assert_eq!(snapshot.failed_items, 1);
        assert_eq!(snapshot.progress_percent, 100);
        assert_eq!(snapshot.usage.request_count, 7);
        match manager.get_job_result(&job.job_id) {
            AiJobResultLookup::Ready(payload) => match payload.result {
                AiJobResultData::Translate(result) => {
                    assert_eq!(result.translated_count, 1);
                    assert_eq!(result.failed_count, 1);
                    assert_eq!(result.total_cues, 2);
                    assert_eq!(result.cues[0].translated.as_deref(), Some("译文 1"));
                    assert!(!result.cues[0].failed);
                    assert!(result.cues[1].failed);
                    assert_eq!(result.cues[1].original, "Line 2");
                    assert_eq!(
                        result.cues[1].error.as_deref(),
                        Some("模型返回内容未通过协议校验")
                    );
                }
                _ => panic!("应当返回翻译结果"),
            },
            other => panic!("部分完成应当保留产物：{other:?}"),
        }
    }

    #[tokio::test]
    async fn translate_413_halves_without_retry_budget_and_drops_single_context() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            let content = user_content(&req);
            let count = translation_count_in_request(&req);
            let has_after_context = content.contains("[下文参考");
            if count >= 2 || has_after_context {
                Ok(http_response(
                    413,
                    "payload too large raw sk-secret-key-should-never-leak",
                ))
            } else {
                Ok(openai_response(&translate_all_from_request(&req)))
            }
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(2), 2, 1),
                test_config(),
                None,
                None,
            )
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Done);
        assert_eq!(snapshot.error, None);
        assert_eq!(calls.load(Ordering::SeqCst), 4);
        match manager.get_job_result(&job.job_id) {
            AiJobResultLookup::Ready(payload) => match payload.result {
                AiJobResultData::Translate(result) => {
                    assert_eq!(result.translated_count, 2);
                    assert_eq!(result.failed_count, 0);
                    assert_eq!(result.cues[0].translated.as_deref(), Some("译文 1"));
                    // 拆分后的单条请求 localId 从 1 重新编号。
                    assert_eq!(result.cues[1].translated.as_deref(), Some("译文 1"));
                }
                _ => panic!("应当返回翻译结果"),
            },
            other => panic!("应当可读取结果：{other:?}"),
        }
    }

    #[tokio::test]
    async fn translate_413_and_response_too_large_errors_are_sanitized() {
        for (class_code, expected_error_code) in [
            ("PAYLOAD_TOO_LARGE", "payload_too_large_413"),
            ("RESPONSE_TOO_LARGE", "response_too_large"),
        ] {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_clone = Arc::clone(&calls);
            let error_code = class_code.to_string();
            let executor = sync_executor(move |_req| {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                Err(LlmError::new(
                    413,
                    &error_code,
                    "raw upstream body sk-secret-key-should-never-leak",
                ))
            });
            let manager = manager_with(executor, fast_limits());
            let job = manager
                .create_translate_job(
                    translate_input(&sample_srt(1), 20, 3),
                    test_config(),
                    None,
                    None,
                )
                .unwrap();
            let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
            assert_eq!(snapshot.status, AiJobStatus::Failed);
            assert_eq!(snapshot.error_code.as_deref(), Some(expected_error_code));
            assert_eq!(calls.load(Ordering::SeqCst), 2);
            let message = snapshot.error.as_deref().unwrap_or("");
            assert!(!message.contains("sk-secret"));
            assert!(!message.contains("raw"));
            assert!(!snapshot.result_available);
            match manager.get_job_result(&job.job_id) {
                AiJobResultLookup::NotReady(snap) => {
                    assert_eq!(snap.status, AiJobStatus::Failed)
                }
                other => panic!("失败任务不应有可读产物：{other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn translate_504_retries_then_halves_and_succeeds() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            let count = translation_count_in_request(&req);
            if count >= 2 {
                Ok(http_response(
                    504,
                    "<html>raw gateway sk-secret-key-should-never-leak</html>",
                ))
            } else {
                Ok(openai_response(&translate_all_from_request(&req)))
            }
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(2), 2, 1),
                test_config(),
                None,
                None,
            )
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Done);
        assert_eq!(calls.load(Ordering::SeqCst), 5);
        assert_eq!(snapshot.usage.request_count, 2);
        assert_eq!(snapshot.error, None);
    }

    #[tokio::test]
    async fn translate_single_504_and_transient_errors_fail_with_sanitized_messages() {
        for (status, expected_error_code, expected_message) in [
            (
                504,
                "gateway_timeout_504",
                "上游大模型响应超时（HTTP 504）",
            ),
            (
                429,
                "transient_rate_or_5xx",
                "上游服务暂时不可用或触发限流",
            ),
        ] {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_clone = Arc::clone(&calls);
            let executor = sync_executor(move |_req| {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                Ok(http_response(status, "raw upstream body sk-secret-leak"))
            });
            let manager = manager_with(executor, fast_limits());
            let job = manager
                .create_translate_job(
                    translate_input(&sample_srt(1), 20, 3),
                    test_config(),
                    None,
                    None,
                )
                .unwrap();
            let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
            assert_eq!(snapshot.status, AiJobStatus::Failed);
            assert_eq!(snapshot.error_code.as_deref(), Some(expected_error_code));
            assert_eq!(snapshot.error.as_deref(), Some(expected_message));
            assert_eq!(calls.load(Ordering::SeqCst), 3);
            assert!(!snapshot.error.as_deref().unwrap_or("").contains("sk-secret"));
        }
    }

    #[tokio::test]
    async fn translate_cancel_during_backoff_stops_without_extra_calls() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let executor = sync_executor(move |_req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            Ok(http_response(429, "raw rate limit sk-secret-leak"))
        });
        let limits = AiJobLimits {
            backoff_base_ms: 10_000,
            ..fast_limits()
        };
        let manager = manager_with(executor, limits);
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(1), 20, 3),
                test_config(),
                None,
                None,
            )
            .unwrap();
        wait_calls(&calls, 1, Duration::from_secs(2)).await;
        match manager.cancel_job(&job.job_id) {
            AiCancelResult::Cancelling(snapshot) => {
                assert_eq!(snapshot.status, AiJobStatus::Cancelling)
            }
            other => panic!("应返回取消中：{other:?}"),
        }
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(1)).await;
        assert_eq!(snapshot.status, AiJobStatus::Cancelled);
        assert_eq!(snapshot.error_code.as_deref(), Some("cancelled"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn translate_fatal_auth_aborts_job_immediately() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            if translation_targets(&req)
                .iter()
                .any(|(_, text)| text == "Line 2")
            {
                Ok(http_response(
                    401,
                    "unauthorized raw sk-secret-key-should-never-leak",
                ))
            } else {
                Ok(openai_response(&translate_all_from_request(&req)))
            }
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_translate_job(
                translate_input(&sample_srt(2), 1, 1),
                test_config(),
                None,
                None,
            )
            .unwrap();
        let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Failed);
        assert_eq!(snapshot.error_code.as_deref(), Some("fatal_auth_or_forbidden"));
        let message = snapshot.error.as_deref().unwrap_or("");
        assert!(!message.contains("sk-secret"));
        assert!(!message.contains("raw"));
        assert!(!snapshot.result_available);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn cancel_queued_and_running_jobs_with_in_flight_abort_never_done() {
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(Notify::new());
        let executor = async_executor({
            let calls = Arc::clone(&calls);
            let started = Arc::clone(&started);
            move |req, cancel_rx| {
                let calls = Arc::clone(&calls);
                let started = Arc::clone(&started);
                Box::pin(async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    started.notify_one();
                    let _ = cancel_rx.await;
                    // 故意模拟取消后仍返回成功响应：取消必须优先于终态提交。
                    Ok(openai_response(&review_suggestions_for_request(&req)))
                })
            }
        });
        let limits = AiJobLimits {
            max_concurrent_jobs: 1,
            ..fast_limits()
        };
        let manager = manager_with(executor, limits);
        let running = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("任务应启动");
        let queued = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        assert_eq!(
            manager.get_job(&queued.job_id).unwrap().status,
            AiJobStatus::Queued
        );
        match manager.cancel_job(&queued.job_id) {
            AiCancelResult::Cancelled(snapshot) => {
                assert_eq!(snapshot.status, AiJobStatus::Cancelled);
                assert_eq!(snapshot.error_code.as_deref(), Some("cancelled"));
                assert!(snapshot.finished_at.is_some());
            }
            other => panic!("排队任务应直接取消：{other:?}"),
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        match manager.cancel_job(&running.job_id) {
            AiCancelResult::Cancelling(snapshot) => {
                assert_eq!(snapshot.status, AiJobStatus::Cancelling)
            }
            other => panic!("运行中任务应进入取消中：{other:?}"),
        }
        let snapshot = wait_terminal(&manager, &running.job_id, Duration::from_secs(3)).await;
        assert_eq!(snapshot.status, AiJobStatus::Cancelled);
        assert_ne!(snapshot.status, AiJobStatus::Done);
        assert_eq!(snapshot.error_code.as_deref(), Some("cancelled"));
        assert!(!snapshot.result_available);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(matches!(
            manager.get_job_result(&running.job_id),
            AiJobResultLookup::NotReady(_)
        ));
        assert!(matches!(
            manager.cancel_job("missing"),
            AiCancelResult::NotFound
        ));
        assert!(matches!(
            manager.cancel_job(&running.job_id),
            AiCancelResult::AlreadyTerminal(_)
        ));
    }

    #[tokio::test]
    async fn idempotency_same_key_same_params_returns_existing_and_diff_conflicts() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let executor = sync_executor(move |req| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            if !translation_targets(&req).is_empty() {
                Ok(openai_response(&translate_all_from_request(&req)))
            } else {
                Ok(openai_response("[]"))
            }
        });
        let manager = manager_with(executor, fast_limits());
        let mut input = review_input(&sample_srt(2), 20, 3);
        input.idempotency_key = Some("key-review".to_string());
        let job = manager
            .create_review_job(input.clone(), test_config())
            .unwrap();
        let duplicate = manager
            .create_review_job(input.clone(), test_config())
            .unwrap();
        assert_eq!(job.job_id, duplicate.job_id);
        let done = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(done.status, AiJobStatus::Done);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let mut changed_srt = input.clone();
        changed_srt.srt = sample_srt(3);
        assert_eq!(
            manager
                .create_review_job(changed_srt, test_config())
                .unwrap_err(),
            AiJobError::IdempotencyConflict
        );
        let mut changed_config = test_config();
        changed_config.model = "other-model".to_string();
        assert_eq!(
            manager
                .create_review_job(input.clone(), changed_config)
                .unwrap_err(),
            AiJobError::IdempotencyConflict
        );
        assert_eq!(manager.job_count(), 1);
        let after_terminal = manager
            .create_review_job(input, test_config())
            .unwrap();
        assert_eq!(after_terminal.job_id, job.job_id);
        assert_eq!(after_terminal.status, AiJobStatus::Done);

        let mut translate = translate_input(&sample_srt(1), 20, 3);
        translate.idempotency_key = Some("key-translate".to_string());
        let tjob = manager
            .create_translate_job(
                translate.clone(),
                test_config(),
                Some("style A".to_string()),
                Some("glossary A".to_string()),
            )
            .unwrap();
        let tduplicate = manager
            .create_translate_job(
                translate.clone(),
                test_config(),
                Some("style A".to_string()),
                Some("glossary A".to_string()),
            )
            .unwrap();
        assert_eq!(tjob.job_id, tduplicate.job_id);
        assert_eq!(
            manager
                .create_translate_job(
                    translate,
                    test_config(),
                    Some("style B".to_string()),
                    Some("glossary A".to_string()),
                )
                .unwrap_err(),
            AiJobError::IdempotencyConflict
        );
        let tdone = wait_terminal(&manager, &tjob.job_id, Duration::from_secs(3)).await;
        assert_eq!(tdone.status, AiJobStatus::Done);
    }

    #[tokio::test]
    async fn artifact_budget_evicts_oldest_and_keeps_newest_readable() {
        let executor = sync_executor(|_req| Ok(openai_response("[]")));
        let probe_manager = manager_with(executor, fast_limits());
        let probe = probe_manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        let probe_done = wait_terminal(&probe_manager, &probe.job_id, Duration::from_secs(3)).await;
        let artifact_size = probe_done.result_bytes.unwrap();
        assert!(artifact_size > 0);

        let limits = AiJobLimits {
            max_total_artifact_bytes: artifact_size * 2,
            ..fast_limits()
        };
        let manager = manager_with(
            sync_executor(|_req| Ok(openai_response("[]"))),
            limits,
        );
        let mut ids = Vec::new();
        for _ in 0..3 {
            let job = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            let done = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
            assert_eq!(done.status, AiJobStatus::Done);
            ids.push(job.job_id);
        }
        let oldest = manager.get_job(&ids[0]).unwrap();
        assert!(!oldest.result_available);
        assert!(oldest.result_expired);
        assert_eq!(oldest.result_bytes, Some(0));
        assert!(matches!(
            manager.get_job_result(&ids[0]),
            AiJobResultLookup::Expired(_)
        ));
        let middle = manager.get_job(&ids[1]).unwrap();
        assert!(middle.result_available);
        assert!(!middle.result_expired);
        let newest = manager.get_job(&ids[2]).unwrap();
        assert!(newest.result_available);
        assert!(!newest.result_expired);
        assert_eq!(newest.result_bytes, Some(artifact_size));
        assert!(matches!(
            manager.get_job_result(&ids[2]),
            AiJobResultLookup::Ready(_)
        ));
        assert_eq!(manager.job_count(), 3);
    }

    #[tokio::test]
    async fn artifact_ttl_expiry_keeps_metadata_but_marks_expired() {
        let limits = AiJobLimits {
            artifact_ttl: Duration::from_millis(0),
            ..fast_limits()
        };
        let manager = manager_with(
            sync_executor(|_req| Ok(openai_response("[]"))),
            limits,
        );
        let job = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        let done = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
        assert_eq!(done.status, AiJobStatus::Done);
        let snapshot = manager.get_job(&job.job_id).expect("元数据仍应保留");
        assert!(!snapshot.result_available);
        assert!(snapshot.result_expired);
        assert_eq!(snapshot.result_bytes, Some(0));
        assert!(matches!(
            manager.get_job_result(&job.job_id),
            AiJobResultLookup::Expired(_)
        ));
    }

    #[tokio::test]
    async fn cancel_all_active_jobs_cancels_without_shutdown_and_allows_new_jobs() {
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(TokioSemaphore::new(0));
        let executor = async_executor({
            let calls = Arc::clone(&calls);
            let started = Arc::clone(&started);
            move |req, cancel_rx| {
                let calls = Arc::clone(&calls);
                let started = Arc::clone(&started);
                Box::pin(async move {
                    let call_number = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    if call_number == 1 {
                        started.add_permits(1);
                        let _ = cancel_rx.await;
                    }
                    Ok(openai_response(&review_suggestions_for_request(&req)))
                })
            }
        });
        let limits = AiJobLimits {
            max_concurrent_jobs: 1,
            ..fast_limits()
        };
        let manager = manager_with(executor, limits);
        let running = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), started.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();
        let queued = manager
            .create_review_job(review_input(&sample_srt(2), 20, 3), test_config())
            .unwrap();
        assert_eq!(
            manager.get_job(&queued.job_id).unwrap().status,
            AiJobStatus::Queued
        );
        manager.cancel_all_active_jobs(AiCancelReason::UserRequested);
        let queued_snapshot = manager.get_job(&queued.job_id).unwrap();
        assert_eq!(queued_snapshot.status, AiJobStatus::Cancelled);
        assert_eq!(
            queued_snapshot.error.as_deref(),
            Some(AiCancelReason::UserRequested.public_message())
        );
        let running_snapshot = wait_terminal(&manager, &running.job_id, Duration::from_secs(3)).await;
        assert_eq!(running_snapshot.status, AiJobStatus::Cancelled);
        assert_eq!(
            running_snapshot.error.as_deref(),
            Some(AiCancelReason::UserRequested.public_message())
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(!manager.is_shutting_down());

        let new_job = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        let new_done = wait_terminal(&manager, &new_job.job_id, Duration::from_secs(3)).await;
        assert_eq!(new_done.status, AiJobStatus::Done);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn shutdown_and_wait_cancels_active_clears_artifacts_and_rejects_late_jobs() {
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(TokioSemaphore::new(0));
        let executor = async_executor({
            let calls = Arc::clone(&calls);
            let started = Arc::clone(&started);
            move |req, cancel_rx| {
                let calls = Arc::clone(&calls);
                let started = Arc::clone(&started);
                Box::pin(async move {
                    let call_number = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    if call_number == 1 {
                        return Ok(openai_response("[]"));
                    }
                    started.add_permits(1);
                    let _ = cancel_rx.await;
                    let _ = &req;
                    Ok(openai_response("[]"))
                })
            }
        });
        let limits = AiJobLimits {
            max_concurrent_jobs: 1,
            ..fast_limits()
        };
        let manager = manager_with(executor, limits);
        let done_job = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        let done = wait_terminal(&manager, &done_job.job_id, Duration::from_secs(3)).await;
        assert!(done.result_available);
        let running = manager
            .create_review_job(review_input(&sample_srt(2), 20, 3), test_config())
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), started.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();
        let queued = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        assert_eq!(
            manager.get_job(&queued.job_id).unwrap().status,
            AiJobStatus::Queued
        );
        manager.shutdown_and_wait(Duration::from_secs(2)).await;
        assert!(manager.is_shutting_down());
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        let done_after = manager.get_job(&done_job.job_id).expect("元数据应保留");
        assert_eq!(done_after.status, AiJobStatus::Done);
        assert!(!done_after.result_available);
        assert!(done_after.result_expired);
        assert_eq!(done_after.result_bytes, Some(0));
        assert!(matches!(
            manager.get_job_result(&done_job.job_id),
            AiJobResultLookup::Expired(_)
        ));
        let running_after = manager.get_job(&running.job_id).unwrap();
        assert_eq!(running_after.status, AiJobStatus::Cancelled);
        assert_eq!(running_after.error_code.as_deref(), Some("cancelled"));
        let queued_after = manager.get_job(&queued.job_id).unwrap();
        assert_eq!(queued_after.status, AiJobStatus::Cancelled);
        assert_eq!(queued_after.error_code.as_deref(), Some("cancelled"));

        let late = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap_err();
        assert_eq!(late, AiJobError::ShuttingDown);
        let late_translate = manager
            .create_translate_job(
                translate_input(&sample_srt(1), 20, 3),
                test_config(),
                None,
                None,
            )
            .unwrap_err();
        assert_eq!(late_translate, AiJobError::ShuttingDown);
    }

    #[tokio::test]
    async fn shutdown_timeout_forces_pending_job_cancelled() {
        let started = Arc::new(TokioSemaphore::new(0));
        let executor = async_executor({
            let started = Arc::clone(&started);
            move |_req, _cancel_rx| {
                let started = Arc::clone(&started);
                Box::pin(async move {
                    started.add_permits(1);
                    std::future::pending::<Result<LlmResponse, LlmError>>().await
                })
            }
        });
        let manager = manager_with(executor, fast_limits());
        let job = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), started.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();
        let started_at = std::time::Instant::now();
        manager.shutdown_and_wait(Duration::from_millis(50)).await;
        assert!(started_at.elapsed() < Duration::from_secs(2));
        let snapshot = manager.get_job(&job.job_id).unwrap();
        assert_eq!(snapshot.status, AiJobStatus::Cancelled);
        assert_eq!(snapshot.error_code.as_deref(), Some("cancelled"));
        assert!(manager.is_shutting_down());
    }

    #[tokio::test]
    async fn validates_input_and_enforces_queue_limit() {
        let executor = async_executor(|_req, _cancel_rx| {
            Box::pin(async move {
                std::future::pending::<Result<LlmResponse, LlmError>>().await
            })
        });
        let small_limits = AiJobLimits {
            max_input_bytes: 8,
            ..fast_limits()
        };
        let manager = manager_with(Arc::clone(&executor), small_limits);
        let error = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap_err();
        assert!(matches!(error, AiJobError::InvalidInput(_)));

        let queue_limits = AiJobLimits {
            max_concurrent_jobs: 1,
            max_queue_size: 1,
            ..fast_limits()
        };
        let manager = manager_with(Arc::clone(&executor), queue_limits);
        let invalid = manager
            .create_review_job(review_input("not a valid srt", 20, 3), test_config())
            .unwrap_err();
        assert!(matches!(invalid, AiJobError::InvalidInput(_)));
        let first = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        assert_eq!(
            manager.get_job(&first.job_id).unwrap().status,
            AiJobStatus::Running
        );
        let queued = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap();
        assert_eq!(
            manager.get_job(&queued.job_id).unwrap().status,
            AiJobStatus::Queued
        );
        let full = manager
            .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
            .unwrap_err();
        assert_eq!(full, AiJobError::QueueFull);
        manager.cancel_all_active_jobs(AiCancelReason::UserRequested);
        manager.shutdown_and_wait(Duration::from_millis(20)).await;
    }

    mod cancellation_cleanup {
        use super::*;

        struct DropFlag(Arc<AtomicBool>);

        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        #[tokio::test]
        async fn cancel_hung_job_drops_future_and_pumps_queued_job() {
            let calls = Arc::new(AtomicUsize::new(0));
            let started = Arc::new(TokioSemaphore::new(0));
            let dropped = Arc::new(AtomicBool::new(false));
            let executor = async_executor({
                let calls = Arc::clone(&calls);
                let started = Arc::clone(&started);
                let dropped = Arc::clone(&dropped);
                move |req, _cancel_rx| {
                    let call_number = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    let started = Arc::clone(&started);
                    let dropped = Arc::clone(&dropped);
                    Box::pin(async move {
                        if call_number == 1 {
                            let _guard = DropFlag(dropped);
                            started.add_permits(1);
                            std::future::pending::<Result<LlmResponse, LlmError>>().await
                        } else {
                            Ok(openai_response(&review_suggestions_for_request(&req)))
                        }
                    })
                }
            });
            let limits = AiJobLimits {
                max_concurrent_jobs: 1,
                max_global_http_concurrency: 1,
                ..fast_limits()
            };
            let manager = manager_with(executor, limits);
            let first = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            tokio::time::timeout(Duration::from_secs(2), started.acquire())
                .await
                .unwrap()
                .unwrap()
                .forget();
            let second = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            assert_eq!(
                manager.get_job(&second.job_id).unwrap().status,
                AiJobStatus::Queued
            );
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            match manager.cancel_job(&first.job_id) {
                AiCancelResult::Cancelling(snapshot) => {
                    assert_eq!(snapshot.status, AiJobStatus::Cancelling)
                }
                other => panic!("运行中任务应进入取消中：{other:?}"),
            }
            let first_done = wait_terminal(&manager, &first.job_id, Duration::from_secs(2)).await;
            assert_eq!(first_done.status, AiJobStatus::Cancelled);
            assert!(
                dropped.load(Ordering::SeqCst),
                "取消后挂起执行器 future 必须被立即丢弃"
            );
            assert_eq!(manager.http_semaphore.available_permits(), 1);
            let second_done = wait_terminal(&manager, &second.job_id, Duration::from_secs(2)).await;
            assert_eq!(second_done.status, AiJobStatus::Done);
            assert_eq!(calls.load(Ordering::SeqCst), 2);
            assert_eq!(manager.http_semaphore.available_permits(), 1);
        }

        #[tokio::test]
        async fn shutdown_aborts_pending_executor_and_returns_all_http_permits() {
            let calls = Arc::new(AtomicUsize::new(0));
            let started = Arc::new(TokioSemaphore::new(0));
            let dropped = Arc::new(AtomicBool::new(false));
            let executor = async_executor({
                let calls = Arc::clone(&calls);
                let started = Arc::clone(&started);
                let dropped = Arc::clone(&dropped);
                move |req, _cancel_rx| {
                    let call_number = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    let started = Arc::clone(&started);
                    let dropped = Arc::clone(&dropped);
                    Box::pin(async move {
                        if call_number == 1 {
                            let _guard = DropFlag(dropped);
                            started.add_permits(1);
                            std::future::pending::<Result<LlmResponse, LlmError>>().await
                        } else {
                            Ok(openai_response(&review_suggestions_for_request(&req)))
                        }
                    })
                }
            });
            let limits = AiJobLimits {
                max_concurrent_jobs: 1,
                max_global_http_concurrency: 1,
                ..fast_limits()
            };
            let manager = manager_with(executor, limits);
            let job = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            tokio::time::timeout(Duration::from_secs(2), started.acquire())
                .await
                .unwrap()
                .unwrap()
                .forget();
            assert_eq!(calls.load(Ordering::SeqCst), 1);

            let started_at = std::time::Instant::now();
            manager.shutdown_and_wait(Duration::from_millis(100)).await;
            assert!(started_at.elapsed() < Duration::from_secs(1));
            assert!(manager.is_shutting_down());
            assert!(dropped.load(Ordering::SeqCst));
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(manager.http_semaphore.available_permits(), 1);
            assert_eq!(manager.lock().running_jobs, 0);
            let snapshot = manager.get_job(&job.job_id).unwrap();
            assert_eq!(snapshot.status, AiJobStatus::Cancelled);
            assert_eq!(snapshot.error_code.as_deref(), Some("cancelled"));

            let late = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap_err();
            assert_eq!(late, AiJobError::ShuttingDown);
            tokio::time::sleep(Duration::from_millis(30)).await;
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(manager.http_semaphore.available_permits(), 1);
        }

        #[tokio::test]
        async fn aborting_never_polled_runner_handle_decrements_running_jobs() {
            let calls = Arc::new(AtomicUsize::new(0));
            let executor = sync_executor({
                let calls = Arc::clone(&calls);
                move |_req| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(openai_response("[]"))
                }
            });
            let manager = manager_with(executor, fast_limits());
            let job = manager
                .create_review_job(review_input(&sample_srt(1), 20, 1), test_config())
                .unwrap();
            let handle = {
                let mut inner = manager.lock();
                assert_eq!(inner.running_jobs, 1);
                inner
                    .jobs
                    .get_mut(&job.job_id)
                    .unwrap()
                    .run_handle
                    .take()
                    .unwrap()
            };
            handle.abort();
            let _ = handle.await;
            assert_eq!(calls.load(Ordering::SeqCst), 0);
            assert_eq!(manager.lock().running_jobs, 0);
        }

        struct BarrierDropFlag {
            dropped: Arc<AtomicBool>,
            barrier: Arc<(StdMutex<bool>, std::sync::Condvar)>,
        }

        impl Drop for BarrierDropFlag {
            fn drop(&mut self) {
                let (lock, cvar) = &*self.barrier;
                let mut released = lock
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let deadline = std::time::Instant::now() + Duration::from_secs(5);
                while !*released {
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let (guard, result) = cvar
                        .wait_timeout(released, remaining)
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    released = guard;
                    if result.timed_out() {
                        break;
                    }
                }
                self.dropped.store(true, Ordering::SeqCst);
            }
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 3)]
        async fn shutdown_timeout_waits_for_worker_exit_and_permit_release() {
            let started = Arc::new(TokioSemaphore::new(0));
            let dropped = Arc::new(AtomicBool::new(false));
            let barrier = Arc::new((StdMutex::new(false), std::sync::Condvar::new()));
            let executor = async_executor({
                let started = Arc::clone(&started);
                let dropped = Arc::clone(&dropped);
                let barrier = Arc::clone(&barrier);
                move |_req, _cancel_rx| {
                    let started = Arc::clone(&started);
                    let dropped = Arc::clone(&dropped);
                    let barrier = Arc::clone(&barrier);
                    Box::pin(async move {
                        let _guard = BarrierDropFlag { dropped, barrier };
                        started.add_permits(1);
                        std::future::pending::<Result<LlmResponse, LlmError>>().await
                    })
                }
            });
            let limits = AiJobLimits {
                max_concurrent_jobs: 1,
                max_global_http_concurrency: 1,
                ..fast_limits()
            };
            let manager = manager_with(executor, limits);
            let _job = manager
                .create_review_job(review_input(&sample_srt(1), 20, 1), test_config())
                .unwrap();
            tokio::time::timeout(Duration::from_secs(2), started.acquire())
                .await
                .unwrap()
                .unwrap()
                .forget();
            assert_eq!(manager.http_semaphore.available_permits(), 0);

            let shutdown_manager = Arc::clone(&manager);
            let mut shutdown_task = tokio::spawn(async move {
                shutdown_manager
                    .shutdown_and_wait(Duration::from_millis(30))
                    .await;
            });

            // Wait past the 30ms shutdown timeout so shutdown_and_wait enters timeout-force-abort.
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert!(
                tokio::time::timeout(Duration::from_millis(20), &mut shutdown_task)
                    .await
                    .is_err(),
                "worker 尚未退出前 shutdown_and_wait 绝不能提前返回"
            );
            assert!(!dropped.load(Ordering::SeqCst));
            assert_eq!(manager.http_semaphore.available_permits(), 0);

            {
                let (lock, cvar) = &*barrier;
                let mut released = lock
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *released = true;
                cvar.notify_all();
            }

            tokio::time::timeout(Duration::from_secs(2), shutdown_task)
                .await
                .expect("释放 barrier 后 shutdown_and_wait 应完成")
                .expect("shutdown task 不应 panic");
            assert!(dropped.load(Ordering::SeqCst));
            assert_eq!(manager.http_semaphore.available_permits(), 1);
            assert_eq!(manager.lock().running_jobs, 0);
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 3)]
        async fn shutdown_timeout_during_drain_and_await_workers_waits_for_worker_drop() {
            let manager = manager_with(
                sync_executor(|_req| Ok(openai_response("[]"))),
                fast_limits(),
            );
            let job_id = "drain-in-place-job".to_string();
            let worker_handles = Arc::new(tokio::sync::Mutex::new(Vec::new()));
            let dropped = Arc::new(AtomicBool::new(false));
            let barrier = Arc::new((StdMutex::new(false), std::sync::Condvar::new()));
            let entered_drain = Arc::new(Notify::new());
            let (done_tx, done_rx) = oneshot::channel();
            {
                let mut handles = worker_handles.lock().await;
                let dropped = Arc::clone(&dropped);
                let barrier = Arc::clone(&barrier);
                handles.push(tokio::spawn(async move {
                    let _drop_guard = BarrierDropFlag { dropped, barrier };
                    let _ = done_tx.send(());
                }));
            }
            let runner_handle = tokio::spawn({
                let guard = RunningJobGuard {
                    manager: Arc::clone(&manager),
                    job_id: job_id.clone(),
                };
                let worker_handles = Arc::clone(&worker_handles);
                let entered_drain = Arc::clone(&entered_drain);
                async move {
                    let _guard = guard;
                    let _ = done_rx.await;
                    entered_drain.notify_one();
                    drain_and_await_workers(&worker_handles, false).await;
                }
            });
            {
                let (cancel_tx, _cancel_rx) = watch::channel(false);
                let now = now_ms();
                let mut inner = manager.lock();
                inner.running_jobs = 1;
                inner.jobs.insert(
                    job_id.clone(),
                    JobRuntime {
                        job_id: job_id.clone(),
                        kind: AiJobKind::AiReview,
                        status: AiJobStatus::Running,
                        completed_items: 0,
                        total_items: 1,
                        failed_items: 0,
                        progress_percent: 0,
                        profile_name: None,
                        model: "test-model".to_string(),
                        created_at: now,
                        started_at: Some(now),
                        finished_at: None,
                        error: None,
                        error_code: None,
                        usage: AiUsageSummary::default(),
                        artifact_id: None,
                        result_available: false,
                        result_expired: false,
                        result_bytes: None,
                        artifact: None,
                        artifact_expires_at_ms: None,
                        metadata_expires_at_ms: None,
                        seq: 1,
                        idempotency_key: None,
                        fingerprint: None,
                        spec: None,
                        cancel_tx,
                        cancel_reason: None,
                        run_handle: Some(runner_handle),
                        worker_handles: Arc::clone(&worker_handles),
                    },
                );
            }

            tokio::time::timeout(Duration::from_secs(2), entered_drain.notified())
                .await
                .expect("runner 应进入 drain_and_await_workers");
            let lock_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while worker_handles.try_lock().is_ok() {
                assert!(
                    tokio::time::Instant::now() < lock_deadline,
                    "runner 应在 drain_and_await_workers 中持锁等待 worker"
                );
                tokio::task::yield_now().await;
            }

            let shutdown_manager = Arc::clone(&manager);
            let mut shutdown_task = tokio::spawn(async move {
                shutdown_manager
                    .shutdown_and_wait(Duration::from_millis(30))
                    .await;
            });

            // Wait past the 30ms shutdown timeout so shutdown_and_wait aborts the runner
            // while it is inside drain_and_await_workers and must still await the worker.
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert!(
                tokio::time::timeout(Duration::from_millis(20), &mut shutdown_task)
                    .await
                    .is_err(),
                "worker Drop 尚未结束前 shutdown_and_wait 绝不能提前返回"
            );
            assert!(!dropped.load(Ordering::SeqCst));

            {
                let (lock, cvar) = &*barrier;
                let mut released = lock
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *released = true;
                cvar.notify_all();
            }

            tokio::time::timeout(Duration::from_secs(2), shutdown_task)
                .await
                .expect("释放 barrier 后 shutdown_and_wait 应完成")
                .expect("shutdown task 不应 panic");
            assert!(dropped.load(Ordering::SeqCst));
            assert_eq!(manager.lock().running_jobs, 0);
        }
    }

    #[tokio::test]
    async fn cancel_all_sanitizes_reason() {
        const SENTINEL_KEY: &str = "sk-synthetic-secret-key-sentinel";
        const SENTINEL_BODY: &str = "raw-upstream-body-sentinel";
        for reason in [
            AiCancelReason::UserRequested,
            AiCancelReason::PermissionRevoked,
            AiCancelReason::ShuttingDown,
        ] {
            let calls = Arc::new(AtomicUsize::new(0));
            let started = Arc::new(TokioSemaphore::new(0));
            let executor = async_executor({
                let calls = Arc::clone(&calls);
                let started = Arc::clone(&started);
                move |req, _cancel_rx| {
                    let call_number = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    let started = Arc::clone(&started);
                    Box::pin(async move {
                        if call_number == 1 {
                            started.add_permits(1);
                            std::future::pending::<Result<LlmResponse, LlmError>>().await
                        } else {
                            Ok(openai_response(&review_suggestions_for_request(&req)))
                        }
                    })
                }
            });
            let limits = AiJobLimits {
                max_concurrent_jobs: 1,
                ..fast_limits()
            };
            let manager = manager_with(executor, limits);
            let running = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            tokio::time::timeout(Duration::from_secs(2), started.acquire())
                .await
                .unwrap()
                .unwrap()
                .forget();
            let queued = manager
                .create_review_job(review_input(&sample_srt(2), 20, 3), test_config())
                .unwrap();
            assert_eq!(
                manager.get_job(&queued.job_id).unwrap().status,
                AiJobStatus::Queued
            );
            assert_eq!(calls.load(Ordering::SeqCst), 1);

            manager.cancel_all_active_jobs(reason);
            let running_snapshot =
                wait_terminal(&manager, &running.job_id, Duration::from_secs(2)).await;
            let queued_snapshot = manager.get_job(&queued.job_id).unwrap();
            for snapshot in [&running_snapshot, &queued_snapshot] {
                assert_eq!(snapshot.status, AiJobStatus::Cancelled);
                assert_eq!(snapshot.error_code.as_deref(), Some("cancelled"));
                assert_eq!(snapshot.error.as_deref(), Some(reason.public_message()));
                let serialized = serde_json::to_string(snapshot).unwrap();
                assert!(!serialized.contains(SENTINEL_KEY));
                assert!(!serialized.contains(SENTINEL_BODY));
                assert!(!serialized.contains("synthetic-secret"));
            }
            assert_eq!(
                calls.load(Ordering::SeqCst),
                1,
                "排队任务绝不能调用执行器"
            );
            assert!(!manager.is_shutting_down());
            tokio::time::sleep(Duration::from_millis(20)).await;
            assert_eq!(calls.load(Ordering::SeqCst), 1);
        }
    }

    mod artifact_budget {
        use super::*;

        #[tokio::test]
        async fn result_exceeding_zero_budget_expires_but_keeps_done_metadata() {
            let limits = AiJobLimits {
                max_total_artifact_bytes: 0,
                ..fast_limits()
            };
            let manager = manager_with(
                sync_executor(|_req| Ok(openai_response("[]"))),
                limits,
            );
            let job = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            let done = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
            assert_eq!(done.status, AiJobStatus::Done);
            assert!(!done.result_available);
            assert!(done.result_expired);
            assert_eq!(done.result_bytes, Some(0));
            assert!(matches!(
                manager.get_job_result(&job.job_id),
                AiJobResultLookup::Expired(_)
            ));
            assert!(manager.get_job(&job.job_id).is_some());
        }

        #[tokio::test]
        async fn budget_fitting_one_result_evicts_older_and_keeps_newer_ready() {
            let probe_manager = manager_with(
                sync_executor(|_req| Ok(openai_response("[]"))),
                fast_limits(),
            );
            let probe = probe_manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            let probe_done =
                wait_terminal(&probe_manager, &probe.job_id, Duration::from_secs(3)).await;
            let artifact_size = probe_done.result_bytes.unwrap();
            assert!(artifact_size > 0);

            let limits = AiJobLimits {
                max_total_artifact_bytes: artifact_size,
                ..fast_limits()
            };
            let manager = manager_with(
                sync_executor(|_req| Ok(openai_response("[]"))),
                limits,
            );
            let first = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            let first_done =
                wait_terminal(&manager, &first.job_id, Duration::from_secs(3)).await;
            assert_eq!(first_done.status, AiJobStatus::Done);
            assert!(first_done.result_available);
            let second = manager
                .create_review_job(review_input(&sample_srt(1), 20, 3), test_config())
                .unwrap();
            let second_done =
                wait_terminal(&manager, &second.job_id, Duration::from_secs(3)).await;
            assert_eq!(second_done.status, AiJobStatus::Done);

            let older = manager.get_job(&first.job_id).unwrap();
            assert_eq!(older.status, AiJobStatus::Done);
            assert!(!older.result_available);
            assert!(older.result_expired);
            assert_eq!(older.result_bytes, Some(0));
            assert!(matches!(
                manager.get_job_result(&first.job_id),
                AiJobResultLookup::Expired(_)
            ));
            let newer = manager.get_job(&second.job_id).unwrap();
            assert_eq!(newer.status, AiJobStatus::Done);
            assert!(newer.result_available);
            assert!(!newer.result_expired);
            assert_eq!(newer.result_bytes, Some(artifact_size));
            assert!(matches!(
                manager.get_job_result(&second.job_id),
                AiJobResultLookup::Ready(_)
            ));
            let total_retained = older.result_bytes.unwrap_or(0) + newer.result_bytes.unwrap_or(0);
            assert!(total_retained <= artifact_size);
        }
    }

    mod idempotency {
        use super::*;

        #[tokio::test]
        async fn same_key_across_review_and_translate_does_not_collide() {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_clone = Arc::clone(&calls);
            let executor = sync_executor(move |req| {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                if !translation_targets(&req).is_empty() {
                    Ok(openai_response(&translate_all_from_request(&req)))
                } else {
                    Ok(openai_response("[]"))
                }
            });
            let manager = manager_with(executor, fast_limits());
            let mut review_input = review_input(&sample_srt(1), 20, 3);
            review_input.idempotency_key = Some("same-key".to_string());
            let mut translate_input = translate_input(&sample_srt(1), 20, 3);
            translate_input.idempotency_key = Some("same-key".to_string());
            let review = manager
                .create_review_job(review_input, test_config())
                .unwrap();
            let translate = manager
                .create_translate_job(translate_input, test_config(), None, None)
                .unwrap();
            assert_ne!(review.job_id, translate.job_id);
            assert_eq!(review.kind, AiJobKind::AiReview);
            assert_eq!(translate.kind, AiJobKind::AiTranslate);
            let review_done =
                wait_terminal(&manager, &review.job_id, Duration::from_secs(3)).await;
            assert_eq!(review_done.status, AiJobStatus::Done);
            let translate_done =
                wait_terminal(&manager, &translate.job_id, Duration::from_secs(3)).await;
            assert_eq!(translate_done.status, AiJobStatus::Done);
            assert_eq!(calls.load(Ordering::SeqCst), 2);
        }

        #[tokio::test]
        async fn same_kind_same_key_dedupes_and_modified_srt_conflicts() {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_clone = Arc::clone(&calls);
            let executor = sync_executor(move |_req| {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                Ok(openai_response("[]"))
            });
            let manager = manager_with(executor, fast_limits());
            let mut input = review_input(&sample_srt(2), 20, 3);
            input.idempotency_key = Some("dedupe-key".to_string());
            let first = manager
                .create_review_job(input.clone(), test_config())
                .unwrap();
            let duplicate = manager
                .create_review_job(input.clone(), test_config())
                .unwrap();
            assert_eq!(first.job_id, duplicate.job_id);
            let done = wait_terminal(&manager, &first.job_id, Duration::from_secs(3)).await;
            assert_eq!(done.status, AiJobStatus::Done);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            let again = manager
                .create_review_job(input.clone(), test_config())
                .unwrap();
            assert_eq!(again.job_id, first.job_id);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            let mut changed = input;
            changed.srt = sample_srt(3);
            assert_eq!(
                manager
                    .create_review_job(changed, test_config())
                    .unwrap_err(),
                AiJobError::IdempotencyConflict
            );
        }
    }

    mod review_retry_and_split {
        use super::*;

        #[tokio::test]
        async fn review_413_halves_and_succeeds_with_accurate_progress() {
            let batch_sizes = Arc::new(StdMutex::new(Vec::new()));
            let batch_sizes_clone = Arc::clone(&batch_sizes);
            let executor = sync_executor(move |req| {
                let count = review_request_cue_count(&req);
                batch_sizes_clone
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(count);
                if count >= 2 {
                    Ok(http_response(
                        413,
                        "raw payload sk-secret-key-should-never-leak",
                    ))
                } else {
                    Ok(openai_response(&review_suggestions_for_request(&req)))
                }
            });
            let manager = manager_with(executor, fast_limits());
            let job = manager
                .create_review_job(review_input(&sample_srt(2), 2, 1), test_config())
                .unwrap();
            let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
            assert_eq!(snapshot.status, AiJobStatus::Done);
            assert_eq!(snapshot.completed_items, 2);
            assert_eq!(snapshot.failed_items, 0);
            assert_eq!(snapshot.progress_percent, 100);
            let sizes = batch_sizes
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            assert_eq!(sizes, vec![2, 1, 1]);
            match manager.get_job_result(&job.job_id) {
                AiJobResultLookup::Ready(payload) => match payload.result {
                    AiJobResultData::Review(result) => {
                        assert_eq!(result.failed_batches, 0);
                        assert_eq!(result.suggestions.len(), 2);
                        assert_eq!(result.applied_count, 2);
                        assert!(result.reviewed_srt.contains("Fixed Line 1"));
                        assert!(result.reviewed_srt.contains("Fixed Line 2"));
                    }
                    _ => panic!("应当返回审阅结果"),
                },
                other => panic!("应当可读取结果：{other:?}"),
            }
        }

        #[tokio::test]
        async fn review_protocol_error_retries_bounded_then_halves() {
            let batch_sizes = Arc::new(StdMutex::new(Vec::new()));
            let batch_sizes_clone = Arc::clone(&batch_sizes);
            let executor = sync_executor(move |req| {
                let count = review_request_cue_count(&req);
                batch_sizes_clone
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(count);
                if count >= 2 {
                    Ok(openai_response("not valid review json raw sk-secret"))
                } else {
                    Ok(openai_response(&review_suggestions_for_request(&req)))
                }
            });
            let manager = manager_with(executor, fast_limits());
            let job = manager
                .create_review_job(review_input(&sample_srt(2), 2, 1), test_config())
                .unwrap();
            let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
            assert_eq!(snapshot.status, AiJobStatus::Done);
            assert_eq!(snapshot.completed_items, 2);
            assert_eq!(snapshot.failed_items, 0);
            let sizes = batch_sizes
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            assert_eq!(sizes, vec![2, 2, 2, 1, 1]);
            match manager.get_job_result(&job.job_id) {
                AiJobResultLookup::Ready(payload) => match payload.result {
                    AiJobResultData::Review(result) => {
                        assert_eq!(result.failed_batches, 0);
                        assert_eq!(result.suggestions.len(), 2);
                        assert_eq!(result.applied_count, 2);
                    }
                    _ => panic!("应当返回审阅结果"),
                },
                other => panic!("应当可读取结果：{other:?}"),
            }
        }

        #[tokio::test]
        async fn review_response_too_large_splits_to_single_cues_with_global_positions() {
            let batch_sizes = Arc::new(StdMutex::new(Vec::new()));
            let batch_sizes_clone = Arc::clone(&batch_sizes);
            let executor = sync_executor(move |req| {
                let count = review_request_cue_count(&req);
                batch_sizes_clone
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(count);
                let content = user_content(&req);
                if count >= 2 || content.contains("Line 2") {
                    Err(LlmError::new(
                        502,
                        "RESPONSE_TOO_LARGE",
                        "response too large sk-secret",
                    ))
                } else {
                    Ok(openai_response(&review_suggestions_for_request(&req)))
                }
            });
            let manager = manager_with(executor, fast_limits());
            let job = manager
                .create_review_job(review_input(&sample_srt(3), 3, 1), test_config())
                .unwrap();
            let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
            assert_eq!(snapshot.status, AiJobStatus::PartialDone);
            assert_eq!(snapshot.completed_items, 3);
            assert_eq!(snapshot.failed_items, 1);
            assert_eq!(snapshot.error_code.as_deref(), Some("response_too_large"));
            let sizes = batch_sizes
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            assert_eq!(sizes, vec![3, 2, 1, 1, 1]);
            match manager.get_job_result(&job.job_id) {
                AiJobResultLookup::Ready(payload) => match payload.result {
                    AiJobResultData::Review(result) => {
                        assert_eq!(result.failed_batches, 1);
                        assert_eq!(result.suggestions.len(), 2);
                        assert_eq!(result.suggestions[0].cue_position, 0);
                        assert_eq!(result.suggestions[1].cue_position, 2);
                        assert_eq!(result.applied_count, 2);
                        assert!(result.reviewed_srt.contains("Fixed Line 1"));
                        assert!(result.reviewed_srt.contains("Line 2"));
                        assert!(!result.reviewed_srt.contains("Fixed Line 2"));
                        assert!(result.reviewed_srt.contains("Fixed Line 3"));
                    }
                    _ => panic!("应当返回审阅结果"),
                },
                other => panic!("应当可读取结果：{other:?}"),
            }
        }

        #[tokio::test]
        async fn review_504_and_transient_5xx_backoff_releases_permit_stops_on_cancel_and_splits_504_after_retries() {
            for status in [504u16, 503u16] {
                // Part 1: During backoff, another job can acquire the sole HTTP permit,
                // and cancelling during backoff stops any further retry calls.
                let job1_calls = Arc::new(AtomicUsize::new(0));
                let job2_calls = Arc::new(AtomicUsize::new(0));
                let job1_first_call = Arc::new(Notify::new());
                let executor = sync_executor({
                    let job1_calls = Arc::clone(&job1_calls);
                    let job2_calls = Arc::clone(&job2_calls);
                    let job1_first_call = Arc::clone(&job1_first_call);
                    move |req| {
                        let count = review_request_cue_count(&req);
                        if count >= 2 {
                            job1_calls.fetch_add(1, Ordering::SeqCst);
                            job1_first_call.notify_one();
                            Ok(http_response(status, "raw upstream sk-secret"))
                        } else {
                            job2_calls.fetch_add(1, Ordering::SeqCst);
                            Ok(openai_response(&review_suggestions_for_request(&req)))
                        }
                    }
                });
                let limits = AiJobLimits {
                    max_concurrent_jobs: 2,
                    max_global_http_concurrency: 1,
                    backoff_base_ms: 5_000,
                    ..fast_limits()
                };
                let manager = manager_with(executor, limits);
                let job1 = manager
                    .create_review_job(review_input(&sample_srt(2), 2, 1), test_config())
                    .unwrap();
                tokio::time::timeout(Duration::from_secs(2), job1_first_call.notified())
                    .await
                    .expect("job1 应触发首次请求");
                let job2 = manager
                    .create_review_job(review_input(&sample_srt(1), 1, 1), test_config())
                    .unwrap();
                let job2_done = wait_terminal(&manager, &job2.job_id, Duration::from_secs(2)).await;
                assert_eq!(job2_done.status, AiJobStatus::Done);
                assert_eq!(job2_calls.load(Ordering::SeqCst), 1);
                assert_eq!(job1_calls.load(Ordering::SeqCst), 1);

                match manager.cancel_job(&job1.job_id) {
                    AiCancelResult::Cancelling(snapshot) => {
                        assert_eq!(snapshot.status, AiJobStatus::Cancelling)
                    }
                    other => panic!("退避中的任务应进入取消中：{other:?}"),
                }
                let job1_done = wait_terminal(&manager, &job1.job_id, Duration::from_secs(1)).await;
                assert_eq!(job1_done.status, AiJobStatus::Cancelled);
                tokio::time::sleep(Duration::from_millis(20)).await;
                assert_eq!(job1_calls.load(Ordering::SeqCst), 1);

                // Part 2: Uncancelled retry exhaustion: 504 splits only after retries; 5xx fails without splitting.
                let batch_sizes = Arc::new(StdMutex::new(Vec::new()));
                let batch_sizes_clone = Arc::clone(&batch_sizes);
                let executor = sync_executor(move |req| {
                    let count = review_request_cue_count(&req);
                    batch_sizes_clone
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push(count);
                    if count >= 2 {
                        Ok(http_response(status, "raw upstream sk-secret"))
                    } else {
                        Ok(openai_response(&review_suggestions_for_request(&req)))
                    }
                });
                let limits = AiJobLimits {
                    max_concurrent_jobs: 1,
                    max_global_http_concurrency: 1,
                    ..fast_limits()
                };
                let manager = manager_with(executor, limits);
                let job = manager
                    .create_review_job(review_input(&sample_srt(2), 2, 1), test_config())
                    .unwrap();
                let snapshot = wait_terminal(&manager, &job.job_id, Duration::from_secs(3)).await;
                let sizes = batch_sizes
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                if status == 504 {
                    assert_eq!(snapshot.status, AiJobStatus::Done);
                    assert_eq!(sizes, vec![2, 2, 2, 1, 1]);
                } else {
                    assert_eq!(snapshot.status, AiJobStatus::Failed);
                    assert_eq!(
                        snapshot.error_code.as_deref(),
                        Some("transient_rate_or_5xx")
                    );
                    assert_eq!(sizes, vec![2, 2, 2]);
                }
            }
        }
    }
}
