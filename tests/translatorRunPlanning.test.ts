import { describe, expect, it, vi } from 'vitest';
import type { TranslatorFileJob } from '@/modules/translator/resumeStore';
import { planTranslationRun } from '@/modules/translator/runPlanning';
import { buildPrimaryRunLabel, buildQueueCtaNote, jobsWithFailedCues } from '@/modules/translator/translatorUi';

function createJob(): TranslatorFileJob {
  return {
    id: 'job-1',
    name: 'sample.srt',
    encoding: 'UTF-8',
    createdAt: 1,
    updatedAt: 1,
    cues: [
      {
        cueId: 'cue-1',
        index: 1,
        timecode: '00:00:01,000 --> 00:00:03,000',
        originalText: 'Hello',
        translatedText: '你好',
        status: 'done',
      },
      {
        cueId: 'cue-2',
        index: 2,
        timecode: '00:00:04,000 --> 00:00:06,000',
        originalText: 'Bye',
        translatedText: '',
        status: 'failed',
        errorMessage: 'timeout',
      },
    ],
  };
}

describe('planTranslationRun', () => {
  it('keeps already translated cues for retry-failed even when cache is off', () => {
    const save = vi.fn();
    const result = planTranslationRun([createJob()], true, false, save);

    expect(result.onlyIncomplete).toBe(true);
    expect(result.reset).toBe(false);
    expect(result.jobs[0].cues.map((c) => c.status)).toEqual(['done', 'failed']);
    expect(result.jobs[0].cues[0].translatedText).toBe('你好');
    // useCache=false 只意味着不写 IndexedDB。
    expect(save).not.toHaveBeenCalled();
  });

  it('resets every cue for a full retranslation and persists only when cache is on', () => {
    const save = vi.fn();
    const result = planTranslationRun([createJob()], false, true, save);

    expect(result.onlyIncomplete).toBe(false);
    expect(result.reset).toBe(true);
    expect(result.jobs[0].cues.every((c) => c.status === 'pending')).toBe(true);
    expect(result.jobs[0].cues.every((c) => c.translatedText === '')).toBe(true);
    expect(result.jobs[0].cues.every((c) => c.errorMessage === undefined)).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('resets in memory without writing when cache is off', () => {
    const save = vi.fn();
    const result = planTranslationRun([createJob()], false, false, save);

    expect(result.reset).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('jobsWithFailedCues', () => {
  it('collects every job that still has failed cues, not just the current file', () => {
    const doneJob = createJob();
    doneJob.id = 'job-done';
    doneJob.cues = doneJob.cues.map((cue) => ({ ...cue, status: 'done' as const }));

    const failedJob = createJob();
    failedJob.id = 'job-failed';

    const pendingJob = createJob();
    pendingJob.id = 'job-pending';
    pendingJob.cues = pendingJob.cues.map((cue) => ({ ...cue, status: 'pending' as const }));

    const picked = jobsWithFailedCues([doneJob, failedJob, pendingJob]);
    expect(picked.map((j) => j.id)).toEqual(['job-failed']);
  });

  it('returns an empty list when nothing failed', () => {
    const clean = createJob();
    clean.cues = clean.cues.map((cue) => ({ ...cue, status: 'done' as const }));
    expect(jobsWithFailedCues([clean])).toEqual([]);
  });
});

describe('buildPrimaryRunLabel', () => {
  it('shows retry-failed when the queue is fully settled with failures only', () => {
    expect(buildPrimaryRunLabel({ totalPending: 0, totalFailed: 3, totalDone: 0 })).toBe(
      '重译失败',
    );
    expect(buildPrimaryRunLabel({ totalPending: 0, totalFailed: 2, totalDone: 2 })).toBe(
      '重译失败',
    );
  });

  it('keeps start / continue wording for normal queues', () => {
    expect(buildPrimaryRunLabel({ totalPending: 3, totalFailed: 0, totalDone: 0 })).toBe(
      '开始翻译',
    );
    expect(buildPrimaryRunLabel({ totalPending: 3, totalFailed: 1, totalDone: 2 })).toBe(
      '继续翻译',
    );
    expect(buildPrimaryRunLabel({ totalPending: 0, totalFailed: 0, totalDone: 4 })).toBe(
      '继续翻译',
    );
  });
});

describe('buildQueueCtaNote', () => {
  const base = {
    jobCount: 2,
    isRunning: false,
    runningCount: 0,
    totalPending: 0,
    totalFailed: 0,
    totalDone: 4,
    missingApiKey: false,
  };

  it('reports failures instead of claiming everything is complete', () => {
    expect(buildQueueCtaNote({ ...base, totalDone: 2, totalFailed: 2 })).toContain(
      '尚有 2 条翻译失败',
    );
    expect(buildQueueCtaNote({ ...base, totalDone: 2, totalFailed: 2 })).not.toContain(
      '全部完成',
    );
  });

  it('still reports completion when no failures remain', () => {
    expect(buildQueueCtaNote(base)).toBe('全部完成，可导出或送入第 3 步');
  });

  it('prioritizes missing API key over remaining pending cues, and handles running state', () => {
    expect(buildQueueCtaNote({ ...base, totalPending: 3, missingApiKey: true })).toBe(
      '尚未填写 API Key，开始翻译会提示前往配置',
    );
    expect(buildQueueCtaNote({ ...base, totalPending: 3 })).toBe('尚有 3 条待翻译');
    expect(buildQueueCtaNote({ ...base, isRunning: true, runningCount: 1 })).toContain(
      '正在翻译 1 个文件',
    );
    expect(buildQueueCtaNote({ ...base, jobCount: 0 })).toBe('请先添加至少一个字幕文件');
  });
});
