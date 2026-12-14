'use client';

import { ChangeEvent, useEffect, useRef, useState } from 'react';
import { UiScale, usePipelineUi } from '@/components/PipelineUiContext';
import {
  applyPersonalConfig,
  collectPersonalConfig,
  CONFIG_FILE_MAX_BYTES,
  parsePersonalConfigJson,
  serializePersonalConfig,
} from '@/lib/configExportImport';

interface ConfigBackupModalProps {
  open: boolean;
  onClose: () => void;
}

type StatusKind = 'info' | 'ok' | 'err' | null;

const SCALE_OPTIONS: Array<{ value: UiScale; label: string }> = [
  { value: 1, label: '100%' },
  { value: 1.1, label: '110%' },
  { value: 1.25, label: '125%' },
];

function downloadTextFile(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function ConfigBackupModal({ open, onClose }: ConfigBackupModalProps) {
  const { uiScale, setUiScale } = usePipelineUi();
  const [includeApiKeys, setIncludeApiKeys] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [statusKind, setStatusKind] = useState<StatusKind>(null);
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const handleExport = () => {
    try {
      const config = collectPersonalConfig({ includeApiKeys });
      const text = serializePersonalConfig(config);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      downloadTextFile(`subtitle_pipeline_config_${stamp}.json`, text);
      setStatusKind('ok');
      setStatus(
        includeApiKeys
          ? '配置已导出（包含 API Key，请立即妥善保管，切勿分享或上传公共仓库）。'
          : '配置已导出，默认已剥离 API Key；导出 JSON 仍包含自定义接口地址、提示词与术语表，对外分享前请自行核对。',
      );
    } catch {
      setStatusKind('err');
      setStatus('导出失败，请检查浏览器是否允许下载文件。');
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setBusy(true);
    setStatus(null);
    setStatusKind(null);
    try {
      // 在把文件读入内存之前先做大小限制，避免超大文件卡死页面。
      if (file.size > CONFIG_FILE_MAX_BYTES) {
        setStatusKind('err');
        setStatus(
          `配置文件过大（${(file.size / (1024 * 1024)).toFixed(2)} MB），上限为 2 MB，请选择有效的配置备份。`,
        );
        return;
      }
      const text = await file.text();
      const parsed = parsePersonalConfigJson(text);
      if (!parsed.ok) {
        setStatusKind('err');
        setStatus(parsed.error);
        return;
      }

      const result = applyPersonalConfig(parsed.config);
      setStatusKind('ok');
      setStatus(
        `配置导入成功：${result.profileCount} 个模型方案、${result.promptTemplateCount} 个提示词模板、${result.glossaryCount} 个术语表已写入，并已通知当前页面实时刷新。${
          result.preservedApiKeyCount > 0
            ? ` 已自动保留本机 ${result.preservedApiKeyCount} 个方案中已填写的 API Key。`
            : ''
        }${
          result.requiresApiKeyEntryCount > 0
            ? ` 以下 ${result.requiresApiKeyEntryCount} 个方案未自动填充本机 Key（新导入、本机未配置，或服务商/接口地址与本机不一致），如需使用请手动填写。`
            : ''
        }`,
      );
    } catch (error) {
      setStatusKind('err');
      setStatus(
        error instanceof Error
          ? `导入失败：${error.message}`
          : '导入失败：配置无法写入浏览器本地存储。',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="config-backup-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-y-auto rounded-xl border border-line bg-panel shadow-[var(--shadow-modal)]"
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            <h3 id="config-backup-title" className="text-[1rem] font-semibold text-fg">
              设置与备份
            </h3>
            <p className="mt-1 text-[0.8125rem] text-fg-dim">
              调节界面缩放，导出 / 导入个人清理偏好、模型方案、提示词、术语表、翻译偏好与 ASS 样式。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-line bg-transparent px-2.5 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:border-line-strong hover:text-fg"
          >
            关闭
          </button>
        </div>

        <div className="space-y-5 px-5 py-4">
          <section className="rounded-lg border border-line bg-elevated p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h4 className="text-[0.875rem] font-semibold text-fg">界面缩放</h4>
                <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
                  适配 2K / 4K 高分屏，选择后立即生效并保存在当前浏览器。
                </p>
              </div>
              <div
                role="group"
                aria-label="界面缩放"
                className="flex items-center gap-1 rounded-lg border border-line bg-panel p-0.5"
              >
                {SCALE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={uiScale === opt.value}
                    onClick={() => setUiScale(opt.value)}
                    className={[
                      'rounded-md px-3 py-1 font-mono text-[0.8125rem] transition-colors',
                      uiScale === opt.value
                        ? 'bg-accent font-semibold text-accent-ink'
                        : 'text-fg-dim hover:bg-elevated-2 hover:text-fg',
                    ].join(' ')}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <section className="rounded-lg border border-line bg-elevated p-4">
            <h4 className="text-[0.875rem] font-semibold text-fg">导出配置 JSON</h4>
            <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
              默认会强制清空全部模型方案中的 API Key；导出 JSON 仍包含自定义接口地址、提示词与术语表，对外分享前请自行核对。
            </p>

            <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-lg border border-danger/45 bg-danger-dim p-3">
              <input
                type="checkbox"
                checked={includeApiKeys}
                onChange={(event) => setIncludeApiKeys(event.target.checked)}
                className="mt-0.5 h-4 w-4 accent-danger"
              />
              <span className="text-[0.8125rem] leading-relaxed text-danger-strong">
                <strong>包含 API Key（仅限本人离线迁移，切勿分享）</strong>
                <br />
                <span className="text-[0.75rem] text-danger-soft">
                  勾选后导出的 JSON 将包含明文密钥，请勿上传网盘、聊天工具或任何公共仓库。
                </span>
              </span>
            </label>

            <button
              type="button"
              onClick={handleExport}
              className="mt-3 rounded-lg bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
            >
              导出配置 (.json)
            </button>
          </section>

          <section className="rounded-lg border border-line bg-elevated p-4">
            <h4 className="text-[0.875rem] font-semibold text-fg">导入配置 JSON</h4>
            <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
              导入前会严格校验结构。若备份中的 API Key 为空，且本机已有同 ID 或同名称方案填写了密钥，将自动保留本机密钥，避免误清空。
            </p>

            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                void handleImportFile(event);
              }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
              className="mt-3 rounded-lg border border-line bg-transparent px-4 py-1.5 text-[0.875rem] font-semibold text-fg transition-colors hover:border-line-strong hover:text-accent disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy ? '正在校验与导入…' : '选择配置文件并导入'}
            </button>
          </section>

          {status && (
            <p
              className={[
                'rounded-lg border px-3 py-2 text-[0.8125rem] leading-relaxed',
                statusKind === 'ok'
                  ? 'border-ok/55 bg-ok-dim text-ok-soft'
                  : statusKind === 'err'
                    ? 'border-danger/55 bg-danger-dim text-danger-strong'
                    : 'border-line bg-bg text-fg',
              ].join(' ')}
            >
              {status}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
