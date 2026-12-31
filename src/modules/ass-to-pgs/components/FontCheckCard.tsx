'use client';

import { useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '@/lib/clipboard';
import {
  openCustomFontsDir,
  pickCustomFontsDir,
  resetCustomFontsDir,
  setCustomFontsDir,
} from '@/lib/tauri';
import { useAppInfo } from '@/lib/useAppInfo';
import { clearServerFontCatalogCache } from '@/modules/ass-converter/fontLoader';
import type { PgsFontCheckResult } from '../lib/api';
import type { FontCheckSource, FontCheckStatus } from '../hooks/useFontCheck';

export type MissingFontStrategy = 'fallback' | 'guide' | 'ignore';

interface FontCheckCardProps {
  status: FontCheckStatus;
  result: PgsFontCheckResult | null;
  source: FontCheckSource;
  error: string | null;
  rescanning: boolean;
  serverCheckAvailable: boolean;
  onRecheck: () => void;
  onRescanFonts: () => void;
  strategy: MissingFontStrategy;
  onStrategyChange: (strategy: MissingFontStrategy) => void;
  fallbackFont: string;
  onFallbackChange: (font: string) => void;
  ignoreConfirmed: boolean;
  onIgnoreConfirmedChange: (checked: boolean) => void;
}

const SOURCE_LABEL: Record<string, string> = {
  builtin: '内置',
  custom: '自定义',
  system: '系统',
};

function ScrollAnchor() {
  // 供左栏「去设置 ↓」定位到缺失字体处理区
  return <span id="pgs-font-check-anchor" aria-hidden="true" className="block h-0 scroll-mt-24" />;
}

export function FontCheckCard({
  status,
  result,
  source,
  error,
  rescanning,
  serverCheckAvailable,
  onRecheck,
  onRescanFonts,
  strategy,
  onStrategyChange,
  fallbackFont,
  onFallbackChange,
  ignoreConfirmed,
  onIgnoreConfirmedChange,
}: FontCheckCardProps) {
  const {
    fontDirs: customFontDirs,
    isCustomFontsDirOverridden,
    defaultCustomFontsDir,
    updateAppInfo,
    isTauri,
    loading: appInfoLoading,
  } = useAppInfo();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [fontDirAction, setFontDirAction] = useState<'open' | 'change' | 'reset' | null>(null);
  const [openFontsDirError, setOpenFontsDirError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const missing = result?.missing ?? [];

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleCopyPath = (path: string) => {
    void copyTextToClipboard(path).then((ok) => {
      if (!ok) return;
      setCopiedPath(path);
      window.setTimeout(() => {
        setCopiedPath((current) => (current === path ? null : current));
      }, 1800);
    });
  };

  const handleOpenFontsDir = () => {
    if (!isTauri || fontDirAction !== null) return;
    setFontDirAction('open');
    setOpenFontsDirError(null);
    void openCustomFontsDir()
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setOpenFontsDirError(`打开字体目录失败：${message}`);
      })
      .finally(() => {
        if (mountedRef.current) {
          setFontDirAction((current) => (current === 'open' ? null : current));
        }
      });
  };

  const handleChangeFontsDir = () => {
    if (!isTauri || fontDirAction !== null) return;
    setFontDirAction('change');
    setOpenFontsDirError(null);
    void (async () => {
      try {
        const selected = await pickCustomFontsDir(customFontDirs[0]);
        if (selected === null) return;
        const nextInfo = await setCustomFontsDir(selected);
        clearServerFontCatalogCache();
        updateAppInfo(nextInfo);
        if (!mountedRef.current) return;
        onRecheck();
      } catch (error) {
        if (!mountedRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setOpenFontsDirError(`更改字体目录失败：${message}`);
      } finally {
        if (mountedRef.current) {
          setFontDirAction((current) => (current === 'change' ? null : current));
        }
      }
    })();
  };

  const handleResetFontsDir = () => {
    if (!isTauri || fontDirAction !== null) return;
    setFontDirAction('reset');
    setOpenFontsDirError(null);
    void (async () => {
      try {
        const nextInfo = await resetCustomFontsDir();
        clearServerFontCatalogCache();
        updateAppInfo(nextInfo);
        if (!mountedRef.current) return;
        onRecheck();
      } catch (error) {
        if (!mountedRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setOpenFontsDirError(`恢复默认字体目录失败：${message}`);
      } finally {
        if (mountedRef.current) {
          setFontDirAction((current) => (current === 'reset' ? null : current));
        }
      }
    })();
  };
  const matched = result?.matched ?? [];
  const customFonts = (result?.availableFonts ?? []).filter((font) => font.source === 'custom');
  // 内置字体默认优先展示中文字体 Noto Sans SC，便于「选择回退字体」直接命中。
  const builtinFonts = (result?.availableFonts ?? [])
    .filter((font) => font.source === 'builtin')
    .sort((a, b) => {
      const rank = (family: string) => (family === 'Noto Sans SC' ? 0 : 1);
      return rank(a.family) - rank(b.family) || a.family.localeCompare(b.family);
    });
  const systemFonts = (result?.availableFonts ?? []).filter((font) => font.source === 'system');

  return (
    <section
      id="pgs-font-check"
      aria-labelledby="pgs-font-heading"
      className="rounded-xl border border-line bg-panel p-4"
    >
      <ScrollAnchor />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="pgs-font-heading" className="text-[0.9375rem] font-semibold text-fg">
          字体预检
          {source === 'local' && (
            <span className="ml-2 rounded border border-accent/45 bg-accent-dim/50 px-1.5 py-0.5 text-[0.68rem] font-medium text-accent">
              本地比对
            </span>
          )}
        </h2>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onRecheck}
            disabled={status === 'loading'}
            className="rounded-md border border-line bg-transparent px-2.5 py-1 text-[0.72rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:opacity-50"
          >
            {status === 'loading' ? '预检中…' : '重新预检'}
          </button>
          <button
            type="button"
            onClick={onRescanFonts}
            disabled={rescanning}
            className="rounded-md border border-line bg-transparent px-2.5 py-1 text-[0.72rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:opacity-50"
          >
            {rescanning ? '扫描中…' : '重新扫描字体'}
          </button>
          {isTauri && (
            <>
              <button
                type="button"
                onClick={handleOpenFontsDir}
                disabled={fontDirAction !== null}
                className="rounded-md border border-line bg-transparent px-2.5 py-1 text-[0.72rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:opacity-50"
              >
                {fontDirAction === 'open' ? '打开中…' : '打开字体目录'}
              </button>
              <button
                type="button"
                title="选择或更改自定义字体目录"
                onClick={handleChangeFontsDir}
                disabled={fontDirAction !== null}
                className="rounded-md border border-line bg-transparent px-2.5 py-1 text-[0.72rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:opacity-50"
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
                  onClick={handleResetFontsDir}
                  disabled={fontDirAction !== null}
                  className="rounded-md border border-line bg-transparent px-2.5 py-1 text-[0.72rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:opacity-50"
                >
                  {fontDirAction === 'reset' ? '恢复中…' : '恢复默认'}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {openFontsDirError && (
        <p role="alert" className="mt-2 text-[0.72rem] leading-relaxed text-danger-strong">
          {openFontsDirError}
        </p>
      )}

      {!serverCheckAvailable && (
        <p className="mt-2 rounded-md border border-accent/30 bg-accent-dim/35 px-2.5 py-1.5 text-[0.72rem] leading-relaxed text-accent-soft">
          服务端字体预检不可用，已自动改用 /api/fonts 字体目录在本地比对；结果可能与渲染端略有差异。
        </p>
      )}
      {source === 'local' && serverCheckAvailable && (
        <p className="mt-2 text-[0.72rem] leading-relaxed text-fg-faint">
          服务端预检请求失败，已回退本地字体目录比对。
          {error ? `（${error}）` : ''}
        </p>
      )}
      {status === 'error' && error && (
        <p role="alert" className="mt-2 text-[0.72rem] leading-relaxed text-danger-strong">
          字体预检失败：{error}
        </p>
      )}

      {status === 'loading' && !result && (
        <p className="mt-3 rounded-lg border border-dashed border-line-soft px-3 py-4 text-center text-[0.75rem] text-fg-faint">
          正在分析 ASS 中的样式与 \fn 内联字体…
        </p>
      )}

      {result && (
        <div className="mt-3 grid gap-2.5 md:grid-cols-2">
          <div className="rounded-lg border border-line-soft bg-bg/50 px-2.5 py-2">
            <div className="flex items-center justify-between text-[0.75rem] font-semibold">
              <span className="text-ok-soft">✓ 已命中</span>
              <span className="font-mono text-fg-faint">{matched.length}</span>
            </div>
            {matched.length === 0 ? (
              <p className="mt-1.5 text-[0.72rem] text-fg-faint">未检测到已命中的字体</p>
            ) : (
              <ul className="mt-1.5 space-y-1">
                {matched.map((font) => (
                  <li
                    key={`${font.normalizedName}-${font.isVertical ? 'v' : 'h'}`}
                    className="flex items-start justify-between gap-2 text-[0.72rem] leading-snug"
                  >
                    <span className="min-w-0 break-all text-fg-dim">
                      {font.isVertical && (
                        <span className="mr-1 rounded bg-info-dim px-1 text-[0.65rem] text-info-soft">
                          @ 竖排
                        </span>
                      )}
                      {font.name}
                    </span>
                    {SOURCE_LABEL[font.source] ? (
                      <span className="shrink-0 rounded border border-line px-1 text-[0.65rem] text-fg-faint">
                        {SOURCE_LABEL[font.source]}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-lg border border-line-soft bg-bg/50 px-2.5 py-2">
            <div className="flex items-center justify-between text-[0.75rem] font-semibold">
              <span className={missing.length > 0 ? 'text-danger-strong' : 'text-fg-dim'}>
                {missing.length > 0 ? '▲ 缺失' : '✓ 无缺失'}
              </span>
              <span className="font-mono text-fg-faint">{missing.length}</span>
            </div>
            {missing.length === 0 ? (
              <p className="mt-1.5 text-[0.72rem] text-fg-faint">所有引用字体均可用</p>
            ) : (
              <ul className="mt-1.5 space-y-1">
                {missing.map((font) => (
                  <li
                    key={`${font.normalizedName}-${font.isVertical ? 'v' : 'h'}`}
                    className="text-[0.72rem] leading-snug"
                  >
                    <span className="break-all text-fg">{font.name}</span>
                    {font.isVertical && (
                      <span className="ml-1 rounded bg-info-dim px-1 text-[0.65rem] text-info-soft">
                        @ 竖排
                      </span>
                    )}
                    <span className="ml-1 text-fg-faint">
                      样式 {font.usages.styles.length} · 内联 {font.usages.inlineCount}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {missing.length > 0 && (
        <div
          role="radiogroup"
          aria-label="缺失字体处理方式"
          className="mt-3 rounded-lg border border-danger/35 bg-danger-dim/25 px-2.5 py-2.5"
        >
          <div className="text-[0.75rem] font-semibold text-fg">缺失字体处理（三选一）</div>

          <div className="mt-2 space-y-1.5">
            <button
              type="button"
              role="radio"
              aria-checked={strategy === 'fallback'}
              onClick={() => onStrategyChange('fallback')}
              className={[
                'flex w-full items-start gap-2 rounded-md border px-2 py-1.5 text-left text-[0.72rem] transition-colors',
                strategy === 'fallback'
                  ? 'border-accent/60 bg-accent-dim/45 text-fg'
                  : 'border-line-soft bg-bg/50 text-fg-dim hover:border-line',
              ].join(' ')}
            >
              <span aria-hidden="true" className="mt-0.5">
                {strategy === 'fallback' ? '◉' : '○'}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">选择回退字体</span>
                <span className="mt-0.5 block text-[0.68rem] text-fg-faint">
                  用同一字体替换全部缺失项，保留字号 / 颜色 / 描边。
                </span>
              </span>
            </button>

            {strategy === 'fallback' && (
              <select
                aria-label="回退字体"
                value={fallbackFont}
                onChange={(event) => onFallbackChange(event.target.value)}
                className="w-full rounded-md border border-line bg-bg px-2 py-1.5 text-[0.75rem] text-fg focus:border-accent"
              >
                <option value="">请选择回退字体…</option>
                {customFonts.length > 0 && (
                  <optgroup label="自定义字体">
                    {customFonts.map((font) => (
                      <option key={font.family} value={font.family}>
                        {font.family}
                      </option>
                    ))}
                  </optgroup>
                )}
                {builtinFonts.length > 0 && (
                  <optgroup label="内置字体">
                    {builtinFonts.map((font) => (
                      <option key={font.family} value={font.family}>
                        {font.family}
                      </option>
                    ))}
                  </optgroup>
                )}
                {systemFonts.length > 0 && (
                  <optgroup label="系统字体">
                    {systemFonts.map((font) => (
                      <option key={font.family} value={font.family}>
                        {font.family}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            )}

            <button
              type="button"
              role="radio"
              aria-checked={strategy === 'guide'}
              onClick={() => onStrategyChange('guide')}
              className={[
                'flex w-full items-start gap-2 rounded-md border px-2 py-1.5 text-left text-[0.72rem] transition-colors',
                strategy === 'guide'
                  ? 'border-accent/60 bg-accent-dim/45 text-fg'
                  : 'border-line-soft bg-bg/50 text-fg-dim hover:border-line',
              ].join(' ')}
            >
              <span aria-hidden="true" className="mt-0.5">
                {strategy === 'guide' ? '◉' : '○'}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">查看字体目录指引</span>
                <span className="mt-0.5 block text-[0.68rem] text-fg-faint">
                  把字体文件放入自定义字体目录后，点「重新扫描字体」。
                </span>
              </span>
            </button>

            {strategy === 'guide' && (
              <div className="rounded-md border border-line-soft bg-panel/70 px-2 py-2 text-[0.72rem] leading-relaxed text-fg-dim">
                {isTauri ? (
                  <>
                    <p>
                      将 .ttf / .otf / .ttc 字体放入以下任意目录后，点击「重新扫描字体」即可识别；同名时优先使用用户目录。
                    </p>
                    {customFontDirs.length > 0 ? (
                      <ul className="mt-1.5 space-y-1.5">
                        {customFontDirs.map((dir, index) => {
                          const label =
                            index === 0
                              ? isCustomFontsDirOverridden
                                ? '当前自定义目录（优先）'
                                : '用户目录（优先）'
                              : index === 1
                                ? '安装目录（兼容）'
                                : `兼容目录 ${index}`;
                          return (
                            <li key={`${dir}-${index}`}>
                              <div className="mb-0.5 text-[0.68rem] text-fg-faint">{label}</div>
                              <div className="flex items-center gap-1.5">
                                <code
                                  title={dir}
                                  className="min-w-0 flex-1 break-all rounded border border-line bg-bg px-1.5 py-1 font-mono text-[0.7rem] text-accent"
                                >
                                  {dir}
                                </code>
                                <button
                                  type="button"
                                  onClick={() => handleCopyPath(dir)}
                                  className="shrink-0 rounded border border-line px-1.5 py-1 text-[0.68rem] text-fg-dim transition-colors hover:text-accent"
                                >
                                  {copiedPath === dir ? '已复制' : '复制'}
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="mt-1.5 text-fg-faint">
                        {appInfoLoading
                          ? '正在读取自定义字体目录…'
                          : '未能读取自定义字体目录，请点击「打开字体目录」或检查应用信息。'}
                      </p>
                    )}
                  </>
                ) : (
                  <p>
                    浏览器预览模式下无法直接访问本地自定义字体目录；请在桌面客户端中查看并打开字体目录。
                  </p>
                )}
              </div>
            )}

            <label className="flex items-start gap-2 rounded-md border border-line-soft bg-bg/50 px-2 py-1.5 text-[0.72rem] text-fg-dim">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={ignoreConfirmed}
                onChange={(event) => {
                  onIgnoreConfirmedChange(event.target.checked);
                  if (event.target.checked) onStrategyChange('ignore');
                }}
              />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold text-fg">忽略缺失字体并继续</span>
                <span className="mt-0.5 block text-[0.68rem] text-fg-faint">
                  我确认：缺失项将由播放器默认字体渲染，可能与预览样式不一致。
                </span>
              </span>
            </label>

            {ignoreConfirmed && (
              <p
                role="alert"
                className="rounded-md border border-danger/40 bg-danger-dim/35 px-2 py-1.5 text-[0.7rem] leading-relaxed text-danger-strong"
              >
                注意：未映射的缺失字体会导致渲染失败（引擎会直接报 Missing the font）。
                建议改用「选择回退字体」，默认回退已优先选中内置中文字体 Noto Sans SC。
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
