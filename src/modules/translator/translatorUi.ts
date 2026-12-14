export interface QueueCtaState {
  jobCount: number;
  isRunning: boolean;
  runningCount: number;
  totalPending: number;
  totalFailed: number;
  totalDone: number;
  missingApiKey: boolean;
}

/**
 * 挑出至少含 1 条失败字幕的任务：顶栏「重译失败」应覆盖整个队列，
 * 而不是只重译当前文件。配合 onlyIncomplete=true 复用已译条目。
 */
export function jobsWithFailedCues<T extends { cues: readonly { status: string }[] }>(
  jobs: readonly T[],
): T[] {
  return jobs.filter((job) => job.cues.some((cue) => cue.status === 'failed'));
}

/**
 * 主运行按钮文案：全部条目已结束且只剩失败时显示「重译失败」，
 * 与页头 `buildQueueCtaNote` 的失败提示保持一致。
 */
export function buildPrimaryRunLabel(state: {
  totalPending: number;
  totalFailed: number;
  totalDone: number;
}): string {
  if (state.totalPending === 0 && state.totalFailed > 0) return '重译失败';
  return state.totalDone > 0 ? '继续翻译' : '开始翻译';
}

/**
 * 主 CTA 下方的状态说明。失败条优先提示可重译，避免在
 * `totalPending === 0` 时误报「全部完成」。
 */
export function buildQueueCtaNote(state: QueueCtaState): string {
  if (state.jobCount === 0) return '请先添加至少一个字幕文件';
  if (state.isRunning) {
    return `正在翻译 ${state.runningCount} 个文件，进度自动写入本地缓存`;
  }
  if (state.totalPending === 0 && state.totalFailed > 0) {
    return `尚有 ${state.totalFailed} 条翻译失败，可点击「仅重译失败」补译`;
  }
  if (state.totalPending === 0 && state.totalDone > 0) {
    return '全部完成，可导出或送入第 3 步';
  }
  if (state.missingApiKey) {
    return '尚未填写 API Key，开始翻译会提示前往配置';
  }
  return `尚有 ${state.totalPending} 条待翻译`;
}
