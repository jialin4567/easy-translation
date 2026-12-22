'use client';

import JSZip from 'jszip';
import { useNavigate } from 'react-router-dom';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePipelineUi } from '@/components/PipelineUiContext';
import { ToastContainer, useToast } from '@/components/Toast';
import { copyTextToClipboard } from '@/lib/clipboard';
import { CONFIG_IMPORTED_EVENT } from '@/lib/configExportImport';
import { triggerBlobDownload } from '@/lib/download';
import { decodeSubtitleBytes, DetectedSubtitleEncoding, subtitleEncodingLabel } from '@/lib/encoding';
import { createId } from '@/lib/id';
import {
  ensurePipelineStoreHydrated,
  stageFilesForStep,
} from '@/modules/pipeline/store';
import { createPipelineFile, PipelineFile } from '@/modules/pipeline/types';
import { AiReviewModal } from './AiReviewModal';
import { ChangeCasingModal } from './ChangeCasingModal';
import { applyAiReviewOverrides } from './aiReviewProtocol';
import {
  CLEANER_INTERJECTIONS_STORAGE_KEY,
  CLEANER_SYMBOLS_STORAGE_KEY,
  DEFAULT_LYRIC_AN_POSITION,
  loadCleanerPreferences,
  LyricAnPosition,
  saveCleanerPreferences,
} from './cleanerPrefs';
import {
  BlockCleanDiff,
  CleanChangeKind,
  cleanSubtitleBlocks,
  parseRawSrtForCleaner,
  RawSrtBlock,
  serializeSubtitleCues,
  SubtitleCue,
} from './cleanEngine';
import { ErrorListModal } from './ErrorListModal';
import {
  formatLyricAnSummary,
  LYRIC_AN_GRID,
  lyricAnTag,
} from './lyricAnDisplay';
import { reorderSubtitleCues } from './lyricReorderEngine';
import {
  applyManualOverrides,
  applySplitPartOverrides,
  buildManualOverride,
  isValidSrtTime,
  isValidTimestampRange,
  joinTimestampRange,
  listAppliedManualOverrideIds,
  ManualCueOverride,
  normalizeCueLines,
  pruneSplitPartOverrides,
  removeManualOverride,
  splitTimestampRange,
  stripManualOverrideLines,
} from './manualOverrides';
import {
  CLEAN_PRESETS,
  CleanOptions,
  CleanPresetId,
  createCleanOptions,
  DEFAULT_INTERJECTIONS,
  DEFAULT_SYMBOLS,
} from './presets';
import { ReplaceModal } from './ReplaceModal';
import { applyReplaceTextEdits } from './replaceEngine';
import { SplitCueInline, SplitCueInlinePayload } from './SplitCueInline';
import { SplitModal } from './SplitModal';
import { computeQaErrors, DEFAULT_QA_THRESHOLDS } from './subtitleQa';
import {
  applySubtitleSplits,
  FileSplitsMap,
  isSplitSpecCurrent,
  resolveReviewBlockActions,
  SubtitleSplitSpec,
} from './subtitleSplit';

interface ImportedCleanFile {
  id: string;
  name: string;
  encoding: DetectedSubtitleEncoding;
  rawBlocks: RawSrtBlock[];
}

type InspectTab = 'compare' | 'diff' | 'output';
type DiffFilter = 'all' | CleanChangeKind;

const STORAGE_INTERJECTIONS_KEY = CLEANER_INTERJECTIONS_STORAGE_KEY;
const STORAGE_SYMBOLS_KEY = CLEANER_SYMBOLS_STORAGE_KEY;

const SAMPLE_DEMO_SRT = `1
00:00:01,000 --> 00:00:04,000
[distant thunder
rumbling softly]
JOHN: Hello there.

2
00:00:05,000 --> 00:00:08,500
{\\an8}{narrator note}<i>You're</i> not going, 'right'?
Don't worry -- we'll be fine...

3
00:00:09,000 --> 00:00:12,000
The same thing I've been wishing for since I was 7.♪ But love will mend your heart ♪

4
00:00:13,000 --> 00:00:16,000
Wait for me outside.
♪ Singing in the rain ♪

5
00:00:17,000 --> 00:00:19,000
[door slams]
(sighs heavily)

6
00:00:20,000 --> 00:00:22,000
<i>♪ ♫</i>

7
00:00:23,000 --> 00:00:25,000
STOP RIGHT THERE!

8
00:00:26,000 --> 00:00:28,000
Hmm...
`;

const BOOLEAN_RULE_KEYS: Array<keyof Omit<CleanOptions, 'customChar' | 'interjections' | 'customSymbols'>> = [
  'removeBrackets',
  'removeParentheses',
  'removeBraces',
  'removeMusicNotesBetween',
  'removeEnclosedOnlyIfAlone',
  'removeSymbols',
  'removeSpeakerLabels',
  'speakerOnlyIfUppercase',
  'speakerOnlyIfAlone',
  'removeAllCapsLine',
  'removeLineWithChar',
  'removeMusicNotesLine',
  'removeItalicTags',
  'removeEmptyBlocks',
  'removeLineBreaks',
  'splitMixedLyricLines',
  'removeInterjections',
  'interjectionsOnlyIfAlone',
];

function encodingLabel(enc: DetectedSubtitleEncoding): string {
  return subtitleEncodingLabel(enc);
}

function countEnabledRules(opt: CleanOptions): {
  total: number;
  group1: number;
  group2: number;
  group3: number;
} {
  const g1 = [
    opt.removeBrackets,
    opt.removeParentheses,
    opt.removeBraces,
    opt.removeMusicNotesBetween,
    opt.removeSymbols,
  ].filter(Boolean).length;

  const g2 = [
    opt.removeSpeakerLabels,
    opt.speakerOnlyIfUppercase,
    opt.speakerOnlyIfAlone,
  ].filter(Boolean).length;

  const g3 = [
    opt.removeAllCapsLine,
    opt.removeLineWithChar,
    opt.removeMusicNotesLine,
    opt.removeItalicTags,
    opt.removeEmptyBlocks,
    opt.removeLineBreaks,
    opt.splitMixedLyricLines,
    opt.removeInterjections,
  ].filter(Boolean).length;
  return { total: g1 + g2 + g3, group1: g1, group2: g2, group3: g3 };
}

function isModifiedFromPreset(options: CleanOptions, presetId: CleanPresetId): boolean {
  const base = CLEAN_PRESETS[presetId].options;
  if (options.customChar !== base.customChar) return true;
  return BOOLEAN_RULE_KEYS.some((k) => options[k] !== base[k]);
}

/** 进入编辑态时的默认拆分光标：优先放到首个换行处，否则取文本中点。 */
function defaultSplitCursor(text: string): number {
  const newline = text.indexOf('\n');
  if (newline > 0 && newline < text.length - 1) return newline;
  return Math.floor(text.length / 2);
}

function splitPartLetter(index: number): string {
  return String.fromCharCode(65 + (index % 26));
}

export function CleanerWorkspace() {
  const navigate = useNavigate();
  const { toasts, pushToast, dismissToast } = useToast();
  const { markStepStatus, setHeaderActions, clearHeaderActions } = usePipelineUi();

  const [files, setFiles] = useState<ImportedCleanFile[]>([]);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // 预设 + 手动修改追踪 + 规则撤销栈
  const [basePreset, setBasePreset] = useState<CleanPresetId>('standard');
  const [options, setOptions] = useState<CleanOptions>(() => createCleanOptions('standard'));
  const [optionsUndoStack, setOptionsUndoStack] = useState<CleanOptions[]>([]);
  const [prefsHydrated, setPrefsHydrated] = useState(false);

  // 单条字幕块撤销/恢复原文（按 fileId -> Set<sourceCueId> 持久化追踪）
  const [restoredByFileId, setRestoredByFileId] = useState<Record<string, string[]>>({});
  // Step 1B：AI 审阅修改覆盖（按 fileId -> { [immutable cueId]: editedText }，切换 1C 歌词后置不失效）
  const [aiOverridesByFileId, setAiOverridesByFileId] = useState<
    Record<string, Record<string, string>>
  >({});
  // 手动修改覆盖层（独立于 AI 层：按 fileId -> { [immutable cueId]: { lines?, timestamp? } }）
  const [manualOverridesByFileId, setManualOverridesByFileId] = useState<
    Record<string, Record<string, ManualCueOverride>>
  >({});
  // Step 1C.5：字幕分离拆分层（按 fileId -> 父 cueId -> 拆分方案）
  const [splitsByFileId, setSplitsByFileId] = useState<Record<string, FileSplitsMap>>({});
  const [splitUndoStack, setSplitUndoStack] = useState<
    Array<{ fileId: string; splits: FileSplitsMap }>
  >([]);
  const [splitRedoStack, setSplitRedoStack] = useState<
    Array<{ fileId: string; splits: FileSplitsMap }>
  >([]);
  const [splitToast, setSplitToast] = useState<{
    id: number;
    fileId: string;
    message: string;
  } | null>(null);

  // Step 1C：歌词后置状态（提升至主操作区，随时可见）
  const [lyricReorderEnabled, setLyricReorderEnabled] = useState(true);
  const [lyricMarker, setLyricMarker] = useState('♪');
  const [lyricAnPosition, setLyricAnPosition] =
    useState<LyricAnPosition>(DEFAULT_LYRIC_AN_POSITION);

  // 审核视图状态
  const [inspectTab, setInspectTab] = useState<InspectTab>('compare');
  const [onlyChangedCompare, setOnlyChangedCompare] = useState(true);
  const [diffFilter, setDiffFilter] = useState<DiffFilter>('all');
  const [outputSubView, setOutputSubView] = useState<'cues' | 'raw'>('cues');

  // 左栏规则分组轻折叠（默认全部展开），各分区随左栏整体自然滚动
  const [expandedGroups, setExpandedGroups] = useState({
    enclosed: true,
    speaker: true,
    layout: true,
  });

  // 1C 歌词位置标签九宫格：默认折叠，单行展示当前状态以节省侧栏高度
  const [lyricAnPanelOpen, setLyricAnPanelOpen] = useState(false);

  // 弹窗
  const [aiReviewModalOpen, setAiReviewModalOpen] = useState(false);
  const [replaceModalOpen, setReplaceModalOpen] = useState(false);
  const [casingModalOpen, setCasingModalOpen] = useState(false);
  const [splitModalOpen, setSplitModalOpen] = useState(false);
  const [errorModalOpen, setErrorModalOpen] = useState(false);
  const [interjectionsModalOpen, setInterjectionsModalOpen] = useState(false);
  const [interjectionsDraft, setInterjectionsDraft] = useState('');
  const [symbolsModalOpen, setSymbolsModalOpen] = useState(false);
  const [symbolsDraft, setSymbolsDraft] = useState('');
  const [pasteModalOpen, setPasteModalOpen] = useState(false);
  const [pasteName, setPasteName] = useState('pasted_subtitle.srt');
  const [pasteContent, setPasteContent] = useState('');

  // 最终输出预览：错误跳转定位 + 单张卡片原地编辑
  const [pendingFocusCueId, setPendingFocusCueId] = useState<string | null>(null);
  const [flashCueId, setFlashCueId] = useState<string | null>(null);
  const [editingCueId, setEditingCueId] = useState<string | null>(null);
  const [splitInlineCueId, setSplitInlineCueId] = useState<string | null>(null);
  const [editCursorOffset, setEditCursorOffset] = useState(0);
  const [editDraft, setEditDraft] = useState<{
    cueId: string;
    start: string;
    end: string;
    text: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const splitToastSeqRef = useRef(0);

  // 任意模态弹窗打开时，工作区不接管拖拽，避免遮罩与弹窗叠加
  const hasOpenModal =
    aiReviewModalOpen ||
    replaceModalOpen ||
    casingModalOpen ||
    splitModalOpen ||
    errorModalOpen ||
    pasteModalOpen ||
    interjectionsModalOpen ||
    symbolsModalOpen;

  useEffect(() => {
    if (hasOpenModal) {
      dragDepthRef.current = 0;
      queueMicrotask(() => setIsDragging(false));
    }
  }, [hasOpenModal]);

  // 兜底：拖拽在窗口外结束或窗口失焦时重置，避免遮罩残留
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

  // 同步顶部进度条状态
  useEffect(() => {
    markStepStatus('clean', files.length > 0, files.length);
  }, [files.length, markStepStatus]);

  // 预热跨页中转队列（IndexedDB，SSR 安全）
  useEffect(() => {
    void ensurePipelineStoreHydrated();
  }, []);

  // 读取统一清理偏好；兼容旧版仅保存自定义列表的 localStorage 键
  useEffect(() => {
    let loadedPrefs: ReturnType<typeof loadCleanerPreferences> = null;
    let legacyInterjections: string[] | null = null;
    let legacySymbols: string[] | null = null;
    try {
      loadedPrefs = loadCleanerPreferences();
      if (!loadedPrefs) {
        const savedInterjections = window.localStorage.getItem(STORAGE_INTERJECTIONS_KEY);
        const savedSymbols = window.localStorage.getItem(STORAGE_SYMBOLS_KEY);
        if (savedInterjections) {
          const parsed = JSON.parse(savedInterjections) as unknown;
          if (Array.isArray(parsed)) legacyInterjections = parsed.filter((s): s is string => typeof s === 'string');
        }
        if (savedSymbols) {
          const parsed = JSON.parse(savedSymbols) as unknown;
          if (Array.isArray(parsed)) legacySymbols = parsed.filter((s): s is string => typeof s === 'string');
        }
      }
    } catch {
      // ignore
    }

    queueMicrotask(() => {
      if (loadedPrefs) {
        setBasePreset(loadedPrefs.basePreset);
        setOptions(loadedPrefs.options);
        setLyricReorderEnabled(loadedPrefs.lyricReorderEnabled);
        setLyricMarker(loadedPrefs.lyricMarker);
        setLyricAnPosition(loadedPrefs.lyricAnPosition);
      } else if (legacyInterjections || legacySymbols) {
        setOptions((prev) => ({
          ...prev,
          interjections: legacyInterjections ?? prev.interjections,
          customSymbols: legacySymbols ?? prev.customSymbols,
        }));
      }
      setPrefsHydrated(true);
    });
  }, []);

  // 持久化统一清理偏好（含预设、全部规则、1C 开关与自定义列表）
  useEffect(() => {
    if (!prefsHydrated) return;
    saveCleanerPreferences({
      basePreset,
      options,
      lyricReorderEnabled,
      lyricMarker,
      lyricAnPosition,
    });
  }, [prefsHydrated, basePreset, options, lyricReorderEnabled, lyricMarker, lyricAnPosition]);

  // 配置备份导入后热刷新第 1 页规则与自定义列表
  useEffect(() => {
    const onConfigImported = () => {
      const loaded = loadCleanerPreferences();
      if (!loaded) return;
      queueMicrotask(() => {
        setBasePreset(loaded.basePreset);
        setOptions(loaded.options);
        setLyricReorderEnabled(loaded.lyricReorderEnabled);
        setLyricMarker(loaded.lyricMarker);
        setLyricAnPosition(loaded.lyricAnPosition);
      });
    };
    window.addEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);
    return () => window.removeEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);
  }, []);

  const addFileList = useCallback(
    async (fileList: FileList | File[]) => {
      const arr = Array.from(fileList);
      if (arr.length === 0) return;

      let skipped = 0;
      const imported: ImportedCleanFile[] = [];

      for (const file of arr) {
        if (!/\.srt$/i.test(file.name)) {
          skipped++;
          continue;
        }
        try {
          const buf = await file.arrayBuffer();
          const { text, encoding } = decodeSubtitleBytes(new Uint8Array(buf));
          const rawBlocks = parseRawSrtForCleaner(text);
          imported.push({
            id: createId(),
            name: file.name,
            encoding,
            rawBlocks,
          });
        } catch (err) {
          console.error(`[CleanerWorkspace] 读取失败：${file.name}`, err);
          const reason = (
            (err instanceof Error ? err.message : String(err ?? '')).trim() || '未知错误'
          ).slice(0, 120);
          pushToast(`读取失败：${file.name}（${reason}）`, 'err');
        }
      }

      if (skipped > 0) {
        pushToast(`已忽略 ${skipped} 个非 .srt 文件（当前版本仅支持 .srt）`, 'err');
      }

      if (imported.length > 0) {
        setFiles((prev) => {
          const existingNames = new Set(prev.map((f) => f.name));
          const deduped = imported.filter((f) => !existingNames.has(f.name));
          return [...prev, ...deduped];
        });
        setSelectedFileId((curr) => curr ?? imported[0].id);
        pushToast(`已导入 ${imported.length} 个 SRT 文件`, 'ok');
      }
    },
    [pushToast],
  );

  const loadDemoSample = useCallback(() => {
    const rawBlocks = parseRawSrtForCleaner(SAMPLE_DEMO_SRT);
    const demoFile: ImportedCleanFile = {
      id: createId(),
      name: '示例剧集_S01E01.srt',
      encoding: 'utf-8',
      rawBlocks,
    };
    setFiles((prev) => [...prev.filter((f) => f.name !== demoFile.name), demoFile]);
    setSelectedFileId(demoFile.id);
    setEditingCueId(null);
    setSplitInlineCueId(null);
    setEditDraft(null);
    pushToast('已载入内置示例字幕，可在右侧直接查看前后对照与 Diff', 'ok');
  }, [pushToast]);

  const handlePasteConfirm = useCallback(() => {
    if (!pasteContent.trim()) {
      pushToast('请先粘贴 SRT 字幕内容', 'err');
      return;
    }
    const cleanName = pasteName.trim()
      ? /\.srt$/i.test(pasteName.trim())
        ? pasteName.trim()
        : `${pasteName.trim()}.srt`
      : 'pasted_subtitle.srt';
    const rawBlocks = parseRawSrtForCleaner(pasteContent);
    const pasted: ImportedCleanFile = {
      id: createId(),
      name: cleanName,
      encoding: 'utf-8',
      rawBlocks,
    };
    setFiles((prev) => [...prev, pasted]);
    setSelectedFileId(pasted.id);
    setEditingCueId(null);
    setSplitInlineCueId(null);
    setEditDraft(null);
    setPasteModalOpen(false);
    setPasteContent('');
    pushToast(`已导入粘贴内容：${cleanName}`, 'ok');
  }, [pasteContent, pasteName, pushToast]);

  const removeFile = useCallback((id: string) => {
    setFiles((prev) => {
      const next = prev.filter((f) => f.id !== id);
      setSelectedFileId((curr) => (curr === id ? (next[0]?.id ?? null) : curr));
      return next;
    });
    setRestoredByFileId((prev) => {
      if (!(id in prev)) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setAiOverridesByFileId((prev) => {
      if (!(id in prev)) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setManualOverridesByFileId((prev) => {
      if (!(id in prev)) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setSplitsByFileId((prev) => {
      if (!(id in prev)) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setSplitUndoStack((prev) => prev.filter((entry) => entry.fileId !== id));
    setSplitRedoStack((prev) => prev.filter((entry) => entry.fileId !== id));
    setSplitToast((prev) => (prev && prev.fileId === id ? null : prev));
    setSplitModalOpen(false);
    setEditingCueId(null);
    setSplitInlineCueId(null);
    setEditDraft(null);
  }, []);

  const clearAllFiles = useCallback(() => {
    if (files.length === 0) return;
    setFiles([]);
    setSelectedFileId(null);
    setRestoredByFileId({});
    setAiOverridesByFileId({});
    setManualOverridesByFileId({});
    setSplitsByFileId({});
    setSplitUndoStack([]);
    setSplitRedoStack([]);
    setSplitToast(null);
    setSplitModalOpen(false);
    setEditingCueId(null);
    setSplitInlineCueId(null);
    setEditDraft(null);
    pushToast('已清空文件列表');
  }, [files.length, pushToast]);

  const applyPreset = useCallback(
    (presetId: CleanPresetId) => {
      setOptionsUndoStack((stack) => [...stack.slice(-19), options]);
      setBasePreset(presetId);
      setOptions((prev) => ({
        ...CLEAN_PRESETS[presetId].options,
        interjections: prev.interjections,
        customSymbols: prev.customSymbols,
      }));
    },
    [options],
  );

  const restorePreset = useCallback(() => {
    setOptionsUndoStack((stack) => [...stack.slice(-19), options]);
    setOptions((prev) => ({
      ...CLEAN_PRESETS[basePreset].options,
      interjections: prev.interjections,
      customSymbols: prev.customSymbols,
    }));
    pushToast(`已恢复「${CLEAN_PRESETS[basePreset].label}」默认规则`, 'ok');
  }, [basePreset, options, pushToast]);

  const undoRuleChange = useCallback(() => {
    setOptionsUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1];
      setOptions(previous);
      pushToast('已撤销上一次规则调整');
      return stack.slice(0, -1);
    });
  }, [pushToast]);

  const updateOption = useCallback(
    <K extends keyof CleanOptions>(key: K, value: CleanOptions[K]) => {
      setOptionsUndoStack((stack) => [...stack.slice(-19), options]);
      setOptions((prev) => ({ ...prev, [key]: value }));
    },
    [options],
  );

  const toggleRestoreBlock = useCallback((fileId: string, sourceCueId: string) => {
    setRestoredByFileId((prev) => {
      const current = new Set(prev[fileId] ?? []);
      if (current.has(sourceCueId)) {
        current.delete(sourceCueId);
      } else {
        current.add(sourceCueId);
      }
      return { ...prev, [fileId]: [...current] };
    });
  }, []);

  const clearRestoredBlocksForFile = useCallback(
    (fileId: string) => {
      setRestoredByFileId((prev) => ({ ...prev, [fileId]: [] }));
      pushToast('已重新对全部字幕块应用清理规则', 'ok');
    },
    [pushToast],
  );

  const modifiedFromPreset = useMemo(
    () => isModifiedFromPreset(options, basePreset),
    [options, basePreset],
  );
  const enabledCounts = useMemo(() => countEnabledRules(options), [options]);
  const effectiveMarker = lyricMarker || '♪';
  const lyricAnSummary = formatLyricAnSummary(lyricAnPosition);

  // Step 1A 独立缓存：确保切换 1C 歌词后置或标记符号时，不重跑 1A 拆分，保持所有 cueId 100% 不可变
  const cleanedByFileId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof cleanSubtitleBlocks>>();
    for (const file of files) {
      map.set(file.id, cleanSubtitleBlocks(file.rawBlocks, options));
    }
    return map;
  }, [files, options]);

  // 按文件独立合成：1A 清理 -> 单块原文恢复 -> 1B AI 审阅（按 cueId）-> 可选 1C 歌词后置
  const processedByFileId = useMemo(() => {
    const map = new Map<
      string,
      {
        clean: ReturnType<typeof cleanSubtitleBlocks>;
        restoredSet: Set<string>;
        reviewInputCues: SubtitleCue[];
        /** 1B AI 覆盖后、手动覆盖前的基准快照（用于编辑差异比对） */
        preManualCues: SubtitleCue[];
        /** 拆分 + 子段覆写后、1C 重排前的输入（查找替换 / 大小写修复的数据源） */
        replaceInputCues: SubtitleCue[];
        /** 查找替换 / 大小写修复的精确回写基准（拆分产物取拆分子条，其余取父条） */
        replaceBaseCues: SubtitleCue[];
        aiReviewAppliedCount: number;
        manualAppliedCount: number;
        splitAppliedCount: number;
        splitAddedCount: number;
        staleCueIds: string[];
        finalCues: SubtitleCue[];
        finalText: string;
        originalCount: number;
        total: number;
        deletedBlocksCount: number;
        modifiedBlocksCount: number;
        splitBlocksCount: number;
        normalCount: number;
        lyricCount: number;
        reorderChangedCount: number;
      }
    >();

    for (const file of files) {
      const clean = cleanedByFileId.get(file.id);
      if (!clean) continue;
      const restoredSet = new Set(restoredByFileId[file.id] ?? []);

      // Step 1A + 单块「恢复原文」合成
      const postCleanCues: SubtitleCue[] = [];
      let deletedBlocksCount = 0;
      let modifiedBlocksCount = 0;
      let splitBlocksCount = 0;

      for (const bd of clean.blockDiffs) {
        if (restoredSet.has(bd.sourceCueId)) {
          postCleanCues.push({
            cueId: bd.sourceCueId,
            index: postCleanCues.length + 1,
            timestamp: bd.timestamp,
            lines: [...bd.originalLines],
          });
          continue;
        }
        if (bd.status === 'deleted') deletedBlocksCount++;
        else if (bd.status === 'modified') modifiedBlocksCount++;
        else if (bd.status === 'split') splitBlocksCount++;

        for (const c of bd.cleanedCues) {
          postCleanCues.push({
            ...c,
            index: postCleanCues.length + 1,
          });
        }
      }

      // Step 1B：按不可变 cueId 原位应用 AI 审阅修改
      const aiOverrides = aiOverridesByFileId[file.id] ?? {};
      const validCueIds = new Set(postCleanCues.map((c) => c.cueId));
      const aiReviewAppliedCount = Object.keys(aiOverrides).filter((id) =>
        validCueIds.has(id),
      ).length;
      const effectiveCues = applyAiReviewOverrides(postCleanCues, aiOverrides);

      // 手动修改覆盖层：位于 1B 之后、1C 之前，同样按不可变 cueId 索引
      const manualOverrides = manualOverridesByFileId[file.id] ?? {};
      const manualCues = applyManualOverrides(effectiveCues, manualOverrides);

      // Step 1C.5：拆分层（位于手动覆盖之后、1C 歌词后置之前）
      const splitResult = applySubtitleSplits(manualCues, splitsByFileId[file.id] ?? {});
      const splitBaseCues = splitResult.cues;

      // 后置子段覆写：拆分子条按 `父cueId~sN` 应用手改，不触碰父条基准，保持拆分有效
      const replaceInputCues = applySplitPartOverrides(splitBaseCues, manualOverrides);

      // 精确回写基准：拆分产物取拆分子条，未拆分条取 1B 后的父条快照
      const preManualById = new Map(effectiveCues.map((cue) => [cue.cueId, cue]));
      const splitBaseById = new Map(splitBaseCues.map((cue) => [cue.cueId, cue]));
      const replaceBaseCues = splitBaseCues.map((cue) => {
        if (cue.splitGroupId != null) return splitBaseById.get(cue.cueId) ?? cue;
        return preManualById.get(cue.cueId) ?? cue;
      });

      // 文件级手改计数：父条 key 在拆分后不再出现在 replaceBaseCues 中，
      // 因此分别统计「1B 后的父条基准」与「当前生效的拆分子条」并取并集；
      // 休眠的 `~s*` key 既无对应子条也不在 preManualCues 中，不会误计入。
      const appliedManualCueIds = new Set([
        ...listAppliedManualOverrideIds(effectiveCues, manualOverrides),
        ...listAppliedManualOverrideIds(
          splitBaseCues.filter((cue) => cue.splitGroupId != null),
          manualOverrides,
        ),
      ]);
      const manualAppliedCount = appliedManualCueIds.size;

      // Step 1C：可选歌词块后置重排（透传 cueId，绝不使 1B / 手动修改失效）
      if (lyricReorderEnabled) {
        const reordered = reorderSubtitleCues(replaceInputCues, effectiveMarker, lyricAnPosition);
        map.set(file.id, {
          clean,
          restoredSet,
          reviewInputCues: manualCues,
          preManualCues: effectiveCues,
          replaceInputCues,
          replaceBaseCues,
          aiReviewAppliedCount,
          manualAppliedCount,
          splitAppliedCount: splitResult.appliedCount,
          splitAddedCount: splitResult.addedCount,
          staleCueIds: splitResult.staleCueIds,
          finalCues: reordered.cues,
          finalText: reordered.text,
          originalCount: file.rawBlocks.length,
          total: reordered.total,
          deletedBlocksCount,
          modifiedBlocksCount,
          splitBlocksCount,
          normalCount: reordered.normalCount,
          lyricCount: reordered.lyricCount,
          reorderChangedCount: reordered.changedCount,
        });
      } else {
        const lyricCount = replaceInputCues.filter((c) =>
          c.lines.join('\n').includes(effectiveMarker),
        ).length;
        map.set(file.id, {
          clean,
          restoredSet,
          reviewInputCues: manualCues,
          preManualCues: effectiveCues,
          replaceInputCues,
          replaceBaseCues,
          aiReviewAppliedCount,
          manualAppliedCount,
          splitAppliedCount: splitResult.appliedCount,
          splitAddedCount: splitResult.addedCount,
          staleCueIds: splitResult.staleCueIds,
          finalCues: replaceInputCues,
          finalText:
            replaceInputCues.length > 0
              ? `${serializeSubtitleCues(replaceInputCues)}\n`
              : '',
          originalCount: file.rawBlocks.length,
          total: replaceInputCues.length,
          deletedBlocksCount,
          modifiedBlocksCount,
          splitBlocksCount,
          normalCount: replaceInputCues.length - lyricCount,
          lyricCount,
          reorderChangedCount: 0,
        });
      }
    }

    return map;
  }, [
    files,
    cleanedByFileId,
    restoredByFileId,
    aiOverridesByFileId,
    manualOverridesByFileId,
    splitsByFileId,
    lyricReorderEnabled,
    effectiveMarker,
    lyricAnPosition,
  ]);

  const currentFile = useMemo(
    () => files.find((f) => f.id === selectedFileId) ?? null,
    [files, selectedFileId],
  );
  const currentResult = currentFile ? processedByFileId.get(currentFile.id) ?? null : null;

  // 错误列表角标：基于最终输出（finalCues）与默认阈值，缓存避免每次渲染重算
  const qaErrorCount = useMemo(() => {
    if (!currentResult) return 0;
    return computeQaErrors(currentResult.finalCues, DEFAULT_QA_THRESHOLDS).length;
  }, [currentResult]);

  // 仅统计真正生效（与手改前基准存在差异）的手动修改，避免残留脏覆盖仍显示「手改」徽章
  const appliedManualCueIds = useMemo(() => {
    if (!currentFile || !currentResult) return new Set<string>();
    return listAppliedManualOverrideIds(
      currentResult.replaceBaseCues,
      manualOverridesByFileId[currentFile.id] ?? {},
    );
  }, [currentFile, currentResult, manualOverridesByFileId]);

  // 最终输出预览：单张卡片原地编辑
  // 编辑初值必须取 1C 处理前的 reviewInputCues（含手动覆盖、但未注入 {\an*}），
  // 否则只改时间轴也会把 1C 自动标签固化进 manualOverrides，关闭 1C 后无法干净撤销。
  const findEditableCue = (cueId: string) =>
    currentResult?.reviewInputCues.find((item) => item.cueId === cueId) ??
    currentResult?.finalCues.find((item) => item.cueId === cueId);

  const beginCueEdit = (cueId: string, options?: { openSplit?: boolean }) => {
    const cue = findEditableCue(cueId);
    if (!cue) return;
    if (cue.splitGroupId) {
      pushToast('请先点击「合并回原条」后再编辑', 'info');
      return;
    }
    const parts = splitTimestampRange(cue.timestamp);
    const text = cue.lines.join('\n');
    setEditingCueId(cueId);
    setSplitInlineCueId(options?.openSplit ? cueId : null);
    setEditCursorOffset(defaultSplitCursor(text));
    setEditDraft({
      cueId,
      start: parts?.start ?? '',
      end: parts?.end ?? '',
      text,
    });
  };

  const cancelCueEdit = () => {
    setEditingCueId(null);
    setSplitInlineCueId(null);
    setEditDraft(null);
  };

  const saveCueEdit = () => {
    if (!currentFile || !currentResult || !editDraft) return;
    const cue = currentResult.finalCues.find((item) => item.cueId === editDraft.cueId);
    if (!cue) {
      pushToast('该条字幕已不存在，可能已被删除或重排', 'err');
      cancelCueEdit();
      return;
    }
    if (!isValidSrtTime(editDraft.start) || !isValidSrtTime(editDraft.end)) {
      pushToast('时间格式应为 HH:MM:SS,mmm', 'err');
      return;
    }
    if (!isValidTimestampRange(editDraft.start, editDraft.end)) {
      pushToast('结束时间必须晚于开始时间', 'err');
      return;
    }
    const lines = normalizeCueLines(editDraft.text.split(/\r?\n/));
    if (lines.length === 0) {
      pushToast('字幕文本不能为空', 'err');
      return;
    }

    const base =
      currentResult.preManualCues.find((item) => item.cueId === editDraft.cueId) ?? cue;
    const override = buildManualOverride(base, {
      lines,
      timestamp: joinTimestampRange(editDraft.start, editDraft.end),
    });

    setManualOverridesByFileId((prev) => {
      const fileMap = { ...(prev[currentFile.id] ?? {}) };
      if (override) fileMap[editDraft.cueId] = override;
      else delete fileMap[editDraft.cueId];
      return { ...prev, [currentFile.id]: fileMap };
    });
    cancelCueEdit();
    pushToast(override ? '已保存该条字幕的手动修改' : '与原文一致，已移除该条手动修改', 'ok');
  };

  const restoreCueManual = (cueId: string) => {
    if (!currentFile) return;
    setManualOverridesByFileId((prev) => {
      const fileMap = prev[currentFile.id];
      if (!fileMap) return prev;
      return { ...prev, [currentFile.id]: removeManualOverride(fileMap, cueId) };
    });
    if (editingCueId === cueId) cancelCueEdit();
    pushToast('已恢复该条字幕原样', 'info');
  };

  const clearCurrentFileManualOverrides = () => {
    if (!currentFile) return;
    if (!window.confirm('确定清空当前文件的全部手动修改？AI 审阅修改不受影响。')) return;
    setManualOverridesByFileId((prev) => {
      const copy = { ...prev };
      delete copy[currentFile.id];
      return copy;
    });
    cancelCueEdit();
    pushToast('已清空当前文件的手动修改', 'info');
  };

  // --- Step 1C.5：字幕分离拆分层操作 ---

  const commitSplitChange = (fileId: string, nextSplits: FileSplitsMap, message: string) => {
    const currentSplits = splitsByFileId[fileId] ?? {};
    setSplitUndoStack((stack) => [...stack, { fileId, splits: currentSplits }].slice(-20));
    // 仅清理当前文件的重做记录，避免跨文件误清其他文件的重做栈。
    setSplitRedoStack((stack) => stack.filter((entry) => entry.fileId !== fileId));
    setSplitsByFileId((prev) => ({ ...prev, [fileId]: nextSplits }));
    splitToastSeqRef.current += 1;
    setSplitToast({ id: splitToastSeqRef.current, fileId, message });
  };

  const undoSplitChangeForFile = (fileId: string) => {
    let targetIndex = -1;
    for (let i = splitUndoStack.length - 1; i >= 0; i--) {
      if (splitUndoStack[i].fileId === fileId) {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex === -1) {
      pushToast('没有可撤销的拆分操作', 'info');
      return;
    }
    const snapshot = splitUndoStack[targetIndex];
    const currentSplits = splitsByFileId[fileId] ?? {};
    setSplitUndoStack([
      ...splitUndoStack.slice(0, targetIndex),
      ...splitUndoStack.slice(targetIndex + 1),
    ]);
    setSplitRedoStack((stack) => [...stack, { fileId, splits: currentSplits }].slice(-20));
    setSplitsByFileId((prev) => ({ ...prev, [fileId]: snapshot.splits }));
    setSelectedFileId(fileId);
    setSplitToast(null);
    cancelCueEdit();
    pushToast('已撤销上一次拆分操作', 'info');
  };

  const undoSplitChange = () => {
    if (!currentFile) return;
    undoSplitChangeForFile(currentFile.id);
  };

  const redoSplitChangeForFile = (fileId: string) => {
    let targetIndex = -1;
    for (let i = splitRedoStack.length - 1; i >= 0; i--) {
      if (splitRedoStack[i].fileId === fileId) {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex === -1) {
      pushToast('没有可重做的拆分操作', 'info');
      return;
    }
    const snapshot = splitRedoStack[targetIndex];
    const currentSplits = splitsByFileId[fileId] ?? {};
    setSplitRedoStack([
      ...splitRedoStack.slice(0, targetIndex),
      ...splitRedoStack.slice(targetIndex + 1),
    ]);
    setSplitUndoStack((stack) => [...stack, { fileId, splits: currentSplits }].slice(-20));
    setSplitsByFileId((prev) => ({ ...prev, [fileId]: snapshot.splits }));
    setSelectedFileId(fileId);
    setSplitToast(null);
    cancelCueEdit();
    pushToast('已重做拆分操作', 'info');
  };

  const redoSplitChange = () => {
    if (!currentFile) return;
    redoSplitChangeForFile(currentFile.id);
  };

  const clearCurrentFileSplits = () => {
    if (!currentFile) return;
    const fileId = currentFile.id;
    const currentSplits = splitsByFileId[fileId] ?? {};
    if (Object.keys(currentSplits).length === 0) return;
    if (!window.confirm('确定清空当前文件的全部字幕拆分？手动修改与 AI 审阅不受影响。')) return;
    commitSplitChange(fileId, {}, '已清空当前文件的全部字幕拆分');
    cancelCueEdit();
  };

  const clearStaleSplits = () => {
    if (!currentFile || !currentResult) return;
    const staleSet = new Set(currentResult.staleCueIds);
    if (staleSet.size === 0) return;
    const fileId = currentFile.id;
    const currentSplits = splitsByFileId[fileId] ?? {};
    const nextSplits = Object.fromEntries(
      Object.entries(currentSplits).filter(([cueId]) => !staleSet.has(cueId)),
    ) as FileSplitsMap;
    commitSplitChange(fileId, nextSplits, `已清理 ${staleSet.size} 处失效拆分`);
  };

  /** 撤销一组父条目的拆分（纯拆分块右上角「撤销此拆分」）。 */
  const undoSplitsForCueIds = (cueIds: readonly string[]) => {
    if (!currentFile) return;
    const fileId = currentFile.id;
    const currentSplits = splitsByFileId[fileId] ?? {};
    const nextSplits = { ...currentSplits };
    let changed = false;
    for (const cueId of cueIds) {
      if (cueId in nextSplits) {
        delete nextSplits[cueId];
        changed = true;
      }
    }
    if (!changed) return;
    commitSplitChange(fileId, nextSplits, '已撤销此拆分');
  };

  const undoSplitForCue = (cueId: string) => {
    undoSplitsForCueIds([cueId]);
  };

  const mergeSplitGroup = (groupId: string) => {
    if (!currentFile) return;
    const fileId = currentFile.id;
    const currentSplits = splitsByFileId[fileId] ?? {};
    if (!(groupId in currentSplits)) return;
    const nextSplits = { ...currentSplits };
    delete nextSplits[groupId];
    const firstChildIndex = currentResult?.finalCues.find(
      (cue) => cue.splitGroupId === groupId,
    )?.index;
    commitSplitChange(
      fileId,
      nextSplits,
      firstChildIndex ? `已合并 #${firstChildIndex} 回原条` : '已合并回原条',
    );
  };

  const applyBatchSplits = (specs: SubtitleSplitSpec[]) => {
    if (!currentFile || specs.length === 0) return;
    const fileId = currentFile.id;
    const currentSplits = splitsByFileId[fileId] ?? {};
    const nextSplits = { ...currentSplits };
    const pruneCueIds: string[] = [];
    let addedCount = 0;
    for (const spec of specs) {
      const prevSpec = nextSplits[spec.cueId];
      const prevPartCount = prevSpec?.parts.length ?? 1;
      if (
        !prevSpec ||
        prevSpec.parts.length !== spec.parts.length ||
        prevSpec.parts.some((part, index) => part !== spec.parts[index])
      ) {
        pruneCueIds.push(spec.cueId);
      }
      nextSplits[spec.cueId] = spec;
      addedCount += Math.max(0, spec.parts.length - prevPartCount);
    }
    if (pruneCueIds.length > 0) {
      setManualOverridesByFileId((prev) => {
        const fileMap = prev[fileId];
        if (!fileMap) return prev;
        const nextMap = pruneSplitPartOverrides(fileMap, pruneCueIds);
        if (nextMap === fileMap) return prev;
        return { ...prev, [fileId]: nextMap };
      });
    }
    commitSplitChange(
      fileId,
      nextSplits,
      `已批量拆分 ${specs.length} 条（新增 ${addedCount} 条）`,
    );
  };

  const handleInlineSplitConfirm = (payload: SplitCueInlinePayload) => {
    if (!currentFile || !currentResult || !editDraft || !editingCueId) return;
    const fileId = currentFile.id;
    const cueId = editingCueId;
    const parentCue =
      currentResult.reviewInputCues.find((cue) => cue.cueId === cueId) ??
      currentResult.finalCues.find((cue) => cue.cueId === cueId);
    if (!parentCue) {
      pushToast('该条字幕已不存在，无法拆分', 'err');
      cancelCueEdit();
      return;
    }
    if (!isValidSrtTime(editDraft.start) || !isValidSrtTime(editDraft.end)) {
      pushToast('时间格式应为 HH:MM:SS,mmm', 'err');
      return;
    }
    if (!isValidTimestampRange(editDraft.start, editDraft.end)) {
      pushToast('结束时间必须晚于开始时间', 'err');
      return;
    }
    const lines = normalizeCueLines(editDraft.text.split(/\r?\n/));
    if (lines.length === 0) {
      pushToast('字幕文本不能为空', 'err');
      return;
    }

    // 先落手动覆盖层，再以同一份文本作为拆分快照，避免编辑丢失或立即 stale。
    const base =
      currentResult.preManualCues.find((cue) => cue.cueId === cueId) ?? parentCue;
    const override = buildManualOverride(base, {
      lines,
      timestamp: joinTimestampRange(editDraft.start, editDraft.end),
    });
    const prevSpec = (splitsByFileId[fileId] ?? {})[cueId];
    const partsChanged =
      !prevSpec ||
      prevSpec.parts.length !== payload.parts.length ||
      prevSpec.parts.some((part, index) => part !== payload.parts[index]);
    setManualOverridesByFileId((prev) => {
      let fileMap = { ...(prev[fileId] ?? {}) };
      // 新拆分或 parts 实质变化时清理旧子段手改，避免串到新的分段上
      if (partsChanged) fileMap = { ...pruneSplitPartOverrides(fileMap, [cueId]) };
      if (override) fileMap[cueId] = override;
      else delete fileMap[cueId];
      return { ...prev, [fileId]: fileMap };
    });

    const nextSplits: FileSplitsMap = { ...(splitsByFileId[fileId] ?? {}) };
    nextSplits[cueId] = {
      cueId,
      parts: payload.parts,
      baseLines: lines,
      mode: payload.mode,
      autoClosedItalic: payload.autoClosedItalic || undefined,
    };
    const projectedStartIndex =
      currentResult.finalCues.find((cue) => cue.splitGroupId === cueId)?.index ??
      currentResult.finalCues.find((cue) => cue.cueId === cueId)?.index ??
      parentCue.index;
    const projectedIndices = payload.parts.map((_, index) => projectedStartIndex + index);
    commitSplitChange(
      fileId,
      nextSplits,
      `已拆分 #${projectedStartIndex} → ${projectedIndices.map((index) => `#${index}`).join(' + ')}`,
    );
    cancelCueEdit();
  };

  const applyReplaceEdits = (edits: Record<string, string>, actionLabel = '替换') => {
    if (!currentFile || !currentResult) return;
    const { overrides, appliedCount } = applyReplaceTextEdits(
      currentResult.replaceBaseCues,
      manualOverridesByFileId[currentFile.id] ?? {},
      edits,
    );
    setManualOverridesByFileId((prev) => ({
      ...prev,
      [currentFile.id]: overrides,
    }));
    if (appliedCount === 0) {
      pushToast(`没有实际生效的${actionLabel}（结果与当前文本一致或为空白）`, 'info');
      return;
    }
    pushToast(`已应用 ${appliedCount} 项${actionLabel}（写入手动修改覆盖层）`, 'ok');
  };

  const applyCasingEdits = (edits: Record<string, string>) =>
    applyReplaceEdits(edits, '大小写更改');

  const handleGoToCue = (cueId: string) => {
    setErrorModalOpen(false);
    setInspectTab('output');
    setOutputSubView('cues');
    setPendingFocusCueId(cueId);
  };

  // 错误列表跳转闭环：等待卡片渲染后平滑滚动、金色高亮并进入编辑态
  useEffect(() => {
    if (!pendingFocusCueId) return;
    if (inspectTab !== 'output' || outputSubView !== 'cues') return;

    const cueId = pendingFocusCueId;
    let cancelled = false;
    let innerFrame = 0;

    const outerFrame = window.requestAnimationFrame(() => {
      innerFrame = window.requestAnimationFrame(() => {
        if (cancelled) return;
        const cue =
          currentResult?.reviewInputCues.find((item) => item.cueId === cueId) ??
          currentResult?.finalCues.find((item) => item.cueId === cueId);
        const el = document.querySelector<HTMLElement>(`[data-cue-id="${cueId}"]`);
        if (!cue || !el) {
          pushToast('未找到对应字幕，可能已被删除或重排', 'info');
          setPendingFocusCueId(null);
          return;
        }

        const media =
          typeof window.matchMedia === 'function'
            ? window.matchMedia('(prefers-reduced-motion: reduce)')
            : null;
        el.scrollIntoView({
          behavior: media?.matches ? 'auto' : 'smooth',
          block: 'center',
        });

        setFlashCueId(cueId);
        if (cue.splitGroupId) {
          pushToast('请先点击「合并回原条」后再编辑该拆分字幕', 'info');
          setPendingFocusCueId(null);
          return;
        }
        const parts = splitTimestampRange(cue.timestamp);
        setEditingCueId(cueId);
        setSplitInlineCueId(null);
        setEditDraft({
          cueId,
          start: parts?.start ?? '',
          end: parts?.end ?? '',
          text: cue.lines.join('\n'),
        });
        setPendingFocusCueId(null);
      });
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(outerFrame);
      window.cancelAnimationFrame(innerFrame);
    };
  }, [pendingFocusCueId, inspectTab, outputSubView, currentResult, pushToast]);

  // 高亮环约 1.8 秒后自动褪去
  useEffect(() => {
    if (!flashCueId) return;
    const timer = window.setTimeout(() => setFlashCueId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [flashCueId]);

  // 拆分 Toast：8 秒自动消失；组件卸载 / 新 Toast 出现时清理旧 timer。
  useEffect(() => {
    if (!splitToast) return;
    const timer = window.setTimeout(() => setSplitToast(null), 8000);
    return () => window.clearTimeout(timer);
  }, [splitToast]);

  const editStartFormatValid = !editDraft || isValidSrtTime(editDraft.start);
  const editEndFormatValid = !editDraft || isValidSrtTime(editDraft.end);
  const editRangeValid =
    !editDraft ||
    (editStartFormatValid &&
      editEndFormatValid &&
      isValidTimestampRange(editDraft.start, editDraft.end));
  const editTextValid =
    !editDraft || editDraft.text.split(/\r?\n/).some((line) => line.trim().length > 0);
  const editTimeError = !editStartFormatValid || !editEndFormatValid
    ? '时间格式应为 HH:MM:SS,mmm'
    : !editRangeValid
      ? '结束时间必须晚于开始时间'
      : null;

  // Diff 日志按类型计数与过滤
  const diffCounts = useMemo(() => {
    const counts = { all: 0, delete: 0, modify: 0, split: 0, merge: 0 };
    if (!currentResult) return counts;
    counts.all = currentResult.clean.changes.length;
    for (const c of currentResult.clean.changes) {
      counts[c.kind]++;
    }
    return counts;
  }, [currentResult]);

  const filteredDiffs = useMemo(() => {
    if (!currentResult) return [];
    if (diffFilter === 'all') return currentResult.clean.changes;
    return currentResult.clean.changes.filter((c) => c.kind === diffFilter);
  }, [currentResult, diffFilter]);

  // 审阅列表必须叠加「拆分层」的最终结果：clean.blockDiffs 只记录 1A 清理，
  // 若不合并 splitsByFileId，已拆分的 #15/#16 会一直显示「未变动」并重复原文。
  interface ReviewBlockDiff extends BlockCleanDiff {
    /** 1A 清洗本身是否改动了该块（拆分不能冒充清洗改动）。 */
    hasCleanChange: boolean;
    /** 该块内仍生效的拆分父条目 cueId。 */
    splitParentCueIds: string[];
  }

  const reviewBlockDiffs: ReviewBlockDiff[] = useMemo(() => {
    if (!currentResult || !currentFile) return [];
    const baseDiffs: ReviewBlockDiff[] = currentResult.clean.blockDiffs.map((bd) => ({
      ...bd,
      hasCleanChange: bd.status !== 'unchanged',
      splitParentCueIds: [],
    }));
    const splits = splitsByFileId[currentFile.id] ?? {};
    if (Object.keys(splits).length === 0) return baseDiffs;

    const manualByCueId = new Map(currentResult.reviewInputCues.map((cue) => [cue.cueId, cue]));
    const manualOverrides = manualOverridesByFileId[currentFile.id] ?? {};

    return baseDiffs.map((bd) => {
      const isRestored = currentResult.restoredSet.has(bd.sourceCueId);
      // 恢复原文的块以 sourceCueId 存活，其余块沿用清理后的 cueId。
      const sourceCues = isRestored
        ? [manualByCueId.get(bd.sourceCueId)]
        : bd.cleanedCues.map((cleaned) => manualByCueId.get(cleaned.cueId));
      const blockCues = sourceCues.filter((cue): cue is SubtitleCue => Boolean(cue));

      let anySplit = false;
      const splitParentCueIds: string[] = [];
      const expanded: SubtitleCue[] = [];
      for (const cue of blockCues) {
        const spec = splits[cue.cueId];
        if (isSplitSpecCurrent(cue, spec)) {
          anySplit = true;
          splitParentCueIds.push(cue.cueId);
          spec.parts.forEach((part, partIndex) => {
            expanded.push({
              ...cue,
              cueId: `${cue.cueId}~s${partIndex}`,
              lines: part.split('\n'),
              splitGroupId: cue.cueId,
              splitParentCueId: cue.cueId,
              splitPartIndex: partIndex,
              splitPartCount: spec.parts.length,
            });
          });
        } else {
          expanded.push(cue);
        }
      }

      if (!anySplit) return bd;
      return {
        ...bd,
        status: 'split',
        // 右侧分段即时叠加子段手改（查找替换 / 大小写修复），保持与最终输出一致
        cleanedCues: applySplitPartOverrides(expanded, manualOverrides),
        splitParentCueIds,
      };
    });
  }, [currentResult, currentFile, splitsByFileId, manualOverridesByFileId]);

  const visibleBlockDiffs: ReviewBlockDiff[] = useMemo(() => {
    if (!onlyChangedCompare) return reviewBlockDiffs;
    return reviewBlockDiffs.filter(
      (b) => b.status !== 'unchanged' || currentResult?.restoredSet.has(b.sourceCueId),
    );
  }, [reviewBlockDiffs, onlyChangedCompare, currentResult]);

  const handleDownloadCurrent = useCallback(() => {
    if (!currentFile || !currentResult) return;
    const blob = new Blob([currentResult.finalText], { type: 'text/plain;charset=utf-8' });
    const suffix = lyricReorderEnabled ? '_cleaned_reordered' : '_cleaned';
    const base = currentFile.name.replace(/\.srt$/i, '');
    triggerBlobDownload(`${base}${suffix}.srt`, blob);
    pushToast(`已下载 ${base}${suffix}.srt`, 'ok');
  }, [currentFile, currentResult, lyricReorderEnabled, pushToast]);

  const handleDownloadZip = useCallback(async () => {
    if (files.length === 0) return;
    const zip = new JSZip();
    const suffix = lyricReorderEnabled ? '_cleaned_reordered' : '_cleaned';
    for (const file of files) {
      const res = processedByFileId.get(file.id);
      if (!res) continue;
      const base = file.name.replace(/\.srt$/i, '');
      zip.file(`${base}${suffix}.srt`, res.finalText);
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    triggerBlobDownload('cleaned_subtitles.zip', blob);
    pushToast(`已打包下载 ${files.length} 个处理后的 SRT 文件`, 'ok');
  }, [files, processedByFileId, lyricReorderEnabled, pushToast]);

  const handleSendToStep = useCallback(
    async (slot: 'translate' | 'srt-to-ass') => {
      const targets = files.length > 1 ? files : currentFile ? [currentFile] : [];
      const pipelineFiles = targets
        .map((file) => {
          const result = processedByFileId.get(file.id);
          if (!result || !result.finalText.trim()) return null;
          return createPipelineFile({
            fileName: file.name,
            content: result.finalText,
            sourceStep: 'clean',
            cueCount: result.finalCues.length,
          });
        })
        .filter((item): item is PipelineFile => item !== null);

      if (pipelineFiles.length === 0) {
        pushToast('没有可送入下一步的有效字幕内容，请先导入并处理 .srt 文件', 'err');
        return;
      }

      const { persisted } = await stageFilesForStep(slot, pipelineFiles);
      if (!persisted) {
        pushToast(
          '当前浏览器禁用本地存储，中转文件仅在本次会话内存有效，刷新页面会丢失；请保持本页面不要刷新。',
          'info',
        );
      }
      const targetName = slot === 'translate' ? '第 2 步翻译' : '第 3 步 ASS';
      pushToast(
        `已将 ${pipelineFiles.length} 个文件（1A 清理 + 1B 审阅 + 手动修改 + 字幕分离 + 1C 歌词后置）送入${targetName}`,
        'ok',
      );
      navigate(slot === 'translate' ? '/translate' : '/srt-to-ass');
    },
    [files, currentFile, processedByFileId, pushToast, navigate],
  );

  const openInterjectionsModal = () => {
    setSplitModalOpen(false);
    setInterjectionsDraft(options.interjections.join('\n'));
    setInterjectionsModalOpen(true);
  };

  const saveInterjections = () => {
    const list = interjectionsDraft
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    setOptions((prev) => ({ ...prev, interjections: list }));
    setInterjectionsModalOpen(false);
    pushToast(`已保存 ${list.length} 个自定义感叹词`, 'ok');
  };

  const openSymbolsModal = () => {
    setSplitModalOpen(false);
    setSymbolsDraft(options.customSymbols.join('\n'));
    setSymbolsModalOpen(true);
  };

  const saveSymbols = () => {
    const list = symbolsDraft
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    setOptions((prev) => ({ ...prev, customSymbols: list }));
    setSymbolsModalOpen(false);
    pushToast(`已保存 ${list.length} 个自定义符号`, 'ok');
  };

  const hasEnclosedParent =
    options.removeBrackets || options.removeParentheses || options.removeBraces;
  const hasFiles = files.length > 0;
  const isBatchMode = files.length > 1;
  const canUndoSplit = currentFile
    ? splitUndoStack.some((entry) => entry.fileId === currentFile.id)
    : false;
  const canRedoSplit = currentFile
    ? splitRedoStack.some((entry) => entry.fileId === currentFile.id)
    : false;
  const currentFileSplitCount = currentFile
    ? Object.keys(splitsByFileId[currentFile.id] ?? {}).length
    : 0;

  // 顶栏操作通过 ref 读取最新闭包，避免滑块/配置变动导致高频重注入
  const headerHandlersRef = useRef({
    sendToTranslate: () => {},
    sendToAss: () => {},
    downloadCurrent: () => {},
    downloadAll: () => {},
  });

  useEffect(() => {
    headerHandlersRef.current = {
      sendToTranslate: () => void handleSendToStep('translate'),
      sendToAss: () => void handleSendToStep('srt-to-ass'),
      downloadCurrent: handleDownloadCurrent,
      downloadAll: () => void handleDownloadZip(),
    };
  });

  // 清理页向顶栏注入主操作与「···」次级操作
  useEffect(() => {
    setHeaderActions({
      ownerPath: '/clean',
      primary: (
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!hasFiles}
            title={
              hasFiles
                ? '将当前文件（多文件时为全部文件）的最终 SRT 写入跨页队列并打开第 2 步'
                : '请先导入并处理至少 1 个 .srt 文件'
            }
            onClick={() => headerHandlersRef.current.sendToTranslate()}
            className="rounded-md border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:cursor-not-allowed disabled:border-line-soft disabled:text-fg-faint disabled:opacity-30"
          >
            送入第 2 步 →
          </button>
          <button
            type="button"
            disabled={!hasFiles}
            title={!hasFiles ? '请先导入 .srt 文件后再导出' : '导出当前结果（多文件时打包为 zip）'}
            onClick={() => {
              if (isBatchMode) headerHandlersRef.current.downloadAll();
              else headerHandlersRef.current.downloadCurrent();
            }}
            className="rounded-md bg-accent px-4 py-1.5 text-[0.8125rem] font-semibold text-accent-ink transition-colors enabled:hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
          >
            导出结果
          </button>
        </div>
      ),
      menu: hasFiles
        ? [
            {
              label: '直接送入第 3 步 ASS',
              onSelect: () => headerHandlersRef.current.sendToAss(),
            },
            {
              label: '下载当前文件',
              onSelect: () => headerHandlersRef.current.downloadCurrent(),
            },
          ]
        : [],
    });
  }, [hasFiles, isBatchMode, setHeaderActions]);

  // 卸载时仅清理本页注入的顶栏操作，避免快速切页误清新页按钮
  useEffect(() => () => clearHeaderActions('/clean'), [clearHeaderActions]);

  return (
    <div
      className="relative flex min-h-0 flex-1 overflow-hidden compact:flex-col compact:overflow-y-auto"
      onDragEnter={(e) => {
        if (hasOpenModal) return;
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setIsDragging(true);
      }}
      onDragOver={(e) => {
        if (hasOpenModal) return;
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        dragDepthRef.current = Math.max(1, dragDepthRef.current);
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (
          !e.currentTarget.contains(e.relatedTarget as Node | null)
        ) {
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
      }}
      onDrop={(e) => {
        if (hasOpenModal) return;
        if (
          !Array.from(e.dataTransfer.types).includes('Files') &&
          e.dataTransfer.files.length === 0
        ) {
          return;
        }
        e.preventDefault();
        dragDepthRef.current = 0;
        setIsDragging(false);
        if (e.dataTransfer.files.length > 0) {
          void addFileList(e.dataTransfer.files);
        }
      }}
    >
      {/* 左侧边栏：文件队列、清理预设与规则分组（整栏自然滚动，无内嵌滚动抽屉） */}
      <aside className="w-[21.5rem] shrink-0 overflow-y-auto border-r border-line bg-panel px-5 py-5 compact:w-full compact:border-b compact:border-r-0 compact:overflow-visible">
        <input
          ref={fileInputRef}
          type="file"
          accept=".srt"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              void addFileList(e.target.files);
            }
            e.target.value = '';
          }}
        />

        {/* 区块 1：字幕文件 */}
        <section>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[0.875rem] font-semibold text-fg">字幕文件</h2>
            <div className="flex items-center gap-2">
              {hasFiles && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="rounded px-1.5 py-0.5 text-[0.75rem] text-fg-dim transition-colors hover:bg-elevated hover:text-fg"
                  >
                    + 添加
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSplitModalOpen(false);
                      setPasteModalOpen(true);
                    }}
                    className="rounded px-1.5 py-0.5 text-[0.75rem] text-fg-dim transition-colors hover:bg-elevated hover:text-fg"
                  >
                    粘贴
                  </button>
                  <button
                    type="button"
                    onClick={clearAllFiles}
                    className="rounded px-1.5 py-0.5 text-[0.75rem] text-danger transition-colors hover:bg-danger/15"
                  >
                    清空
                  </button>
                </div>
              )}
              <span className="flex h-6 min-w-6 items-center justify-center rounded-full border border-line bg-elevated px-1.5 font-mono text-[0.7rem] font-medium text-fg-dim">
                {files.length}
              </span>
            </div>
          </div>

          {!hasFiles ? (
            <div className="mt-3 space-y-1.5 text-[0.8125rem] leading-relaxed">
              <p className="text-fg-dim">还没有字幕文件</p>
              <p className="text-fg-faint">拖入 .srt 到窗口任意位置，或在右侧点击导入。</p>
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              {files.map((file) => {
                const res = processedByFileId.get(file.id);
                const isActive = file.id === selectedFileId;
                const hasChanges =
                  res &&
                  (res.deletedBlocksCount > 0 ||
                    res.modifiedBlocksCount > 0 ||
                    res.splitBlocksCount > 0 ||
                    res.reorderChangedCount > 0 ||
                    res.manualAppliedCount > 0 ||
                    res.aiReviewAppliedCount > 0 ||
                    res.splitAppliedCount > 0);
                return (
                  <div
                    key={file.id}
                    onClick={() => {
                      cancelCueEdit();
                      setSelectedFileId(file.id);
                    }}
                    className={[
                      'group flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2.5 transition-colors',
                      isActive
                        ? 'border-accent/60 bg-elevated-2'
                        : 'border-line-soft bg-elevated/40 hover:border-line hover:bg-elevated',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'mt-1.5 h-2 w-2 shrink-0 rounded-full',
                        isActive ? 'bg-accent' : hasChanges ? 'bg-ok' : 'bg-fg-faint',
                      ].join(' ')}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate text-[0.875rem] font-semibold text-fg">
                          {file.name}
                        </span>
                        <button
                          type="button"
                          aria-label={`移除 ${file.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeFile(file.id);
                          }}
                          className="rounded px-1.5 py-0.5 text-[0.8125rem] text-fg-dim opacity-0 transition-opacity hover:bg-danger/20 hover:text-danger group-hover:opacity-100"
                        >
                          ✕
                        </button>
                      </div>
                      {res && (
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[0.75rem] text-fg-dim">
                          <span
                            className={[
                              'rounded px-1.5 py-0.5 font-medium',
                              hasChanges
                                ? 'bg-ok-dim text-ok-soft'
                                : 'bg-panel text-fg-dim',
                            ].join(' ')}
                          >
                            {hasChanges ? '已清理' : '无改动'}
                          </span>
                          <span className="rounded bg-panel px-1.5 py-0.5 font-mono">
                            {encodingLabel(file.encoding)}
                          </span>
                          <span className="font-mono">
                            {res.originalCount}→{res.total}条
                          </span>
                          {res.deletedBlocksCount > 0 && (
                            <span className="font-mono text-danger">
                              删{res.deletedBlocksCount}
                            </span>
                          )}
                          {res.modifiedBlocksCount > 0 && (
                            <span
                              className="font-mono text-info"
                              title="被规则修改文本但保留的字幕块数"
                            >
                              改{res.modifiedBlocksCount}
                            </span>
                          )}
                          {res.lyricCount > 0 && (
                            <span className="font-mono text-ok-soft">♪{res.lyricCount}</span>
                          )}
                          {res.aiReviewAppliedCount > 0 && (
                            <span className="rounded bg-info-dim px-1.5 py-0.5 font-mono text-info-soft">
                              AI修{res.aiReviewAppliedCount}
                            </span>
                          )}
                          {res.manualAppliedCount > 0 && (
                            <span className="rounded bg-accent-dim px-1.5 py-0.5 font-mono text-accent">
                              手改{res.manualAppliedCount}
                            </span>
                          )}
                          {res.splitAppliedCount > 0 && (
                            <span className="rounded bg-info-dim px-1.5 py-0.5 font-mono text-info-soft">
                              拆{res.splitAppliedCount}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 区块 2：清理预设 */}
        <section className="mt-5 border-t border-line-soft pt-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[0.875rem] font-semibold text-fg">清理预设</h2>
            <div className="flex items-center gap-2.5">
              {optionsUndoStack.length > 0 && (
                <button
                  type="button"
                  onClick={undoRuleChange}
                  title="撤销上一次清理规则调整"
                  className="text-[0.75rem] text-fg-dim transition-colors hover:text-fg"
                >
                  撤销
                </button>
              )}
              <button
                type="button"
                onClick={restorePreset}
                title="恢复当前预设的默认清理规则"
                className="text-[0.75rem] font-medium text-accent transition-colors hover:text-accent-hover"
              >
                恢复预设
              </button>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {(['standard', 'keepLyrics', 'pureDialogue'] as CleanPresetId[]).map((presetId) => {
              const preset = CLEAN_PRESETS[presetId];
              const isSelected = basePreset === presetId;
              return (
                <button
                  key={presetId}
                  type="button"
                  title={preset.description}
                  onClick={() => applyPreset(presetId)}
                  className={[
                    'rounded-full border px-2.5 py-1 text-[0.75rem] transition-colors',
                    isSelected
                      ? 'border-accent bg-accent-dim font-semibold text-accent'
                      : 'border-line bg-elevated text-fg-dim hover:border-line-strong hover:text-fg',
                  ].join(' ')}
                >
                  {preset.label.replace('（默认）', '')}
                </button>
              );
            })}
            {modifiedFromPreset && (
              <span className="rounded border border-accent/45 bg-accent-dim/40 px-1.5 py-0.5 text-[0.7rem] font-semibold text-accent">
                已修改
              </span>
            )}
          </div>
        </section>

        {/* 区块 3：规则分组自然平铺（可轻折叠，默认展开） */}
        <div className="mt-5 space-y-5 border-t border-line-soft pt-5">
          {/* 删除括号与符号 */}
          <section>
            <button
              type="button"
              aria-expanded={expandedGroups.enclosed}
              onClick={() => setExpandedGroups((g) => ({ ...g, enclosed: !g.enclosed }))}
              title="点击折叠 / 展开该组规则"
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <span className="text-[0.875rem] font-semibold text-fg">删除括号与符号</span>
              <span className="shrink-0 font-mono text-[0.7rem] text-fg-dim">
                已启 {enabledCounts.group1}/5
              </span>
            </button>

            {expandedGroups.enclosed && (
              <div className="mt-2.5 space-y-2 text-[0.8125rem] text-fg">
                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeBrackets}
                    onChange={(e) => updateOption('removeBrackets', e.target.checked)}
                  />
                  <span>删除 [方括号] 内容（支持跨行）</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeParentheses}
                    onChange={(e) => updateOption('removeParentheses', e.target.checked)}
                  />
                  <span>删除 (圆括号) 内容（支持跨行）</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeBraces}
                    onChange={(e) => updateOption('removeBraces', e.target.checked)}
                  />
                  <span>删除 {'{花括号}'} 内容（保留 ASS 标签）</span>
                </label>

                <label
                  className={[
                    'ml-5 flex items-center gap-2.5 text-[0.75rem]',
                    hasEnclosedParent
                      ? 'cursor-pointer text-fg-dim'
                      : 'cursor-not-allowed text-fg-faint opacity-50',
                  ].join(' ')}
                >
                  <input
                    type="checkbox"
                    disabled={!hasEnclosedParent}
                    checked={options.removeEnclosedOnlyIfAlone}
                    onChange={(e) =>
                      updateOption('removeEnclosedOnlyIfAlone', e.target.checked)
                    }
                  />
                  <span>仅当括号独占一行时删除</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeMusicNotesBetween}
                    onChange={(e) => updateOption('removeMusicNotesBetween', e.target.checked)}
                  />
                  <span>删除 ♪ 音符 ♪ 之间的内容</span>
                </label>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <label className="flex cursor-pointer items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={options.removeSymbols}
                      onChange={(e) => updateOption('removeSymbols', e.target.checked)}
                    />
                    <span>删除自定义符号（保护英文撇号）</span>
                  </label>
                  <button
                    type="button"
                    onClick={openSymbolsModal}
                    className="shrink-0 rounded-md border border-line bg-elevated px-2 py-1 text-[0.7rem] font-medium text-fg transition-colors hover:border-accent/60 hover:text-accent"
                  >
                    管理符号 ({options.customSymbols.length})
                  </button>
                </div>
                <p className="text-[0.7rem] leading-snug text-fg-faint">
                  建议保留原句的 <code className="font-mono">, . ? !</code>{' '}
                  等句子标点给第 2 步 AI 翻译判断疑问与反问语气（双语中文字幕在第 2 步会自动去标点）。
                </p>
              </div>
            )}
          </section>

          {/* 说话人前缀 */}
          <section>
            <button
              type="button"
              aria-expanded={expandedGroups.speaker}
              onClick={() => setExpandedGroups((g) => ({ ...g, speaker: !g.speaker }))}
              title="点击折叠 / 展开该组规则"
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <span className="text-[0.875rem] font-semibold text-fg">说话人前缀</span>
              <span className="shrink-0 font-mono text-[0.7rem] text-fg-dim">
                已启 {enabledCounts.group2}/3
              </span>
            </button>

            {expandedGroups.speaker && (
              <div className="mt-2.5 space-y-2 text-[0.8125rem] text-fg">
                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeSpeakerLabels}
                    onChange={(e) => updateOption('removeSpeakerLabels', e.target.checked)}
                  />
                  <span>删除冒号前的说话人前缀</span>
                </label>
                <div
                  className={[
                    'ml-5 flex flex-wrap gap-x-4 gap-y-2 text-[0.75rem]',
                    options.removeSpeakerLabels
                      ? 'text-fg-dim'
                      : 'text-fg-faint opacity-50',
                  ].join(' ')}
                >
                  <label
                    className={
                      options.removeSpeakerLabels
                        ? 'flex cursor-pointer items-center gap-2'
                        : 'flex cursor-not-allowed items-center gap-2'
                    }
                  >
                    <input
                      type="checkbox"
                      disabled={!options.removeSpeakerLabels}
                      checked={options.speakerOnlyIfUppercase}
                      onChange={(e) =>
                        updateOption('speakerOnlyIfUppercase', e.target.checked)
                      }
                    />
                    <span>仅当为大写时</span>
                  </label>
                  <label
                    className={
                      options.removeSpeakerLabels
                        ? 'flex cursor-pointer items-center gap-2'
                        : 'flex cursor-not-allowed items-center gap-2'
                    }
                  >
                    <input
                      type="checkbox"
                      disabled={!options.removeSpeakerLabels}
                      checked={options.speakerOnlyIfAlone}
                      onChange={(e) => updateOption('speakerOnlyIfAlone', e.target.checked)}
                    />
                    <span>仅当独占一行时</span>
                  </label>
                </div>
              </div>
            )}
          </section>

          {/* 歌词与排版 */}
          <section>
            <button
              type="button"
              aria-expanded={expandedGroups.layout}
              onClick={() => setExpandedGroups((g) => ({ ...g, layout: !g.layout }))}
              title="点击折叠 / 展开该组规则"
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <span className="text-[0.875rem] font-semibold text-fg">歌词与排版</span>
              <span className="shrink-0 font-mono text-[0.7rem] text-fg-dim">
                已启 {enabledCounts.group3}/8
              </span>
            </button>

            {expandedGroups.layout && (
              <div className="mt-2.5 space-y-2 text-[0.8125rem] text-fg">
                <div className="flex items-center justify-between gap-2">
                  <label className="flex min-w-0 cursor-pointer items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={lyricReorderEnabled}
                      onChange={(e) => setLyricReorderEnabled(e.target.checked)}
                    />
                    <span>歌词后置 (1C)</span>
                  </label>
                  <input
                    type="text"
                    value={lyricMarker}
                    disabled={!lyricReorderEnabled}
                    onChange={(e) => setLyricMarker(e.target.value)}
                    aria-label="歌词标记符号"
                    title="识别歌词块的标记符号（默认 ♪）"
                    className="w-10 rounded border border-line bg-panel px-1.5 py-0.5 text-center font-mono text-[0.8125rem] text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  />
                </div>

                {lyricReorderEnabled && (
                  <div className="rounded-lg border border-line/70 bg-panel/40">
                    <button
                      type="button"
                      aria-expanded={lyricAnPanelOpen}
                      aria-controls="lyric-an-position-panel"
                      onClick={() => setLyricAnPanelOpen((value) => !value)}
                      title="点击展开 / 收起歌词位置标签九宫格"
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-elevated/60"
                    >
                      <span className="shrink-0 text-[0.75rem] font-medium text-fg-dim">
                        歌词位置标签
                      </span>
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={[
                            'truncate rounded-md border px-2 py-0.5 text-[0.7rem]',
                            lyricAnPosition === 'none'
                              ? 'border-line bg-panel text-fg-dim'
                              : 'border-accent bg-accent-dim text-accent',
                          ].join(' ')}
                          title={`当前状态：${lyricAnSummary}`}
                        >
                          {lyricAnSummary}
                        </span>
                        <span
                          aria-hidden="true"
                          className="shrink-0 text-[0.72rem] text-fg-dim"
                        >
                          {lyricAnPanelOpen ? '▾' : '▸'}
                        </span>
                      </span>
                    </button>

                    <div
                      id="lyric-an-position-panel"
                      hidden={!lyricAnPanelOpen}
                      className="px-2.5 pb-2.5"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-[0.7rem] text-fg-dim/80">
                          点击格子写入歌词块首行
                        </span>
                        <button
                          type="button"
                          aria-pressed={lyricAnPosition === 'none'}
                          onClick={() => setLyricAnPosition('none')}
                          className={[
                            'rounded-md border px-2 py-0.5 text-[0.7rem] transition-colors',
                            lyricAnPosition === 'none'
                              ? 'border-accent bg-accent-dim text-accent'
                              : 'border-line bg-panel text-fg-dim hover:border-accent/60 hover:text-fg',
                          ].join(' ')}
                        >
                          不添加标签（默认）
                        </button>
                      </div>

                      <div className="grid grid-cols-3 gap-1.5">
                        {LYRIC_AN_GRID.map((option) => {
                          const active = lyricAnPosition === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              aria-pressed={active}
                              title={`${lyricAnTag(option.value)} ${option.label}${
                                option.note ? `（${option.note}）` : ''
                              }`}
                              onClick={() =>
                                setLyricAnPosition(active ? 'none' : option.value)
                              }
                              className={[
                                'flex flex-col items-center justify-center gap-0.5 rounded-md border px-1 py-1.5 leading-tight transition-colors',
                                active
                                  ? 'border-accent bg-accent-dim text-accent'
                                  : 'border-line bg-panel text-fg-dim hover:border-accent/60 hover:text-fg',
                              ].join(' ')}
                            >
                              <span className="font-mono text-[0.7rem]">
                                {lyricAnTag(option.value)}
                              </span>
                              <span className="text-[0.66rem] opacity-80">
                                {option.label}
                              </span>
                              {option.note && (
                                <span className="text-[0.6rem] opacity-55">
                                  {option.note}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>

                      <p className="mt-1.5 text-[0.68rem] leading-snug text-fg-dim/80">
                        选中后歌词块首行写入对应 ASS 位置标签；再次点击已选项或「不添加标签」可取消。
                      </p>
                    </div>
                  </div>
                )}

                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeAllCapsLine}
                    onChange={(e) => updateOption('removeAllCapsLine', e.target.checked)}
                  />
                  <span>删除全大写行</span>
                </label>

                <div className="flex flex-wrap items-center gap-2.5">
                  <label className="flex cursor-pointer items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={options.removeLineWithChar}
                      onChange={(e) => updateOption('removeLineWithChar', e.target.checked)}
                    />
                    <span>删除包含指定字符的行：</span>
                  </label>
                  <input
                    type="text"
                    disabled={!options.removeLineWithChar}
                    value={options.customChar}
                    onChange={(e) => updateOption('customChar', e.target.value)}
                    className="w-14 rounded border border-line bg-panel px-2 py-0.5 font-mono text-[0.75rem] text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  />
                </div>

                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeMusicNotesLine}
                    onChange={(e) => updateOption('removeMusicNotesLine', e.target.checked)}
                  />
                  <span>删除仅含音乐符号的行</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeItalicTags}
                    onChange={(e) => updateOption('removeItalicTags', e.target.checked)}
                  />
                  <span>删除 &lt;i&gt;&lt;/i&gt; 斜体标签</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeEmptyBlocks}
                    onChange={(e) => updateOption('removeEmptyBlocks', e.target.checked)}
                  />
                  <span>删除空字幕块</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={options.removeLineBreaks}
                    onChange={(e) => updateOption('removeLineBreaks', e.target.checked)}
                  />
                  <span>合并多行为单行</span>
                </label>

                <label
                  className="flex cursor-pointer items-center gap-2.5"
                  title="避免对白与歌词粘连在同一字幕块，影响后续歌词后置与翻译上下文"
                >
                  <input
                    type="checkbox"
                    checked={options.splitMixedLyricLines}
                    onChange={(e) => updateOption('splitMixedLyricLines', e.target.checked)}
                  />
                  <span>拆分粘连的对白 / 歌词</span>
                  <span className="rounded bg-ok-dim px-1.5 py-0.5 text-[0.7rem] font-semibold text-ok-soft">
                    推荐
                  </span>
                </label>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex cursor-pointer items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={options.removeInterjections}
                      onChange={(e) => updateOption('removeInterjections', e.target.checked)}
                    />
                    <span>删除常见感叹词</span>
                  </label>
                  <button
                    type="button"
                    onClick={openInterjectionsModal}
                    className="shrink-0 rounded-md border border-line bg-elevated px-2 py-1 text-[0.7rem] font-medium text-fg transition-colors hover:border-accent/60 hover:text-accent"
                  >
                    管理感叹词 ({options.interjections.length})
                  </button>
                </div>

                <label
                  className={[
                    'ml-5 flex items-center gap-2.5 text-[0.75rem]',
                    options.removeInterjections
                      ? 'cursor-pointer text-fg-dim'
                      : 'cursor-not-allowed text-fg-faint opacity-50',
                  ].join(' ')}
                >
                  <input
                    type="checkbox"
                    disabled={!options.removeInterjections}
                    checked={options.interjectionsOnlyIfAlone}
                    onChange={(e) =>
                      updateOption('interjectionsOnlyIfAlone', e.target.checked)
                    }
                  />
                  <span>仅当感叹词独占一行时删除</span>
                </label>
              </div>
            )}
          </section>
        </div>
      </aside>

      {/* 右侧主工作区 */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden compact:overflow-visible">
        <header className="shrink-0 bg-panel px-7 pb-4 pt-5 compact:px-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="font-serif text-[1.5rem] font-bold tracking-tight text-fg">
                字幕清理与歌词后置
              </h1>
              <p className="mt-1 max-w-3xl text-[0.8125rem] leading-relaxed text-fg-dim">
                去掉听障标记与说话人前缀，拆分粘连对白，歌词后置。
              </p>
            </div>
            <span className="shrink-0 pb-1 text-[0.75rem] text-fg-faint">
              双击任意字幕可直接编辑
            </span>
          </div>
        </header>

        {/* 工具栏：视图切换 + AI 审阅 / 查找替换 / 更改大小写 / 错误列表 */}
        {currentFile && currentResult && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft bg-panel px-7 py-2 compact:px-4">
            <div className="flex items-center gap-1 rounded-lg border border-line bg-elevated/40 p-0.5">
              <button
                type="button"
                onClick={() => setInspectTab('compare')}
                className={[
                  'rounded-md px-2.5 py-1 text-[0.8125rem] font-medium transition-colors',
                  inspectTab === 'compare'
                    ? 'bg-elevated-2 font-semibold text-accent'
                    : 'text-fg-dim hover:text-fg',
                ].join(' ')}
              >
                对照视图
              </button>
              <button
                type="button"
                onClick={() => setInspectTab('diff')}
                className={[
                  'rounded-md px-2.5 py-1 text-[0.8125rem] font-medium transition-colors',
                  inspectTab === 'diff'
                    ? 'bg-elevated-2 font-semibold text-accent'
                    : 'text-fg-dim hover:text-fg',
                ].join(' ')}
              >
                变更日志
              </button>
              <button
                type="button"
                onClick={() => setInspectTab('output')}
                className={[
                  'rounded-md px-2.5 py-1 text-[0.8125rem] font-medium transition-colors',
                  inspectTab === 'output'
                    ? 'bg-elevated-2 font-semibold text-accent'
                    : 'text-fg-dim hover:text-fg',
                ].join(' ')}
              >
                最终输出预览
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!currentFile || !currentResult || currentResult.reviewInputCues.length === 0}
              onClick={() => {
                setCasingModalOpen(false);
                setReplaceModalOpen(false);
                setErrorModalOpen(false);
                setSplitModalOpen(false);
                setAiReviewModalOpen(true);
              }}
              title={
                !currentFile
                  ? '请先导入至少 1 个 .srt 文件'
                  : '打开 Subtitle Edit 风格 AI 审阅弹窗：检查拼写、语法、标点与大小写并支持原地手动编辑'
              }
              className="rounded-md border border-accent/55 bg-info-dim/75 px-3 py-1.5 text-[0.8125rem] font-medium text-info-soft transition-colors enabled:hover:border-accent enabled:hover:bg-info-dim disabled:cursor-not-allowed disabled:border-line-soft disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
            >
              AI 审阅 (1B)
              {currentResult && currentResult.aiReviewAppliedCount > 0
                ? ` · 已修 ${currentResult.aiReviewAppliedCount}`
                : ''}
            </button>

            <button
              type="button"
              disabled={!currentFile || !currentResult || currentResult.reviewInputCues.length === 0}
              onClick={() => {
                setCasingModalOpen(false);
                setAiReviewModalOpen(false);
                setErrorModalOpen(false);
                setSplitModalOpen(false);
                setReplaceModalOpen(true);
              }}
              title={
                !currentFile
                  ? '请先导入至少 1 个 .srt 文件'
                  : '单条查找替换或批量规则集替换，结果写入手动修改覆盖层'
              }
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3 py-1.5 text-[0.8125rem] font-medium text-[var(--text)] transition-colors enabled:hover:border-line-strong enabled:hover:bg-[var(--elevated-2)] disabled:cursor-not-allowed disabled:border-line-soft disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
            >
              查找替换
            </button>

            <button
              type="button"
              disabled={!currentFile || !currentResult || currentResult.reviewInputCues.length === 0}
              onClick={() => {
                setAiReviewModalOpen(false);
                setReplaceModalOpen(false);
                setErrorModalOpen(false);
                setSplitModalOpen(false);
                setCasingModalOpen(true);
              }}
              title={
                !currentFile
                  ? '请先导入至少 1 个 .srt 文件'
                  : '本地批量规范全大写 / 全小写字幕的句首大小写，结果写入手动修改覆盖层'
              }
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3 py-1.5 text-[0.8125rem] font-medium text-[var(--text)] transition-colors enabled:hover:border-line-strong enabled:hover:bg-[var(--elevated-2)] disabled:cursor-not-allowed disabled:border-line-soft disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
            >
              更改大小写
            </button>

            <button
              type="button"
              disabled={!currentFile || !currentResult || currentResult.reviewInputCues.length === 0}
              onClick={() => {
                setAiReviewModalOpen(false);
                setReplaceModalOpen(false);
                setCasingModalOpen(false);
                setErrorModalOpen(false);
                setSplitModalOpen(true);
              }}
              title={
                !currentFile
                  ? '请先导入至少 1 个 .srt 文件'
                  : '批量检测斜体与正文混排 / 多人对话，写入独立拆分层（在歌词后置之前生效）'
              }
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3 py-1.5 text-[0.8125rem] font-medium text-[var(--text)] transition-colors enabled:hover:border-line-strong enabled:hover:bg-[var(--elevated-2)] disabled:cursor-not-allowed disabled:border-line-soft disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
            >
              字幕分离
              {currentResult && currentResult.splitAppliedCount > 0
                ? ` · 已拆 ${currentResult.splitAppliedCount}`
                : ''}
            </button>

            <button
              type="button"
              disabled={!currentFile || !currentResult}
              onClick={() => {
                setCasingModalOpen(false);
                setAiReviewModalOpen(false);
                setReplaceModalOpen(false);
                setSplitModalOpen(false);
                setErrorModalOpen(true);
              }}
              title={
                !currentFile
                  ? '请先导入至少 1 个 .srt 文件'
                  : '按行数、阅读速度、时长、重叠等 8 个维度检查最终输出字幕'
              }
              className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3 py-1.5 text-[0.8125rem] font-medium text-[var(--text)] transition-colors enabled:hover:border-line-strong enabled:hover:bg-[var(--elevated-2)] disabled:cursor-not-allowed disabled:border-line-soft disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
            >
              错误列表
              <span
                className={[
                  'rounded px-1.5 py-0.5 font-mono text-[0.7rem]',
                  qaErrorCount > 0
                    ? 'bg-danger/20 text-danger-soft'
                    : 'bg-ok-dim text-ok-soft',
                ].join(' ')}
              >
                {qaErrorCount > 99 ? '99+' : qaErrorCount}
              </span>
            </button>
            </div>
          </div>
        )}

        {/* 当前文件统计条 */}
        {currentFile && currentResult && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft bg-bg px-7 py-2 compact:px-4">
            <div className="flex flex-wrap items-center gap-4 text-[0.8125rem]">
              <span className="font-semibold text-[var(--text)]">{currentFile.name}</span>
              <span className="text-[var(--text-dim)]">
                字幕条数{' '}
                <b className="font-mono text-[var(--text)]">
                  {currentResult.originalCount} → {currentResult.total}
                </b>
              </span>
              <span className="text-[var(--text-dim)]">
                已删除块{' '}
                <b className="font-mono text-danger">{currentResult.deletedBlocksCount}</b>
              </span>
              <span className="text-[var(--text-dim)]">
                修改块{' '}
                <b className="font-mono text-accent">{currentResult.modifiedBlocksCount}</b>
              </span>
              <span className="text-[var(--text-dim)]">
                拆分块{' '}
                <b className="font-mono text-info">{currentResult.splitBlocksCount}</b>
              </span>
              {currentResult.splitAppliedCount > 0 && (
                <span className="text-[var(--text-dim)]">
                  字幕分离{' '}
                  <b className="font-mono text-info-soft">{currentResult.splitAppliedCount}</b>{' '}
                  处
                  <span className="text-[var(--text-faint)]">
                    {' '}
                    · 新增 {currentResult.splitAddedCount} 条
                  </span>
                </span>
              )}
              <span className="text-[var(--text-dim)]">
                歌词块{' '}
                <b className="font-mono text-ok-soft">{currentResult.lyricCount}</b>
              </span>
              {currentResult.restoredSet.size > 0 && (
                <button
                  type="button"
                  onClick={() => clearRestoredBlocksForFile(currentFile.id)}
                  className="rounded-md border border-ok/50 bg-ok-dim/50 px-2.5 py-0.5 text-[0.75rem] font-medium text-ok-soft hover:bg-ok-dim"
                >
                  已手工恢复 {currentResult.restoredSet.size} 块原文 · 点此重新应用清理
                </button>
              )}
            </div>

            {lyricReorderEnabled && currentResult.lyricCount > 0 && (
              <div className="rounded-md border border-accent/35 bg-accent-dim/30 px-2.5 py-0.5 text-[0.75rem] text-accent">
                歌词块已后置至末尾（移动 {currentResult.reorderChangedCount} 条 · 第 3 页导出 ASS 时可选择按时间重排）
              </div>
            )}
          </div>
        )}

        {/* 主审核区域：空状态虚线画布 OR 左右对照 / Diff 日志 / 输出预览 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {!hasFiles || !currentResult ? (
            <div className="flex min-h-0 flex-1 flex-col px-7 pb-6 pt-1 compact:px-4 compact:pb-4">
              <div
                className={[
                  'flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto rounded-2xl border border-dashed bg-[#221C12]/70 p-8 text-center transition-colors compact:p-5',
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
                    onClick={() => {
                      setSplitModalOpen(false);
                      setPasteModalOpen(true);
                    }}
                    className="rounded px-1.5 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-accent"
                  >
                    或粘贴文本
                  </button>
                  <button
                    type="button"
                    onClick={loadDemoSample}
                    className="rounded px-1.5 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-accent"
                  >
                    载入示例
                  </button>
                </div>

                <div className="mt-8 grid w-full max-w-[780px] grid-cols-2 gap-4 compact:grid-cols-1">
                  <div className="rounded-xl border border-line-soft bg-[#1B1712]/85 p-4 text-left">
                    <div className="mb-2 text-[0.8125rem] font-semibold text-danger">
                      清理前（原始听障 SRT）
                    </div>
                    <pre className="whitespace-pre-wrap font-mono text-[0.75rem] leading-relaxed text-fg-dim">
{`1  00:00:01,000 --> 00:00:04,000
[distant thunder] JOHN: Hello there.

2  00:00:09,000 --> 00:00:12,000
Wait for me.♪ Love will mend your heart ♪

3  00:00:17,000 --> 00:00:19,000
[door slams] (sighs)`}
                    </pre>
                  </div>

                  <div className="rounded-xl border border-ok/35 bg-[#1B1712]/85 p-4 text-left">
                    <div className="mb-2 text-[0.8125rem] font-semibold text-ok">
                      清理后（可直接送去翻译）
                    </div>
                    <pre className="whitespace-pre-wrap font-mono text-[0.75rem] leading-relaxed text-fg-dim">
{`1  00:00:01,000 --> 00:00:04,000
Hello there.

2  00:00:09,000 --> 00:00:12,000
Wait for me.

3  00:00:09,000 --> 00:00:12,000
♪ Love will mend your heart ♪`}
                    </pre>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-7 pb-3 pt-3 compact:px-4">
              {/* 子筛选条 */}
              <div className="mb-2.5 flex flex-wrap items-center justify-start gap-2">
                {/* 右侧子筛选 */}
                {inspectTab === 'compare' && (
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-1.5 text-[0.8125rem] text-[var(--text)]">
                    <input
                      type="checkbox"
                      checked={onlyChangedCompare}
                      onChange={(e) => setOnlyChangedCompare(e.target.checked)}
                    />
                    <span>仅看有改动的字幕块（{visibleBlockDiffs.length}）</span>
                  </label>
                )}

                {inspectTab === 'diff' && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        ['all', '全部', diffCounts.all],
                        ['delete', '删除', diffCounts.delete],
                        ['modify', '修改', diffCounts.modify],
                        ['split', '拆分', diffCounts.split],
                        ['merge', '合并', diffCounts.merge],
                      ] as Array<[DiffFilter, string, number]>
                    ).map(([kind, label, count]) => (
                      <button
                        key={kind}
                        type="button"
                        onClick={() => setDiffFilter(kind)}
                        className={[
                          'rounded-full border px-2.5 py-1 text-[0.75rem] font-medium transition-colors',
                          diffFilter === kind
                            ? 'border-accent bg-accent-dim text-accent'
                            : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)] hover:text-[var(--text)]',
                        ].join(' ')}
                      >
                        {label} ({count})
                      </button>
                    ))}
                  </div>
                )}

                {inspectTab === 'output' && (
                  <div className="flex items-center gap-2">
                    <div className="flex rounded-md border border-[var(--border)] bg-[var(--panel)] p-0.5 text-[0.75rem]">
                      <button
                        type="button"
                        onClick={() => setOutputSubView('cues')}
                        className={[
                          'rounded px-2.5 py-1',
                          outputSubView === 'cues'
                            ? 'bg-[var(--elevated-2)] font-semibold text-[var(--text)]'
                            : 'text-[var(--text-dim)]',
                        ].join(' ')}
                      >
                        卡片列表
                      </button>
                      <button
                        type="button"
                        onClick={() => setOutputSubView('raw')}
                        className={[
                          'rounded px-2.5 py-1',
                          outputSubView === 'raw'
                            ? 'bg-[var(--elevated-2)] font-semibold text-[var(--text)]'
                            : 'text-[var(--text-dim)]',
                        ].join(' ')}
                      >
                        SRT 源码
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void (async () => {
                          const copied = await copyTextToClipboard(currentResult.finalText);
                          if (copied) {
                            pushToast('已复制输出 SRT 到剪贴板', 'ok');
                          } else {
                            pushToast('复制失败，请手动全选并复制输出内容', 'err');
                          }
                        })();
                      }}
                      className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3 py-1 text-[0.8125rem] text-[var(--text)] hover:border-line-strong"
                    >
                      复制全文
                    </button>
                  </div>
                )}
              </div>

              {inspectTab === 'output' && currentResult.manualAppliedCount > 0 && (
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/35 bg-accent-dim/30 px-3 py-1.5 text-[0.8125rem] text-accent-soft">
                  <span>
                    已手动修改{' '}
                    <b className="font-mono text-accent">{currentResult.manualAppliedCount}</b>{' '}
                    条（独立于 AI 审阅，切换歌词后置不丢失）
                  </span>
                  <button
                    type="button"
                    onClick={clearCurrentFileManualOverrides}
                    className="rounded-md border border-danger/45 bg-danger/10 px-2.5 py-0.5 text-[0.75rem] text-danger-soft hover:bg-danger/20"
                  >
                    清空手动修改
                  </button>
                </div>
              )}

              {inspectTab === 'output' &&
                (currentResult.splitAppliedCount > 0 ||
                  currentResult.staleCueIds.length > 0 ||
                  canUndoSplit ||
                  canRedoSplit) && (
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/35 bg-info-dim/30 px-3 py-1.5 text-[0.8125rem] text-info-soft">
                    <span className="min-w-0">
                      {currentResult.splitAppliedCount > 0 ? (
                        <>
                          已拆分{' '}
                          <b className="font-mono text-info-soft">
                            {currentResult.splitAppliedCount}
                          </b>{' '}
                          条（新增{' '}
                          <b className="font-mono text-info-soft">
                            {currentResult.splitAddedCount}
                          </b>{' '}
                          条，切换歌词后置不丢失）
                        </>
                      ) : currentResult.staleCueIds.length > 0 ? (
                        <span className="text-danger-soft">
                          有 {currentResult.staleCueIds.length} 处拆分因原文本变化已失效
                        </span>
                      ) : (
                        <span className="text-[var(--text-dim)]">
                          当前无拆分（可撤销 / 重做上一次拆分操作）
                        </span>
                      )}
                      {currentResult.splitAppliedCount > 0 &&
                        currentResult.staleCueIds.length > 0 && (
                          <span className="text-danger-soft">
                            {' '}
                            · 有 {currentResult.staleCueIds.length} 处拆分因原文本变化已失效
                          </span>
                        )}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!canUndoSplit}
                        onClick={undoSplitChange}
                        className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-0.5 text-[0.75rem] text-[var(--text)] hover:border-info/60 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        撤销
                      </button>
                      <button
                        type="button"
                        disabled={!canRedoSplit}
                        onClick={redoSplitChange}
                        className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-0.5 text-[0.75rem] text-[var(--text)] hover:border-info/60 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        重做
                      </button>
                      {currentResult.staleCueIds.length > 0 && (
                        <button
                          type="button"
                          onClick={clearStaleSplits}
                          className="rounded-md border border-danger/45 bg-danger/10 px-2.5 py-0.5 text-[0.75rem] text-danger-soft hover:bg-danger/20"
                        >
                          清理失效拆分
                        </button>
                      )}
                      {currentFileSplitCount > 0 && (
                        <button
                          type="button"
                          onClick={clearCurrentFileSplits}
                          className="rounded-md border border-danger/45 bg-danger/10 px-2.5 py-0.5 text-[0.75rem] text-danger-soft hover:bg-danger/20"
                        >
                          清空全部拆分
                        </button>
                      )}
                    </div>
                  </div>
                )}

              {/* 审核内容区 */}
              <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3.5">
                {/* 视图 1：左右对照视图（支持单块恢复原文 / 撤销） */}
                {inspectTab === 'compare' && (
                  <>
                    {visibleBlockDiffs.length === 0 ? (
                      <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-[0.875rem] text-[var(--text-dim)]">
                        <p>当前规则下没有发生改动的字幕块。</p>
                        {onlyChangedCompare && (
                          <button
                            type="button"
                            onClick={() => setOnlyChangedCompare(false)}
                            className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3 py-1 text-[0.8125rem] text-[var(--text)]"
                          >
                            显示全部 {reviewBlockDiffs.length} 个字幕块
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        <div className="grid grid-cols-2 gap-3 px-2 text-[0.75rem] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
                          <div>原始字幕（清理前）</div>
                          <div>清理后结果（支持单块恢复原文）</div>
                        </div>

                        {visibleBlockDiffs.map((bd) => {
                          const isRestored = currentResult.restoredSet.has(bd.sourceCueId);
                          const splitCount = bd.status === 'split' ? bd.cleanedCues.length : 0;
                          const isSplit = splitCount > 1;
                          const actions = resolveReviewBlockActions({
                            isSplit,
                            hasCleanChange: bd.hasCleanChange,
                            isRestored,
                          });
                          // 已拆分优先级最高：绝不能因为「清洗未改动」而显示为未变动。
                          const statusMeta = isSplit
                            ? { label: `已拆分 (${splitCount}块)`, cls: 'bg-info/15 text-info border-info/40' }
                            : isRestored
                              ? { label: '已恢复原文', cls: 'bg-ok-dim text-ok-soft border-ok/40' }
                              : bd.status === 'deleted'
                                ? { label: '已删除', cls: 'bg-danger/15 text-danger border-danger/40' }
                                : bd.status === 'modified'
                                  ? { label: '已修改', cls: 'bg-accent-dim/70 text-accent border-accent/40' }
                                  : { label: '未变动', cls: 'bg-[var(--elevated)] text-[var(--text-dim)] border-[var(--border)]' };

                          return (
                            <div
                              key={bd.sourceCueId}
                              className="rounded-lg border border-[var(--border)] bg-[var(--elevated)]/65 p-3"
                            >
                              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-soft)] pb-1.5">
                                <div className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
                                  <span className="font-mono font-semibold text-[var(--text)]">
                                    原 #{bd.sourceIndex}
                                  </span>
                                  <span className="font-mono text-[var(--text-dim)]">
                                    {bd.timestamp}
                                  </span>
                                  <span
                                    className={`rounded border px-2 py-0.5 text-[0.75rem] font-semibold ${statusMeta.cls}`}
                                  >
                                    {statusMeta.label}
                                  </span>
                                  {!isRestored && bd.reasons.length > 0 && (
                                    <span className="text-[0.75rem] text-[var(--text-dim)]">
                                      命中：{bd.reasons.join(' · ')}
                                    </span>
                                  )}
                                </div>

                                {actions.canRestore && currentFile && (
                                  <button
                                    type="button"
                                    onClick={() => toggleRestoreBlock(currentFile.id, bd.sourceCueId)}
                                    className={[
                                      'rounded-md border px-2.5 py-0.5 text-[0.75rem] font-medium transition-colors',
                                      isRestored
                                        ? 'border-ok/50 bg-ok-dim/60 text-ok-soft hover:bg-ok-dim'
                                        : 'border-[var(--border)] bg-[var(--panel)] text-[var(--text)] hover:border-accent/60 hover:text-accent',
                                    ].join(' ')}
                                  >
                                    {isRestored ? '重新应用清理' : '↶ 恢复原文'}
                                  </button>
                                )}
                                {actions.canUndoSplit && currentFile && (
                                  <button
                                    type="button"
                                    onClick={() => undoSplitsForCueIds(bd.splitParentCueIds)}
                                    className="rounded-md border border-info/50 bg-info/10 px-2.5 py-0.5 text-[0.75rem] font-medium text-info transition-colors hover:bg-info/20"
                                  >
                                    撤销此拆分
                                  </button>
                                )}
                              </div>

                              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                {/* 左侧：原始文本 */}
                                <div className="rounded-md border border-[var(--border-soft)] bg-[var(--panel)] px-3 py-2 font-mono text-[0.8125rem] leading-relaxed text-[var(--text-dim)]">
                                  {bd.originalLines.map((line, i) => (
                                    <div key={i} className="whitespace-pre-wrap break-words">
                                      {line}
                                    </div>
                                  ))}
                                </div>

                                {/* 右侧：处理后文本 */}
                                <div className="rounded-md border border-[var(--border-soft)] bg-[var(--panel)] px-3 py-2 font-mono text-[0.8125rem] leading-relaxed">
                                  {isSplit ? (
                                    <div className="space-y-2">
                                      {bd.cleanedCues.map((c, idx) => (
                                        <div
                                          key={c.cueId}
                                          className="rounded border border-[var(--border)] bg-[var(--elevated)]/60 px-2.5 py-1.5"
                                        >
                                          <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-[0.75rem] text-info">
                                            <span>第 {idx + 1} 段</span>
                                            <span className="text-[var(--text-faint)]">
                                              · 共 {splitCount} 段
                                            </span>
                                            <span className="font-mono text-[var(--text-faint)]">
                                              {c.timestamp}
                                            </span>
                                            <span>
                                              {c.lines.join('\n').includes(effectiveMarker)
                                                ? '· ♪ 歌词'
                                                : '· 对白'}
                                            </span>
                                            {bd.splitParentCueIds.length > 0 &&
                                              appliedManualCueIds.has(c.cueId) && (
                                                <span className="rounded bg-accent-dim px-1.5 py-0.5 font-sans font-semibold text-accent">
                                                  手改
                                                </span>
                                              )}
                                          </div>
                                          <div className="whitespace-pre-wrap break-words text-[var(--text)]">
                                            {c.lines.join('\n')}
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  ) : isRestored ? (
                                    <div className="text-ok-soft">
                                      {bd.originalLines.map((line, i) => (
                                        <div key={i} className="whitespace-pre-wrap break-words">
                                          {line}
                                        </div>
                                      ))}
                                    </div>
                                  ) : bd.cleanedCues.length === 0 ? (
                                    <div className="italic text-danger">
                                      （整块已删除，导出时将不包含该条；可点击右上角「恢复原文」撤回）
                                    </div>
                                  ) : (
                                    <div className="space-y-2">
                                      {bd.cleanedCues.map((c, idx) => (
                                        <div
                                          key={c.cueId}
                                          className={
                                            bd.cleanedCues.length > 1
                                              ? 'rounded border border-[var(--border)] bg-[var(--elevated)]/60 px-2.5 py-1.5'
                                              : ''
                                          }
                                        >
                                          {bd.cleanedCues.length > 1 && (
                                            <div className="mb-0.5 text-[0.75rem] text-info">
                                              拆分块 {idx + 1}
                                              {c.lines.join('\n').includes(effectiveMarker)
                                                ? ' · ♪ 歌词'
                                                : ' · 对白'}
                                            </div>
                                          )}
                                          <div className="whitespace-pre-wrap break-words text-[var(--text)]">
                                            {c.lines.join('\n')}
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {/* 视图 2：逐行变更日志（支持按删除/修改/拆分/合并筛选） */}
                {inspectTab === 'diff' && (
                  <>
                    {filteredDiffs.length === 0 ? (
                      <div className="flex h-full items-center justify-center text-[0.875rem] text-[var(--text-dim)]">
                        当前筛选条件下无变更日志。
                      </div>
                    ) : (
                      <div className="space-y-2.5 font-mono text-[0.8125rem]">
                        {filteredDiffs.map((change, idx) => {
                          const badge =
                            change.kind === 'delete'
                              ? { text: '删除', cls: 'bg-danger/20 text-danger' }
                              : change.kind === 'split'
                                ? { text: '拆分', cls: 'bg-info/20 text-info' }
                                : change.kind === 'merge'
                                  ? { text: '合并', cls: 'bg-ok/20 text-ok-soft' }
                                  : { text: '修改', cls: 'bg-accent-dim text-accent' };
                          return (
                            <div
                              key={`${change.lineNum}-${idx}`}
                              className="rounded-lg border border-[var(--border-soft)] border-l-3 border-l-accent/80 bg-[var(--elevated)] px-3.5 py-2.5"
                            >
                              <div className="mb-1 flex items-center gap-2 font-sans text-[0.75rem]">
                                <span className={`rounded px-1.5 py-0.5 font-semibold ${badge.cls}`}>
                                  {badge.text}
                                </span>
                                <span className="font-mono font-semibold text-[var(--text-dim)]">
                                  原文件第 {change.lineNum} 行
                                </span>
                              </div>
                              <div className="text-danger line-through">
                                - {change.original.trim()}
                              </div>
                              <div className="mt-0.5 text-ok-soft">
                                + {change.processed.trim()}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {/* 视图 3：最终输出预览 */}
                {inspectTab === 'output' &&
                  (outputSubView === 'cues' ? (
                    <div className="space-y-2">
                      <div className="flex items-start gap-2 rounded-lg border border-[var(--border-soft)] bg-[var(--elevated)]/45 px-3 py-2 text-[0.75rem] leading-relaxed text-[var(--text-dim)]">
                        <span aria-hidden="true" className="text-accent">
                          ✎
                        </span>
                        <span>双击任意字幕卡片可原地编辑文本与开始 / 结束时间轴</span>
                      </div>
                      {currentResult.finalCues.map((cue) => {
                        const isLyric = cue.lines.join('\n').includes(effectiveMarker);
                        const hasManual = appliedManualCueIds.has(cue.cueId);
                        const isEditing = editingCueId === cue.cueId && editDraft?.cueId === cue.cueId;
                        const isFlashing = flashCueId === cue.cueId;
                        const isSplitChild = Boolean(cue.splitGroupId);
                        const splitPartCount = Math.max(1, cue.splitPartCount ?? 1);
                        const splitLetters = isSplitChild
                          ? Array.from({ length: splitPartCount }, (_, i) => splitPartLetter(i))
                          : [];
                        return (
                          <div
                            key={cue.cueId}
                            data-cue-id={cue.cueId}
                            onDoubleClick={() => {
                              if (!isEditing && !isSplitChild) beginCueEdit(cue.cueId);
                            }}
                            className={[
                              'flex items-start gap-3 rounded-lg border px-3.5 py-2.5 transition-shadow',
                              isLyric
                                ? 'border-ok-soft/35 bg-ok-dim/30'
                                : 'border-[var(--border-soft)] bg-[var(--elevated)]',
                              hasManual ? 'border-accent/45' : '',
                              isFlashing
                                ? 'ring-2 ring-accent ring-offset-2 ring-offset-[var(--panel)]'
                                : '',
                            ].join(' ')}
                          >
                            <div className="w-11 shrink-0 text-right font-mono text-[0.875rem] font-semibold text-[var(--text-dim)]">
                              #{cue.index}
                            </div>
                            <div className="min-w-0 flex-1">
                              {isEditing && editDraft ? (
                                <div className="space-y-1.5">
                                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[0.75rem]">
                                    <input
                                      type="text"
                                      value={editDraft.start}
                                      aria-label="开始时间"
                                      aria-invalid={editTimeError ? 'true' : undefined}
                                      aria-describedby={editTimeError ? 'cue-edit-time-error' : undefined}
                                      placeholder="HH:MM:SS,mmm"
                                      onChange={(e) =>
                                        setEditDraft((prev) =>
                                          prev ? { ...prev, start: e.target.value } : prev,
                                        )
                                      }
                                      className={[
                                        'w-[8.5rem] rounded border bg-[var(--panel)] px-2 py-1 text-[var(--text)] ',
                                        editTimeError
                                          ? 'border-danger'
                                          : 'border-[var(--border)] focus:border-accent',
                                      ].join(' ')}
                                    />
                                    <span className="text-[var(--text-faint)]">--&gt;</span>
                                    <input
                                      type="text"
                                      value={editDraft.end}
                                      aria-label="结束时间"
                                      aria-invalid={editTimeError ? 'true' : undefined}
                                      aria-describedby={editTimeError ? 'cue-edit-time-error' : undefined}
                                      placeholder="HH:MM:SS,mmm"
                                      onChange={(e) =>
                                        setEditDraft((prev) =>
                                          prev ? { ...prev, end: e.target.value } : prev,
                                        )
                                      }
                                      className={[
                                        'w-[8.5rem] rounded border bg-[var(--panel)] px-2 py-1 text-[var(--text)] ',
                                        editTimeError
                                          ? 'border-danger'
                                          : 'border-[var(--border)] focus:border-accent',
                                      ].join(' ')}
                                    />
                                    <span className="font-sans text-[0.7rem] text-[var(--text-faint)]">
                                      格式 HH:MM:SS,mmm
                                    </span>
                                  </div>
                                  {editTimeError && (
                                    <div
                                      id="cue-edit-time-error"
                                      className="text-[0.75rem] text-danger-soft"
                                    >
                                      {editTimeError}
                                    </div>
                                  )}
                                  <textarea
                                    autoFocus
                                    rows={Math.max(2, editDraft.text.split(/\r?\n/).length + 1)}
                                    value={editDraft.text}
                                    aria-label={`编辑第 ${cue.index} 条字幕文本`}
                                    onChange={(e) =>
                                      setEditDraft((prev) =>
                                        prev ? { ...prev, text: e.target.value } : prev,
                                      )
                                    }
                                    onClick={(e) =>
                                      setEditCursorOffset(e.currentTarget.selectionStart ?? 0)
                                    }
                                    onKeyUp={(e) =>
                                      setEditCursorOffset(e.currentTarget.selectionStart ?? 0)
                                    }
                                    onSelect={(e) =>
                                      setEditCursorOffset(e.currentTarget.selectionStart ?? 0)
                                    }
                                    onKeyDown={(e) => {
                                      if (
                                        (e.ctrlKey || e.metaKey) &&
                                        e.shiftKey &&
                                        e.key === 'Enter'
                                      ) {
                                        e.preventDefault();
                                        setSplitInlineCueId(cue.cueId);
                                      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                        e.preventDefault();
                                        saveCueEdit();
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        if (splitInlineCueId === cue.cueId) {
                                          setSplitInlineCueId(null);
                                        } else {
                                          cancelCueEdit();
                                        }
                                      }
                                    }}
                                    className="w-full resize-y rounded border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1.5 font-mono text-[0.875rem] leading-relaxed text-[var(--text)] focus:border-accent "
                                  />
                                  {!editTextValid && (
                                    <div className="text-[0.75rem] text-danger-soft">
                                      字幕文本不能为空
                                    </div>
                                  )}
                                  {splitInlineCueId === cue.cueId && editDraft && (
                                    <SplitCueInline
                                      start={editDraft.start}
                                      end={editDraft.end}
                                      draftText={editDraft.text}
                                      cursorOffset={editCursorOffset}
                                      onConfirmSplit={handleInlineSplitConfirm}
                                      onCancel={() => setSplitInlineCueId(null)}
                                    />
                                  )}
                                  <div className="flex flex-wrap items-center gap-2">
                                    <button
                                      type="button"
                                      disabled={Boolean(editTimeError) || !editTextValid}
                                      onClick={saveCueEdit}
                                      className="rounded-md bg-accent px-3 py-0.5 text-[0.75rem] font-semibold text-accent-ink disabled:cursor-not-allowed disabled:opacity-45"
                                    >
                                      保存
                                    </button>
                                    <button
                                      type="button"
                                      onClick={cancelCueEdit}
                                      className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-3 py-0.5 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)]"
                                    >
                                      取消
                                    </button>
                                    <span className="text-[0.7rem] text-[var(--text-faint)]">
                                      Ctrl/⌘+Enter 保存 · Ctrl/⌘+Shift+Enter 拆分 · Esc 关闭
                                    </span>
                                    <button
                                      type="button"
                                      aria-expanded={splitInlineCueId === cue.cueId}
                                      onClick={() =>
                                        setSplitInlineCueId((current) =>
                                          current === cue.cueId ? null : cue.cueId,
                                        )
                                      }
                                      className="ml-auto h-7 rounded-md border border-info/45 bg-info-dim/60 px-2.5 text-[0.75rem] text-info-soft hover:bg-info-dim"
                                    >
                                      ✂ 拆分…
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <>
                                  <div className="mb-1 flex flex-wrap items-center gap-2 font-mono text-[0.75rem] text-[var(--text-dim)]">
                                    <span>{cue.timestamp}</span>
                                    {isLyric && (
                                      <span className="rounded bg-ok-soft/20 px-2 py-0.5 font-sans font-semibold text-ok-soft">
                                        ♪ 歌词
                                      </span>
                                    )}
                                    {isSplitChild && (
                                      <span
                                        className="rounded border border-info/40 bg-info-dim px-2 py-0.5 font-sans font-semibold text-info-soft"
                                        title={`第 ${(cue.splitPartIndex ?? 0) + 1} / ${splitPartCount} 段`}
                                      >
                                        拆分{' '}
                                        {splitLetters.map((letter, letterIndex) => (
                                          <span
                                            key={letterIndex}
                                            className={
                                              letterIndex === (cue.splitPartIndex ?? 0)
                                                ? 'text-[var(--text)] underline'
                                                : undefined
                                            }
                                          >
                                            {letter}
                                            {letterIndex < splitLetters.length - 1 ? '/' : ''}
                                          </span>
                                        ))}
                                      </span>
                                    )}
                                    {hasManual && (
                                      <span className="rounded bg-accent-dim px-2 py-0.5 font-sans font-semibold text-accent">
                                        手改
                                      </span>
                                    )}
                                    <div className="ml-auto flex items-center gap-1.5 font-sans">
                                      {isSplitChild && cue.splitGroupId && (
                                        <button
                                          type="button"
                                          onClick={() => mergeSplitGroup(cue.splitGroupId!)}
                                          className="rounded border border-info/45 bg-info-dim/60 px-2 py-0.5 text-[0.7rem] text-info-soft hover:bg-info-dim"
                                        >
                                          ↶ 合并回原条
                                        </button>
                                      )}
                                      {hasManual && (
                                        <button
                                          type="button"
                                          onClick={() => restoreCueManual(cue.cueId)}
                                          className="rounded border border-accent/35 bg-accent-dim/35 px-2 py-0.5 text-[0.7rem] text-accent hover:bg-accent-dim/65"
                                        >
                                          ↶ 恢复原样
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        aria-label={`编辑第 ${cue.index} 条字幕`}
                                        disabled={isSplitChild}
                                        title={
                                          isSplitChild
                                            ? '请先点击「合并回原条」后再编辑'
                                            : undefined
                                        }
                                        onClick={() => beginCueEdit(cue.cueId)}
                                        className="rounded border border-[var(--border)] bg-[var(--panel)] px-2 py-0.5 text-[0.7rem] text-[var(--text-dim)] hover:border-accent/60 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-[var(--border)] disabled:hover:text-[var(--text-dim)]"
                                      >
                                        编辑
                                      </button>
                                      {!isSplitChild && (
                                        <button
                                          type="button"
                                          title="展开单条拆分面板"
                                          onClick={() =>
                                            beginCueEdit(cue.cueId, { openSplit: true })
                                          }
                                          className="rounded border border-info/40 bg-info-dim/45 px-2 py-0.5 text-[0.7rem] text-info-soft hover:bg-info-dim/75"
                                        >
                                          拆分…
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                  <div className="whitespace-pre-wrap text-[0.9375rem] leading-relaxed text-[var(--text)]">
                                    {cue.lines.join('\n')}
                                  </div>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <textarea
                      readOnly
                      value={currentResult.finalText}
                      className="h-full w-full resize-none bg-transparent font-mono text-[0.8125rem] leading-relaxed text-[var(--text)] "
                    />
                  ))}
              </div>
            </div>
          )}
        </div>

      </main>

      {isDragging && !hasOpenModal && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-bg/75 p-6 backdrop-blur-[1px]">
          <div className="rounded-2xl border-2 border-dashed border-accent/70 bg-panel/95 px-8 py-6 text-center shadow-[var(--shadow-modal)]">
            <div className="text-[1.125rem] font-semibold text-accent">松开即可导入 .srt</div>
            <p className="mt-1.5 text-[0.8125rem] text-fg-dim">
              支持一次拖入多个文件 · 自动识别 UTF-8 / BOM / GBK
            </p>
          </div>
        </div>
      )}

      {/* 弹窗：管理感叹词 */}
      {interjectionsModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4">
          <div className="w-full max-w-md rounded-xl border border-[var(--border)] bg-[var(--panel)] p-5 shadow-[var(--shadow-modal)]">
            <h3 className="text-[1rem] font-semibold text-[var(--text)]">管理感叹词列表</h3>
            <p className="mt-1 text-[0.8125rem] text-[var(--text-dim)]">
              每行一个，不区分大小写，保存在当前浏览器中。
            </p>
            <textarea
              value={interjectionsDraft}
              onChange={(e) => setInterjectionsDraft(e.target.value)}
              className="mt-3 h-56 w-full rounded-lg border border-[var(--border)] bg-[var(--elevated)] p-3 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
            />
            <div className="mt-4 flex items-center justify-between">
              <button
                type="button"
                onClick={() => setInterjectionsDraft(DEFAULT_INTERJECTIONS.join('\n'))}
                className="rounded-md border border-[var(--border)] px-3 py-1.5 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)]"
              >
                恢复默认
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setInterjectionsModalOpen(false)}
                  className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3.5 py-1.5 text-[0.875rem] text-[var(--text)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={saveInterjections}
                  className="rounded-md bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink"
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗：管理自定义符号 */}
      {symbolsModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4">
          <div className="w-full max-w-md rounded-xl border border-[var(--border)] bg-[var(--panel)] p-5 shadow-[var(--shadow-modal)]">
            <h3 className="text-[1rem] font-semibold text-[var(--text)]">管理自定义符号列表</h3>
            <p className="mt-1 text-[0.8125rem] text-[var(--text-dim)]">
              每行一个符号或符号组合。撇号已内置英文缩写保护，不误删 You&apos;re / don&apos;t。
            </p>
            <p className="mt-1 text-[0.75rem] leading-snug text-fg-faint">
              建议保留原句的 <code className="font-mono">, . ? !</code>{' '}
              等句子标点给第 2 步 AI 翻译判断疑问与反问语气（双语中文字幕在第 2 步会自动去标点）。
            </p>
            <textarea
              value={symbolsDraft}
              onChange={(e) => setSymbolsDraft(e.target.value)}
              className="mt-3 h-48 w-full rounded-lg border border-[var(--border)] bg-[var(--elevated)] p-3 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
            />
            <div className="mt-4 flex items-center justify-between">
              <button
                type="button"
                onClick={() => setSymbolsDraft(DEFAULT_SYMBOLS.join('\n'))}
                className="rounded-md border border-[var(--border)] px-3 py-1.5 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)]"
              >
                恢复默认
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSymbolsModalOpen(false)}
                  className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3.5 py-1.5 text-[0.875rem] text-[var(--text)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={saveSymbols}
                  className="rounded-md bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink"
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗：手动粘贴 SRT */}
      {pasteModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4">
          <div className="w-full max-w-lg rounded-xl border border-[var(--border)] bg-[var(--panel)] p-5 shadow-[var(--shadow-modal)]">
            <h3 className="text-[1rem] font-semibold text-[var(--text)]">手动粘贴 SRT 内容</h3>
            <div className="mt-3">
              <label className="mb-1 block text-[0.8125rem] text-[var(--text-dim)]">
                虚拟文件名
              </label>
              <input
                type="text"
                value={pasteName}
                onChange={(e) => setPasteName(e.target.value)}
                className="w-full rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3 py-1.5 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
              />
            </div>
            <div className="mt-3">
              <label className="mb-1 block text-[0.8125rem] text-[var(--text-dim)]">
                SRT 文本
              </label>
              <textarea
                value={pasteContent}
                onChange={(e) => setPasteContent(e.target.value)}
                placeholder="1&#10;00:00:01,000 --> 00:00:04,000&#10;[door opens] JOHN: Hello!"
                className="h-56 w-full rounded-lg border border-[var(--border)] bg-[var(--elevated)] p-3 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
              />
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPasteModalOpen(false)}
                className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-3.5 py-1.5 text-[0.875rem] text-[var(--text)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handlePasteConfirm}
                className="rounded-md bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink"
              >
                导入到工作台
              </button>
            </div>
          </div>
        </div>
      )}

      {currentFile && currentResult && (
        <AiReviewModal
          key={`ai-review-${currentFile.id}`}
          open={aiReviewModalOpen}
          fileName={currentFile.name}
          cues={currentResult.reviewInputCues}
          existingOverrideCount={currentResult.aiReviewAppliedCount}
          onClose={() => setAiReviewModalOpen(false)}
          onApplyOverrides={(newOverrides, count) => {
            const fileId = currentFile.id;
            setAiOverridesByFileId((prev) => ({
              ...prev,
              [fileId]: {
                ...(prev[fileId] ?? {}),
                ...newOverrides,
              },
            }));
            // 新 AI 文本必须优先于旧的手动文本：剥离命中 cue 的手改 lines（保留 timestamp）
            setManualOverridesByFileId((prev) => {
              const fileMap = prev[fileId];
              if (!fileMap) return prev;
              const nextMap = stripManualOverrideLines(fileMap, Object.keys(newOverrides));
              if (nextMap === fileMap) return prev;
              return { ...prev, [fileId]: nextMap };
            });
            pushToast(`已应用 ${count} 项 AI 审阅修改（绑定不可变 cueId，切换歌词后置不失效）`, 'ok');
          }}
          onClearOverrides={() => {
            setAiOverridesByFileId((prev) => {
              const copy = { ...prev };
              delete copy[currentFile.id];
              return copy;
            });
            pushToast('已清除当前文件的 AI 审阅修改', 'info');
          }}
        />
      )}

      {replaceModalOpen && currentFile && currentResult && (
        <ReplaceModal
          key={`replace-${currentFile.id}`}
          open={replaceModalOpen}
          fileName={currentFile.name}
          cues={currentResult.replaceInputCues}
          onClose={() => setReplaceModalOpen(false)}
          onApply={applyReplaceEdits}
        />
      )}

      {casingModalOpen && currentFile && currentResult && (
        <ChangeCasingModal
          key={`casing-${currentFile.id}`}
          fileName={currentFile.name}
          cues={currentResult.replaceInputCues}
          onClose={() => setCasingModalOpen(false)}
          onApply={applyCasingEdits}
        />
      )}

      {currentFile && currentResult && (
        <SplitModal
          key={`split-${currentFile.id}`}
          open={splitModalOpen}
          fileName={currentFile.name}
          cues={currentResult.reviewInputCues}
          existingSplits={splitsByFileId[currentFile.id] ?? {}}
          lyricReorderEnabled={lyricReorderEnabled}
          onApply={applyBatchSplits}
          onUndoSplit={undoSplitForCue}
          onClose={() => setSplitModalOpen(false)}
        />
      )}

      {currentFile && currentResult && (
        <ErrorListModal
          key={`errors-${currentFile.id}`}
          open={errorModalOpen}
          fileName={currentFile.name}
          cues={currentResult.finalCues}
          onClose={() => setErrorModalOpen(false)}
          onGoToCue={handleGoToCue}
        />
      )}

      {splitToast && (
        <div className="pointer-events-none fixed bottom-5 left-5 z-[60] max-w-[min(92vw,28rem)]">
          <div className="pointer-events-auto flex items-center gap-3 rounded-lg border border-info/55 bg-[var(--elevated-2)] px-4 py-2.5 text-[0.875rem] text-[var(--text)] shadow-[var(--shadow-modal)]">
            <span className="min-w-0">{splitToast.message}</span>
            <button
              type="button"
              onClick={() => {
                undoSplitChangeForFile(splitToast.fileId);
                setSplitToast(null);
              }}
              className="shrink-0 rounded-md border border-info/50 bg-info-dim px-2.5 py-0.5 text-[0.75rem] font-medium text-info-soft hover:bg-info-dim/70"
            >
              撤销
            </button>
            <button
              type="button"
              aria-label="关闭拆分提示"
              onClick={() => setSplitToast(null)}
              className="shrink-0 rounded px-1 text-[1rem] text-[var(--text-dim)] hover:text-[var(--text)]"
            >
              ×
            </button>
          </div>
        </div>
      )}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
