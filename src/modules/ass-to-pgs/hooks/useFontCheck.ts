'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchServerFonts, refreshServerFonts } from '@/modules/ass-converter/fontLoader';
import type { ServerFontItem } from '@/lib/serverFonts';
import { checkAssFonts } from '../lib/api';
import type {
  PgsAvailableFont,
  PgsFontCheckResult,
  PgsFontUsage,
  PgsMatchedFont,
} from '../lib/api';
import { normalizeAssFontName } from '../lib/assMeta';
import type { AssMeta } from '../lib/assMeta';

export type FontCheckStatus = 'idle' | 'loading' | 'ready' | 'error';
export type FontCheckSource = 'server' | 'local' | null;

export interface FontCheckController {
  status: FontCheckStatus;
  result: PgsFontCheckResult | null;
  source: FontCheckSource;
  error: string | null;
  rescanning: boolean;
  runCheck: () => Promise<void>;
  rescanFonts: () => Promise<void>;
}

const AUTO_DELAY_MS = 800;

function toUsage(usage: AssMeta['fonts'][number]): PgsFontUsage {
  return {
    name: usage.name,
    normalizedName: usage.normalizedName,
    isVertical: usage.isVertical,
    usages: { styles: usage.styles, inlineCount: usage.inlineCount },
  };
}

function buildLocalResult(meta: AssMeta, catalog: readonly ServerFontItem[]): PgsFontCheckResult {
  const byFamily = new Map<string, ServerFontItem>();
  for (const font of catalog) {
    const key = normalizeAssFontName(font.family);
    if (!byFamily.has(key)) byFamily.set(key, font);
  }

  const matched: PgsMatchedFont[] = [];
  const missing: PgsFontUsage[] = [];
  for (const usage of meta.fonts) {
    const font = byFamily.get(usage.normalizedName);
    if (font) matched.push({ ...toUsage(usage), source: font.source });
    else missing.push(toUsage(usage));
  }

  const availableFonts: PgsAvailableFont[] = [];
  const seen = new Set<string>();
  for (const font of catalog) {
    if (seen.has(font.family)) continue;
    seen.add(font.family);
    availableFonts.push({ family: font.family, source: font.source });
  }

  return { matched, missing, availableFonts };
}

/** ASS 字体预检：优先服务端 /api/pgs/check-fonts，失败时退回本地 /api/fonts 比对。 */
export function useFontCheck(
  meta: AssMeta | null,
  content: string,
  serverAvailable: boolean,
  pushToast: (message: string, kind?: 'info' | 'ok' | 'err') => void,
  onRescanCapabilities: () => void,
): FontCheckController {
  const [status, setStatus] = useState<FontCheckStatus>('idle');
  const [result, setResult] = useState<PgsFontCheckResult | null>(null);
  const [source, setSource] = useState<FontCheckSource>(null);
  const [error, setError] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);

  const runCheck = useCallback(async () => {
    if (!meta || !content.trim()) {
      setStatus('idle');
      setResult(null);
      setError(null);
      setSource(null);
      return;
    }

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const generation = ++generationRef.current;
    setStatus('loading');
    setError(null);

    const isStale = () => generation !== generationRef.current || controller.signal.aborted;

    if (serverAvailable) {
      try {
        const serverResult = await checkAssFonts(content, controller.signal);
        if (isStale()) return;
        setResult(serverResult);
        setSource('server');
        setStatus('ready');
        return;
      } catch (serverError) {
        if (isStale()) return;
        setError(
          `服务端字体预检不可用，已回退本地比对：${
            serverError instanceof Error ? serverError.message : String(serverError)
          }`,
        );
      }
    }

    try {
      const catalog = await fetchServerFonts();
      if (isStale()) return;
      const localResult = buildLocalResult(meta, catalog.fonts);
      setResult(localResult);
      setSource('local');
      setStatus('ready');
    } catch (localError) {
      if (isStale()) return;
      setStatus('error');
      setError(localError instanceof Error ? localError.message : String(localError));
    }
  }, [content, meta, serverAvailable]);

  // 文件被移除 / 清空时立即丢弃旧结果，避免继续展示上一个文件的预检信息。
  useEffect(() => {
    if (content.trim()) return;
    controllerRef.current?.abort();
    generationRef.current += 1;
    queueMicrotask(() => {
      setStatus('idle');
      setResult(null);
      setSource(null);
      setError(null);
    });
  }, [content]);

  useEffect(() => {
    if (!content.trim()) return;
    const timer = window.setTimeout(() => {
      void runCheck();
    }, AUTO_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controllerRef.current?.abort();
    };
  }, [content, runCheck]);

  const rescanFonts = useCallback(async () => {
    setRescanning(true);
    // 字体目录变化可能同时影响引擎/字体池能力，触发一次能力重新检测。
    onRescanCapabilities();
    try {
      await refreshServerFonts();
      await runCheck();
      pushToast('已重新扫描服务器字体目录，并重新预检当前 ASS', 'ok');
    } catch (scanError) {
      pushToast(
        `重新扫描字体失败：${scanError instanceof Error ? scanError.message : String(scanError)}`,
        'err',
      );
    } finally {
      setRescanning(false);
    }
  }, [onRescanCapabilities, pushToast, runCheck]);

  return { status, result, source, error, rescanning, runCheck, rescanFonts };
}
