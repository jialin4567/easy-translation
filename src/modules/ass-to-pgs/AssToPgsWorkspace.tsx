'use client';

import { Link } from 'react-router-dom';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePipelineUi } from '@/components/PipelineUiContext';
import { isTauriRuntime } from '@/lib/tauri';
import { ToastContainer, useToast } from '@/components/Toast';
import { exportPgsSup, PgsApiError } from './lib/api';
import type { PgsEngineId, PgsFps, PgsResolution } from './lib/api';
import { formatElapsed, resolutionLabel, toEpochMs } from './lib/format';
import { usePgsCapabilities } from './hooks/usePgsCapabilities';
import { useRelayAssFiles } from './hooks/useRelayAssFiles';
import { useFontCheck } from './hooks/useFontCheck';
import { usePgsJob } from './hooks/usePgsJob';
import { NoEngineBanner } from './components/NoEngineBanner';
import { CapabilityPanel } from './components/CapabilityPanel';
import { RenderParamsPanel } from './components/RenderParamsPanel';
import { PrereqNav } from './components/PrereqNav';
import { InputSourceCard } from './components/InputSourceCard';
import { PgsVideoPreviewCard } from './components/PgsVideoPreviewCard';
import { FontCheckCard } from './components/FontCheckCard';
import type { MissingFontStrategy } from './components/FontCheckCard';
import { JobStatusCard } from './components/JobStatusCard';
import { JobResultCard } from './components/JobResultCard';
import { JobHistoryList } from './components/JobHistoryList';
import { RenderActionBar } from './components/RenderActionBar';

function engineSummary(engine: PgsEngineId | null): string {
  return engine ?? '无引擎';
}

function paramLabel(resolution: PgsResolution, fps: PgsFps): string {
  return `${resolutionLabel(resolution)} · ${fps} fps`;
}

export interface PgsJobBinding {
  fileId: string;
  content: string;
}

export interface PgsJobMatchCandidate {
  id: string;
  fileName: string;
  status: string;
  artifactExpired?: boolean;
  expiresAt: number | string | null;
}

export interface AssFileMatchCandidate {
  id: string;
  fileName: string;
  content: string;
}

/**
 * 解析当前选中 ASS 可关联的已完成 PGS 任务 ID（纯函数，便于单测）。
 * - 有会话内绑定的任务必须同时匹配文件 ID 与内容，避免同名改内容误关联旧 `.sup`；
 * - 无绑定（如跨刷新恢复的历史记录）按文件名兜底匹配。
 */
export function resolveCompletedJobIdForAssFile(
  selected: AssFileMatchCandidate | null,
  snapshot: PgsJobMatchCandidate | null,
  history: readonly PgsJobMatchCandidate[],
  now: number,
  jobBindings: Readonly<Record<string, PgsJobBinding>>,
): string | null {
  if (!selected) return null;
  const isAvailable = (item: PgsJobMatchCandidate) => {
    if (item.status !== 'done' || item.artifactExpired) return false;
    const binding = jobBindings[item.id];
    if (binding) {
      if (binding.fileId !== selected.id || binding.content !== selected.content) return false;
    } else if (item.fileName !== selected.fileName) {
      return false;
    }
    const expires = toEpochMs(item.expiresAt);
    return expires === null || expires > now;
  };
  if (snapshot && isAvailable(snapshot)) return snapshot.id;
  const historyMatch = history.find((entry) => isAvailable(entry));
  return historyMatch?.id ?? null;
}

export function AssToPgsWorkspace() {
  const { toasts, pushToast, dismissToast } = useToast();
  const { markStepStatus, setHeaderActions, clearHeaderActions } = usePipelineUi();
  const capabilities = usePgsCapabilities();
  const caps = capabilities.data;
  const relay = useRelayAssFiles(pushToast, caps?.limits.maxAssBytes ?? null);
  const selected = relay.selectedFile;
  const meta = selected?.meta ?? null;
  const fontCheck = useFontCheck(
    meta,
    selected?.content ?? '',
    caps?.fontCheckAvailable ?? false,
    pushToast,
    capabilities.retry,
  );
  const job = usePgsJob(pushToast);
  // 解构稳定回调，供 handleDownload 依赖；直接写 job.markArtifactExpired 会触发
  // react-hooks/exhaustive-deps 的 "missing dependency: job" 警告。
  const markArtifactExpired = job.markArtifactExpired;

  const [engine, setEngine] = useState<PgsEngineId | null>(null);
  const [resolution, setResolution] = useState<PgsResolution | null>(null);
  const [fps, setFps] = useState<PgsFps | null>(null);
  const [fallbackFont, setFallbackFont] = useState('');
  const [strategy, setStrategy] = useState<MissingFontStrategy>('fallback');
  const [ignoreConfirmed, setIgnoreConfirmed] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const renderLockRef = useRef(false);
  const [jobBindings, setJobBindings] = useState<Record<string, PgsJobBinding>>({});
  const jobBindingsRef = useRef<Record<string, PgsJobBinding>>({});
  const pendingBindingRef = useRef<PgsJobBinding | null>(null);

  // 任务快照出现/切换时，把提交时暂存的源文件绑定落到对应 jobId。
  const snapshotJobId = job.state.snapshot?.id ?? null;
  useEffect(() => {
    const pending = pendingBindingRef.current;
    if (!snapshotJobId || !pending) return;
    if (jobBindingsRef.current[snapshotJobId]) {
      pendingBindingRef.current = null;
      return;
    }
    const next = { ...jobBindingsRef.current, [snapshotJobId]: pending };
    jobBindingsRef.current = next;
    setJobBindings(next);
    pendingBindingRef.current = null;
  }, [snapshotJobId]);

  const engines = caps?.engines ?? [];
  const mkvtoolEngine = engines.find((item) => item.id === 'mkvtool') ?? null;
  const effectiveEngine =
    engine ?? caps?.defaultEngine ?? engines.find((item) => item.available)?.id ?? engines[0]?.id ?? null;
  const engineInfo = engines.find((item) => item.id === effectiveEngine) ?? null;
  const supportedResolutions = engineInfo?.supportedResolutions ?? [];
  const supportedFps = engineInfo?.supportedFps ?? [];
  const effectiveResolution: PgsResolution =
    resolution && supportedResolutions.includes(resolution)
      ? resolution
      : supportedResolutions.includes('1920x1080')
        ? '1920x1080'
        : supportedResolutions[0] ?? '1920x1080';
  const effectiveFps: PgsFps =
    fps && supportedFps.includes(fps)
      ? fps
      : supportedFps.includes('23.976')
        ? '23.976'
        : supportedFps[0] ?? '23.976';

  const missingCount = fontCheck.result?.missing.length ?? 0;

  // 已完成且匹配当前选中 ASS 的任务 ID：刚渲染完成的任务立即解锁真实 PGS 位图预览，
  // 同时兼容从历史记录中恢复已完成任务。
  const completedJobId = useMemo(
    () =>
      resolveCompletedJobIdForAssFile(
        selected,
        job.state.snapshot,
        job.history,
        job.now,
        jobBindings,
      ),
    [job.history, job.now, job.state.snapshot, jobBindings, selected],
  );

  // 默认回退字体：优先内置中文字体（Noto Sans SC），否则任取一款内置字体。
  const preferredFallback = useMemo(() => {
    const fonts = fontCheck.result?.availableFonts ?? [];
    const zh = fonts.find((font) => font.family === 'Noto Sans SC');
    if (zh) return zh.family;
    const builtin = fonts.find((font) => font.source === 'builtin');
    return builtin?.family ?? '';
  }, [fontCheck.result]);

  // 用户未手动选择时使用推荐值（派生值，无需 effect 同步 state）。
  const resolvedFallbackFont = fallbackFont || preferredFallback;

  const fontPolicyLabel = useMemo(() => {
    if (missingCount === 0) return fontCheck.result ? '全部字体已命中' : '字体预检中';
    if (strategy === 'ignore' && ignoreConfirmed) return '忽略缺失字体（播放器默认字体）';
    if (strategy === 'fallback' && resolvedFallbackFont) return `缺失回退 → ${resolvedFallbackFont}`;
    return '缺失字体待处理';
  }, [resolvedFallbackFont, fontCheck.result, ignoreConfirmed, missingCount, strategy]);

  const tooLarge =
    meta !== null && caps !== null && meta.byteLength > caps.limits.maxAssBytes;
  const hasEngine = caps?.available === true && engineInfo?.available === true;
  const fontPolicyBlocker =
    missingCount === 0
      ? null
      : strategy === 'fallback' && !resolvedFallbackFont
        ? '请选择回退字体，或确认忽略缺失字体'
        : strategy === 'guide'
          ? '请先放入字体并重新预检，或改用回退 / 忽略'
          : strategy === 'ignore' && !ignoreConfirmed
            ? '请勾选「忽略缺失字体并继续」'
            : null;

  const isDesktop = isTauriRuntime();
  let disabledReason: string | null = null;
  if (capabilities.status === 'loading') disabledReason = '正在检测渲染服务…';
  else if (!hasEngine) {
    disabledReason =
      mkvtoolEngine?.reasonCode === 'not_found'
        ? isDesktop
          ? '未找到本机桌面版 mkvtool 引擎文件，请查看顶部提示并放到应用目录 / bin/ / 系统 PATH 后重新检测'
          : '未找到 mkvtool 引擎文件，请查看顶部提示并按说明放置到 bin/ 后重新检测'
        : mkvtoolEngine?.reasonCode === 'exec_failed' || mkvtoolEngine?.reasonCode === 'timeout'
          ? 'mkvtool 已找到但运行出错，请查看顶部提示排查权限 / 杀毒 / 文件完整性'
          : isDesktop
            ? '无可用渲染引擎，请查看顶部提示检查本机桌面版 mkvtool 是否位于应用目录 / bin/ / 系统 PATH'
            : '无可用渲染引擎，请查看顶部提示开启 Docker 渲染依赖';
  } else if (supportedResolutions.length === 0 || supportedFps.length === 0)
    disabledReason = '所选引擎未声明支持的画幅 / 帧率';
  else if (!selected) disabledReason = '请先载入 ASS 文件';
  else if (!meta?.ok) disabledReason = meta?.error ?? '当前 ASS 不是有效文件';
  else if (tooLarge) disabledReason = 'ASS 体积超过服务端上限';
  else if (job.hasActiveJob || job.state.requestPending) disabledReason = '已有渲染任务进行中';
  else if (fontPolicyBlocker) disabledReason = fontPolicyBlocker;

  const handleRender = useCallback(() => {
    if (renderLockRef.current || !selected || !meta?.ok || !effectiveEngine) return;
    if (disabledReason) {
      pushToast(disabledReason, 'err');
      return;
    }
    renderLockRef.current = true;
    pendingBindingRef.current = { fileId: selected.id, content: selected.content };
    void job
      .submit({
        assContent: selected.content,
        fileName: selected.fileName,
        engine: effectiveEngine,
        resolution: effectiveResolution,
        fps: effectiveFps,
        fallbackFont:
          missingCount > 0 && strategy === 'fallback' && resolvedFallbackFont
            ? resolvedFallbackFont
            : undefined,
      })
      .finally(() => {
        renderLockRef.current = false;
      });
  }, [
    disabledReason,
    effectiveEngine,
    effectiveFps,
    effectiveResolution,
    job,
    meta?.ok,
    missingCount,
    pushToast,
    resolvedFallbackFont,
    selected,
    strategy,
  ]);

  const handleDownload = useCallback(
    async (id: string, fileName: string) => {
      if (downloadingId) return;
      setDownloadingId(id);
      try {
        const result = await exportPgsSup(id, fileName);
        if (result === 'saved') pushToast(`已下载 ${fileName}`, 'ok');
      } catch (error) {
        // 404/410 是“记录/产物已清理”而不是网络或权限问题：直接展示服务端文案，
        // 不要套上「下载失败」前缀，避免误解成渲染失败。
        if (error instanceof PgsApiError && error.status === 410) {
          // 产物已被 TTL 清理：同步本地状态，让下载按钮立即置灰并提示重新渲染。
          markArtifactExpired(id);
          pushToast('产物已过期，请重新渲染', 'err');
        } else if (error instanceof PgsApiError && error.status === 404) {
          pushToast(error.message, 'err');
        } else {
          pushToast(`下载失败：${error instanceof Error ? error.message : String(error)}`, 'err');
        }
      } finally {
        setDownloadingId(null);
      }
    },
    [downloadingId, markArtifactExpired, pushToast],
  );

  const handleArtifactExpired = useCallback(
    (jobId: string) => {
      markArtifactExpired(jobId);
      pushToast('产物已过期，请重新渲染', 'err');
    },
    [markArtifactExpired, pushToast],
  );

  const handleRetryHistory = useCallback(
    (entry: { fileName: string; engine: PgsEngineId; resolution: PgsResolution; fps: PgsFps }) => {
      if (job.hasActiveJob || job.state.requestPending) {
        pushToast('已有渲染任务进行中，请等待结束或先取消', 'err');
        return;
      }
      if (!selected || selected.fileName !== entry.fileName) {
        pushToast('请先载入该任务对应的 ASS 文件后再重试', 'err');
        return;
      }
      if (!caps?.engines.some((item) => item.id === entry.engine && item.available)) {
        pushToast('该历史任务使用的引擎当前不可用，请改选可用引擎后重新渲染', 'err');
        return;
      }
      if (!meta?.ok) {
        pushToast(meta?.error ?? '当前 ASS 不是有效文件，无法重试', 'err');
        return;
      }
      if (tooLarge) {
        pushToast('ASS 体积超过服务端上限，无法重试', 'err');
        return;
      }
      if (fontPolicyBlocker) {
        pushToast(fontPolicyBlocker, 'err');
        return;
      }
      setEngine(entry.engine);
      setResolution(entry.resolution);
      setFps(entry.fps);
      pendingBindingRef.current = { fileId: selected.id, content: selected.content };
      void job.submit({
        assContent: selected.content,
        fileName: selected.fileName,
        engine: entry.engine,
        resolution: entry.resolution,
        fps: entry.fps,
        fallbackFont:
          missingCount > 0 && strategy === 'fallback' && resolvedFallbackFont
            ? resolvedFallbackFont
            : undefined,
      });
    },
    [
      caps,
      fontPolicyBlocker,
      job,
      meta,
      missingCount,
      pushToast,
      resolvedFallbackFont,
      selected,
      strategy,
      tooLarge,
    ],
  );

  // 切换文件时清除上一文件遗留的“忽略缺失字体”确认。
  const selectedId = selected?.id ?? null;
  useEffect(() => {
    queueMicrotask(() => setIgnoreConfirmed(false));
  }, [selectedId]);

  useEffect(() => {
    markStepStatus(
      'ass-to-pgs',
      job.state.snapshot?.status === 'done',
      relay.files.length,
    );
  }, [job.state.snapshot?.status, markStepStatus, relay.files.length]);

  useEffect(() => {
    setHeaderActions({
      ownerPath: '/ass-to-pgs',
      primary: (
        <Link
          to="/srt-to-ass"
          className="rounded-md border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-semibold text-fg-dim transition-colors hover:border-accent/60 hover:text-accent"
        >
          ← 回到第 3 步
        </Link>
      ),
      menu: [{ label: '重新检测渲染服务', onSelect: capabilities.retry }],
    });
  }, [capabilities.retry, setHeaderActions]);

  useEffect(() => () => clearHeaderActions('/ass-to-pgs'), [clearHeaderActions]);

  const banner =
    capabilities.status === 'error'
      ? {
          kind: capabilities.failureKind ?? 'fetch-failed',
          message: capabilities.message,
          retrying: capabilities.retrying,
          onRetry: capabilities.retry,
          mkvtool: null,
        }
      : caps && !caps.available
        ? {
            kind: 'no-engine' as const,
            message: null,
            retrying: capabilities.retrying,
            onRetry: capabilities.retry,
            mkvtool: mkvtoolEngine,
          }
        : null;

  const selectedTooLarge = tooLarge;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden compact:overflow-y-auto">
      {banner && <NoEngineBanner {...banner} />}
      <div className="flex min-h-0 flex-1 overflow-hidden compact:flex-none compact:flex-col compact:overflow-visible">
        <aside className="w-[21.5rem] shrink-0 overflow-y-auto border-r border-line bg-panel px-5 py-5 compact:w-full compact:border-b compact:border-r-0 compact:overflow-visible">
          <details open className="group">
            <summary className="hidden cursor-pointer list-none items-center justify-between text-[0.875rem] font-semibold text-fg compact:flex">
              渲染服务
              <span aria-hidden="true" className="text-fg-faint transition-transform group-open:rotate-90">
                ▸
              </span>
            </summary>
            <CapabilityPanel
              status={capabilities.status}
              data={caps}
              failureKind={capabilities.failureKind}
              message={capabilities.message}
              retrying={capabilities.retrying}
              onRetry={capabilities.retry}
            />
          </details>

          <details open className="group mt-5 border-t border-line-soft pt-4">
            <summary className="hidden cursor-pointer list-none items-center justify-between text-[0.875rem] font-semibold text-fg compact:flex">
              渲染参数
              <span aria-hidden="true" className="text-fg-faint transition-transform group-open:rotate-90">
                ▸
              </span>
            </summary>
            <RenderParamsPanel
              capabilities={caps}
              disabled={!hasEngine}
              engine={effectiveEngine}
              onEngineChange={(next) => {
                setEngine(next);
                setResolution(null);
                setFps(null);
              }}
              supportedResolutions={supportedResolutions}
              supportedFps={supportedFps}
              resolution={effectiveResolution}
              onResolutionChange={setResolution}
              fps={effectiveFps}
              onFpsChange={setFps}
              playRes={meta?.playResX && meta.playResY ? { x: meta.playResX, y: meta.playResY } : null}
              fallbackFont={resolvedFallbackFont}
              availableFonts={fontCheck.result?.availableFonts ?? []}
              onGoFallback={() => {
                setStrategy('fallback');
                document.getElementById('pgs-font-check')?.scrollIntoView({
                  behavior: 'smooth',
                  block: 'start',
                });
              }}
            />
          </details>

          <details open className="group mt-5 border-t border-line-soft pt-4">
            <summary className="hidden cursor-pointer list-none items-center justify-between text-[0.875rem] font-semibold text-fg compact:flex">
              前置步骤
              <span aria-hidden="true" className="text-fg-faint transition-transform group-open:rotate-90">
                ▸
              </span>
            </summary>
            <PrereqNav />
          </details>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden compact:flex-none compact:overflow-visible">
          <header className="shrink-0 bg-panel px-7 pb-3 pt-5 compact:px-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h1 className="font-serif text-[1.5rem] font-bold tracking-tight text-fg">ASS 转 PGS</h1>
              <span className="text-[0.75rem] text-fg-faint">
                {relay.files.length > 0 ? `${relay.files.length} 个 ASS · v1 一次渲染一个` : '等待输入 ASS'}
              </span>
            </div>
            <p className="mt-1 max-w-3xl text-[0.8125rem] leading-relaxed text-fg-dim">
              把第 3 步导出的 .ass 渲染为 Blu-ray PGS 图形字幕 .sup；原 ASS 保持不变。
            </p>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-7 pb-6 pt-1 compact:flex-none compact:overflow-visible compact:px-4 compact:pb-24">
            <div className="mx-auto flex w-full max-w-[64rem] flex-col gap-3">
              <InputSourceCard
                files={relay.files}
                selectedId={relay.selectedId}
                maxBytes={caps?.limits.maxAssBytes ?? null}
                onSelect={relay.selectFile}
                onUpload={relay.ingestFiles}
                onRemove={relay.removeFile}
              />
              <PgsVideoPreviewCard
                assContent={selected?.content ?? null}
                targetResolution={effectiveResolution}
                completedJobId={completedJobId}
                fileName={selected?.fileName ?? null}
                onArtifactExpired={handleArtifactExpired}
              />
              <FontCheckCard
                status={fontCheck.status}
                result={fontCheck.result}
                source={fontCheck.source}
                error={fontCheck.error}
                rescanning={fontCheck.rescanning}
                serverCheckAvailable={caps?.fontCheckAvailable ?? false}
                onRecheck={() => void fontCheck.runCheck()}
                onRescanFonts={() => void fontCheck.rescanFonts()}
                strategy={strategy}
                onStrategyChange={(next) => {
                  setStrategy(next);
                  if (next !== 'ignore') setIgnoreConfirmed(false);
                }}
                fallbackFont={resolvedFallbackFont}
                onFallbackChange={setFallbackFont}
                ignoreConfirmed={ignoreConfirmed}
                onIgnoreConfirmedChange={setIgnoreConfirmed}
              />
              <JobStatusCard
                phase={job.state.phase}
                snapshot={job.state.snapshot}
                error={job.state.error}
                now={job.now}
                timeoutMs={caps?.limits.jobTimeoutMs ?? 0}
                cancelConfirmOpen={job.state.cancelConfirmOpen}
                cancelPending={job.state.cancelPending}
                onOpenCancel={job.openCancel}
                onDismissCancel={job.dismissCancel}
                onConfirmCancel={job.confirmCancel}
              />
              <JobResultCard
                snapshot={job.state.snapshot}
                now={job.now}
                fontPolicyLabel={fontPolicyLabel}
                downloading={downloadingId === job.state.snapshot?.id}
                onDownload={() => {
                  const snapshot = job.state.snapshot;
                  if (snapshot) void handleDownload(snapshot.id, snapshot.outputFileName);
                }}
                onRerender={handleRender}
              />
              <JobHistoryList
                history={job.history}
                now={job.now}
                downloadingId={downloadingId}
                onDownload={(entry) => void handleDownload(entry.id, entry.outputFileName)}
                onRetry={handleRetryHistory}
                onRemove={job.removeHistory}
              />
            </div>
          </div>

          <div className="shrink-0 bg-panel px-7 pb-4 pt-1 compact:sticky compact:bottom-0 compact:z-10 compact:border-t compact:border-line compact:px-4">
            <RenderActionBar
              fileLabel={selected?.fileName ?? '未选择 ASS'}
              paramsLabel={`${engineSummary(effectiveEngine)} · ${paramLabel(effectiveResolution, effectiveFps)}`}
              fontPolicyLabel={fontPolicyLabel}
              disabledReason={disabledReason}
              submitting={job.state.requestPending}
              onRender={handleRender}
            />
            {selectedTooLarge && (
              <p className="mt-1 text-[0.68rem] text-danger-strong">
                当前文件超过 {caps ? `${(caps.limits.maxAssBytes / 1024 / 1024).toFixed(1)} MB` : '上限'}，
                请精简后重试。
              </p>
            )}
            {job.state.phase === 'done' && job.state.snapshot && (
              <p className="mt-1 text-[0.68rem] text-fg-faint">
                已完成 · 耗时 {formatElapsed(job.state.snapshot.elapsedMs)} ·{' '}
                {job.state.snapshot.outputFileName}
              </p>
            )}
          </div>
        </main>
      </div>

      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {job.announce}
      </div>
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
