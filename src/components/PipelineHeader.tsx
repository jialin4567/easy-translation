'use client';

import { Link, useLocation } from 'react-router-dom';
import { useEffect, useRef, useState } from 'react';
import { ConfigBackupModal } from './ConfigBackupModal';
import { McpSettingsModal } from './McpSettingsModal';
import { StepKey, UiScale, usePipelineUi } from './PipelineUiContext';
import {
  ensurePipelineStoreHydrated,
  usePipelineStore,
} from '@/modules/pipeline/store';

interface PipelineStepDef {
  key: StepKey;
  num: string;
  title: string;
  subtitle: string;
  href: string;
}

const STEPS: PipelineStepDef[] = [
  {
    key: 'clean',
    num: '1',
    title: '清理与审阅',
    subtitle: '听障清理 · 歌词后置',
    href: '/clean',
  },
  {
    key: 'translate',
    num: '2',
    title: '大模型翻译',
    subtitle: '双语对齐与导出',
    href: '/translate',
  },
  {
    key: 'srt-to-ass',
    num: '3',
    title: 'SRT 转 ASS',
    subtitle: '样式预览与导出',
    href: '/srt-to-ass',
  },
  {
    key: 'ass-to-pgs',
    num: '4',
    title: 'ASS 转 PGS',
    subtitle: '蓝光图形字幕',
    href: '/ass-to-pgs',
  },
];

const SCALE_OPTIONS: Array<{ value: UiScale; label: string }> = [
  { value: 1, label: '100%' },
  { value: 1.1, label: '110%' },
  { value: 1.25, label: '125%' },
];

export function PipelineHeader() {
  const pathname = useLocation().pathname;
  const { steps, uiScale, setUiScale, headerActions, clearHeaderActions } = usePipelineUi();
  const [configBackupOpen, setConfigBackupOpen] = useState(false);
  const [mcpSettingsOpen, setMcpSettingsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const mcpSettingsBusyRef = useRef(false);
  const pendingTranslateFiles = usePipelineStore((state) => state.queues.translate.length);
  const pendingAssFiles = usePipelineStore((state) => state.queues['srt-to-ass'].length);
  const pendingPgsFiles = usePipelineStore((state) => state.queues['ass-to-pgs'].length);

  useEffect(() => {
    void ensurePipelineStoreHydrated();
  }, []);

  // 离开注入页时清理该页遗留在上下文中的顶栏操作（归属校验，避免误清新页）
  useEffect(() => {
    if (headerActions?.ownerPath && headerActions.ownerPath !== pathname) {
      clearHeaderActions(headerActions.ownerPath);
    }
  }, [pathname, headerActions, clearHeaderActions]);

  // 路由切换时彻底收起「···」菜单，避免回退原页时幽灵弹出
  useEffect(() => {
    queueMicrotask(() => setMenuOpen(false));
  }, [pathname]);

  // 点击外部或按 Esc 关闭「···」浮层
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const closeConfigBackup = () => {
    setConfigBackupOpen(false);
    // 等弹窗完成卸载后再归还焦点，避免 ConfigBackupModal 的清理逻辑把焦点打回 body
    queueMicrotask(() => triggerRef.current?.focus());
  };

  const closeMcpSettings = () => {
    if (mcpSettingsBusyRef.current) return;
    setMcpSettingsOpen(false);
    queueMicrotask(() => triggerRef.current?.focus());
  };

  // 只有注入来源与当前路由一致时才渲染，杜绝跨页残留
  const injectedActions =
    headerActions && headerActions.ownerPath === pathname ? headerActions : null;

  return (
    <>
      <header className="shrink-0 border-b border-line bg-panel">
        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-6 px-6 py-3 compact:grid-cols-[1fr_auto] compact:gap-x-3 compact:gap-y-2.5 compact:px-4 compact:py-3">
          {/* 品牌：非 heading，保证每页只有一个 h1 */}
          <Link
            to="/clean"
            aria-label="字幕工坊 首页"
            onClick={() => setMenuOpen(false)}
            className="flex shrink-0 flex-col leading-tight"
          >
            <span className="font-serif text-[1.125rem] font-bold tracking-tight text-fg">
              字幕工坊
            </span>
            <span className="text-[0.75rem] text-fg-faint">本地运行 · 字幕处理流水线</span>
          </Link>

          {/* 四步进度：极简下划线式 Stepper（区分当前 / 已完成 / 待接收 / 未开始 / 开发中） */}
          <nav
            aria-label="字幕处理流水线进度"
            className="min-w-0 compact:order-3 compact:col-span-2 compact:row-start-2"
          >
            <ol className="flex list-none items-center justify-center gap-5 compact:justify-start compact:gap-3.5 compact:overflow-x-auto compact:pb-1 compact:snap-x">
              {STEPS.map((step) => {
                const isCurrent =
                  pathname === step.href || pathname.startsWith(`${step.href}/`);
                const stepInfo = steps[step.key];
                const isCompleted = stepInfo.completed;
                const pendingCount =
                  step.key === 'translate'
                    ? pendingTranslateFiles
                    : step.key === 'srt-to-ass'
                      ? pendingAssFiles
                      : step.key === 'ass-to-pgs'
                        ? pendingPgsFiles
                        : 0;

                const stateLabel = isCurrent
                  ? pendingCount > 0
                    ? `待接收 ${pendingCount} 个文件`
                    : stepInfo.fileCount > 0
                      ? `进行中 · ${stepInfo.fileCount} 个文件`
                      : '进行中'
                  : pendingCount > 0
                    ? `待接收 ${pendingCount} 个文件`
                    : isCompleted
                      ? `已完成 · ${stepInfo.fileCount} 个文件`
                      : '未开始';

                const dotClass = isCurrent
                  ? 'bg-accent text-accent-ink'
                  : isCompleted
                    ? 'border border-ok/70 bg-ok/15 text-ok-soft'
                    : pendingCount > 0
                      ? 'border border-accent/60 text-accent'
                      : 'border border-line-strong text-fg-dim';

                return (
                  <li key={step.href} className="shrink-0 compact:snap-start">
                    <Link
                      to={step.href}
                      aria-current={isCurrent ? 'step' : undefined}
                      title={`${step.title} · ${step.subtitle}（${stateLabel}）`}
                      onClick={() => setMenuOpen(false)}
                      className={[
                        'group flex min-w-[8.5rem] items-center gap-2.5 border-b-2 px-1.5 pb-2 pt-1 transition-colors',
                        isCurrent
                          ? 'border-accent'
                          : 'border-transparent hover:border-line-strong',
                      ].join(' ')}
                    >
                      <span
                        aria-hidden="true"
                        className={`flex h-[1.375rem] w-[1.375rem] shrink-0 items-center justify-center rounded-full font-mono text-[0.7rem] font-bold ${dotClass}`}
                      >
                        {isCompleted && !isCurrent ? '✓' : step.num}
                      </span>

                      <span className="flex min-w-0 flex-col leading-tight">
                        <span
                          className={`flex items-center gap-1.5 text-[0.875rem] font-semibold ${
                            isCurrent ? 'text-accent' : 'text-fg-dim group-hover:text-fg'
                          }`}
                        >
                          {step.title}
                          {pendingCount > 0 && !isCurrent ? (
                            <span className="rounded border border-accent/55 bg-accent-dim/80 px-1 py-px text-[0.65rem] font-semibold leading-none text-accent">
                              待接收 {pendingCount}
                            </span>
                          ) : null}
                        </span>
                        <span
                          className={`text-[0.75rem] ${
                            isCurrent ? 'text-accent/90' : 'text-fg-dim'
                          }`}
                        >
                          {stateLabel}
                        </span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ol>
          </nav>

          {/* 右侧：当前页注入的主操作 + 统一「···」更多菜单（界面缩放 / 配置备份） */}
          <div className="flex shrink-0 items-center justify-end gap-2 compact:order-2 compact:justify-self-end">
            {injectedActions?.primary}

            <div ref={menuRef} className="relative">
              <button
                ref={triggerRef}
                type="button"
                aria-label="更多操作与设置"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                title="更多操作与设置"
                onClick={() => setMenuOpen((current) => !current)}
                className="rounded-md border border-transparent px-2 py-1 text-[1.05rem] font-bold leading-none tracking-[0.08em] text-fg-dim transition-colors hover:border-line hover:bg-elevated hover:text-fg"
              >
                ···
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  aria-label="更多操作与设置"
                  className="absolute right-0 top-full z-50 mt-2 w-[15.5rem] rounded-xl border border-line bg-panel p-1.5 shadow-[var(--shadow-modal)]"
                >
                  {injectedActions?.menu?.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      role="menuitem"
                      disabled={item.disabled}
                      onClick={() => {
                        setMenuOpen(false);
                        item.onSelect();
                      }}
                      className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[0.8125rem] text-fg-dim transition-colors enabled:hover:bg-elevated enabled:hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {item.label}
                    </button>
                  ))}

                  {injectedActions?.menu && injectedActions.menu.length > 0 && (
                    <div className="my-1 border-t border-line-soft" />
                  )}

                  <div className="px-2.5 pb-1 pt-1 text-[0.7rem] font-medium text-fg-faint">
                    界面缩放
                  </div>
                  <div
                    role="group"
                    aria-label="界面缩放"
                    className="mx-1.5 mb-1 flex items-center gap-1 rounded-lg border border-line bg-elevated p-0.5"
                  >
                    {SCALE_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={uiScale === opt.value}
                        onClick={() => setUiScale(opt.value)}
                        className={[
                          'flex-1 rounded-md px-2 py-1 font-mono text-[0.75rem] transition-colors',
                          uiScale === opt.value
                            ? 'bg-accent font-semibold text-accent-ink'
                            : 'text-fg-dim hover:bg-elevated-2 hover:text-fg',
                        ].join(' ')}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <div className="my-1 border-t border-line-soft" />

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      setConfigBackupOpen(true);
                    }}
                    className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[0.8125rem] text-fg-dim transition-colors hover:bg-elevated hover:text-fg"
                  >
                    配置备份与导入导出
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      mcpSettingsBusyRef.current = false;
                      setMcpSettingsOpen(true);
                    }}
                    className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[0.8125rem] text-fg-dim transition-colors hover:bg-elevated hover:text-fg"
                  >
                    MCP 服务
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>
      {configBackupOpen && (
        <ConfigBackupModal open onClose={closeConfigBackup} />
      )}
      {mcpSettingsOpen && (
        <McpSettingsModal
          open
          onClose={closeMcpSettings}
          onBusyChange={(busy) => {
            mcpSettingsBusyRef.current = busy;
          }}
        />
      )}
    </>
  );
}
