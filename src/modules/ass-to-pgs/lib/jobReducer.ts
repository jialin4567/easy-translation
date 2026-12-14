import type { PgsJobSnapshot, PgsJobStatus } from './api';

/**
 * 页面阶段。`expired` 表示任务记录本身已失效（服务重启或超过元数据保留期），
 * 与 `failed`（引擎渲染失败）严格区分，避免把“记录没了”误报成“渲染失败”。
 */
export type PgsJobPhase = 'idle' | PgsJobStatus | 'expired';

export interface PgsJobState {
  phase: PgsJobPhase;
  snapshot: PgsJobSnapshot | null;
  /** 提交请求进行中（防止连点）。 */
  requestPending: boolean;
  /** 取消的两步确认面板是否展开。 */
  cancelConfirmOpen: boolean;
  /** 已确认取消、等待 DELETE 返回（锁定防重）。 */
  cancelPending: boolean;
  error: string | null;
}

export const initialJobState: PgsJobState = {
  phase: 'idle',
  snapshot: null,
  requestPending: false,
  cancelConfirmOpen: false,
  cancelPending: false,
  error: null,
};

export type PgsJobAction =
  | { type: 'request-start' }
  | { type: 'request-success'; snapshot: PgsJobSnapshot }
  | { type: 'request-failure'; error: string }
  | { type: 'snapshot'; snapshot: PgsJobSnapshot }
  | { type: 'poll-failure'; error: string }
  | { type: 'expire'; error: string }
  | { type: 'artifact-expired'; jobId: string }
  | { type: 'cancel-open' }
  | { type: 'cancel-dismiss' }
  | { type: 'cancel-confirm' }
  | { type: 'cancel-success'; snapshot: PgsJobSnapshot }
  | { type: 'cancel-failure'; error: string; snapshot?: PgsJobSnapshot | null }
  | { type: 'reset' };

export function isActiveJobStatus(status: PgsJobPhase | null | undefined): boolean {
  return status === 'queued' || status === 'rendering';
}

export function isTerminalJobStatus(status: PgsJobPhase | null | undefined): boolean {
  return (
    status === 'done' || status === 'failed' || status === 'cancelled' || status === 'expired'
  );
}

/** 轮询间隔：前 30 秒 1s，之后退避到 2s。 */
export function nextPollDelayMs(elapsedMs: number): number {
  return elapsedMs < 30_000 ? 1000 : 2000;
}

export const JOB_STATUS_LABELS: Record<PgsJobStatus, string> = {
  queued: '排队中',
  rendering: '渲染中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export function jobStatusLabel(status: PgsJobPhase): string {
  if (status === 'idle') return '待提交';
  if (status === 'expired') return '记录已失效';
  return JOB_STATUS_LABELS[status];
}

/**
 * 任务状态机：
 * - 终态后不允许再打开取消确认；
 * - 确认取消后锁定，重复确认 / 轮询快照都不会解锁；
 * - 取消请求失败（含 409 已终态）时用返回快照同步终态并解除锁定。
 */
export function jobReducer(state: PgsJobState, action: PgsJobAction): PgsJobState {
  switch (action.type) {
    case 'request-start':
      if (state.requestPending) return state;
      return {
        ...state,
        phase: 'queued',
        snapshot: null,
        requestPending: true,
        cancelConfirmOpen: false,
        cancelPending: false,
        error: null,
      };

    case 'request-success':
      return {
        ...state,
        phase: action.snapshot.status,
        snapshot: action.snapshot,
        requestPending: false,
        cancelConfirmOpen: false,
        cancelPending: false,
        error: null,
      };

    case 'request-failure':
      return {
        ...state,
        phase: 'idle',
        requestPending: false,
        cancelConfirmOpen: false,
        cancelPending: false,
        error: action.error,
      };

    case 'snapshot': {
      const status = action.snapshot.status;
      return {
        ...state,
        phase: status,
        snapshot: action.snapshot,
        requestPending: false,
        cancelConfirmOpen: isActiveJobStatus(status) ? state.cancelConfirmOpen : false,
        cancelPending: isActiveJobStatus(status) ? state.cancelPending : false,
        // 轮询成功即代表网络恢复：不要继续保留上一次轮询错误。
        error: action.snapshot.error ?? null,
      };
    }

    case 'poll-failure':
      return { ...state, error: action.error };

    case 'expire':
      return {
        ...state,
        phase: 'expired',
        snapshot: null,
        requestPending: false,
        cancelConfirmOpen: false,
        cancelPending: false,
        error: action.error,
      };

    case 'artifact-expired': {
      // 仅把对应的成功任务标记为产物已清理；渲染仍然算完成，不能误标成失败。
      const snapshot = state.snapshot;
      if (!snapshot || snapshot.id !== action.jobId || snapshot.status !== 'done') return state;
      if (snapshot.artifactExpired) return state;
      return { ...state, snapshot: { ...snapshot, artifactExpired: true } };
    }

    case 'cancel-open':
      if (!isActiveJobStatus(state.phase) || state.cancelPending) return state;
      return { ...state, cancelConfirmOpen: true };

    case 'cancel-dismiss':
      return state.cancelConfirmOpen ? { ...state, cancelConfirmOpen: false } : state;

    case 'cancel-confirm':
      if (!state.cancelConfirmOpen || state.cancelPending) return state;
      if (!isActiveJobStatus(state.phase)) return { ...state, cancelConfirmOpen: false };
      return { ...state, cancelConfirmOpen: false, cancelPending: true };

    case 'cancel-success': {
      const status = action.snapshot.status;
      return {
        ...state,
        phase: status,
        snapshot: action.snapshot,
        cancelPending: false,
        cancelConfirmOpen: false,
        error: action.snapshot.error ?? null,
      };
    }

    case 'cancel-failure': {
      const snapshot = action.snapshot ?? state.snapshot;
      return {
        ...state,
        phase: snapshot ? snapshot.status : state.phase,
        snapshot,
        cancelPending: false,
        cancelConfirmOpen: false,
        error: action.error,
      };
    }

    case 'reset':
      return initialJobState;

    default:
      return state;
  }
}
