'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  getLlmProxySettings,
  isTauriRuntime,
  LlmProxyMode,
  LlmProxySettingsUpdate,
  LlmProxySettingsView,
  updateLlmProxySettings,
} from '@/lib/tauri';

const LLM_PROXY_MODE_OPTIONS: ReadonlyArray<{ mode: LlmProxyMode; label: string }> = [
  { mode: 'direct', label: '直连' },
  { mode: 'system', label: '跟随系统代理' },
  { mode: 'custom', label: '自定义代理' },
];

export type LlmProxyUpdateOutcome =
  | { ok: true; view: LlmProxySettingsView }
  | { ok: false; error: string };

/** 已确认的全局代理视图缓存：只采用 Rust 成功返回的视图，绝不在请求前乐观写入。 */
let confirmedView: LlmProxySettingsView | null = null;
let confirmedRevision = 0;
let loadPromise: Promise<LlmProxyUpdateOutcome> | null = null;
let updateChain: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function publishConfirmedView(view: LlmProxySettingsView): void {
  confirmedView = { ...view };
  confirmedRevision += 1;
  notifyListeners();
}

export function getConfirmedLlmProxySettingsView(): LlmProxySettingsView | null {
  return confirmedView;
}

export function subscribeLlmProxySettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function formatLlmProxySettingsError(error: unknown): string {
  if (typeof error === 'string') return error.trim() || '未知错误';
  if (error instanceof Error) return error.message.trim() || '未知错误';
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return '未知错误';
}

/**
 * 提交代理设置更新意图：所有调用在共享模块层串行排队，前一笔未结算前不发下一笔；
 * 仅在 Rust 返回成功视图后更新共享缓存并通知所有订阅方。
 * 失败时保持上次已确认视图不变，且不阻塞后续排队更新，返回明确错误文案供调用方展示。
 */
export async function applyLlmProxySettingsUpdate(
  patch: LlmProxySettingsUpdate,
  update: (patch: LlmProxySettingsUpdate) => Promise<LlmProxySettingsView> = updateLlmProxySettings,
): Promise<LlmProxyUpdateOutcome> {
  const run = updateChain
    .catch(() => undefined)
    .then(async (): Promise<LlmProxyUpdateOutcome> => {
      try {
        const view = await update(patch);
        publishConfirmedView(view);
        return { ok: true, view };
      } catch (error) {
        return { ok: false, error: formatLlmProxySettingsError(error) };
      }
    });
  updateChain = run.catch(() => undefined);
  return run;
}

/**
 * 从桌面端读取已确认的全局代理视图。
 * 若读取期间已有更新成功落地，则丢弃过期读取结果，保留较新的服务端确认值。
 */
export async function refreshLlmProxySettings(
  get: () => Promise<LlmProxySettingsView> = getLlmProxySettings,
): Promise<LlmProxyUpdateOutcome> {
  const startedRevision = confirmedRevision;
  try {
    const view = await get();
    if (confirmedRevision !== startedRevision) {
      return { ok: true, view: confirmedView ?? view };
    }
    publishConfirmedView(view);
    return { ok: true, view };
  } catch (error) {
    return { ok: false, error: formatLlmProxySettingsError(error) };
  }
}

export function ensureLlmProxySettingsLoaded(
  get: () => Promise<LlmProxySettingsView> = getLlmProxySettings,
): Promise<LlmProxyUpdateOutcome> {
  if (confirmedView) return Promise.resolve({ ok: true, view: confirmedView });
  if (!loadPromise) {
    loadPromise = refreshLlmProxySettings(get).finally(() => {
      loadPromise = null;
    });
  }
  return loadPromise;
}

export function useLlmProxySettingsView(): LlmProxySettingsView | null {
  const view = useSyncExternalStore(
    subscribeLlmProxySettings,
    getConfirmedLlmProxySettingsView,
    () => null,
  );

  useEffect(() => {
    if (!isTauriRuntime() || confirmedView) return;
    void ensureLlmProxySettingsLoaded();
  }, []);

  return view;
}

export function buildKeepCustomLlmProxyUpdate(mode: 'direct' | 'system' | 'custom'): LlmProxySettingsUpdate {
  return { mode, customUrlAction: { mode: 'keep' } };
}

export function buildSetCustomLlmProxyUpdate(url: string): LlmProxySettingsUpdate {
  return { mode: 'custom', customUrlAction: { mode: 'set', url } };
}

export function buildClearCustomLlmProxyUpdate(currentMode: LlmProxyMode): LlmProxySettingsUpdate {
  return {
    // 自定义模式下清除地址后无法继续停留在 custom，回落到默认的跟随系统代理。
    mode: currentMode === 'custom' ? 'system' : currentMode,
    customUrlAction: { mode: 'clear' },
  };
}

export function getLlmProxyModeLabel(mode: LlmProxyMode): string {
  if (mode === 'direct') return '直连';
  if (mode === 'custom') return '自定义代理';
  return '系统代理';
}

export function getLlmProxyStatusLabel(
  view: LlmProxySettingsView | null,
  isDesktopRuntime: boolean,
): string {
  if (!isDesktopRuntime) return '预览直连';
  if (!view) return '代理状态读取中';
  return getLlmProxyModeLabel(view.mode);
}

const SHARED_PROXY_EXPLANATION =
  '全局共享（翻译与 AI 审阅共用）；本机地址（localhost / 127.0.0.1）自动直连，不受代理影响';

export function LlmProxySettingsSection({ compact = false }: { compact?: boolean }) {
  const isDesktopRuntime = isTauriRuntime();
  const view = useLlmProxySettingsView();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState('');
  const [customEditorOpen, setCustomEditorOpen] = useState(false);

  const retryLoad = () => {
    setLoadError(null);
    void ensureLlmProxySettingsLoaded().then((outcome) => {
      if (!outcome.ok) setLoadError(`读取全局代理设置失败：${outcome.error}`);
    });
  };

  useEffect(() => {
    if (!isDesktopRuntime || view) return;
    let active = true;
    void ensureLlmProxySettingsLoaded().then((outcome) => {
      if (!active) return;
      if (outcome.ok) setLoadError(null);
      else setLoadError(`读取全局代理设置失败：${outcome.error}`);
    });
    return () => {
      active = false;
    };
  }, [isDesktopRuntime, view]);

  const containerClassName = compact
    ? 'rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-3 py-2'
    : 'rounded-xl border border-[var(--border)] bg-[var(--elevated)] p-4';

  if (!isDesktopRuntime) {
    return (
      <section className={containerClassName} aria-label="全局代理设置">
        <div className="text-[0.875rem] font-semibold text-[var(--text)]">全局代理设置</div>
        <p className="mt-1 text-[0.8125rem] text-[var(--text-dim)]">
          全局代理设置仅在桌面客户端中生效
        </p>
        <p className="mt-1 text-[0.75rem] leading-snug text-[var(--text-faint)]">
          {SHARED_PROXY_EXPLANATION}
        </p>
      </section>
    );
  }

  const submitPatch = async (patch: LlmProxySettingsUpdate): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const outcome = await applyLlmProxySettingsUpdate(patch);
      if (!outcome.ok) {
        setError(`保存失败：${outcome.error}（已保留上次生效的代理设置）`);
        return false;
      }
      return true;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleSelectMode = async (mode: LlmProxyMode) => {
    if (!view || savingRef.current) return;
    if (mode === view.mode) {
      if (mode === 'custom') setCustomEditorOpen(true);
      return;
    }
    if (mode === 'direct' || mode === 'system') {
      const ok = await submitPatch(buildKeepCustomLlmProxyUpdate(mode));
      if (ok) {
        setCustomEditorOpen(false);
        setUrlDraft('');
      }
      return;
    }
    // 已有保存地址时直接切换回 custom 并保留地址/凭据；无地址时先展开输入区，不发送无效请求。
    if (view.customUrl) {
      await submitPatch(buildKeepCustomLlmProxyUpdate('custom'));
    } else {
      setCustomEditorOpen(true);
      setError(null);
    }
  };

  const handleApplyCustomUrl = async () => {
    const trimmedUrl = urlDraft.trim();
    if (!trimmedUrl) {
      setError('请输入自定义代理地址后再应用（例如 http://127.0.0.1:7890）');
      return;
    }
    const ok = await submitPatch(buildSetCustomLlmProxyUpdate(trimmedUrl));
    if (ok) {
      setUrlDraft('');
      setCustomEditorOpen(false);
    }
  };

  const handleClearCustomUrl = async () => {
    if (!view) return;
    const ok = await submitPatch(buildClearCustomLlmProxyUpdate(view.mode));
    if (ok) {
      setUrlDraft('');
      setCustomEditorOpen(false);
    }
  };

  const customVisible = view?.mode === 'custom' || customEditorOpen;

  return (
    <section className={containerClassName} aria-label="全局代理设置">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3
            className={
              compact
                ? 'text-[0.8125rem] font-semibold text-[var(--text)]'
                : 'text-[0.875rem] font-semibold text-[var(--text)]'
            }
          >
            全局代理设置
          </h3>
          <p className="mt-0.5 text-[0.75rem] leading-snug text-[var(--text-dim)]">
            {SHARED_PROXY_EXPLANATION}
          </p>
        </div>
        {view && (
          <span className="shrink-0 rounded bg-[var(--elevated-2)] px-2 py-0.5 text-[0.75rem] font-medium text-[var(--text-dim)]">
            当前生效：{getLlmProxyModeLabel(view.mode)}
          </span>
        )}
      </div>

      {!view && loadError && (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/50 bg-danger/15 px-2.5 py-1.5 text-[0.75rem] text-danger-soft"
        >
          <span>{loadError}</span>
          <button
            type="button"
            onClick={retryLoad}
            className="rounded-md border border-danger/45 bg-[var(--panel)] px-2 py-0.5 text-[0.75rem] font-medium text-danger-soft hover:bg-danger/20"
          >
            重试读取
          </button>
        </div>
      )}

      {!view ? (
        <p className="mt-2 text-[0.75rem] text-[var(--text-faint)]">
          正在读取已确认的全局代理设置…
        </p>
      ) : (
        <div className="mt-2.5 space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="group"
              aria-label="全局代理模式"
              className="flex flex-wrap gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] p-1"
            >
              {LLM_PROXY_MODE_OPTIONS.map((option) => {
                const selected = view.mode === option.mode;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    disabled={saving}
                    aria-pressed={selected}
                    onClick={() => void handleSelectMode(option.mode)}
                    className={[
                      'rounded-md px-2.5 py-1 text-[0.75rem] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                      selected
                        ? 'bg-accent text-accent-ink'
                        : 'text-[var(--text-dim)] hover:text-[var(--text)]',
                    ].join(' ')}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            {saving && (
              <span className="text-[0.75rem] text-[var(--text-dim)]">
                正在保存并等待桌面端确认…
              </span>
            )}
          </div>

          {customVisible && (
            <div className="space-y-2 rounded-lg border border-[var(--border-soft)] bg-[var(--panel)] p-2.5">
              {view.customUrl && (
                <div className="text-[0.75rem] text-[var(--text-dim)]">
                  当前已保存自定义代理：
                  <code className="break-all font-mono text-[var(--text)]">
                    {view.customUrl}
                  </code>
                </div>
              )}
              {view.hasCustomCredentials && (
                <div className="text-[0.75rem] text-accent">
                  已保存代理账号密码（留空保存将保留原凭据）
                </div>
              )}
              {view.mode !== 'custom' && (
                <div className="text-[0.75rem] text-[var(--text-dim)]">
                  填写自定义代理地址并点击「应用自定义代理」后生效；当前生效模式保持不变。
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={urlDraft}
                  disabled={saving}
                  onChange={(e) => setUrlDraft(e.target.value)}
                  placeholder={
                    view.customUrl
                      ? '输入新代理地址可替换；留空不修改已保存地址'
                      : 'http://127.0.0.1:7890 或 socks5h://127.0.0.1:1080'
                  }
                  aria-label="自定义代理地址"
                  className="min-w-[12rem] flex-1 rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1.5 font-mono text-[0.75rem] text-[var(--text)] focus:border-accent disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={saving || !urlDraft.trim()}
                  onClick={() => void handleApplyCustomUrl()}
                  className="rounded-lg bg-accent px-2.5 py-1.5 text-[0.75rem] font-semibold text-accent-ink disabled:cursor-not-allowed disabled:opacity-45"
                >
                  应用自定义代理
                </button>
                {(view.customUrl || view.mode === 'custom') && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleClearCustomUrl()}
                    className="rounded-lg border border-danger/45 bg-danger/10 px-2.5 py-1.5 text-[0.75rem] font-medium text-danger-soft hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    清除自定义地址
                  </button>
                )}
              </div>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-danger/50 bg-danger/15 px-2.5 py-1.5 text-[0.75rem] text-danger-soft"
            >
              {error}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
