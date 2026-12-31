'use client';

import JSZip from 'jszip';
import { useNavigate } from 'react-router-dom';
import { CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePipelineUi } from '@/components/PipelineUiContext';
import { ToastContainer, useToast } from '@/components/Toast';
import { CONFIG_IMPORTED_EVENT } from '@/lib/configExportImport';
import { decodeSubtitleBytes, DetectedSubtitleEncoding } from '@/lib/encoding';
import { createId } from '@/lib/id';
import { refreshAppPresetsFromBackend } from '@/lib/llm/desktopVaultBridge';
import {
  getEffectiveCustomFontDirs,
  openCustomFontsDir,
  pickCustomFontsDir,
  resetCustomFontsDir,
  setCustomFontsDir,
  trimRustWhitespace,
  type AppInfo,
} from '@/lib/tauri';
import { useAppInfo } from '@/lib/useAppInfo';
import {
  acknowledgeRelayFiles,
  ensurePipelineStoreHydrated,
  getStagedFiles,
  stageFilesForStep,
  usePipelineStore,
} from '@/modules/pipeline/store';
import { createPipelineFile, normalizeBaseName } from '@/modules/pipeline/types';
import { useVideoPreviewStore } from '@/modules/video-preview/store';
import { useVideoPlayback } from '@/modules/video-preview/useVideoPlayback';
import { VideoPlayerBar } from '@/modules/video-preview/VideoPlayerBar';
import type { ServerFontItem } from '@/lib/serverFonts';
import {
  AssCue,
  exportAssFile,
  isLyricCue,
  msToClock,
  parseSRT,
  splitCue,
  stripTagsPlain,
} from './assEngine';
import {
  ASS_PRESETS,
  ASS_PRESETS_SYNCED_EVENT,
  AssConversionConfig,
  AssLineStyle,
  AssLyricConfig,
  AssPresetId,
  AssSettingsSnapshot,
  AssStyleConfig,
  BUILTIN_ASS_PRESET_IDS,
  BUILTIN_ASS_PRESET_LABELS,
  CustomAssPreset,
  applyLyricHint,
  createDefaultAssConfig,
  generateCustomPresetId,
  getRecommendedFontHint,
  isBuiltinAssPresetId,
  loadAssSettingsSnapshot,
  sanitizeScaleX,
  saveAssSettingsSnapshot,
  validateCustomPresetName,
} from './presets';
import {
  clearServerFontCatalogCache,
  ensureServerFontLoadedWithResult,
  fetchServerFonts,
  getServerFontCatalogGeneration,
  refreshServerFonts,
  subscribeServerFontCatalogInvalidation,
  type ServerFontCatalogResponse,
} from './fontLoader';
import {
  checkPlayResAspectMatch,
  clampSourceDimension,
  computeFontMetrics,
  computePreviewLayout,
  computePreviewScale,
  computeSubtitleCoordHud,
  computeSubtitleVerticalSpacing,
  DEFAULT_PREVIEW_PREFERENCE,
  formatAspectLabel,
  getPreviewDevice,
  getSafeAreaInsets,
  loadPreviewPreference,
  PREVIEW_DEVICES,
  PreviewDeviceId,
  PreviewFit,
  PreviewPreference,
  resolveClipWarningHint,
  resolveEffectiveCanvas,
  resolveSafeArea,
  resolveSourceDimensions,
  savePreviewPreference,
  scaleBorderAndShadow,
  SOURCE_MAX_HEIGHT,
  SOURCE_MAX_WIDTH,
  SOURCE_MIN_HEIGHT,
  SOURCE_MIN_WIDTH,
  SOURCE_PRESETS,
  SourcePresetId,
  SubtitleCanvasMode,
  supportsFitToggle,
} from './previewDevices';

interface ImportedAssFile {
  id: string;
  name: string;
  encoding: DetectedSubtitleEncoding;
  cues: AssCue[];
  error: string | null;
}

const DEMO_BILINGUAL_SRT = `1
00:00:05,000 --> 00:00:09,000
你好，欢迎来到字幕工坊双语样式工作台。
Hello, welcome to the bilingual ASS style workbench.

2
00:00:11,000 --> 00:00:15,500
你可以实时预览双语字幕与歌词样式效果。
You can preview bilingual styles and lyric styles in real time.

3
00:00:17,000 --> 00:00:20,500
Untranslated single English line auto-uses foreign style

4
00:00:01,000 --> 00:00:04,500
♪ 星河璀璨，梦想启航 ♪
♪ Beneath the stars, our journey starts ♪

5
00:00:22,000 --> 00:00:26,000
♪ Only foreign lyric line in Lyric style ♪
`;

const PREVIEW_FIT_OPTIONS: ReadonlyArray<{ id: PreviewFit; label: string }> = [
  { id: 'contain', label: '适应（黑边）' },
  { id: 'cover', label: '铺满（裁切）' },
];

const CANVAS_MODE_OPTIONS: ReadonlyArray<{ id: SubtitleCanvasMode; label: string; title: string }> = [
  { id: 'picture', label: '画面内', title: '字幕只在片源画面内排版（默认）' },
  {
    id: 'letterbox',
    label: '含黑边画布',
    title: '以整块设备屏幕（含黑边）为字幕画布，适用于烘焙黑边或后续 PGS 烧录',
  },
];

/** MarginV 的推荐上限：随 PlayRes 高度动态放开，且至少支持到 300。 */
function resolveMarginVSliderMax(resY: number): number {
  return Math.max(300, Math.round((Number.isFinite(resY) ? resY : 0) * 0.45));
}

function resolveMarginVInputMax(resY: number): number {
  return Math.max(300, Math.round((Number.isFinite(resY) ? resY : 0) * 0.8));
}

/** 左右边距上限：至少支持到 300，同时不限制大画幅的更高取值。 */
function resolveHorizontalMarginMax(resX: number): number {
  return Math.max(300, Math.round(Number.isFinite(resX) ? resX : 0));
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
 * 预览行内样式。
 * `outlineScale` 用于按真实视频像素修正描边/阴影（导出为 ScaledBorderAndShadow: no），
 * 默认 1 时保持旧行为。
 */
export function buildPreviewLineStyle(
  sub: AssLineStyle,
  resY: number,
  mockH: number,
  outlineScale = 1,
  align = 2,
): CSSProperties {
  const effectiveH = mockH > 0 ? mockH : resY;
  const scalePx = Math.max(10, (sub.fontSize / resY) * effectiveH);
  const { outlineWidth: ow, shadow: sh } = scaleBorderAndShadow(
    sub.outlineWidth,
    sub.shadow,
    outlineScale,
  );
  const scaleX = sanitizeScaleX(sub.scaleX) / 100;
  const transformOrigin = [1, 4, 7].includes(align)
    ? 'left center'
    : [3, 6, 9].includes(align)
      ? 'right center'
      : 'center center';
  const oc = sub.outlineColor;
  return {
    fontFamily: `"${sub.font}", sans-serif`,
    fontSize: `${scalePx}px`,
    fontWeight: sub.bold ? 700 : 400,
    fontStyle: sub.italic ? 'italic' : 'normal',
    // 内置字体均为单字重：允许浏览器合成粗体/斜体，保证预览与导出样式一致。
    fontSynthesis: 'weight style',
    transform: `scaleX(${scaleX})`,
    transformOrigin,
    // 字幕颜色来自 ASS 配置，禁止被 UI 主题覆盖。
    color: sub.color,
    textShadow: [
      `-${ow}px -${ow}px 0 ${oc}`,
      `${ow}px -${ow}px 0 ${oc}`,
      `-${ow}px ${ow}px 0 ${oc}`,
      `${ow}px ${ow}px 0 ${oc}`,
      `0 ${ow}px 0 ${oc}`,
      `0 -${ow}px 0 ${oc}`,
      `${ow}px 0 0 ${oc}`,
      `-${ow}px 0 0 ${oc}`,
      `0 ${sh}px ${sh * 1.5}px rgba(0,0,0,0.7)`,
    ].join(', '),
  };
}

function ColorPickerField({
  label,
  value,
  onChange,
  onInvalid,
}: {
  label: string;
  value: string;
  onChange: (hex: string) => void;
  onInvalid: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const displayValue = draft ?? value.toUpperCase();

  return (
    <div className="min-w-0 flex-1">
      <label className="mb-1 block text-[0.75rem] text-fg-dim">{label}</label>
      <div className="flex items-center gap-1.5">
        <input
          type="color"
          aria-label={`${label}（取色器）`}
          value={value}
          onChange={(e) => {
            setDraft(null);
            onChange(e.target.value.toUpperCase());
          }}
          className="h-7 w-8 shrink-0 cursor-pointer rounded-md border border-line bg-panel"
        />
        <input
          type="text"
          aria-label={`${label}（#RRGGBB）`}
          value={displayValue}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            if (draft === null) return;
            let v = draft.trim();
            if (!v.startsWith('#')) v = `#${v}`;
            if (/^#[0-9a-fA-F]{6}$/.test(v)) {
              onChange(v.toUpperCase());
            } else {
              onInvalid();
            }
            setDraft(null);
          }}
          className="w-full min-w-0 rounded-md border border-line bg-panel px-2 py-1 font-mono text-[0.8125rem] text-fg focus:border-accent"
        />
      </div>
    </div>
  );
}

export function ServerFontOptions({ fonts }: { fonts: ServerFontItem[] }) {
  return (
    <>
      {fonts.map((font) => (
        <option key={`${font.source}:${font.file}`} value={font.family}>
          {font.label}
          {font.label.trim() === font.family ? '' : ` — ${font.family}`}（
          {font.format.toUpperCase()}）
        </option>
      ))}
    </>
  );
}

export type ServerFontEditorLang = 'zh' | 'other';

export interface ServerFontEditorGroup {
  key: string;
  label: string;
  fonts: ServerFontItem[];
}

/** 按当前编辑行语言优先排序字体分组：首选语言在前，且仅返回非空分组。 */
export function groupServerFontsForEditor(
  serverFonts: readonly ServerFontItem[],
  preferredLang: ServerFontEditorLang,
): ServerFontEditorGroup[] {
  const specs: Array<{
    source: ServerFontItem['source'];
    langGroup: ServerFontItem['langGroup'];
    label: string;
  }> =
    preferredLang === 'zh'
      ? [
          { source: 'custom', langGroup: 'zh', label: '自定义 · 中文字体' },
          { source: 'builtin', langGroup: 'zh', label: '内置 · 中文字体' },
          { source: 'custom', langGroup: 'other', label: '自定义 · 外语字体' },
          { source: 'builtin', langGroup: 'other', label: '内置 · 外语字体' },
        ]
      : [
          { source: 'custom', langGroup: 'other', label: '自定义 · 外语字体' },
          { source: 'builtin', langGroup: 'other', label: '内置 · 外语字体' },
          { source: 'custom', langGroup: 'zh', label: '自定义 · 中文字体' },
          { source: 'builtin', langGroup: 'zh', label: '内置 · 中文字体' },
        ];
  const buckets = new Map<string, ServerFontItem[]>();
  for (const font of serverFonts) {
    const langGroup = font.langGroup === 'zh' ? 'zh' : 'other';
    const key = `${font.source}:${langGroup}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(font);
    } else {
      buckets.set(key, [font]);
    }
  }
  return specs
    .map((spec) => ({
      key: `${spec.source}:${spec.langGroup}`,
      label: spec.label,
      fonts: buckets.get(`${spec.source}:${spec.langGroup}`) ?? [],
    }))
    .filter((group) => group.fonts.length > 0);
}

/**
 * 解析 ScaleX 数值输入框失焦提交值。
 * 文本未变化（含未编辑直接失焦）或解析后与当前值一致时返回 null，避免覆盖已导入的 20..300 合法值。
 */
export function resolveScaleXNumberInputCommit(
  raw: string,
  currentScaleX: number,
): number | null {
  const text = raw.trim();
  if (text === '') return null;
  const current = sanitizeScaleX(currentScaleX);
  if (text === String(current)) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return null;
  const next = sanitizeScaleX(parsed);
  return next === current ? null : next;
}

export function LineStyleEditor({
  sub,
  serverFonts,
  customFontDirs,
  preferredLang,
  onUpdate,
  onInvalidColor,
}: {
  sub: AssLineStyle;
  serverFonts: ServerFontItem[];
  customFontDirs: string[];
  preferredLang: ServerFontEditorLang;
  onUpdate: (patch: Partial<AssLineStyle>) => void;
  onInvalidColor: () => void;
}) {
  const fontGroups = useMemo(
    () => groupServerFontsForEditor(serverFonts, preferredLang),
    [serverFonts, preferredLang],
  );
  const hasCustomFonts = useMemo(
    () => serverFonts.some((font) => font.source === 'custom'),
    [serverFonts],
  );
  const hasBuiltinFonts = useMemo(
    () => serverFonts.some((font) => font.source === 'builtin'),
    [serverFonts],
  );
  const serverFamilies = useMemo(
    () => new Set(serverFonts.map((font) => font.family)),
    [serverFonts],
  );

  const [fontSizeDraft, setFontSizeDraft] = useState<string | null>(null);
  const [scaleXDraft, setScaleXDraft] = useState<string | null>(null);
  const storedScaleX = sanitizeScaleX(sub.scaleX);
  const sliderScaleX = Math.min(150, Math.max(50, storedScaleX));
  const scaleXOutOfSliderRange = storedScaleX < 50 || storedScaleX > 150;
  const commitFontSize = (raw: string) => {
    const value = Number(raw);
    if (raw.trim() !== '' && Number.isFinite(value)) {
      const next = Math.min(220, Math.max(10, Math.round(value)));
      onUpdate({ fontSize: next });
    }
    setFontSizeDraft(null);
  };
  const commitScaleX = (raw: string) => {
    const next = resolveScaleXNumberInputCommit(raw, storedScaleX);
    if (next !== null) onUpdate({ scaleX: next });
    setScaleXDraft(null);
  };

  const inServerPool = serverFamilies.has(sub.font);
  const selectValue = inServerPool ? sub.font : sub.font.trim() ? '__orphan__' : '__custom__';
  const selectedServerFont = useMemo(
    () => serverFonts.find((font) => font.family === sub.font) ?? null,
    [serverFonts, sub.font],
  );

  return (
    <div className="space-y-2.5">
      <div>
        <label className="mb-1 block text-[0.75rem] text-fg-dim">
          字体（仅展示服务端字体池）
        </label>
        <div className="grid grid-cols-1 gap-1.5">
          <select
            aria-label="服务器字体"
            value={selectValue}
            onChange={(e) => {
              const value = e.target.value;
              if (value === '__custom__' || value === '__orphan__') return;
              if (value.startsWith('__empty')) return;
              onUpdate({ font: value });
            }}
            className="w-full rounded-md border border-line bg-panel px-2 py-1.5 text-[0.8125rem] text-fg focus:border-accent"
          >
            {fontGroups.map((group) => (
              <optgroup key={group.key} label={group.label}>
                <ServerFontOptions fonts={group.fonts} />
              </optgroup>
            ))}
            {!hasBuiltinFonts && (
              <optgroup
                label={preferredLang === 'zh' ? '内置 · 中文字体' : '内置 · 外语字体'}
              >
                <option disabled value="__empty_builtin__">
                  内置字体为空，请检查内置字体目录
                </option>
              </optgroup>
            )}
            {!hasCustomFonts && (
              <optgroup
                label={preferredLang === 'zh' ? '自定义 · 中文字体' : '自定义 · 外语字体'}
              >
                <option disabled value="__empty_custom__">
                  {customFontDirs.length > 0
                    ? `字体文件夹为空（将 .ttf/.otf/.ttc 放入 ${customFontDirs[0]} 后点击刷新）`
                    : '字体文件夹为空（将 .ttf/.otf/.ttc 放入自定义字体目录后点击刷新）'}
                </option>
              </optgroup>
            )}
            {!inServerPool && sub.font.trim() !== '' && (
              <option value="__orphan__">
                {sub.font}（未在服务端字体池，转 PGS 需回退）
              </option>
            )}
            <option value="__custom__">手动输入…</option>
          </select>
          {selectedServerFont && (
            <p className="text-[0.6875rem] text-fg-faint">
              预览将按需加载服务器字体（
              {selectedServerFont.source === 'custom' ? '自定义' : '内置'} ·{' '}
              {selectedServerFont.format.toUpperCase()}）
            </p>
          )}
          {!inServerPool && sub.font.trim() !== '' && (
            <p className="text-[0.6875rem] leading-relaxed text-accent">
              当前值不在服务端字体池：预览可能回退系统字体，转 PGS 需选择回退字体。
            </p>
          )}
          <input
            type="text"
            aria-label="字体名称"
            value={sub.font}
            onChange={(e) => onUpdate({ font: e.target.value })}
            placeholder="输入字体名"
            className="w-full rounded-md border border-line bg-panel px-2 py-1.5 text-[0.8125rem] text-fg focus:border-accent"
          />
        </div>
      </div>

      <div className="flex gap-1.5">
        <button
          type="button"
          aria-pressed={sub.bold}
          onClick={() => onUpdate({ bold: !sub.bold })}
          className={[
            'flex-1 rounded-md border py-1 text-[0.8125rem] transition-colors',
            sub.bold
              ? 'border-transparent bg-accent font-bold text-accent-ink hover:bg-accent-hover'
              : 'border-line bg-panel text-fg-dim hover:text-fg',
          ].join(' ')}
        >
          <b>B</b> 粗体
        </button>
        <button
          type="button"
          aria-pressed={sub.italic}
          onClick={() => onUpdate({ italic: !sub.italic })}
          className={[
            'flex-1 rounded-md border py-1 text-[0.8125rem] transition-colors',
            sub.italic
              ? 'border-transparent bg-accent font-bold text-accent-ink hover:bg-accent-hover'
              : 'border-line bg-panel text-fg-dim hover:text-fg',
          ].join(' ')}
        >
          <i>I</i> 斜体
        </button>
      </div>

      <div>
        <label className="mb-0.5 block text-[0.75rem] text-fg-dim">字号</label>
        <div className="flex items-center gap-2">
          <input
            type="range"
            aria-label="字号"
            min={10}
            max={220}
            value={Math.min(220, Math.max(10, sub.fontSize))}
            onChange={(e) => {
              setFontSizeDraft(null);
              onUpdate({ fontSize: Number(e.target.value) });
            }}
            className="min-w-0 flex-1"
          />
          <input
            type="number"
            aria-label="字号（精确值）"
            min={10}
            max={220}
            value={fontSizeDraft ?? String(sub.fontSize)}
            onChange={(e) => setFontSizeDraft(e.target.value)}
            onBlur={(e) => commitFontSize(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitFontSize(e.currentTarget.value);
              }
            }}
            className="w-[3.75rem] shrink-0 rounded border border-line bg-panel px-1.5 py-1 text-right font-mono text-[0.8125rem] text-fg"
          />
        </div>
      </div>

      <div>
        <label className="mb-0.5 block text-[0.75rem] text-fg-dim">横向比例（ScaleX）</label>
        <div className="flex items-center gap-2">
          <input
            type="range"
            aria-label="横向比例"
            min={50}
            max={150}
            step={1}
            value={sliderScaleX}
            onChange={(e) => {
              setScaleXDraft(null);
              onUpdate({ scaleX: Number(e.target.value) });
            }}
            className="min-w-0 flex-1"
          />
          <div className="flex shrink-0 items-center gap-0.5">
            <input
              type="number"
              aria-label="横向比例（精确值）"
              min={20}
              max={300}
              step={1}
              value={scaleXDraft ?? String(storedScaleX)}
              onChange={(e) => setScaleXDraft(e.target.value)}
              onBlur={(e) => commitScaleX(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitScaleX(e.currentTarget.value);
                }
              }}
              className="w-[3.25rem] rounded border border-line bg-panel px-1.5 py-1 text-right font-mono text-[0.8125rem] text-fg"
            />
            <span className="font-mono text-[0.75rem] text-fg-dim">%</span>
          </div>
        </div>
        {scaleXOutOfSliderRange && (
          <p className="mt-0.5 text-[0.68rem] text-fg-faint">
            当前 {storedScaleX}% 超出滑块 50–150% 范围，可直接在数值框保留或调整
          </p>
        )}
      </div>

      <div className="flex gap-2">
        <ColorPickerField
          label="字体颜色"
          value={sub.color}
          onChange={(color) => onUpdate({ color })}
          onInvalid={onInvalidColor}
        />
        <ColorPickerField
          label="描边颜色"
          value={sub.outlineColor}
          onChange={(outlineColor) => onUpdate({ outlineColor })}
          onInvalid={onInvalidColor}
        />
      </div>

      <div className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2">
        <div className="min-w-0">
          <label className="mb-0.5 block text-[0.75rem] text-fg-dim">描边粗细</label>
          <div className="flex min-w-0 items-center gap-1.5">
            <input
              type="range"
              aria-label="描边粗细"
              min={0}
              max={8}
              step={0.5}
              value={sub.outlineWidth}
              onChange={(e) => onUpdate({ outlineWidth: Number(e.target.value) })}
              className="min-w-0 flex-1"
            />
            <span className="w-8 shrink-0 text-right font-mono text-[0.8125rem] text-fg">
              {sub.outlineWidth}
            </span>
          </div>
        </div>
        <div className="min-w-0">
          <label className="mb-0.5 block text-[0.75rem] text-fg-dim">阴影深度</label>
          <div className="flex min-w-0 items-center gap-1.5">
            <input
              type="range"
              aria-label="阴影深度"
              min={0}
              max={8}
              step={0.5}
              value={sub.shadow}
              onChange={(e) => onUpdate({ shadow: Number(e.target.value) })}
              className="min-w-0 flex-1"
            />
            <span className="w-8 shrink-0 text-right font-mono text-[0.8125rem] text-fg">
              {sub.shadow}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

interface SegmentedOption<T extends string> {
  id: T;
  label: string;
  sub?: string;
  title?: string;
}

/** 分段单选控件：radiogroup + roving tabindex + 方向键 / Home / End。 */
function SegmentedRadioGroup<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (id: T) => void;
}) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectAt = (index: number) => {
    const option = options[index];
    if (!option) return;
    onChange(option.id);
    buttonRefs.current[index]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="flex flex-wrap items-stretch gap-1 rounded-lg border border-line bg-elevated p-1"
    >
      {options.map((option, index) => {
        const checked = option.id === value;
        return (
          <button
            key={option.id}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            title={option.title ?? option.label}
            onClick={() => onChange(option.id)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault();
                selectAt((index + 1) % options.length);
              } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault();
                selectAt((index - 1 + options.length) % options.length);
              } else if (e.key === 'Home') {
                e.preventDefault();
                selectAt(0);
              } else if (e.key === 'End') {
                e.preventDefault();
                selectAt(options.length - 1);
              }
            }}
            className={[
              'flex min-h-11 min-w-0 flex-col justify-center rounded-md px-2 py-1 text-center transition-colors',
              checked
                ? 'bg-accent-dim font-semibold text-accent'
                : 'text-fg-dim hover:bg-elevated-2 hover:text-fg',
            ].join(' ')}
          >
            <span className="text-[0.8125rem] leading-tight">{option.label}</span>
            {option.sub && (
              <span className="hidden text-[0.6875rem] leading-tight opacity-70 min-[1680px]:block">
                {option.sub}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function AccordionSection({
  title,
  meta,
  open,
  onToggle,
  children,
}: {
  title: string;
  meta?: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="border-b border-line-soft last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 py-2.5 text-left transition-colors hover:bg-elevated"
      >
        <span className="text-[0.875rem] font-semibold text-fg">{title}</span>
        <span className="flex items-center gap-2">
          {meta && <small className="text-[0.75rem] font-normal text-fg-dim">{meta}</small>}
          <span aria-hidden="true" className="text-[0.75rem] text-fg-dim">
            {open ? '▾' : '▸'}
          </span>
        </span>
      </button>
      {open && <div className="pb-3.5">{children}</div>}
    </section>
  );
}

export function resolveAssPresetStyle(
  presetId: string,
  customPresets: readonly CustomAssPreset[],
): AssStyleConfig | null {
  if (isBuiltinAssPresetId(presetId)) {
    return structuredClone(ASS_PRESETS[presetId]);
  }
  const custom = customPresets.find((preset) => preset.id === presetId);
  return custom ? structuredClone(custom.style) : null;
}

export function buildPresetSaveAs(
  rawName: string,
  style: AssStyleConfig,
  customPresets: readonly CustomAssPreset[],
): { error: string } | { preset: CustomAssPreset; customPresets: CustomAssPreset[] } {
  const error = validateCustomPresetName(rawName, customPresets);
  if (error) return { error };
  const name = trimRustWhitespace(rawName);
  const preset: CustomAssPreset = {
    id: generateCustomPresetId(name, customPresets),
    name,
    style: structuredClone(style),
  };
  return { preset, customPresets: [...customPresets, preset] };
}

export const MISSING_PRESET_MESSAGE = '该预设已不存在或已被删除';

export function buildPresetRename(
  customPresets: readonly CustomAssPreset[],
  presetId: string,
  rawName: string,
): { error: string } | { preset: CustomAssPreset; customPresets: CustomAssPreset[] } {
  const target = customPresets.find((preset) => preset.id === presetId);
  if (!target) return { error: MISSING_PRESET_MESSAGE };
  const error = validateCustomPresetName(rawName, customPresets, presetId);
  if (error) return { error };
  const preset: CustomAssPreset = { ...target, name: trimRustWhitespace(rawName) };
  return {
    preset,
    customPresets: customPresets.map((entry) => (entry.id === presetId ? preset : entry)),
  };
}

export function buildPresetStyleUpdate(
  customPresets: readonly CustomAssPreset[],
  presetId: string,
  style: AssStyleConfig,
): CustomAssPreset[] | null {
  if (!customPresets.some((preset) => preset.id === presetId)) return null;
  const cloned = structuredClone(style);
  return customPresets.map((preset) =>
    preset.id === presetId ? { ...preset, style: cloned } : preset,
  );
}

export function buildPresetDelete(
  customPresets: readonly CustomAssPreset[],
  defaultPresetId: string,
  presetId: string,
  currentLyric: AssLyricConfig,
): {
  customPresets: CustomAssPreset[];
  defaultPresetId: string;
  activePreset: AssPresetId;
  config: AssConversionConfig;
} | null {
  if (!customPresets.some((preset) => preset.id === presetId)) return null;
  const nextCustomPresets = customPresets.filter((preset) => preset.id !== presetId);
  const nextDefaultPresetId = defaultPresetId === presetId ? 'default' : defaultPresetId;
  const resolvedStyle = resolveAssPresetStyle(nextDefaultPresetId, nextCustomPresets);
  const style = resolvedStyle ?? structuredClone(ASS_PRESETS.default);
  const activePreset: AssPresetId = resolvedStyle ? nextDefaultPresetId : 'default';
  return {
    customPresets: nextCustomPresets,
    defaultPresetId: activePreset,
    activePreset,
    config: {
      style,
      lyric: applyLyricHint(structuredClone(currentLyric), style),
    },
  };
}

export interface PresetSubmitFailure {
  ok: false;
  error: string;
  missingTarget: boolean;
  latest: AssSettingsSnapshot;
}

export interface PresetSubmitSuccess {
  ok: true;
  snapshot: AssSettingsSnapshot;
  changed: boolean;
  preset?: CustomAssPreset;
}

function cloneLatestSnapshotBase(latest: AssSettingsSnapshot): AssSettingsSnapshot {
  return {
    activePreset: latest.activePreset,
    style: structuredClone(latest.style),
    lyric: structuredClone(latest.lyric),
    customPresets: structuredClone(latest.customPresets ?? []),
    defaultPresetId: latest.defaultPresetId ?? 'default',
    isDraft: latest.isDraft === true,
  };
}

function failPresetSubmit(
  error: string,
  latest: AssSettingsSnapshot,
  missingTarget = false,
): PresetSubmitFailure {
  return { ok: false, error, missingTarget, latest };
}

/** 另存为：始终基于 latest 权威方案目录校验重名，并只追加当前新方案。 */
export function resolveSaveAsPresetSubmit(
  latest: AssSettingsSnapshot,
  rawName: string,
  style: AssStyleConfig,
): PresetSubmitSuccess | PresetSubmitFailure {
  const catalog = latest.customPresets ?? [];
  const result = buildPresetSaveAs(rawName, style, catalog);
  if ('error' in result) return failPresetSubmit(result.error, latest);
  const base = cloneLatestSnapshotBase(latest);
  const snapshot: AssSettingsSnapshot = {
    ...base,
    activePreset: result.preset.id,
    style: structuredClone(style),
    customPresets: result.customPresets,
    isDraft: false,
  };
  return { ok: true, snapshot, changed: true, preset: result.preset };
}

/** 保存当前修改：目标方案若已在 latest 中被删除则中止并回退到最新状态。 */
export function resolveSaveCurrentPresetSubmit(
  latest: AssSettingsSnapshot,
  presetId: string,
  style: AssStyleConfig,
): PresetSubmitSuccess | PresetSubmitFailure {
  const catalog = latest.customPresets ?? [];
  if (!catalog.some((preset) => preset.id === presetId)) {
    return failPresetSubmit(MISSING_PRESET_MESSAGE, latest, true);
  }
  const nextCatalog = buildPresetStyleUpdate(catalog, presetId, style);
  if (!nextCatalog) return failPresetSubmit(MISSING_PRESET_MESSAGE, latest, true);
  const base = cloneLatestSnapshotBase(latest);
  const isActive = base.activePreset === presetId;
  const snapshot: AssSettingsSnapshot = {
    ...base,
    style: isActive ? structuredClone(style) : base.style,
    customPresets: nextCatalog,
    isDraft: isActive ? false : base.isDraft,
  };
  return { ok: true, snapshot, changed: true };
}

/** 重命名：基于 latest 目录校验存在性与重名冲突，不复活已删除方案。 */
export function resolveRenamePresetSubmit(
  latest: AssSettingsSnapshot,
  presetId: string,
  rawName: string,
): PresetSubmitSuccess | PresetSubmitFailure {
  const catalog = latest.customPresets ?? [];
  if (!catalog.some((preset) => preset.id === presetId)) {
    return failPresetSubmit(MISSING_PRESET_MESSAGE, latest, true);
  }
  const result = buildPresetRename(catalog, presetId, rawName);
  if ('error' in result) return failPresetSubmit(result.error, latest);
  const snapshot: AssSettingsSnapshot = {
    ...cloneLatestSnapshotBase(latest),
    customPresets: result.customPresets,
  };
  return { ok: true, snapshot, changed: true, preset: result.preset };
}

/** 删除：基于 latest 目录与默认预设执行单次删除及默认回退。 */
export function resolveDeletePresetSubmit(
  latest: AssSettingsSnapshot,
  presetId: string,
): PresetSubmitSuccess | PresetSubmitFailure {
  const catalog = latest.customPresets ?? [];
  if (!catalog.some((preset) => preset.id === presetId)) {
    return failPresetSubmit(MISSING_PRESET_MESSAGE, latest, true);
  }
  const result = buildPresetDelete(
    catalog,
    latest.defaultPresetId ?? 'default',
    presetId,
    latest.lyric,
  );
  if (!result) return failPresetSubmit(MISSING_PRESET_MESSAGE, latest, true);
  const snapshot: AssSettingsSnapshot = {
    activePreset: result.activePreset,
    style: result.config.style,
    lyric: result.config.lyric,
    customPresets: result.customPresets,
    defaultPresetId: result.defaultPresetId,
    isDraft: false,
  };
  return { ok: true, snapshot, changed: true };
}

/** 设为默认：只改默认预设标记，目标必须仍存在于 latest 目录或为内置预设。 */
export function resolveSetDefaultPresetSubmit(
  latest: AssSettingsSnapshot,
  presetId: AssPresetId,
): PresetSubmitSuccess | PresetSubmitFailure {
  const exists =
    isBuiltinAssPresetId(presetId) ||
    (latest.customPresets ?? []).some((preset) => preset.id === presetId);
  if (!exists) return failPresetSubmit(MISSING_PRESET_MESSAGE, latest, true);
  const base = cloneLatestSnapshotBase(latest);
  const changed = base.defaultPresetId !== presetId;
  return {
    ok: true,
    snapshot: { ...base, defaultPresetId: presetId },
    changed,
  };
}

export const BILINGUAL_MARGIN_OVERRIDE_MAX = 2000;

export type MarginOverrideCommit =
  | { action: 'unchanged'; value: number | undefined; draft: string }
  | { action: 'ignored'; value: number | undefined; draft: string }
  | { action: 'clear'; value: undefined; draft: string }
  | { action: 'set'; value: number; draft: string };

/**
 * 解析双语独立垂直边距输入：
 * - 空串：清除覆盖（undefined，回退自动公式）
 * - 非数字 / 负数：忽略并恢复当前显示值，绝不破坏配置
 * - 0..=2000：按四舍五入并 clamp；与当前值一致时不写入草稿
 */
export function resolveMarginOverrideCommit(
  raw: string,
  current: number | undefined,
): MarginOverrideCommit {
  const trimmed = raw.trim();
  const currentDraft = current === undefined ? '' : String(current);
  if (trimmed === '') {
    if (current === undefined) {
      return { action: 'unchanged', value: undefined, draft: '' };
    }
    return { action: 'clear', value: undefined, draft: '' };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { action: 'ignored', value: current, draft: currentDraft };
  }
  const clamped = Math.min(
    BILINGUAL_MARGIN_OVERRIDE_MAX,
    Math.max(0, Math.round(parsed)),
  );
  if (current !== undefined && clamped === current) {
    return { action: 'unchanged', value: current, draft: currentDraft };
  }
  return { action: 'set', value: clamped, draft: String(clamped) };
}

export const MODAL_FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  'area[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface ModalFocusableElement {
  disabled?: boolean;
  hidden?: boolean | string;
  tabIndex?: number;
  isConnected?: boolean;
  focus: () => void;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
}

export interface ModalFocusableContainer {
  querySelectorAll(selector: string): ArrayLike<unknown>;
}

export function isModalFocusableElement(value: unknown): value is ModalFocusableElement {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ModalFocusableElement>;
  if (typeof candidate.focus !== 'function') return false;
  if (candidate.disabled === true || candidate.hidden === true) return false;
  if (typeof candidate.tabIndex === 'number' && candidate.tabIndex < 0) return false;
  if (typeof candidate.getAttribute === 'function') {
    if (candidate.getAttribute('aria-hidden') === 'true') return false;
    if (candidate.getAttribute('hidden') !== null) return false;
    const tabIndexAttr = candidate.getAttribute('tabindex');
    if (tabIndexAttr !== null) {
      const parsedTabIndex = Number(tabIndexAttr);
      if (Number.isFinite(parsedTabIndex) && parsedTabIndex < 0) return false;
    }
  }
  if (typeof candidate.hasAttribute === 'function' && candidate.hasAttribute('disabled')) {
    return false;
  }
  return true;
}

export function collectModalFocusableElements(
  container: ModalFocusableContainer | null | undefined,
): ModalFocusableElement[] {
  if (!container) return [];
  const raw = container.querySelectorAll(MODAL_FOCUSABLE_SELECTOR);
  const elements: ModalFocusableElement[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const candidate = raw[index];
    if (isModalFocusableElement(candidate)) elements.push(candidate);
  }
  return elements;
}

export function resolveModalTabTarget(
  elements: readonly ModalFocusableElement[],
  activeElement: unknown,
  shiftKey: boolean,
): ModalFocusableElement | null {
  if (elements.length === 0) return null;
  const currentIndex = elements.findIndex((element) => element === activeElement);
  if (currentIndex === -1) {
    return shiftKey ? elements[elements.length - 1] : elements[0];
  }
  const delta = shiftKey ? -1 : 1;
  return elements[(currentIndex + delta + elements.length) % elements.length];
}

export interface ModalKeyDownEventLike {
  key: string;
  shiftKey?: boolean;
  preventDefault?: () => void;
}

export function handlePresetModalKeyDown(
  event: ModalKeyDownEventLike,
  container: ModalFocusableContainer | null | undefined,
  activeElement: unknown,
  onClose: () => void,
): void {
  if (event.key === 'Escape') {
    event.preventDefault?.();
    onClose();
    return;
  }
  if (event.key !== 'Tab') return;
  if (!container) {
    event.preventDefault?.();
    return;
  }
  const focusables = collectModalFocusableElements(container);
  event.preventDefault?.();
  resolveModalTabTarget(focusables, activeElement, event.shiftKey === true)?.focus();
}

export function restorePresetModalFocus(
  trigger: unknown,
  fallback: unknown,
): ModalFocusableElement | null {
  if (isModalFocusableElement(trigger) && trigger.isConnected !== false) {
    trigger.focus();
    return trigger;
  }
  if (isModalFocusableElement(fallback) && fallback.isConnected !== false) {
    fallback.focus();
    return fallback;
  }
  return null;
}

export function resolvePresetDialogTriggerTarget(
  event?: React.MouseEvent<HTMLButtonElement> | null,
): ModalFocusableElement | null {
  const currentTarget = event?.currentTarget;
  if (currentTarget) return currentTarget;
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  if (typeof HTMLElement !== 'undefined' && active instanceof HTMLElement) {
    return isModalFocusableElement(active) ? active : null;
  }
  return null;
}

type PresetDialogState =
  | { kind: 'saveAs'; name: string; error: string | null }
  | { kind: 'rename'; presetId: string; name: string; error: string | null }
  | { kind: 'delete'; presetId: string; name: string };

export function PresetModal({
  title,
  onClose,
  fallbackFocusRef,
  returnFocusTo,
  children,
}: {
  title: string;
  onClose: () => void;
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  returnFocusTo?: ModalFocusableElement | null;
  children: React.ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const fallbackFocusElement = fallbackFocusRef?.current ?? null;
    const returnFocusElement = returnFocusTo ?? null;
    const dialog = dialogRef.current;
    if (dialog && typeof document !== 'undefined') {
      const focusables = collectModalFocusableElements(dialog);
      const activeNow = document.activeElement;
      if (!focusables.some((element) => (element as unknown) === activeNow)) {
        const autoFocusTarget = focusables.find((element) => {
          if (typeof element.hasAttribute === 'function') {
            return element.hasAttribute('autofocus');
          }
          return element.getAttribute?.('autofocus') !== null;
        });
        (autoFocusTarget ?? focusables[0])?.focus();
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      handlePresetModalKeyDown(
        event,
        dialogRef.current,
        document.activeElement,
        () => onCloseRef.current(),
      );
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      restorePresetModalFocus(returnFocusElement, fallbackFocusElement);
    };
  }, [fallbackFocusRef, returnFocusTo]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="w-full max-w-sm rounded-lg border border-line bg-panel p-4 shadow-xl"
      >
        <h3 className="text-[0.9375rem] font-semibold text-fg">{title}</h3>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}

export function AssWorkspace() {
  const { toasts, pushToast, dismissToast } = useToast();
  const { markStepStatus, setHeaderActions, clearHeaderActions } = usePipelineUi();
  const navigate = useNavigate();
  const {
    fontDirs: customFontDirs,
    isCustomFontsDirOverridden,
    defaultCustomFontsDir,
    updateAppInfo,
    isTauri,
    loading: appInfoLoading,
  } = useAppInfo();
  const [fontDirAction, setFontDirAction] = useState<'open' | 'change' | 'reset' | null>(null);
  const [openFontsDirError, setOpenFontsDirError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [files, setFiles] = useState<ImportedAssFile[]>([]);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [activePreset, setActivePreset] = useState<AssPresetId>('default');
  const [customPresets, setCustomPresets] = useState<CustomAssPreset[]>([]);
  const [defaultPresetId, setDefaultPresetId] = useState<string>('default');
  const [isDraft, setIsDraft] = useState(false);
  const [presetFeedback, setPresetFeedback] = useState<string | null>(null);
  const [presetDialog, setPresetDialog] = useState<PresetDialogState | null>(null);
  const [presetDialogReturnFocus, setPresetDialogReturnFocus] =
    useState<ModalFocusableElement | null>(null);
  const [config, setConfig] = useState<AssConversionConfig>(() =>
    createDefaultAssConfig('default'),
  );
  const [sortByStartTime, setSortByStartTime] = useState(false);

  const [scrubMs, setScrubMs] = useState(0);
  const [mockHeight, setMockHeight] = useState(360);
  const [screenMockHeight, setScreenMockHeight] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [openGroups, setOpenGroups] = useState({
    zh: true,
    other: true,
    layout: true,
    lyric: true,
    advanced: false,
  });

  const [previewPref, setPreviewPref] = useState<PreviewPreference>(DEFAULT_PREVIEW_PREFERENCE);
  const [previewHydrated, setPreviewHydrated] = useState(false);
  const [resXDraft, setResXDraft] = useState(() => String(config.style.resX));
  const [resYDraft, setResYDraft] = useState(() => String(config.style.resY));
  const [marginVDraft, setMarginVDraft] = useState(() => String(config.style.marginV));
  const [lyricMarginVDraft, setLyricMarginVDraft] = useState(() =>
    String(config.lyric.position.marginV),
  );
  const [primaryMarginVDraft, setPrimaryMarginVDraft] = useState(() =>
    config.style.primaryMarginV === undefined ? '' : String(config.style.primaryMarginV),
  );
  const [secondaryMarginVDraft, setSecondaryMarginVDraft] = useState(() =>
    config.style.secondaryMarginV === undefined ? '' : String(config.style.secondaryMarginV),
  );
  const [customSourceWDraft, setCustomSourceWDraft] = useState(() =>
    String(DEFAULT_PREVIEW_PREFERENCE.customSourceW),
  );
  const [customSourceHDraft, setCustomSourceHDraft] = useState(() =>
    String(DEFAULT_PREVIEW_PREFERENCE.customSourceH),
  );
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [clipWarning, setClipWarning] = useState<string | null>(null);
  const [canvasPlacementNotice, setCanvasPlacementNotice] = useState<string | null>(null);
  const [subtitleRects, setSubtitleRects] = useState<{
    block: { left: number; top: number; width: number; height: number };
    video: { left: number; top: number; width: number; height: number };
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const saveAsButtonRef = useRef<HTMLButtonElement | null>(null);
  const dragDepthRef = useRef(0);
  const scrubMsRef = useRef(0);
  const videoMockRef = useRef<HTMLDivElement | null>(null);
  const screenMockRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const freezeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const subtitleBlockRef = useRef<HTMLDivElement | null>(null);
  const stageObserverRef = useRef<ResizeObserver | null>(null);
  const videoObserverRef = useRef<ResizeObserver | null>(null);
  const screenObserverRef = useRef<ResizeObserver | null>(null);
  const incomingConsumedRef = useRef(false);
  const presetFeedbackTimerRef = useRef<number | null>(null);
  const pipelineHydrated = usePipelineStore((state) => state.hydrated);
  const videoSource = useVideoPreviewStore((state) => state.source);
  const {
    timeMs: videoTimeMs,
    videoWidth: loadedVideoWidth,
    videoHeight: loadedVideoHeight,
    playbackSession: videoPlaybackSession,
    hasFreezeFrame: videoHasFreezeFrame,
    togglePlay: toggleVideoPlayback,
    pause: pauseVideoPlayback,
    seekToMs: seekVideoMs,
    seekHandlers: videoSeekHandlers,
    jumpToCueMs: jumpVideoToCueMs,
    onLoadedMetadata: onVideoLoadedMetadata,
    onTimeUpdate: onVideoTimeUpdate,
    onEnded: onVideoEnded,
    onError: onVideoError,
  } = useVideoPlayback({
    videoRef,
    freezeCanvasRef,
    enabledShortcuts: Boolean(videoSource),
  });

  const [serverFonts, setServerFonts] = useState<ServerFontItem[]>([]);
  const [serverFontCounts, setServerFontCounts] = useState({
    builtinCount: 0,
    customCount: 0,
  });
  const [loadingServerFonts, setLoadingServerFonts] = useState(false);
  const [serverFontsError, setServerFontsError] = useState<string | null>(null);
  const [fontLoadErrorState, setFontLoadErrorState] = useState<{
    targetKey: string;
    message: string;
  } | null>(null);
  const [fontRenderVersion, setFontRenderVersion] = useState(0);
  const serverFontRequestIdRef = useRef(0);
  const suppressCatalogInvalidationRef = useRef(0);

  const applyServerFontCatalog = useCallback((catalog: ServerFontCatalogResponse) => {
    setServerFonts(catalog.fonts);
    setServerFontCounts(catalog.dirs);
    setServerFontsError(null);
    setFontLoadErrorState(null);
  }, []);

  const invalidateServerFontCatalogLocally = useCallback(() => {
    suppressCatalogInvalidationRef.current += 1;
    try {
      clearServerFontCatalogCache();
    } finally {
      suppressCatalogInvalidationRef.current -= 1;
    }
  }, []);

  const loadServerFonts = useCallback(
    async (options?: {
      force?: boolean;
      clearOnFailure?: boolean;
      showToast?: boolean;
    }): Promise<
      | { ok: true; catalog: ServerFontCatalogResponse }
      | { ok: false; stale: boolean; error: string }
    > => {
      const requestId = ++serverFontRequestIdRef.current;
      const request = options?.force ? refreshServerFonts() : fetchServerFonts();
      // fetchServerFonts 会让 generation 同步自增；记录本次请求所属 generation，
      // 后续若被 clearServerFontCatalogCache 或更新请求推进，则视为过期。
      const startedCatalogGen = getServerFontCatalogGeneration();
      const isStale = () =>
        !mountedRef.current ||
        requestId !== serverFontRequestIdRef.current ||
        startedCatalogGen !== getServerFontCatalogGeneration();
      if (mountedRef.current) setLoadingServerFonts(true);
      try {
        const catalog = await request;
        if (isStale()) return { ok: false, stale: true, error: '' };
        applyServerFontCatalog(catalog);
        if (options?.showToast) {
          pushToast(
            `字体已刷新：内置 ${catalog.dirs.builtinCount} · 自定义 ${catalog.dirs.customCount}`,
            'ok',
          );
        }
        return { ok: true, catalog };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isStale()) return { ok: false, stale: true, error: message };
        setServerFontsError(message);
        if (options?.clearOnFailure) {
          setServerFonts([]);
          setServerFontCounts({ builtinCount: 0, customCount: 0 });
        }
        if (options?.showToast) pushToast(`刷新字体失败：${message}`, 'err');
        return { ok: false, stale: false, error: message };
      } finally {
        if (!isStale()) setLoadingServerFonts(false);
      }
    },
    [applyServerFontCatalog, pushToast],
  );

  const handleOpenCustomFontsDir = useCallback(async () => {
    if (!isTauri || fontDirAction !== null) return;
    setFontDirAction('open');
    setOpenFontsDirError(null);
    try {
      await openCustomFontsDir();
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setOpenFontsDirError(message);
      pushToast(`打开字体目录失败：${message}`, 'err');
    } finally {
      if (mountedRef.current) {
        setFontDirAction((current) => (current === 'open' ? null : current));
      }
    }
  }, [fontDirAction, isTauri, pushToast]);

  const handleChangeCustomFontsDir = useCallback(async () => {
    if (!isTauri || fontDirAction !== null) return;
    setFontDirAction('change');
    setOpenFontsDirError(null);
    try {
      const selected = await pickCustomFontsDir(customFontDirs[0]);
      if (selected === null) return;
      let nextInfo: AppInfo;
      try {
        nextInfo = await setCustomFontsDir(selected);
      } catch (error) {
        if (!mountedRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        pushToast(`更改字体目录失败：${message}`, 'err');
        return;
      }
      invalidateServerFontCatalogLocally();
      updateAppInfo(nextInfo);
      if (!mountedRef.current) return;
      const activeDir = getEffectiveCustomFontDirs(nextInfo)[0] ?? selected;
      const refresh = await loadServerFonts({ force: true, clearOnFailure: true });
      if (!mountedRef.current) return;
      if (refresh.ok) {
        pushToast(
          `字体目录已更改：${activeDir}（内置 ${refresh.catalog.dirs.builtinCount} · 自定义 ${refresh.catalog.dirs.customCount}）`,
          'ok',
        );
      } else if (!refresh.stale) {
        pushToast(
          `字体目录已更新为 ${activeDir}，但刷新字体清单失败：${refresh.error}`,
          'err',
        );
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      pushToast(`更改字体目录失败：${message}`, 'err');
    } finally {
      if (mountedRef.current) {
        setFontDirAction((current) => (current === 'change' ? null : current));
      }
    }
  }, [
    customFontDirs,
    fontDirAction,
    invalidateServerFontCatalogLocally,
    isTauri,
    loadServerFonts,
    pushToast,
    updateAppInfo,
  ]);

  const handleResetCustomFontsDir = useCallback(async () => {
    if (!isTauri || fontDirAction !== null) return;
    setFontDirAction('reset');
    setOpenFontsDirError(null);
    try {
      let nextInfo: AppInfo;
      try {
        nextInfo = await resetCustomFontsDir();
      } catch (error) {
        if (!mountedRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        pushToast(`恢复默认字体目录失败：${message}`, 'err');
        return;
      }
      invalidateServerFontCatalogLocally();
      updateAppInfo(nextInfo);
      if (!mountedRef.current) return;
      const activeDir = getEffectiveCustomFontDirs(nextInfo)[0] ?? defaultCustomFontsDir;
      const refresh = await loadServerFonts({ force: true, clearOnFailure: true });
      if (!mountedRef.current) return;
      if (refresh.ok) {
        pushToast(
          `已恢复默认字体目录${activeDir ? `：${activeDir}` : ''}（内置 ${refresh.catalog.dirs.builtinCount} · 自定义 ${refresh.catalog.dirs.customCount}）`,
          'ok',
        );
      } else if (!refresh.stale) {
        pushToast(
          `已恢复默认字体目录${activeDir ? `：${activeDir}` : ''}，但刷新字体清单失败：${refresh.error}`,
          'err',
        );
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      pushToast(`恢复默认字体目录失败：${message}`, 'err');
    } finally {
      if (mountedRef.current) {
        setFontDirAction((current) => (current === 'reset' ? null : current));
      }
    }
  }, [
    defaultCustomFontsDir,
    fontDirAction,
    invalidateServerFontCatalogLocally,
    isTauri,
    loadServerFonts,
    pushToast,
    updateAppInfo,
  ]);

  useEffect(() => {
    let cancelled = false;
    const requestId = ++serverFontRequestIdRef.current;
    const request = fetchServerFonts();
    const startedCatalogGen = getServerFontCatalogGeneration();
    const isStale = () =>
      cancelled ||
      !mountedRef.current ||
      requestId !== serverFontRequestIdRef.current ||
      startedCatalogGen !== getServerFontCatalogGeneration();
    void request
      .then((catalog) => {
        if (isStale()) return;
        applyServerFontCatalog(catalog);
      })
      .catch((error: unknown) => {
        if (isStale()) return;
        setServerFontsError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [applyServerFontCatalog]);

  useEffect(
    () =>
      subscribeServerFontCatalogInvalidation(() => {
        if (suppressCatalogInvalidationRef.current > 0) return;
        if (!mountedRef.current) return;
        void loadServerFonts({ force: true, clearOnFailure: true });
      }),
    [loadServerFonts],
  );

  // 选中的服务器字体按需加载；仅真实完成下载时才 bump 版本号强制预览重新排版。
  const requestedFontFamilies = useMemo(
    () => [
      config.style.zh.font,
      config.style.other.font,
      config.lyric.zh.font,
      config.lyric.other.font,
    ],
    [
      config.style.zh.font,
      config.style.other.font,
      config.lyric.zh.font,
      config.lyric.other.font,
    ],
  );

  const serverFontTargets = useMemo(() => {
    const byFamily = new Map(serverFonts.map((font) => [font.family, font]));
    return [...new Set(requestedFontFamilies)]
      .map((family) => byFamily.get(family))
      .filter((font): font is ServerFontItem => Boolean(font));
  }, [requestedFontFamilies, serverFonts]);

  const serverFontTargetKey = useMemo(
    () => serverFontTargets.map((font) => `${font.family}\u0000${font.url}`).join('\u0001'),
    [serverFontTargets],
  );

  // 仅展示属于当前目标字体的错误，目标切到已加载字体、系统字体或空目录后立即失效。
  const fontLoadError =
    fontLoadErrorState && fontLoadErrorState.targetKey === serverFontTargetKey
      ? fontLoadErrorState.message
      : null;

  useEffect(() => {
    if (serverFontTargets.length === 0) return;

    let cancelled = false;
    // 必须对所有当前目标字体声明期望键（含已加载项），防止同族旧请求晚到覆盖当前选择。
    void Promise.all(serverFontTargets.map((font) => ensureServerFontLoadedWithResult(font))).then(
      (results) => {
        if (cancelled) return;
        // 仅实际注册/切换字体时才递增版本，避免拖动样式滑块时反复重建字幕 DOM。
        if (results.some((result) => result.ok && result.changed)) {
          setFontRenderVersion((version) => version + 1);
        }
        const failures = results.filter(
          (result): result is { ok: false; stale?: boolean; error?: string } =>
            !result.ok && !result.stale,
        );
        if (failures.length > 0) {
          const messages = Array.from(
            new Set(
              failures.map((failure) =>
                failure.error?.trim() ? failure.error.trim() : '字体文件不可用',
              ),
            ),
          );
          setFontLoadErrorState({
            targetKey: serverFontTargetKey,
            message: messages.join('；'),
          });
        } else {
          setFontLoadErrorState(null);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [serverFontTargetKey, serverFontTargets]);

  const maskObserverCleanup = useCallback(() => {
    stageObserverRef.current?.disconnect();
    videoObserverRef.current?.disconnect();
    screenObserverRef.current?.disconnect();
  }, []);
  useEffect(() => maskObserverCleanup, [maskObserverCleanup]);

  const setStageNode = useCallback((node: HTMLDivElement | null) => {
    stageObserverRef.current?.disconnect();
    if (!node || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      setStageSize({
        width: Math.max(0, Math.floor(rect.width)),
        height: Math.max(0, Math.floor(rect.height)),
      });
    });
    ro.observe(node);
    stageObserverRef.current = ro;
  }, []);

  const setVideoNode = useCallback((node: HTMLDivElement | null) => {
    videoMockRef.current = node;
    videoObserverRef.current?.disconnect();
    if (!node || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setMockHeight(h);
    });
    ro.observe(node);
    videoObserverRef.current = ro;
  }, []);

  const setScreenMockNode = useCallback((node: HTMLDivElement | null) => {
    screenMockRef.current = node;
    screenObserverRef.current?.disconnect();
    if (!node || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setScreenMockHeight(h);
    });
    ro.observe(node);
    screenObserverRef.current = ro;
  }, []);

  const sourceDim = useMemo(() => {
    if (loadedVideoWidth > 0 && loadedVideoHeight > 0) {
      const aspect = loadedVideoWidth / loadedVideoHeight;
      return {
        width: loadedVideoWidth,
        height: loadedVideoHeight,
        aspect,
        aspectLabel: formatAspectLabel(aspect),
      };
    }
    return resolveSourceDimensions({
      sourcePreset: previewPref.sourcePreset,
      customSourceW: previewPref.customSourceW,
      customSourceH: previewPref.customSourceH,
    });
  }, [
    loadedVideoWidth,
    loadedVideoHeight,
    previewPref.sourcePreset,
    previewPref.customSourceW,
    previewPref.customSourceH,
  ]);

  const layout = useMemo(
    () => computePreviewLayout(previewPref.device, previewPref.fit, sourceDim),
    [previewPref.device, previewPref.fit, sourceDim],
  );
  const activeDevice = useMemo(() => getPreviewDevice(previewPref.device), [previewPref.device]);
  const safeOn = resolveSafeArea(previewPref);
  const canvasMode: SubtitleCanvasMode = previewPref.canvasMode;
  const effectiveCanvas = useMemo(
    () => resolveEffectiveCanvas(layout, canvasMode),
    [layout, canvasMode],
  );

  const screenBox = useMemo(() => {
    const availW = stageSize.width;
    const availH = stageSize.height;
    if (availW <= 0 || availH <= 0) return { width: 0, height: 0 };
    let width = availW;
    let height = width / layout.screenAspect;
    if (height > availH) {
      height = availH;
      width = height * layout.screenAspect;
    }
    return { width: Math.floor(width), height: Math.floor(height) };
  }, [stageSize, layout.screenAspect]);

  const safeInsets = useMemo(() => getSafeAreaInsets(activeDevice), [activeDevice]);
  const checkRect = useMemo(() => {
    const base = layout.visibleRectPct;
    if (!safeOn) return base;
    return {
      x0: Math.max(base.x0, safeInsets.titleInsetPct),
      y0: Math.max(base.y0, safeInsets.titleInsetPct),
      x1: Math.min(base.x1, 100 - safeInsets.titleInsetPct),
      y1: Math.min(base.y1, 100 - safeInsets.titleInsetPct),
    };
  }, [layout.visibleRectPct, safeOn, safeInsets.titleInsetPct]);

  useEffect(() => {
    const validCount = files.filter((f) => f.cues.length > 0).length;
    markStepStatus('srt-to-ass', validCount > 0, validCount);
  }, [files, markStepStatus]);

  const applyPresetSnapshot = useCallback((snapshot: AssSettingsSnapshot) => {
    setConfig({ style: snapshot.style, lyric: snapshot.lyric });
    setActivePreset(snapshot.activePreset);
    setCustomPresets(snapshot.customPresets ?? []);
    setDefaultPresetId(snapshot.defaultPresetId ?? 'default');
    setIsDraft(snapshot.isDraft === true);
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      const restored = loadAssSettingsSnapshot();
      if (restored) {
        applyPresetSnapshot(restored);
        return;
      }
      const initialDefault = 'default';
      const initialStyle =
        resolveAssPresetStyle(initialDefault, []) ?? structuredClone(ASS_PRESETS.default);
      setConfig({
        style: initialStyle,
        lyric: applyLyricHint(createDefaultAssConfig('default').lyric, initialStyle),
      });
      setActivePreset(initialDefault);
      setCustomPresets([]);
      setDefaultPresetId('default');
      setIsDraft(false);
    });
  }, [applyPresetSnapshot]);

  // 预热跨页中转队列
  useEffect(() => {
    void ensurePipelineStoreHydrated();
  }, []);

  // 预览设备偏好：仅在客户端水合后读取，避免 SSR 不一致。
  useEffect(() => {
    const restored = loadPreviewPreference();
    queueMicrotask(() => {
      setPreviewPref(restored);
      setPreviewHydrated(true);
    });
  }, []);

  useEffect(() => {
    if (!previewHydrated) return;
    savePreviewPreference(previewPref);
  }, [previewPref, previewHydrated]);

  // 数字输入使用字符串草稿态：仅在提交 / 外部值变化时同步，逐字输入不覆盖配置。
  useEffect(() => {
    queueMicrotask(() => setResXDraft(String(config.style.resX)));
  }, [config.style.resX]);
  useEffect(() => {
    queueMicrotask(() => setResYDraft(String(config.style.resY)));
  }, [config.style.resY]);
  useEffect(() => {
    queueMicrotask(() => setMarginVDraft(String(config.style.marginV)));
  }, [config.style.marginV]);
  useEffect(() => {
    queueMicrotask(() => setLyricMarginVDraft(String(config.lyric.position.marginV)));
  }, [config.lyric.position.marginV]);
  useEffect(() => {
    queueMicrotask(() =>
      setPrimaryMarginVDraft(
        config.style.primaryMarginV === undefined ? '' : String(config.style.primaryMarginV),
      ),
    );
  }, [config.style.primaryMarginV]);
  useEffect(() => {
    queueMicrotask(() =>
      setSecondaryMarginVDraft(
        config.style.secondaryMarginV === undefined ? '' : String(config.style.secondaryMarginV),
      ),
    );
  }, [config.style.secondaryMarginV]);
  useEffect(() => {
    queueMicrotask(() => setCustomSourceWDraft(String(previewPref.customSourceW)));
  }, [previewPref.customSourceW]);
  useEffect(() => {
    queueMicrotask(() => setCustomSourceHDraft(String(previewPref.customSourceH)));
  }, [previewPref.customSourceH]);

  // 配置备份导入 / 后端预设水合后热刷新 ASS 样式与预设（绝不反向持久化或触发同步）
  useEffect(() => {
    const onSettingsRestored = () => {
      queueMicrotask(() => {
        const restored = loadAssSettingsSnapshot();
        if (!restored) return;
        applyPresetSnapshot(restored);
      });
    };
    window.addEventListener(CONFIG_IMPORTED_EVENT, onSettingsRestored);
    window.addEventListener(ASS_PRESETS_SYNCED_EVENT, onSettingsRestored);
    return () => {
      window.removeEventListener(CONFIG_IMPORTED_EVENT, onSettingsRestored);
      window.removeEventListener(ASS_PRESETS_SYNCED_EVENT, onSettingsRestored);
    };
  }, [applyPresetSnapshot]);

  // 窗口重新聚焦时从后端拉取最新预设（如 MCP 改动），1.5s 冷却避免频繁 IPC。
  useEffect(() => {
    let lastRefreshAt = 0;
    const onWindowFocus = () => {
      const now = Date.now();
      if (now - lastRefreshAt < 1500) return;
      lastRefreshAt = now;
      void refreshAppPresetsFromBackend();
    };
    window.addEventListener('focus', onWindowFocus);
    return () => window.removeEventListener('focus', onWindowFocus);
  }, []);

  useEffect(
    () => () => {
      if (presetFeedbackTimerRef.current !== null) {
        window.clearTimeout(presetFeedbackTimerRef.current);
        presetFeedbackTimerRef.current = null;
      }
    },
    [],
  );

  const showPresetFeedback = useCallback((message: string) => {
    setPresetFeedback(message);
    if (presetFeedbackTimerRef.current !== null) {
      window.clearTimeout(presetFeedbackTimerRef.current);
    }
    presetFeedbackTimerRef.current = window.setTimeout(() => {
      presetFeedbackTimerRef.current = null;
      setPresetFeedback(null);
    }, 2500);
  }, []);

  const persistConfig = useCallback(
    (
      nextConfig: AssConversionConfig,
      nextPreset: AssPresetId,
      draft: boolean,
      skipBackendSync = false,
      catalog?: { customPresets?: CustomAssPreset[]; defaultPresetId?: string },
    ) => {
      saveAssSettingsSnapshot(
        {
          activePreset: nextPreset,
          style: nextConfig.style,
          lyric: nextConfig.lyric,
          ...(catalog?.customPresets !== undefined
            ? { customPresets: catalog.customPresets }
            : {}),
          ...(catalog?.defaultPresetId !== undefined
            ? { defaultPresetId: catalog.defaultPresetId }
            : {}),
          isDraft: draft,
        },
        { skipBackendSync },
      );
    },
    [],
  );

  const activeCustomPreset = useMemo(
    () => customPresets.find((preset) => preset.id === activePreset) ?? null,
    [customPresets, activePreset],
  );
  const canSetDefaultPreset =
    activePreset !== defaultPresetId &&
    (isBuiltinAssPresetId(activePreset) || activeCustomPreset !== null);

  const currentFile = useMemo(
    () => files.find((f) => f.id === selectedFileId) ?? null,
    [files, selectedFileId],
  );

  const totalMs = useMemo(() => {
    if (!currentFile || currentFile.cues.length === 0) return 1000;
    return Math.max(...currentFile.cues.map((c) => c.end)) + 500;
  }, [currentFile]);

  const effectiveScrubMs = videoSource ? videoTimeMs : scrubMs;
  const hasSubtitleCues = Boolean(currentFile && currentFile.cues.length > 0);

  const activeCue = useMemo(() => {
    if (!currentFile || currentFile.cues.length === 0) return null;
    return (
      currentFile.cues.find((c) => effectiveScrubMs >= c.start && effectiveScrubMs <= c.end) ??
      null
    );
  }, [currentFile, effectiveScrubMs]);

  const activeCueIndex = useMemo(() => {
    if (!currentFile || !activeCue) return -1;
    return currentFile.cues.indexOf(activeCue) + 1;
  }, [currentFile, activeCue]);

  const selectFileAndResetScrub = useCallback((file: ImportedAssFile | null) => {
    setSelectedFileId(file?.id ?? null);
    setPlaying(false);
    if (file && file.cues.length > 0) {
      setScrubMs(Math.min(...file.cues.map((c) => c.start)));
    } else {
      setScrubMs(0);
    }
  }, []);

  // 兜底：拖拽在窗口外结束或窗口失焦时重置，避免全屏遮罩残留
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

  // 自动接收第 2 页经 IndexedDB 送入的 SRT 文件（直接使用已归一化的 baseName）
  useEffect(() => {
    if (!pipelineHydrated || incomingConsumedRef.current) return;
    incomingConsumedRef.current = true;

    void (async () => {
      const incoming = getStagedFiles('srt-to-ass');
      if (incoming.length === 0) return;

      const imported: ImportedAssFile[] = incoming.map((file) => {
        const cues = parseSRT(file.content);
        return {
          // 使用中转文件 id 作为稳定标识，避免同一批文件重复导入。
          id: file.id,
          name: `${file.baseName}.srt`,
          encoding: 'utf-8' as const,
          cues,
          error: cues.length === 0 ? '未解析到有效字幕条目' : null,
        };
      });

      const valid = imported.filter((file) => file.cues.length > 0);
      setFiles((prev) => {
        const existing = new Set(prev.map((file) => file.id));
        return [...prev, ...imported.filter((file) => !existing.has(file.id))];
      });
      selectFileAndResetScrub(valid[0] ?? imported[0] ?? null);
      const sourceSteps = new Set(incoming.map((file) => file.sourceStep));
      const sourceLabel =
        sourceSteps.size > 1 ? '第 1/2 页' : sourceSteps.has('clean') ? '第 1 页' : '第 2 页';
      pushToast(
        `已从${sourceLabel}接收 ${imported.length} 个文件（${valid.length} 个可转换，共 ${valid.reduce(
          (sum, file) => sum + file.cues.length,
          0,
        )} 条字幕）`,
        valid.length > 0 ? 'ok' : 'err',
      );

      // 目标页状态写入完成后再确认清空中转槽位。
      await Promise.resolve();
      await acknowledgeRelayFiles(
        'srt-to-ass',
        incoming.map((file) => file.id),
      );
    })();
  }, [pipelineHydrated, pushToast, selectFileAndResetScrub]);

  const addFileList = useCallback(
    async (fileList: FileList | File[]) => {
      const arr = Array.from(fileList);
      if (arr.length === 0) return;

      let skipped = 0;
      const imported: ImportedAssFile[] = [];

      for (const file of arr) {
        if (!/\.srt$/i.test(file.name)) {
          skipped++;
          continue;
        }
        try {
          const buf = await file.arrayBuffer();
          const { text, encoding } = decodeSubtitleBytes(new Uint8Array(buf));
          const cues = parseSRT(text);
          imported.push({
            id: createId(),
            name: file.name,
            encoding,
            cues,
            error: cues.length === 0 ? '未解析到有效字幕条目' : null,
          });
        } catch (err) {
          console.error(`[AssWorkspace] 读取失败：${file.name}`, err);
          const reason = (
            (err instanceof Error ? err.message : String(err ?? '')).trim() || '未知错误'
          ).slice(0, 120);
          imported.push({
            id: createId(),
            name: file.name,
            encoding: 'utf-8',
            cues: [],
            error: `读取失败：${reason}`,
          });
        }
      }

      if (skipped > 0) pushToast(`已忽略 ${skipped} 个非 .srt 文件`, 'err');
      if (imported.length > 0) {
        setFiles((prev) => [...prev, ...imported]);
        if (!selectedFileId) {
          selectFileAndResetScrub(imported[0]);
        }
        const failed = imported.filter((f) => f.error);
        const succeededCount = imported.length - failed.length;
        if (succeededCount === 0) {
          pushToast(
            `已添加 ${imported.length} 个文件，但全部解析失败：${failed[0]?.error ?? '未知错误'}`,
            'err',
          );
        } else if (failed.length > 0) {
          pushToast(
            `已添加 ${imported.length} 个文件：成功 ${succeededCount} 个，失败 ${failed.length} 个（${failed[0]?.error ?? '未知错误'}）`,
            'err',
          );
        } else {
          pushToast(`已添加 ${imported.length} 个文件`, 'ok');
        }
      }
    },
    [pushToast, selectedFileId, selectFileAndResetScrub],
  );

  const loadDemoBilingual = useCallback(() => {
    const cues = parseSRT(DEMO_BILINGUAL_SRT);
    const demo: ImportedAssFile = {
      id: createId(),
      name: '双语演示_S01E01.srt',
      encoding: 'utf-8',
      cues,
      error: null,
    };
    setFiles((prev) => [...prev.filter((f) => f.name !== demo.name), demo]);
    selectFileAndResetScrub(demo);
    pushToast('已载入双语演示样本，可拖动时间轴查看普通双语与歌词样式效果', 'ok');
  }, [pushToast, selectFileAndResetScrub]);

  const removeFile = useCallback(
    (id: string) => {
      setFiles((prev) => {
        const next = prev.filter((f) => f.id !== id);
        if (selectedFileId === id) {
          selectFileAndResetScrub(next[0] ?? null);
        }
        return next;
      });
    },
    [selectedFileId, selectFileAndResetScrub],
  );

  const clearAllFiles = useCallback(() => {
    if (files.length === 0) return;
    setFiles([]);
    selectFileAndResetScrub(null);
    pushToast('已清空文件列表');
  }, [files.length, pushToast, selectFileAndResetScrub]);

  const applyPreset = useCallback(
    (preset: AssPresetId) => {
      const presetStyle = resolveAssPresetStyle(preset, customPresets);
      if (!presetStyle) return;
      const next: AssConversionConfig = {
        ...config,
        style: presetStyle,
        lyric: applyLyricHint(config.lyric, presetStyle),
      };
      setConfig(next);
      setActivePreset(preset);
      setIsDraft(false);
      persistConfig(next, preset, false, true);
    },
    [config, customPresets, persistConfig],
  );

  const updateStyle = useCallback(
    (updater: (prev: AssConversionConfig['style']) => AssConversionConfig['style']) => {
      setIsDraft(true);
      setConfig((prev) => {
        const next: AssConversionConfig = { ...prev, style: updater(prev.style) };
        persistConfig(next, activePreset, true);
        return next;
      });
    },
    [activePreset, persistConfig],
  );

  const updateLyric = useCallback(
    (updater: (prev: AssConversionConfig['lyric']) => AssConversionConfig['lyric']) => {
      setIsDraft(true);
      setConfig((prev) => {
        const next: AssConversionConfig = { ...prev, lyric: updater(prev.lyric) };
        persistConfig(next, activePreset, true);
        return next;
      });
    },
    [activePreset, persistConfig],
  );

  const handleResolutionChange = useCallback(
    (axis: 'resX' | 'resY', value: number) => {
      // 仅接受正整数：负数/0/NaN 直接忽略，绝不在非法输入时改写字号或弹 toast。
      if (!Number.isFinite(value) || value <= 0) return;
      const nextResX = axis === 'resX' ? Math.round(value) : config.style.resX;
      const nextResY = axis === 'resY' ? Math.round(value) : config.style.resY;
      // 精确表命中或按 resY 平滑推算，任意自定义尺寸都能拿到推荐字号。
      const hint = getRecommendedFontHint(nextResX, nextResY);
      const nextStyle: AssConversionConfig['style'] = {
        ...config.style,
        resX: nextResX,
        resY: nextResY,
        zh: { ...config.style.zh, fontSize: hint.zh },
        other: { ...config.style.other, fontSize: hint.other },
      };
      // 分辨率变化属于合理联动：歌词字号 / 边距同步跟随并受主字幕上限约束。
      const next: AssConversionConfig = {
        ...config,
        style: nextStyle,
        lyric: applyLyricHint(config.lyric, nextStyle),
      };
      setIsDraft(true);
      setConfig(next);
      persistConfig(next, activePreset, true);

      pushToast(
        `已按 ${nextResX}×${nextResY} 应用推荐字号 ${hint.zh} / ${hint.other}`,
        'ok',
      );
    },
    [activePreset, config, persistConfig, pushToast],
  );

  const openSaveAsDialog = useCallback((event?: React.MouseEvent<HTMLButtonElement>) => {
    setPresetDialogReturnFocus(resolvePresetDialogTriggerTarget(event));
    setPresetDialog({ kind: 'saveAs', name: '', error: null });
  }, []);

  const openRenameDialog = useCallback(
    (event?: React.MouseEvent<HTMLButtonElement>) => {
      if (!activeCustomPreset) return;
      setPresetDialogReturnFocus(resolvePresetDialogTriggerTarget(event));
      setPresetDialog({
        kind: 'rename',
        presetId: activeCustomPreset.id,
        name: activeCustomPreset.name,
        error: null,
      });
    },
    [activeCustomPreset],
  );

  const openDeleteDialog = useCallback(
    (event?: React.MouseEvent<HTMLButtonElement>) => {
      if (!activeCustomPreset) return;
      setPresetDialogReturnFocus(resolvePresetDialogTriggerTarget(event));
      setPresetDialog({ kind: 'delete', presetId: activeCustomPreset.id, name: activeCustomPreset.name });
    },
    [activeCustomPreset],
  );

  const closePresetDialog = useCallback(() => setPresetDialog(null), []);

  const readLatestPresetSnapshot = useCallback((): AssSettingsSnapshot => {
    return (
      loadAssSettingsSnapshot() ?? {
        activePreset,
        style: config.style,
        lyric: config.lyric,
        customPresets,
        defaultPresetId,
        isDraft,
      }
    );
  }, [activePreset, config.lyric, config.style, customPresets, defaultPresetId, isDraft]);

  const handleConfirmSaveAs = useCallback(() => {
    if (presetDialog?.kind !== 'saveAs') return;
    const latest = readLatestPresetSnapshot();
    const result = resolveSaveAsPresetSubmit(latest, presetDialog.name, config.style);
    if (!result.ok) {
      setPresetDialog({ ...presetDialog, error: result.error });
      return;
    }
    applyPresetSnapshot(result.snapshot);
    saveAssSettingsSnapshot(result.snapshot);
    setPresetDialog(null);
    showPresetFeedback('已保存');
  }, [
    applyPresetSnapshot,
    config.style,
    presetDialog,
    readLatestPresetSnapshot,
    showPresetFeedback,
  ]);

  const handleSaveCurrentChanges = useCallback(() => {
    if (!activeCustomPreset) return;
    const latest = readLatestPresetSnapshot();
    const result = resolveSaveCurrentPresetSubmit(latest, activeCustomPreset.id, config.style);
    if (!result.ok) {
      if (result.missingTarget) applyPresetSnapshot(result.latest);
      showPresetFeedback(result.error);
      return;
    }
    applyPresetSnapshot(result.snapshot);
    saveAssSettingsSnapshot(result.snapshot);
    showPresetFeedback('已保存');
  }, [
    activeCustomPreset,
    applyPresetSnapshot,
    config.style,
    readLatestPresetSnapshot,
    showPresetFeedback,
  ]);

  const handleConfirmRename = useCallback(() => {
    if (presetDialog?.kind !== 'rename') return;
    const latest = readLatestPresetSnapshot();
    const result = resolveRenamePresetSubmit(latest, presetDialog.presetId, presetDialog.name);
    if (!result.ok) {
      if (result.missingTarget) applyPresetSnapshot(result.latest);
      setPresetDialog({ ...presetDialog, error: result.error });
      return;
    }
    applyPresetSnapshot(result.snapshot);
    saveAssSettingsSnapshot(result.snapshot);
    setPresetDialog(null);
    showPresetFeedback('已重命名');
  }, [
    applyPresetSnapshot,
    presetDialog,
    readLatestPresetSnapshot,
    showPresetFeedback,
  ]);

  const handleConfirmDelete = useCallback(() => {
    if (presetDialog?.kind !== 'delete') return;
    const latest = readLatestPresetSnapshot();
    const result = resolveDeletePresetSubmit(latest, presetDialog.presetId);
    if (!result.ok) {
      applyPresetSnapshot(result.latest);
      setPresetDialog(null);
      showPresetFeedback(result.error);
      return;
    }
    applyPresetSnapshot(result.snapshot);
    saveAssSettingsSnapshot(result.snapshot);
    setPresetDialog(null);
    showPresetFeedback('已删除方案');
  }, [
    applyPresetSnapshot,
    presetDialog,
    readLatestPresetSnapshot,
    showPresetFeedback,
  ]);

  const handleSetDefaultPreset = useCallback(() => {
    if (!canSetDefaultPreset) return;
    const latest = readLatestPresetSnapshot();
    const result = resolveSetDefaultPresetSubmit(latest, activePreset);
    if (!result.ok) {
      applyPresetSnapshot(result.latest);
      showPresetFeedback(result.error);
      return;
    }
    applyPresetSnapshot(result.snapshot);
    if (!result.changed) return;
    saveAssSettingsSnapshot(result.snapshot);
    showPresetFeedback('已设为默认预设');
  }, [
    activePreset,
    applyPresetSnapshot,
    canSetDefaultPreset,
    readLatestPresetSnapshot,
    showPresetFeedback,
  ]);

  const commitResolutionDraft = useCallback(
    (axis: 'resX' | 'resY', raw: string) => {
      const value = Number(raw);
      const valid = raw.trim() !== '' && Number.isFinite(value) && value > 0;
      const current = axis === 'resX' ? config.style.resX : config.style.resY;
      if (!valid) {
        // 空串 / 0 / 负数回退到旧有效值，保持草稿与配置一致。
        if (axis === 'resX') setResXDraft(String(config.style.resX));
        else setResYDraft(String(config.style.resY));
        return;
      }
      if (Math.round(value) === current) {
        if (axis === 'resX') setResXDraft(String(current));
        else setResYDraft(String(current));
        return;
      }
      handleResolutionChange(axis, value);
    },
    [config.style.resX, config.style.resY, handleResolutionChange],
  );

  const commitMarginVDraft = useCallback(
    (raw: string) => {
      const value = Number(raw);
      const max = resolveMarginVInputMax(config.style.resY);
      if (raw.trim() === '' || !Number.isFinite(value) || value < 0) {
        setMarginVDraft(String(config.style.marginV));
        return;
      }
      const next = Math.min(max, Math.round(value));
      setMarginVDraft(String(next));
      if (next === config.style.marginV) return;
      updateStyle((s) => ({ ...s, marginV: next }));
    },
    [config.style.resY, config.style.marginV, updateStyle],
  );

  const commitLyricMarginVDraft = useCallback(
    (raw: string) => {
      const value = Number(raw);
      const max = resolveMarginVInputMax(config.style.resY);
      if (raw.trim() === '' || !Number.isFinite(value) || value < 0) {
        setLyricMarginVDraft(String(config.lyric.position.marginV));
        return;
      }
      const next = Math.min(max, Math.round(value));
      setLyricMarginVDraft(String(next));
      if (next === config.lyric.position.marginV) return;
      updateLyric((l) => ({ ...l, position: { ...l.position, marginV: next } }));
    },
    [config.lyric.position.marginV, config.style.resY, updateLyric],
  );

  const commitBilingualMarginOverride = useCallback(
    (field: 'primaryMarginV' | 'secondaryMarginV', raw: string) => {
      const outcome = resolveMarginOverrideCommit(raw, config.style[field]);
      if (field === 'primaryMarginV') setPrimaryMarginVDraft(outcome.draft);
      else setSecondaryMarginVDraft(outcome.draft);
      if (outcome.action === 'unchanged' || outcome.action === 'ignored') return;
      if (outcome.action === 'clear') {
        updateStyle((s) => {
          const next: AssStyleConfig = { ...s };
          delete next[field];
          return next;
        });
        return;
      }
      updateStyle((s) => ({ ...s, [field]: outcome.value }));
    },
    [config.style, updateStyle],
  );

  const handlePrevCue = () => {
    if (!currentFile || currentFile.cues.length === 0) return;
    const earlier = currentFile.cues.filter((c) => c.start < effectiveScrubMs - 1);
    const prev = earlier.length
      ? earlier.reduce((a, b) => (b.start > a.start ? b : a))
      : null;
    const earliest = currentFile.cues.reduce((a, b) => (b.start < a.start ? b : a));
    const target = prev ?? earliest;
    if (videoSource) {
      void jumpVideoToCueMs(target.start, target.end);
      return;
    }
    setPlaying(false);
    setScrubMs(target.start);
  };

  const handleNextCue = () => {
    if (!currentFile || currentFile.cues.length === 0) return;
    const later = currentFile.cues.filter((c) => c.start > effectiveScrubMs + 1);
    const next = later.length ? later.reduce((a, b) => (b.start < a.start ? b : a)) : null;
    const latest = currentFile.cues.reduce((a, b) => (b.start > a.start ? b : a));
    const target = next ?? latest;
    if (videoSource) {
      void jumpVideoToCueMs(target.start, target.end);
      return;
    }
    setScrubMs(target.start);
  };

  const handleTogglePlay = useCallback(() => {
    if (!currentFile || currentFile.cues.length === 0) return;
    if (!playing && scrubMs >= totalMs - 1) setScrubMs(0);
    setPlaying((p) => !p);
  }, [currentFile, playing, scrubMs, totalMs]);

  useEffect(() => {
    scrubMsRef.current = scrubMs;
  }, [scrubMs]);

  useEffect(() => {
    if (!videoSource) return;
    queueMicrotask(() => setPlaying(false));
  }, [videoSource]);

  useEffect(() => {
    if (!playing || videoSource) return;
    const timer = window.setInterval(() => {
      const next = Math.min(totalMs, scrubMsRef.current + 100);
      scrubMsRef.current = next;
      setScrubMs(next);
      if (next >= totalMs) setPlaying(false);
    }, 100);
    return () => window.clearInterval(timer);
  }, [playing, totalMs, videoSource]);

  useEffect(() => {
    if (!playing || videoSource) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPlaying(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playing, videoSource]);

  const handleDownloadFile = useCallback((file: ImportedAssFile) => {
    if (file.cues.length === 0) return;
    const baseName = normalizeBaseName(file.name);
    const assText = exportAssFile(
      { name: `${baseName}.srt`, cues: file.cues },
      config,
      { sortByStartTime },
    );
    const outName = `${baseName}.ass`;
    triggerBlobDownload(outName, new Blob([assText], { type: 'text/plain;charset=utf-8' }));
    pushToast(`已下载 ${outName}（UTF-8 BOM + CRLF）`, 'ok');
  }, [config, sortByStartTime, pushToast]);

  const handleDownloadCurrent = useCallback(() => {
    if (!currentFile) return;
    handleDownloadFile(currentFile);
  }, [currentFile, handleDownloadFile]);

  const handleDownloadAllZip = useCallback(async () => {
    const valid = files.filter((f) => f.cues.length > 0);
    if (valid.length === 0) {
      pushToast('没有可转换的文件', 'err');
      return;
    }
    const zip = new JSZip();
    const usedNames = new Set<string>();
    for (const f of valid) {
      const baseName = normalizeBaseName(f.name);
      let filename = `${baseName}.ass`;
      let suffixIndex = 2;
      while (usedNames.has(filename)) {
        filename = `${baseName}_${suffixIndex++}.ass`;
      }
      usedNames.add(filename);
      const assText = exportAssFile({ name: `${baseName}.srt`, cues: f.cues }, config, {
        sortByStartTime,
      });
      zip.file(filename, assText);
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    triggerBlobDownload('ass_output.zip', blob);
    pushToast(`已打包下载 ${valid.length} 个 ASS 文件（UTF-8 BOM + CRLF）`, 'ok');
  }, [files, config, sortByStartTime, pushToast]);

  // 跨页接力 ③ → ④：把当前/全部有效 ASS 写入第 4 步槽位后跳转。
  const handleSendToPgs = useCallback(async () => {
    const valid = files.filter((f) => f.cues.length > 0);
    const targets =
      valid.length > 1 || !currentFile || currentFile.cues.length === 0
        ? valid
        : [currentFile];
    if (targets.length === 0) {
      pushToast('没有可送入第 4 步的有效字幕，请先导入 .srt', 'err');
      return;
    }
    const pipelineFiles = targets.map((f) => {
      const assText = exportAssFile({ name: f.name, cues: f.cues }, config, {
        sortByStartTime,
      });
      return createPipelineFile({
        fileName: f.name,
        content: assText,
        sourceStep: 'srt-to-ass',
        cueCount: f.cues.length,
        format: 'ass',
      });
    });
    const { persisted } = await stageFilesForStep('ass-to-pgs', pipelineFiles);
    if (!persisted) {
      pushToast(
        '当前浏览器禁用本地存储，中转 ASS 仅在本次会话内存有效；请保持本页面不要刷新。',
        'info',
      );
    }
    pushToast(`已将 ${pipelineFiles.length} 个 ASS 文件送入第 4 步 ASS 转 PGS`, 'ok');
    navigate('/ass-to-pgs');
  }, [config, currentFile, files, pushToast, navigate, sortByStartTime]);

  const resetDefaultStyles = useCallback(() => {
    const next = createDefaultAssConfig('default');
    setConfig(next);
    setActivePreset('default');
    setIsDraft(false);
    persistConfig(next, 'default', false, true);
    pushToast('已恢复默认样式', 'ok');
  }, [persistConfig, pushToast]);


  const handleDeviceChange = useCallback((id: PreviewDeviceId) => {
    // 仅改预览偏好，绝不触碰 config.style.resX/resY 与持久化的 ASS 配置。
    setPreviewPref((prev) => ({
      ...prev,
      device: id,
      fit: supportsFitToggle(id) ? prev.fit : 'contain',
    }));
  }, []);

  const handleFitChange = useCallback((fit: PreviewFit) => {
    setPreviewPref((prev) => (supportsFitToggle(prev.device) ? { ...prev, fit } : prev));
  }, []);

  const handleCanvasModeChange = useCallback((mode: SubtitleCanvasMode) => {
    // 仅切换预览画布模式，绝不静默改写 config.style.resX/resY。
    setPreviewPref((prev) => ({ ...prev, canvasMode: mode }));
  }, []);

  const handleToggleSafe = useCallback(() => {
    setPreviewPref((prev) => ({ ...prev, safe: !resolveSafeArea(prev) }));
  }, []);

  const handleSourcePresetChange = useCallback((id: SourcePresetId) => {
    // 仅切换预览片源，绝不静默改写 config.style.resX/resY。
    setPreviewPref((prev) => ({ ...prev, sourcePreset: id }));
  }, []);

  const handleCustomSourceCommit = useCallback((axis: 'width' | 'height', value: number) => {
    setPreviewPref((prev) =>
      axis === 'width'
        ? {
            ...prev,
            sourcePreset: 'custom',
            customSourceW: clampSourceDimension(
              value,
              SOURCE_MIN_WIDTH,
              SOURCE_MAX_WIDTH,
              prev.customSourceW,
            ),
          }
        : {
            ...prev,
            sourcePreset: 'custom',
            customSourceH: clampSourceDimension(
              value,
              SOURCE_MIN_HEIGHT,
              SOURCE_MAX_HEIGHT,
              prev.customSourceH,
            ),
          },
    );
  }, []);

  const commitCustomSourceDraft = useCallback(
    (axis: 'width' | 'height', raw: string) => {
      const value = Number(raw);
      const valid = raw.trim() !== '' && Number.isFinite(value) && value > 0;
      if (!valid) {
        if (axis === 'width') setCustomSourceWDraft(String(previewPref.customSourceW));
        else setCustomSourceHDraft(String(previewPref.customSourceH));
        return;
      }
      const clamped =
        axis === 'width'
          ? clampSourceDimension(
              value,
              SOURCE_MIN_WIDTH,
              SOURCE_MAX_WIDTH,
              previewPref.customSourceW,
            )
          : clampSourceDimension(
              value,
              SOURCE_MIN_HEIGHT,
              SOURCE_MAX_HEIGHT,
              previewPref.customSourceH,
            );
      if (axis === 'width') setCustomSourceWDraft(String(clamped));
      else setCustomSourceHDraft(String(clamped));
      handleCustomSourceCommit(axis, value);
    },
    [
      handleCustomSourceCommit,
      previewPref.customSourceW,
      previewPref.customSourceH,
    ],
  );

  const handleToggleCoords = useCallback(() => {
    setPreviewPref((prev) => ({ ...prev, showCoords: !prev.showCoords }));
  }, []);

  const syncPlayResToSource = useCallback(() => {
    const hint = getRecommendedFontHint(effectiveCanvas.width, effectiveCanvas.height);
    const nextStyle: AssConversionConfig['style'] = {
      ...config.style,
      resX: effectiveCanvas.width,
      resY: effectiveCanvas.height,
      zh: { ...config.style.zh, fontSize: hint.zh },
      other: { ...config.style.other, fontSize: hint.other },
    };
    const next: AssConversionConfig = {
      ...config,
      style: nextStyle,
      lyric: applyLyricHint(config.lyric, nextStyle),
    };
    setIsDraft(true);
    setConfig(next);
    persistConfig(next, activePreset, true);
    pushToast(
      `已同步 PlayRes 为 ${effectiveCanvas.width}×${effectiveCanvas.height}，推荐字号 ${hint.zh} / ${hint.other}`,
      'ok',
    );
  }, [
    activePreset,
    config,
    effectiveCanvas.width,
    effectiveCanvas.height,
    persistConfig,
    pushToast,
  ]);

  const toggleGroup = useCallback((key: keyof typeof openGroups) => {
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const isCurrentLyric = Boolean(
    activeCue && config.lyric.enabled && isLyricCue(activeCue, config.lyric.symbols),
  );
  const activePos = isCurrentLyric ? config.lyric.position : config.style;
  const activeZhStyle = isCurrentLyric ? config.lyric.zh : config.style.zh;
  const activeOtherStyle = isCurrentLyric ? config.lyric.other : config.style.other;

  const align = activePos.align;
  const justifyContent = align >= 7 ? 'flex-start' : align >= 4 ? 'center' : 'flex-end';
  const alignItems = [1, 4, 7].includes(align)
    ? 'flex-start'
    : [3, 6, 9].includes(align)
      ? 'flex-end'
      : 'center';
  const textAlign: CSSProperties['textAlign'] = [1, 4, 7].includes(align)
    ? 'left'
    : [3, 6, 9].includes(align)
      ? 'right'
      : 'center';

  const activeSplit = activeCue ? splitCue(activeCue) : { zh: null, other: null };
  const validFiles = files.filter((f) => f.cues.length > 0);
  const hasValidFiles = validFiles.length > 0;
  const isBatchMode = validFiles.length > 1;
  const firstValidFileName = validFiles[0]?.name ?? '';

  const invalidColorToast = useCallback(
    () => pushToast('颜色格式应为 #RRGGBB', 'err'),
    [pushToast],
  );

  // 顶栏操作通过 ref 读取最新闭包，避免样式滑块变动导致高频重注入
  const headerHandlersRef = useRef({
    downloadPrimary: () => {},
    downloadAll: () => {},
    sendToPgs: () => {},
    loadDemo: () => {},
    clearAll: () => {},
    resetStyles: () => {},
  });

  useEffect(() => {
    headerHandlersRef.current = {
      downloadPrimary: () => {
        // 单文件模式下若当前选中为坏文件，回退导出第一个有效文件，绝不静默无反应
        const target =
          !isBatchMode && currentFile && currentFile.cues.length > 0
            ? currentFile
            : validFiles[0];
        if (target) handleDownloadFile(target);
        else pushToast('没有可转换的文件', 'err');
      },
      downloadAll: () => void handleDownloadAllZip(),
      sendToPgs: () => void handleSendToPgs(),
      loadDemo: loadDemoBilingual,
      clearAll: clearAllFiles,
      resetStyles: resetDefaultStyles,
    };
  });

  // 本页向全局顶栏注入主导出操作与「···」次级操作。
  useEffect(() => {
    setHeaderActions({
      ownerPath: '/srt-to-ass',
      primary: (
        <div className="flex items-center gap-2">
          {isBatchMode && (
            <button
              type="button"
              disabled={!currentFile || currentFile.cues.length === 0}
              title={
                !currentFile || currentFile.cues.length === 0
                  ? '当前选中的文件没有可转换的字幕条目'
                  : '仅导出当前选中的单个文件（.ass）'
              }
              onClick={handleDownloadCurrent}
              className="rounded-md border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:cursor-not-allowed disabled:border-line-soft disabled:text-fg-faint disabled:opacity-30"
            >
              下载当前
            </button>
          )}
          <button
            type="button"
            disabled={!hasValidFiles}
            title={
              !hasValidFiles
                ? '请先导入至少 1 个有效 .srt 文件后再送入第 4 步'
                : '将当前/全部有效 ASS 写入第 4 步队列并打开 ASS 转 PGS'
            }
            onClick={() => headerHandlersRef.current.sendToPgs()}
            className="rounded-md border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:cursor-not-allowed disabled:border-line-soft disabled:text-fg-faint disabled:opacity-30"
          >
            送入第 4 步 →
          </button>
          <button
            type="button"
            disabled={!hasValidFiles}
            title={
              !hasValidFiles
                ? '请先导入至少 1 个有效 .srt 文件后再导出'
                : isBatchMode
                  ? `将 ${validFiles.length} 个文件分别转换为 ASS 并打包为 ZIP`
                  : currentFile && currentFile.cues.length > 0
                    ? '导出当前文件的 ASS（UTF-8 BOM + CRLF）'
                    : `当前选中的文件无有效字幕，将改为导出 ${firstValidFileName}`
            }
            onClick={() => {
              if (isBatchMode) headerHandlersRef.current.downloadAll();
              else headerHandlersRef.current.downloadPrimary();
            }}
            className="rounded-md bg-accent px-4 py-1.5 text-[0.8125rem] font-semibold text-accent-ink transition-colors enabled:hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-transparent disabled:text-fg-faint disabled:opacity-30"
          >
            {isBatchMode ? '导出全部 ZIP' : '导出 ASS'}
          </button>
        </div>
      ),
      menu: [
        { label: '载入示例字幕', onSelect: () => headerHandlersRef.current.loadDemo() },
        ...(files.length > 0
          ? [
              {
                label: '清空文件列表',
                onSelect: () => headerHandlersRef.current.clearAll(),
              },
            ]
          : []),
        {
          label: '重置默认样式',
          onSelect: () => headerHandlersRef.current.resetStyles(),
        },
      ],
    });
  }, [
    hasValidFiles,
    isBatchMode,
    validFiles.length,
    firstValidFileName,
    currentFile,
    files.length,
    handleDownloadCurrent,
    setHeaderActions,
  ]);

  // 卸载时仅清理本页注入的顶栏操作，避免快速切页误清新页按钮
  useEffect(() => () => clearHeaderActions('/srt-to-ass'), [clearHeaderActions]);

  // 描边/阴影按真实视频像素修正（ScaledBorderAndShadow: no）。
  // letterbox 模式下字幕层横跨含黑边屏幕，缩放基准改为屏幕高度。
  const isLetterboxCanvas = canvasMode === 'letterbox';
  const previewMockHeight = isLetterboxCanvas
    ? screenMockHeight > 0
      ? screenMockHeight
      : screenBox.height
    : mockHeight;
  const outlineScale = isLetterboxCanvas
    ? computePreviewScale(previewMockHeight, layout.screenPx[1])
    : computePreviewScale(mockHeight, layout.videoPxH);
  // 垂直边距/行距按画布实测高度换算为像素；未测到高度时退回导出 PlayRes。
  const effectiveH = previewMockHeight > 0 ? previewMockHeight : config.style.resY;
  const subtitleSpacing = computeSubtitleVerticalSpacing(
    activePos.marginV,
    activePos.gap,
    config.style.resY,
    effectiveH,
  );

  const zhMetrics = computeFontMetrics(activeZhStyle.fontSize, config.style.resY);
  const otherMetrics = computeFontMetrics(activeOtherStyle.fontSize, config.style.resY);
  const zhVerdict =
    zhMetrics.ratioPct < activeDevice.sizeHint.min
      ? '偏小'
      : zhMetrics.ratioPct > activeDevice.sizeHint.max
        ? '偏大'
        : '适中';
  const zhVerdictTone = zhVerdict === '适中' ? 'text-fg-dim' : 'text-accent';

  const playResAspectCheck = useMemo(
    () =>
      checkPlayResAspectMatch(
        config.style.resX,
        config.style.resY,
        effectiveCanvas.width,
        effectiveCanvas.height,
      ),
    [config.style.resX, config.style.resY, effectiveCanvas.width, effectiveCanvas.height],
  );
  const playResSynced =
    config.style.resX === effectiveCanvas.width && config.style.resY === effectiveCanvas.height;

  const coordHud = useMemo(
    () =>
      computeSubtitleCoordHud({
        style: {
          resX: config.style.resX,
          resY: config.style.resY,
          align: activePos.align,
          marginL: activePos.marginL,
          marginR: activePos.marginR,
          marginV: activePos.marginV,
          gap: activePos.gap,
          zhFontSize: activeZhStyle.fontSize,
          otherFontSize: activeOtherStyle.fontSize,
        },
        sourceDim,
        layout,
        measured: subtitleRects,
        lines: { zh: activeSplit.zh !== null, other: activeSplit.other !== null },
        canvasMode,
      }),
    [
      config.style.resX,
      config.style.resY,
      activePos.align,
      activePos.marginL,
      activePos.marginR,
      activePos.marginV,
      activePos.gap,
      activeZhStyle.fontSize,
      activeOtherStyle.fontSize,
      sourceDim,
      layout,
      subtitleRects,
      activeSplit.zh,
      activeSplit.other,
      canvasMode,
    ],
  );

  const fitLabel = layout.cropped
    ? '铺满裁切'
    : layout.fit === 'cover'
      ? '铺满'
      : '适应黑边';

  // 字幕可视区检查：picture 模式以 DOM 实测外框对比「裁切可视区 ∩ 安全区」；
  // letterbox 模式改为对比整块设备屏幕，黑边区只给中性提示、不当作错误。
  useEffect(() => {
    const video = videoMockRef.current;
    const screen = screenMockRef.current;
    const block = subtitleBlockRef.current;
    if (!video || !block || (isLetterboxCanvas && !screen)) {
      setClipWarning(null);
      setCanvasPlacementNotice(null);
      setSubtitleRects(null);
      return;
    }
    const vr = video.getBoundingClientRect();
    if (vr.width <= 0 || vr.height <= 0) {
      setClipWarning(null);
      setCanvasPlacementNotice(null);
      setSubtitleRects(null);
      return;
    }
    const br = block.getBoundingClientRect();
    if (br.width <= 0 || br.height <= 0) {
      setClipWarning(null);
      setCanvasPlacementNotice(null);
      setSubtitleRects(null);
      return;
    }
    setSubtitleRects({
      block: { left: br.left, top: br.top, width: br.width, height: br.height },
      video: { left: vr.left, top: vr.top, width: vr.width, height: vr.height },
    });

    if (isLetterboxCanvas && screen) {
      const sr = screen.getBoundingClientRect();
      const sides: string[] = [];
      if (br.left < sr.left - 0.5) sides.push('左');
      if (br.right > sr.right + 0.5) sides.push('右');
      if (br.top < sr.top - 0.5) sides.push('上');
      if (br.bottom > sr.bottom + 0.5) sides.push('下');
      setClipWarning(
        sides.length > 0
          ? `字幕超出${activeDevice.label}设备画面（${sides.join(' / ')}）`
          : null,
      );

      if (br.bottom <= vr.top + 0.5) {
        setCanvasPlacementNotice('字幕位于上黑边内（需播放器支持黑边渲染，PGS 烧录可保留）');
      } else if (br.top >= vr.bottom - 0.5) {
        setCanvasPlacementNotice('字幕位于下黑边内（需播放器支持黑边渲染，PGS 烧录可保留）');
      } else if (
        br.top < vr.top - 0.5 ||
        br.bottom > vr.bottom + 0.5 ||
        br.left < vr.left - 0.5 ||
        br.right > vr.right + 0.5
      ) {
        // 左右黑边（如 phone-land 竖屏/超宽片源）同样属于「跨越画面与黑边」。
        setCanvasPlacementNotice('字幕跨越画面与黑边（无黑边压制片源外挂 ASS 可能被裁切）');
      } else {
        setCanvasPlacementNotice(null);
      }
      return;
    }

    setCanvasPlacementNotice(null);
    const rect = checkRect;
    const left = vr.left + (vr.width * rect.x0) / 100;
    const right = vr.left + (vr.width * rect.x1) / 100;
    const top = vr.top + (vr.height * rect.y0) / 100;
    const bottom = vr.top + (vr.height * rect.y1) / 100;
    const sides: string[] = [];
    if (br.left < left - 0.5) sides.push('左');
    if (br.right > right + 0.5) sides.push('右');
    if (br.top < top - 0.5) sides.push('上');
    if (br.bottom > bottom + 0.5) sides.push('下');
    setClipWarning(
      sides.length > 0
        ? `字幕超出${activeDevice.label}${safeOn ? '安全区' : '可视区'}（${sides.join(' / ')}）`
        : null,
    );
  }, [
    checkRect,
    activeCue,
    isCurrentLyric,
    mockHeight,
    screenMockHeight,
    config,
    activeDevice.label,
    safeOn,
    layout,
    fontRenderVersion,
    isLetterboxCanvas,
    screenBox.width,
    screenBox.height,
  ]);

  const deviceOptions = useMemo(
    () =>
      PREVIEW_DEVICES.map((device) => ({
        id: device.id,
        label: device.label,
        sub: device.sub,
        title: `${device.label} · ${device.sub}`,
      })),
    [],
  );

  const sourceOptions = useMemo(
    () => [
      ...SOURCE_PRESETS.map((preset) => ({ id: preset.id, label: preset.label })),
      { id: 'custom' as const, label: '自定义' },
    ],
    [],
  );

  const videoHandlers = useMemo(
    () => ({
      onLoadedMetadata: onVideoLoadedMetadata,
      onTimeUpdate: onVideoTimeUpdate,
      onEnded: onVideoEnded,
      onError: onVideoError,
    }),
    [onVideoLoadedMetadata, onVideoTimeUpdate, onVideoEnded, onVideoError],
  );

  const videoPlayerBarProps = {
    onTogglePlay: toggleVideoPlayback,
    onSeek: seekVideoMs,
    seekHandlers: videoSeekHandlers,
    onPrevCue: handlePrevCue,
    onNextCue: handleNextCue,
    hasCues: hasSubtitleCues,
    fallbackDurationMs: totalMs,
    onBeforeClear: pauseVideoPlayback,
  };

  const subtitleLayer = (
    <div
      className="pointer-events-none absolute inset-0 flex flex-col"
      style={{
        justifyContent,
        alignItems,
        paddingLeft: `${(activePos.marginL / config.style.resX) * 100}%`,
        paddingRight: `${(activePos.marginR / config.style.resX) * 100}%`,
        paddingTop: align >= 7 ? `${subtitleSpacing.paddingPx}px` : '0px',
        paddingBottom: align <= 3 ? `${subtitleSpacing.paddingPx}px` : '0px',
      }}
    >
      {activeCue && (
        <div
          key={`subtitle-font-${fontRenderVersion}`}
          ref={subtitleBlockRef}
          className="flex max-w-full flex-col"
          style={{
            alignItems,
            gap: `${subtitleSpacing.gapPx}px`,
          }}
        >
          {activeSplit.zh !== null && (
            <div
              className="whitespace-pre-wrap break-words leading-[1.3]"
              style={{
                ...buildPreviewLineStyle(
                  activeZhStyle,
                  config.style.resY,
                  previewMockHeight,
                  outlineScale,
                  align,
                ),
                textAlign,
              }}
            >
              {stripTagsPlain(activeSplit.zh)}
            </div>
          )}
          {activeSplit.other !== null && (
            <div
              className="whitespace-pre-wrap break-words leading-[1.3]"
              style={{
                ...buildPreviewLineStyle(
                  activeOtherStyle,
                  config.style.resY,
                  previewMockHeight,
                  outlineScale,
                  align,
                ),
                textAlign,
              }}
            >
              {stripTagsPlain(activeSplit.other).split('\\N').join('\n')}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      className="relative flex min-h-0 flex-1 overflow-hidden compact:flex-col compact:overflow-y-auto"
      onDragEnter={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setIsDragging(true);
      }}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        dragDepthRef.current = Math.max(1, dragDepthRef.current);
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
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
      }}
      onDrop={(e) => {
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
      {/* 左侧栏：字幕文件、样式预设与样式分组（整栏自然滚动） */}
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
              {files.length > 0 && (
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

          {files.length === 0 ? (
            <div className="mt-3 space-y-1.5 text-[0.8125rem] leading-relaxed">
              <p className="text-fg-dim">还没有字幕文件</p>
              <p className="text-fg-faint">拖入 .srt 到窗口任意位置，或在右侧点击导入。</p>
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              {files.map((f) => {
                const isActive = f.id === selectedFileId;
                const lyricCount = f.cues.filter((c) =>
                  isLyricCue(c, config.lyric.symbols),
                ).length;
                return (
                  <div
                    key={f.id}
                    onClick={() => selectFileAndResetScrub(f)}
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
                        f.error ? 'bg-danger' : isActive ? 'bg-accent' : 'bg-ok',
                      ].join(' ')}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate text-[0.875rem] font-semibold text-fg">
                          {f.name}
                        </span>
                        <button
                          type="button"
                          aria-label={`移除 ${f.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeFile(f.id);
                          }}
                          className="rounded px-1.5 py-0.5 text-[0.8125rem] text-fg-dim opacity-0 transition-opacity hover:bg-danger/20 hover:text-danger group-hover:opacity-100"
                        >
                          ✕
                        </button>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[0.75rem] text-fg-dim">
                        {f.error ? (
                          <span className="rounded bg-danger/15 px-1.5 py-0.5 text-danger">
                            {f.error}
                          </span>
                        ) : (
                          <>
                            <span className="rounded bg-ok-dim px-1.5 py-0.5 font-medium text-ok-soft">
                              可转换
                            </span>
                            <span className="font-mono">{f.cues.length} 条</span>
                            {lyricCount > 0 && (
                              <span className="font-mono text-ok-soft">♪{lyricCount}</span>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 区块 2：样式预设 */}
        <section className="mt-5 border-t border-line-soft pt-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="text-[0.875rem] font-semibold text-fg">样式预设</h2>
              {isDraft && (
                <span
                  title="当前样式相对所选预设存在未保存修改"
                  className="rounded-full border border-accent/40 bg-accent-dim px-1.5 py-0.5 text-[0.65rem] font-medium text-accent"
                >
                  未保存修改
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={resetDefaultStyles}
              title="恢复默认内置预设与全部样式参数"
              className="shrink-0 text-[0.75rem] font-medium text-accent transition-colors hover:text-accent-hover"
            >
              恢复默认
            </button>
          </div>

          <div
            className="mt-3 flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="内置样式预设"
          >
            {BUILTIN_ASS_PRESET_IDS.map((presetId) => {
              const label = BUILTIN_ASS_PRESET_LABELS[presetId];
              const active = activePreset === presetId;
              const isDefault = defaultPresetId === presetId;
              return (
                <button
                  key={presetId}
                  type="button"
                  aria-pressed={active}
                  title={isDefault ? `${label}（默认预设）` : label}
                  onClick={() => applyPreset(presetId)}
                  className={[
                    'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[0.75rem] transition-colors',
                    active
                      ? 'border-accent bg-accent-dim font-semibold text-accent'
                      : 'border-line bg-elevated text-fg-dim hover:border-line-strong hover:text-fg',
                  ].join(' ')}
                >
                  <span>{label}</span>
                  {isDefault && (
                    <span
                      title="默认预设"
                      className="rounded bg-accent/15 px-1 py-0.5 text-[0.62rem] font-medium text-accent"
                    >
                      ★ 默认
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {customPresets.length > 0 && (
            <div
              className="mt-2 flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="自定义样式预设"
            >
              {customPresets.map((preset) => {
                const active = activePreset === preset.id;
                const isDefault = defaultPresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    title={isDefault ? `${preset.name}（自定义 · 默认预设）` : `${preset.name}（自定义预设）`}
                    onClick={() => applyPreset(preset.id)}
                    className={[
                      'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[0.75rem] transition-colors',
                      active
                        ? 'border-accent bg-accent-dim font-semibold text-accent'
                        : 'border-line bg-elevated text-fg-dim hover:border-line-strong hover:text-fg',
                    ].join(' ')}
                  >
                    <span>{preset.name}</span>
                    <span className="rounded bg-elevated-2 px-1 py-0.5 text-[0.62rem] font-normal text-fg-faint">
                      自定义
                    </span>
                    {isDefault && (
                      <span
                        title="默认预设"
                        className="rounded bg-accent/15 px-1 py-0.5 text-[0.62rem] font-medium text-accent"
                      >
                        ★
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              ref={saveAsButtonRef}
              type="button"
              onClick={openSaveAsDialog}
              title="将当前样式另存为新的自定义方案"
              className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.72rem] text-fg transition-colors hover:border-line-strong"
            >
              另存为新方案
            </button>
            <button
              type="button"
              disabled={!activeCustomPreset}
              onClick={handleSaveCurrentChanges}
              title={
                activeCustomPreset
                  ? `覆盖保存自定义方案「${activeCustomPreset.name}」`
                  : '仅自定义方案可原地保存，内置预设请使用「另存为新方案」'
              }
              className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.72rem] text-fg transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              保存当前修改
            </button>
            <button
              type="button"
              disabled={!activeCustomPreset}
              onClick={openRenameDialog}
              title={
                activeCustomPreset ? '重命名当前自定义方案' : '仅自定义方案可重命名'
              }
              className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.72rem] text-fg transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              重命名
            </button>
            <button
              type="button"
              disabled={!activeCustomPreset}
              onClick={openDeleteDialog}
              title={
                activeCustomPreset ? '删除当前自定义方案' : '仅自定义方案可删除，内置预设不可删除'
              }
              className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.72rem] text-danger transition-colors hover:border-danger/50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              删除
            </button>
            <button
              type="button"
              disabled={!canSetDefaultPreset}
              onClick={handleSetDefaultPreset}
              title={
                activePreset === defaultPresetId
                  ? '当前选中预设已是默认预设'
                  : canSetDefaultPreset
                    ? '将当前选中预设设为启动默认预设'
                    : '当前未关联已保存的自定义方案，无法设为默认'
              }
              className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.72rem] text-fg transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              {activePreset === defaultPresetId ? '当前为默认' : '设为默认'}
            </button>
          </div>

          {presetFeedback && (
            <div
              role="status"
              aria-live="polite"
              className="mt-2 inline-flex items-center rounded-full border border-ok-soft/40 bg-ok-dim px-2.5 py-1 text-[0.72rem] font-medium text-ok-soft"
            >
              {presetFeedback}
            </div>
          )}
        </section>

        {/* 区块 3：样式分组（跟随整栏自然滚动，无内嵌滚动抽屉） */}
        <section className="mt-5 border-t border-line-soft pt-5">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="text-[0.875rem] font-semibold text-fg">字幕样式</h2>
            <span className="text-[0.75rem] text-fg-dim">
              服务器字体：内置 {serverFontCounts.builtinCount} · 自定义{' '}
              {serverFontCounts.customCount}
            </span>
            <button
              type="button"
              disabled={loadingServerFonts}
              onClick={() => void loadServerFonts({ force: true, showToast: true })}
              className="rounded border border-line bg-elevated px-2 py-0.5 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:opacity-50"
            >
              {loadingServerFonts ? '刷新中…' : '刷新字体'}
            </button>
            {serverFontsError && (
              <span className="text-[0.75rem] text-accent" title={serverFontsError}>
                字体目录读取失败
              </span>
            )}
            {fontLoadError && (
              <span
                className="max-w-[18rem] truncate text-[0.75rem] text-accent"
                title={`字体加载失败：${fontLoadError}`}
              >
                字体加载失败：{fontLoadError}
              </span>
            )}
          </div>
          {isTauri && (
            <div className="mb-3 flex flex-wrap items-center gap-2 text-[0.75rem] text-fg-dim">
              <span className="text-fg-faint">自定义字体目录：</span>
              {customFontDirs.length > 0 ? (
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <code
                    title={customFontDirs[0]}
                    className="max-w-[22rem] truncate rounded border border-line bg-bg px-1.5 py-0.5 font-mono text-[0.7rem] text-accent"
                  >
                    {customFontDirs[0]}
                  </code>
                  {customFontDirs.length > 1 && (
                    <span
                      title={customFontDirs.slice(1).join('\n')}
                      className="rounded border border-line px-1.5 py-0.5 text-[0.68rem] text-fg-faint"
                    >
                      +{customFontDirs.length - 1} 安装目录
                    </span>
                  )}
                </span>
              ) : (
                <span className="text-fg-faint">
                  {appInfoLoading ? '读取中…' : '未获取到字体目录'}
                </span>
              )}
              <button
                type="button"
                disabled={fontDirAction !== null}
                onClick={() => void handleOpenCustomFontsDir()}
                className="rounded border border-line bg-elevated px-2 py-0.5 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:opacity-50"
              >
                {fontDirAction === 'open' ? '打开中…' : '打开字体目录'}
              </button>
              <button
                type="button"
                title="选择或更改自定义字体目录"
                disabled={fontDirAction !== null}
                onClick={() => void handleChangeCustomFontsDir()}
                className="rounded border border-line bg-elevated px-2 py-0.5 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:opacity-50"
              >
                {fontDirAction === 'change' ? '更改中…' : '更改目录'}
              </button>
              {isCustomFontsDirOverridden && (
                <button
                  type="button"
                  title={
                    defaultCustomFontsDir
                      ? `恢复默认目录：${defaultCustomFontsDir}`
                      : '恢复默认字体目录'
                  }
                  disabled={fontDirAction !== null}
                  onClick={() => void handleResetCustomFontsDir()}
                  className="rounded border border-line bg-elevated px-2 py-0.5 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:opacity-50"
                >
                  {fontDirAction === 'reset' ? '恢复中…' : '恢复默认'}
                </button>
              )}
              {openFontsDirError && (
                <span
                  role="alert"
                  className="max-w-[18rem] truncate text-[0.75rem] text-accent"
                  title={`打开字体目录失败：${openFontsDirError}`}
                >
                  打开字体目录失败
                </span>
              )}
            </div>
          )}
          <div>
            <AccordionSection
              title="中文字幕"
              meta="第一行 · 上方"
              open={openGroups.zh}
              onToggle={() => toggleGroup('zh')}
            >
              <LineStyleEditor
                sub={config.style.zh}
                serverFonts={serverFonts}
                customFontDirs={customFontDirs}
                preferredLang="zh"
                onUpdate={(patch) => updateStyle((s) => ({ ...s, zh: { ...s.zh, ...patch } }))}
                onInvalidColor={invalidColorToast}
              />
            </AccordionSection>

            <AccordionSection
              title="外语字幕"
              meta="第二行 · 下方"
              open={openGroups.other}
              onToggle={() => toggleGroup('other')}
            >
              <LineStyleEditor
                sub={config.style.other}
                serverFonts={serverFonts}
                customFontDirs={customFontDirs}
                preferredLang="other"
                onUpdate={(patch) => updateStyle((s) => ({ ...s, other: { ...s.other, ...patch } }))}
                onInvalidColor={invalidColorToast}
              />
            </AccordionSection>

            <AccordionSection
              title="位置与边距"
              open={openGroups.layout}
              onToggle={() => toggleGroup('layout')}
            >
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-[0.75rem] text-fg-dim">对齐方式</label>
                  <div className="flex gap-1.5">
                    {(
                      [
                        [8, '顶部居中'],
                        [2, '底部居中'],
                        [5, '画面居中'],
                      ] as Array<[number, string]>
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={config.style.align === val}
                        onClick={() => updateStyle((s) => ({ ...s, align: val }))}
                        className={[
                          'flex-1 rounded-md border py-1 text-[0.8125rem] transition-colors',
                          config.style.align === val
                            ? 'border-accent bg-accent-dim font-semibold text-accent'
                            : 'border-line bg-panel text-fg-dim hover:text-fg',
                        ].join(' ')}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="mb-0.5 block text-[0.75rem] text-fg-dim">垂直边距</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      aria-label="垂直边距"
                      min={0}
                      max={resolveMarginVSliderMax(config.style.resY)}
                      value={config.style.marginV}
                      onChange={(e) =>
                        updateStyle((s) => ({ ...s, marginV: Number(e.target.value) }))
                      }
                      className="min-w-0 flex-1"
                    />
                    <input
                      type="number"
                      aria-label="垂直边距（精确值）"
                      min={0}
                      max={resolveMarginVInputMax(config.style.resY)}
                      value={marginVDraft}
                      onChange={(e) => setMarginVDraft(e.target.value)}
                      onBlur={(e) => commitMarginVDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitMarginVDraft(e.currentTarget.value);
                        }
                      }}
                      className="w-[3.75rem] shrink-0 rounded border border-line bg-panel px-1.5 py-1 text-right font-mono text-[0.8125rem] text-fg"
                    />
                  </div>
                </div>

                {(config.style.bilingualSeparateLayers ||
                  config.style.primaryMarginV !== undefined ||
                  config.style.secondaryMarginV !== undefined) && (
                  <div>
                    <label className="mb-0.5 block text-[0.75rem] text-fg-dim">
                      双语独立垂直边距（留空自动计算）
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label
                          htmlFor="primary-margin-v"
                          className="mb-0.5 block text-[0.68rem] text-fg-faint"
                        >
                          中文垂直边距 (primaryMarginV)
                        </label>
                        <input
                          id="primary-margin-v"
                          type="number"
                          aria-label="中文垂直边距 (primaryMarginV)"
                          min={0}
                          max={BILINGUAL_MARGIN_OVERRIDE_MAX}
                          placeholder="自动"
                          value={primaryMarginVDraft}
                          onChange={(e) => setPrimaryMarginVDraft(e.target.value)}
                          onBlur={(e) =>
                            commitBilingualMarginOverride('primaryMarginV', e.currentTarget.value)
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitBilingualMarginOverride(
                                'primaryMarginV',
                                e.currentTarget.value,
                              );
                            }
                          }}
                          className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="secondary-margin-v"
                          className="mb-0.5 block text-[0.68rem] text-fg-faint"
                        >
                          外语垂直边距 (secondaryMarginV)
                        </label>
                        <input
                          id="secondary-margin-v"
                          type="number"
                          aria-label="外语垂直边距 (secondaryMarginV)"
                          min={0}
                          max={BILINGUAL_MARGIN_OVERRIDE_MAX}
                          placeholder="自动"
                          value={secondaryMarginVDraft}
                          onChange={(e) => setSecondaryMarginVDraft(e.target.value)}
                          onBlur={(e) =>
                            commitBilingualMarginOverride('secondaryMarginV', e.currentTarget.value)
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitBilingualMarginOverride(
                                'secondaryMarginV',
                                e.currentTarget.value,
                              );
                            }
                          }}
                          className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                        />
                      </div>
                    </div>
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-[0.75rem] text-fg-dim">两行间距</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      aria-label="两行间距"
                      min={0}
                      max={30}
                      value={config.style.gap}
                      onChange={(e) => updateStyle((s) => ({ ...s, gap: Number(e.target.value) }))}
                      className="flex-1"
                    />
                    <span className="w-8 text-right font-mono text-[0.8125rem] text-fg">
                      {config.style.gap}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[0.68rem] text-fg-faint">
                    仅预览（ASS 无独立行距字段）
                  </p>
                </div>

                <div className="flex items-start justify-between gap-2 rounded-md border border-line-soft bg-panel/40 px-2 py-1.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[0.8125rem] text-fg">超长行自动微缩</span>
                      <span
                        title="正常台词保持 100% 原字号，仅超长行自动轻微横向微缩防止折行顶翻中文"
                        aria-label="超长行自动微缩说明"
                        className="inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-line text-[0.65rem] text-fg-dim"
                      >
                        ?
                      </span>
                    </div>
                    <p className="mt-0.5 text-[0.68rem] leading-snug text-fg-faint">
                      正常台词保持 100% 原字号，仅超长行自动轻微横向微缩防止折行顶翻中文
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(config.style.autoFitLongLine)}
                    aria-label="超长行自动微缩"
                    title="正常台词保持 100% 原字号，仅超长行自动轻微横向微缩防止折行顶翻中文"
                    onClick={() =>
                      updateStyle((s) => ({ ...s, autoFitLongLine: !s.autoFitLongLine }))
                    }
                    className={[
                      'relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors',
                      config.style.autoFitLongLine
                        ? 'border-accent bg-accent'
                        : 'border-line bg-elevated-2',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform',
                        config.style.autoFitLongLine ? 'translate-x-[1.05rem]' : 'translate-x-0.5',
                      ].join(' ')}
                    />
                  </button>
                </div>

                <div className="flex items-start justify-between gap-2 rounded-md border border-line-soft bg-panel/40 px-2 py-1.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[0.8125rem] text-fg">
                        双语独立图层（中文 Layer 1 / 英文 Layer 0）
                      </span>
                      <span
                        title="开启后导出 Default + Secondary 双样式：中文与英文各自套用独立字体/字号/ScaleX，并分属不同图层与垂直位置"
                        aria-label="双语独立图层说明"
                        className="inline-flex h-4 w-4 shrink-0 cursor-help items-center justify-center rounded-full border border-line text-[0.65rem] text-fg-dim"
                      >
                        ?
                      </span>
                    </div>
                    <p className="mt-0.5 text-[0.68rem] leading-snug text-fg-faint">
                      开启后导出 Default（中文）与 Secondary（英文）双样式，双语字幕拆分为 Layer
                      1 / Layer 0 两行
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(config.style.bilingualSeparateLayers)}
                    aria-label="双语独立图层（中文 Layer 1 / 英文 Layer 0）"
                    title="开启后导出 Default + Secondary 双样式：中文与英文各自套用独立字体/字号/ScaleX，并分属不同图层与垂直位置"
                    onClick={() =>
                      updateStyle((s) => ({
                        ...s,
                        bilingualSeparateLayers: !s.bilingualSeparateLayers,
                      }))
                    }
                    className={[
                      'relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors',
                      config.style.bilingualSeparateLayers
                        ? 'border-accent bg-accent'
                        : 'border-line bg-elevated-2',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform',
                        config.style.bilingualSeparateLayers
                          ? 'translate-x-[1.05rem]'
                          : 'translate-x-0.5',
                      ].join(' ')}
                    />
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-0.5 block text-[0.75rem] text-fg-dim">左边距</label>
                    <input
                      type="number"
                      aria-label="左边距"
                      min={0}
                      max={resolveHorizontalMarginMax(config.style.resX)}
                      value={config.style.marginL}
                      onChange={(e) =>
                        updateStyle((s) => ({ ...s, marginL: Number(e.target.value) || 0 }))
                      }
                      className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                    />
                  </div>
                  <div>
                    <label className="mb-0.5 block text-[0.75rem] text-fg-dim">右边距</label>
                    <input
                      type="number"
                      aria-label="右边距"
                      min={0}
                      max={resolveHorizontalMarginMax(config.style.resX)}
                      value={config.style.marginR}
                      onChange={(e) =>
                        updateStyle((s) => ({ ...s, marginR: Number(e.target.value) || 0 }))
                      }
                      className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                    />
                  </div>
                </div>
              </div>
            </AccordionSection>

            <AccordionSection
              title="♪ 歌词样式"
              open={openGroups.lyric}
              onToggle={() => toggleGroup('lyric')}
            >
              <label className="mb-2.5 flex cursor-pointer items-center gap-2 text-[0.875rem] text-fg">
                <input
                  type="checkbox"
                  checked={config.lyric.enabled}
                  onChange={(e) => updateLyric((l) => ({ ...l, enabled: e.target.checked }))}
                />
                <span>启用歌词独立样式（Lyric）</span>
              </label>

              <fieldset
                disabled={!config.lyric.enabled}
                className={['min-w-0 space-y-2.5', config.lyric.enabled ? '' : 'opacity-45'].join(' ')}
              >
                <div>
                  <label className="mb-1 block text-[0.75rem] text-fg-dim">
                    检测符号（含任意一个即判定为歌词）
                  </label>
                  <input
                    type="text"
                    aria-label="歌词检测符号"
                    value={config.lyric.symbols}
                    onChange={(e) => updateLyric((l) => ({ ...l, symbols: e.target.value }))}
                    className="w-full rounded-md border border-line bg-panel px-2.5 py-1 text-[0.9375rem] text-fg"
                  />
                  <div className="mt-1.5 flex gap-1.5">
                    {['♪', '♩', '♫', '♬'].map((sym) => (
                      <button
                        key={sym}
                        type="button"
                        aria-label={`添加歌词符号 ${sym}`}
                        onClick={() => {
                          if (!config.lyric.symbols.includes(sym)) {
                            updateLyric((l) => ({ ...l, symbols: l.symbols + sym }));
                          }
                        }}
                        className="rounded border border-line bg-elevated-2 px-2.5 py-0.5 text-[0.9375rem] text-fg hover:border-accent/60"
                      >
                        {sym}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rounded-md border border-line-soft bg-bg/40 px-2 py-2">
                  <div className="mb-2 flex items-center gap-2 text-[0.8125rem] font-semibold text-ok-soft">
                    <span className="h-2 w-2 rounded-full bg-ok-soft" />
                    <span>中文歌词行 (lyric.zh)</span>
                  </div>
                  <LineStyleEditor
                    sub={config.lyric.zh}
                    serverFonts={serverFonts}
                    customFontDirs={customFontDirs}
                    preferredLang="zh"
                    onUpdate={(patch) =>
                      updateLyric((l) => ({ ...l, zh: { ...l.zh, ...patch } }))
                    }
                    onInvalidColor={invalidColorToast}
                  />
                </div>

                <div className="rounded-md border border-line-soft bg-bg/40 px-2 py-2">
                  <div className="mb-2 flex items-center gap-2 text-[0.8125rem] font-semibold text-ok-soft">
                    <span className="h-2 w-2 rounded-full bg-ok-soft" />
                    <span>外语歌词行 (lyric.other)</span>
                  </div>
                  <LineStyleEditor
                    sub={config.lyric.other}
                    serverFonts={serverFonts}
                    customFontDirs={customFontDirs}
                    preferredLang="other"
                    onUpdate={(patch) =>
                      updateLyric((l) => ({ ...l, other: { ...l.other, ...patch } }))
                    }
                    onInvalidColor={invalidColorToast}
                  />
                </div>

                <div className="rounded-md border border-line-soft bg-bg/40 px-2 py-2">
                  <div className="mb-2 flex items-center gap-2 text-[0.8125rem] font-semibold text-ok-soft">
                    <span className="h-2 w-2 rounded-full bg-ok-soft" />
                    <span>歌词位置与边距 (lyric.position)</span>
                  </div>
                  <p className="mb-2 text-[0.68rem] text-fg-faint">
                    中文歌词与外语歌词共用同一位置与边距。
                  </p>

                  <div className="mb-2">
                    <label className="mb-1 block text-[0.75rem] text-fg-dim">歌词对齐方式</label>
                    <div className="flex gap-1.5">
                      {(
                        [
                          [8, '顶部居中'],
                          [2, '底部居中'],
                          [5, '画面居中'],
                        ] as Array<[number, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          aria-pressed={config.lyric.position.align === val}
                          onClick={() =>
                            updateLyric((l) => ({
                              ...l,
                              position: { ...l.position, align: val },
                            }))
                          }
                          className={[
                            'flex-1 rounded-md border py-1 text-[0.8125rem] transition-colors',
                            config.lyric.position.align === val
                              ? 'border-accent bg-accent-dim font-semibold text-accent'
                              : 'border-line bg-panel text-fg-dim hover:text-fg',
                          ].join(' ')}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="mb-2">
                    <label className="mb-0.5 block text-[0.75rem] text-fg-dim">
                      歌词垂直边距
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="range"
                        aria-label="歌词垂直边距"
                        min={0}
                        max={resolveMarginVSliderMax(config.style.resY)}
                        value={config.lyric.position.marginV}
                        onChange={(e) =>
                          updateLyric((l) => ({
                            ...l,
                            position: { ...l.position, marginV: Number(e.target.value) },
                          }))
                        }
                        className="min-w-0 flex-1"
                      />
                      <input
                        type="number"
                        aria-label="歌词垂直边距（精确值）"
                        min={0}
                        max={resolveMarginVInputMax(config.style.resY)}
                        value={lyricMarginVDraft}
                        onChange={(e) => setLyricMarginVDraft(e.target.value)}
                        onBlur={(e) => commitLyricMarginVDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitLyricMarginVDraft(e.currentTarget.value);
                          }
                        }}
                        className="w-[3.75rem] shrink-0 rounded border border-line bg-panel px-1.5 py-1 text-right font-mono text-[0.8125rem] text-fg"
                      />
                    </div>
                  </div>

                  <div className="mb-2">
                    <label className="mb-0.5 block text-[0.75rem] text-fg-dim">
                      歌词两行间距
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="range"
                        aria-label="歌词两行间距"
                        min={0}
                        max={30}
                        value={config.lyric.position.gap}
                        onChange={(e) =>
                          updateLyric((l) => ({
                            ...l,
                            position: { ...l.position, gap: Number(e.target.value) },
                          }))
                        }
                        className="flex-1"
                      />
                      <span className="w-8 text-right font-mono text-[0.8125rem] text-fg">
                        {config.lyric.position.gap}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[0.68rem] text-fg-faint">
                      仅预览（ASS 无独立行距字段）
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="mb-0.5 block text-[0.75rem] text-fg-dim">
                        歌词左边距
                      </label>
                      <input
                        type="number"
                        aria-label="歌词左边距"
                        min={0}
                        max={resolveHorizontalMarginMax(config.style.resX)}
                        value={config.lyric.position.marginL}
                        onChange={(e) =>
                          updateLyric((l) => ({
                            ...l,
                            position: { ...l.position, marginL: Number(e.target.value) || 0 },
                          }))
                        }
                        className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                      />
                    </div>
                    <div>
                      <label className="mb-0.5 block text-[0.75rem] text-fg-dim">
                        歌词右边距
                      </label>
                      <input
                        type="number"
                        aria-label="歌词右边距"
                        min={0}
                        max={resolveHorizontalMarginMax(config.style.resX)}
                        value={config.lyric.position.marginR}
                        onChange={(e) =>
                          updateLyric((l) => ({
                            ...l,
                            position: { ...l.position, marginR: Number(e.target.value) || 0 },
                          }))
                        }
                        className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                      />
                    </div>
                  </div>
                </div>
              </fieldset>
            </AccordionSection>

            <AccordionSection
              title="高级设置"
              meta="分辨率 / 编码 / 排序"
              open={openGroups.advanced}
              onToggle={() => toggleGroup('advanced')}
            >
              <div className="space-y-3">
                <p className="rounded border border-accent/40 bg-accent-dim/40 px-2 py-1 text-[0.75rem] leading-relaxed text-accent">
                  此处修改的是导出 PlayRes，与上方「预览设备」互不影响。
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-0.5 block text-[0.75rem] text-fg-dim">分辨率宽</label>
                    <input
                      type="number"
                      aria-label="导出分辨率宽"
                      min={1}
                      value={resXDraft}
                      onChange={(e) => setResXDraft(e.target.value)}
                      onBlur={(e) => commitResolutionDraft('resX', e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitResolutionDraft('resX', e.currentTarget.value);
                        }
                      }}
                      className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                    />
                  </div>
                  <div>
                    <label className="mb-0.5 block text-[0.75rem] text-fg-dim">分辨率高</label>
                    <input
                      type="number"
                      aria-label="导出分辨率高"
                      min={1}
                      value={resYDraft}
                      onChange={(e) => setResYDraft(e.target.value)}
                      onBlur={(e) => commitResolutionDraft('resY', e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitResolutionDraft('resY', e.currentTarget.value);
                        }
                      }}
                      className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={syncPlayResToSource}
                    className={[
                      'rounded-md border px-2.5 py-1 text-[0.75rem] transition-colors',
                      playResSynced
                        ? 'border-line bg-panel text-fg-dim hover:border-line-strong hover:text-fg'
                        : 'border-accent bg-accent-dim font-semibold text-accent hover:bg-accent/20',
                    ].join(' ')}
                  >
                    套用{canvasMode === 'letterbox' ? '画布' : '片源'} {effectiveCanvas.width}×
                    {effectiveCanvas.height}
                  </button>
                  <span className="text-[0.7rem] text-fg-faint">
                    推荐字号 {getRecommendedFontHint(effectiveCanvas.width, effectiveCanvas.height).zh}{' '}
                    /{' '}
                    {getRecommendedFontHint(effectiveCanvas.width, effectiveCanvas.height).other}
                  </span>
                </div>
                <div>
                  <label className="mb-0.5 block text-[0.75rem] text-fg-dim">ASS 编码字段</label>
                  <select
                    aria-label="ASS 编码字段"
                    value={config.style.encoding}
                    onChange={(e) =>
                      updateStyle((s) => ({ ...s, encoding: Number(e.target.value) }))
                    }
                    className="w-full rounded border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                  >
                    <option value={1}>1 - Default</option>
                    <option value={134}>134 - GB2312（简体中文）</option>
                    <option value={136}>136 - BIG5（繁体中文）</option>
                    <option value={128}>128 - Shift-JIS（日文）</option>
                    <option value={0}>0 - ANSI</option>
                  </select>
                </div>

                <label
                  className="flex cursor-pointer items-start gap-2 border-t border-line-soft pt-3 text-[0.8125rem] leading-relaxed text-fg"
                  title="若第 1 页启用了歌词后置重排导致时间码非单调递增，勾选此项可在导出 ASS 前按开始时间重新排序"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={sortByStartTime}
                    onChange={(e) => setSortByStartTime(e.target.checked)}
                  />
                  <span>导出前按开始时间重新排序</span>
                </label>
              </div>
            </AccordionSection>
          </div>
        </section>
      </aside>

      {/* 右侧主区：页头 + 预览舞台 + 时间轴 */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden compact:overflow-visible">
        <header className="shrink-0 bg-panel px-7 pb-4 pt-5 compact:px-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="font-serif text-[1.5rem] font-bold tracking-tight text-fg">
                SRT 转 ASS
              </h1>
              <p className="mt-1 max-w-3xl text-[0.8125rem] leading-relaxed text-fg-dim">
                双语字幕与歌词样式实时预览，按设备安全区核对后导出 ASS。
              </p>
            </div>
            <span className="shrink-0 pb-1 font-mono text-[0.75rem] text-fg-faint">
              导出画布 {config.style.resX}×{config.style.resY} · UTF-8 BOM
            </span>
          </div>
        </header>

        {!hasValidFiles ? (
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
                支持多选，自动识别双语行与 UTF-8 / BOM / GBK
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
                  onClick={loadDemoBilingual}
                  className="rounded px-1.5 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-accent"
                >
                  载入示例预览样式
                </button>
              </div>

              <div className="mt-8 grid w-full max-w-[780px] grid-cols-2 gap-4 compact:grid-cols-1">
                <div className="rounded-xl border border-line-soft bg-[#1B1712]/85 p-4 text-left">
                  <div className="mb-2 text-[0.8125rem] font-semibold text-danger">
                    双语 SRT 输入
                  </div>
                  <pre className="whitespace-pre-wrap font-mono text-[0.75rem] leading-relaxed text-fg-dim">
{`1  00:00:05,000 --> 00:00:09,000
你好，欢迎来到字幕工坊双语样式工作台。
Hello, welcome to the bilingual ASS style workbench.

2  00:00:11,000 --> 00:00:15,500
你可以实时预览双语字幕与歌词样式效果。
You can preview bilingual styles and lyric styles in real time.`}
                  </pre>
                </div>

                <div className="rounded-xl border border-ok/35 bg-[#1B1712]/85 p-4 text-left">
                  <div className="mb-2 text-[0.8125rem] font-semibold text-ok">
                    ASS 样式输出（16:9 实时预览）
                  </div>
                  <div className="relative flex h-[6.25rem] flex-col items-center justify-end gap-1 overflow-hidden rounded-md border border-line-soft bg-[linear-gradient(160deg,#2B251B_0%,#12100C_100%)] px-3 pb-2.5">
                    <span
                      className="text-center text-[0.8125rem] font-semibold text-white"
                      style={{ textShadow: '0 0 2px #000, 1px 1px 0 #000, -1px -1px 0 #000' }}
                    >
                      你好，欢迎来到字幕工坊
                    </span>
                    <span
                      className="text-center text-[0.75rem] font-medium text-[#FFD166]"
                      style={{ textShadow: '0 0 2px #000, 1px 1px 0 #000, -1px -1px 0 #000' }}
                    >
                      Hello, welcome to the subtitle workshop.
                    </span>
                  </div>
                  <p className="mt-2 text-[0.72rem] leading-relaxed text-fg-dim">
                    Noto Sans SC 白字黑描边 · Roboto 哑金字 · 底部居中双行，边距与行距可调。
                  </p>
                </div>
              </div>
            </div>
          </div>
        ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-5 pt-3 pb-2.5 compact:flex-none compact:px-3 compact:pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[0.875rem] font-semibold text-fg">预览画布</span>
              <span className="rounded-full border border-line bg-elevated px-2 py-0.5 text-[0.6875rem] text-fg-dim">
                仅预览 · 不改变导出分辨率
              </span>
              {!previewHydrated && (
                <span className="text-[0.6875rem] text-fg-faint">正在恢复上次设备…</span>
              )}
            </div>

            <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
              <SegmentedRadioGroup
                label="预览设备"
                value={previewPref.device}
                options={deviceOptions}
                onChange={handleDeviceChange}
              />

              {supportsFitToggle(previewPref.device) && (
                <SegmentedRadioGroup
                  label="画面适应方式"
                  value={previewPref.fit}
                  options={PREVIEW_FIT_OPTIONS}
                  onChange={handleFitChange}
                />
              )}

              <button
                type="button"
                aria-pressed={safeOn}
                onClick={handleToggleSafe}
                className={[
                  'flex min-h-11 items-center gap-1.5 rounded-md border px-3 py-1 text-[0.8125rem] transition-colors',
                  safeOn
                    ? 'border-accent bg-accent-dim font-semibold text-accent'
                    : 'border-line bg-elevated text-fg-dim hover:border-line-strong hover:text-fg',
                ].join(' ')}
              >
                <span>安全区</span>
                <span aria-hidden="true" className="text-[0.6875rem]">
                  {safeOn ? '开' : '关'}
                </span>
              </button>

              <button
                type="button"
                aria-pressed={previewPref.showCoords}
                onClick={handleToggleCoords}
                title="显示坐标 HUD 与有效画面框"
                className={[
                  'flex min-h-11 items-center gap-1.5 rounded-md border px-3 py-1 text-[0.8125rem] transition-colors',
                  previewPref.showCoords
                    ? 'border-accent bg-accent-dim font-semibold text-accent'
                    : 'border-line bg-elevated text-fg-dim hover:border-line-strong hover:text-fg',
                ].join(' ')}
              >
                <span>坐标</span>
                <span aria-hidden="true" className="text-[0.6875rem]">
                  {previewPref.showCoords ? '开' : '关'}
                </span>
              </button>
            </div>
          </div>

          {/* 片源画幅工具条：只影响预览，绝不静默改写导出 PlayRes */}
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-elevated px-2.5 py-1.5">
            <label htmlFor="source-preset" className="text-[0.75rem] font-medium text-fg-dim">
              片源
            </label>
            <select
              id="source-preset"
              aria-label="片源画幅预设"
              value={previewPref.sourcePreset}
              onChange={(e) => handleSourcePresetChange(e.target.value as SourcePresetId)}
              className="min-h-9 rounded-md border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
            >
              {sourceOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>

            {previewPref.sourcePreset === 'custom' && (
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  aria-label="片源宽"
                  min={SOURCE_MIN_WIDTH}
                  max={SOURCE_MAX_WIDTH}
                  value={customSourceWDraft}
                  onChange={(e) => setCustomSourceWDraft(e.target.value)}
                  onBlur={(e) => commitCustomSourceDraft('width', e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitCustomSourceDraft('width', e.currentTarget.value);
                    }
                  }}
                  className="w-[4.75rem] rounded-md border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                />
                <span className="text-[0.75rem] text-fg-faint">×</span>
                <input
                  type="number"
                  aria-label="片源高"
                  min={SOURCE_MIN_HEIGHT}
                  max={SOURCE_MAX_HEIGHT}
                  value={customSourceHDraft}
                  onChange={(e) => setCustomSourceHDraft(e.target.value)}
                  onBlur={(e) => commitCustomSourceDraft('height', e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitCustomSourceDraft('height', e.currentTarget.value);
                    }
                  }}
                  className="w-[4.75rem] rounded-md border border-line bg-panel px-2 py-1 text-[0.8125rem] text-fg"
                />
                <span className="text-[0.6875rem] text-fg-faint">px</span>
              </div>
            )}

            <span className="rounded-full border border-line-soft bg-panel px-2 py-0.5 font-mono text-[0.6875rem] text-fg-dim">
              {canvasMode === 'letterbox'
                ? `画布 ${effectiveCanvas.width}×${effectiveCanvas.height}`
                : `${sourceDim.width}×${sourceDim.height} · ${sourceDim.aspectLabel}`}
            </span>

            <span aria-hidden="true" className="h-5 w-px bg-line-soft" />

            <label className="text-[0.75rem] font-medium text-fg-dim">字幕区域</label>
            <SegmentedRadioGroup
              label="字幕区域"
              value={canvasMode}
              options={CANVAS_MODE_OPTIONS}
              onChange={handleCanvasModeChange}
            />

            <button
              type="button"
              onClick={syncPlayResToSource}
              aria-label={`同步当前画布尺寸到 PlayRes（${effectiveCanvas.width}×${effectiveCanvas.height}）`}
              title={
                playResSynced
                  ? 'PlayRes 已与当前字幕画布一致，点击可重新套用推荐字号'
                  : `将导出 PlayRes 从 ${config.style.resX}×${config.style.resY} 同步为当前画布 ${effectiveCanvas.width}×${effectiveCanvas.height}`
              }
              className={[
                'flex min-h-9 items-center gap-1 rounded-md border px-2.5 py-1 text-[0.8125rem] transition-colors',
                playResSynced
                  ? 'border-line bg-panel text-fg-dim hover:border-line-strong hover:text-fg'
                  : 'border-accent bg-accent-dim font-semibold text-accent hover:bg-accent/20',
              ].join(' ')}
            >
              <span>
                同步到 PlayRes {effectiveCanvas.width}×{effectiveCanvas.height}
              </span>
              {!playResSynced && <span aria-hidden="true">↗</span>}
            </button>
          </div>

          {canvasMode === 'letterbox' && (
            <p className="rounded-lg border border-info/30 bg-info-dim/40 px-3 py-1.5 text-[0.72rem] leading-relaxed text-fg-dim">
              含黑边画布（适用于蓝光原盘烘焙黑边或后续 PGS 烧录；无黑边压制片源外挂 ASS
              需播放器开启黑边渲染）
            </p>
          )}

          <div
            ref={setStageNode}
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border border-line bg-[var(--stage)] p-3.5 compact:h-80 compact:flex-none compact:p-2"
          >
            {screenBox.width > 0 && screenBox.height > 0 ? (
              <div
                ref={setScreenMockNode}
                className="relative shrink-0 overflow-hidden bg-black"
                style={{ width: `${screenBox.width}px`, height: `${screenBox.height}px` }}
              >
                {/* 上下黑边读数：极低干扰，仅在黑边足够高时出现 */}
                {layout.bars.topPx > 4 && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center"
                    style={{ height: `${layout.bars.topPct}%` }}
                  >
                    <span className="rounded border border-white/5 bg-black/30 px-1.5 py-0.5 font-mono text-[0.625rem] text-white/35">
                      黑边 {Math.round(layout.bars.topPx)}px
                    </span>
                  </div>
                )}
                {layout.bars.bottomPx > 4 && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center"
                    style={{ height: `${layout.bars.bottomPct}%` }}
                  >
                    <span className="rounded border border-white/5 bg-black/30 px-1.5 py-0.5 font-mono text-[0.625rem] text-white/35">
                      黑边 {Math.round(layout.bars.bottomPx)}px
                    </span>
                  </div>
                )}

                {/* 片源视频框：字幕层、网格与安全区都挂在这里 */}
                <div
                  ref={setVideoNode}
                  className={[
                    'absolute left-1/2 top-1/2 overflow-hidden rounded-[2px] border border-line',
                    videoSource
                      ? 'bg-black'
                      : 'bg-[linear-gradient(160deg,var(--video-a)_0%,var(--video-b)_60%,var(--video-c)_100%)]',
                  ].join(' ')}
                  style={{
                    width: `${layout.videoBox.widthPct}%`,
                    height: `${layout.videoBox.heightPct}%`,
                    transform: 'translate(-50%, -50%)',
                  }}
                >
                  {videoSource && (
                    <>
                      {/* 始终挂载 <video>（冻结帧期间用 hidden 隐藏而非卸载）：
                          useVideoPlayback 恢复播放时依赖 videoRef.current 仍指向该节点。 */}
                      <video
                        ref={videoRef}
                        src={videoPlaybackSession?.url}
                        playsInline
                        preload="auto"
                        className={[
                          'pointer-events-none absolute inset-0 h-full w-full',
                          layout.fit === 'cover' ? 'object-cover' : 'object-contain',
                          videoHasFreezeFrame && !videoPlaybackSession?.url ? 'hidden' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        {...videoHandlers}
                      />
                      <canvas
                        ref={freezeCanvasRef}
                        aria-hidden="true"
                        className={[
                          'pointer-events-none absolute inset-0 h-full w-full transition-opacity duration-100',
                          layout.fit === 'cover' ? 'object-cover' : 'object-contain',
                          videoHasFreezeFrame ? 'opacity-100' : 'opacity-0',
                        ].join(' ')}
                      />
                    </>
                  )}
                  {!videoSource && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0"
                      style={{
                        backgroundImage:
                          'linear-gradient(var(--grid-line) 1px, transparent 1px), linear-gradient(90deg, var(--grid-line) 1px, transparent 1px)',
                        backgroundSize: '32px 32px',
                      }}
                    />
                  )}
                  {previewPref.showCoords && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 border border-accent/25"
                    />
                  )}

                  {!currentFile || currentFile.cues.length === 0 ? (
                    videoSource ? null : (
                      <div className="absolute inset-0 flex flex-col items-center justify-center overflow-y-auto p-5 text-center">
                        <div className="text-[1.0625rem] font-semibold text-fg">
                          {currentFile?.error ?? '该文件未解析到有效字幕条目'}
                        </div>
                        <p className="mt-1.5 max-w-md text-[0.875rem] text-fg-dim">
                          请重新检查该文件的编码与内容后再次导入。
                        </p>
                      </div>
                    )
                  ) : (
                    <>
                      {!videoSource && (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute left-1/2 top-[42%] flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-fg/15 bg-fg/5"
                        >
                          <div className="ml-1 h-0 w-0 border-y-[8px] border-l-[13px] border-y-transparent border-l-white/35" />
                        </div>
                      )}

                      {isCurrentLyric && (
                        <div className="pointer-events-none absolute left-3 top-2.5 flex items-center gap-2">
                          <span className="rounded bg-ok-soft/20 px-2 py-0.5 text-[0.75rem] font-semibold text-ok-soft">
                            ♪ 歌词独立样式生效中
                          </span>
                        </div>
                      )}

                      {/* 安全区框（默认仅 TV 开启，可对任意设备开启） */}
                      {safeOn && (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute border border-dashed border-accent/55"
                          style={{ inset: `${safeInsets.titleInsetPct}%` }}
                        >
                          <span className="absolute left-1 top-1 rounded bg-black/55 px-1 py-0.5 text-[0.625rem] text-accent/90">
                            字幕请落在内框内（示意）
                          </span>
                        </div>
                      )}

                      {canvasMode === 'picture' && subtitleLayer}
                    </>
                  )}
                </div>

                {/* letterbox：字幕层横跨整块屏幕（含黑边），高过画面框以便自由进入上下黑边 */}
                {canvasMode === 'letterbox' &&
                  currentFile &&
                  currentFile.cues.length > 0 &&
                  subtitleLayer}
              </div>
            ) : (
              <div className="text-[0.8125rem] text-fg-dim">正在测量预览画布…</div>
            )}
          </div>

          {videoSource && (!currentFile || currentFile.cues.length === 0) && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-lg border border-info/40 bg-info-dim/50 px-3 py-1.5 text-[0.75rem] leading-relaxed text-fg-dim"
            >
              <b className="font-semibold text-fg">未加载有效字幕：</b>
              {currentFile?.error ?? '该文件未解析到有效字幕条目'}
              。当前仅预览视频画面，导入包含有效字幕条目的文件后即可叠加字幕预览。
            </div>
          )}

          {/* 视口与字号读数 */}
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-elevated px-3 py-1.5 text-[0.75rem] leading-relaxed text-fg-dim"
          >
            <span>
              预览视口 <b className="font-medium text-fg">{activeDevice.label}</b>{' '}
              {layout.screenPx[0]}×{layout.screenPx[1]}（视频区{' '}
              {Math.round(layout.videoPx.width)}×{Math.round(layout.videoPx.height)}，{fitLabel}）
            </span>
            <span className="text-fg-faint">·</span>
            <span>
              导出 PlayRes {config.style.resX}×{config.style.resY}（未改）
            </span>
            <span className="text-fg-faint">·</span>
            <span>
              中文 {activeZhStyle.fontSize} → 约 {Math.round(zhMetrics.approxPx1080)}px · 占画面高{' '}
              {zhMetrics.ratioPct.toFixed(1)}%（<span className={zhVerdictTone}>{zhVerdict}</span>
              ） · 外语 {activeOtherStyle.fontSize} → 约{' '}
              {Math.round(otherMetrics.approxPx1080)}px · 占画面高{' '}
              {otherMetrics.ratioPct.toFixed(1)}%
            </span>
          </div>

          {previewPref.showCoords && (
            <div
              role="status"
              aria-live="polite"
              className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-line-soft bg-panel/70 px-3 py-1.5 font-mono text-[0.7rem] leading-relaxed text-fg-dim"
            >
              <span>
                片源 {sourceDim.width}×{sourceDim.height}（{sourceDim.aspectLabel}）
              </span>
              <span className="text-fg-faint">·</span>
              <span>
                导出 PlayRes {config.style.resX}×{config.style.resY}
                {playResSynced ? '（一致）' : '（未同步）'}
              </span>
              <span className="text-fg-faint">·</span>
              <span>
                Align {coordHud.playRes.align} · MarginV {coordHud.playRes.marginV}px · L/R{' '}
                {coordHud.playRes.marginL}/{coordHud.playRes.marginR}px
              </span>
              <span className="text-fg-faint">·</span>
              <span>
                字幕框 X {Math.round(coordHud.playRes.x)} / Y {Math.round(coordHud.playRes.y)} /{' '}
                {Math.round(coordHud.playRes.width)}×{Math.round(coordHud.playRes.height)}
              </span>
              <span className="text-fg-faint">·</span>
              <span>
                距{canvasMode === 'letterbox' ? '屏幕' : '画面'}底{' '}
                {Math.round(
                  canvasMode === 'letterbox'
                    ? coordHud.screen.bottomGapPx
                    : coordHud.source.bottomGapPx,
                )}
                px
              </span>
              <span className="text-fg-faint">·</span>
              <span>
                画布 {coordHud.screen.canvasW}×{coordHud.screen.canvasH} ·{' '}
                {canvasMode === 'letterbox' ? '含黑边' : '画面内'} ·{' '}
                <span
                  className={
                    coordHud.placement === 'out-of-canvas'
                      ? 'font-semibold text-danger'
                      : canvasMode === 'letterbox' && coordHud.placement !== 'in-picture'
                        ? 'font-semibold text-info'
                        : ''
                  }
                >
                  {coordHud.placement === 'in-picture'
                    ? '画面内'
                    : coordHud.placement === 'top-bar'
                      ? '上黑边内'
                      : coordHud.placement === 'bottom-bar'
                        ? '下黑边内'
                        : coordHud.placement === 'straddle'
                          ? '跨越画面与黑边'
                          : '超出画布'}
                </span>
              </span>
              {coordHud.screen.hasLetterbox && (
                <>
                  <span className="text-fg-faint">·</span>
                  <span>
                    黑边 上{Math.round(coordHud.screen.topBarPx)} / 下
                    {Math.round(coordHud.screen.bottomBarPx)} / 左
                    {Math.round(coordHud.screen.leftBarPx)} / 右
                    {Math.round(coordHud.screen.rightBarPx)}px
                  </span>
                </>
              )}
              {canvasMode === 'picture' && !coordHud.source.inPicture && (
                <>
                  <span className="text-fg-faint">·</span>
                  <span className="font-semibold text-danger">字幕超出片源画面</span>
                </>
              )}
              {canvasMode === 'letterbox' && !coordHud.inCanvas && (
                <>
                  <span className="text-fg-faint">·</span>
                  <span className="font-semibold text-danger">字幕超出设备画面</span>
                </>
              )}
            </div>
          )}

          {clipWarning && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-lg border border-danger/50 bg-danger-dim px-3 py-1.5 text-[0.75rem] text-danger-strong"
            >
              {clipWarning}：{resolveClipWarningHint(layout.cropped)}
            </div>
          )}

          {canvasPlacementNotice && !clipWarning && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-lg border border-info/40 bg-info-dim/50 px-3 py-1.5 text-[0.75rem] text-info"
            >
              {canvasPlacementNotice}
            </div>
          )}

          {!playResAspectCheck.matched && (
            <p className="rounded-lg border border-danger/40 bg-danger-dim/50 px-3 py-1.5 text-[0.75rem] leading-relaxed text-danger-strong">
              <b>比例不一致</b>：
              {canvasMode === 'letterbox' ? '含黑边画布' : '片源'} {effectiveCanvas.width}×
              {effectiveCanvas.height}（{playResAspectCheck.sourceAspectLabel}） vs 导出 PlayRes{' '}
              {config.style.resX}×{config.style.resY}（{playResAspectCheck.playResAspectLabel}），
              偏差 {(playResAspectCheck.ratioDiff * 100).toFixed(1)}%。播放器会按宽高各自拉伸字幕，
              建议点击「同步到 PlayRes」。
            </p>
          )}

          {/* 时间轴控制条 / 真实视频播放控制 */}
          {videoSource ? (
            <VideoPlayerBar {...videoPlayerBarProps} />
          ) : (
            <>
              <VideoPlayerBar {...videoPlayerBarProps} />
              <div className="flex shrink-0 flex-col gap-1.5">
                <div className="relative pt-1.5">
                  <div className="pointer-events-none absolute inset-x-0 top-0 h-2">
                    {currentFile?.cues.map((c, i) => (
                      <div
                        key={`${c.start}-${i}`}
                        className="absolute top-0 h-2 w-[3px] rounded-sm"
                        style={{
                          left: `${Math.min(100, (c.start / totalMs) * 100)}%`,
                          backgroundColor:
                            config.lyric.enabled && isLyricCue(c, config.lyric.symbols)
                              ? 'var(--ok-soft)'
                              : 'var(--accent)',
                          opacity: 0.7,
                        }}
                      />
                    ))}
                  </div>
                  <input
                    type="range"
                    aria-label="预览时间轴"
                    min={0}
                    max={totalMs}
                    step={1}
                    value={Math.min(scrubMs, totalMs)}
                    onChange={(e) => setScrubMs(Number(e.target.value))}
                    className="w-full cursor-pointer"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      title="上一条字幕"
                      onClick={handlePrevCue}
                      className="rounded-md border border-line bg-elevated px-2.5 py-1 text-[0.8125rem] text-fg hover:border-line-strong"
                    >
                      ‹ 上一条
                    </button>
                    <button
                      type="button"
                      title={playing ? '暂停' : '播放预览'}
                      aria-pressed={playing}
                      disabled={!currentFile || currentFile.cues.length === 0}
                      onClick={handleTogglePlay}
                      className={[
                        'rounded-md border px-3 py-1 text-[0.8125rem] transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                        playing
                          ? 'border-accent bg-accent-dim font-semibold text-accent'
                          : 'border-line bg-elevated text-fg hover:border-line-strong',
                      ].join(' ')}
                    >
                      {playing ? '暂停' : '播放'}
                    </button>
                    <button
                      type="button"
                      title="下一条字幕"
                      onClick={handleNextCue}
                      className="rounded-md border border-line bg-elevated px-2.5 py-1 text-[0.8125rem] text-fg hover:border-line-strong"
                    >
                      下一条 ›
                    </button>
                  </div>
                  <div className="font-mono text-[0.8125rem] text-fg">
                    {msToClock(scrubMs)} / {currentFile ? msToClock(totalMs) : '00:00:00'}
                  </div>
                </div>
              </div>
            </>
          )}

          {/* 当前时间点字幕拆解条 */}
          <div className="max-h-[4.75rem] shrink-0 overflow-y-auto rounded-lg border border-line bg-elevated px-3.5 py-2 text-[0.8125rem] leading-relaxed text-fg-dim">
            {activeCue ? (
              <div>
                <div className="flex items-center gap-2">
                  <b className="font-mono text-fg">
                    #{activeCueIndex} {msToClock(activeCue.start)} → {msToClock(activeCue.end)}
                  </b>
                  {isCurrentLyric && (
                    <span className="rounded bg-ok-soft/20 px-2 py-0.5 text-[0.75rem] font-semibold text-ok-soft">
                      歌词样式
                    </span>
                  )}
                </div>
                {activeSplit.zh !== null && (
                  <div>
                    <span className="mr-2 inline-block rounded bg-accent-dim px-1.5 py-0.5 text-[0.75rem] font-semibold text-accent">
                      中文
                    </span>
                    <span className="text-fg">{stripTagsPlain(activeSplit.zh)}</span>
                  </div>
                )}
                {activeSplit.other !== null && (
                  <div>
                    <span className="mr-2 inline-block rounded bg-info-dim px-1.5 py-0.5 text-[0.75rem] font-semibold text-info">
                      外语
                    </span>
                    <span className="text-fg">
                      {stripTagsPlain(activeSplit.other).split('\\N').join(' / ')}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <span>
                {currentFile
                  ? '当前时间点没有字幕显示，拖动时间轴或点击「上一条 / 下一条」查看。'
                  : '选择左侧文件或载入示例后，即可实时预览双语与歌词样式。'}
              </span>
            )}
          </div>
        </div>
        )}
      </main>

      {isDragging && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-bg/75 p-6 backdrop-blur-[1px]">
          <div className="rounded-2xl border-2 border-dashed border-accent/70 bg-panel/95 px-8 py-6 text-center shadow-[var(--shadow-modal)]">
            <div className="text-[1.125rem] font-semibold text-accent">松开即可导入 .srt</div>
            <p className="mt-1.5 text-[0.8125rem] text-fg-dim">
              支持一次拖入多个文件 · 自动识别 UTF-8 / BOM / GBK
            </p>
          </div>
        </div>
      )}

      {presetDialog?.kind === 'saveAs' && (
        <PresetModal
          title="另存为新方案"
          onClose={closePresetDialog}
          fallbackFocusRef={saveAsButtonRef}
          returnFocusTo={presetDialogReturnFocus}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              handleConfirmSaveAs();
            }}
          >
            <label
              htmlFor="save-as-preset-name"
              className="mb-1 block text-[0.75rem] text-fg-dim"
            >
              方案名称
            </label>
            <input
              id="save-as-preset-name"
              autoFocus
              type="text"
              value={presetDialog.name}
              placeholder="例如：4K 影院双语"
              onChange={(event) =>
                setPresetDialog({
                  kind: 'saveAs',
                  name: event.target.value,
                  error: null,
                })
              }
              className="w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] text-fg focus:border-accent"
            />
            {presetDialog.error && (
              <p role="alert" className="mt-1.5 text-[0.75rem] text-danger">
                {presetDialog.error}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={closePresetDialog}
                className="rounded-md border border-line bg-elevated px-3 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-fg"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-md bg-accent px-3 py-1 text-[0.8125rem] font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
              >
                保存
              </button>
            </div>
          </form>
        </PresetModal>
      )}

      {presetDialog?.kind === 'rename' && (
        <PresetModal
          title="重命名自定义方案"
          onClose={closePresetDialog}
          fallbackFocusRef={saveAsButtonRef}
          returnFocusTo={presetDialogReturnFocus}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              handleConfirmRename();
            }}
          >
            <label
              htmlFor="rename-preset-name"
              className="mb-1 block text-[0.75rem] text-fg-dim"
            >
              方案名称
            </label>
            <input
              id="rename-preset-name"
              autoFocus
              type="text"
              value={presetDialog.name}
              placeholder="例如：4K 影院双语"
              onChange={(event) =>
                setPresetDialog({
                  kind: 'rename',
                  presetId: presetDialog.presetId,
                  name: event.target.value,
                  error: null,
                })
              }
              className="w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[0.8125rem] text-fg focus:border-accent"
            />
            {presetDialog.error && (
              <p role="alert" className="mt-1.5 text-[0.75rem] text-danger">
                {presetDialog.error}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={closePresetDialog}
                className="rounded-md border border-line bg-elevated px-3 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-fg"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-md bg-accent px-3 py-1 text-[0.8125rem] font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
              >
                重命名
              </button>
            </div>
          </form>
        </PresetModal>
      )}

      {presetDialog?.kind === 'delete' && (
        <PresetModal
          title="删除自定义方案"
          onClose={closePresetDialog}
          fallbackFocusRef={saveAsButtonRef}
          returnFocusTo={presetDialogReturnFocus}
        >
          <p className="text-[0.8125rem] leading-relaxed text-fg-dim">
            确定要删除自定义方案「
            <span className="font-semibold text-fg">{presetDialog.name}</span>
            」吗？此操作无法撤销。
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              autoFocus
              onClick={closePresetDialog}
              className="rounded-md border border-line bg-elevated px-3 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:text-fg"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleConfirmDelete}
              className="rounded-md border border-danger/50 bg-danger-dim px-3 py-1 text-[0.8125rem] font-semibold text-danger-soft transition-colors hover:border-danger"
            >
              确认删除
            </button>
          </div>
        </PresetModal>
      )}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
