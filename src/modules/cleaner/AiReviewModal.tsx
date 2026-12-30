'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  applyCleanerConnectionToTranslatorActive,
  applyLlmConnectionOnly,
  createDefaultLlmConfig,
  createDefaultLlmProfileStore,
  getActiveLlmProfile,
  getProviderPreset,
  LLM_PROVIDER_PRESETS,
  LlmConfig,
  LlmProfileStore,
  LlmProviderId,
  loadCleanerLlmConfig,
  loadLlmProfileStore,
  normalizeLlmApiUrl,
  saveCleanerLlmConfig,
} from '@/lib/llm/configStore';
import { LlmProxySettingsSection } from '@/components/LlmProxySettingsSection';
import {
  AI_REVIEW_PROMPT_STORAGE_KEY,
  syncAppPresetsToBackend,
} from '@/lib/llm/desktopVaultBridge';
import { completeLlmText, LlmRequestError, LlmUsage } from '@/lib/llm/llmClient';
import { accumulateLlmUsage, formatLlmUsageSummary } from '@/modules/translator/batchRunner';
import {
  AI_REVIEW_CATEGORIES,
  AI_REVIEW_LANGUAGES,
  AiReviewCategory,
  AiReviewSuggestion,
  buildAiReviewMessages,
  buildCueOverrideMapFromSuggestions,
  buildDefaultAiReviewSystemPrompt,
  computeInlineDiff,
  getCategoryMeta,
  parseAndValidateAiReviewResponse,
  prepareReviewBatch,
} from './aiReviewProtocol';
import { SubtitleCue } from './cleanEngine';

type CategoryFilter = 'all' | AiReviewCategory;

interface AiReviewModalProps {
  open: boolean;
  fileName: string;
  cues: readonly SubtitleCue[];
  existingOverrideCount: number;
  onClose: () => void;
  onApplyOverrides: (overrides: Record<string, string>, appliedCount: number) => void;
  onClearOverrides: () => void;
}

export function AiReviewModal({
  open,
  fileName,
  cues,
  existingOverrideCount,
  onClose,
  onApplyOverrides,
  onClearOverrides,
}: AiReviewModalProps) {
  const [llmConfig, setLlmConfig] = useState<LlmConfig>(() => createDefaultLlmConfig());
  const [showApiKey, setShowApiKey] = useState(false);
  const [translatorProfiles, setTranslatorProfiles] = useState<LlmProfileStore>(() =>
    createDefaultLlmProfileStore(),
  );
  const [transferSourceProfileId, setTransferSourceProfileId] = useState('');
  const [transferNotice, setTransferNotice] = useState<{
    kind: 'ok' | 'info' | 'err';
    text: string;
  } | null>(null);
  const [batchSize, setBatchSize] = useState(20);
  const [concurrency, setConcurrency] = useState(3);
  const [language, setLanguage] = useState('English');
  const [allCapsToNormal, setAllCapsToNormal] = useState(false);

  // 自定义提示词：null 表示使用默认提示词
  const [promptOverride, setPromptOverride] = useState<string | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);

  const [suggestions, setSuggestions] = useState<AiReviewSuggestion[]>([]);
  const [activeCategory, setActiveCategory] = useState<CategoryFilter>('all');
  const [focusedId, setFocusedId] = useState<string | null>(null);

  // 预览表内「之后」列原地编辑状态
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');

  // 运行进度与汇总
  const [isRunning, setIsRunning] = useState(false);
  const [processedCues, setProcessedCues] = useState(0);
  const [rejectedHallucinations, setRejectedHallucinations] = useState(0);
  const [statusMessage, setStatusMessage] = useState('点击「开始审阅」调用大模型检查拼写、语法、标点与大小写问题');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [usageSummary, setUsageSummary] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  // 打开弹窗时读取清理页独立 LLM 配置，并同步翻译页方案列表用于凭据互通
  useEffect(() => {
    if (!open) return;
    const loaded = loadCleanerLlmConfig();
    const loadedProfiles = loadLlmProfileStore();
    let savedPrompt: string | null = null;
    try {
      savedPrompt = window.localStorage.getItem(AI_REVIEW_PROMPT_STORAGE_KEY);
    } catch {
      // 隐私模式下忽略
    }
    queueMicrotask(() => {
      setLlmConfig(loaded);
      setTranslatorProfiles(loadedProfiles);
      setTransferSourceProfileId(loadedProfiles.activeProfileId);
      setTransferNotice(null);
      setErrorMessage(null);
      setUsageSummary(null);
      setPromptOverride(savedPrompt && savedPrompt.trim() ? savedPrompt : null);
    });
  }, [open]);

  // 关闭时中止未完成请求
  useEffect(() => {
    if (!open && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [open]);

  // 组件卸载（非仅 open 变 false）时同样中止在途请求，避免孤儿请求。
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryFilter, number> = {
      all: suggestions.length,
      spelling: 0,
      grammar: 0,
      punctuation: 0,
      casing: 0,
      other: 0,
    };
    for (const s of suggestions) {
      counts[s.category]++;
    }
    return counts;
  }, [suggestions]);

  const visibleSuggestions = useMemo(() => {
    if (activeCategory === 'all') return suggestions;
    return suggestions.filter((s) => s.category === activeCategory);
  }, [suggestions, activeCategory]);

  const selectedCount = useMemo(
    () => suggestions.filter((s) => s.selected).length,
    [suggestions],
  );

  const focusedSuggestion = useMemo(() => {
    if (focusedId) {
      const hit = visibleSuggestions.find((s) => s.id === focusedId);
      if (hit) return hit;
    }
    return visibleSuggestions[0] ?? null;
  }, [focusedId, visibleSuggestions]);

  const defaultPrompt = useMemo(
    () => buildDefaultAiReviewSystemPrompt(language, { allCapsToNormal }),
    [language, allCapsToNormal],
  );
  const effectivePrompt = promptOverride ?? defaultPrompt;
  const promptCleared = promptOverride !== null && promptOverride.trim().length === 0;
  const promptMissingJson = effectivePrompt.trim().length > 0 && !effectivePrompt.toUpperCase().includes('JSON');

  // Esc：正在行内编辑「之后」输入框时仅取消编辑，否则关闭弹窗（运行中先中止在途请求）。
  useEffect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (editingId !== null) {
        setEditingId(null);
        return;
      }
      abortRef.current?.abort();
      onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, editingId, onClose]);

  if (!open) return null;

  const updatePrompt = (value: string) => {
    const next = value === defaultPrompt ? null : value;
    setPromptOverride(next);
    try {
      if (next) window.localStorage.setItem(AI_REVIEW_PROMPT_STORAGE_KEY, next);
      else window.localStorage.removeItem(AI_REVIEW_PROMPT_STORAGE_KEY);
    } catch {
      // 隐私模式下仅保留内存态
    }
    void syncAppPresetsToBackend();
  };

  const resetPrompt = () => {
    setPromptOverride(null);
    try {
      window.localStorage.removeItem(AI_REVIEW_PROMPT_STORAGE_KEY);
    } catch {
      // 忽略
    }
    void syncAppPresetsToBackend();
  };

  const handleProviderSelect = (providerId: LlmProviderId) => {
    const preset = getProviderPreset(providerId);
    const next: LlmConfig = {
      ...llmConfig,
      providerId,
      apiUrl: preset.apiUrl,
      model: preset.defaultModel,
    };
    setLlmConfig(next);
    saveCleanerLlmConfig(next);
  };

  const updateConfig = (patch: Partial<LlmConfig>) => {
    setLlmConfig((prev) => {
      const next = { ...prev, ...patch };
      saveCleanerLlmConfig(next);
      return next;
    });
  };

  const handleApplyTranslatorConnection = () => {
    const sourceId = transferSourceProfileId || translatorProfiles.activeProfileId;
    const source =
      translatorProfiles.profiles.find((profile) => profile.id === sourceId) ??
      getActiveLlmProfile(translatorProfiles);
    const sourceUrl = source.config.apiUrl.trim();
    const sourceKey = source.config.apiKey.trim();

    if (!sourceUrl && !sourceKey) {
      setTransferNotice({
        kind: 'err',
        text: `翻译方案「${source.name}」尚未填写中转站地址或 API Key，未做任何修改`,
      });
      return;
    }

    const currentUrl = llmConfig.apiUrl.trim();
    const currentKey = llmConfig.apiKey.trim();
    const keptKey = !sourceKey && Boolean(currentKey);
    // 目标方案缺省字段一律保留清理页现值，绝不静默清空已有中转站 / Key。
    const updated = saveCleanerLlmConfig(
      applyLlmConnectionOnly(llmConfig, {
        providerId: source.config.providerId,
        apiUrl: sourceUrl || currentUrl,
        apiKey: sourceKey || currentKey,
      }),
    );
    setLlmConfig(updated);
    setTransferNotice({
      kind: 'ok',
      text: keptKey
        ? `已套用翻译方案「${source.name}」的中转站；目标方案未填写 API Key，已保留清理页现有 Key，审阅模型「${updated.model}」保持不变`
        : `已套用翻译方案「${source.name}」的中转站/Key，审阅模型「${updated.model}」保持不变`,
    });
  };

  const handleApplyConnectionToTranslator = () => {
    if (!llmConfig.apiUrl.trim()) {
      setTransferNotice({ kind: 'err', text: '请先填写 API 接口地址，再套用到翻译页' });
      return;
    }
    if (getProviderPreset(llmConfig.providerId).requiresApiKey && !llmConfig.apiKey.trim()) {
      setTransferNotice({ kind: 'err', text: '请先填写 API Key，再套用到翻译页' });
      return;
    }
    const nextStore = applyCleanerConnectionToTranslatorActive(llmConfig);
    const translatedActive = getActiveLlmProfile(nextStore);
    setTranslatorProfiles(nextStore);
    setTransferSourceProfileId(nextStore.activeProfileId);
    const url = normalizeLlmApiUrl(translatedActive.config.apiUrl);
    const keyHint = translatedActive.config.apiKey
      ? '与 API Key'
      : '';
    setTransferNotice({
      kind: 'ok',
      text: `已将中转站${keyHint}套用到翻译页（${url}），翻译模型「${translatedActive.config.model}」保持不变`,
    });
  };

  const handleStartReview = async () => {
    if (isRunning || cues.length === 0) return;

    const normalizedUrl = normalizeLlmApiUrl(llmConfig.apiUrl);
    const activeConfig: LlmConfig = { ...llmConfig, apiUrl: normalizedUrl };
    if (normalizedUrl !== llmConfig.apiUrl) {
      updateConfig({ apiUrl: normalizedUrl });
    }

    if (!activeConfig.apiUrl) {
      setErrorMessage('请先填写 API 接口地址');
      return;
    }
    if (!activeConfig.model.trim()) {
      setErrorMessage('请先填写模型名称');
      return;
    }
    const preset = getProviderPreset(activeConfig.providerId);
    if (preset.requiresApiKey && !activeConfig.apiKey.trim()) {
      setErrorMessage('请先填写 API Key（本地 Ollama 可留空）');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;

    setIsRunning(true);
    setErrorMessage(null);
    setSuggestions([]);
    setFocusedId(null);
    setEditingId(null);
    setProcessedCues(0);
    setRejectedHallucinations(0);
    setUsageSummary(null);

    const safeBatchSize = Math.max(1, Math.min(100, Math.floor(batchSize) || 20));
    const safeConcurrency = Math.max(1, Math.min(5, Math.floor(concurrency) || 3));

    const batchStarts: number[] = [];
    for (let start = 0; start < cues.length; start += safeBatchSize) {
      batchStarts.push(start);
    }
    const workerCount = Math.min(safeConcurrency, batchStarts.length);

    let nextBatchIndex = 0;
    let totalFound = 0;
    let totalRejected = 0;
    let completedCues = 0;
    let totalUsage: LlmUsage | undefined;
    const errorState: { current: Error | null } = { current: null };

    // 并发乱序返回时增量合并并按原始字幕顺序排序；不覆盖用户已做的勾选 / 行内编辑。
    const publishSuggestions = (incoming: AiReviewSuggestion[]) => {
      setSuggestions((prev) => {
        const existingIds = new Set(prev.map((s) => s.id));
        const additions = incoming.filter((s) => !existingIds.has(s.id));
        if (additions.length === 0) return prev;
        return [...prev, ...additions].sort((a, b) => a.cueIndex - b.cueIndex);
      });
    };

    const runWorker = async () => {
      while (true) {
        if (controller.signal.aborted || errorState.current) return;
        const batchIndex = nextBatchIndex;
        nextBatchIndex += 1;
        if (batchIndex >= batchStarts.length) return;

        const start = batchStarts[batchIndex];
        const batch = prepareReviewBatch(cues, start, safeBatchSize);
        if (batch.length === 0) return;

        try {
          const messages = buildAiReviewMessages(batch, language, {
            allCapsToNormal,
            systemPromptOverride: promptOverride,
          });
          const res = await completeLlmText(activeConfig, messages, {
            temperature: 0.1,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;

          if (res.usage) {
            totalUsage = accumulateLlmUsage(totalUsage, res.usage);
            setUsageSummary(formatLlmUsageSummary(totalUsage));
          }

          const parsed = parseAndValidateAiReviewResponse(res.text, batch);
          totalFound += parsed.suggestions.length;
          totalRejected += parsed.rejectedHallucinations;

          if (parsed.suggestions.length > 0) {
            publishSuggestions(parsed.suggestions);
            setFocusedId((prev) => prev ?? parsed.suggestions[0].id);
          }
          completedCues += batch.length;
          setProcessedCues(completedCues);
          setRejectedHallucinations(totalRejected);
          setStatusMessage(`正在审阅 - 已完成 ${completedCues} / ${cues.length} 条字幕...`);
        } catch (error) {
          if (
            controller.signal.aborted ||
            (error instanceof LlmRequestError && error.code === 'ABORTED')
          ) {
            return;
          }
          // 任意批失败时立即中止其他并发请求，但保留已成功批次的建议。
          if (!errorState.current) {
            errorState.current =
              error instanceof Error ? error : new Error('AI 审阅请求失败');
            controller.abort();
          }
          return;
        }
      }
    };

    setStatusMessage(
      `正在并发审阅（${workerCount} 路） - 已完成 0 / ${cues.length} 条字幕...`,
    );

    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      if (errorState.current) {
        setErrorMessage(errorState.current.message);
        setStatusMessage(
          `审阅中断 - 已保留 ${totalFound} 条建议，其他未完成请求已立即中止`,
        );
      } else if (controller.signal.aborted) {
        setStatusMessage(
          `已停止审阅 - 已处理 ${completedCues} 条字幕，发现 ${totalFound} 条建议`,
        );
      } else {
        setStatusMessage(
          `审阅完成 - ${cues.length} 条字幕中共发现 ${totalFound} 条建议${
            totalRejected > 0
              ? `（已拦截 ${totalRejected} 条未通过原文校验的异常建议）`
              : ''
          }`,
        );
      }
    } catch (error) {
      if (error instanceof LlmRequestError && error.code === 'ABORTED') {
        setStatusMessage(`已停止审阅 - 当前已发现 ${totalFound} 条建议`);
      } else {
        const msg = error instanceof Error ? error.message : 'AI 审阅请求失败';
        setErrorMessage(msg);
        setStatusMessage(`审阅中断 - 已发现 ${totalFound} 条建议`);
      }
    } finally {
      setIsRunning(false);
      // 只有当前请求仍是活动 controller 时才清空，避免覆盖后续新请求。
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const handleStopReview = () => {
    abortRef.current?.abort();
  };

  const toggleSelectOne = (id: string) => {
    setSuggestions((prev) =>
      prev.map((s) => (s.id === id ? { ...s, selected: !s.selected } : s)),
    );
  };

  const applySelectionToVisible = (mode: 'all' | 'none' | 'invert') => {
    const visibleIds = new Set(visibleSuggestions.map((s) => s.id));
    setSuggestions((prev) =>
      prev.map((s) => {
        if (!visibleIds.has(s.id)) return s;
        if (mode === 'all') return { ...s, selected: true };
        if (mode === 'none') return { ...s, selected: false };
        return { ...s, selected: !s.selected };
      }),
    );
  };

  const beginInlineEdit = (s: AiReviewSuggestion) => {
    setFocusedId(s.id);
    setEditingId(s.id);
    setEditingDraft(s.after);
  };

  const commitInlineEdit = (id: string) => {
    const trimmed = editingDraft.trim();
    if (trimmed) {
      setSuggestions((prev) =>
        prev.map((s) =>
          s.id === id
            ? {
                ...s,
                after: trimmed,
                selected: true, // 用户手动修改后自动保持选中
              }
            : s,
        ),
      );
    }
    setEditingId(null);
  };

  const restoreOriginalAiSuggestion = (id: string) => {
    setSuggestions((prev) =>
      prev.map((s) => (s.id === id ? { ...s, after: s.originalAiAfter } : s)),
    );
  };

  const handleApplySelected = (closeAfter: boolean) => {
    const overrides = buildCueOverrideMapFromSuggestions(suggestions);
    const count = Object.keys(overrides).length;
    if (count > 0) {
      onApplyOverrides(overrides, count);
    }
    if (closeAfter) {
      onClose();
    }
  };

  const handleClose = () => {
    // 关闭弹窗（× / 取消 / Esc）时先中止所有在途并发请求，避免后台孤儿请求继续发包或报错。
    abortRef.current?.abort();
    onClose();
  };

  const progressPct = cues.length > 0 ? Math.round((processedCues / cues.length) * 100) : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`AI 审阅 - ${fileName}`}
        className="flex h-[min(90vh,54rem)] w-full max-w-[78rem] flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)] text-[var(--text)] shadow-[var(--shadow-modal)]"
      >
        {/* 标题栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--elevated)] px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-dim font-mono text-[0.8125rem] font-bold text-accent">
              AI
            </span>
            <h2 className="truncate text-[1rem] font-semibold text-[var(--text)]">
              AI 审阅 - {fileName}
            </h2>
            <span className="hidden rounded bg-[var(--elevated-2)] px-2 py-0.5 font-mono text-[0.75rem] text-[var(--text-dim)] sm:inline">
              共 {cues.length} 条字幕
            </span>
            {existingOverrideCount > 0 && (
              <span className="rounded bg-ok-dim px-2 py-0.5 text-[0.75rem] font-medium text-ok-soft">
                当前已生效 {existingOverrideCount} 项审阅修改
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {existingOverrideCount > 0 && (
              <button
                type="button"
                disabled={isRunning}
                onClick={onClearOverrides}
                className="rounded-md border border-danger/45 bg-danger/10 px-2.5 py-1 text-[0.75rem] text-danger-soft hover:bg-danger/20 disabled:opacity-50"
              >
                清除已应用修改
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              aria-label="关闭 AI 审阅弹窗"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[1.125rem] text-[var(--text-dim)] hover:border-[var(--border)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
            >
              ×
            </button>
          </div>
        </div>

        {/* 外发数据隐私提示条 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-accent/25 bg-accent-dim/30 px-5 py-1.5 text-[0.75rem] text-accent-soft">
          <span>
            注意：开始审阅后，当前字幕文本将发送至所选的第三方 LLM 服务商。API Key 仅保存在本机浏览器 localStorage。
          </span>
          <span className="text-[var(--text-dim)]">
            提示：在「之后」列直接点击任意建议，可原地手工修正 AI 的误判
          </span>
        </div>

        {/* 凭据互通操作栏：服务商/模型独立，仅按需同步连接信息 */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--elevated)] px-5 py-1.5 text-[0.75rem]">
          <span className="font-medium text-[var(--text-dim)]">
            审阅页与翻译页服务商/模型相互独立，互不影响
          </span>
          <span className="text-[var(--text-faint)]">·</span>
          {translatorProfiles.profiles.length > 1 && (
            <select
              value={transferSourceProfileId}
              disabled={isRunning}
              onChange={(e) => setTransferSourceProfileId(e.target.value)}
              title="选择要套用连接信息的翻译页方案"
              className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-[0.75rem] text-[var(--text)] focus:border-accent disabled:opacity-50"
            >
              {translatorProfiles.profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} — {profile.config.model}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            disabled={isRunning || translatorProfiles.profiles.length === 0}
            onClick={handleApplyTranslatorConnection}
            title="仅同步翻译页的服务商类型、中转站地址与 API Key，保留当前审阅模型"
            className="rounded-md border border-accent/45 bg-accent-dim/40 px-2.5 py-1 text-[0.75rem] text-accent hover:bg-accent-dim disabled:opacity-45"
          >
            从翻译页套用中转站/Key
          </button>
          <button
            type="button"
            disabled={isRunning}
            onClick={handleApplyConnectionToTranslator}
            title="仅同步当前审阅页的服务商类型、中转站地址与 API Key 到翻译页当前方案，绝不改动翻译模型"
            className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:border-accent hover:text-[var(--text)] disabled:opacity-45"
          >
            套用中转站/Key 到翻译页
          </button>
          {transferNotice && (
            <span
              className={[
                'rounded px-2 py-1',
                transferNotice.kind === 'ok'
                  ? 'bg-ok-dim text-ok-soft'
                  : transferNotice.kind === 'err'
                    ? 'bg-danger/15 text-danger-soft'
                    : 'bg-[var(--elevated-2)] text-[var(--text-dim)]',
              ].join(' ')}
            >
              {transferNotice.text}
            </span>
          )}
        </div>

        {/* 顶部配置栏（仿 Subtitle Edit 紧凑一行，支持单独覆盖） */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--panel)] px-5 py-2.5">
          <span className="text-[0.8125rem] font-medium text-[var(--text-dim)]">引擎</span>
          <select
            value={llmConfig.providerId}
            disabled={isRunning}
            onChange={(e) => handleProviderSelect(e.target.value as LlmProviderId)}
            className="rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1.5 text-[0.8125rem] text-[var(--text)] focus:border-accent "
          >
            {LLM_PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>

          <input
            type="text"
            value={llmConfig.apiUrl}
            disabled={isRunning}
            onChange={(e) => updateConfig({ apiUrl: e.target.value })}
            onBlur={() => updateConfig({ apiUrl: normalizeLlmApiUrl(llmConfig.apiUrl) })}
            placeholder="https://api.deepseek.com/v1/chat/completions"
            title="API 接口地址"
            className="min-w-[14rem] flex-[1.5] rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1.5 font-mono text-[0.8125rem] text-[var(--text)] focus:border-accent "
          />

          <input
            type="text"
            value={llmConfig.model}
            disabled={isRunning}
            onChange={(e) => updateConfig({ model: e.target.value })}
            placeholder="deepseek-chat"
            title="模型名称（可本次单独覆盖）"
            className="w-40 rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1.5 font-mono text-[0.8125rem] text-[var(--text)] focus:border-accent "
          />

          <div className="flex items-center gap-1">
            <input
              type={showApiKey ? 'text' : 'password'}
              value={llmConfig.apiKey}
              disabled={isRunning}
              onChange={(e) => updateConfig({ apiKey: e.target.value })}
              placeholder="API Key"
              autoComplete="off"
              className="w-36 rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1.5 font-mono text-[0.8125rem] text-[var(--text)] focus:border-accent "
            />
            <button
              type="button"
              onClick={() => setShowApiKey((v) => !v)}
              title={showApiKey ? '隐藏 API Key' : '显示 API Key'}
              className="rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2 py-1.5 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)]"
            >
              {showApiKey ? '隐' : '显'}
            </button>
          </div>

          <label className="flex items-center gap-1 text-[0.8125rem] text-[var(--text-dim)]" title="每批发送审阅的字幕条数">
            <span>每批</span>
            <input
              type="number"
              min={1}
              max={100}
              value={batchSize}
              disabled={isRunning}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(n)) setBatchSize(Math.min(100, Math.max(1, n)));
              }}
              className="w-14 rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2 py-1.5 text-center font-mono text-[0.8125rem] text-[var(--text)] focus:border-accent "
            />
          </label>

          <label className="flex items-center gap-1 text-[0.8125rem] text-[var(--text-dim)]" title="同时发送的批次数（1 = 串行，越大越快但更易触发限流）">
            <span>并发</span>
            <select
              value={concurrency}
              disabled={isRunning}
              onChange={(e) => setConcurrency(Number.parseInt(e.target.value, 10) || 3)}
              aria-label="AI 审阅并发数"
              className="rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2 py-1.5 text-center font-mono text-[0.8125rem] text-[var(--text)] focus:border-accent disabled:cursor-not-allowed disabled:opacity-60"
            >
              <option value={1}>1</option>
              <option value={3}>3</option>
              <option value={5}>5</option>
            </select>
          </label>

          <select
            value={language}
            disabled={isRunning}
            onChange={(e) => setLanguage(e.target.value)}
            title="源字幕语言"
            className="rounded-full border border-accent/45 bg-info-dim px-3 py-1.5 text-[0.8125rem] font-medium text-info-soft focus:border-accent "
          >
            {AI_REVIEW_LANGUAGES.map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
          </select>

          <label
            title="将 ALL CAPS（全大写）与 all-lowercase（全小写）字幕规范为自然句首大小写，保留 I / 专有名词 / 缩写"
            className={[
              'flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 text-[0.8125rem] font-medium transition-colors',
              allCapsToNormal
                ? 'border-accent bg-info-dim text-info-soft'
                : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)]',
              isRunning ? 'cursor-not-allowed opacity-45' : '',
            ].join(' ')}
          >
            <input
              type="checkbox"
              checked={allCapsToNormal}
              disabled={isRunning}
              onChange={(e) => setAllCapsToNormal(e.target.checked)}
              className="h-3.5 w-3.5 cursor-pointer disabled:cursor-not-allowed"
            />
            <span>Aa 规范全大写/全小写</span>
          </label>

          {promptOverride !== null && (
            <span
              className="rounded-full border border-accent/45 bg-accent-dim px-3 py-1.5 text-[0.75rem] text-accent"
              title="自定义提示词会完全覆盖默认提示词，Aa 开关与语言设置均不生效"
            >
              自定义提示词生效中，Aa 开关未生效（点「恢复默认提示词」启用）
            </span>
          )}
        </div>

        {/* 连接配置区：共享全局代理设置（紧凑模式，与翻译页实时同步） */}
        <div className="shrink-0 border-b border-[var(--border)] bg-[var(--panel)] px-5 py-2">
          <LlmProxySettingsSection compact />
        </div>

        {/* 折叠区：自定义提示词（默认折叠） */}
        <div className="shrink-0 border-b border-[var(--border)] bg-[var(--panel)] px-5">
          <button
            type="button"
            onClick={() => setPromptOpen((v) => !v)}
            aria-expanded={promptOpen}
            className="flex w-full items-center justify-between gap-2 py-2 text-left"
          >
            <span className="flex items-center gap-2 text-[0.8125rem] font-medium text-[var(--text)]">
              <span className="text-[0.75rem] text-[var(--text-dim)]">
                {promptOpen ? '▼' : '▶'}
              </span>
              自定义提示词
            </span>
            <span
              className={[
                'rounded px-2 py-0.5 text-[0.75rem] font-medium',
                promptOverride !== null
                  ? 'bg-accent-dim text-accent'
                  : 'bg-[var(--elevated-2)] text-[var(--text-dim)]',
              ].join(' ')}
            >
              {promptOverride !== null ? '已自定义' : '使用默认'}
            </span>
          </button>

          {promptOpen && (
            <div className="max-h-64 space-y-2 overflow-auto pb-3">
              <textarea
                value={effectivePrompt}
                disabled={isRunning}
                onChange={(e) => updatePrompt(e.target.value)}
                aria-label="AI 审阅系统提示词"
                className="h-40 w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-3 py-2 font-mono text-[0.8125rem] leading-relaxed text-[var(--text)] focus:border-accent disabled:cursor-not-allowed disabled:opacity-60"
              />
              {promptCleared && (
                <div className="text-[0.75rem] text-accent">
                  提示词已清空，本次审阅将自动回退使用默认提示词
                </div>
              )}
              {promptMissingJson && (
                <div className="text-[0.75rem] text-accent">
                  提示词中未发现「JSON」，可能导致解析失败
                </div>
              )}
              {allCapsToNormal && (
                <div className="text-[0.75rem] text-[var(--text-faint)]">
                  提示：若清理规则开启了「删除全大写行」，全大写字幕在进入 AI 审阅前已被删除；全小写字幕仍会保留并参与规范。
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 text-[0.75rem] text-[var(--text-dim)]">
                <button
                  type="button"
                  disabled={isRunning || promptOverride === null}
                  onClick={resetPrompt}
                  className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[0.75rem] text-[var(--text)] hover:border-accent/60 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  恢复默认提示词
                </button>
                <span className="text-right">
                  {effectivePrompt.length} 字符 · 自定义后将忽略「全大写/全小写」开关与语言设置，需自行保证仍输出 JSON 数组
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 建议分类筛选胶囊 + 右侧全选/全不选/反选 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--panel)] px-5 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[0.8125rem] font-medium text-[var(--text-dim)]">建议</span>
            <button
              type="button"
              onClick={() => setActiveCategory('all')}
              className={[
                'rounded-full border px-3 py-0.5 text-[0.8125rem] font-medium transition-colors',
                activeCategory === 'all'
                  ? 'border-accent bg-info-dim text-info-soft'
                  : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)] hover:text-[var(--text)]',
              ].join(' ')}
            >
              全部 ({categoryCounts.all})
            </button>

            {AI_REVIEW_CATEGORIES.map((cat) => (
              <button
                key={cat.key}
                type="button"
                onClick={() => setActiveCategory(cat.key)}
                className={[
                  'flex items-center gap-1.5 rounded-full border px-3 py-0.5 text-[0.8125rem] font-medium transition-colors',
                  activeCategory === cat.key
                    ? 'border-accent bg-accent-dim/60 text-accent'
                    : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)] hover:text-[var(--text)]',
                ].join(' ')}
              >
                <span
                  className="inline-block h-2 w-2 rounded-full"
                  style={{ backgroundColor: cat.dotColor }}
                />
                <span>
                  {cat.label} ({categoryCounts[cat.key]})
                </span>
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={visibleSuggestions.length === 0}
              onClick={() => applySelectionToVisible('all')}
              title="全选当前列表"
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-40"
            >
              全选
            </button>
            <button
              type="button"
              disabled={visibleSuggestions.length === 0}
              onClick={() => applySelectionToVisible('none')}
              title="取消全选当前列表"
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-40"
            >
              全不选
            </button>
            <button
              type="button"
              disabled={visibleSuggestions.length === 0}
              onClick={() => applySelectionToVisible('invert')}
              title="反选当前列表"
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-40"
            >
              ⇄ 反选
            </button>
          </div>
        </div>

        {/* 错误提示 */}
        {errorMessage && (
          <div className="shrink-0 border-b border-danger/50 bg-danger/15 px-5 py-2 text-[0.8125rem] text-danger-soft">
            <strong>审阅出错：</strong>
            {errorMessage}
          </div>
        )}

        {/* 核心 5 列审阅表格（应用 | # | 操作 | 之前 | 之后[词级绿色高亮 + 可原地编辑]） */}
        <div className="min-h-0 flex-1 overflow-auto bg-bg">
          <table className="w-full border-collapse text-left">
            <thead className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--elevated)] text-[0.8125rem] text-[var(--text-dim)]">
              <tr>
                <th className="w-16 px-3 py-2 text-center font-medium">应用</th>
                <th className="w-16 px-2 py-2 font-mono font-medium">#</th>
                <th className="w-28 px-2 py-2 font-medium">操作</th>
                <th className="w-[38%] px-3 py-2 font-medium">之前</th>
                <th className="px-3 py-2 font-medium">之后（点击可直接修改）</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-soft)] text-[0.875rem]">
              {visibleSuggestions.map((item) => {
                const catMeta = getCategoryMeta(item.category);
                const isFocused = focusedSuggestion?.id === item.id;
                const isEditing = editingId === item.id;
                const isManuallyEdited = item.after !== item.originalAiAfter;
                const diffSegments = computeInlineDiff(item.before, item.after);

                return (
                  <tr
                    key={item.id}
                    onClick={() => setFocusedId(item.id)}
                    className={[
                      'cursor-pointer align-top transition-colors',
                      isFocused
                        ? 'bg-info-dim/75'
                        : 'hover:bg-[var(--elevated)]/65',
                    ].join(' ')}
                  >
                    <td
                      className="px-3 py-2.5 text-center"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={item.selected}
                        onChange={() => toggleSelectOne(item.id)}
                        className="h-4 w-4 cursor-pointer "
                      />
                    </td>
                    <td className="px-2 py-2.5 font-mono text-[0.8125rem] text-[var(--text-dim)]">
                      {item.cueIndex}
                    </td>
                    <td className="px-2 py-2.5">
                      <span
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[0.75rem] font-medium"
                        style={{
                          backgroundColor: catMeta.badgeBg,
                          color: catMeta.badgeText,
                          borderColor: catMeta.badgeBorder,
                        }}
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: catMeta.dotColor }}
                        />
                        {catMeta.label}
                      </span>
                    </td>
                    <td className="whitespace-pre-wrap px-3 py-2.5 leading-relaxed text-[var(--text)]">
                      {item.before}
                    </td>
                    <td
                      className="px-3 py-2.5"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isEditing) beginInlineEdit(item);
                      }}
                    >
                      {isEditing ? (
                        <div className="space-y-1.5" onClick={(e) => e.stopPropagation()}>
                          <textarea
                            rows={2}
                            autoFocus
                            value={editingDraft}
                            onChange={(e) => setEditingDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                commitInlineEdit(item.id);
                              } else if (e.key === 'Escape') {
                                e.stopPropagation();
                                setEditingId(null);
                              }
                            }}
                            className="w-full rounded-md border border-accent bg-[var(--panel)] px-2.5 py-1.5 text-[0.875rem] leading-relaxed text-[var(--text)] "
                          />
                          <div className="flex items-center gap-2 text-[0.75rem]">
                            <button
                              type="button"
                              onClick={() => commitInlineEdit(item.id)}
                              className="rounded bg-accent px-2.5 py-0.5 font-semibold text-accent-ink"
                            >
                              保存修改 (Enter)
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="rounded border border-[var(--border)] px-2.5 py-0.5 text-[var(--text-dim)] hover:text-[var(--text)]"
                            >
                              取消 (Esc)
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="group flex items-start justify-between gap-2 rounded px-1.5 py-0.5 hover:bg-[var(--elevated-2)]/65">
                          <div className="whitespace-pre-wrap leading-relaxed text-[var(--text)]">
                            {diffSegments.map((seg, idx) => {
                              if (seg.type === 'removed') return null;
                              if (seg.type === 'added') {
                                return (
                                  <mark
                                    key={idx}
                                    className="rounded bg-ok/28 px-0.5 text-ok-soft"
                                  >
                                    {seg.text}
                                  </mark>
                                );
                              }
                              return <span key={idx}>{seg.text}</span>;
                            })}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {isManuallyEdited && (
                              <>
                                <span className="rounded bg-accent-dim px-1.5 py-0.5 text-[0.7rem] font-medium text-accent">
                                  已微调
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    restoreOriginalAiSuggestion(item.id);
                                  }}
                                  className="text-[0.7rem] text-[var(--text-dim)] underline hover:text-[var(--text)]"
                                >
                                  还原AI
                                </button>
                              </>
                            )}
                            <span className="text-[0.75rem] text-[var(--text-faint)] opacity-0 transition-opacity group-hover:opacity-100">
                              编辑
                            </span>
                          </div>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}

              {visibleSuggestions.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-16 text-center text-[0.875rem] text-[var(--text-dim)]">
                    {isRunning
                      ? '正在等待大模型返回本批审阅结果...'
                      : suggestions.length === 0
                        ? '尚未产生审阅建议，请确认上方模型配置后点击右下角「开始审阅」'
                        : '当前分类下没有审阅建议'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* 底部选中行修改理由与上下文预览（仿 Subtitle Edit） */}
        <div className="shrink-0 space-y-1 border-t border-[var(--border)] bg-[var(--elevated)] px-5 py-2.5 text-[0.8125rem]">
          {focusedSuggestion ? (
            <>
              <div className="flex items-center gap-2 font-medium text-[var(--text)]">
                                <span>
                  第 {focusedSuggestion.cueIndex} 行：{focusedSuggestion.reason}
                </span>
              </div>
              <div className="flex items-center gap-2 text-[var(--text-dim)]">
                <span className="w-4 text-center font-mono text-[var(--text-faint)]">↑</span>
                <span className="truncate">
                  {focusedSuggestion.prevContext
                    ? `上一句：${focusedSuggestion.prevContext}`
                    : '（已位于开头，无上一句）'}
                </span>
              </div>
              <div className="flex items-center gap-2 text-[var(--text-dim)]">
                <span className="w-4 text-center font-mono text-[var(--text-faint)]">↓</span>
                <span className="truncate">
                  {focusedSuggestion.nextContext
                    ? `下一句：${focusedSuggestion.nextContext}`
                    : '（已位于末尾，无下一句）'}
                </span>
              </div>
            </>
          ) : (
            <div className="py-2 text-[var(--text-dim)]">
              选中表格中的任意建议行后，此处将显示修改理由及上下句上下文预览。
            </div>
          )}
        </div>

        {/* 审阅状态进度条 */}
        <div className="flex shrink-0 items-center justify-between gap-4 border-t border-[var(--border-soft)] bg-[var(--panel)] px-5 py-2 text-[0.8125rem] text-[var(--text-dim)]">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate">{statusMessage}</span>
            {usageSummary && (
              <span className="shrink-0 rounded bg-[var(--elevated-2)] px-2 py-0.5 font-mono text-[0.75rem] text-[var(--text-dim)]">
                {usageSummary}
              </span>
            )}
          </div>
          {(isRunning || processedCues > 0) && (
            <div className="flex shrink-0 items-center gap-2">
              <div className="h-1.5 w-32 overflow-hidden rounded-full bg-[var(--elevated-2)]">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-300"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <span className="font-mono text-[0.75rem]">
                {processedCues}/{cues.length}
                {rejectedHallucinations > 0 && ` · 拦截${rejectedHallucinations}`}
              </span>
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--elevated)] px-5 py-3">
          <div className="text-[0.875rem] text-[var(--text-dim)]">
            共 <strong className="text-[var(--text)]">{suggestions.length}</strong> 条建议 - 已选中{' '}
            <strong className="text-info-soft">{selectedCount}</strong> 条
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isRunning ? (
              <button
                type="button"
                onClick={handleStopReview}
                className="rounded-lg bg-danger px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink transition-colors hover:bg-danger-soft"
              >
                停止审阅
              </button>
            ) : (
              <button
                type="button"
                disabled={cues.length === 0}
                onClick={() => void handleStartReview()}
                className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-4 py-1.5 text-[0.875rem] font-medium text-[var(--text)] hover:border-accent disabled:opacity-45"
              >
                开始审阅
              </button>
            )}

            <button
              type="button"
              disabled={isRunning || selectedCount === 0}
              onClick={() => handleApplySelected(false)}
              className="rounded-lg border border-ok/55 bg-ok-dim/75 px-4 py-1.5 text-[0.875rem] font-medium text-ok-soft hover:bg-ok-dim disabled:cursor-not-allowed disabled:opacity-40"
            >
              ✓ 应用 {selectedCount} 项修改
            </button>

            <button
              type="button"
              onClick={handleClose}
              className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-4 py-1.5 text-[0.875rem] text-[var(--text-dim)] hover:text-[var(--text)]"
            >
              取消
            </button>

            <button
              type="button"
              disabled={isRunning}
              onClick={() => handleApplySelected(true)}
              className="rounded-lg bg-accent hover:bg-accent-hover px-5 py-1.5 text-[0.875rem] font-semibold text-accent-ink disabled:opacity-45"
            >
              确定
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
