import type { TranslatorFileJob } from './resumeStore';

export interface PlannedTranslationRun {
  /** 是否保留内存中已译条目（只重译 pending / failed）。 */
  onlyIncomplete: boolean;
  jobs: TranslatorFileJob[];
  /** 是否清空了队列日志/整体替换内存任务。 */
  reset: boolean;
}

/**
 * 规划一次翻译任务。
 *
 * `onlyIncomplete` 直接决定是否保留内存中已译条目；`persist`（即
 * `prefs.useCache`）只控制是否把重置后的任务写入 IndexedDB，绝不能反过来
 * 把「仅重译失败」降级成全量重翻。
 */
export function planTranslationRun(
  targetJobs: TranslatorFileJob[],
  onlyIncomplete: boolean,
  persist: boolean,
  save: (job: TranslatorFileJob) => void = () => {},
): PlannedTranslationRun {
  if (onlyIncomplete) {
    return { onlyIncomplete: true, jobs: targetJobs, reset: false };
  }

  const jobs = targetJobs.map((job) => {
    const nextJob: TranslatorFileJob = {
      ...job,
      cues: job.cues.map((cue) => ({
        ...cue,
        translatedText: '',
        rawTranslatedText: undefined,
        status: 'pending' as const,
        errorMessage: undefined,
      })),
      updatedAt: Date.now(),
    };
    if (persist) save(nextJob);
    return nextJob;
  });

  return { onlyIncomplete: false, jobs, reset: true };
}
