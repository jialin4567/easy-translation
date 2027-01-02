'use client';

import { LlmProxySettingsSection } from '@/components/LlmProxySettingsSection';
import { createId } from '@/lib/id';
import { useEffect, useRef, useState } from 'react';
import {
  applyLlmConnectionOnly,
  clearLlmConfig,
  createDefaultLlmConfig,
  createDefaultLlmProfileStore,
  getActiveLlmProfile,
  getProviderPreset,
  LLM_PROVIDER_PRESETS,
  LlmConfig,
  LlmProfile,
  LlmProfileStore,
  LlmProviderId,
  normalizeLlmApiUrl,
  readStoredCleanerLlmConfig,
} from '@/lib/llm/configStore';
import { testLlmConnection } from '@/lib/llm/llmClient';
import {
  countGlossaryEntries,
  getActiveGlossary,
  getActivePromptTemplate,
  getBuiltInPromptById,
  GlossaryProfile,
  GlossaryStore,
  isBuiltInPromptModified,
  PromptTemplate,
  PromptTemplateStore,
} from './promptPresets';
import { LOCKED_ALIGNMENT_PROTOCOL_RULES } from './protocol';

export type TranslatorSettingsTab = 'model' | 'prompt' | 'glossary';

interface TranslatorSettingsModalProps {
  open: boolean;
  initialTab: TranslatorSettingsTab;
  isRunning: boolean;
  profileStore: LlmProfileStore;
  promptStore: PromptTemplateStore;
  glossaryStore: GlossaryStore;
  onClose: () => void;
  onProfileStoreChange: (next: LlmProfileStore) => void;
  onPromptStoreChange: (next: PromptTemplateStore) => void;
  onGlossaryStoreChange: (next: GlossaryStore) => void;
  onToast: (message: string, kind: 'info' | 'ok' | 'err') => void;
}

export function TranslatorSettingsModal({
  open,
  initialTab,
  isRunning,
  profileStore,
  promptStore,
  glossaryStore,
  onClose,
  onProfileStoreChange,
  onPromptStoreChange,
  onGlossaryStoreChange,
  onToast,
}: TranslatorSettingsModalProps) {
  const [activeTab, setActiveTab] = useState<TranslatorSettingsTab>(initialTab);
  const [prevInitialTab, setPrevInitialTab] = useState<TranslatorSettingsTab>(initialTab);
  const [prevOpen, setPrevOpen] = useState<boolean>(open);

  // 同步外部传入的打开状态与初始 Tab（避免在 effect 中 setState）
  if (open !== prevOpen || initialTab !== prevInitialTab) {
    setPrevOpen(open);
    setPrevInitialTab(initialTab);
    if (open) {
      setActiveTab(initialTab);
    }
  }

  const [showApiKey, setShowApiKey] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [showProtocolPreview, setShowProtocolPreview] = useState(false);

  // 内联重命名状态
  const [renamingTarget, setRenamingTarget] = useState<'profile' | 'prompt' | 'glossary' | null>(
    null,
  );
  const [renameDraft, setRenameDraft] = useState('');

  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const renamingTargetRef = useRef(renamingTarget);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    renamingTargetRef.current = renamingTarget;
  }, [renamingTarget]);

  // 弹窗打开时焦点进入，Esc 关闭，关闭后焦点回到触发按钮
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // 内联重命名态优先：Esc 只取消重命名，不关闭整个设置中心。
      if (renamingTargetRef.current) {
        setRenamingTarget(null);
        return;
      }
      onCloseRef.current();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const activeProfile = getActiveLlmProfile(profileStore);
  const activeConfig = activeProfile.config;
  const activeProviderPreset = getProviderPreset(activeConfig.providerId);

  const activePrompt = getActivePromptTemplate(promptStore);
  const activePromptModified = isBuiltInPromptModified(activePrompt);

  const activeGlossary = getActiveGlossary(glossaryStore);
  const activeGlossaryCount = countGlossaryEntries(activeGlossary.content);

  // ---------- 模型方案 CRUD ----------
  const updateActiveConfig = (updater: (prev: LlmConfig) => LlmConfig) => {
    const nextProfiles = profileStore.profiles.map((p) =>
      p.id === activeProfile.id ? { ...p, config: updater(p.config) } : p,
    );
    onProfileStoreChange({ ...profileStore, profiles: nextProfiles });
  };

  const handleSelectProviderChip = (providerId: LlmProviderId) => {
    const preset = getProviderPreset(providerId);
    updateActiveConfig((prev) => ({
      ...prev,
      providerId,
      apiUrl: preset.apiUrl,
      model: preset.defaultModel,
    }));
    setTestResult(null);
  };

  const handleAddProfile = () => {
    const newId = `profile-${createId().slice(0, 8)}`;
    const newProfile: LlmProfile = {
      id: newId,
      name: `配置方案 ${profileStore.profiles.length + 1}`,
      config: createDefaultLlmConfig('deepseek'),
    };
    onProfileStoreChange({
      activeProfileId: newId,
      profiles: [...profileStore.profiles, newProfile],
    });
    setRenamingTarget('profile');
    setRenameDraft(newProfile.name);
    setTestResult(null);
  };

  const handleDuplicateProfile = () => {
    const newId = `profile-${createId().slice(0, 8)}`;
    const copy: LlmProfile = {
      id: newId,
      name: `${activeProfile.name} 副本`,
      config: { ...activeConfig },
    };
    onProfileStoreChange({
      activeProfileId: newId,
      profiles: [...profileStore.profiles, copy],
    });
    onToast(`已复制模型方案「${copy.name}」`, 'ok');
  };

  const handleDeleteProfile = () => {
    if (profileStore.profiles.length <= 1) return;
    const remaining = profileStore.profiles.filter((p) => p.id !== activeProfile.id);
    onProfileStoreChange({
      activeProfileId: remaining[0].id,
      profiles: remaining,
    });
    setRenamingTarget(null);
    onToast(`已删除模型方案「${activeProfile.name}」`, 'info');
  };

  const handleResetAllLlmConfig = () => {
    clearLlmConfig();
    onProfileStoreChange(createDefaultLlmProfileStore());
    setShowApiKey(false);
    setTestResult(null);
    setRenamingTarget(null);
    onToast('已清除本机保存的全部 API Key 与模型方案', 'info');
  };

  const handleTestConnection = async () => {
    const normalizedUrl = normalizeLlmApiUrl(activeConfig.apiUrl);
    const cfg: LlmConfig = { ...activeConfig, apiUrl: normalizedUrl };
    if (normalizedUrl !== activeConfig.apiUrl) {
      updateActiveConfig(() => cfg);
    }

    setTestingConn(true);
    setTestResult(null);
    try {
      const res = await testLlmConnection(cfg);
      const msg = `连接成功（${res.latencyMs}ms）：${res.reply}`;
      setTestResult({ ok: true, text: msg });
      onToast(msg, 'ok');
    } catch (error) {
      const msg = error instanceof Error ? error.message : '连接测试失败';
      setTestResult({ ok: false, text: msg });
      onToast(msg, 'err');
    } finally {
      setTestingConn(false);
    }
  };

  const handleApplyCleanerConnection = () => {
    // 纯只读校验：清理页尚未配置时绝不先克隆翻译页配置再套回自己。
    const cleaner = readStoredCleanerLlmConfig();
    if (!cleaner) {
      setTestResult({
        ok: false,
        text: '清理审阅页尚未配置中转站或 API Key，请先在清理页 AI 审阅中填写',
      });
      onToast('清理审阅页尚未配置中转站或 API Key，请先在清理页 AI 审阅中填写', 'info');
      return;
    }
    if (!cleaner.apiUrl.trim()) {
      setTestResult({
        ok: false,
        text: '清理审阅页尚未填写中转站地址，请先在清理页 AI 审阅中填写',
      });
      onToast('清理审阅页尚未填写中转站地址，请先在清理页 AI 审阅中填写', 'info');
      return;
    }
    if (getProviderPreset(cleaner.providerId).requiresApiKey && !cleaner.apiKey.trim()) {
      setTestResult({
        ok: false,
        text: '清理审阅页尚未填写 API Key，请先在清理页 AI 审阅中填写',
      });
      onToast('清理审阅页尚未填写 API Key，请先在清理页 AI 审阅中填写', 'info');
      return;
    }

    updateActiveConfig((prev) => applyLlmConnectionOnly(prev, cleaner));
    setTestResult(null);
    onToast(
      `已套用清理审阅页的中转站与 API Key，翻译模型「${activeConfig.model}」保持不变`,
      'ok',
    );
  };

  // ---------- 提示词（全局）CRUD ----------
  const handleAddPrompt = () => {
    const newId = `prompt-${createId().slice(0, 8)}`;
    const created: PromptTemplate = {
      id: newId,
      name: `自定义提示词 ${promptStore.templates.filter((t) => !t.isBuiltIn).length + 1}`,
      category: '自定义',
      description: '用户自定义翻译风格提示词',
      content: activePrompt.content,
      isBuiltIn: false,
    };
    onPromptStoreChange({
      activePromptId: newId,
      templates: [...promptStore.templates, created],
    });
    setRenamingTarget('prompt');
    setRenameDraft(created.name);
  };

  const handleDuplicatePrompt = () => {
    const newId = `prompt-${createId().slice(0, 8)}`;
    const copy: PromptTemplate = {
      id: newId,
      name: `${activePrompt.name}（副本）`,
      category: '自定义',
      description: `复制自「${activePrompt.name}」`,
      content: activePrompt.content,
      isBuiltIn: false,
    };
    onPromptStoreChange({
      activePromptId: newId,
      templates: [...promptStore.templates, copy],
    });
    onToast(`已复制提示词「${copy.name}」`, 'ok');
  };

  const handleResetBuiltInPrompt = () => {
    const builtIn = getBuiltInPromptById(activePrompt.id);
    if (!builtIn) return;
    onPromptStoreChange({
      ...promptStore,
      templates: promptStore.templates.map((t) =>
        t.id === builtIn.id ? { ...builtIn } : t,
      ),
    });
    onToast(`已将「${builtIn.name}」恢复为默认提示词`, 'info');
  };

  const handleDeletePrompt = () => {
    if (activePrompt.isBuiltIn || promptStore.templates.length <= 1) return;
    const remaining = promptStore.templates.filter((t) => t.id !== activePrompt.id);
    onPromptStoreChange({
      activePromptId: remaining[0].id,
      templates: remaining,
    });
    setRenamingTarget(null);
    onToast(`已删除自定义提示词「${activePrompt.name}」`, 'info');
  };

  // ---------- 术语表 CRUD ----------
  const handleAddGlossary = () => {
    const newId = `glossary-${createId().slice(0, 8)}`;
    const created: GlossaryProfile = {
      id: newId,
      name: `术语表 ${glossaryStore.glossaries.length + 1}`,
      content: '',
    };
    onGlossaryStoreChange({
      ...glossaryStore,
      enabled: true,
      activeGlossaryId: newId,
      glossaries: [...glossaryStore.glossaries, created],
    });
    setRenamingTarget('glossary');
    setRenameDraft(created.name);
  };

  const handleDeleteGlossary = () => {
    if (glossaryStore.glossaries.length <= 1) return;
    const remaining = glossaryStore.glossaries.filter((g) => g.id !== activeGlossary.id);
    onGlossaryStoreChange({
      ...glossaryStore,
      activeGlossaryId: remaining[0].id,
      glossaries: remaining,
    });
    setRenamingTarget(null);
    onToast(`已删除术语表「${activeGlossary.name}」`, 'info');
  };

  // ---------- 统一内联重命名提交 ----------
  const commitRename = () => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenamingTarget(null);
      return;
    }
    if (renamingTarget === 'profile') {
      onProfileStoreChange({
        ...profileStore,
        profiles: profileStore.profiles.map((p) =>
          p.id === activeProfile.id ? { ...p, name: trimmed } : p,
        ),
      });
    } else if (renamingTarget === 'prompt') {
      onPromptStoreChange({
        ...promptStore,
        templates: promptStore.templates.map((t) =>
          t.id === activePrompt.id ? { ...t, name: trimmed } : t,
        ),
      });
    } else if (renamingTarget === 'glossary') {
      onGlossaryStoreChange({
        ...glossaryStore,
        glossaries: glossaryStore.glossaries.map((g) =>
          g.id === activeGlossary.id ? { ...g, name: trimmed } : g,
        ),
      });
    }
    setRenamingTarget(null);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="translator-settings-title"
        tabIndex={-1}
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-[var(--shadow-modal)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏标题与 Tab 导航 */}
        <div className="shrink-0 bg-elevated px-6 pt-5 pb-0">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3
                id="translator-settings-title"
                className="text-[1rem] font-semibold text-fg"
              >
                翻译模型与提示词配置中心
              </h3>
              <p className="mt-0.5 text-[0.8125rem] text-fg-dim">
                多套模型方案与多套影视风格提示词独立管理，切换模型不丢失提示词，所有配置仅保存在本机浏览器
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭设置窗口"
              className="rounded-lg border border-line bg-panel px-3 py-1.5 text-[0.875rem] text-fg-dim hover:border-line-strong hover:text-fg"
            >
              关闭
            </button>
          </div>

          <div className="mt-4 flex flex-wrap gap-4 border-b border-line" role="tablist" aria-label="翻译设置类别">
            {(
              [
                {
                  key: 'model',
                  label: `模型与 API 方案 (${profileStore.profiles.length})`,
                },
                {
                  key: 'prompt',
                  label: `提示词（全局 · ${promptStore.templates.length}）`,
                },
                {
                  key: 'glossary',
                  label: `术语表 (${glossaryStore.enabled ? `已启用 · ${activeGlossaryCount}条` : '已关闭'})`,
                },
              ] as Array<{ key: TranslatorSettingsTab; label: string }>
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.key}
                onClick={() => {
                  setActiveTab(tab.key);
                  setRenamingTarget(null);
                }}
                className={[
                  '-mb-px border-b-2 px-0.5 pb-2 text-[0.875rem] font-medium transition-colors',
                  activeTab === tab.key
                    ? 'border-accent text-accent'
                    : 'border-transparent text-fg-dim hover:text-fg',
                ].join(' ')}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* 主体内容区 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          {/* ================= TAB 1: 模型与 API 方案 ================= */}
          {activeTab === 'model' && (
            <div className="space-y-5">
              {/* 多方案切换与管理条 */}
              <div className="rounded-xl border border-[var(--border)] bg-[var(--elevated)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-[0.875rem] font-medium text-[var(--text)]">
                    当前模型方案
                  </label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={handleAddProfile}
                      className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[0.8125rem] text-[var(--text)] hover:border-accent disabled:opacity-45"
                    >
                      + 新建方案
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={handleDuplicateProfile}
                      className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-45"
                    >
                      复制
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setRenamingTarget('profile');
                        setRenameDraft(activeProfile.name);
                      }}
                      className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-45"
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      disabled={isRunning || profileStore.profiles.length <= 1}
                      onClick={handleDeleteProfile}
                      className="rounded-md border border-danger/40 bg-danger/10 px-2.5 py-1 text-[0.8125rem] text-danger-soft hover:bg-danger/20 disabled:opacity-35"
                    >
                      删除
                    </button>
                  </div>
                </div>

                {renamingTarget === 'profile' ? (
                  <div className="mt-2.5 flex items-center gap-2">
                    <input
                      type="text"
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename();
                        if (e.key === 'Escape') setRenamingTarget(null);
                      }}
                      placeholder="输入方案名称，例如 DeepSeek 日常 / Gemini 长剧"
                      className="min-w-0 flex-1 rounded-lg border border-accent bg-[var(--panel)] px-3 py-1.5 text-[0.875rem] text-[var(--text)] "
                    />
                    <button
                      type="button"
                      onClick={commitRename}
                      className="rounded-lg bg-accent px-3 py-1.5 text-[0.8125rem] font-semibold text-accent-ink"
                    >
                      保存名称
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingTarget(null)}
                      className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[0.8125rem] text-[var(--text-dim)]"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <select
                    value={activeProfile.id}
                    disabled={isRunning}
                    onChange={(e) => {
                      onProfileStoreChange({ ...profileStore, activeProfileId: e.target.value });
                      setTestResult(null);
                    }}
                    className="mt-2.5 w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-[0.875rem] text-[var(--text)] focus:border-accent "
                  >
                    {profileStore.profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} — {p.config.model} ({getProviderPreset(p.config.providerId).shortLabel})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* 服务商快速填充按钮 */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[0.875rem] font-medium text-[var(--text)]">
                    服务商预设（点击快速填充接口地址与默认模型）
                  </span>
                  <span className="text-[0.75rem] text-[var(--text-dim)]">
                    全系列 OpenAI 兼容协议
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {LLM_PROVIDER_PRESETS.map((preset) => {
                    const selected = activeConfig.providerId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={isRunning}
                        onClick={() => handleSelectProviderChip(preset.id)}
                        className={[
                          'rounded-lg border px-3 py-1.5 text-[0.8125rem] font-medium transition-colors',
                          selected
                            ? 'border-accent bg-accent-dim/75 text-accent'
                            : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)] hover:border-line-strong hover:text-[var(--text)]',
                        ].join(' ')}
                      >
                        {preset.shortLabel}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-[0.8125rem] text-[var(--text-dim)]">
                  {activeProviderPreset.note}
                </p>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/30 bg-accent-dim/20 px-3 py-2">
                  <span className="text-[0.75rem] text-accent-soft">
                    翻译页与清理审阅页模型独立设置，互不影响；仅可按需同步服务商连接与 API Key。
                  </span>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={handleApplyCleanerConnection}
                    title="仅同步清理审阅页的服务商类型、中转站地址与 API Key，保留当前翻译模型与采样参数"
                    className="rounded-md border border-accent/45 bg-[var(--panel)] px-2.5 py-1 text-[0.75rem] text-accent hover:bg-accent-dim disabled:opacity-45"
                  >
                    从清理审阅套用中转站/Key
                  </button>
                </div>
              </div>

              {/* 接口地址 + 模型名 + API Key */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="md:col-span-2">
                  <label className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--text-dim)]">
                    模型名称
                  </label>
                  <input
                    type="text"
                    value={activeConfig.model}
                    disabled={isRunning}
                    onChange={(e) =>
                      updateActiveConfig((prev) => ({ ...prev, model: e.target.value }))
                    }
                    placeholder="例如 deepseek-chat / gemini-2.5-flash"
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-3 py-2 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
                  />
                </div>

                <div className="md:col-span-2">
                  <label className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--text-dim)]">
                    API 接口地址（仅填写到 <code className="font-mono">/v1</code> 时失焦自动补齐 <code className="font-mono">/chat/completions</code>）
                  </label>
                  <input
                    type="text"
                    value={activeConfig.apiUrl}
                    disabled={isRunning}
                    onChange={(e) =>
                      updateActiveConfig((prev) => ({ ...prev, apiUrl: e.target.value }))
                    }
                    onBlur={() =>
                      updateActiveConfig((prev) => ({
                        ...prev,
                        apiUrl: normalizeLlmApiUrl(prev.apiUrl),
                      }))
                    }
                    placeholder="https://api.deepseek.com/v1/chat/completions"
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-3 py-2 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
                  />
                </div>

                <div className="md:col-span-2">
                  <label className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--text-dim)]">
                    API Key{' '}
                    {!activeProviderPreset.requiresApiKey && (
                      <span className="text-[var(--text-faint)]">（本地模型可留空）</span>
                    )}
                  </label>
                  <div className="flex gap-2">
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      value={activeConfig.apiKey}
                      disabled={isRunning}
                      onChange={(e) =>
                        updateActiveConfig((prev) => ({ ...prev, apiKey: e.target.value }))
                      }
                      placeholder="sk-..."
                      autoComplete="off"
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-3 py-2 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey((v) => !v)}
                      className="shrink-0 rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-3.5 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)]"
                    >
                      {showApiKey ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>
              </div>

              {/* 桌面端全局统一代理设置（翻译与 AI 审阅共用） */}
              <LlmProxySettingsSection />

              {/* 生成参数：温度 + 最大输出 tokens + 发送 system 提示词开关 */}
              <div className="grid grid-cols-1 gap-4 rounded-xl border border-[var(--border)] bg-[var(--elevated)] p-4 md:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--text-dim)]">
                    采样温度（0 - 2，推荐 0.2 - 0.5）
                  </label>
                  <input
                    type="number"
                    step={0.1}
                    min={0}
                    max={2}
                    value={activeConfig.temperature}
                    disabled={isRunning}
                    onChange={(e) => {
                      const n = Number.parseFloat(e.target.value);
                      if (Number.isFinite(n)) {
                        updateActiveConfig((prev) => ({
                          ...prev,
                          temperature: Math.min(2, Math.max(0, n)),
                        }));
                      }
                    }}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--text-dim)]">
                    最大输出 tokens（0 = 不限制）
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={65536}
                    step={256}
                    value={activeConfig.maxTokens}
                    disabled={isRunning}
                    onChange={(e) => {
                      const n = Number.parseInt(e.target.value, 10);
                      if (Number.isFinite(n) && n >= 0) {
                        updateActiveConfig((prev) => ({
                          ...prev,
                          maxTokens: Math.min(65536, n),
                        }));
                      }
                    }}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 font-mono text-[0.875rem] text-[var(--text)] focus:border-accent "
                  />
                  <p className="mt-1 text-[0.75rem] text-[var(--text-dim)]">
                    本地模型（如 Ollama / LM Studio）建议设为 2048–4096 以避免长批次截断
                  </p>
                </div>

                <div className="flex items-start justify-between gap-4 border-t border-[var(--border-soft)] pt-3.5 md:col-span-2">
                  <div>
                    <div className="text-[0.875rem] font-medium text-[var(--text)]">
                      发送 system 角色提示词
                    </div>
                    <p className="mt-0.5 text-[0.75rem] leading-relaxed text-[var(--text-dim)]">
                      默认开启。若使用不支持 <code className="font-mono">system</code> 角色的模型模板（例如部分 Gemma / 本地量化模型报错时），可关闭此项，系统会自动将提示词安全合并进首条 <code className="font-mono">user</code> 消息。
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={activeConfig.sendSystemPrompt}
                    disabled={isRunning}
                    onClick={() =>
                      updateActiveConfig((prev) => ({
                        ...prev,
                        sendSystemPrompt: !prev.sendSystemPrompt,
                      }))
                    }
                    className={[
                      'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                      activeConfig.sendSystemPrompt ? 'bg-accent' : 'bg-line-strong',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-4.5 w-4.5 rounded-full bg-fg transition-transform',
                        activeConfig.sendSystemPrompt ? 'translate-x-5.5' : 'translate-x-1',
                      ].join(' ')}
                    />
                  </button>
                </div>

                <div className="flex items-start justify-between gap-4 border-t border-[var(--border-soft)] pt-3.5 md:col-span-2">
                  <div>
                    <div className="text-[0.875rem] font-medium text-[var(--text)]">
                      低延迟模式（降低模型思考耗时）
                    </div>
                    <p className="mt-0.5 text-[0.75rem] leading-relaxed text-[var(--text-dim)]">
                      开启后会尝试发送{' '}
                      <code className="font-mono">reasoning_effort: low</code> 与{' '}
                      <code className="font-mono">enable_thinking: false</code>
                      （/responses 端点使用 <code className="font-mono">reasoning.effort: low</code>
                      ），尽量跳过深度思考以加快翻译。若上游不兼容对应参数，会自动剥离被拒字段并降级重试，不会导致翻译失败。
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={activeConfig.lowLatencyMode === true}
                    disabled={isRunning}
                    onClick={() =>
                      updateActiveConfig((prev) => ({
                        ...prev,
                        lowLatencyMode: !prev.lowLatencyMode,
                      }))
                    }
                    className={[
                      'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                      activeConfig.lowLatencyMode === true ? 'bg-accent' : 'bg-line-strong',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-4.5 w-4.5 rounded-full bg-fg transition-transform',
                        activeConfig.lowLatencyMode === true ? 'translate-x-5.5' : 'translate-x-1',
                      ].join(' ')}
                    />
                  </button>
                </div>

                <div className="flex items-start justify-between gap-4 border-t border-[var(--border-soft)] pt-3.5 md:col-span-2">
                  <div>
                    <div className="text-[0.875rem] font-medium text-[var(--text)]">
                      SSE 流式保活（防代理超时）
                    </div>
                    <p className="mt-0.5 text-[0.75rem] leading-relaxed text-[var(--text-dim)]">
                      开启后请求携带 <code className="font-mono">stream: true</code>，边收分片边保持长连接，收齐后再统一解析；可缓解慢模型或中转网关 504 超时（默认关闭）。
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={activeConfig.streamKeepAlive === true}
                    disabled={isRunning}
                    onClick={() =>
                      updateActiveConfig((prev) => ({
                        ...prev,
                        streamKeepAlive: !prev.streamKeepAlive,
                      }))
                    }
                    className={[
                      'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                      activeConfig.streamKeepAlive === true ? 'bg-accent' : 'bg-line-strong',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'inline-block h-4.5 w-4.5 rounded-full bg-fg transition-transform',
                        activeConfig.streamKeepAlive === true ? 'translate-x-5.5' : 'translate-x-1',
                      ].join(' ')}
                    />
                  </button>
                </div>
              </div>

              {/* 测试结果与隐私提示 */}
              {testResult && (
                <div
                  className={[
                    'rounded-lg border px-3.5 py-2.5 text-[0.8125rem]',
                    testResult.ok
                      ? 'border-ok/50 bg-ok-dim/60 text-ok-soft'
                      : 'border-danger/50 bg-danger/15 text-danger-soft',
                  ].join(' ')}
                >
                  {testResult.text}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/30 bg-accent-dim/20 px-4 py-3">
                <p className="text-[0.8125rem] text-accent-soft">
                  所有 API Key 仅保存在当前浏览器 <code className="font-mono">localStorage</code>，不落盘服务端。
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={testingConn || isRunning}
                    onClick={() => void handleTestConnection()}
                    className="rounded-lg bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink disabled:opacity-50"
                  >
                    {testingConn ? '测试中...' : '测试 API 连接'}
                  </button>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={handleResetAllLlmConfig}
                    className="rounded-lg border border-danger/45 bg-danger/10 px-3 py-1.5 text-[0.8125rem] font-medium text-danger-soft hover:bg-danger/20 disabled:opacity-45"
                  >
                    清除全部配置
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ================= TAB 2: 提示词（全局多模板） ================= */}
          {activeTab === 'prompt' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-ok/40 bg-ok-dim/40 px-4 py-3 text-[0.8125rem] leading-relaxed text-ok-soft">
                <strong>提示词全局生效：</strong>
                切换不同模型方案时提示词保持独立不变；你可以按片源地区与类型（欧美电影、欧美剧集、日剧、动漫、韩剧等）随时切换或新建自定义提示词。引擎会自动附加{' '}
                <code className="font-mono text-fg">&lt;l id=&quot;N&quot;&gt;</code> 编号对齐与{' '}
                <code className="font-mono text-fg">{'{{T0}}'}</code> 样式标签保护协议，无需手动写入格式要求。
              </div>

              {/* 快速切换模板卡片/标签 */}
              <div>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[0.875rem] font-medium text-[var(--text)]">
                    选择或管理提示词模板
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={handleAddPrompt}
                      className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.8125rem] text-[var(--text)] hover:border-accent disabled:opacity-45"
                    >
                      + 新建提示词
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={handleDuplicatePrompt}
                      className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-45"
                    >
                      复制当前
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setRenamingTarget('prompt');
                        setRenameDraft(activePrompt.name);
                      }}
                      className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-45"
                    >
                      重命名
                    </button>
                    {activePrompt.isBuiltIn && activePromptModified && (
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={handleResetBuiltInPrompt}
                        className="rounded-md border border-accent/50 bg-accent-dim/50 px-2.5 py-1 text-[0.8125rem] text-accent hover:bg-accent-dim disabled:opacity-45"
                      >
                        恢复预设
                      </button>
                    )}
                    {!activePrompt.isBuiltIn && (
                      <button
                        type="button"
                        disabled={isRunning || promptStore.templates.length <= 1}
                        onClick={handleDeletePrompt}
                        className="rounded-md border border-danger/40 bg-danger/10 px-2.5 py-1 text-[0.8125rem] text-danger-soft hover:bg-danger/20 disabled:opacity-35"
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {promptStore.templates.map((tpl) => {
                    const selected = tpl.id === activePrompt.id;
                    const modified = isBuiltInPromptModified(tpl);
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        disabled={isRunning}
                        onClick={() => {
                          onPromptStoreChange({ ...promptStore, activePromptId: tpl.id });
                          setRenamingTarget(null);
                        }}
                        className={[
                          'flex flex-col items-start rounded-xl border p-3 text-left transition-colors',
                          selected
                            ? 'border-accent bg-accent-dim/45'
                            : 'border-[var(--border)] bg-[var(--elevated)] hover:border-line-strong',
                        ].join(' ')}
                      >
                        <div className="flex w-full items-center justify-between gap-1.5">
                          <span
                            className={[
                              'truncate text-[0.875rem] font-semibold',
                              selected ? 'text-accent' : 'text-[var(--text)]',
                            ].join(' ')}
                          >
                            {tpl.name}
                          </span>
                          <span className="shrink-0 rounded bg-[var(--panel)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--text-dim)]">
                            {modified ? '已修改' : tpl.category}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[0.75rem] leading-snug text-[var(--text-dim)]">
                          {tpl.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {renamingTarget === 'prompt' && (
                <div className="flex items-center gap-2 rounded-xl border border-accent/60 bg-[var(--elevated)] p-3">
                  <span className="text-[0.8125rem] text-[var(--text-dim)]">模板名称：</span>
                  <input
                    type="text"
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename();
                      if (e.key === 'Escape') setRenamingTarget(null);
                    }}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-1 text-[0.875rem] text-[var(--text)] focus:border-accent "
                  />
                  <button
                    type="button"
                    onClick={commitRename}
                    className="rounded-lg bg-accent px-3 py-1 text-[0.8125rem] font-semibold text-accent-ink"
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenamingTarget(null)}
                    className="rounded-lg border border-[var(--border)] px-3 py-1 text-[0.8125rem] text-[var(--text-dim)]"
                  >
                    取消
                  </button>
                </div>
              )}

              {/* 提示词大编辑区 */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[0.875rem] font-medium text-[var(--text)]">
                    提示词内容（{activePrompt.name}）
                  </label>
                  <span className="font-mono text-[0.75rem] text-[var(--text-dim)]">
                    {activePrompt.content.length} 字符
                  </span>
                </div>
                <textarea
                  rows={9}
                  value={activePrompt.content}
                  disabled={isRunning}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    onPromptStoreChange({
                      ...promptStore,
                      templates: promptStore.templates.map((t) =>
                        t.id === activePrompt.id ? { ...t, content: nextVal } : t,
                      ),
                    });
                  }}
                  placeholder="输入针对当前片源类型的翻译风格、语气与称呼规范..."
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--elevated)] p-3.5 text-[0.875rem] leading-relaxed text-[var(--text)] focus:border-accent "
                />
              </div>

              {/* 可折叠查看引擎自动附加的对齐协议 */}
              <div className="rounded-xl border border-[var(--border-soft)] bg-[var(--elevated)]">
                <button
                  type="button"
                  onClick={() => setShowProtocolPreview((v) => !v)}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)]"
                >
                  <span>查看引擎自动附加的对齐与标签保护协议（只读）</span>
                  <span>{showProtocolPreview ? '收起 ▲' : '展开 ▼'}</span>
                </button>
                {showProtocolPreview && (
                  <pre className="whitespace-pre-wrap border-t border-[var(--border-soft)] px-4 py-3 font-mono text-[0.75rem] leading-relaxed text-[var(--text-dim)]">
                    {LOCKED_ALIGNMENT_PROTOCOL_RULES}
                  </pre>
                )}
              </div>
            </div>
          )}

          {/* ================= TAB 3: 术语表 ================= */}
          {activeTab === 'glossary' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[var(--border)] bg-[var(--elevated)] p-4">
                <div>
                  <div className="text-[0.9375rem] font-semibold text-[var(--text)]">
                    启用术语表约束
                  </div>
                  <p className="mt-0.5 text-[0.8125rem] text-[var(--text-dim)]">
                    开启后会将当前术语表附带在翻译请求中，确保多集人名、地名与专有名词译法统一
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={glossaryStore.enabled}
                  disabled={isRunning}
                  onClick={() =>
                    onGlossaryStoreChange({ ...glossaryStore, enabled: !glossaryStore.enabled })
                  }
                  className={[
                    'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-45',
                    glossaryStore.enabled ? 'bg-accent' : 'bg-line-strong',
                  ].join(' ')}
                >
                  <span
                    className={[
                      'inline-block h-4.5 w-4.5 rounded-full bg-fg transition-transform',
                      glossaryStore.enabled ? 'translate-x-5.5' : 'translate-x-1',
                    ].join(' ')}
                  />
                </button>
              </div>

              <div className="rounded-xl border border-[var(--border)] bg-[var(--elevated)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-[0.875rem] font-medium text-[var(--text)]">
                    选择术语表（可按不同剧集/系列分别维护）
                  </label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={handleAddGlossary}
                      className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[0.8125rem] text-[var(--text)] hover:border-accent disabled:opacity-45"
                    >
                      + 新建术语表
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setRenamingTarget('glossary');
                        setRenameDraft(activeGlossary.name);
                      }}
                      className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-45"
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      disabled={isRunning || glossaryStore.glossaries.length <= 1}
                      onClick={handleDeleteGlossary}
                      className="rounded-md border border-danger/40 bg-danger/10 px-2.5 py-1 text-[0.8125rem] text-danger-soft hover:bg-danger/20 disabled:opacity-35"
                    >
                      删除
                    </button>
                  </div>
                </div>

                {renamingTarget === 'glossary' ? (
                  <div className="mt-2.5 flex items-center gap-2">
                    <input
                      type="text"
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename();
                        if (e.key === 'Escape') setRenamingTarget(null);
                      }}
                      placeholder="例如：权游专有名词 / 柯南人物表"
                      className="min-w-0 flex-1 rounded-lg border border-accent bg-[var(--panel)] px-3 py-1.5 text-[0.875rem] text-[var(--text)] "
                    />
                    <button
                      type="button"
                      onClick={commitRename}
                      className="rounded-lg bg-accent px-3 py-1.5 text-[0.8125rem] font-semibold text-accent-ink"
                    >
                      保存名称
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingTarget(null)}
                      className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[0.8125rem] text-[var(--text-dim)]"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <select
                    value={activeGlossary.id}
                    disabled={isRunning}
                    onChange={(e) =>
                      onGlossaryStoreChange({ ...glossaryStore, activeGlossaryId: e.target.value })
                    }
                    className="mt-2.5 w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-[0.875rem] text-[var(--text)] focus:border-accent "
                  >
                    {glossaryStore.glossaries.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}（{countGlossaryEntries(g.content)} 条）
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[0.875rem] font-medium text-[var(--text)]">
                    词条列表（每行一条，格式：<code className="font-mono">原文 = 译文</code>，以 <code className="font-mono">#</code> 开头为注释）
                  </label>
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-[0.75rem] text-[var(--text-dim)]">
                      有效词条 {activeGlossaryCount} 条
                    </span>
                    {activeGlossary.content.trim() && (
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() =>
                          onGlossaryStoreChange({
                            ...glossaryStore,
                            glossaries: glossaryStore.glossaries.map((g) =>
                              g.id === activeGlossary.id ? { ...g, content: '' } : g,
                            ),
                          })
                        }
                        className="text-[0.75rem] text-danger-soft hover:underline disabled:opacity-45"
                      >
                        清空词条
                      </button>
                    )}
                  </div>
                </div>
                <textarea
                  rows={10}
                  value={activeGlossary.content}
                  disabled={isRunning}
                  onChange={(e) => {
                    const nextContent = e.target.value;
                    onGlossaryStoreChange({
                      ...glossaryStore,
                      glossaries: glossaryStore.glossaries.map((g) =>
                        g.id === activeGlossary.id ? { ...g, content: nextContent } : g,
                      ),
                    });
                  }}
                  placeholder={
                    '# 人名与专有名词示例\nTomiko = 富美子\nWinterfell = 临冬城\nStark Industries = 斯塔克工业'
                  }
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--elevated)] p-3.5 font-mono text-[0.875rem] leading-relaxed text-[var(--text)] focus:border-accent "
                />
              </div>
            </div>
          )}
        </div>

        {/* 底部关闭栏 */}
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border)] bg-[var(--elevated)] px-6 py-3.5">
          <span className="text-[0.8125rem] text-[var(--text-dim)]">
            修改已自动实时保存，关闭后立即生效
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-accent hover:bg-accent-hover px-5 py-1.5 text-[0.875rem] font-semibold text-accent-ink "
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
