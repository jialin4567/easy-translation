'use client';

import { useCallback, useEffect, useState } from 'react';
import { createId } from '@/lib/id';
import {
  acknowledgeRelayFiles,
  ensurePipelineStoreHydrated,
  getStagedFiles,
} from '@/modules/pipeline/store';
import type { AssMeta } from '../lib/assMeta';
import { parseAssMeta } from '../lib/assMeta';

export interface AssWorkspaceFile {
  id: string;
  fileName: string;
  content: string;
  meta: AssMeta;
  source: 'relay' | 'upload';
}

export interface RelayFilesController {
  files: AssWorkspaceFile[];
  selectedId: string | null;
  selectedFile: AssWorkspaceFile | null;
  relayReady: boolean;
  selectFile: (id: string) => void;
  ingestFiles: (incoming: FileList | File[]) => Promise<void>;
  removeFile: (id: string) => void;
}

function stripAssExtension(name: string): string {
  return name.replace(/\.ass$/i, '') || 'subtitle';
}

export function useRelayAssFiles(
  pushToast: (message: string, kind?: 'info' | 'ok' | 'err') => void,
  maxAssBytes: number | null,
): RelayFilesController {
  const [files, setFiles] = useState<AssWorkspaceFile[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [relayReady, setRelayReady] = useState(false);

  // 两阶段消费第 3 步接力槽：先水合 -> 写入状态 -> ack 并提示，避免刷新丢文件。
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        await ensurePipelineStoreHydrated();
        if (cancelled) return;
        const staged = getStagedFiles('ass-to-pgs');
        if (staged.length === 0) {
          setRelayReady(true);
          return;
        }

        const incoming: AssWorkspaceFile[] = staged.map((file) => ({
          id: file.id,
          fileName: file.fileName,
          content: file.content,
          meta: parseAssMeta(file.content),
          source: 'relay',
        }));
        setFiles((prev) => [
          ...prev.filter((file) => !incoming.some((item) => item.id === file.id)),
          ...incoming,
        ]);
        setSelectedId((prev) => prev ?? incoming[0]?.id ?? null);
        setRelayReady(true);

        await acknowledgeRelayFiles(
          'ass-to-pgs',
          incoming.map((file) => file.id),
        );
        // ack 是异步的，期间组件可能已卸载，避免卸载后再弹提示。
        if (cancelled) return;
        pushToast(`已从第 3 步接收 ${incoming.length} 个 ASS 文件`, 'ok');
      } catch (error) {
        if (cancelled) return;
        setRelayReady(true);
        pushToast(
          `读取第 3 步接力文件失败：${error instanceof Error ? error.message : String(error)}`,
          'err',
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pushToast]);

  const ingestFiles = useCallback(
    async (incomingList: FileList | File[]) => {
      const incoming = Array.from(incomingList);
      if (incoming.length === 0) return;

      const valid: AssWorkspaceFile[] = [];
      for (const raw of incoming) {
        if (!/\.ass$/i.test(raw.name)) {
          pushToast(`已跳过 ${raw.name}：仅支持 .ass 文件`, 'err');
          continue;
        }
        // 先按 File.size 拦截，避免对超大文件做无谓的全文读取。
        if (maxAssBytes && raw.size > maxAssBytes) {
          pushToast(
            `已跳过 ${raw.name}：${(raw.size / 1024 / 1024).toFixed(2)} MB 超过服务端上限`,
            'err',
          );
          continue;
        }
        const content = await raw.text();
        const meta = parseAssMeta(content);
        if (maxAssBytes && meta.byteLength > maxAssBytes) {
          pushToast(
            `已跳过 ${raw.name}：${(meta.byteLength / 1024 / 1024).toFixed(2)} MB 超过服务端上限`,
            'err',
          );
          continue;
        }
        if (!meta.ok && meta.error) pushToast(`${raw.name}：${meta.error}`, 'err');
        valid.push({
          id: createId(),
          fileName: fallbackName(raw.name),
          content,
          meta,
          source: 'upload',
        });
      }

      if (valid.length === 0) return;
      setFiles((prev) => [...prev, ...valid]);
      setSelectedId((prev) => prev ?? valid[0].id);
      pushToast(`已载入 ${valid.length} 个 ASS 文件（v1 一次渲染一个）`, 'ok');
    },
    [maxAssBytes, pushToast],
  );

  const removeFile = useCallback((id: string) => {
    setFiles((prev) => {
      const next = prev.filter((file) => file.id !== id);
      setSelectedId((current) => {
        if (current !== id) return current;
        return next[0]?.id ?? null;
      });
      return next;
    });
  }, []);

  const selectedFile = files.find((file) => file.id === selectedId) ?? files[0] ?? null;

  return {
    files,
    selectedId: selectedFile?.id ?? null,
    selectedFile,
    relayReady,
    selectFile: setSelectedId,
    ingestFiles,
    removeFile,
  };
}

function fallbackName(name: string): string {
  const base = stripAssExtension(name.trim());
  return `${base}.ass`;
}
