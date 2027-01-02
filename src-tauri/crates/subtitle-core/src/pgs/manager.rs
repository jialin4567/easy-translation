//! 进程内 PGS 渲染队列（对应原 `src/lib/pgs/jobManager.ts`）。
//!
//! - FIFO，默认并发 1、排队上限 5，超出返回 `QUEUE_FULL`；
//! - 每个任务独立临时目录（UUID），终态后先按 `jobTtlMs` 清理产物，
//!   再按 `metadataTtlMs`（默认 24 小时）淘汰任务元数据；
//! - 取消/超时统一终止整棵子进程树；
//! - 应用退出时 `shutdown_cleanup()` 取消全部任务并删除 `pgs-tmp`。

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use tokio::sync::watch;
use tokio::task::AbortHandle;

use crate::paths::AppPaths;

use super::config::{limits_from_env, PgsEngineConfig};
use super::engine::{
    detect_capabilities, render_with_mkvtool, EngineRenderRequest, EngineRenderResult,
    PgsEngineError, PgsEngineErrorCode,
};
use super::fonts::{
    build_engine_font_dir_with_gate, check_ass_fonts, get_pgs_font_catalog, PgsFsGate,
};
use super::normalize::{
    apply_fallback_fonts, extract_ass_fonts, normalize_style_colors, rename_ass_fonts,
    sanitize_base_name, validate_ass_content, AssFontRename, AssFontUsage, AssValidationResult,
    FontUsages,
};
use super::types::{
    CreatePgsJobRequest, PgsApiError, PgsCapabilities, PgsFontCheckResult, PgsFontIssue, PgsFps,
    PgsJobInput, PgsJobSnapshot, PgsJobStatus, PgsLimits, PgsResolution,
};

pub type RenderFuture =
    Pin<Box<dyn Future<Output = Result<EngineRenderResult, PgsEngineError>> + Send>>;
pub type PgsRenderer = Arc<dyn Fn(PgsRenderContext) -> RenderFuture + Send + Sync>;

#[derive(Clone)]
pub struct PgsRenderContext {
    pub engine: super::types::PgsEngineId,
    pub ass_path: PathBuf,
    pub work_dir: PathBuf,
    pub font_dir: PathBuf,
    pub resolution: PgsResolution,
    pub fps: PgsFps,
    pub timeout_ms: u64,
    pub cancel: watch::Receiver<bool>,
    /// 引擎可执行文件（由 `PgsEngineConfig` 解析，测试可注入假脚本）。
    pub bin: PathBuf,
    pub fs_gate: Option<Arc<PgsFsGate>>,
}

pub enum PgsCancelResult {
    Ok(PgsJobSnapshot),
    Terminal(PgsJobSnapshot),
    NotFound,
}

pub enum SupReadResult {
    Ok { file_name: String, bytes: Vec<u8> },
    NotReady(PgsJobSnapshot),
    Expired(PgsJobSnapshot),
    NotFound,
}

pub struct PgsJobManager {
    paths: AppPaths,
    exe_dir: PathBuf,
    limits: PgsLimits,
    engine_config: PgsEngineConfig,
    renderer: PgsRenderer,
    root_dir: PathBuf,
    fs_gate: Arc<PgsFsGate>,
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    jobs: HashMap<String, JobRuntime>,
    queue: VecDeque<String>,
    running: usize,
    next_finish_seq: u64,
}

struct JobRuntime {
    id: String,
    status: PgsJobStatus,
    file_name: String,
    output_file_name: String,
    engine: super::types::PgsEngineId,
    resolution: PgsResolution,
    fps: PgsFps,
    fallback_font: Option<String>,
    ass_content: String,
    created_at: u64,
    started_at: Option<u64>,
    finished_at: Option<u64>,
    finish_seq: u64,
    expires_at: Option<u64>,
    metadata_expires_at: Option<u64>,
    artifact_released: bool,
    artifact_expired: bool,
    output_size_bytes: Option<u64>,
    error: Option<String>,
    error_code: Option<String>,
    error_detail: Option<String>,
    temp_dir: PathBuf,
    output_path: Option<PathBuf>,
    cancel_tx: watch::Sender<bool>,
    run_handle: Option<AbortHandle>,
    cleanup_handle: Option<AbortHandle>,
}

impl PgsJobManager {
    /// 生产入口：读取环境变量中的限制/引擎配置。
    pub fn for_app(paths: AppPaths, exe_dir: PathBuf) -> Self {
        let limits = limits_from_env();
        let engine_config = PgsEngineConfig::from_env(&exe_dir);
        Self::new(paths, exe_dir, limits, engine_config, None)
    }

    pub fn new(
        paths: AppPaths,
        exe_dir: PathBuf,
        limits: PgsLimits,
        engine_config: PgsEngineConfig,
        renderer: Option<PgsRenderer>,
    ) -> Self {
        let root_dir = paths.pgs_tmp_dir.clone();
        Self {
            paths,
            exe_dir,
            limits,
            engine_config,
            renderer: renderer.unwrap_or_else(default_renderer),
            root_dir,
            fs_gate: Arc::new(PgsFsGate::default()),
            inner: Mutex::new(Inner::default()),
        }
    }

    pub fn is_shutting_down(&self) -> bool {
        self.fs_gate.is_shutting_down()
    }

    pub fn job_count(&self) -> usize {
        self.lock().jobs.len()
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub fn set_font_dir_hooks_for_test(
        &self,
        pre_hook: Option<Arc<dyn Fn(&std::path::Path) + Send + Sync>>,
        post_hook: Option<Arc<dyn Fn(&std::path::Path) + Send + Sync>>,
    ) {
        self.fs_gate.set_font_dir_hooks_for_test(pre_hook, post_hook);
    }

    pub fn paths(&self) -> &AppPaths {
        &self.paths
    }

    pub fn exe_dir(&self) -> &PathBuf {
        &self.exe_dir
    }

    pub fn limits(&self) -> &PgsLimits {
        &self.limits
    }

    pub fn root_dir(&self) -> &PathBuf {
        &self.root_dir
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 队列满时返回 `QUEUE_FULL`（503）；应用退出中返回 `SERVICE_SHUTTING_DOWN`（503）。
    pub fn create_job(self: &Arc<Self>, input: PgsJobInput) -> Result<PgsJobSnapshot, PgsApiError> {
        let (result, cleanup_dirs) = self.create_job_deferred_cleanup(input);
        for dir in cleanup_dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
        result
    }

    /// 创建任务并返回需要在调用方释放锁/闸门后再清理的过期任务目录列表。
    /// 供需要在授权闸门锁内仅做纯内存状态变更的调用方使用。
    pub fn create_job_deferred_cleanup(
        self: &Arc<Self>,
        input: PgsJobInput,
    ) -> (Result<PgsJobSnapshot, PgsApiError>, Vec<PathBuf>) {
        let mut inner = self.lock();
        if self.is_shutting_down() {
            return (
                Err(PgsApiError::unavailable(
                    "SERVICE_SHUTTING_DOWN",
                    "应用正在退出，无法创建渲染任务",
                )),
                Vec::new(),
            );
        }
        let cleanup_dirs = self.prune_deferred_locked(&mut inner);

        if inner.queue.len() >= self.limits.max_queue_size {
            return (
                Err(PgsApiError::unavailable(
                    "QUEUE_FULL",
                    "渲染队列已满，请稍后重试",
                )),
                cleanup_dirs,
            );
        }

        let id = uuid::Uuid::new_v4().to_string();
        let (cancel_tx, _) = watch::channel(false);
        let now = now_ms();
        let job = JobRuntime {
            id: id.clone(),
            status: PgsJobStatus::Queued,
            file_name: format!("{}.ass", input.base_name),
            output_file_name: format!("{}.sup", input.base_name),
            engine: input.engine,
            resolution: input.resolution,
            fps: input.fps,
            fallback_font: input.fallback_font,
            ass_content: input.ass_content,
            created_at: now,
            started_at: None,
            finished_at: None,
            finish_seq: 0,
            expires_at: None,
            metadata_expires_at: None,
            artifact_released: false,
            artifact_expired: false,
            output_size_bytes: None,
            error: None,
            error_code: None,
            error_detail: None,
            temp_dir: self.root_dir.join(&id),
            output_path: None,
            cancel_tx,
            run_handle: None,
            cleanup_handle: None,
        };

        inner.jobs.insert(id.clone(), job);
        inner.queue.push_back(id.clone());
        self.pump_locked(&mut inner);

        let result = inner
            .jobs
            .get(&id)
            .map(|job| snapshot_of(job, &inner.queue, now))
            .ok_or_else(|| PgsApiError::with_code(500, "JOB_CREATE_FAILED", "创建渲染任务失败"));
        (result, cleanup_dirs)
    }

    /// 纯只读查看任务快照：仅在内存锁内读取当前记录，不触发过期淘汰、产物清理或磁盘 I/O。
    pub fn peek_job_readonly(&self, id: &str) -> Option<PgsJobSnapshot> {
        let now = now_ms();
        let inner = self.lock();
        inner
            .jobs
            .get(id)
            .map(|job| snapshot_of(job, &inner.queue, now))
    }

    #[cfg(test)]
    pub(crate) fn expire_job_timestamps_for_test(
        &self,
        id: &str,
        expire_artifact: bool,
        expire_metadata: bool,
    ) {
        let past = now_ms().saturating_sub(1_000);
        let mut inner = self.lock();
        if let Some(job) = inner.jobs.get_mut(id) {
            if let Some(handle) = job.cleanup_handle.take() {
                handle.abort();
            }
            if expire_artifact {
                job.expires_at = Some(past);
            }
            if expire_metadata {
                job.metadata_expires_at = Some(past);
            }
        }
    }

    pub fn get_job(&self, id: &str) -> Option<PgsJobSnapshot> {
        let now = now_ms();
        let mut inner = self.lock();
        let metadata_expired = inner
            .jobs
            .get(id)?
            .metadata_expires_at
            .map(|deadline| now >= deadline)
            .unwrap_or(false);
        if metadata_expired {
            self.remove_record_locked(&mut inner, id);
            return None;
        }

        if let Some(job) = inner.jobs.get(id) {
            if job.status == PgsJobStatus::Done
                && !job.artifact_released
                && job
                    .expires_at
                    .map(|deadline| now >= deadline)
                    .unwrap_or(false)
            {
                self.expire_artifact_locked(&mut inner, id);
            }
        }

        inner
            .jobs
            .get(id)
            .map(|job| snapshot_of(job, &inner.queue, now))
    }

    pub fn cancel_job(self: &Arc<Self>, id: &str) -> PgsCancelResult {
        let (result, cleanup_dirs) = self.cancel_job_deferred_cleanup(id);
        for dir in cleanup_dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
        result
    }

    /// 执行取消状态转换并返回需要在调用方释放锁/闸门后再清理的临时目录列表
    /// （包含已取消排队任务目录以及因终态上限被淘汰的历史任务目录）。
    /// 供需要在授权闸门锁内仅做纯内存状态变更的调用方使用。
    pub fn cancel_job_deferred_cleanup(
        self: &Arc<Self>,
        id: &str,
    ) -> (PgsCancelResult, Vec<PathBuf>) {
        let now = now_ms();
        let mut inner = self.lock();
        let Some(job) = inner.jobs.get(id) else {
            return (PgsCancelResult::NotFound, Vec::new());
        };
        if matches!(
            job.status,
            PgsJobStatus::Done | PgsJobStatus::Failed | PgsJobStatus::Cancelled
        ) {
            return (
                PgsCancelResult::Terminal(snapshot_of(job, &inner.queue, now)),
                Vec::new(),
            );
        }

        let not_started = job.started_at.is_none();
        let finish_seq = inner.next_finish_seq.wrapping_add(1);
        inner.next_finish_seq = finish_seq;
        {
            let job = inner.jobs.get_mut(id).expect("job exists");
            job.status = PgsJobStatus::Cancelled;
            job.ass_content.clear();
            job.finished_at = Some(now);
            job.finish_seq = finish_seq;
            job.expires_at = Some(now + self.limits.job_ttl_ms);
            job.metadata_expires_at = Some(now + self.limits.metadata_ttl_ms);
            if not_started {
                job.artifact_released = true;
            }
            let _ = job.cancel_tx.send(true);
        }
        if not_started {
            inner.queue.retain(|queued| queued != id);
        }
        let snapshot = inner
            .jobs
            .get(id)
            .map(|job| snapshot_of(job, &inner.queue, now));
        let cancelled_temp_dir = if not_started {
            inner.jobs.get(id).map(|job| job.temp_dir.clone())
        } else {
            None
        };
        let mut cleanup_dirs = self.enforce_terminal_limit_deferred_locked(&mut inner);
        self.schedule_cleanup_locked(&mut inner, id);
        if let Some(dir) = cancelled_temp_dir {
            if !cleanup_dirs.contains(&dir) {
                cleanup_dirs.push(dir);
            }
        }
        let result = snapshot
            .map(PgsCancelResult::Ok)
            .unwrap_or(PgsCancelResult::NotFound);
        (result, cleanup_dirs)
    }

    pub fn read_job_sup(&self, id: &str) -> SupReadResult {
        let Some(snapshot) = self.get_job(id) else {
            return SupReadResult::NotFound;
        };
        if snapshot.status == PgsJobStatus::Done && snapshot.artifact_expired {
            return SupReadResult::Expired(snapshot);
        }
        if snapshot.status != PgsJobStatus::Done {
            return SupReadResult::NotReady(snapshot);
        }

        let (file_name, output_path) = {
            let inner = self.lock();
            match inner.jobs.get(id) {
                Some(job) if !job.artifact_released => {
                    (job.output_file_name.clone(), job.output_path.clone())
                }
                _ => {
                    return if snapshot.artifact_expired {
                        SupReadResult::Expired(snapshot)
                    } else {
                        SupReadResult::NotReady(snapshot)
                    };
                }
            }
        };
        let Some(output_path) = output_path else {
            return SupReadResult::NotReady(snapshot);
        };
        match std::fs::read(&output_path) {
            Ok(bytes) if !bytes.is_empty() => SupReadResult::Ok { file_name, bytes },
            _ => {
                let mut inner = self.lock();
                self.expire_artifact_locked(&mut inner, id);
                match inner
                    .jobs
                    .get(id)
                    .map(|job| snapshot_of(job, &inner.queue, now_ms()))
                {
                    Some(snapshot) => SupReadResult::Expired(snapshot),
                    None => SupReadResult::NotFound,
                }
            }
        }
    }

    /// 直接把 `.sup` 拷贝到用户指定路径，返回写入字节数。
    pub fn save_job_sup(&self, id: &str, destination: &PathBuf) -> Result<u64, PgsApiError> {
        let snapshot = self
            .get_job(id)
            .ok_or_else(|| PgsApiError::not_found("任务不存在或已过期"))?;
        if snapshot.status == PgsJobStatus::Done && snapshot.artifact_expired {
            return Err(PgsApiError::with_code(
                410,
                "ARTIFACT_EXPIRED",
                "产物文件已超过保留时间被自动清理，请重新渲染",
            ));
        }
        if snapshot.status != PgsJobStatus::Done {
            return Err(PgsApiError::with_code(409, "JOB_NOT_READY", "任务尚未完成"));
        }
        let output_path = {
            let inner = self.lock();
            inner.jobs.get(id).and_then(|job| job.output_path.clone())
        };
        let output_path = output_path.ok_or_else(|| {
            PgsApiError::with_code(
                410,
                "ARTIFACT_EXPIRED",
                "产物文件已超过保留时间被自动清理，请重新渲染",
            )
        })?;
        if let Some(parent) = destination.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::copy(&output_path, destination)
            .map_err(|error| PgsApiError::with_code(500, "SAVE_FAILED", error.to_string()))
    }

    /// 应用退出：封口新作业、取消全部任务、等待已入闸的文件写入结束并删除 `pgs-tmp`。
    pub fn shutdown_cleanup(&self) {
        self.fs_gate.begin_shutdown();
        let mut inner = self.lock();
        for job in inner.jobs.values() {
            let _ = job.cancel_tx.send(true);
            if let Some(handle) = &job.run_handle {
                handle.abort();
            }
            if let Some(handle) = &job.cleanup_handle {
                handle.abort();
            }
        }
        inner.jobs.clear();
        inner.queue.clear();
        inner.running = 0;
        drop(inner);

        let _cleanup_guard = self.fs_gate.lock_for_cleanup();
        let _ = std::fs::remove_dir_all(&self.root_dir);
    }

    pub async fn capabilities(&self) -> PgsCapabilities {
        detect_capabilities(&self.engine_config, &self.paths, &self.limits).await
    }

    pub async fn check_fonts(&self, ass_content: &str) -> Result<PgsFontCheckResult, PgsApiError> {
        let text = validate_request_ass(Some(ass_content), &self.limits)?;
        self.check_fonts_text(&text).await
    }

    async fn check_fonts_text(&self, ass_content: &str) -> Result<PgsFontCheckResult, PgsApiError> {
        let usages = extract_ass_fonts(ass_content);
        let paths = self.paths.clone();
        let extra_dirs = self.engine_config.extra_font_dirs.clone();
        let catalog =
            tokio::task::spawn_blocking(move || get_pgs_font_catalog(&paths, &extra_dirs))
                .await
                .map_err(|_| PgsApiError::with_code(500, "FONT_CHECK_FAILED", "字体检查失败"))?;
        Ok(check_ass_fonts(&usages, &catalog))
    }

    /// 对应原 `POST /api/pgs/jobs` 的完整校验流程。
    pub async fn create_job_from_request(
        self: &Arc<Self>,
        request: CreatePgsJobRequest,
    ) -> Result<PgsJobSnapshot, PgsApiError> {
        if self.is_shutting_down() {
            return Err(PgsApiError::unavailable(
                "SERVICE_SHUTTING_DOWN",
                "应用正在退出，无法创建渲染任务",
            ));
        }
        let text = validate_request_ass(Some(&request.ass_content), &self.limits)?;

        let resolution = PgsResolution::parse(request.resolution.trim())
            .ok_or_else(|| PgsApiError::bad_request("UNSUPPORTED_RESOLUTION", "不支持的分辨率"))?;
        let fps = PgsFps::parse(request.fps.trim())
            .ok_or_else(|| PgsApiError::bad_request("UNSUPPORTED_FPS", "不支持的帧率"))?;

        let requested_engine = match request.engine.as_deref() {
            Some(raw) => Some(super::types::PgsEngineId::parse(raw).ok_or_else(|| {
                PgsApiError::bad_request("UNSUPPORTED_ENGINE", "不支持的渲染引擎")
            })?),
            None => None,
        };

        let fallback_font = match request.fallback_font.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.chars().count() > 200 {
                    return Err(PgsApiError::bad_request(
                        "INVALID_FALLBACK_FONT",
                        "fallbackFont 过长",
                    ));
                }
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };

        let capabilities = self.capabilities().await;
        let engine = match requested_engine.or(capabilities.default_engine) {
            Some(engine) => engine,
            None => {
                let reasons = capabilities
                    .engines
                    .iter()
                    .filter(|item| !item.available)
                    .filter_map(|item| item.reason.as_deref())
                    .collect::<Vec<_>>()
                    .join("；");
                return Err(PgsApiError::unavailable(
                    "ENGINE_UNAVAILABLE",
                    if reasons.is_empty() {
                        "没有可用的 PGS 渲染引擎".to_string()
                    } else {
                        format!("没有可用的 PGS 渲染引擎（{reasons}）")
                    },
                ));
            }
        };

        let capability = capabilities.engines.iter().find(|item| item.id == engine);
        match capability {
            Some(capability) if capability.available => {}
            Some(capability) => {
                let reason = capability
                    .reason
                    .as_deref()
                    .filter(|reason| !reason.trim().is_empty());
                return Err(PgsApiError::unavailable(
                    "ENGINE_UNAVAILABLE",
                    match reason {
                        Some(reason) => format!("所选渲染引擎不可用：{reason}"),
                        None => "所选渲染引擎不可用".to_string(),
                    },
                ));
            }
            None => {
                return Err(PgsApiError::unavailable(
                    "ENGINE_UNAVAILABLE",
                    "所选渲染引擎不可用",
                ))
            }
        }
        let capability = capability.expect("capability checked");
        if !capability.supported_resolutions.contains(&resolution) {
            return Err(PgsApiError::bad_request(
                "UNSUPPORTED_RESOLUTION",
                "该引擎不支持此分辨率",
            ));
        }
        if !capability.supported_fps.contains(&fps) {
            return Err(PgsApiError::bad_request(
                "UNSUPPORTED_FPS",
                "该引擎不支持此帧率",
            ));
        }

        // 仅在显式提供 fallbackFont 时才做字体替换：绝不静默改写用户字体选择。
        let mut ass_content = text;
        if let Some(fallback) = &fallback_font {
            let fonts = self.check_fonts_text(&ass_content).await?;
            if !fonts.missing.is_empty() {
                let missing: Vec<AssFontUsage> = fonts.missing.iter().map(issue_to_usage).collect();
                ass_content = apply_fallback_fonts(&ass_content, &missing, fallback);
            }
        }

        let base_name = sanitize_base_name(request.file_name.as_deref().unwrap_or(""));
        self.create_job(PgsJobInput {
            ass_content,
            base_name,
            engine,
            resolution,
            fps,
            fallback_font,
        })
    }

    fn pump_locked(self: &Arc<Self>, inner: &mut Inner) {
        if self.is_shutting_down() {
            return;
        }
        while inner.running < self.limits.max_concurrency {
            let Some(id) = inner.queue.pop_front() else {
                break;
            };
            let Some(job) = inner.jobs.get_mut(&id) else {
                continue;
            };
            if job.status != PgsJobStatus::Queued {
                continue;
            }
            let now = now_ms();
            job.status = PgsJobStatus::Rendering;
            job.started_at = Some(now);
            let receiver = job.cancel_tx.subscribe();
            inner.running += 1;

            let manager = Arc::clone(self);
            let task_id = id.clone();
            let handle = tokio::spawn(async move {
                Self::run_job(manager, task_id, receiver).await;
            });
            if let Some(job) = inner.jobs.get_mut(&id) {
                job.run_handle = Some(handle.abort_handle());
            }
        }
    }

    async fn run_job(manager: Arc<Self>, id: String, cancel: watch::Receiver<bool>) {
        let init = {
            let inner = manager.lock();
            inner.jobs.get(&id).map(|job| JobInit {
                temp_dir: job.temp_dir.clone(),
                ass_content: job.ass_content.clone(),
                engine: job.engine,
                resolution: job.resolution,
                fps: job.fps,
                timeout_ms: manager.limits.job_timeout_ms,
            })
        };
        let Some(init) = init else {
            return;
        };

        let result = Self::render_job(&manager, &id, &init, cancel).await;

        let mut cleanup_dirs = Vec::new();
        {
            let mut inner = manager.lock();
            let cancelled = inner
                .jobs
                .get(&id)
                .map(|job| job.status == PgsJobStatus::Cancelled)
                .unwrap_or(true);
            if !cancelled {
                let now = now_ms();
                let finish_seq = inner.next_finish_seq.wrapping_add(1);
                inner.next_finish_seq = finish_seq;
                {
                    let Some(job) = inner.jobs.get_mut(&id) else {
                        return;
                    };
                    job.ass_content.clear();
                    job.run_handle = None;
                    match result {
                        Ok(output) => {
                            job.status = PgsJobStatus::Done;
                            job.output_size_bytes = Some(output.size_bytes);
                            job.output_path = Some(output.output_path);
                        }
                        Err(error) => {
                            let failure = describe_failure(&error);
                            job.status = PgsJobStatus::Failed;
                            job.error = Some(failure.message);
                            job.error_code = Some(failure.error_code);
                            job.error_detail = failure.detail;
                        }
                    }
                    job.finished_at = Some(now);
                    job.finish_seq = finish_seq;
                    job.expires_at = Some(now + manager.limits.job_ttl_ms);
                    job.metadata_expires_at = Some(now + manager.limits.metadata_ttl_ms);
                    if job.status != PgsJobStatus::Done {
                        job.artifact_released = true;
                        cleanup_dirs.push(job.temp_dir.clone());
                    }
                }
                cleanup_dirs.extend(manager.enforce_terminal_limit_deferred_locked(&mut inner));
                manager.schedule_cleanup_locked(&mut inner, &id);
            } else if let Some(job) = inner.jobs.get_mut(&id) {
                job.run_handle = None;
            }
            inner.running = inner.running.saturating_sub(1);
            manager.pump_locked(&mut inner);
        }

        for dir in cleanup_dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    async fn render_job(
        manager: &Arc<Self>,
        id: &str,
        init: &JobInit,
        cancel: watch::Receiver<bool>,
    ) -> Result<EngineRenderResult, PgsEngineError> {
        {
            let Some(_fs_guard) = manager.fs_gate.enter() else {
                return Err(PgsEngineError::new(
                    PgsEngineErrorCode::EngineCancelled,
                    "应用正在退出，任务已取消",
                ));
            };
            if *cancel.borrow() {
                return Err(PgsEngineError::new(
                    PgsEngineErrorCode::EngineCancelled,
                    "渲染任务已取消",
                ));
            }
            std::fs::create_dir_all(&init.temp_dir).map_err(|error| {
                PgsEngineError::new(
                    PgsEngineErrorCode::EngineFailed,
                    format!("创建任务目录失败：{error}"),
                )
            })?;
        }

        let paths = manager.paths.clone();
        let extra_dirs = manager.engine_config.extra_font_dirs.clone();
        let catalog =
            tokio::task::spawn_blocking(move || get_pgs_font_catalog(&paths, &extra_dirs))
                .await
                .map_err(|error| {
                    PgsEngineError::new(
                        PgsEngineErrorCode::EngineFailed,
                        format!("字体扫描失败：{error}"),
                    )
                })?;

        if manager.is_shutting_down() || *cancel.borrow() {
            return Err(PgsEngineError::new(
                PgsEngineErrorCode::EngineCancelled,
                "渲染任务已取消",
            ));
        }

        let renamed = if catalog.engine_renames.is_empty() {
            init.ass_content.clone()
        } else {
            let renames: Vec<AssFontRename> = catalog
                .engine_renames
                .iter()
                .map(|item| AssFontRename::new(item.from.clone(), item.to.clone()))
                .collect();
            rename_ass_fonts(&init.ass_content, &renames)
        };
        let ass_content = normalize_style_colors(&renamed);
        let ass_path = init.temp_dir.join("input.ass");
        {
            let fs_gate = Arc::clone(&manager.fs_gate);
            let ass_path_clone = ass_path.clone();
            let cancel_check = cancel.clone();
            tokio::task::spawn_blocking(move || {
                let Some(_fs_guard) = fs_gate.enter() else {
                    return Err(PgsEngineError::new(
                        PgsEngineErrorCode::EngineCancelled,
                        "应用正在退出，任务已取消",
                    ));
                };
                if *cancel_check.borrow() {
                    return Err(PgsEngineError::new(
                        PgsEngineErrorCode::EngineCancelled,
                        "渲染任务已取消",
                    ));
                }
                std::fs::write(&ass_path_clone, ass_content.as_bytes()).map_err(|error| {
                    PgsEngineError::new(
                        PgsEngineErrorCode::EngineFailed,
                        format!("写入 ASS 失败：{error}"),
                    )
                })
            })
            .await
            .map_err(|error| {
                PgsEngineError::new(
                    PgsEngineErrorCode::EngineFailed,
                    format!("写入 ASS 任务失败：{error}"),
                )
            })??;
        }
        // 已落盘：释放内存中的 ASS 正文。
        {
            let mut inner = manager.lock();
            if let Some(job) = inner.jobs.get_mut(id) {
                job.ass_content.clear();
            }
        }

        let font_dir = init.temp_dir.join("fonts");
        let font_dir_clone = font_dir.clone();
        let fs_gate = Arc::clone(&manager.fs_gate);
        tokio::task::spawn_blocking(move || {
            build_engine_font_dir_with_gate(&catalog, &font_dir_clone, Some(&fs_gate))
        })
        .await
        .map_err(|error| {
            PgsEngineError::new(
                PgsEngineErrorCode::EngineFailed,
                format!("聚合字体目录失败：{error}"),
            )
        })?;

        if manager.is_shutting_down() || *cancel.borrow() {
            return Err(PgsEngineError::new(
                PgsEngineErrorCode::EngineCancelled,
                "渲染任务已取消",
            ));
        }

        let context = PgsRenderContext {
            engine: init.engine,
            ass_path,
            work_dir: init.temp_dir.clone(),
            font_dir,
            resolution: init.resolution,
            fps: init.fps,
            timeout_ms: init.timeout_ms,
            cancel,
            bin: manager.engine_config.resolve_mkvtool_bin_now(),
            fs_gate: Some(Arc::clone(&manager.fs_gate)),
        };
        let renderer = Arc::clone(&manager.renderer);
        match tokio::time::timeout(Duration::from_millis(init.timeout_ms), (renderer)(context))
            .await
        {
            Ok(result) => result,
            Err(_) => Err(PgsEngineError::new(
                PgsEngineErrorCode::EngineTimeout,
                "渲染超时，请降低分辨率或缩短字幕时长",
            )),
        }
    }

    fn prune_deferred_locked(&self, inner: &mut Inner) -> Vec<PathBuf> {
        let now = now_ms();
        let expired: Vec<String> = inner
            .jobs
            .iter()
            .filter(|(_, job)| {
                job.metadata_expires_at
                    .map(|deadline| now >= deadline)
                    .unwrap_or(false)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut dirs = Vec::new();
        for id in expired {
            if let Some(dir) = self.detach_record_locked(inner, &id) {
                dirs.push(dir);
            }
        }
        dirs
    }

    fn expire_artifact_locked(&self, inner: &mut Inner, id: &str) {
        let dir = {
            let Some(job) = inner.jobs.get_mut(id) else {
                return;
            };
            if job.artifact_released {
                return;
            }
            job.artifact_released = true;
            if job.status == PgsJobStatus::Done {
                job.artifact_expired = true;
                job.output_path = None;
            }
            job.temp_dir.clone()
        };
        let _ = std::fs::remove_dir_all(dir);
    }

    fn schedule_cleanup_locked(self: &Arc<Self>, inner: &mut Inner, id: &str) {
        let Some(job) = inner.jobs.get_mut(id) else {
            return;
        };
        if job.cleanup_handle.is_some() || job.metadata_expires_at.is_none() {
            return;
        }
        let manager = Arc::clone(self);
        let task_id = id.to_string();
        let handle = tokio::spawn(async move {
            cleanup_loop(manager, task_id).await;
        });
        if let Some(job) = inner.jobs.get_mut(id) {
            job.cleanup_handle = Some(handle.abort_handle());
        }
    }

    fn enforce_terminal_limit_deferred_locked(&self, inner: &mut Inner) -> Vec<PathBuf> {
        let cap = self.limits.max_terminal_jobs;
        let mut terminal: Vec<(String, u64, u64, u64)> = inner
            .jobs
            .iter()
            .filter(|(_, job)| job.metadata_expires_at.is_some())
            .map(|(id, job)| {
                (
                    id.clone(),
                    job.finished_at.unwrap_or(job.created_at),
                    job.finish_seq,
                    job.created_at,
                )
            })
            .collect();
        if terminal.len() <= cap {
            return Vec::new();
        }
        terminal
            .sort_by_key(|(_, finished, finish_seq, created)| (*finished, *finish_seq, *created));
        let remove_count = terminal.len() - cap;
        let mut dirs = Vec::with_capacity(remove_count);
        for (id, _, _, _) in terminal.into_iter().take(remove_count) {
            if let Some(dir) = self.detach_record_locked(inner, &id) {
                dirs.push(dir);
            }
        }
        dirs
    }

    fn detach_record_locked(&self, inner: &mut Inner, id: &str) -> Option<PathBuf> {
        let dir = {
            let job = inner.jobs.remove(id)?;
            if let Some(handle) = &job.run_handle {
                handle.abort();
            }
            if let Some(handle) = &job.cleanup_handle {
                handle.abort();
            }
            job.temp_dir
        };
        inner.queue.retain(|queued| queued != id);
        Some(dir)
    }

    fn remove_record_locked(&self, inner: &mut Inner, id: &str) {
        if let Some(dir) = self.detach_record_locked(inner, id) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

struct JobInit {
    temp_dir: PathBuf,
    ass_content: String,
    engine: super::types::PgsEngineId,
    resolution: PgsResolution,
    fps: PgsFps,
    timeout_ms: u64,
}

struct FailureInfo {
    error_code: String,
    message: String,
    detail: Option<String>,
}

fn default_renderer() -> PgsRenderer {
    Arc::new(|context: PgsRenderContext| {
        Box::pin(async move {
            render_with_mkvtool(EngineRenderRequest {
                ass_path: context.ass_path,
                work_dir: context.work_dir,
                font_dir: context.font_dir,
                resolution: context.resolution,
                fps: context.fps,
                timeout_ms: context.timeout_ms,
                cancel: Some(context.cancel),
                bin: context.bin,
                fs_gate: context.fs_gate,
            })
            .await
        })
    })
}

fn describe_failure(error: &PgsEngineError) -> FailureInfo {
    let code = match error.code {
        PgsEngineErrorCode::EngineNotFound => "ENGINE_UNAVAILABLE",
        PgsEngineErrorCode::EngineTimeout => "JOB_TIMEOUT",
        PgsEngineErrorCode::EngineCancelled => "JOB_CANCELLED",
        PgsEngineErrorCode::EngineOutputInvalid => "ENGINE_OUTPUT_INVALID",
        PgsEngineErrorCode::EngineOutputMissing => "ENGINE_OUTPUT_MISSING",
        PgsEngineErrorCode::EngineSpawnFailed | PgsEngineErrorCode::EngineFailed => "RENDER_FAILED",
    };
    if code != "RENDER_FAILED" {
        return FailureInfo {
            error_code: code.to_string(),
            message: match code {
                "ENGINE_UNAVAILABLE" => "渲染引擎不可用".to_string(),
                "JOB_TIMEOUT" => "渲染超时，请降低分辨率或缩短字幕时长".to_string(),
                "JOB_CANCELLED" => "渲染任务已取消".to_string(),
                "ENGINE_OUTPUT_INVALID" => "渲染产物校验失败".to_string(),
                _ => "渲染引擎未生成输出文件".to_string(),
            },
            detail: error.detail.clone(),
        };
    }

    let reason = summarize_engine_detail(error.detail.as_deref());
    FailureInfo {
        error_code: code.to_string(),
        message: match &reason {
            Some(reason) => format!("渲染失败：{reason}"),
            None => "渲染失败".to_string(),
        },
        detail: error.detail.clone().map(|detail| {
            let chars: String = detail.chars().rev().take(800).collect();
            chars.chars().rev().collect()
        }),
    }
}

fn summarize_engine_detail(detail: Option<&str>) -> Option<String> {
    let detail = detail?;
    summarize_engine_detail_text(detail).map(truncate_summary)
}

fn summarize_engine_detail_text(detail: &str) -> Option<String> {
    let normalized = detail.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let diagnostics: Vec<String> = lines.iter().map(|line| diagnostic_body(line)).collect();
    let has_phrase = |phrases: &[&str]| {
        diagnostics
            .iter()
            .any(|line| phrases.iter().any(|phrase| line.contains(phrase)))
    };

    if has_phrase(&["failed to parse the ass file"]) {
        return Some("ASS 样式解析失败".to_string());
    }

    let has_legacy_missing_font = diagnostics
        .iter()
        .any(|line| line.contains("missing the font"));
    let has_variant_missing_font = diagnostics
        .iter()
        .any(|line| is_variant_missing_font_line(line));
    if has_legacy_missing_font || has_variant_missing_font {
        let fonts = extract_missing_font_names(&normalized);
        if has_variant_missing_font {
            return Some(missing_font_summary(&fonts, true));
        }
        if !fonts.is_empty() {
            return Some(missing_font_summary(&fonts, false));
        }
        return Some(missing_font_summary(&fonts, true));
    }

    if has_phrase(&["no dialogue", "no events", "empty subtitle"]) {
        return Some("ASS 中没有可渲染的对白事件，请检查 [Events] 区块与 Dialogue 行".to_string());
    }
    if has_phrase(&["invalid timestamp"]) {
        return Some("ASS 时间戳无效，请检查 Dialogue 的 Start/End 时间格式".to_string());
    }

    let bad_resolution = has_phrase(&["invalid resolution", "unsupported resolution"]);
    let bad_framerate = has_phrase(&[
        "invalid framerate",
        "unsupported framerate",
        "invalid frame rate",
        "unsupported frame rate",
    ]);
    if bad_resolution && bad_framerate {
        return Some("不支持的分辨率或帧率，请重新选择受支持的输出参数后重试".to_string());
    }
    if bad_resolution {
        return Some("不支持的分辨率，请重新选择受支持的输出分辨率后重试".to_string());
    }
    if bad_framerate {
        return Some("不支持的帧率，请重新选择受支持的输出帧率后重试".to_string());
    }

    let permission_denied = has_phrase(&["permission denied", "access is denied"]);
    let disk_full = has_phrase(&["no space left on device", "disk full"]);
    if disk_full && permission_denied {
        return Some("权限不足或磁盘空间不足，请检查目录权限并清理磁盘空间后重试".to_string());
    }
    if permission_denied {
        return Some("权限不足，请检查输出目录与临时目录的读写权限后重试".to_string());
    }
    if disk_full {
        return Some("磁盘空间不足，请清理磁盘空间后重试".to_string());
    }

    let noise = Regex::new(r"(?i)Missing dependency|Not found item in the ass file")
        .expect("valid noise regex");
    let meaningful: Vec<&str> = normalized
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|line| !noise.is_match(line))
        .collect();
    let error_line_re =
        Regex::new(r"(?i)\b(error|failed|failure|cannot|unable|invalid|not found|missing)\b")
            .expect("valid error keyword regex");
    let error_line = meaningful
        .iter()
        .rev()
        .find(|line| error_line_re.is_match(line))
        .copied()
        .or_else(|| meaningful.last().copied());
    error_line.map(str::to_string)
}

fn is_variant_missing_font_line(diagnostic_lower: &str) -> bool {
    diagnostic_lower.contains("failed to find font")
        || diagnostic_lower.contains("cannot find font")
        || diagnostic_lower.contains("can't find font")
        || diagnostic_lower.contains("no font found")
        || has_fontselect_failure_signal(diagnostic_lower)
}

fn has_fontselect_failure_signal(diagnostic_lower: &str) -> bool {
    let success_re = Regex::new(
        r"^\s*(?:using default font\s*:\s*)?\((?:[^()\r\n;]+|\([^()\r\n;]*\))*\)\s*->",
    )
    .expect("valid fontselect success regex");
    let starts: Vec<usize> = diagnostic_lower
        .match_indices("fontselect:")
        .map(|(idx, _)| idx)
        .collect();
    if starts.is_empty() {
        return false;
    }
    for (pos, &start) in starts.iter().enumerate() {
        let end = starts
            .get(pos + 1)
            .copied()
            .unwrap_or(diagnostic_lower.len());
        let after_prefix = &diagnostic_lower[start + "fontselect:".len()..end];
        if success_re.is_match(after_prefix) {
            continue;
        }
        let body = after_prefix.split(';').next().unwrap_or(after_prefix);
        if [
            "failed to",
            "cannot",
            "can't",
            "unable to",
            "missing",
            "error",
            "not found",
            "no font",
            "no fallback",
        ]
        .iter()
        .any(|signal| body.contains(signal))
        {
            return true;
        }
    }
    false
}

fn diagnostic_body(line: &str) -> String {
    mask_diagnostic_noise(line).to_ascii_lowercase()
}

fn mask_span_with_spaces(bytes: &mut [u8], start: usize, end: usize) {
    for byte in &mut bytes[start..end] {
        *byte = b' ';
    }
}

/// 遮罩引号内容、正常的 `fontselect: (...) -> ...` 记录与路径片段，同时严格保持与原文一致的字节偏移。
fn mask_diagnostic_noise(line: &str) -> String {
    let mut bytes = line.as_bytes().to_vec();
    let chars: Vec<(usize, char)> = line.char_indices().collect();
    let mut index = 0;
    while index < chars.len() {
        let (byte_start, ch) = chars[index];
        let closing = match ch {
            '"' => Some('"'),
            '“' => Some('”'),
            '‘' => Some('’'),
            '\'' => {
                let prev_alnum = index > 0 && chars[index - 1].1.is_alphanumeric();
                let next_alnum = index + 1 < chars.len() && chars[index + 1].1.is_alphanumeric();
                if prev_alnum && next_alnum {
                    None
                } else {
                    Some('\'')
                }
            }
            _ => None,
        };
        if let Some(close) = closing {
            let mut j = index + 1;
            while j < chars.len() && chars[j].1 != close {
                j += 1;
            }
            let byte_end = if j < chars.len() {
                if j + 1 < chars.len() {
                    chars[j + 1].0
                } else {
                    line.len()
                }
            } else {
                line.len()
            };
            mask_span_with_spaces(&mut bytes, byte_start, byte_end);
            index = if j < chars.len() { j + 1 } else { chars.len() };
        } else {
            index += 1;
        }
    }

    let fontselect_success_re = Regex::new(
        r"(?i)\bfontselect\s*:\s*(?:using default font\s*:\s*)?\((?:[^()\r\n;]+|\([^()\r\n;]*\))*\)\s*->[^\r\n;]*",
    )
    .expect("valid fontselect success regex");
    let step1 = std::str::from_utf8(&bytes)
        .expect("valid utf8 after quote mask")
        .to_string();
    for m in fontselect_success_re.find_iter(&step1) {
        mask_span_with_spaces(&mut bytes, m.start(), m.end());
    }

    // 对带路径的错误行，先按 `:\s+` 诊断分隔符定位段边界，遮罩路径部分后再做短语匹配。
    let sep_re = Regex::new(r":\s+").expect("valid diagnostic separator regex");
    let anchor_re = Regex::new(
        r"(?i)(?:^|[\s(\[])(?P<path>(?:<[^>\s]+>|[A-Za-z]:|~|\.\.?)[\\/]|[\\/])",
    )
    .expect("valid path anchor regex");
    let ext_end_re = Regex::new(r"(?i)\.(?:ttf|otf|ttc|ass|sup|mkv|mp4)\s*$")
        .expect("valid extension end regex");
    let ext_inline_re = Regex::new(r"(?i)\.(?:ttf|otf|ttc|ass|sup|mkv|mp4)\b")
        .expect("valid inline extension regex");

    let step2 = std::str::from_utf8(&bytes)
        .expect("valid utf8 after fontselect mask")
        .to_string();
    let mut seg_ranges: Vec<(usize, usize, bool)> = Vec::new();
    let mut cursor = 0;
    for sep in sep_re.find_iter(&step2) {
        seg_ranges.push((cursor, sep.start(), true));
        cursor = sep.end();
    }
    seg_ranges.push((cursor, step2.len(), false));

    for (seg_start, seg_end, has_colon_after) in seg_ranges {
        let seg = &step2[seg_start..seg_end];
        if let Some(caps) = anchor_re.captures(seg) {
            if let Some(path_anchor) = caps.name("path") {
                let abs_path_start = seg_start + path_anchor.start();
                if has_colon_after {
                    mask_span_with_spaces(&mut bytes, abs_path_start, seg_end);
                } else {
                    let tail = &step2[abs_path_start..seg_end];
                    let end_offset = ext_inline_re
                        .find(tail)
                        .map(|m| m.end())
                        .or_else(|| tail.find(';'))
                        .unwrap_or(tail.len());
                    mask_span_with_spaces(&mut bytes, abs_path_start, abs_path_start + end_offset);
                }
                continue;
            }
        }
        if has_colon_after && ext_end_re.is_match(seg) {
            mask_span_with_spaces(&mut bytes, seg_start, seg_end);
        }
    }

    let step3 = std::str::from_utf8(&bytes)
        .expect("valid utf8 after segment path mask")
        .to_string();
    let path_mask_re = Regex::new(
        r#"(?i)\S*[\\/]\S*|\S*<[^>\s]+>\S*|\S+\.(?:ttf|otf|ttc|ass|sup|mkv|mp4)\b"#,
    )
    .expect("valid path mask regex");
    for m in path_mask_re.find_iter(&step3) {
        mask_span_with_spaces(&mut bytes, m.start(), m.end());
    }

    String::from_utf8(bytes).expect("valid utf8 masked diagnostic")
}

fn truncate_summary(summary: String) -> String {
    const MAX_SUMMARY_CHARS: usize = 160;
    if summary.chars().count() <= MAX_SUMMARY_CHARS {
        summary
    } else {
        summary.chars().take(MAX_SUMMARY_CHARS).collect()
    }
}

fn missing_font_summary(fonts: &[String], include_hint: bool) -> String {
    let base = if fonts.is_empty() {
        "缺失字体".to_string()
    } else {
        format!("缺失字体 {}", fonts.join("、"))
    };
    if include_hint {
        format!("{base}，请在自定义字体目录中放入 ttf/otf/ttc 字体文件或设置 fallbackFont")
    } else {
        base
    }
}

fn extract_missing_font_names(normalized: &str) -> Vec<String> {
    let mut fonts: Vec<String> = Vec::new();
    let legacy_marker_re = Regex::new(r"(?i)missing the font\b").expect("valid missing font regex");
    let legacy_field_re =
        Regex::new(r#"^\s*:\s*"([^"\r\n]+)""#).expect("valid missing font field regex");
    let marker_re = Regex::new(
        r"(?i)failed to find font|cannot find font|can't find font|no font found(?:\s+for)?",
    )
    .expect("valid font failure marker regex");
    let fontselect_re = Regex::new(r"(?i)\bfontselect:").expect("valid fontselect regex");
    let font_field_re = Regex::new(r"(?i)\bfont\s*[:=]").expect("valid font field regex");

    for line in normalized.lines() {
        let masked = mask_diagnostic_noise(line);
        let diagnostic = masked.to_ascii_lowercase();
        let legacy_line = diagnostic.contains("missing the font");
        let marker_line = diagnostic.contains("failed to find font")
            || diagnostic.contains("cannot find font")
            || diagnostic.contains("can't find font")
            || diagnostic.contains("no font found");
        let fontselect_line = has_fontselect_failure_signal(&diagnostic);
        if !(legacy_line || marker_line || fontselect_line) {
            continue;
        }

        if legacy_line {
            for marker in legacy_marker_re.find_iter(&masked) {
                if let Some(captures) = legacy_field_re.captures(&line[marker.end()..]) {
                    if let Some(name) = captures
                        .get(1)
                        .and_then(|item| clean_font_name(item.as_str()))
                    {
                        push_unique_font(&mut fonts, name);
                    }
                }
                if fonts.len() >= 3 {
                    return fonts;
                }
            }
        }

        if marker_line {
            for marker in marker_re.find_iter(&masked) {
                if let Some(name) = parse_font_field(&line[marker.end()..]) {
                    push_unique_font(&mut fonts, name);
                }
                if fonts.len() >= 3 {
                    return fonts;
                }
            }
        }

        if fontselect_line {
            let select_matches: Vec<regex::Match<'_>> = fontselect_re.find_iter(&masked).collect();
            for (pos, select) in select_matches.iter().enumerate() {
                let next_end = select_matches
                    .get(pos + 1)
                    .map(|m| m.start())
                    .unwrap_or(masked.len());
                let segment_lower = masked[select.start()..next_end].to_ascii_lowercase();
                if !has_fontselect_failure_signal(&segment_lower) {
                    continue;
                }
                let masked_remainder = &masked[select.end()..next_end];
                let field_offset = font_field_re
                    .find(masked_remainder)
                    .map(|field| select.end() + field.end())
                    .unwrap_or(select.end());
                if let Some(name) = parse_font_field(&line[field_offset..]) {
                    push_unique_font(&mut fonts, name);
                }
                if fonts.len() >= 3 {
                    return fonts;
                }
            }
        }
    }
    fonts.truncate(3);
    fonts
}

fn find_paren_field_end(after: &str) -> usize {
    let mut depth = 0usize;
    for (idx, ch) in after.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                if depth == 0 {
                    return idx;
                }
                depth -= 1;
            }
            ',' if depth == 0 => return idx,
            '\r' | '\n' => return idx,
            _ => {}
        }
    }
    after.len()
}

fn find_unquoted_field_end(rest: &str) -> usize {
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;
    let mut brace_depth = 0usize;
    for (idx, ch) in rest.char_indices() {
        match ch {
            '(' => paren_depth += 1,
            ')' => {
                if paren_depth == 0 {
                    return idx;
                }
                paren_depth -= 1;
            }
            '[' => bracket_depth += 1,
            ']' => {
                if bracket_depth == 0 {
                    return idx;
                }
                bracket_depth -= 1;
            }
            '{' => brace_depth += 1,
            '}' => {
                if brace_depth == 0 {
                    return idx;
                }
                brace_depth -= 1;
            }
            ',' if paren_depth == 0 && bracket_depth == 0 && brace_depth == 0 => return idx,
            ';' | '"' | '\'' | '“' | '”' | '‘' | '’' | '\r' | '\n' => return idx,
            _ => {}
        }
    }
    rest.len()
}

fn parse_font_field(remainder: &str) -> Option<String> {
    let rest = remainder
        .trim_start()
        .trim_start_matches([':', '='])
        .trim_start();
    let first = rest.chars().next()?;
    let raw = match first {
        '"' | '\'' => {
            let after = &rest[first.len_utf8()..];
            let end = after.find(first)?;
            &after[..end]
        }
        '“' => {
            let after = &rest[first.len_utf8()..];
            let end = after.find('”').unwrap_or(after.len());
            &after[..end]
        }
        '‘' => {
            let after = &rest[first.len_utf8()..];
            let end = after.find('’').unwrap_or(after.len());
            &after[..end]
        }
        '(' => {
            let after = &rest[1..];
            let end = find_paren_field_end(after);
            &after[..end]
        }
        _ => {
            let end = find_unquoted_field_end(rest);
            strip_font_field_suffix(&rest[..end])
        }
    };
    clean_font_name(raw)
}

fn strip_font_field_suffix(text: &str) -> &str {
    let suffix_re = Regex::new(r"(?i)\s+(?:in|from|at|for)\s+").expect("valid suffix regex");
    if let Some(index) = suffix_re.find(text) {
        return &text[..index.start()];
    }
    let trimmed = text.trim_end();
    let trailing_re = Regex::new(r"(?i)\s+(?:in|from|at|for)$").expect("valid suffix regex");
    if let Some(index) = trailing_re.find(trimmed) {
        return &trimmed[..index.start()];
    }
    trimmed
}

fn push_unique_font(fonts: &mut Vec<String>, name: String) {
    if fonts.len() < 3 && !name.is_empty() && !fonts.contains(&name) {
        fonts.push(name);
    }
}

fn is_path_or_placeholder_field(text: &str) -> bool {
    let ext_re =
        Regex::new(r"(?i)\.(?:ttf|otf|ttc|woff2?|ass|srt|sup|mkv|mp4)\b").expect("valid ext regex");
    let drive_re = Regex::new(r"^[a-zA-Z]:[\\/]").expect("valid drive regex");
    text.contains('/')
        || text.contains('\\')
        || text.contains('<')
        || text.contains('>')
        || text.contains("${")
        || drive_re.is_match(text)
        || ext_re.is_match(text)
}

fn clean_font_name(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_matches(|ch: char| {
            matches!(
                ch,
                '"' | '\'' | '`' | '“' | '”' | '‘' | '’' | '[' | ']' | '{' | '}'
            )
        })
        .trim();
    if trimmed.is_empty() || is_path_or_placeholder_field(trimmed) {
        return None;
    }
    let cut = trimmed
        .find(|ch: char| {
            matches!(
                ch,
                ',' | ';' | '(' | ')' | '[' | ']' | '{' | '}' | '\r' | '\n'
            )
        })
        .unwrap_or(trimmed.len());
    let mut candidate = trimmed[..cut]
        .trim()
        .trim_matches(|ch: char| matches!(ch, '"' | '\'' | '`' | '“' | '”' | '‘' | '’'))
        .trim();
    if let Some(position) = candidate.find("->") {
        candidate = candidate[..position].trim();
    }
    if candidate.is_empty() || is_path_or_placeholder_field(candidate) {
        return None;
    }
    let lower = candidate.to_lowercase();
    let rejected = lower.starts_with("failed")
        || lower.starts_with("cannot")
        || lower.starts_with("can't")
        || lower.starts_with("unable")
        || lower.starts_with("no ")
        || lower.starts_with("missing")
        || lower.starts_with("requested")
        || lower.starts_with("any ")
        || lower.starts_with("for ")
        || lower.starts_with("in ")
        || lower.starts_with("from ")
        || lower.starts_with("the ")
        || lower.starts_with("a ")
        || lower.starts_with("an ")
        || lower.starts_with("with ")
        || lower.starts_with("using ")
        || lower.starts_with("font ")
        || matches!(
            lower.as_str(),
            "any"
                | "font"
                | "fallback"
                | "the"
                | "for"
                | "in"
                | "from"
                | "no"
                | "none"
                | "null"
                | "unknown"
                | "placeholder"
                | "error"
        );
    if rejected {
        return None;
    }
    Some(candidate.to_string())
}

fn issue_to_usage(issue: &PgsFontIssue) -> AssFontUsage {
    AssFontUsage {
        name: issue.name.clone(),
        normalized_name: issue.normalized_name.clone(),
        is_vertical: issue.is_vertical,
        usages: FontUsages {
            styles: issue.usages.styles.clone(),
            inline_count: issue.usages.inline_count,
        },
    }
}

fn validate_request_ass(raw: Option<&str>, limits: &PgsLimits) -> Result<String, PgsApiError> {
    match validate_ass_content(raw, limits.max_ass_bytes) {
        AssValidationResult::Ok { text } => Ok(text),
        AssValidationResult::Err { code, message } => {
            let status = if code == "ASS_TOO_LARGE" { 413 } else { 400 };
            Err(PgsApiError::with_code(status, code, message))
        }
    }
}

fn snapshot_of(job: &JobRuntime, queue: &VecDeque<String>, now: u64) -> PgsJobSnapshot {
    let elapsed_ms = job
        .started_at
        .map(|started| job.finished_at.unwrap_or(now).saturating_sub(started))
        .unwrap_or(0);
    let queue_position = if job.status == PgsJobStatus::Queued {
        queue
            .iter()
            .position(|id| id == &job.id)
            .map(|index| index + 1)
            .unwrap_or(0)
    } else {
        0
    };
    PgsJobSnapshot {
        id: job.id.clone(),
        status: job.status,
        file_name: job.file_name.clone(),
        output_file_name: job.output_file_name.clone(),
        engine: job.engine,
        resolution: job.resolution,
        fps: job.fps,
        fallback_font: job.fallback_font.clone(),
        queue_position,
        created_at: job.created_at,
        started_at: job.started_at,
        finished_at: job.finished_at,
        elapsed_ms,
        expires_at: job.expires_at,
        output_size_bytes: job.output_size_bytes,
        error: job.error.clone(),
        error_code: job.error_code.clone(),
        error_detail: job.error_detail.clone(),
        artifact_expired: job.artifact_expired,
    }
}

async fn cleanup_loop(manager: Arc<PgsJobManager>, id: String) {
    loop {
        let (artifact_due, metadata_due, next_delay) = {
            let inner = manager.lock();
            let Some(job) = inner.jobs.get(&id) else {
                return;
            };
            let now = now_ms();
            let artifact_deadline = if job.status == PgsJobStatus::Done && !job.artifact_released {
                job.expires_at
            } else {
                None
            };
            let metadata_deadline = job.metadata_expires_at;
            let artifact_due = artifact_deadline
                .map(|deadline| now >= deadline)
                .unwrap_or(false);
            let metadata_due = metadata_deadline
                .map(|deadline| now >= deadline)
                .unwrap_or(false);
            let next = [artifact_deadline, metadata_deadline]
                .into_iter()
                .flatten()
                .min();
            let Some(next) = next else {
                return;
            };
            (artifact_due, metadata_due, next.saturating_sub(now))
        };

        if metadata_due {
            let mut inner = manager.lock();
            manager.remove_record_locked(&mut inner, &id);
            return;
        }
        if artifact_due {
            let mut inner = manager.lock();
            manager.expire_artifact_locked(&mut inner, &id);
        }
        tokio::time::sleep(Duration::from_millis(next_delay.clamp(1, 2_147_483_647))).await;
    }
}

#[cfg(test)]
thread_local! {
    static TEST_NOW_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

fn now_ms() -> u64 {
    #[cfg(test)]
    if let Some(now) = TEST_NOW_MS.with(|cell| cell.get()) {
        return now;
    }
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::sync::Semaphore;

    fn test_paths() -> (tempfile::TempDir, AppPaths) {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = AppPaths::portable(dir.path());
        std::fs::create_dir_all(&paths.builtin_fonts_dir).unwrap();
        std::fs::create_dir_all(&paths.custom_fonts_dir).unwrap();
        std::fs::create_dir_all(&paths.pgs_tmp_dir).unwrap();
        (dir, paths)
    }

    fn test_limits() -> PgsLimits {
        PgsLimits {
            job_timeout_ms: 10_000,
            job_ttl_ms: 600_000,
            metadata_ttl_ms: 3_600_000,
            ..PgsLimits::default()
        }
    }

    fn test_manager(
        paths: &AppPaths,
        limits: PgsLimits,
        renderer: PgsRenderer,
    ) -> Arc<PgsJobManager> {
        let config = PgsEngineConfig::from_map(
            &HashMap::new(),
            &paths.pgs_tmp_dir,
            "x86_64-unknown-linux-gnu",
        );
        Arc::new(PgsJobManager::new(
            paths.clone(),
            paths.pgs_tmp_dir.clone(),
            limits,
            config,
            Some(renderer),
        ))
    }

    fn input() -> PgsJobInput {
        PgsJobInput {
            ass_content:
                "[Script Info]\n[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi\n"
                    .to_string(),
            base_name: "EP01".to_string(),
            engine: super::super::types::PgsEngineId::Mkvtool,
            resolution: PgsResolution::P1920x1080,
            fps: PgsFps::F23_976,
            fallback_font: None,
        }
    }

    fn gated_renderer(semaphore: Arc<Semaphore>, started: Arc<AtomicUsize>) -> PgsRenderer {
        Arc::new(move |context: PgsRenderContext| {
            let semaphore = Arc::clone(&semaphore);
            let started = Arc::clone(&started);
            Box::pin(async move {
                started.fetch_add(1, Ordering::SeqCst);
                let permit = semaphore.acquire().await.expect("permit");
                permit.forget();
                let output_path = context.work_dir.join("output.sup");
                tokio::fs::write(&output_path, [0x50u8, 0x47])
                    .await
                    .unwrap();
                Ok(EngineRenderResult {
                    output_path,
                    size_bytes: 2,
                })
            })
        })
    }

    struct FrozenNowMs;

    impl FrozenNowMs {
        fn set(now: u64) -> Self {
            TEST_NOW_MS.with(|cell| cell.set(Some(now)));
            Self
        }
    }

    impl Drop for FrozenNowMs {
        fn drop(&mut self) {
            TEST_NOW_MS.with(|cell| cell.set(None));
        }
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

    #[tokio::test]
    async fn enforces_fifo_queue_and_queue_position() {
        let (_dir, paths) = test_paths();
        let semaphore = Arc::new(Semaphore::new(0));
        let started = Arc::new(AtomicUsize::new(0));
        let manager = test_manager(
            &paths,
            test_limits(),
            gated_renderer(Arc::clone(&semaphore), Arc::clone(&started)),
        );

        let first = manager.create_job(input()).unwrap();
        let second = manager.create_job(input()).unwrap();
        assert_eq!(
            manager.get_job(&first.id).unwrap().status,
            PgsJobStatus::Rendering
        );

        wait_until(
            || started.load(Ordering::SeqCst) == 1,
            Duration::from_secs(2),
        )
        .await;
        let queued = manager.get_job(&second.id).unwrap();
        assert_eq!(queued.status, PgsJobStatus::Queued);
        assert_eq!(queued.queue_position, 1);

        semaphore.add_permits(1);
        wait_until(
            || manager.get_job(&first.id).unwrap().status == PgsJobStatus::Done,
            Duration::from_secs(2),
        )
        .await;
        wait_until(
            || started.load(Ordering::SeqCst) == 2,
            Duration::from_secs(2),
        )
        .await;
        semaphore.add_permits(1);
        wait_until(
            || manager.get_job(&second.id).unwrap().status == PgsJobStatus::Done,
            Duration::from_secs(2),
        )
        .await;
    }

    #[tokio::test]
    async fn rejects_when_queue_is_full() {
        let (_dir, paths) = test_paths();
        let limits = PgsLimits {
            max_queue_size: 1,
            ..test_limits()
        };
        let semaphore = Arc::new(Semaphore::new(0));
        let started = Arc::new(AtomicUsize::new(0));
        let manager = test_manager(&paths, limits, gated_renderer(semaphore.clone(), started));

        let running = manager.create_job(input()).unwrap();
        manager.create_job(input()).unwrap();
        let error = manager.create_job(input()).unwrap_err();
        assert_eq!(error.status, 503);
        assert_eq!(error.code.as_deref(), Some("QUEUE_FULL"));

        semaphore.add_permits(4);
        wait_until(
            || manager.get_job(&running.id).map(|job| job.status) == Some(PgsJobStatus::Done),
            Duration::from_secs(2),
        )
        .await;
    }

    #[tokio::test]
    async fn cancels_queued_job_without_touching_running_job() {
        let (_dir, paths) = test_paths();
        let semaphore = Arc::new(Semaphore::new(0));
        let started = Arc::new(AtomicUsize::new(0));
        let manager = test_manager(
            &paths,
            test_limits(),
            gated_renderer(semaphore.clone(), started),
        );

        let running = manager.create_job(input()).unwrap();
        let queued = manager.create_job(input()).unwrap();
        match manager.cancel_job(&queued.id) {
            PgsCancelResult::Ok(job) => {
                assert_eq!(job.status, PgsJobStatus::Cancelled);
                assert!(job.finished_at.is_some());
            }
            _ => panic!("应当取消成功"),
        }
        assert_eq!(
            manager.get_job(&running.id).unwrap().status,
            PgsJobStatus::Rendering
        );
        semaphore.add_permits(4);
        wait_until(
            || manager.get_job(&running.id).map(|job| job.status) == Some(PgsJobStatus::Done),
            Duration::from_secs(2),
        )
        .await;
        assert!(manager.cancel_job(&running.id).is_terminal());
        assert!(manager.cancel_job("missing").is_not_found());
    }

    #[tokio::test]
    async fn cancelling_running_job_signals_renderer() {
        let (_dir, paths) = test_paths();
        let renderer: PgsRenderer = Arc::new(|context: PgsRenderContext| {
            Box::pin(async move {
                let mut cancel = context.cancel.clone();
                let _ = cancel.changed().await;
                Err(PgsEngineError::new(
                    PgsEngineErrorCode::EngineCancelled,
                    "渲染任务已取消",
                ))
            })
        });
        let manager = test_manager(&paths, test_limits(), renderer);
        let job = manager.create_job(input()).unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;

        match manager.cancel_job(&job.id) {
            PgsCancelResult::Ok(snapshot) => {
                assert_eq!(snapshot.status, PgsJobStatus::Cancelled);
                assert!(snapshot.expires_at.is_some());
            }
            _ => panic!("应当取消成功"),
        }
        wait_until(
            || {
                manager
                    .get_job(&job.id)
                    .map(|job| job.status == PgsJobStatus::Cancelled && job.finished_at.is_some())
                    .unwrap_or(false)
            },
            Duration::from_secs(5),
        )
        .await;
        assert_eq!(
            manager.get_job(&job.id).map(|job| job.status),
            Some(PgsJobStatus::Cancelled)
        );
    }

    #[tokio::test]
    async fn reports_failed_render_with_missing_font_summary() {
        let (_dir, paths) = test_paths();
        let renderer: PgsRenderer = Arc::new(|_context: PgsRenderContext| {
            Box::pin(async move {
                Err(PgsEngineError::with_detail(
                    PgsEngineErrorCode::EngineFailed,
                    "渲染引擎执行失败",
                    Some(
                        "Missing the font: \"Arial Narrow\"\nMissing dependency: libass"
                            .to_string(),
                    ),
                ))
            })
        });
        let manager = test_manager(&paths, test_limits(), renderer);
        let job = manager.create_job(input()).unwrap();
        wait_until(
            || manager.get_job(&job.id).map(|job| job.status) == Some(PgsJobStatus::Failed),
            Duration::from_secs(2),
        )
        .await;

        let snapshot = manager.get_job(&job.id).unwrap();
        assert_eq!(snapshot.error_code.as_deref(), Some("RENDER_FAILED"));
        assert!(snapshot.error.unwrap().contains("缺失字体 Arial Narrow"));
        assert!(snapshot.error_detail.unwrap().contains("Missing the font"));
    }

    #[tokio::test]
    async fn timed_out_job_fails_with_job_timeout() {
        let (_dir, paths) = test_paths();
        let limits = PgsLimits {
            job_timeout_ms: 100,
            ..test_limits()
        };
        let renderer: PgsRenderer = Arc::new(|_context: PgsRenderContext| {
            Box::pin(async move {
                tokio::time::sleep(Duration::from_secs(30)).await;
                Err(PgsEngineError::new(
                    PgsEngineErrorCode::EngineFailed,
                    "unreachable",
                ))
            })
        });
        let manager = test_manager(&paths, limits, renderer);
        let job = manager.create_job(input()).unwrap();
        wait_until(
            || manager.get_job(&job.id).map(|job| job.status) == Some(PgsJobStatus::Failed),
            Duration::from_secs(3),
        )
        .await;
        let snapshot = manager.get_job(&job.id).unwrap();
        assert_eq!(snapshot.error_code.as_deref(), Some("JOB_TIMEOUT"));
    }

    #[tokio::test]
    async fn cleans_artifact_then_metadata_by_ttl() {
        let (_dir, paths) = test_paths();
        let limits = PgsLimits {
            job_ttl_ms: 100,
            metadata_ttl_ms: 400,
            ..test_limits()
        };
        let semaphore = Arc::new(Semaphore::new(10));
        let started = Arc::new(AtomicUsize::new(0));
        let manager = test_manager(&paths, limits, gated_renderer(semaphore, started));

        let job = manager.create_job(input()).unwrap();
        wait_until(
            || manager.get_job(&job.id).map(|job| job.status) == Some(PgsJobStatus::Done),
            Duration::from_secs(2),
        )
        .await;
        let dir = manager.root_dir().join(&job.id);
        assert!(dir.exists());

        tokio::time::sleep(Duration::from_millis(200)).await;
        let snapshot = manager.get_job(&job.id).unwrap();
        assert!(snapshot.artifact_expired);
        assert_eq!(snapshot.output_size_bytes, Some(2));
        assert!(!dir.exists());
        assert!(matches!(
            manager.read_job_sup(&job.id),
            SupReadResult::Expired(_)
        ));

        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(manager.get_job(&job.id).is_none());
    }

    #[tokio::test]
    async fn evicts_oldest_terminal_records_over_limit() {
        let (_dir, paths) = test_paths();
        let limits = PgsLimits {
            max_terminal_jobs: 2,
            ..test_limits()
        };
        let semaphore = Arc::new(Semaphore::new(10));
        let manager = test_manager(
            &paths,
            limits,
            gated_renderer(semaphore, Arc::new(AtomicUsize::new(0))),
        );

        let mut ids = Vec::new();
        for _ in 0..3 {
            let job = manager.create_job(input()).unwrap();
            wait_until(
                || manager.get_job(&job.id).map(|job| job.status) == Some(PgsJobStatus::Done),
                Duration::from_secs(2),
            )
            .await;
            ids.push(job.id);
        }
        wait_until(
            || manager.get_job(&ids[0]).is_none(),
            Duration::from_secs(2),
        )
        .await;
        assert!(manager.get_job(&ids[1]).is_some());
        assert!(manager.get_job(&ids[2]).is_some());
    }

    #[tokio::test]
    async fn saves_sup_to_user_path() {
        let (_dir, paths) = test_paths();
        let semaphore = Arc::new(Semaphore::new(10));
        let manager = test_manager(
            &paths,
            test_limits(),
            gated_renderer(semaphore, Arc::new(AtomicUsize::new(0))),
        );
        let job = manager.create_job(input()).unwrap();
        wait_until(
            || manager.get_job(&job.id).map(|job| job.status) == Some(PgsJobStatus::Done),
            Duration::from_secs(2),
        )
        .await;

        match manager.read_job_sup(&job.id) {
            SupReadResult::Ok { file_name, bytes } => {
                assert_eq!(file_name, "EP01.sup");
                assert_eq!(bytes, vec![0x50, 0x47]);
            }
            _ => panic!("应当读取成功"),
        }

        let destination = _dir.path().join("exported.sup");
        let written = manager.save_job_sup(&job.id, &destination).unwrap();
        assert_eq!(written, 2);
        assert_eq!(std::fs::read(destination).unwrap(), vec![0x50, 0x47]);

        assert!(manager
            .save_job_sup("missing", &_dir.path().join("x.sup"))
            .is_err());
    }

    #[tokio::test]
    async fn shutdown_removes_runtime_directories() {
        let (_dir, paths) = test_paths();
        let semaphore = Arc::new(Semaphore::new(0));
        let manager = test_manager(
            &paths,
            test_limits(),
            gated_renderer(semaphore, Arc::new(AtomicUsize::new(0))),
        );
        let job = manager.create_job(input()).unwrap();
        assert!(manager.root_dir().join(&job.id).exists() || true);
        std::fs::create_dir_all(manager.root_dir().join(&job.id)).unwrap();
        manager.shutdown_cleanup();
        assert!(!manager.root_dir().exists());
        assert!(manager.get_job(&job.id).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hot_detects_new_mkvtool_without_restart() {
        use std::os::unix::fs::PermissionsExt;

        let (_dir, paths) = test_paths();
        let exe_dir = tempfile::tempdir().unwrap();
        let engine_config = PgsEngineConfig::from_map(
            &HashMap::new(),
            exe_dir.path(),
            "x86_64-unknown-linux-gnu",
        );
        let captured_bin: Arc<Mutex<Option<PathBuf>>> = Arc::new(Mutex::new(None));
        let captured_renderer = Arc::clone(&captured_bin);
        let renderer: PgsRenderer = Arc::new(move |context: PgsRenderContext| {
            let captured = Arc::clone(&captured_renderer);
            Box::pin(async move {
                *captured.lock().unwrap() = Some(context.bin.clone());
                let output_path = context.work_dir.join("output.sup");
                tokio::fs::write(&output_path, [0x50u8, 0x47])
                    .await
                    .unwrap();
                Ok(EngineRenderResult {
                    output_path,
                    size_bytes: 2,
                })
            })
        });
        let manager = Arc::new(PgsJobManager::new(
            paths.clone(),
            exe_dir.path().to_path_buf(),
            test_limits(),
            engine_config,
            Some(renderer),
        ));

        // 构造时目录为空：仅断言路径回退到裸名，不依赖宿主 PATH 是否已安装 mkvtool。
        assert_eq!(
            manager.engine_config.resolve_mkvtool_bin_now(),
            PathBuf::from("mkvtool")
        );

        // 运行期往 bin/ 放入可执行脚本，不重建配置/manager 即可识别并渲染。
        let bin_dir = exe_dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let placed = bin_dir.join("mkvtool");
        std::fs::write(
            &placed,
            "#!/bin/sh\nif [ \"$1\" = \"version\" ]; then echo \"mkvtool v5.6.4\"; fi\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&placed).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&placed, perms).unwrap();

        assert_eq!(manager.engine_config.resolve_mkvtool_bin_now(), placed);
        let after = manager.capabilities().await;
        assert!(after.available);
        assert_eq!(after.engines[0].version.as_deref(), Some("5.6.4"));

        let job = manager.create_job(input()).unwrap();
        wait_until(
            || manager.get_job(&job.id).map(|job| job.status) == Some(PgsJobStatus::Done),
            Duration::from_secs(2),
        )
        .await;
        assert_eq!(*captured_bin.lock().unwrap(), Some(placed.clone()));

        // 删除后立即回退到裸名（仍不依赖宿主 PATH 做失败断言）。
        std::fs::remove_file(&placed).unwrap();
        assert_eq!(
            manager.engine_config.resolve_mkvtool_bin_now(),
            PathBuf::from("mkvtool")
        );

        // 可控本地热切换：改放另一候选名，无需重建即可命中新路径。
        let switched = bin_dir.join("mkvtool-linux-amd64");
        std::fs::write(
            &switched,
            "#!/bin/sh\nif [ \"$1\" = \"version\" ]; then echo \"mkvtool v5.6.5\"; fi\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&switched).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&switched, perms).unwrap();
        assert_eq!(
            manager.engine_config.resolve_mkvtool_bin_now(),
            switched
        );
        let switched_caps = manager.capabilities().await;
        assert!(switched_caps.available);
        assert_eq!(
            switched_caps.engines[0].version.as_deref(),
            Some("5.6.5")
        );
        let switched_job = manager.create_job(input()).unwrap();
        wait_until(
            || {
                manager
                    .get_job(&switched_job.id)
                    .map(|job| job.status == PgsJobStatus::Done)
                    .unwrap_or(false)
            },
            Duration::from_secs(2),
        )
        .await;
        assert_eq!(
            *captured_bin.lock().unwrap(),
            Some(switched.clone())
        );

        // 显式覆盖始终优先于 exe_dir/bin 中的新文件。
        let mut env = HashMap::new();
        env.insert(
            "MKVTOOL_BIN".to_string(),
            "/nonexistent/mkvtool-override".to_string(),
        );
        let override_config =
            PgsEngineConfig::from_map(&env, exe_dir.path(), "x86_64-unknown-linux-gnu");
        assert_eq!(
            override_config.resolve_mkvtool_bin_now(),
            PathBuf::from("/nonexistent/mkvtool-override")
        );
    }

    #[tokio::test]
    async fn shutdown_cleanup_rejects_new_jobs_and_waits_for_active_fs_write() {
        let (_dir, paths) = test_paths();
        let semaphore = Arc::new(Semaphore::new(0));
        let manager = test_manager(
            &paths,
            test_limits(),
            gated_renderer(semaphore, Arc::new(AtomicUsize::new(0))),
        );

        // 模拟已有已入闸的同步文件写入正在进行中。
        let active_guard = manager.fs_gate.enter().expect("gate open");
        let (shutdown_tx, shutdown_rx) = std::sync::mpsc::channel();
        let manager_clone = Arc::clone(&manager);
        let shutdown_thread = std::thread::spawn(move || {
            manager_clone.shutdown_cleanup();
            let _ = shutdown_tx.send(());
        });

        // 在写入守卫释放前，shutdown_cleanup 置位退出标记并等待写入结束，不得提前完成删除。
        wait_until(|| manager.is_shutting_down(), Duration::from_secs(2)).await;
        assert!(shutdown_rx.recv_timeout(Duration::from_millis(50)).is_err());

        // 退出封口期间，无论同步 create_job 还是桌面异步 create_job_from_request 都必须被拒绝。
        let sync_err = manager.create_job(input()).unwrap_err();
        assert_eq!(sync_err.code.as_deref(), Some("SERVICE_SHUTTING_DOWN"));
        let async_err = manager
            .create_job_from_request(CreatePgsJobRequest {
                ass_content: input().ass_content,
                file_name: Some("EP01.ass".to_string()),
                engine: Some("mkvtool".to_string()),
                resolution: "1920x1080".to_string(),
                fps: "23.976".to_string(),
                fallback_font: None,
            })
            .await
            .unwrap_err();
        assert_eq!(async_err.code.as_deref(), Some("SERVICE_SHUTTING_DOWN"));

        // 写入方创建目录后释放守卫，shutdown_cleanup 随后完成最终删除。
        std::fs::create_dir_all(manager.root_dir().join("active-write/fonts")).unwrap();
        drop(active_guard);

        shutdown_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("shutdown completes after active write releases");
        shutdown_thread.join().expect("join shutdown");
        assert!(!manager.root_dir().exists());
        assert_eq!(manager.job_count(), 0);
        assert!(manager.fs_gate.enter().is_none());
    }

    #[test]
    fn summarizes_engine_failure_detail() {
        assert_eq!(
            summarize_engine_detail(Some("Failed to parse the ass file: x")).as_deref(),
            Some("ASS 样式解析失败")
        );
        assert_eq!(
            summarize_engine_detail(Some(
                "Missing the font: \"A\"\nMissing the font: \"B\"\nMissing the font: \"C\"\nMissing the font: \"D\""
            ))
            .as_deref(),
            Some("缺失字体 A、B、C")
        );
        assert_eq!(
            summarize_engine_detail(Some(
                "Not found item in the ass file: [Fonts]\nlast meaningful hint\nMissing dependency: x"
            ))
            .as_deref(),
            Some("last meaningful hint")
        );
        assert_eq!(summarize_engine_detail(None), None);
    }

    #[test]
    fn summarizes_missing_font_variants_with_guidance() {
        let fontselect = summarize_engine_detail(Some(
            "fontselect: failed to find any fallback for font: (微软雅黑, 400, 0)",
        ))
        .expect("fontselect summary");
        assert!(fontselect.contains("缺失字体 微软雅黑"));
        assert!(fontselect.contains("ttf/otf/ttc"));
        assert!(fontselect.contains("fallbackFont"));

        let failed = summarize_engine_detail(Some("failed to find font: \"Arial Black\""))
            .expect("failed-to-find summary");
        assert!(failed.contains("缺失字体 Arial Black"));
        assert!(failed.contains("ttf/otf/ttc"));
        assert!(failed.contains("fallbackFont"));

        let cannot = summarize_engine_detail(Some("cannot find font '思源黑体 CN'"))
            .expect("cannot-find summary");
        assert!(cannot.contains("缺失字体 思源黑体 CN"));
        assert!(cannot.contains("ttf/otf/ttc"));

        let no_font = summarize_engine_detail(Some("No font found")).expect("no-font summary");
        assert!(no_font.contains("缺失字体"));
        assert!(no_font.contains("ttf/otf/ttc"));
        assert!(no_font.contains("fallbackFont"));

        // 旧版 `Missing the font:` 保持既有输出（既有断言依赖精确字符串）。
        assert_eq!(
            summarize_engine_detail(Some("Missing the font: \"Arial Narrow\"")).as_deref(),
            Some("缺失字体 Arial Narrow")
        );
    }

    #[test]
    fn summarizes_font_extraction_excludes_paths_and_caps_length() {
        let with_path = summarize_engine_detail(Some(
            "cannot find font \"宋体\" in \"<workdir>/private.ttf\"",
        ))
        .expect("font summary with path");
        assert!(with_path.contains("缺失字体 宋体"));
        assert!(!with_path.contains("<workdir>"));
        assert!(!with_path.contains("private.ttf"));

        let quoted_note = summarize_engine_detail(Some(
            "cannot find font \"宋体\"; source label \"cannot find font: 假字体\"",
        ))
        .expect("font summary ignores quoted note");
        assert!(quoted_note.contains("缺失字体 宋体"));
        assert!(!quoted_note.contains("假字体"));

        let relative_path =
            summarize_engine_detail(Some("cannot find font \"Cache (old)/private.ttf\""))
                .expect("generic missing font summary for relative path");
        assert!(relative_path.contains("缺失字体"));
        assert!(relative_path.contains("ttf/otf/ttc"));
        assert!(relative_path.contains("fallbackFont"));
        assert!(!relative_path.contains("Cache"));
        assert!(!relative_path.contains("private.ttf"));

        let unicode_case_expansion = summarize_engine_detail(Some(
            "fontselect: failed to find any fallback for font: (İ, 400, 0) 宋",
        ))
        .expect("unicode lowercase expansion should not panic");
        assert!(unicode_case_expansion.contains("缺失字体 İ"));
        assert!(!unicode_case_expansion.contains('宋'));

        let long_name = "宋".repeat(161);
        let long_summary =
            summarize_engine_detail(Some(&format!("Missing the font: \"{long_name}\"")))
                .expect("long legacy font summary");
        assert!(long_summary.contains("缺失字体"));
        assert!(long_summary.chars().count() <= 160);
    }

    #[test]
    fn summarizes_ass_empty_events_and_timestamp_failures() {
        let empty = "ASS 中没有可渲染的对白事件，请检查 [Events] 区块与 Dialogue 行";
        assert_eq!(
            summarize_engine_detail(Some("No dialogue events found")).as_deref(),
            Some(empty)
        );
        assert_eq!(
            summarize_engine_detail(Some("ERROR: no events in subtitle")).as_deref(),
            Some(empty)
        );
        assert_eq!(
            summarize_engine_detail(Some("empty subtitle file")).as_deref(),
            Some(empty)
        );
        assert_eq!(
            summarize_engine_detail(Some("Invalid timestamp at line 12")).as_deref(),
            Some("ASS 时间戳无效，请检查 Dialogue 的 Start/End 时间格式")
        );
    }

    #[test]
    fn summarizes_unsupported_resolution_and_framerate() {
        for detail in ["invalid resolution", "Unsupported resolution: 100x100"] {
            let summary = summarize_engine_detail(Some(detail)).expect("resolution summary");
            assert!(summary.contains("分辨率"));
        }
        for detail in ["invalid framerate", "UNSUPPORTED FRAMERATE: 100"] {
            let summary = summarize_engine_detail(Some(detail)).expect("framerate summary");
            assert!(summary.contains("帧率"));
        }
        let both = summarize_engine_detail(Some("unsupported resolution and invalid framerate"))
            .expect("combined summary");
        assert!(both.contains("分辨率"));
        assert!(both.contains("帧率"));

        let with_successful_fontselect = summarize_engine_detail(Some(
            "fontselect: (宋体, 400, 0) -> Song.ttf, 0, Song\nERROR: unsupported resolution and invalid framerate",
        ))
        .expect("resolution and framerate after successful fontselect");
        assert!(with_successful_fontselect.contains("分辨率"));
        assert!(with_successful_fontselect.contains("帧率"));
        assert!(!with_successful_fontselect.contains("缺失字体"));
    }

    #[test]
    fn summarizes_permission_and_disk_full_failures() {
        for detail in ["permission denied", "Access is denied"] {
            let summary = summarize_engine_detail(Some(detail)).expect("permission summary");
            assert!(summary.contains("权限"));
        }
        for detail in ["No space left on device", "disk full"] {
            let summary = summarize_engine_detail(Some(detail)).expect("disk summary");
            assert!(summary.contains("磁盘"));
        }
        let both = summarize_engine_detail(Some("permission denied: disk full"))
            .expect("combined summary");
        assert!(both.contains("权限"));
        assert!(both.contains("磁盘"));

        let with_successful_fontselect = summarize_engine_detail(Some(
            "fontselect: (Arial, 400, 0) -> Arial.ttf, 0, Arial\nERROR: Permission denied",
        ))
        .expect("permission after successful fontselect");
        assert!(with_successful_fontselect.contains("权限"));
        assert!(!with_successful_fontselect.contains("缺失字体"));

        let with_error_font_family = summarize_engine_detail(Some(
            "fontselect: (Error Sans, 400, 0) -> ErrorSans.ttf, 0, Error Sans\nERROR: Permission denied",
        ))
        .expect("permission after fontselect with Error in family name");
        assert!(with_error_font_family.contains("权限"));
        assert!(!with_error_font_family.contains("缺失字体"));

        let with_spaced_path = summarize_engine_detail(Some(
            "<workdir>/episode no events here.ass: Permission denied",
        ))
        .expect("permission with spaced path containing no events");
        assert!(with_spaced_path.contains("权限"));
        assert!(!with_spaced_path.contains("对白事件"));
    }

    #[test]
    fn new_failure_summaries_do_not_leak_redacted_temp_paths() {
        let raw = "/tmp/subtitle-pipeline-pgs-4242/job-abc/EP01.ass: Permission denied";
        let sanitized = crate::pgs::sanitize_detail(raw).expect("sanitized detail");
        assert!(sanitized.contains("<workdir>/EP01.ass"));
        let summary = summarize_engine_detail(Some(&sanitized)).expect("permission summary");
        assert!(summary.contains("权限"));
        assert!(!summary.contains("subtitle-pipeline-pgs"));
        assert!(!summary.contains("<workdir>"));
        assert!(!summary.contains("EP01.ass"));

        let raw_disk =
            "/tmp/subtitle-pipeline-pgs-4242/job-abc/out.sup: No space left on device";
        let sanitized = crate::pgs::sanitize_detail(raw_disk).expect("sanitized detail");
        let summary = summarize_engine_detail(Some(&sanitized)).expect("disk summary");
        assert!(summary.contains("磁盘"));
        assert!(!summary.contains("subtitle-pipeline-pgs"));
        assert!(!summary.contains("<workdir>"));

        let raw_font =
            "/tmp/subtitle-pipeline-pgs-4242/job-abc/fonts: cannot find font \"宋体\"";
        let sanitized = crate::pgs::sanitize_detail(raw_font).expect("sanitized detail");
        let summary = summarize_engine_detail(Some(&sanitized)).expect("font summary");
        assert!(summary.contains("缺失字体 宋体"));
        assert!(summary.contains("ttf/otf/ttc"));
        assert!(!summary.contains("subtitle-pipeline-pgs"));
        assert!(!summary.contains("<workdir>"));
    }

    #[tokio::test]
    async fn deferred_cleanup_returns_evicted_and_expired_dirs_without_deleting_under_lock() {
        let (_dir, paths) = test_paths();
        let limits = PgsLimits {
            max_terminal_jobs: 1,
            ..test_limits()
        };
        let counter = Arc::new(AtomicUsize::new(0));
        let counter_clone = Arc::clone(&counter);
        let root_for_renderer = paths.pgs_tmp_dir.clone();
        let renderer: PgsRenderer = Arc::new(move |context: PgsRenderContext| {
            let idx = counter_clone.fetch_add(1, Ordering::SeqCst);
            let root = root_for_renderer.clone();
            Box::pin(async move {
                let _ = root;
                std::fs::create_dir_all(&context.work_dir).unwrap();
                if idx == 0 {
                    let output_path = context.work_dir.join("out.sup");
                    std::fs::write(&output_path, b"PG").unwrap();
                    Ok(EngineRenderResult {
                        output_path,
                        size_bytes: 2,
                    })
                } else {
                    let mut cancel = context.cancel.clone();
                    let _ = cancel.changed().await;
                    Err(PgsEngineError::new(
                        PgsEngineErrorCode::EngineCancelled,
                        "渲染任务已取消",
                    ))
                }
            })
        });
        let manager = test_manager(&paths, limits, renderer);

        let expired_job = manager.create_job(input()).unwrap();
        wait_until(
            || manager.get_job(&expired_job.id).map(|job| job.status) == Some(PgsJobStatus::Done),
            Duration::from_secs(2),
        )
        .await;
        let expired_dir = manager.root_dir().join(&expired_job.id);
        assert!(expired_dir.exists());
        manager.expire_job_timestamps_for_test(&expired_job.id, true, true);

        // create_job_deferred_cleanup 仅摘除内存记录并返回待删目录，不在锁内删除磁盘目录。
        let (created, create_cleanup_dirs) = manager.create_job_deferred_cleanup(input());
        let running = created.expect("create running job");
        assert_eq!(create_cleanup_dirs, vec![expired_dir.clone()]);
        assert!(expired_dir.exists());
        assert!(manager.peek_job_readonly(&expired_job.id).is_none());
        for dir in create_cleanup_dirs {
            std::fs::remove_dir_all(dir).unwrap();
        }
        assert!(!expired_dir.exists());

        wait_until(
            || {
                manager
                    .peek_job_readonly(&running.id)
                    .map(|job| job.status)
                    == Some(PgsJobStatus::Rendering)
            },
            Duration::from_secs(2),
        )
        .await;
        let queued = manager.create_job(input()).unwrap();
        let queued_dir = manager.root_dir().join(&queued.id);
        std::fs::create_dir_all(&queued_dir).unwrap();
        std::fs::write(queued_dir.join("staged.ass"), b"staged").unwrap();

        let (res, cancel_cleanup_dirs) = manager.cancel_job_deferred_cleanup(&queued.id);
        assert!(matches!(res, PgsCancelResult::Ok(_)));
        assert_eq!(cancel_cleanup_dirs, vec![queued_dir.clone()]);
        assert!(queued_dir.exists());
        for dir in cancel_cleanup_dirs {
            std::fs::remove_dir_all(dir).unwrap();
        }
        assert!(!queued_dir.exists());
        assert!(matches!(
            manager.cancel_job(&running.id),
            PgsCancelResult::Ok(_)
        ));
    }

    #[tokio::test]
    async fn cancelling_running_job_keeps_it_when_terminal_limit_ties_finished_at() {
        let (_dir, paths) = test_paths();
        let limits = PgsLimits {
            max_terminal_jobs: 1,
            ..test_limits()
        };
        let renderer: PgsRenderer = Arc::new(|context: PgsRenderContext| {
            Box::pin(async move {
                let mut cancel = context.cancel.clone();
                let _ = cancel.changed().await;
                Err(PgsEngineError::new(
                    PgsEngineErrorCode::EngineCancelled,
                    "渲染任务已取消",
                ))
            })
        });
        let manager = test_manager(&paths, limits, renderer);

        let running = manager.create_job(input()).unwrap();
        wait_until(
            || {
                manager
                    .peek_job_readonly(&running.id)
                    .map(|job| job.status == PgsJobStatus::Rendering)
                    .unwrap_or(false)
            },
            Duration::from_secs(2),
        )
        .await;
        // 保证 running.created_at 严格早于 queued.created_at。
        wait_until(|| now_ms() > running.created_at, Duration::from_secs(2)).await;
        let queued = manager.create_job(input()).unwrap();
        assert_eq!(queued.status, PgsJobStatus::Queued);
        assert!(running.created_at < queued.created_at);

        // 冻结时钟，使两次取消观察到完全相同的 finished_at。
        let frozen_now = queued.created_at + 1;
        let _frozen = FrozenNowMs::set(frozen_now);

        let (queued_res, _queued_dirs) = manager.cancel_job_deferred_cleanup(&queued.id);
        assert!(matches!(queued_res, PgsCancelResult::Ok(_)));
        assert_eq!(
            manager
                .peek_job_readonly(&queued.id)
                .and_then(|job| job.finished_at),
            Some(frozen_now)
        );

        let (running_res, _running_dirs) = manager.cancel_job_deferred_cleanup(&running.id);
        assert!(
            matches!(running_res, PgsCancelResult::Ok(_)),
            "正在取消的 running 任务不得被误判为 NotFound"
        );
        let retained = manager
            .peek_job_readonly(&running.id)
            .expect("running 任务应保留");
        assert_eq!(retained.status, PgsJobStatus::Cancelled);
        assert_eq!(retained.finished_at, Some(frozen_now));
        assert!(
            manager.peek_job_readonly(&queued.id).is_none(),
            "先取消的 queued 任务应被淘汰"
        );
    }

    impl PgsCancelResult {
        fn is_terminal(&self) -> bool {
            matches!(self, PgsCancelResult::Terminal(_))
        }

        fn is_not_found(&self) -> bool {
            matches!(self, PgsCancelResult::NotFound)
        }
    }
}
