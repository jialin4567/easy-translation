'use client';

import JSZip from 'jszip';
import { useNavigate } from 'react-router-dom';
import { DragEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePipelineUi } from '@/components/PipelineUiContext';
import { ToastContainer, useToast } from '@/components/Toast';
import {
  getLlmProxyStatusLabel,
  useLlmProxySettingsView,
} from '@/components/LlmProxySettingsSection';
import { CONFIG_IMPORTED_EVENT } from '@/lib/configExportImport';
import { decodeSubtitleBytes, subtitleEncodingLabel } from '@/lib/encoding';
import {
  applySubtitleCleanup,
  applyZhPunctuationRule,
} from '@/lib/subtitlePunctuationRules';
import {
  createHydrationPersistGuard,
  HydrationPersistGuard,
} from '@/lib/llm/hydrationPersistGuard';
import { createId } from '@/lib/id';
import {
  acknowledgeRelayFiles,
  ensurePipelineStoreHydrated,
  getStagedFiles,
  stageFilesForStep,
  usePipelineStore,
} from '@/modules/pipeline/store';
import { createPipelineFile, PipelineFile } from '@/modules/pipeline/types';
import {
  createDefaultLlmProfileStore,
  getActiveLlmProfile,
  getProviderPreset,
  LlmConfig,
  LlmProfileStore,
  LLM_PROFILES_EXTERNAL_UPDATE_EVENT,
  loadLlmProfileStore,
  normalizeLlmApiUrl,
  saveLlmProfileStore,
} from '@/lib/llm/configStore';
import { testLlmConnection } from '@/lib/llm/llmClient';
import { isTauriRuntime } from '@/lib/tauri';
import {
  accumulateLlmUsage,
  BatchRunLogEntry,
  BatchRunStats,
  formatLlmUsageSummary,
  runTranslationBatches,
} from './batchRunner';
import {
  countGlossaryEntries,
  createDefaultGlossaryStore,
  createDefaultPromptTemplateStore,
  getActiveGlossary,
  getActivePromptTemplate,
  GlossaryStore,
  isBuiltInPromptModified,
  loadGlossaryStore,
  loadPromptTemplateStore,
  PromptTemplateStore,
  saveGlossaryStore,
  savePromptTemplateStore,
} from './promptPresets';
import {
  estimateWorstCaseBatchBytes,
  finalizeTranslatedText,
  PROXY_BODY_DEFAULT_LIMIT_BYTES,
  PROXY_BODY_WARNING_THRESHOLD_BYTES,
} from './protocol';
import {
  buildTranslationCacheFingerprint,
  clearAllTranslatorJobs,
  clearTranslationCache,
  countTranslationCache,
  createTranslatorJobPersistScheduler,
  deleteTranslatorJob,
  DEFAULT_TRANSLATOR_PREFERENCES as DEFAULT_PREFS,
  getTranslationCacheBatch,
  loadAllTranslatorJobs,
  loadTranslatorPreferences,
  putTranslationCacheBatch,
  saveTranslatorJob,
  saveTranslatorPreferences,
  TranslatorExportMode,
  TranslatorFileJob,
  TranslatorPreferences,
} from './resumeStore';
import {
  formatPreviewSourceText,
  formatTranslatedSrt,
  FormatTranslatedSrtOptions,
  makeUniqueSrtFilename,
  parseSrtForTranslation,
  TranslateCue,
  TranslateOutputMode,
} from './srtCodec';
import {
  TranslatorSettingsModal,
  TranslatorSettingsTab,
} from './TranslatorSettingsModal';
import { planTranslationRun } from './runPlanning';
import { buildPrimaryRunLabel, buildQueueCtaNote, jobsWithFailedCues } from './translatorUi';

type CueFilter = 'all' | 'failed' | 'pending' | 'done';

const SOURCE_LANGUAGE_OPTIONS = [
  { value: 'auto', label: '自动检测' },
  { value: '英语', label: '英语' },
  { value: '日语', label: '日语' },
  { value: '韩语', label: '韩语' },
  { value: '法语', label: '法语' },
  { value: '德语', label: '德语' },
  { value: '西班牙语', label: '西班牙语' },
  { value: '俄语', label: '俄语' },
] as const;

const TARGET_LANGUAGE_SUGGESTIONS = [
  '简体中文',
  '繁體中文',
  'English',
  '日本語',
  '한국어',
] as const;

const SAMPLE_TRANSLATE_SRT = `1
00:00:01,500 --> 00:00:04,200
{\\an8}We need to leave before sunrise.

2
00:00:05,000 --> 00:00:07,800
<i>Are you sure this map is accurate?</i>

3
00:00:08,500 --> 00:00:11,600
It's the only chance we have left,
so don't look back.

4
00:00:12,400 --> 00:00:15,000
♪ Walking through the midnight rain ♪
`;

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildExportFilename(
  originalName: string,
  mode: TranslateOutputMode,
  template: string,
): string {
  const base = originalName.replace(/\.srt$/i, '');
  const modeToken = mode === 'bilingual' ? 'bilingual' : 'zh';
  const safeTpl = template.trim() || '{name}_{mode}.srt';
  let result = safeTpl
    .replace(/\{name\}/gi, base)
    .replace(/\{mode\}/gi, modeToken);
  if (!result.toLowerCase().endsWith('.srt')) {
    result = `${result}.srt`;
  }
  return result.replace(/[\\/:*?"<>|]+/g, '_');
}

function triggerBlobDownload(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * 创建共享并发信号量：返回 acquire()，每次成功获取得到幂等 release()。
 * 多文件调度与单文件批级并发共用同一实例，确保总在途请求数严格不超过用户设定值。
 */
function createConcurrencySemaphore(limit: number): () => Promise<() => void> {
  const safeLimit = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Array<() => void> = [];

  return () =>
    new Promise<() => void>((resolve) => {
      const grant = () => {
        active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          active--;
          const next = waiters.shift();
          if (next) next();
        });
      };

      if (active < safeLimit) grant();
      else waiters.push(grant);
    });
}

function summarizeCues(cues: readonly TranslateCue[]) {
  let done = 0;
  let failed = 0;
  let pending = 0;
  let translating = 0;
  for (const c of cues) {
    if (c.status === 'done') done++;
    else if (c.status === 'failed') failed++;
    else if (c.status === 'translating') translating++;
    else pending++;
  }
  return { total: cues.length, done, failed, pending, translating };
}

function hasFilePayload(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes('Files');
}

function useHydrationPersistGuard<T>(): HydrationPersistGuard<T> {
  const [guard] = useState<HydrationPersistGuard<T>>(() => createHydrationPersistGuard<T>());
  return guard;
}

export function TranslatorWorkspace() {
  const { toasts, pushToast: showToast, dismissToast } = useToast();
  const { markStepStatus, setHeaderActions, clearHeaderActions } = usePipelineUi();
  const llmProxyView = useLlmProxySettingsView();
  const isDesktopRuntime = isTauriRuntime();
  const proxyStatusLabel = getLlmProxyStatusLabel(llmProxyView, isDesktopRuntime);

  // 多方案大模型配置、全局提示词模板、多术语表（SSR 安全默认 -> 客户端 hydrate）
  const [profileStore, setProfileStore] = useState<LlmProfileStore>(() =>
    createDefaultLlmProfileStore(),
  );
  const [promptStore, setPromptStore] = useState<PromptTemplateStore>(() =>
    createDefaultPromptTemplateStore(),
  );
  const [glossaryStore, setGlossaryStore] = useState<GlossaryStore>(() =>
    createDefaultGlossaryStore(),
  );
  const [prefs, setPrefs] = useState<TranslatorPreferences>(DEFAULT_PREFS);
  // 配置状态与历史任务状态必须分开，避免异步 IndexedDB 回调覆盖刚导入的配置/中转任务。
  const [configHydrated, setConfigHydrated] = useState(false);
  const [jobsHydrated, setJobsHydrated] = useState(false);
  // 初始化与配置导入/桌面 Vault 水合只刷新状态，不触发出保存副作用把旧快照写回权威存储。
  const profileHydrationGuard = useHydrationPersistGuard<LlmProfileStore>();
  const promptHydrationGuard = useHydrationPersistGuard<PromptTemplateStore>();
  const glossaryHydrationGuard = useHydrationPersistGuard<GlossaryStore>();
  const prefsHydrationGuard = useHydrationPersistGuard<TranslatorPreferences>();

  // 设置中心弹窗与侧栏高级折叠
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<TranslatorSettingsTab>('model');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [quickTestResult, setQuickTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  // 多文件翻译队列（IndexedDB 断点续传）
  const [jobs, setJobs] = useState<TranslatorFileJob[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [restoredFromCacheNotice, setRestoredFromCacheNotice] = useState<string | null>(null);
  // 翻译记忆库当前条数（切换输出/后处理免重翻，独立于 jobs 断点）
  const [cachedTranslationCount, setCachedTranslationCount] = useState(0);

  // 视图、空状态直接粘贴、弹窗粘贴
  const [filter, setFilter] = useState<CueFilter>('all');
  const [isDragging, setIsDragging] = useState(false);
  const [emptyPasteDraft, setEmptyPasteDraft] = useState('');
  const [pasteModalOpen, setPasteModalOpen] = useState(false);
  const [pasteName, setPasteName] = useState('pasted_subtitle.srt');
  const [pasteDraft, setPasteDraft] = useState('');

  // 原地编辑译文状态
  const [editingCueId, setEditingCueId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');

  // 运行状态与调度日志
  const [isRunning, setIsRunning] = useState(false);
  const [activeRunningJobIds, setActiveRunningJobIds] = useState<string[]>([]);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [runStats, setRunStats] = useState<BatchRunStats | null>(null);
  const [logs, setLogs] = useState<BatchRunLogEntry[]>([]);
  const [logsOpen, setLogsOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const logSeqRef = useRef(1);
  const incomingConsumedRef = useRef(false);
  const dragDepthRef = useRef(0);
  const navigate = useNavigate();
  const pipelineHydrated = usePipelineStore((state) => state.hydrated);

  // 任意模态弹窗打开时，工作区不接管文件拖拽，避免遮罩与画布高亮叠加。
  const hasOpenModal = pasteModalOpen || settingsOpen;

  const refreshTranslationCacheCount = useCallback(() => {
    void countTranslationCache()
      .then((count) => setCachedTranslationCount(count))
      .catch(() => setCachedTranslationCount(0));
  }, []);

  useEffect(() => {
    refreshTranslationCacheCount();
  }, [refreshTranslationCacheCount]);

  useEffect(() => {
    if (hasOpenModal || isRunning) {
      dragDepthRef.current = 0;
      queueMicrotask(() => setIsDragging(false));
    }
  }, [hasOpenModal, isRunning]);

  // 兜底：拖拽在窗口外结束或窗口失焦时重置，避免全屏遮罩残留。
  useEffect(() => {
    const resetDragState = () => {
      dragDepthRef.current = 0;
      setIsDragging(false);
    };
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('blur', resetDragState);
    return () => {
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('blur', resetDragState);
    };
  }, []);

  // 客户端初始化：同步读取配置，异步加载历史任务（两者互不覆盖）
  useEffect(() => {
    let active = true;
    const loadedProfiles = loadLlmProfileStore();
    const loadedPrefs = loadTranslatorPreferences(DEFAULT_PREFS);
    const loadedPrompts = loadPromptTemplateStore();
    const loadedGlossaries = loadGlossaryStore(loadedPrefs.glossary ?? '');
    profileHydrationGuard.markHydrated(loadedProfiles);
    prefsHydrationGuard.markHydrated(loadedPrefs);
    promptHydrationGuard.markHydrated(loadedPrompts);
    glossaryHydrationGuard.markHydrated(loadedGlossaries);

    queueMicrotask(() => {
      if (!active) return;
      setProfileStore(loadedProfiles);
      setPrefs(loadedPrefs);
      setPromptStore(loadedPrompts);
      setGlossaryStore(loadedGlossaries);
      setConfigHydrated(true);
    });

    void loadAllTranslatorJobs().then((savedJobs) => {
      if (!active) return;
      queueMicrotask(() => {
        if (!active) return;
        if (loadedPrefs.useCache && savedJobs.length > 0) {
          // 仅按 job.id 去重合并历史任务，绝不回写配置状态。
          setJobs((prev) => {
            const existing = new Set(prev.map((job) => job.id));
            return [...prev, ...savedJobs.filter((job) => !existing.has(job.id))];
          });
          setSelectedJobId((curr) => curr ?? savedJobs[0].id);
          const totalDone = savedJobs.reduce(
            (acc, j) => acc + j.cues.filter((c) => c.status === 'done').length,
            0,
          );
          if (totalDone > 0) {
            setRestoredFromCacheNotice(
              `已从本地 IndexedDB 自动恢复 ${savedJobs.length} 个翻译任务（已完成 ${totalDone} 条，继续翻译不会重复计费）`,
            );
          }
        }
        setJobsHydrated(true);
      });
    });

    return () => {
      active = false;
    };
  }, [
    glossaryHydrationGuard,
    prefsHydrationGuard,
    profileHydrationGuard,
    promptHydrationGuard,
  ]);

  // 仅在真实用户编辑（状态对象与最近载入值不同）时持久化，避免挂载/水合/导入回写旧快照。
  useEffect(() => {
    if (!configHydrated) return;
    if (!profileHydrationGuard.shouldPersist(profileStore)) return;
    saveLlmProfileStore(profileStore);
  }, [profileStore, configHydrated, profileHydrationGuard]);

  useEffect(() => {
    if (!configHydrated) return;
    if (!promptHydrationGuard.shouldPersist(promptStore)) return;
    savePromptTemplateStore(promptStore);
  }, [promptStore, configHydrated, promptHydrationGuard]);

  useEffect(() => {
    if (!configHydrated) return;
    if (!glossaryHydrationGuard.shouldPersist(glossaryStore)) return;
    saveGlossaryStore(glossaryStore);
  }, [glossaryStore, configHydrated, glossaryHydrationGuard]);

  useEffect(() => {
    if (!configHydrated) return;
    if (!prefsHydrationGuard.shouldPersist(prefs)) return;
    saveTranslatorPreferences(prefs);
  }, [prefs, configHydrated, prefsHydrationGuard]);

  // 预热跨页中转队列
  useEffect(() => {
    void ensurePipelineStoreHydrated();
  }, []);

  // 配置备份导入后热刷新模型方案 / 提示词 / 术语表 / 翻译偏好
  useEffect(() => {
    const onConfigImported = () => {
      const loadedProfiles = loadLlmProfileStore();
      const loadedPrefs = loadTranslatorPreferences(DEFAULT_PREFS);
      const loadedPrompts = loadPromptTemplateStore();
      const loadedGlossaries = loadGlossaryStore(loadedPrefs.glossary ?? '');
      profileHydrationGuard.markHydrated(loadedProfiles);
      prefsHydrationGuard.markHydrated(loadedPrefs);
      promptHydrationGuard.markHydrated(loadedPrompts);
      glossaryHydrationGuard.markHydrated(loadedGlossaries);
      queueMicrotask(() => {
        setProfileStore(loadedProfiles);
        setPrefs(loadedPrefs);
        setPromptStore(loadedPrompts);
        setGlossaryStore(loadedGlossaries);
        setConfigHydrated(true);
      });
    };
    window.addEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);
    return () => window.removeEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);
  }, [profileHydrationGuard, prefsHydrationGuard, promptHydrationGuard, glossaryHydrationGuard]);

  // 清理页「套用中转站/Key 到翻译页」后，已挂载的翻译工作区立即热刷新连接信息。
  useEffect(() => {
    const onExternalProfileUpdate = () => {
      const loadedProfiles = loadLlmProfileStore();
      profileHydrationGuard.markHydrated(loadedProfiles);
      queueMicrotask(() => setProfileStore(loadedProfiles));
    };
    window.addEventListener(LLM_PROFILES_EXTERNAL_UPDATE_EVENT, onExternalProfileUpdate);
    return () =>
      window.removeEventListener(LLM_PROFILES_EXTERNAL_UPDATE_EVENT, onExternalProfileUpdate);
  }, [profileHydrationGuard]);

  const activeProfile = useMemo(() => getActiveLlmProfile(profileStore), [profileStore]);
  const llmConfig = activeProfile.config;
  const activeProviderPreset = getProviderPreset(llmConfig.providerId);

  const activePrompt = useMemo(() => getActivePromptTemplate(promptStore), [promptStore]);
  const activePromptModified = isBuiltInPromptModified(activePrompt);

  const activeGlossary = useMemo(() => getActiveGlossary(glossaryStore), [glossaryStore]);
  const activeGlossaryCount = countGlossaryEntries(activeGlossary.content);
  const effectiveGlossaryText = glossaryStore.enabled ? activeGlossary.content : '';

  const currentJob = useMemo(
    () => jobs.find((j) => j.id === selectedJobId) ?? jobs[0] ?? null,
    [jobs, selectedJobId],
  );

  const currentCounts = useMemo(
    () => summarizeCues(currentJob?.cues ?? []),
    [currentJob],
  );

  const queueTotals = useMemo(() => {
    let totalFilesWithProgress = 0;
    let totalCues = 0;
    let totalDone = 0;
    let totalFailed = 0;
    let totalPending = 0;
    for (const j of jobs) {
      const s = summarizeCues(j.cues);
      totalCues += s.total;
      totalDone += s.done;
      totalFailed += s.failed;
      totalPending += s.pending + s.translating;
      if (s.done > 0) totalFilesWithProgress++;
    }
    return {
      fileCount: jobs.length,
      totalFilesWithProgress,
      totalCues,
      totalDone,
      totalFailed,
      totalPending,
    };
  }, [jobs]);

  // 预览 / 单文件导出 / 打包 zip / 送入第 3 步统一共用这份选项，杜绝多处拼装不一致。
  const formatOptions = useMemo<FormatTranslatedSrtOptions>(
    () => ({
      bilingualOrder: prefs.bilingualOrder,
      stripBilingualForPositioned: prefs.stripBilingualForPositioned,
      positionedTagScope: prefs.positionedTagScope,
      positionedLineKeep: prefs.positionedLineKeep,
      postRemoveChars: prefs.postRemoveChars,
      targetLanguage: prefs.targetLanguage,
      stripFillerWords: prefs.stripFillerWords,
      ...(prefs.punctuationRulesEnabled
        ? {
            cleanup: prefs.cleanupRule,
            zhPunctuation: prefs.zhPunctuationRule,
            enPunctuation: prefs.enPunctuationRule,
          }
        : {}),
    }),
    [
      prefs.bilingualOrder,
      prefs.stripBilingualForPositioned,
      prefs.positionedTagScope,
      prefs.positionedLineKeep,
      prefs.postRemoveChars,
      prefs.targetLanguage,
      prefs.stripFillerWords,
      prefs.punctuationRulesEnabled,
      prefs.cleanupRule,
      prefs.zhPunctuationRule,
      prefs.enPunctuationRule,
    ],
  );

  const displayTranslatedText = useCallback(
    (cue: TranslateCue): string => {
      const previewOutputMode: TranslateOutputMode =
        prefs.exportMode === 'targetOnly' ? 'targetOnly' : 'bilingual';
      const rulesEnabled = prefs.punctuationRulesEnabled === true;
      const zhRule = rulesEnabled ? prefs.zhPunctuationRule : undefined;
      const cleanupRule = rulesEnabled ? prefs.cleanupRule : undefined;
      let text =
        cue.rawTranslatedText !== undefined
          ? finalizeTranslatedText(
              cue.rawTranslatedText,
              cue.originalText,
              prefs.postRemoveChars,
              prefs.targetLanguage,
              {
                outputMode: zhRule ? 'targetOnly' : previewOutputMode,
                stripFillerWords: prefs.stripFillerWords,
                disablePunctuationNormalization: zhRule !== undefined,
              },
            )
          : cue.translatedText;
      if (cleanupRule) {
        text = applySubtitleCleanup(text, cleanupRule);
      }
      if (zhRule) {
        text = applyZhPunctuationRule(text, zhRule);
      }
      return text;
    },
    [
      prefs.postRemoveChars,
      prefs.targetLanguage,
      prefs.exportMode,
      prefs.stripFillerWords,
      prefs.punctuationRulesEnabled,
      prefs.cleanupRule,
      prefs.zhPunctuationRule,
    ],
  );

  useEffect(() => {
    const completed = queueTotals.totalFilesWithProgress > 0;
    markStepStatus('translate', completed, queueTotals.totalFilesWithProgress);
  }, [queueTotals.totalFilesWithProgress, markStepStatus]);

  // 前端实时单批请求体大小估算（>1.5MB 提前预警）
  const estimatedBatchBytes = useMemo(() => {
    return estimateWorstCaseBatchBytes(currentJob?.cues ?? [], prefs.batchSize, llmConfig, {
      sourceLanguage: prefs.sourceLanguage,
      targetLanguage: prefs.targetLanguage,
      systemPrompt: activePrompt.content,
      glossary: effectiveGlossaryText,
      contextLines: prefs.contextLines,
      contextAfterLines: prefs.contextAfterLines,
      storyContext: prefs.storyContext,
      stripFillerWords: prefs.stripFillerWords,
      postRemoveChars: prefs.postRemoveChars,
    });
  }, [currentJob, prefs, llmConfig, activePrompt.content, effectiveGlossaryText]);

  const isPayloadNearLimit = estimatedBatchBytes >= PROXY_BODY_WARNING_THRESHOLD_BYTES;
  const isPayloadOverLimit = estimatedBatchBytes > PROXY_BODY_DEFAULT_LIMIT_BYTES;

  const filteredCues = useMemo(() => {
    const list = currentJob?.cues ?? [];
    if (filter === 'all') return list;
    if (filter === 'failed') return list.filter((c) => c.status === 'failed');
    if (filter === 'done') return list.filter((c) => c.status === 'done');
    return list.filter((c) => c.status === 'pending' || c.status === 'translating');
  }, [currentJob, filter]);

  const openSettings = (tab: TranslatorSettingsTab) => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const appendLog = useCallback((level: BatchRunLogEntry['level'], message: string) => {
    const id = logSeqRef.current++;
    setLogs((prev) => [...prev.slice(-249), { id, level, message }]);
  }, []);

  const addParsedJob = useCallback(
    (
      name: string,
      text: string,
      encoding: string,
      stableId?: string,
      skipPersist = false,
    ): TranslatorFileJob | null => {
      const parsed = parseSrtForTranslation(text);
      if (parsed.length === 0) return null;
      const now = Date.now();
      const job: TranslatorFileJob = {
        id: stableId ?? createId(),
        name,
        encoding,
        cues: parsed,
        createdAt: now,
        updatedAt: now,
      };
      // 中转接收路径由调用方 await saveTranslatorJob 后再确认，避免未等待的重复写入。
      if (!skipPersist && prefs.useCache) {
        void saveTranslatorJob(job);
      }
      return job;
    },
    [prefs.useCache],
  );

  const handleFilesImport = useCallback(
    async (fileList: FileList | File[]) => {
      const filesArr = Array.from(fileList);
      if (filesArr.length === 0) return;

      const added: TranslatorFileJob[] = [];
      let skipped = 0;
      const failures: string[] = [];

      for (const file of filesArr) {
        if (!file.name.toLowerCase().endsWith('.srt')) {
          skipped++;
          continue;
        }
        try {
          const buf = await file.arrayBuffer();
          const decoded = decodeSubtitleBytes(new Uint8Array(buf));
          const job = addParsedJob(file.name, decoded.text, decoded.encoding);
          if (job) added.push(job);
          else skipped++;
        } catch (err) {
          console.error(`[TranslatorWorkspace] 读取失败：${file.name}`, err);
          const reason = (
            (err instanceof Error ? err.message : String(err ?? '')).trim() || '未知错误'
          ).slice(0, 120);
          failures.push(`${file.name}：${reason}`);
          skipped++;
        }
      }

      if (added.length > 0) {
        setJobs((prev) => [...prev, ...added]);
        setSelectedJobId(added[0].id);
        setFilter('all');
        setFatalError(null);
        setRestoredFromCacheNotice(null);
        const failureHint =
          failures.length > 0 ? `，${failures[0]}${failures.length > 1 ? ' 等' : ''}` : '';
        showToast(
          `已导入 ${added.length} 个 SRT 文件（共 ${added.reduce((s, j) => s + j.cues.length, 0)} 条字幕）${
            skipped > 0 ? `，已忽略 ${skipped} 个无效文件` : ''
          }${failureHint}`,
          'ok',
        );
      } else if (failures.length > 0) {
        showToast(`未导入有效 .srt 字幕文件（${failures[0]}）`, 'err');
      } else {
        showToast('未导入有效 .srt 字幕文件（v1 仅支持 .srt）', 'err');
      }
    },
    [addParsedJob, showToast],
  );

  const handleDragEnter = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (hasOpenModal) return;
      if (!hasFilePayload(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      if (!isRunning) setIsDragging(true);
    },
    [hasOpenModal, isRunning],
  );

  const handleDragOver = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (hasOpenModal) return;
      if (!hasFilePayload(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      dragDepthRef.current = Math.max(1, dragDepthRef.current);
      if (!isRunning && !isDragging) setIsDragging(true);
    },
    [hasOpenModal, isDragging, isRunning],
  );

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    // 仅当指针真正离开工作区时才收起遮罩，子元素间移动不闪烁。
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      dragDepthRef.current = 0;
      setIsDragging(false);
      return;
    }
    if (dragDepthRef.current === 0) return;
    dragDepthRef.current -= 1;
    if (dragDepthRef.current <= 0) {
      dragDepthRef.current = 0;
      setIsDragging(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (hasOpenModal) return;
      const droppedFiles = e.dataTransfer.files.length > 0;
      // 非文件拖拽（文本、链接、内部元素）不拦截，交回浏览器默认行为。
      if (!hasFilePayload(e.dataTransfer) && !droppedFiles) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDragging(false);
      if (isRunning) {
        showToast('翻译运行中请先停止后再导入新文件', 'info');
        return;
      }
      if (droppedFiles) void handleFilesImport(e.dataTransfer.files);
    },
    [handleFilesImport, hasOpenModal, isRunning, showToast],
  );

  const handleImportEmptyPaste = () => {
    const job = addParsedJob('pasted_subtitle.srt', emptyPasteDraft, 'UTF-8');
    if (!job) {
      showToast('未解析到有效 SRT 字幕条目，请确认包含时间码行（如 00:00:01,000 --> 00:00:03,000）', 'err');
      return;
    }
    setJobs((prev) => [...prev, job]);
    setSelectedJobId(job.id);
    setEmptyPasteDraft('');
    setFilter('all');
    showToast(`已导入粘贴字幕（共 ${job.cues.length} 条）`, 'ok');
  };

  const handleLoadSample = () => {
    const job = addParsedJob('sample_dialogue.srt', SAMPLE_TRANSLATE_SRT, 'UTF-8');
    if (!job) return;
    setJobs((prev) => [...prev, job]);
    setSelectedJobId(job.id);
    setFilter('all');
    setRestoredFromCacheNotice(null);
    showToast('已载入示例字幕 sample_dialogue.srt（4 条，含 ASS/HTML 标签与歌词）', 'ok');
  };

  // 自动接收第 1 页经 IndexedDB 送入的翻译队列（两阶段确认 + 幂等去重）
  useEffect(() => {
    if (!configHydrated || !jobsHydrated || !pipelineHydrated || incomingConsumedRef.current) {
      return;
    }
    incomingConsumedRef.current = true;

    void (async () => {
      const incoming = getStagedFiles('translate');
      if (incoming.length === 0) return;

      const existingIds = new Set(jobs.map((job) => job.id));
      const added: TranslatorFileJob[] = [];
      const confirmedIds = new Set<string>();
      let skipped = 0;

      for (const file of incoming) {
        // 同一中转文件 id 只导入一次，刷新窗口既不丢文件也不重复创建任务。
        if (existingIds.has(file.id)) {
          confirmedIds.add(file.id);
          continue;
        }
        const job = addParsedJob(`${file.baseName}.srt`, file.content, 'UTF-8', file.id, true);
        if (job) {
          added.push(job);
          existingIds.add(job.id);
        } else {
          skipped++;
          // 无法解析的文件没有重试价值，直接确认避免中转槽位永久堆积。
          confirmedIds.add(file.id);
        }
      }

      // 两阶段确认：仅把真正落盘（或无需缓存）的任务从槽位移除。
      const accepted: TranslatorFileJob[] = [];
      let persistFailedCount = 0;
      if (prefs.useCache) {
        for (const job of added) {
          if (await saveTranslatorJob(job)) {
            accepted.push(job);
            confirmedIds.add(job.id);
          } else {
            persistFailedCount++;
          }
        }
      } else {
        accepted.push(...added);
        for (const job of added) confirmedIds.add(job.id);
      }

      if (accepted.length > 0) {
        setJobs((prev) => {
          const existing = new Set(prev.map((job) => job.id));
          return [...prev, ...accepted.filter((job) => !existing.has(job.id))];
        });
        setSelectedJobId(accepted[0].id);
        setFilter('all');
        setFatalError(null);
        setRestoredFromCacheNotice(null);
        showToast(
          `已从第 1 页接收 ${accepted.length} 个文件（共 ${accepted.reduce((sum, job) => sum + job.cues.length, 0)} 条字幕），已自动加入翻译队列`,
          'ok',
        );
      } else if (persistFailedCount > 0) {
        showToast(
          `已收到 ${persistFailedCount} 个中转文件，但浏览器本地缓存写入失败（可能处于隐私模式或存储配额不足）。文件已保留在第 2 页中转槽位，本次未加入队列，请检查存储设置后刷新重试。`,
          'err',
        );
      } else if (skipped > 0) {
        showToast('已收到第 1 页中转文件，但未解析到有效 SRT 字幕条目', 'err');
      } else {
        showToast('本次中转文件已在任务队列中，已自动跳过重复导入', 'info');
      }

      if (confirmedIds.size > 0) {
        await acknowledgeRelayFiles('translate', [...confirmedIds]);
      }
    })();
  }, [
    addParsedJob,
    configHydrated,
    jobsHydrated,
    pipelineHydrated,
    prefs.useCache,
    jobs,
    showToast,
  ]);

  const handleRemoveJob = (jobId: string) => {
    if (isRunning) return;
    setJobs((prev) => {
      const next = prev.filter((j) => j.id !== jobId);
      setSelectedJobId((curr) => (curr === jobId ? (next[0]?.id ?? null) : curr));
      return next;
    });
    void deleteTranslatorJob(jobId);
  };

  const handleClearAllJobs = () => {
    if (isRunning || jobs.length === 0) return;
    setJobs([]);
    setSelectedJobId(null);
    setRunStats(null);
    setLogs([]);
    setFatalError(null);
    setRestoredFromCacheNotice(null);
    void clearAllTranslatorJobs();
    showToast('已清空任务队列；翻译记忆缓存已保留，重传同一文件可秒命中', 'info');
  };

  const handleQuickTestConnection = async () => {
    const normalizedUrl = normalizeLlmApiUrl(llmConfig.apiUrl);
    const nextConfig: LlmConfig = { ...llmConfig, apiUrl: normalizedUrl };
    if (normalizedUrl !== llmConfig.apiUrl) {
      setProfileStore((prev) => ({
        ...prev,
        profiles: prev.profiles.map((p) =>
          p.id === activeProfile.id ? { ...p, config: nextConfig } : p,
        ),
      }));
    }

    setTestingConn(true);
    setQuickTestResult(null);
    try {
      const res = await testLlmConnection(nextConfig);
      setQuickTestResult({
        ok: true,
        text: `连接成功（${res.latencyMs}ms）：${res.reply}`,
      });
      showToast(`「${activeProfile.name}」连接成功（${res.latencyMs}ms）：${res.reply}`, 'ok');
    } catch (error) {
      const msg = error instanceof Error ? error.message : '连接测试失败';
      setQuickTestResult({ ok: false, text: msg });
      showToast(msg, 'err');
    } finally {
      setTestingConn(false);
    }
  };

  const validateBeforeRun = (): LlmConfig | null => {
    const normalizedUrl = normalizeLlmApiUrl(llmConfig.apiUrl);
    const activeConfig: LlmConfig = { ...llmConfig, apiUrl: normalizedUrl };
    if (normalizedUrl !== llmConfig.apiUrl) {
      setProfileStore((prev) => ({
        ...prev,
        profiles: prev.profiles.map((p) =>
          p.id === activeProfile.id ? { ...p, config: activeConfig } : p,
        ),
      }));
    }

    if (!activeConfig.apiUrl) {
      showToast('请先在「模型与 API 方案」中填写 API 接口地址', 'err');
      openSettings('model');
      return null;
    }
    if (!activeConfig.model.trim()) {
      showToast('请先在「模型与 API 方案」中填写模型名称', 'err');
      openSettings('model');
      return null;
    }
    if (activeProviderPreset.requiresApiKey && !activeConfig.apiKey.trim()) {
      showToast('请先配置 API Key（点击左侧「更多设置」填写；本地模型可留空）', 'err');
      openSettings('model');
      return null;
    }
    return activeConfig;
  };

  const runJobsQueue = async (
    targetJobs: TranslatorFileJob[],
    onlyIncomplete: boolean,
    bypassCache = false,
  ) => {
    if (targetJobs.length === 0 || isRunning) return;
    const activeConfig = validateBeforeRun();
    if (!activeConfig) return;

    // 翻译记忆缓存：仅在开启「使用翻译缓存」时读写；重译操作通过 bypassCache 跳过读取。
    const translationCache = prefs.useCache
      ? {
          fingerprint: buildTranslationCacheFingerprint({
            sourceLang: prefs.sourceLanguage,
            targetLang: prefs.targetLanguage,
            providerId: activeConfig.providerId,
            baseUrl: normalizeLlmApiUrl(activeConfig.apiUrl),
            model: activeConfig.model,
            systemPrompt: activePrompt.content,
            glossary: effectiveGlossaryText,
            storyContext: prefs.storyContext,
            stripFillerWords: prefs.stripFillerWords,
          }),
          getBatch: getTranslationCacheBatch,
          putBatch: putTranslationCacheBatch,
        }
      : undefined;

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsRunning(true);
    setFatalError(null);
    setEditingCueId(null);
    setRestoredFromCacheNotice(null);

    // IndexedDB 落盘节流：同一 jobId 串行 + leading/trailing 合并，避免千行字幕每批
    // 全量结构化克隆阻塞主线程；文件结束 / 暂停 / 失败时用 force=true 清 timer 并 await 落盘。
    const jobPersister = createTranslatorJobPersistScheduler({
      save: saveTranslatorJob,
      throttleMs: 1500,
    });
    const persistJob = (job: TranslatorFileJob, force = false): Promise<boolean> => {
      if (!prefs.useCache) return Promise.resolve(false);
      return jobPersister.persist(job, force);
    };

    const plan = planTranslationRun(targetJobs, onlyIncomplete, prefs.useCache, (job) => {
      void jobPersister.persist(job, true);
    });
    const preparedJobs = plan.jobs;

    // 多文件调度与每个文件的批级并发共享同一信号量：
    // 单文件时跑满 prefs.concurrency，多文件时总在途请求数仍严格不超过 prefs.concurrency。
    const acquireSlot = createConcurrencySemaphore(prefs.concurrency);

    if (plan.reset) {
      const resetMap = new Map(preparedJobs.map((j) => [j.id, j]));
      setJobs((prev) => prev.map((j) => resetMap.get(j.id) ?? j));
      setLogs([]);
    }

    const aggStats: BatchRunStats = {
      total: preparedJobs.reduce((acc, j) => acc + j.cues.length, 0),
      completed: 0,
      failed: 0,
      apiCalls: 0,
      cacheHits: 0,
      protocolRetries: 0,
      timeoutRetries: 0,
      transientRetries: 0,
      protocolSplits: 0,
      payload413Splits: 0,
      timeout504Splits: 0,
    };

    const perJobStats = new Map<string, BatchRunStats>();
    const syncAggStats = () => {
      const merged: BatchRunStats = {
        total: aggStats.total,
        completed: 0,
        failed: 0,
        apiCalls: 0,
        cacheHits: 0,
        protocolRetries: 0,
        timeoutRetries: 0,
        transientRetries: 0,
        protocolSplits: 0,
        payload413Splits: 0,
        timeout504Splits: 0,
      };
      let mergedUsage: BatchRunStats['usage'];
      for (const s of perJobStats.values()) {
        merged.completed += s.completed;
        merged.failed += s.failed;
        merged.apiCalls += s.apiCalls;
        merged.cacheHits += s.cacheHits;
        merged.protocolRetries += s.protocolRetries;
        merged.timeoutRetries += s.timeoutRetries;
        merged.transientRetries += s.transientRetries;
        merged.protocolSplits += s.protocolSplits;
        merged.payload413Splits += s.payload413Splits;
        merged.timeout504Splits += s.timeout504Splits;
        mergedUsage = accumulateLlmUsage(mergedUsage, s.usage);
      }
      if (mergedUsage) merged.usage = mergedUsage;
      setRunStats(merged);
      return merged;
    };

    const workerCount = Math.min(Math.max(1, prefs.concurrency), preparedJobs.length);
    let cursor = 0;
    let firstFatalError: string | undefined;
    let wasAborted = false;

    const worker = async () => {
      while (true) {
        if (controller.signal.aborted || firstFatalError) break;
        const jobIdx = cursor++;
        if (jobIdx >= preparedJobs.length) break;
        const job = preparedJobs[jobIdx];

        setActiveRunningJobIds((prev) => [...prev, job.id]);
        appendLog(
          'info',
          `[${job.name}] 开始处理（模型方案：${activeProfile.name} · 提示词：${activePrompt.name} · 共 ${job.cues.length} 条）`,
        );

        const result = await runTranslationBatches({
          cues: job.cues,
          llmConfig: activeConfig,
          promptSettings: {
            sourceLanguage: prefs.sourceLanguage,
            targetLanguage: prefs.targetLanguage,
            systemPrompt: activePrompt.content,
            glossary: effectiveGlossaryText,
            contextLines: prefs.contextLines,
            contextAfterLines: prefs.contextAfterLines,
            storyContext: prefs.storyContext,
            stripFillerWords: prefs.stripFillerWords,
            postRemoveChars: prefs.postRemoveChars,
          },
          batchSize: prefs.batchSize,
          concurrency: prefs.concurrency,
          acquireSlot,
          onlyIncomplete: plan.onlyIncomplete,
          bypassCache,
          translationCache,
          signal: controller.signal,
          onCuesChange: (nextCues, stats) => {
            perJobStats.set(job.id, stats);
            syncAggStats();
            const updatedJob: TranslatorFileJob = {
              ...job,
              cues: nextCues,
              updatedAt: Date.now(),
            };
            setJobs((prev) => prev.map((item) => (item.id === job.id ? updatedJob : item)));
            void persistJob(updatedJob);
          },
          onLog: (entry) => {
            appendLog(entry.level, `[${job.name}] ${entry.message}`);
          },
        });

        perJobStats.set(job.id, result.stats);
        syncAggStats();

        const finalJob: TranslatorFileJob = {
          ...job,
          cues: result.cues,
          updatedAt: Date.now(),
        };
        setJobs((prev) => prev.map((item) => (item.id === job.id ? finalJob : item)));
        // 文件结束 / 暂停 / 失败：强制落盘并等待真正写入完成，确保断点续传不丢进度。
        await persistJob(finalJob, true);

        setActiveRunningJobIds((prev) => prev.filter((id) => id !== job.id));

        if (result.fatalError) {
          firstFatalError = result.fatalError;
          controller.abort();
          break;
        }
        if (result.aborted) {
          wasAborted = true;
          break;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    // 收尾：冲刷可能仍在 trailing 窗口中的最新快照，确保提示「已缓存」前全部落盘完成。
    await jobPersister.flush();

    const finalStats = syncAggStats();
    setIsRunning(false);
    setActiveRunningJobIds([]);
    abortControllerRef.current = null;
    if (prefs.useCache) refreshTranslationCacheCount();

    const cacheHits = finalStats.cacheHits;
    if (firstFatalError) {
      setFatalError(firstFatalError);
      showToast(`翻译中断：${firstFatalError}`, 'err');
    } else if (wasAborted) {
      showToast(
        prefs.useCache
          ? '已停止翻译，已完成条目已保存至本地缓存'
          : '已停止翻译',
        'info',
      );
    } else if (cacheHits > 0 && finalStats.apiCalls === 0) {
      showToast(`命中翻译缓存 ${cacheHits} 条，0 次 API 调用完成`, 'ok');
    } else if (finalStats.failed > 0) {
      showToast(
        `队列完成：成功 ${finalStats.completed} 条，失败 ${finalStats.failed} 条（已红标高亮，可重译或手动修改）${
          cacheHits > 0 ? `，其中 ${cacheHits} 条命中缓存` : ''
        }`,
        'info',
      );
    } else {
      showToast(
        `全部 ${preparedJobs.length} 个文件（${finalStats.completed} 条字幕）翻译完成！${
          cacheHits > 0 ? `其中 ${cacheHits} 条命中翻译缓存` : ''
        }`,
        'ok',
      );
    }
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
  };

  const addJobFilesToZip = (
    zip: JSZip,
    job: TranslatorFileJob,
    usedNames: Set<string>,
    exportMode: TranslatorExportMode,
  ) => {
    const modes: TranslateOutputMode[] =
      exportMode === 'both' ? ['bilingual', 'targetOnly'] : [exportMode];

    for (const mode of modes) {
      const filename = makeUniqueSrtFilename(
        buildExportFilename(job.name, mode, prefs.exportNameTemplate),
        usedNames,
      );
      zip.file(filename, formatTranslatedSrt(job.cues, mode, formatOptions));
    }
  };

  const handleDownloadCurrent = async (job: TranslatorFileJob | null = currentJob) => {
    if (!job) return;
    const failedCount = summarizeCues(job.cues).failed;

    if (prefs.exportMode === 'both') {
      const zip = new JSZip();
      const usedNames = new Set<string>();
      addJobFilesToZip(zip, job, usedNames, 'both');
      const blob = await zip.generateAsync({ type: 'blob' });
      const zipName = `${job.name.replace(/\.srt$/i, '')}_subtitles.zip`;
      triggerBlobDownload(zipName, blob);
      showToast(`已打包导出双语与单语两个 .srt（${zipName}）`, 'ok');
      return;
    }

    const srtText = formatTranslatedSrt(job.cues, prefs.exportMode, formatOptions);
    const filename = buildExportFilename(job.name, prefs.exportMode, prefs.exportNameTemplate);
    triggerBlobDownload(filename, new Blob([srtText], { type: 'text/plain;charset=utf-8' }));

    if (failedCount > 0) {
      showToast(
        `已导出 ${filename}（${failedCount} 条失败字幕保留单行原文，第 3 页自动归入外语样式）`,
        'info',
      );
    } else {
      showToast(`已导出 ${filename}`, 'ok');
    }
  };

  const handleDownloadAllZip = async () => {
    if (jobs.length === 0) return;
    const zip = new JSZip();
    const usedNames = new Set<string>();

    for (const job of jobs) {
      addJobFilesToZip(zip, job, usedNames, prefs.exportMode);
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    triggerBlobDownload('translated_subtitles.zip', blob);
    showToast(
      `已打包下载 ${usedNames.size} 个字幕文件（translated_subtitles.zip）`,
      'ok',
    );
  };

  const handleSendToAss = useCallback(async (target?: TranslatorFileJob) => {
    const candidates = target
      ? [target]
      : jobs.length > 1
        ? jobs
        : currentJob
          ? [currentJob]
          : [];
    const sendable = candidates.filter((job) =>
      job.cues.some((cue) => cue.status === 'done'),
    );

    const sendMode: TranslateOutputMode =
      prefs.exportMode === 'targetOnly' ? 'targetOnly' : 'bilingual';
    const sendModeLabel = sendMode === 'targetOnly' ? '仅译文' : '双语';

    const pipelineFiles: PipelineFile[] = sendable
      .map((job) => {
        const content = formatTranslatedSrt(job.cues, sendMode, formatOptions);
        if (!content.trim()) return null;
        return createPipelineFile({
          fileName: job.name,
          content,
          sourceStep: 'translate',
          cueCount: job.cues.length,
        });
      })
      .filter((item): item is PipelineFile => item !== null);

    if (pipelineFiles.length === 0) {
      showToast('请先完成至少 1 条翻译，再送入第 3 步 ASS', 'err');
      return;
    }

    const failedCount = sendable.reduce(
      (sum, job) => sum + job.cues.filter((cue) => cue.status === 'failed').length,
      0,
    );
    const { persisted } = await stageFilesForStep('srt-to-ass', pipelineFiles);
    if (!persisted) {
      showToast(
        '当前浏览器禁用本地存储，中转文件仅在本次会话内存有效，刷新页面会丢失；请保持本页面不要刷新。',
        'info',
      );
    }
    showToast(
      `已送入第 3 步 SRT 转 ASS：${pipelineFiles.length} 个${sendModeLabel}文件${
        failedCount > 0 ? `（${failedCount} 条失败字幕保留单行原文，将自动归入外语样式）` : ''
      }`,
      'ok',
    );
    navigate('/srt-to-ass');
  }, [jobs, currentJob, showToast, navigate, prefs.exportMode, formatOptions]);

  const startInlineEdit = (cue: TranslateCue) => {
    if (isRunning) return;
    setEditingCueId(cue.cueId);
    setEditingDraft(displayTranslatedText(cue) || '');
  };

  const commitInlineEdit = (cueId: string) => {
    if (!currentJob) return;
    const trimmed = editingDraft.trim();
    const nextCues = currentJob.cues.map((c) => {
      if (c.cueId !== cueId) return c;
      if (!trimmed) {
        return {
          ...c,
          translatedText: '',
          rawTranslatedText: undefined,
          status: 'pending' as const,
          errorMessage: undefined,
        };
      }
      // 手动编辑后清除 rawTranslatedText，确保不会被旧的移除规则覆盖。
      return {
        ...c,
        translatedText: trimmed,
        rawTranslatedText: undefined,
        status: 'done' as const,
        errorMessage: undefined,
      };
    });

    const updatedJob: TranslatorFileJob = {
      ...currentJob,
      cues: nextCues,
    };
    setJobs((prev) => prev.map((j) => (j.id === currentJob.id ? updatedJob : j)));
    if (prefs.useCache) {
      void saveTranslatorJob(updatedJob);
    }
    setEditingCueId(null);
  };

  const progressPct =
    currentCounts.total > 0
      ? Math.round(((currentCounts.done + currentCounts.failed) / currentCounts.total) * 100)
      : 0;
  const runUsageSummary = formatLlmUsageSummary(runStats?.usage);
  const isBatchMode = jobs.length > 1;
  const missingApiKey = activeProviderPreset.requiresApiKey && !llmConfig.apiKey.trim();
  const ctaNote = buildQueueCtaNote({
    jobCount: jobs.length,
    isRunning,
    runningCount: activeRunningJobIds.length,
    totalPending: queueTotals.totalPending,
    totalFailed: queueTotals.totalFailed,
    totalDone: queueTotals.totalDone,
    missingApiKey,
  });

  // 顶栏操作通过 ref 读取最新闭包，避免注入 effect 因函数身份变化陷入循环。
  const headerHandlersRef = useRef({
    sendToAss: () => {},
    runAll: () => {},
    runCurrent: () => {},
    rerunCurrent: () => {},
    rerunCurrentFailed: () => {},
    rerunAllFailed: () => {},
    downloadCurrent: () => {},
    downloadAll: () => {},
    openSettingsCenter: () => {},
    stop: () => {},
  });

  useEffect(() => {
    headerHandlersRef.current = {
      sendToAss: () => void handleSendToAss(),
      runAll: () => void runJobsQueue(jobs, true),
      runCurrent: () => {
        if (currentJob) void runJobsQueue([currentJob], true);
      },
      rerunCurrent: () => {
        if (currentJob) void runJobsQueue([currentJob], false, true);
      },
      rerunCurrentFailed: () => {
        if (currentJob) void runJobsQueue([currentJob], true, true);
      },
      rerunAllFailed: () => {
        void runJobsQueue(jobsWithFailedCues(jobs), true, true);
      },
      downloadCurrent: () => void handleDownloadCurrent(),
      downloadAll: () => void handleDownloadAllZip(),
      openSettingsCenter: () => openSettings('model'),
      stop: handleStop,
    };
  });

  const hasCurrentJob = currentJob !== null;

  // 译文可下载状态：全部待翻条目已结束（无 pending/translating）且至少 1 条译完。
  const downloadReady =
    !isRunning && queueTotals.totalPending === 0 && queueTotals.totalDone > 0;
  const downloadReadyWithFailures = downloadReady && queueTotals.totalFailed > 0;
  const downloadReadyClean = downloadReady && queueTotals.totalFailed === 0;
  const hasPartialTranslations = !isRunning && queueTotals.totalPending > 0 && queueTotals.totalDone > 0;

  // 顶栏右侧注入：次级「送入第 3 步」+ 唯一主按钮；其余操作收进「···」浮层。
  useEffect(() => {
    const menu: Array<{ label: string; onSelect: () => void; disabled?: boolean }> = [];
    if (isBatchMode && hasCurrentJob) {
      menu.push({
        label: '仅翻译当前文件',
        onSelect: () => headerHandlersRef.current.runCurrent(),
        disabled: isRunning,
      });
    }
    if (hasCurrentJob && currentCounts.failed > 0) {
      menu.push({
        label: `仅重译失败 (${currentCounts.failed})`,
        onSelect: () => headerHandlersRef.current.rerunCurrentFailed(),
        disabled: isRunning,
      });
    }
    if (hasCurrentJob) {
      menu.push({
        label: '重译当前',
        onSelect: () => headerHandlersRef.current.rerunCurrent(),
        disabled: isRunning,
      });
    }
    if (hasCurrentJob && currentCounts.done > 0) {
      menu.push({
        label: '下载当前',
        onSelect: () => headerHandlersRef.current.downloadCurrent(),
        disabled: isRunning,
      });
    }
    if (jobs.length > 0 && queueTotals.totalDone > 0) {
      menu.push({
        label: '打包导出全部',
        onSelect: () => headerHandlersRef.current.downloadAll(),
        disabled: isRunning,
      });
    }
    menu.push({
      label: '打开设置中心',
      onSelect: () => headerHandlersRef.current.openSettingsCenter(),
    });

    const downloadLabel = isBatchMode ? '打包下载全部' : '下载译文';
    const highlightedDownloadLabel = isBatchMode ? '打包导出' : '下载已译';
    const downloadPrimaryClass =
      'rounded-md bg-ok px-4 py-1.5 text-[0.8125rem] font-semibold text-accent-ink transition-colors hover:bg-ok-soft';
    const accentOutlineClass =
      'rounded-md border border-accent/55 bg-accent-dim/60 px-3 py-1.5 text-[0.8125rem] font-semibold text-accent-soft transition-colors enabled:hover:bg-accent-dim disabled:cursor-not-allowed disabled:border-line-soft disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30';
    const neutralOutlineClass =
      'rounded-md border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:cursor-not-allowed disabled:border-line-soft disabled:text-fg-faint disabled:opacity-30';

    const sendToAssButton = (
      <button
        type="button"
        disabled={isRunning || queueTotals.totalDone === 0}
        title={
          queueTotals.totalDone === 0
            ? '请先完成至少 1 条翻译后再送入第 3 步'
            : '按当前输出模式生成 SRT 并打开第 3 步 ASS'
        }
        onClick={() => headerHandlersRef.current.sendToAss()}
        className={downloadReadyClean ? accentOutlineClass : neutralOutlineClass}
      >
        送入第 3 步 →
      </button>
    );

    const highlightedDownloadButton = (
      <button
        type="button"
        title={isBatchMode ? '打包下载全部已译字幕文件' : '下载当前文件的译文'}
        onClick={() =>
          isBatchMode
            ? headerHandlersRef.current.downloadAll()
            : headerHandlersRef.current.downloadCurrent()
        }
        className={downloadPrimaryClass}
      >
        {downloadReadyClean ? downloadLabel : highlightedDownloadLabel}
      </button>
    );

    const rerunFailedButton = (
      <button
        type="button"
        title="重译队列中所有文件的失败条目，已有译文不受影响"
        onClick={() => headerHandlersRef.current.rerunAllFailed()}
        className={accentOutlineClass}
      >
        重译失败
      </button>
    );

    const allFailedOnly = queueTotals.totalPending === 0 && queueTotals.totalFailed > 0;

    let trailingAction: ReactNode;
    if (isRunning) {
      trailingAction = (
        <button
          type="button"
          onClick={() => headerHandlersRef.current.stop()}
          className="rounded-md bg-danger-solid px-4 py-1.5 text-[0.8125rem] font-semibold text-white transition-colors hover:bg-danger-solid-hover"
        >
          停止翻译
        </button>
      );
    } else if (downloadReadyWithFailures) {
      trailingAction = (
        <>
          {highlightedDownloadButton}
          {rerunFailedButton}
        </>
      );
    } else if (downloadReadyClean) {
      trailingAction = highlightedDownloadButton;
    } else {
      trailingAction = (
        <>
          {hasPartialTranslations && highlightedDownloadButton}
          <button
            type="button"
            disabled={jobs.length === 0}
            title={
              jobs.length === 0
                ? '请先添加至少一个字幕文件'
                : allFailedOnly
                  ? '重译队列中所有文件的失败条目，已有译文不受影响'
                  : '开始或继续翻译队列'
            }
            onClick={() =>
              allFailedOnly
                ? headerHandlersRef.current.rerunAllFailed()
                : headerHandlersRef.current.runAll()
            }
            className="rounded-md bg-accent px-4 py-1.5 text-[0.8125rem] font-semibold text-accent-ink transition-colors enabled:hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
          >
            {buildPrimaryRunLabel({
              totalPending: queueTotals.totalPending,
              totalFailed: queueTotals.totalFailed,
              totalDone: queueTotals.totalDone,
            })}
          </button>
        </>
      );
    }

    setHeaderActions({
      ownerPath: '/translate',
      primary: (
        <div className="flex items-center gap-2">
          {sendToAssButton}
          {trailingAction}
        </div>
      ),
      menu,
    });
  }, [
    currentCounts.done,
    currentCounts.failed,
    downloadReadyClean,
    downloadReadyWithFailures,
    hasCurrentJob,
    hasPartialTranslations,
    isBatchMode,
    isRunning,
    jobs.length,
    queueTotals.totalDone,
    queueTotals.totalFailed,
    queueTotals.totalPending,
    setHeaderActions,
  ]);

  // 卸载时仅清理本页注入的顶栏操作，避免快速切页误清新页按钮
  useEffect(() => () => clearHeaderActions('/translate'), [clearHeaderActions]);

  // 粘贴弹窗：用 window 监听保证未聚焦任何元素时 Esc 也能关闭。
  useEffect(() => {
    if (!pasteModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPasteModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pasteModalOpen]);

  return (
    <div
      className="relative flex min-h-0 flex-1 overflow-hidden bg-bg text-fg compact:flex-col compact:overflow-y-auto"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && !hasOpenModal && !isRunning && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-bg/80 p-6">
          <div className="flex flex-col items-center rounded-2xl border-2 border-dashed border-accent bg-[#221C12]/95 px-10 py-8 text-center shadow-[var(--shadow-modal)]">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-accent/45 bg-accent-dim/60 text-accent">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="h-5 w-5"
              >
                <path d="M12 16V4" />
                <path d="m7 9 5-5 5 5" />
                <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
              </svg>
            </div>
            <p className="mt-3 text-[1.05rem] font-semibold text-accent">
              松开鼠标以批量导入 .srt 字幕文件
            </p>
            <p className="mt-1 text-[0.8125rem] text-fg-dim">
              支持多选，自动识别 UTF-8 / BOM / GBK
            </p>
          </div>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept=".srt"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) void handleFilesImport(e.target.files);
          e.target.value = '';
        }}
      />

      {/* 左侧栏：常用翻译设置平铺，区块以分隔线区分，不再套卡片 */}
      <aside className="w-[21.5rem] shrink-0 overflow-y-auto border-r border-line bg-panel px-5 py-5 compact:w-full compact:border-b compact:border-r-0 compact:overflow-visible">
        {/* 1. 语言与输出方式 */}
        <section>
          <h2 className="font-serif text-[0.9375rem] font-bold text-fg">翻译设置</h2>
          <div className="mt-3 grid grid-cols-2 gap-2.5">
            <div>
              <label
                htmlFor="translate-source-language"
                className="mb-1 block text-[0.75rem] text-fg-dim"
              >
                源语言
              </label>
              <select
                id="translate-source-language"
                value={prefs.sourceLanguage}
                disabled={isRunning}
                onChange={(e) => setPrefs((p) => ({ ...p, sourceLanguage: e.target.value }))}
                className="min-h-[2.25rem] w-full rounded-lg border border-line bg-bg px-2 py-1.5 text-[0.8125rem] text-fg focus:border-accent disabled:opacity-60"
              >
                {SOURCE_LANGUAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label
                htmlFor="translate-target-language"
                className="mb-1 block text-[0.75rem] text-fg-dim"
              >
                目标语言
              </label>
              <input
                id="translate-target-language"
                type="text"
                list="target-lang-options"
                value={prefs.targetLanguage}
                disabled={isRunning}
                onChange={(e) => setPrefs((p) => ({ ...p, targetLanguage: e.target.value }))}
                className="min-h-[2.25rem] w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] text-fg focus:border-accent disabled:opacity-60"
              />
              <datalist id="target-lang-options">
                {TARGET_LANGUAGE_SUGGESTIONS.map((lang) => (
                  <option key={lang} value={lang} />
                ))}
              </datalist>
            </div>
          </div>

          <div className="mt-3">
            <span id="translate-export-mode" className="mb-1 block text-[0.75rem] text-fg-dim">
              译文输出方式
            </span>
            <div
              role="group"
              aria-labelledby="translate-export-mode"
              className="grid grid-cols-3 gap-1 rounded-lg border border-line bg-bg p-1"
            >
              {(
                [
                  { key: 'bilingual', label: '双语' },
                  { key: 'targetOnly', label: '仅译文' },
                  { key: 'both', label: '两者都要' },
                ] as Array<{ key: TranslatorExportMode; label: string }>
              ).map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  disabled={isRunning}
                  aria-pressed={prefs.exportMode === opt.key}
                  onClick={() => setPrefs((p) => ({ ...p, exportMode: opt.key }))}
                  className={[
                    'min-h-[2rem] rounded-md py-1 text-[0.8125rem] font-medium transition-colors disabled:opacity-60',
                    prefs.exportMode === opt.key
                      ? 'bg-accent text-accent-ink'
                      : 'text-fg-dim hover:text-fg',
                  ].join(' ')}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {(prefs.exportMode === 'bilingual' || prefs.exportMode === 'both') && (
              <div className="mt-2">
                <span id="translate-bilingual-order" className="mb-1 block text-[0.75rem] text-fg-dim">
                  双语排列顺序
                </span>
                <div
                  role="group"
                  aria-labelledby="translate-bilingual-order"
                  className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-bg p-1"
                >
                  {(
                    [
                      { key: 'targetFirst', label: '译文在上' },
                      { key: 'originalFirst', label: '译文在下' },
                    ] as Array<{ key: TranslatorPreferences['bilingualOrder']; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      disabled={isRunning}
                      aria-pressed={prefs.bilingualOrder === opt.key}
                      onClick={() => setPrefs((p) => ({ ...p, bilingualOrder: opt.key }))}
                      className={[
                        'min-h-[1.75rem] rounded-md py-0.5 text-[0.75rem] font-medium transition-colors disabled:opacity-60',
                        prefs.bilingualOrder === opt.key
                          ? 'bg-accent text-accent-ink'
                          : 'text-fg-dim hover:text-fg',
                      ].join(' ')}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {queueTotals.totalDone > 0 && (
              <p className="mt-2 text-[0.6875rem] leading-snug text-fg-faint">
                切换输出模式、顺序或位置标签设置后可直接导出，无需重新翻译
              </p>
            )}
          </div>
        </section>

        {/* 2. 模型方案（详细配置在设置中心） */}
        <section className="mt-5 border-t border-line-soft pt-5">
          <h2 className="font-serif text-[0.9375rem] font-bold text-fg">模型</h2>
          <label htmlFor="translate-model-profile" className="sr-only">
            使用的模型方案
          </label>
          <select
            id="translate-model-profile"
            value={activeProfile.id}
            disabled={isRunning || testingConn}
            onChange={(e) => {
              setQuickTestResult(null);
              setProfileStore((prev) => ({ ...prev, activeProfileId: e.target.value }));
            }}
            className="mt-2.5 min-h-[2.25rem] w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] text-fg focus:border-accent disabled:opacity-60"
          >
            {profileStore.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.config.model}
              </option>
            ))}
          </select>
          <p className="mt-1.5 text-[0.75rem] leading-snug text-fg-faint">
            模型配置在这里切换，不必进入设置页
          </p>

          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[0.75rem] text-fg-dim">
            <span className="rounded bg-elevated-2 px-1.5 py-0.5 font-mono">
              {activeProviderPreset.shortLabel}
            </span>
            <span
              className="rounded bg-elevated-2 px-1.5 py-0.5"
              title="全局共享（翻译与 AI 审阅共用）；本机地址（localhost / 127.0.0.1）自动直连，不受代理影响"
            >
              {proxyStatusLabel}
            </span>
            {isDesktopRuntime && (
              <span className="text-fg-faint">本机端点自动直连</span>
            )}
            {!llmConfig.sendSystemPrompt && (
              <span className="rounded bg-accent-dim px-1.5 py-0.5 text-accent">无 system 模式</span>
            )}
          </div>

          {missingApiKey && (
            <button
              type="button"
              onClick={() => openSettings('model')}
              className="mt-2 w-full rounded-lg border border-accent/45 bg-accent-dim/35 px-2.5 py-1.5 text-left text-[0.75rem] text-accent-soft hover:bg-accent-dim/55"
            >
              尚未填写 API Key，点击前往配置
            </button>
          )}

          <button
            type="button"
            disabled={testingConn || isRunning}
            onClick={() => void handleQuickTestConnection()}
            className="mt-2.5 min-h-[2.25rem] w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] font-medium text-fg hover:border-line-strong disabled:opacity-45"
          >
            {testingConn ? '测试中...' : '测试连接'}
          </button>
          {quickTestResult && (
            <p
              role="status"
              aria-live="polite"
              className={[
                'mt-1.5 rounded-md px-2 py-1 text-[0.75rem] leading-snug',
                quickTestResult.ok
                  ? 'bg-ok-dim text-ok-soft'
                  : 'bg-danger-dim text-danger-soft',
              ].join(' ')}
            >
              {quickTestResult.text}
            </p>
          )}
          <button
            type="button"
            onClick={() => openSettings('model')}
            className="mt-2 text-[0.75rem] font-medium text-accent hover:underline"
          >
            管理模型方案
          </button>
        </section>

        {/* 3. 翻译风格与术语表 */}
        <section className="mt-5 border-t border-line-soft pt-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-serif text-[0.9375rem] font-bold text-fg">提示词与术语</h2>
            {activePromptModified && (
              <span className="rounded bg-accent-dim px-1.5 py-0.5 text-[0.6875rem] text-accent">
                已修改
              </span>
            )}
          </div>

          <label htmlFor="translate-prompt-style" className="mt-2.5 mb-1 block text-[0.75rem] text-fg-dim">
            翻译风格
          </label>
          <select
            id="translate-prompt-style"
            value={activePrompt.id}
            disabled={isRunning}
            onChange={(e) => setPromptStore((prev) => ({ ...prev, activePromptId: e.target.value }))}
            className="min-h-[2.25rem] w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] text-fg focus:border-accent disabled:opacity-60"
          >
            {promptStore.templates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                [{tpl.category}] {tpl.name}
              </option>
            ))}
          </select>
          <p className="mt-1.5 text-[0.75rem] leading-snug text-fg-faint">
            {activePrompt.description}
          </p>
          <button
            type="button"
            onClick={() => openSettings('prompt')}
            className="mt-1.5 text-[0.75rem] font-medium text-accent hover:underline"
          >
            编辑提示词
          </button>

          <div className="mt-3 border-t border-line-soft pt-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[0.8125rem] font-medium text-fg">术语表</span>
                <span
                  className={[
                    'rounded px-1.5 py-0.5 text-[0.6875rem]',
                    glossaryStore.enabled ? 'bg-ok-dim text-ok-soft' : 'bg-elevated-2 text-fg-dim',
                  ].join(' ')}
                >
                  {glossaryStore.enabled ? `已启用 · ${activeGlossaryCount} 条` : '未启用'}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={glossaryStore.enabled}
                aria-label="启用术语表"
                disabled={isRunning}
                onClick={() => setGlossaryStore((prev) => ({ ...prev, enabled: !prev.enabled }))}
                className={[
                  'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                  glossaryStore.enabled ? 'bg-accent' : 'bg-line-strong',
                ].join(' ')}
              >
                <span
                  className={[
                    'inline-block h-3.5 w-3.5 rounded-full bg-accent-ink transition-transform',
                    glossaryStore.enabled ? 'translate-x-4.5' : 'translate-x-1',
                  ].join(' ')}
                />
              </button>
            </div>

            {glossaryStore.enabled ? (
              <select
                aria-label="使用的术语表"
                value={activeGlossary.id}
                disabled={isRunning}
                onChange={(e) =>
                  setGlossaryStore((prev) => ({ ...prev, activeGlossaryId: e.target.value }))
                }
                className="mt-2 min-h-[2.25rem] w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] text-fg focus:border-accent disabled:opacity-60"
              >
                {glossaryStore.glossaries.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}（{countGlossaryEntries(g.content)} 条）
                  </option>
                ))}
              </select>
            ) : (
              <p className="mt-1.5 text-[0.75rem] leading-snug text-fg-faint">
                开启后可按剧集统一专有名词译法。
              </p>
            )}
            <button
              type="button"
              onClick={() => openSettings('glossary')}
              className="mt-1.5 text-[0.75rem] font-medium text-accent hover:underline"
            >
              管理词表（{activeGlossaryCount} 条）
            </button>
          </div>
        </section>

        {/* 4. 超限提前预警（折叠高级设置时也始终可见） */}
        {isPayloadNearLimit && (
          <section className="mt-5 border-t border-line-soft pt-5">
            <h2 className="font-serif text-[0.9375rem] font-bold text-fg">超限预警</h2>
            <div
              role="status"
              className={[
                'mt-2 rounded-lg border px-3 py-2 text-[0.75rem] leading-relaxed',
                isPayloadOverLimit
                  ? 'border-danger/55 bg-danger-dim text-danger-soft'
                  : 'border-accent/45 bg-accent-dim/45 text-accent-soft',
              ].join(' ')}
            >
              <div className="font-mono font-semibold">
                单批估算请求体：{formatByteSize(estimatedBatchBytes)} / 2.0 MB
              </div>
              <p className="mt-1">
                {isPayloadOverLimit
                  ? '单批请求体估算已超过 2MB，部分接口/中转站可能返回 HTTP 413（请求体过大），建议减小「每批条数」或精简提示词/术语表。'
                  : '单批请求体估算接近 2MB，建议适当减小「每批条数」或精简提示词/术语表。'}
              </p>
            </div>
          </section>
        )}

        {/* 5. 高级参数（默认折叠） */}
        <section className="mt-5 border-t border-line-soft pt-5">
          <h2 className="font-serif text-[0.9375rem] font-bold text-fg">高级设置</h2>
          <p className="mt-1.5 font-mono text-[0.75rem] leading-snug text-fg-faint">
            每批 {prefs.batchSize} 条 · 并发 {prefs.concurrency} · 缓存
            {prefs.useCache ? '开' : '关'}
          </p>
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            aria-expanded={showAdvanced}
            className="mt-2 flex w-full items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-1.5 text-[0.8125rem] font-medium text-fg hover:border-line-strong"
          >
            <span>{showAdvanced ? '收起高级设置' : '展开高级设置'}</span>
            <span aria-hidden="true" className="text-fg-dim">
              {showAdvanced ? '▲' : '▼'}
            </span>
          </button>

          {showAdvanced && (
            <div className="mt-3 space-y-3">
              <div className="rounded-lg border border-line-soft bg-bg px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[0.8125rem] font-medium text-fg">使用翻译缓存</div>
                    <div className="text-[0.75rem] leading-snug text-fg-faint">
                      缓存译文到本地，重传或切换输出无需重翻，并保留断点续传
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.useCache}
                    aria-label="使用翻译缓存"
                    disabled={isRunning}
                    onClick={() => setPrefs((p) => ({ ...p, useCache: !p.useCache }))}
                    className={[
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                      prefs.useCache ? 'bg-accent' : 'bg-line-strong',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-3.5 w-3.5 rounded-full bg-accent-ink transition-transform',
                        prefs.useCache ? 'translate-x-4.5' : 'translate-x-1',
                      ].join(' ')}
                    />
                  </button>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[0.6875rem] text-fg-faint">
                  <span>当前已缓存 {cachedTranslationCount} 条译文</span>
                  <button
                    type="button"
                    disabled={isRunning || cachedTranslationCount === 0}
                    onClick={() => {
                      void clearTranslationCache().then(() => {
                        refreshTranslationCacheCount();
                        showToast('已清空翻译记忆缓存', 'info');
                      });
                    }}
                    className="rounded border border-line px-2 py-0.5 font-medium text-fg-dim hover:border-danger/55 hover:text-danger-soft disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    清空翻译缓存
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="translate-batch-size" className="mb-1 block text-[0.75rem] text-fg-dim">
                    每批条数
                  </label>
                  <input
                    id="translate-batch-size"
                    type="number"
                    min={1}
                    max={100}
                    value={prefs.batchSize}
                    disabled={isRunning}
                    onChange={(e) => {
                      const n = Number.parseInt(e.target.value, 10);
                      if (Number.isFinite(n)) {
                        setPrefs((p) => ({ ...p, batchSize: Math.min(100, Math.max(1, n)) }));
                      }
                    }}
                    className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                  />
                </div>
                <div>
                  <label htmlFor="translate-context-lines" className="mb-1 block text-[0.75rem] text-fg-dim">
                    上文行数
                  </label>
                  <input
                    id="translate-context-lines"
                    type="number"
                    min={0}
                    max={10}
                    value={prefs.contextLines}
                    disabled={isRunning}
                    onChange={(e) => {
                      const n = Number.parseInt(e.target.value, 10);
                      if (Number.isFinite(n)) {
                        setPrefs((p) => ({ ...p, contextLines: Math.min(10, Math.max(0, n)) }));
                      }
                    }}
                    className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                  />
                </div>
                <div>
                  <label htmlFor="translate-context-after-lines" className="mb-1 block text-[0.75rem] text-fg-dim">
                    下文行数
                  </label>
                  <input
                    id="translate-context-after-lines"
                    type="number"
                    min={0}
                    max={10}
                    value={prefs.contextAfterLines}
                    disabled={isRunning}
                    onChange={(e) => {
                      const n = Number.parseInt(e.target.value, 10);
                      if (Number.isFinite(n)) {
                        setPrefs((p) => ({
                          ...p,
                          contextAfterLines: Math.min(10, Math.max(0, n)),
                        }));
                      }
                    }}
                    className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                  />
                </div>
                <div>
                  <label htmlFor="translate-concurrency" className="mb-1 block text-[0.75rem] text-fg-dim">
                    并发数
                  </label>
                  <select
                    id="translate-concurrency"
                    value={prefs.concurrency}
                    disabled={isRunning}
                    onChange={(e) =>
                      setPrefs((p) => ({ ...p, concurrency: Number.parseInt(e.target.value, 10) }))
                    }
                    className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                    <option value={3}>3</option>
                    <option value={5}>5</option>
                  </select>
                </div>
              </div>

              <p className="text-[0.6875rem] leading-snug text-fg-faint">
                前后文只读参考，减少省略主语猜错。支持单文件内多批并行，建议 3 并发；多文件共享同一并发上限，避免把中转站打成 429。
              </p>

              <div className="rounded-lg border border-line-soft bg-bg px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[0.8125rem] font-medium text-fg">精简冗余口语助词</div>
                    <div className="text-[0.75rem] leading-snug text-fg-faint">
                      默认关闭；开启后将省译句首/分句前无实义填充词（Uh/Um/Well/아/あの 等），保留独立情绪叹词
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.stripFillerWords}
                    aria-label="精简冗余口语助词"
                    disabled={isRunning}
                    onClick={() =>
                      setPrefs((p) => ({ ...p, stripFillerWords: !p.stripFillerWords }))
                    }
                    className={[
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                      prefs.stripFillerWords ? 'bg-accent' : 'bg-line-strong',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-3.5 w-3.5 rounded-full bg-accent-ink transition-transform',
                        prefs.stripFillerWords ? 'translate-x-4.5' : 'translate-x-1',
                      ].join(' ')}
                    />
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="translate-story-context" className="mb-1 block text-[0.75rem] text-fg-dim">
                  影片背景与人物备注（可选）
                </label>
                <textarea
                  id="translate-story-context"
                  rows={3}
                  maxLength={2000}
                  value={prefs.storyContext}
                  disabled={isRunning}
                  onChange={(e) => setPrefs((p) => ({ ...p, storyContext: e.target.value }))}
                  placeholder="例：现代悬疑片；主角陈默（男）与林岚（女）为搭档，语气克制"
                  className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] text-fg focus:border-accent disabled:opacity-60"
                />
                <p className="mt-1 text-[0.6875rem] leading-snug text-fg-faint">
                  注入全局上下文帮助判断主语与称谓，留空不启用
                </p>
              </div>

              <div className="rounded-lg border border-accent/35 bg-accent-dim/20 px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[0.8125rem] font-medium text-fg">带位置标签的行取消双语</div>
                    <div className="text-[0.6875rem] leading-snug text-fg-faint">
                      位置标签行只保留单行，避免译文与原文上下重叠
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.stripBilingualForPositioned}
                    aria-label="带位置标签的行取消双语"
                    disabled={isRunning}
                    onClick={() =>
                      setPrefs((p) => ({
                        ...p,
                        stripBilingualForPositioned: !p.stripBilingualForPositioned,
                      }))
                    }
                    className={[
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                      prefs.stripBilingualForPositioned ? 'bg-accent' : 'bg-line-strong',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-3.5 w-3.5 rounded-full bg-accent-ink transition-transform',
                        prefs.stripBilingualForPositioned ? 'translate-x-4.5' : 'translate-x-1',
                      ].join(' ')}
                    />
                  </button>
                </div>

                {prefs.stripBilingualForPositioned && (
                  <div className="mt-2 space-y-2">
                    <div>
                      <span className="mb-1 block text-[0.6875rem] text-fg-dim">匹配范围</span>
                      <div
                        role="group"
                        aria-label="位置标签匹配范围"
                        className="grid grid-cols-2 gap-1 rounded-md border border-line bg-bg p-0.5"
                      >
                        {(
                          [
                            { key: 'all', label: '所有位置标签（\\an / \\pos / \\move）' },
                            { key: 'an8Only', label: '仅 {\\an8}' },
                          ] as Array<{ key: TranslatorPreferences['positionedTagScope']; label: string }>
                        ).map((opt) => (
                          <button
                            key={opt.key}
                            type="button"
                            disabled={isRunning}
                            aria-pressed={prefs.positionedTagScope === opt.key}
                            onClick={() =>
                              setPrefs((p) => ({ ...p, positionedTagScope: opt.key }))
                            }
                            className={[
                              'min-h-[1.75rem] rounded px-1.5 py-0.5 text-[0.6875rem] font-medium leading-tight transition-colors disabled:opacity-60',
                              prefs.positionedTagScope === opt.key
                                ? 'bg-accent text-accent-ink'
                                : 'text-fg-dim hover:text-fg',
                            ].join(' ')}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <span className="mb-1 block text-[0.6875rem] text-fg-dim">保留内容</span>
                      <div
                        role="group"
                        aria-label="取消双语时保留内容"
                        className="grid grid-cols-2 gap-1 rounded-md border border-line bg-bg p-0.5"
                      >
                        {(
                          [
                            { key: 'target', label: '仅保留译文' },
                            { key: 'original', label: '仅保留原文' },
                          ] as Array<{ key: TranslatorPreferences['positionedLineKeep']; label: string }>
                        ).map((opt) => (
                          <button
                            key={opt.key}
                            type="button"
                            disabled={isRunning}
                            aria-pressed={prefs.positionedLineKeep === opt.key}
                            onClick={() =>
                              setPrefs((p) => ({ ...p, positionedLineKeep: opt.key }))
                            }
                            className={[
                              'min-h-[1.75rem] rounded px-1.5 py-0.5 text-[0.6875rem] font-medium transition-colors disabled:opacity-60',
                              prefs.positionedLineKeep === opt.key
                                ? 'bg-accent text-accent-ink'
                                : 'text-fg-dim hover:text-fg',
                            ].join(' ')}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {prefs.exportMode === 'targetOnly' && (
                      <p className="text-[0.6875rem] leading-snug text-accent-soft">
                        仅在双语输出时生效
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div>
                <label htmlFor="translate-post-remove" className="mb-1 block text-[0.75rem] text-fg-dim">
                  翻译后移除字符（可选，如去除句末句号）
                </label>
                <input
                  id="translate-post-remove"
                  type="text"
                  value={prefs.postRemoveChars}
                  disabled={isRunning}
                  onChange={(e) => setPrefs((p) => ({ ...p, postRemoveChars: e.target.value }))}
                  placeholder="留空则不移除；例：。"
                  className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                />
                <p className="mt-1 text-[0.6875rem] leading-snug text-fg-faint">
                  双语模式中文行自动去除常规标点；仅译文模式保留规范全角 ？/！
                </p>
              </div>

              <details className="rounded-lg border border-line-soft bg-bg px-2.5 py-2">
                <summary className="cursor-pointer select-none text-[0.8125rem] font-medium text-fg">
                  标点与清理规则（导出后处理）
                </summary>
                <div className="mt-2.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 rounded-md border border-line-soft bg-panel/40 px-2 py-1.5">
                    <div>
                      <div className="text-[0.75rem] font-medium text-fg">
                        启用自定义标点与清理规则
                      </div>
                      <div className="text-[0.6875rem] leading-snug text-fg-faint">
                        默认关闭以保持旧版导出行为；开启后下方规则同时作用于预览与导出
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={prefs.punctuationRulesEnabled}
                      aria-label="启用自定义标点与清理规则"
                      disabled={isRunning}
                      onClick={() =>
                        setPrefs((p) => ({
                          ...p,
                          punctuationRulesEnabled: !p.punctuationRulesEnabled,
                        }))
                      }
                      className={[
                        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                        prefs.punctuationRulesEnabled ? 'bg-accent' : 'bg-line-strong',
                      ].join(' ')}
                    >
                      <span
                        className={[
                          'inline-block h-3.5 w-3.5 rounded-full bg-accent-ink transition-transform',
                          prefs.punctuationRulesEnabled ? 'translate-x-4.5' : 'translate-x-1',
                        ].join(' ')}
                      />
                    </button>
                  </div>

                  <div
                    className={[
                      'space-y-2.5',
                      prefs.punctuationRulesEnabled ? '' : 'opacity-55',
                    ].join(' ')}
                  >
                  <div>
                    <label
                      htmlFor="translate-zh-punct-mode"
                      className="mb-1 block text-[0.6875rem] text-fg-dim"
                    >
                      中文标点模式
                    </label>
                    <select
                      id="translate-zh-punct-mode"
                      value={prefs.zhPunctuationRule.mode}
                      disabled={isRunning || !prefs.punctuationRulesEnabled}
                      onChange={(e) =>
                        setPrefs((p) => ({
                          ...p,
                          zhPunctuationRule: {
                            ...p.zhPunctuationRule,
                            mode: e.target
                              .value as TranslatorPreferences['zhPunctuationRule']['mode'],
                          },
                        }))
                      }
                      className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 text-[0.8125rem] text-fg focus:border-accent"
                    >
                      <option value="keep_all">全部保留</option>
                      <option value="strip_all">全部删除</option>
                      <option value="keep_only">仅保留指定</option>
                    </select>
                    {prefs.zhPunctuationRule.mode === 'keep_only' && (
                      <input
                        id="translate-zh-punct-keep"
                        type="text"
                        aria-label="中文保留标点字符白名单"
                        value={prefs.zhPunctuationRule.keepChars ?? ''}
                        disabled={isRunning || !prefs.punctuationRulesEnabled}
                        onChange={(e) =>
                          setPrefs((p) => ({
                            ...p,
                            zhPunctuationRule: {
                              ...p.zhPunctuationRule,
                              keepChars: e.target.value,
                            },
                          }))
                        }
                        placeholder="，？！"
                        className="mt-1.5 w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                      />
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="translate-en-punct-mode"
                      className="mb-1 block text-[0.6875rem] text-fg-dim"
                    >
                      英文/外语标点模式
                    </label>
                    <select
                      id="translate-en-punct-mode"
                      value={prefs.enPunctuationRule.mode}
                      disabled={isRunning || !prefs.punctuationRulesEnabled}
                      onChange={(e) =>
                        setPrefs((p) => ({
                          ...p,
                          enPunctuationRule: {
                            ...p.enPunctuationRule,
                            mode: e.target
                              .value as TranslatorPreferences['enPunctuationRule']['mode'],
                          },
                        }))
                      }
                      className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 text-[0.8125rem] text-fg focus:border-accent"
                    >
                      <option value="keep_all">全部保留</option>
                      <option value="strip_all">全部删除</option>
                      <option value="keep_only">仅保留指定</option>
                    </select>
                    {prefs.enPunctuationRule.mode === 'keep_only' && (
                      <input
                        id="translate-en-punct-keep"
                        type="text"
                        aria-label="英文保留标点字符白名单"
                        value={prefs.enPunctuationRule.keepChars ?? ''}
                        disabled={isRunning || !prefs.punctuationRulesEnabled}
                        onChange={(e) =>
                          setPrefs((p) => ({
                            ...p,
                            enPunctuationRule: {
                              ...p.enPunctuationRule,
                              keepChars: e.target.value,
                            },
                          }))
                        }
                        placeholder="!?"
                        className="mt-1.5 w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                      />
                    )}
                    <div className="mt-2 space-y-1.5">
                      <label className="flex items-center gap-2 text-[0.75rem] text-fg-dim">
                        <input
                          type="checkbox"
                          checked={prefs.enPunctuationRule.preserveContractionApostrophe !== false}
                          disabled={isRunning || !prefs.punctuationRulesEnabled}
                          onChange={(e) =>
                            setPrefs((p) => ({
                              ...p,
                              enPunctuationRule: {
                                ...p.enPunctuationRule,
                                preserveContractionApostrophe: e.target.checked,
                              },
                            }))
                          }
                        />
                        保留词内缩写撇号（如 don't）
                      </label>
                      <label className="flex items-center gap-2 text-[0.75rem] text-fg-dim">
                        <input
                          type="checkbox"
                          checked={prefs.enPunctuationRule.replaceSeparatorsWithSpace !== false}
                          disabled={isRunning || !prefs.punctuationRulesEnabled}
                          onChange={(e) =>
                            setPrefs((p) => ({
                              ...p,
                              enPunctuationRule: {
                                ...p.enPunctuationRule,
                                replaceSeparatorsWithSpace: e.target.checked,
                              },
                            }))
                          }
                        />
                        分隔符防粘连
                      </label>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="flex items-center gap-2 text-[0.75rem] text-fg-dim">
                      <input
                        type="checkbox"
                        checked={prefs.cleanupRule.stripHtmlTags === true}
                        disabled={isRunning || !prefs.punctuationRulesEnabled}
                        onChange={(e) =>
                          setPrefs((p) => ({
                            ...p,
                            cleanupRule: {
                              ...p.cleanupRule,
                              stripHtmlTags: e.target.checked,
                            },
                          }))
                        }
                      />
                      {'清理 HTML 标签（<i>/<b> 等）'}
                    </label>
                    <label className="flex items-center gap-2 text-[0.75rem] text-fg-dim">
                      <input
                        type="checkbox"
                        checked={prefs.cleanupRule.stripAssTags === true}
                        disabled={isRunning || !prefs.punctuationRulesEnabled}
                        onChange={(e) =>
                          setPrefs((p) => ({
                            ...p,
                            cleanupRule: {
                              ...p.cleanupRule,
                              stripAssTags: e.target.checked,
                            },
                          }))
                        }
                      />
                      {'清理 ASS 标签（{\\an8} 等）'}
                    </label>
                    <label className="flex items-center gap-2 text-[0.75rem] text-fg-dim">
                      <input
                        type="checkbox"
                        checked={prefs.cleanupRule.collapseLines === true}
                        disabled={isRunning || !prefs.punctuationRulesEnabled}
                        onChange={(e) =>
                          setPrefs((p) => ({
                            ...p,
                            cleanupRule: {
                              ...p.cleanupRule,
                              collapseLines: e.target.checked,
                            },
                          }))
                        }
                      />
                      合并单语折行（双语严控 2 行）
                    </label>
                  </div>
                  </div>
                </div>
              </details>

              <div>
                <label htmlFor="translate-export-template" className="mb-1 block text-[0.75rem] text-fg-dim">
                  导出文件名格式（<code className="font-mono">{'{name}'}</code> 原名 ·{' '}
                  <code className="font-mono">{'{mode}'}</code> 模式）
                </label>
                <input
                  id="translate-export-template"
                  type="text"
                  value={prefs.exportNameTemplate}
                  disabled={isRunning}
                  onChange={(e) => setPrefs((p) => ({ ...p, exportNameTemplate: e.target.value }))}
                  placeholder="{name}_{mode}.srt"
                  className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
                />
              </div>

              <div className="flex items-center justify-between rounded-lg border border-line-soft bg-bg px-2.5 py-1.5 font-mono text-[0.75rem] text-fg-dim">
                <span>单批估算请求体</span>
                <span className="font-semibold text-fg">
                  {formatByteSize(estimatedBatchBytes)} / 2.0 MB
                </span>
              </div>
            </div>
          )}
        </section>

        {/* 6. 完整设置中心入口 */}
        <button
          type="button"
          onClick={() => openSettings('model')}
          className="mt-5 min-h-[2.25rem] w-full rounded-lg border border-line bg-bg px-3 py-2 text-[0.8125rem] font-medium text-fg hover:border-accent"
        >
          打开设置中心（模型 · 提示词 · 术语表）
        </button>
      </aside>

      {/* 右侧主工作区 */}
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden compact:overflow-visible">
        {/* 页头：极简衬线 h1 + 副标题 + 右侧柔和状态提示（主 CTA 已上移顶栏） */}
        <header className="shrink-0 bg-panel px-7 pb-4 pt-5 compact:px-4 compact:pt-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="font-serif text-[1.5rem] font-bold leading-tight tracking-tight text-fg">
                双语翻译
              </h1>
              <p className="mt-1.5 max-w-3xl text-[0.8125rem] leading-relaxed text-fg-dim">
                当前提示词：
                <strong className="font-medium text-accent">{activePrompt.name}</strong>
                {' · '}模型：
                <strong className="font-medium text-fg">{activeProfile.name}</strong>
                {' · '}支持多集排队、断点续传与逐条校对
              </p>
            </div>
            <span className="shrink-0 pb-1 text-[0.75rem] text-fg-faint">
              {jobs.length > 0 ? ctaNote : '点击译文列可直接原地编辑'}
            </span>
          </div>
        </header>

        {!currentJob ? (
          /* 空状态：整块铺满主区的暖金虚线拖放画布（与清理页同款） */
          <div
            className={[
              'mx-7 mb-6 mt-1 flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto rounded-2xl border border-dashed bg-[#221C12]/70 p-8 text-center transition-colors compact:mx-4 compact:mb-4 compact:mt-0 compact:p-5',
              isDragging ? 'border-accent bg-accent-dim/30' : 'border-accent/55',
            ].join(' ')}
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-accent/45 bg-accent-dim/60 text-accent">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="h-5 w-5"
              >
                <path d="M12 16V4" />
                <path d="m7 9 5-5 5 5" />
                <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
              </svg>
            </div>

            <p className="mt-4 text-[1.05rem] font-semibold text-fg">拖入 .srt 字幕文件</p>
            <p className="mt-1 text-[0.8125rem] text-fg-dim">
              支持多选，自动识别 UTF-8 / BOM / GBK
            </p>

            <div className="mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="rounded-lg bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
              >
                选择文件
              </button>
              <button
                type="button"
                onClick={() => setPasteModalOpen(true)}
                className="rounded px-1.5 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-accent"
              >
                或粘贴文本
              </button>
              <button
                type="button"
                onClick={handleLoadSample}
                className="rounded px-1.5 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-accent"
              >
                载入示例
              </button>
            </div>

            <div className="mt-8 grid w-full max-w-[780px] grid-cols-2 gap-4 compact:grid-cols-1">
              <div className="rounded-xl border border-line-soft bg-[#1B1712]/85 p-4 text-left">
                <div className="mb-2 text-[0.8125rem] font-semibold text-danger">
                  原文（原始 SRT）
                </div>
                <pre className="whitespace-pre-wrap font-mono text-[0.75rem] leading-relaxed text-fg-dim">
{`1  00:00:01,500 --> 00:00:04,200
{\\an8}We need to leave before sunrise.

2  00:00:05,000 --> 00:00:07,800
<i>Are you sure this map is accurate?</i>`}
                </pre>
              </div>

              <div className="rounded-xl border border-ok/35 bg-[#1B1712]/85 p-4 text-left">
                <div className="mb-2 text-[0.8125rem] font-semibold text-ok">
                  译文（双语对照输出）
                </div>
                <pre className="whitespace-pre-wrap font-mono text-[0.75rem] leading-relaxed text-fg-dim">
{`1  00:00:01,500 --> 00:00:04,200
{\\an8}我们必须在日出前出发。
{\\an8}We need to leave before sunrise.

2  00:00:05,000 --> 00:00:07,800
<i>你确定这张地图准确吗？</i>
<i>Are you sure this map is accurate?</i>`}
                </pre>
              </div>
            </div>

            <div className="mt-6 w-full max-w-[780px] rounded-xl border border-line-soft bg-[#1B1712]/85 p-4 text-left">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label
                  htmlFor="translate-empty-paste"
                  className="text-[0.75rem] font-medium text-fg-dim"
                >
                  或直接粘贴 SRT 文本
                </label>
                {emptyPasteDraft.trim() && (
                  <button
                    type="button"
                    onClick={() => setEmptyPasteDraft('')}
                    className="text-[0.75rem] text-fg-dim hover:text-danger-soft"
                  >
                    清空文本
                  </button>
                )}
              </div>
              <textarea
                id="translate-empty-paste"
                rows={3}
                value={emptyPasteDraft}
                onChange={(e) => setEmptyPasteDraft(e.target.value)}
                placeholder={'1\n00:00:01,500 --> 00:00:04,200\nWe need to leave before sunrise.'}
                className="w-full rounded-lg border border-line bg-bg p-3 font-mono text-[0.8125rem] leading-relaxed text-fg focus:border-accent"
              />
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={!emptyPasteDraft.trim()}
                  onClick={handleImportEmptyPaste}
                  className="rounded-md border border-accent/45 bg-accent-dim/40 px-3 py-1 text-[0.8125rem] font-medium text-accent-soft hover:bg-accent-dim/60 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  导入已粘贴的字幕
                </button>
                <span className="text-[0.75rem] text-fg-faint">
                  导入后会进入队列，可继续追加文件
                </span>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="shrink-0 space-y-3 px-7 compact:px-4">
              {/* 断点续传恢复提示 */}
              {restoredFromCacheNotice && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ok/45 bg-ok-dim px-4 py-2 text-[0.8125rem] text-ok-soft">
                  <span>{restoredFromCacheNotice}</span>
                  <button
                    type="button"
                    onClick={() => setRestoredFromCacheNotice(null)}
                    className="text-[0.75rem] underline opacity-80 hover:opacity-100"
                  >
                    知道了
                  </button>
                </div>
              )}

              {/* 有任务后收缩为单行拖放区 */}
              <div
                onClick={() => {
                  if (isRunning) return;
                  fileInputRef.current?.click();
                }}
                aria-disabled={isRunning}
                className={[
                  'flex min-h-[2.75rem] flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-line bg-panel/70 px-4 py-2.5 transition-colors',
                  isRunning
                    ? 'cursor-not-allowed opacity-60'
                    : 'cursor-pointer hover:border-accent/70',
                ].join(' ')}
              >
                <span className="text-[0.8125rem] text-fg-dim">
                  继续拖入 .srt 文件即可追加到队列；自动识别编码，默认开启断点续传
                </span>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPasteModalOpen(true);
                  }}
                  className="rounded-md border border-line bg-bg px-2.5 py-1 text-[0.75rem] text-fg-dim hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  粘贴文本
                </button>
              </div>

              {/* 翻译队列（域内全部操作：选择 / 重译 / 仅重译失败 / 下载 / 送入第 3 步 / 移除） */}
              <section className="rounded-xl border border-line bg-panel">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-2.5">
                  <h2 className="flex items-center gap-2 font-serif text-[0.9375rem] font-bold text-fg">
                    翻译队列
                    <span className="rounded-full bg-elevated-2 px-2 py-0.5 font-sans text-[0.75rem] font-medium text-fg-dim">
                      {jobs.length}
                    </span>
                  </h2>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => fileInputRef.current?.click()}
                      className="rounded-md border border-line bg-bg px-2.5 py-1 text-[0.75rem] font-medium text-fg hover:border-accent disabled:opacity-45"
                    >
                      添加文件
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => setPasteModalOpen(true)}
                      className="rounded-md border border-line bg-bg px-2.5 py-1 text-[0.75rem] text-fg-dim hover:border-line-strong hover:text-fg disabled:opacity-45"
                    >
                      粘贴
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={handleClearAllJobs}
                      className="rounded-md border border-line bg-bg px-2.5 py-1 text-[0.75rem] text-fg-dim hover:border-danger/55 hover:text-danger-soft disabled:opacity-45"
                    >
                      清空
                    </button>
                  </div>
                </div>

                <div className="max-h-56 space-y-1.5 overflow-y-auto p-2.5">
                  {jobs.map((job) => {
                    const s = summarizeCues(job.cues);
                    const isSelected = currentJob?.id === job.id;
                    const isJobRunning = activeRunningJobIds.includes(job.id);
                    const isJobDone =
                      s.total > 0 && s.pending === 0 && s.translating === 0 && s.failed === 0;
                    const jobPct = s.total > 0 ? Math.round(((s.done + s.failed) / s.total) * 100) : 0;

                    return (
                      <div
                        key={job.id}
                        className={[
                          'rounded-lg border border-l-2 px-3 py-2 transition-colors',
                          isSelected
                            ? 'border-accent/60 border-l-accent bg-elevated-2'
                            : 'border-line-soft border-l-transparent bg-bg/40 hover:border-line',
                        ].join(' ')}
                      >
                        <div className="grid grid-cols-[minmax(0,1fr)_7.5rem_auto_auto] items-center gap-3 compact:grid-cols-[minmax(0,1fr)_auto_auto]">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedJobId(job.id);
                              setEditingCueId(null);
                            }}
                            aria-current={isSelected ? 'true' : undefined}
                            className="min-w-0 text-left"
                          >
                            <div className="truncate text-[0.8125rem] font-medium text-fg">
                              {job.name}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[0.75rem] text-fg-dim">
                              <span>
                                {s.done}/{s.total}
                              </span>
                              {s.failed > 0 && <span className="text-danger-soft">失败 {s.failed}</span>}
                              {activeRunningJobIds.length > 1 && isJobRunning && (
                                <span className="text-accent">并行中</span>
                              )}
                            </div>
                          </button>

                          <div
                            className="h-1.5 overflow-hidden rounded-full bg-elevated-2 compact:hidden"
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={jobPct}
                            aria-label={`${job.name} 进度`}
                          >
                            <div
                              className="h-full rounded-full bg-accent transition-all duration-300"
                              style={{ width: `${jobPct}%` }}
                            />
                          </div>

                          <div className="flex items-center justify-end gap-2">
                            <span
                              className={[
                                'whitespace-nowrap text-[0.75rem]',
                                isJobRunning
                                  ? 'text-accent'
                                  : isJobDone
                                    ? 'text-ok-soft'
                                    : s.failed > 0
                                      ? 'text-danger-soft'
                                      : 'text-fg-dim',
                              ].join(' ')}
                            >
                              {isJobRunning
                                ? '翻译中'
                                : isJobDone
                                  ? '已完成'
                                  : s.failed > 0
                                    ? `失败 ${s.failed}`
                                    : '待翻译'}
                            </span>
                            {!isSelected && !isRunning && s.done > 0 && (
                              <button
                                type="button"
                                onClick={() => void handleDownloadCurrent(job)}
                                title={`下载 ${job.name} 的译文`}
                                className="rounded-md border border-ok/60 bg-ok-dim px-2 py-0.5 text-[0.75rem] font-medium text-ok-soft transition-colors hover:bg-ok hover:text-accent-ink"
                              >
                                下载
                              </button>
                            )}
                          </div>

                          <button
                            type="button"
                            aria-label={`移除 ${job.name}`}
                            disabled={isRunning}
                            onClick={() => handleRemoveJob(job.id)}
                            className="rounded px-1.5 py-0.5 text-[0.75rem] text-fg-faint hover:bg-danger/15 hover:text-danger-soft disabled:opacity-40"
                          >
                            ✕
                          </button>
                        </div>

                        {isSelected && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-line-soft pt-2">
                            {s.failed > 0 && (
                              <button
                                type="button"
                                disabled={isRunning}
                                onClick={() => void runJobsQueue([job], true, true)}
                                className="rounded-md border border-danger/50 bg-danger-dim px-2 py-0.5 text-[0.75rem] text-danger-soft hover:border-danger disabled:opacity-45"
                              >
                                仅重译失败 ({s.failed})
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isRunning}
                              onClick={() => void runJobsQueue([job], false, true)}
                              className="rounded-md border border-line bg-bg px-2 py-0.5 text-[0.75rem] text-fg-dim hover:border-line-strong hover:text-fg disabled:opacity-45"
                            >
                              重译此文件
                            </button>
                            <button
                              type="button"
                              disabled={isRunning || s.done === 0}
                              onClick={() => void handleDownloadCurrent(job)}
                              className={
                                s.done > 0
                                  ? 'rounded-md border border-ok/60 bg-ok-dim px-2 py-0.5 text-[0.75rem] font-medium text-ok-soft transition-colors hover:bg-ok hover:text-accent-ink disabled:cursor-not-allowed disabled:opacity-45'
                                  : 'rounded-md border border-line bg-bg px-2 py-0.5 text-[0.75rem] text-fg-dim hover:border-line-strong hover:text-fg disabled:opacity-45'
                              }
                            >
                              下载
                            </button>
                            <button
                              type="button"
                              disabled={isRunning || s.done === 0}
                              onClick={() => void handleSendToAss(job)}
                              className="rounded-md border border-line bg-bg px-2 py-0.5 text-[0.75rem] text-fg-dim hover:border-accent hover:text-fg disabled:opacity-45"
                            >
                              送入第 3 步
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* 当前文件状态 */}
              <section className="rounded-xl border border-line bg-panel px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div
                      role="heading"
                      aria-level={2}
                      className="truncate text-[0.9375rem] font-semibold text-fg"
                    >
                      {currentJob.name}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[0.75rem] text-fg-dim">
                      <span className="rounded bg-elevated-2 px-2 py-0.5">
                        {subtitleEncodingLabel(currentJob.encoding)}
                      </span>
                      <span className="rounded bg-elevated-2 px-2 py-0.5">
                        共 {currentCounts.total} 条
                      </span>
                      <span className="rounded bg-ok-dim px-2 py-0.5 text-ok-soft">
                        已译 {currentCounts.done}
                      </span>
                      {currentCounts.failed > 0 && (
                        <span className="rounded bg-danger-dim px-2 py-0.5 font-semibold text-danger-soft">
                          失败 {currentCounts.failed}
                        </span>
                      )}
                      {isBatchMode && (
                        <span className="rounded bg-info-dim px-2 py-0.5 text-info-soft">
                          队列总进度 {queueTotals.totalDone}/{queueTotals.totalCues}
                        </span>
                      )}
                      {runUsageSummary && (
                        <span className="rounded bg-elevated-2 px-2 py-0.5 font-mono text-[0.75rem] text-fg-dim">
                          {runUsageSummary}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <div
                      className="h-1.5 w-40 overflow-hidden rounded-full bg-elevated-2"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={progressPct}
                      aria-label="当前文件翻译进度"
                    >
                      <div
                        className="h-full rounded-full bg-accent transition-all duration-300"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    <span className="whitespace-nowrap font-mono text-[0.8125rem] text-fg-dim">
                      {progressPct}%
                      {isRunning && ` · 运行中（${activeRunningJobIds.length} 个文件）`}
                    </span>
                    {!isRunning && currentCounts.done > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleDownloadCurrent()}
                        title="下载当前文件的译文"
                        className="rounded-md bg-ok px-3 py-1 text-[0.8125rem] font-medium text-accent-ink transition-colors hover:bg-ok-soft"
                      >
                        下载译文
                      </button>
                    )}
                  </div>
                </div>
              </section>

              {/* 严重错误或失败条目提醒 */}
              {fatalError && (
                <div
                  role="alert"
                  className="rounded-lg border border-danger/50 bg-danger-dim px-4 py-2.5 text-[0.8125rem] text-danger-soft"
                >
                  <strong>任务中断：</strong>
                  {fatalError}
                </div>
              )}

              {currentCounts.failed > 0 && !isRunning && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/40 bg-danger-dim px-4 py-2 text-[0.8125rem] text-danger-strong">
                  <span>
                    当前文件有 <strong>{currentCounts.failed}</strong> 条字幕翻译失败（已红标高亮）。导出时将保留单行原文，流入第 3 页会自动归入外语样式，绝不导致后续字幕错位。
                  </span>
                  <button
                    type="button"
                    onClick={() => setFilter('failed')}
                    className="rounded-md border border-danger/60 px-2.5 py-0.5 text-[0.75rem] font-medium text-danger-strong hover:bg-danger/20"
                  >
                    只看失败条目
                  </button>
                </div>
              )}
            </div>

            {/* 双语对照与编辑表格 */}
            <div className="flex min-h-0 flex-1 flex-col px-7 pt-3 compact:px-4">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { key: 'all', label: `全部 (${currentCounts.total})` },
                      { key: 'failed', label: `仅看失败 (${currentCounts.failed})` },
                      {
                        key: 'pending',
                        label: `未翻译 (${currentCounts.pending + currentCounts.translating})`,
                      },
                      { key: 'done', label: `已翻译 (${currentCounts.done})` },
                    ] as Array<{ key: CueFilter; label: string }>
                  ).map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      aria-pressed={filter === tab.key}
                      onClick={() => setFilter(tab.key)}
                      className={[
                        'min-h-[2rem] rounded-full border px-3 py-0.5 text-[0.8125rem] font-medium transition-colors',
                        filter === tab.key
                          ? tab.key === 'failed'
                            ? 'border-danger bg-danger-dim text-danger-soft'
                            : 'border-accent bg-accent-dim text-accent'
                          : 'border-line bg-panel text-fg-dim hover:text-fg',
                      ].join(' ')}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <span className="text-[0.75rem] text-fg-faint">
                  提示：点击任意行「译文」单元格可直接原地修改并自动保存
                </span>
              </div>

              <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-line bg-panel">
                <table className="w-full border-collapse text-left">
                  <thead className="sticky top-0 z-10 border-b border-line bg-elevated text-[0.8125rem] text-fg-dim">
                    <tr>
                      <th scope="col" className="w-14 px-3 py-2 font-mono font-medium">
                        #
                      </th>
                      <th scope="col" className="w-48 px-3 py-2 font-mono font-medium">
                        时间码
                      </th>
                      <th scope="col" className="w-[38%] px-3 py-2 font-medium">
                        原文
                      </th>
                      <th scope="col" className="px-3 py-2 font-medium">
                        译文（点击可编辑）
                      </th>
                      <th scope="col" className="w-28 px-3 py-2 font-medium">
                        状态
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line-soft text-[0.875rem]">
                    {filteredCues.map((cue) => {
                      const isFailed = cue.status === 'failed';
                      const isTranslating = cue.status === 'translating';
                      const isEditing = editingCueId === cue.cueId;
                      const displayText = displayTranslatedText(cue);

                      return (
                        <tr
                          key={cue.cueId}
                          className={[
                            'align-top transition-colors',
                            isFailed
                              ? 'bg-danger/12 hover:bg-danger/18'
                              : isTranslating
                                ? 'bg-accent-dim/25'
                                : 'hover:bg-elevated/65',
                          ].join(' ')}
                        >
                          <td
                            className={[
                              'px-3 py-2.5 font-mono text-[0.8125rem]',
                              isFailed
                                ? 'border-l-4 border-l-danger font-semibold text-danger-soft'
                                : 'text-fg-dim',
                            ].join(' ')}
                          >
                            {cue.index}
                          </td>
                          <td className="px-3 py-2.5 font-mono text-[0.75rem] text-fg-dim">
                            {cue.timecode}
                          </td>
                          <td className="whitespace-pre-wrap px-3 py-2.5 leading-relaxed text-fg">
                            {formatPreviewSourceText(cue.originalText, formatOptions)}
                          </td>
                          <td className="px-3 py-2.5">
                            {isEditing ? (
                              <div className="space-y-1.5">
                                <textarea
                                  rows={2}
                                  autoFocus
                                  value={editingDraft}
                                  onChange={(e) => setEditingDraft(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' && !e.shiftKey) {
                                      e.preventDefault();
                                      commitInlineEdit(cue.cueId);
                                    } else if (e.key === 'Escape') {
                                      setEditingCueId(null);
                                    }
                                  }}
                                  className="w-full rounded-md border border-accent bg-bg px-2.5 py-1.5 text-[0.875rem] text-fg"
                                />
                                <div className="flex items-center gap-2 text-[0.75rem]">
                                  <button
                                    type="button"
                                    onClick={() => commitInlineEdit(cue.cueId)}
                                    className="rounded bg-accent px-2.5 py-0.5 font-semibold text-accent-ink"
                                  >
                                    保存 (Enter)
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingCueId(null)}
                                    className="rounded border border-line px-2.5 py-0.5 text-fg-dim hover:text-fg"
                                  >
                                    取消 (Esc)
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div
                                onClick={() => startInlineEdit(cue)}
                                title="点击手动修改译文"
                                className={[
                                  'min-h-[1.5rem] cursor-text rounded px-1.5 py-0.5 leading-relaxed transition-colors hover:bg-elevated-2/70',
                                  displayText
                                    ? 'text-ok-soft'
                                    : isFailed
                                      ? 'text-danger-soft'
                                      : 'text-fg-faint',
                                ].join(' ')}
                              >
                                {displayText ||
                                  (isFailed
                                    ? '翻译失败（点击此处可手动填入译文，或稍后重译）'
                                    : isTranslating
                                      ? '翻译中...'
                                      : '待翻译')}
                                {isFailed && cue.errorMessage && (
                                  <div className="mt-1 text-[0.75rem] text-danger-soft">
                                    原因：{cue.errorMessage}
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5">
                            {cue.status === 'done' && (
                              <span className="inline-block rounded-full bg-ok-dim px-2.5 py-0.5 text-[0.75rem] font-medium text-ok-soft">
                                已译
                              </span>
                            )}
                            {cue.status === 'failed' && (
                              <span className="inline-block rounded-full bg-danger/25 px-2.5 py-0.5 text-[0.75rem] font-semibold text-danger-soft">
                                失败
                              </span>
                            )}
                            {cue.status === 'translating' && (
                              <span className="inline-block rounded-full bg-accent-dim px-2.5 py-0.5 text-[0.75rem] font-medium text-accent">
                                翻译中
                              </span>
                            )}
                            {cue.status === 'pending' && (
                              <span className="inline-block rounded-full bg-elevated-2 px-2.5 py-0.5 text-[0.75rem] text-fg-dim">
                                待译
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {filteredCues.length === 0 && (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-[0.875rem] text-fg-dim">
                          当前筛选条件下没有字幕条目
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* 底部运行日志抽屉 */}
            <div className="shrink-0 border-t border-line bg-panel">
              <button
                type="button"
                onClick={() => setLogsOpen((v) => !v)}
                aria-expanded={logsOpen}
                className="flex w-full items-center justify-between gap-3 px-7 py-2 text-[0.8125rem] text-fg-dim hover:text-fg compact:px-4"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-fg">调度与降级日志 ({logs.length})</span>
                  {runStats && (
                    <span className="font-mono text-[0.75rem]">
                      API 调用 {runStats.apiCalls} · 协议重试 {runStats.protocolRetries} · 504 超时重试{' '}
                      {runStats.timeoutRetries} · 拆批{' '}
                      {runStats.protocolSplits + runStats.payload413Splits + runStats.timeout504Splits}
                    </span>
                  )}
                  {runUsageSummary && (
                    <span className="font-mono text-[0.75rem]">{runUsageSummary}</span>
                  )}
                </div>
                <span aria-hidden="true">{logsOpen ? '收起 ▲' : '展开 ▼'}</span>
              </button>

              {logsOpen && (
                <div className="max-h-44 overflow-y-auto border-t border-line-soft bg-bg px-7 py-2 font-mono text-[0.75rem] compact:px-4">
                  {logs.length === 0 ? (
                    <div className="py-2 text-fg-faint">尚无运行日志</div>
                  ) : (
                    logs.map((entry) => (
                      <div
                        key={entry.id}
                        className={[
                          'py-0.5 leading-relaxed',
                          entry.level === 'error'
                            ? 'text-danger-soft'
                            : entry.level === 'warn'
                              ? 'text-accent-soft'
                              : entry.level === 'success'
                                ? 'text-ok-soft'
                                : 'text-fg-dim',
                        ].join(' ')}
                      >
                        [{entry.level.toUpperCase()}] {entry.message}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </main>

      {/* 手动粘贴 SRT 弹窗（已有任务时用于追加） */}
      {pasteModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5"
          role="presentation"
          onClick={() => setPasteModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="translate-paste-title"
            className="w-full max-w-2xl rounded-xl border border-line bg-panel p-5 shadow-[var(--shadow-modal)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3">
              <h3 id="translate-paste-title" className="text-[1rem] font-semibold text-fg">
                手动粘贴 SRT 字幕内容
              </h3>
              <button
                type="button"
                onClick={() => setPasteModalOpen(false)}
                className="rounded-lg border border-line px-3 py-1 text-[0.8125rem] text-fg-dim hover:border-line-strong hover:text-fg"
              >
                关闭
              </button>
            </div>
            <div className="mt-3">
              <label htmlFor="translate-paste-name" className="mb-1 block text-[0.8125rem] text-fg-dim">
                虚拟文件名
              </label>
              <input
                id="translate-paste-name"
                type="text"
                autoFocus
                value={pasteName}
                onChange={(e) => setPasteName(e.target.value)}
                className="w-full rounded-lg border border-line bg-bg px-3 py-1.5 font-mono text-[0.8125rem] text-fg focus:border-accent"
              />
            </div>
            <label htmlFor="translate-paste-body" className="sr-only">
              SRT 内容
            </label>
            <textarea
              id="translate-paste-body"
              rows={11}
              value={pasteDraft}
              onChange={(e) => setPasteDraft(e.target.value)}
              placeholder="在此粘贴完整 .srt 内容..."
              className="mt-3 w-full rounded-lg border border-line bg-bg p-3 font-mono text-[0.8125rem] text-fg focus:border-accent"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPasteModalOpen(false)}
                className="rounded-lg border border-line px-4 py-1.5 text-[0.875rem] text-fg-dim hover:text-fg"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const cleanName = pasteName.trim()
                    ? /\.srt$/i.test(pasteName.trim())
                      ? pasteName.trim()
                      : `${pasteName.trim()}.srt`
                    : 'pasted_subtitle.srt';
                  const job = addParsedJob(cleanName, pasteDraft, 'UTF-8');
                  if (!job) {
                    showToast('未解析到有效 SRT 字幕条目', 'err');
                    return;
                  }
                  setJobs((prev) => [...prev, job]);
                  setSelectedJobId(job.id);
                  setPasteModalOpen(false);
                  setPasteDraft('');
                  showToast(`已导入 ${cleanName}（共 ${job.cues.length} 条字幕）`, 'ok');
                }}
                className="rounded-lg bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink hover:bg-accent-hover"
              >
                确认导入
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 三标签配置中心弹窗：模型与 API 方案 / 提示词（全局） / 术语表 */}
      <TranslatorSettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        isRunning={isRunning}
        profileStore={profileStore}
        promptStore={promptStore}
        glossaryStore={glossaryStore}
        onClose={() => setSettingsOpen(false)}
        onProfileStoreChange={setProfileStore}
        onPromptStoreChange={setPromptStore}
        onGlossaryStoreChange={setGlossaryStore}
        onToast={showToast}
      />

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
