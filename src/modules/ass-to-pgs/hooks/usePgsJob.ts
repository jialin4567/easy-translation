'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { cancelPgsJob, createPgsJob, getPgsJob, PgsApiError } from '../lib/api';
import type { CreatePgsJobInput, PgsJobSnapshot, PgsJobStatus } from '../lib/api';
import {
  initialJobState,
  isActiveJobStatus,
  isTerminalJobStatus,
  jobReducer,
  nextPollDelayMs,
} from '../lib/jobReducer';
import type { PgsJobState } from '../lib/jobReducer';
import {
  clearActiveJobId,
  loadActiveJobId,
  loadJobHistory,
  mergeHistory,
  saveActiveJobId,
  saveJobHistory,
  shouldUpdateHistoryEntry,
  toHistoryEntry,
} from '../lib/jobStorage';
import { toEpochMs } from '../lib/format';
import type { PgsHistoryEntry } from '../lib/jobStorage';

const STATUS_ANNOUNCEMENTS: Record<PgsJobStatus, string> = {
  queued: '渲染任务已提交，正在排队',
  rendering: '渲染已开始',
  done: '渲染完成，可以下载 .sup 文件',
  failed: '渲染失败',
  cancelled: '渲染任务已取消',
};

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export interface PgsJobController {
  state: PgsJobState;
  now: number;
  history: PgsHistoryEntry[];
  announce: string;
  submit: (input: CreatePgsJobInput) => Promise<boolean>;
  openCancel: () => void;
  dismissCancel: () => void;
  confirmCancel: () => void;
  removeHistory: (id: string) => void;
  /** 下载返回 410/ARTIFACT_EXPIRED 时同步“产物已清理”状态。 */
  markArtifactExpired: (jobId: string) => void;
  hasActiveJob: boolean;
}

export function usePgsJob(
  pushToast: (message: string, kind?: 'info' | 'ok' | 'err') => void,
): PgsJobController {
  const [state, dispatch] = useReducer(jobReducer, initialJobState);
  const [history, setHistory] = useState<PgsHistoryEntry[]>([]);
  const [announce, setAnnounce] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const historyRef = useRef<PgsHistoryEntry[]>([]);
  const submitLockRef = useRef(false);
  const cancelLockRef = useRef(false);
  const submittedRef = useRef(false);
  const lastAnnouncedRef = useRef<string>('idle');

  // localStorage 仅在客户端读取，避免 SSR 水合不一致。
  useEffect(() => {
    queueMicrotask(() => {
      const loaded = loadJobHistory();
      historyRef.current = loaded;
      setHistory(loaded);
    });
  }, []);

  const commitHistory = useCallback((snapshot: PgsJobSnapshot) => {
    const existing = historyRef.current.find((entry) => entry.id === snapshot.id);
    // 同状态下 `artifactExpired` 也可能从 false 变 true（产物按 TTL 清理），
    // 只比较 status 会漏掉这次更新，导致历史记录仍显示可下载。
    if (!shouldUpdateHistoryEntry(existing, snapshot)) return;
    const next = mergeHistory(historyRef.current, toHistoryEntry(snapshot));
    historyRef.current = next;
    setHistory(next);
    saveJobHistory(next);
  }, []);

  const handleSnapshot = useCallback(
    (snapshot: PgsJobSnapshot) => {
      dispatch({ type: 'snapshot', snapshot });
      commitHistory(snapshot);

      if (isTerminalJobStatus(snapshot.status)) clearActiveJobId();
      else saveActiveJobId(snapshot.id);

      if (lastAnnouncedRef.current !== snapshot.status) {
        lastAnnouncedRef.current = snapshot.status;
        setAnnounce(STATUS_ANNOUNCEMENTS[snapshot.status]);
      }
    },
    [commitHistory],
  );

  // 切页返回时续接 sessionStorage 中的活跃任务。
  useEffect(() => {
    const id = loadActiveJobId();
    if (!id) return;
    let cancelled = false;
    void (async () => {
      try {
        const snapshot = await getPgsJob(id);
        // 用户已提交新任务时，不再用旧任务快照覆盖当前状态。
        if (!cancelled && !submittedRef.current) handleSnapshot(snapshot);
      } catch (error) {
        if (cancelled || submittedRef.current) return;
        // 只有“记录确实不存在/已过期”才清掉续接点；
        // 瞬时网络错误、5xx 或 CORS 抖动保留 activeJobId，等下次切回再续接。
        if (error instanceof PgsApiError && (error.status === 404 || error.status === 410)) {
          clearActiveJobId();
          const message = '任务记录已失效（可能是服务重启或超过记录保留期），请重新提交';
          setAnnounce(message);
          dispatch({ type: 'expire', error: message });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [handleSnapshot]);

  // 轮询：1s 起，30s 后退避到 2s；页面隐藏时暂停，切回立即刷新。
  useEffect(() => {
    const id = state.snapshot?.id;
    if (!id || !isActiveJobStatus(state.snapshot?.status)) return;

    let cancelled = false;
    let inFlight = false;
    let timer: number | null = null;
    const startedAt = Date.now();

    const schedule = (delay: number) => {
      if (cancelled) return;
      timer = window.setTimeout(() => {
        timer = null;
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (cancelled || inFlight) return;
      if (typeof document !== 'undefined' && document.hidden) {
        schedule(2000);
        return;
      }
      inFlight = true;
      try {
        const snapshot = await getPgsJob(id);
        if (cancelled) return;
        handleSnapshot(snapshot);
        if (isActiveJobStatus(snapshot.status)) {
          schedule(nextPollDelayMs(Date.now() - startedAt));
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof PgsApiError && (error.status === 404 || error.status === 410)) {
          clearActiveJobId();
          const message = '任务记录已失效（可能是服务重启或超过记录保留期），请重新提交';
          setAnnounce(message);
          dispatch({ type: 'expire', error: message });
          return;
        }
        dispatch({ type: 'poll-failure', error: describeError(error) });
        schedule(2000);
      } finally {
        inFlight = false;
      }
    };

    const onVisibility = () => {
      if (typeof document === 'undefined' || document.hidden) return;
      // 已有请求在飞时交给它的完成回调继续排程，避免切屏叠发。
      if (inFlight) return;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      void poll();
    };

    schedule(1000);
    document.addEventListener('visibilitychange', onVisibility);
    // bfcache 恢复时不一定触发 visibilitychange，补一次立即轮询。
    window.addEventListener('pageshow', onVisibility);

    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onVisibility);
    };
  }, [handleSnapshot, state.snapshot?.id, state.snapshot?.status]);

  // 活跃任务计时器
  useEffect(() => {
    if (!isActiveJobStatus(state.snapshot?.status)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [state.snapshot?.status]);

  // 产物 TTL：未到期时保留低频刷新（临近 60s 提速到 1s）；到期后仅驱动界面
  // 切换到“产物已清理”态，任务记录仍由服务端保留（默认 24 小时）。
  const expiryTimes = useMemo(() => {
    const times: number[] = [];
    if (state.snapshot?.status === 'done') {
      const time = toEpochMs(state.snapshot.expiresAt);
      if (time !== null) times.push(time);
    }
    for (const entry of history) {
      if (entry.status !== 'done') continue;
      const time = toEpochMs(entry.expiresAt);
      if (time !== null) times.push(time);
    }
    return times.sort((a, b) => a - b);
  }, [history, state.snapshot]);
  const expirySignature = expiryTimes.join(',');

  useEffect(() => {
    if (isActiveJobStatus(state.snapshot?.status)) return;
    const hasFutureExpiry = expiryTimes.some((time) => time > Date.now());
    if (!hasFutureExpiry) return;

    let timer: number | null = null;
    const scheduleNext = () => {
      const next = expiryTimes.find((time) => time > Date.now());
      if (next === undefined) return;
      const delay = next - Date.now() <= 60_000 ? 1000 : 15_000;
      timer = window.setTimeout(() => {
        timer = null;
        setNow(Date.now());
        scheduleNext();
      }, delay);
    };
    scheduleNext();

    return () => {
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [expirySignature, expiryTimes, state.snapshot?.status]);

  const submit = useCallback(
    async (input: CreatePgsJobInput): Promise<boolean> => {
      if (submitLockRef.current) return false;
      submitLockRef.current = true;
      submittedRef.current = true;
      dispatch({ type: 'request-start' });
      lastAnnouncedRef.current = 'queued';
      setAnnounce('正在提交渲染任务…');
      try {
        const snapshot = await createPgsJob(input);
        handleSnapshot(snapshot);
        pushToast(`已提交渲染任务：${snapshot.fileName}`, 'ok');
        return true;
      } catch (error) {
        const message = describeError(error);
        dispatch({ type: 'request-failure', error: message });
        setAnnounce(`渲染任务提交失败：${message}`);
        pushToast(`提交失败：${message}`, 'err');
        return false;
      } finally {
        submitLockRef.current = false;
      }
    },
    [handleSnapshot, pushToast],
  );

  const openCancel = useCallback(() => dispatch({ type: 'cancel-open' }), []);
  const dismissCancel = useCallback(() => dispatch({ type: 'cancel-dismiss' }), []);

  const confirmCancel = useCallback(() => {
    const id = state.snapshot?.id;
    if (!id || cancelLockRef.current) return;
    if (!isActiveJobStatus(state.snapshot?.status)) return;

    cancelLockRef.current = true;
    dispatch({ type: 'cancel-confirm' });

    void (async () => {
      try {
        const snapshot = await cancelPgsJob(id);
        handleSnapshot(snapshot);
        if (snapshot.status === 'cancelled') pushToast('渲染任务已取消', 'info');
        else if (snapshot.status === 'done') pushToast('任务已完成，无法取消', 'info');
        else if (snapshot.status === 'failed') pushToast('任务已结束（渲染失败），无法取消', 'info');
        else pushToast('取消请求已提交', 'info');
      } catch (error) {
        dispatch({ type: 'cancel-failure', error: describeError(error) });
        pushToast(`取消失败：${describeError(error)}`, 'err');
      } finally {
        cancelLockRef.current = false;
      }
    })();
  }, [handleSnapshot, pushToast, state.snapshot]);

  // 取消确认面板：5s 自动还原，Esc 还原。
  useEffect(() => {
    if (!state.cancelConfirmOpen) return;
    const timer = window.setTimeout(() => dispatch({ type: 'cancel-dismiss' }), 5000);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dispatch({ type: 'cancel-dismiss' });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [state.cancelConfirmOpen]);

  const removeHistory = useCallback((id: string) => {
    const next = historyRef.current.filter((entry) => entry.id !== id);
    historyRef.current = next;
    setHistory(next);
    saveJobHistory(next);
  }, []);

  /**
   * 下载遇到 410/ARTIFACT_EXPIRED：服务的产物已被 TTL 清理，
   * 立即把当前快照和历史记录都标记为 `artifactExpired`，避免按钮仍可点。
   */
  const markArtifactExpired = useCallback((jobId: string) => {
    dispatch({ type: 'artifact-expired', jobId });
    const current = historyRef.current;
    const index = current.findIndex((entry) => entry.id === jobId);
    const target = index >= 0 ? current[index] : undefined;
    if (!target || target.artifactExpired) return;
    const next = current.map((entry, itemIndex) =>
      itemIndex === index ? { ...entry, artifactExpired: true } : entry,
    );
    historyRef.current = next;
    setHistory(next);
    saveJobHistory(next);
  }, []);

  return {
    state,
    now,
    history,
    announce,
    submit,
    openCancel,
    dismissCancel,
    confirmCancel,
    removeHistory,
    markArtifactExpired,
    hasActiveJob: isActiveJobStatus(state.snapshot?.status),
  };
}
