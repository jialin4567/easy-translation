import { describe, expect, it } from 'vitest';
import { parseAssMeta, normalizeAssFontName, parseAssTime } from '@/modules/ass-to-pgs/lib/assMeta';
import {
  initialJobState,
  isActiveJobStatus,
  isTerminalJobStatus,
  jobReducer,
  jobStatusLabel,
  nextPollDelayMs,
} from '@/modules/ass-to-pgs/lib/jobReducer';
import type { PgsJobState } from '@/modules/ass-to-pgs/lib/jobReducer';
import type { PgsJobSnapshot } from '@/modules/ass-to-pgs/lib/api';
import { formatArtifactExpiredMessage, formatDateTime, toEpochMs } from '@/modules/ass-to-pgs/lib/format';
import { shouldUpdateHistoryEntry, toHistoryEntry } from '@/modules/ass-to-pgs/lib/jobStorage';

const SAMPLE_ASS = [
  '[Script Info]',
  'PlayResX: 1920',
  'PlayResY: 1080',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize',
  'Style: Default,Arial,48',
  'Style: @Vertical,@SimSun,42',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Text',
  'Dialogue: 0,0:00:01.00,0:00:03.50,Default,Hello {\\fnComic Sans}world',
  'Dialogue: 0,0:00:04.00,0:00:06.00,Default,Second line',
].join('\r\n');

const T0 = Date.parse('2026-01-01T00:00:00.000Z');

function snapshot(overrides: Partial<PgsJobSnapshot> = {}): PgsJobSnapshot {
  return {
    id: 'job-1',
    status: 'queued',
    fileName: 'Episode.ass',
    outputFileName: 'Episode.sup',
    engine: 'mkvtool',
    resolution: '1920x1080',
    fps: '23.976',
    fallbackFont: null,
    queuePosition: 1,
    createdAt: T0,
    startedAt: null,
    finishedAt: null,
    elapsedMs: 0,
    expiresAt: null,
    outputSizeBytes: null,
    error: null,
    errorCode: null,
    ...overrides,
  };
}

describe('assMeta', () => {
  it('parses PlayRes, styles, dialogue count, duration and previews', () => {
    const meta = parseAssMeta(SAMPLE_ASS);

    expect(meta.ok).toBe(true);
    expect(meta.error).toBeNull();
    expect(meta.playResX).toBe(1920);
    expect(meta.playResY).toBe(1080);
    expect(meta.styleCount).toBe(2);
    expect(meta.dialogueCount).toBe(2);
    expect(meta.totalDurationMs).toBe(2500 + 2000);
    expect(meta.lineEnding).toBe('crlf');
    expect(meta.hasBom).toBe(false);
    expect(meta.previewLines).toEqual(['Hello world', 'Second line']);
  });

  it('detects UTF-8 BOM and counts bytes including the BOM', () => {
    const withBom = `\uFEFF${SAMPLE_ASS}`;
    const meta = parseAssMeta(withBom);

    expect(meta.hasBom).toBe(true);
    expect(meta.byteLength).toBe(new TextEncoder().encode(withBom).length);
    expect(meta.byteLength).toBeGreaterThan(new TextEncoder().encode(SAMPLE_ASS).length);
  });

  it('extracts style fonts, inline \\fn fonts and @ vertical markers', () => {
    const meta = parseAssMeta(SAMPLE_ASS);
    const byName = new Map(meta.fonts.map((font) => [font.name, font]));

    expect(byName.get('Arial')?.styles).toEqual(['Default']);
    expect(byName.get('SimSun')?.isVertical).toBe(true);
    expect(byName.get('SimSun')?.normalizedName).toBe('simsun');
    expect(byName.get('Comic Sans')?.inlineCount).toBe(1);
  });

  it('rejects ASS missing [Script Info] or [Events]', () => {
    expect(parseAssMeta('[Events]\nFormat: Layer, Start, End, Text\n').ok).toBe(false);
    expect(parseAssMeta('[Script Info]\nPlayResX: 1920\n').ok).toBe(false);

    const onlyEvents = parseAssMeta('[Events]\nFormat: Layer, Start, End, Text\n');
    expect(onlyEvents.error).toContain('[Script Info]');
  });

  it('normalizes font names and parses ASS timestamps', () => {
    expect(normalizeAssFontName('  @Sim  Sun ')).toBe('sim sun');
    expect(parseAssTime('0:00:01.50')).toBe(1500);
    expect(parseAssTime('1:02:03.004')).toBe(3_723_004);
    expect(parseAssTime('bad')).toBeNull();
  });

  it('determines vertical layout from the font name, not the style name', () => {
    const meta = parseAssMeta(
      [
        '[Script Info]',
        'PlayResX: 1920',
        'PlayResY: 1080',
        '',
        '[V4 Styles]',
        'Format: Name, Fontname, Fontsize',
        'Style: @TopStyle,SimSun,42',
        'Style: Default,@Hei,40',
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Text',
      ].join('\n'),
    );

    const byStyle = new Map(meta.styles.map((style) => [style.name, style]));
    expect(byStyle.get('@TopStyle')?.isVertical).toBe(false);
    expect(byStyle.get('Default')?.isVertical).toBe(true);
    expect(byStyle.get('Default')?.fontName).toBe('@Hei');
  });

  it('supports [V4 Styles] without a Format line', () => {
    const meta = parseAssMeta(
      [
        '[Script Info]',
        '[V4+ Styles]',
        'Style: Default,Arial,48',
        '[Events]',
      ].join('\n'),
    );

    expect(meta.styles).toHaveLength(1);
    expect(meta.styles[0]).toMatchObject({
      name: 'Default',
      fontName: 'Arial',
      isVertical: false,
    });
    expect(meta.fonts[0].normalizedName).toBe('arial');
  });

  it('extracts \\fn only inside override blocks, never from body text', () => {
    const meta = parseAssMeta(
      [
        '[Script Info]',
        '[Events]',
        'Format: Layer, Start, End, Style, Text',
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,literal \\fnFake and {\\fnReal}tail',
      ].join('\n'),
    );

    const names = meta.fonts.map((font) => font.normalizedName);
    expect(names).toContain('real');
    expect(names).not.toContain('fake');
  });
});

describe('timestamp helpers', () => {
  it('normalizes epoch milliseconds and legacy ISO strings', () => {
    expect(toEpochMs(T0)).toBe(T0);
    expect(toEpochMs('2026-01-01T00:00:00.000Z')).toBe(T0);
    expect(toEpochMs(null)).toBeNull();
    expect(toEpochMs(undefined)).toBeNull();
    expect(toEpochMs(Number.NaN)).toBeNull();
    expect(toEpochMs('')).toBeNull();
    expect(toEpochMs('not-a-date')).toBeNull();
  });

  it('formats artifact-expired copy without calling it a render failure', () => {
    const message = formatArtifactExpiredMessage({ elapsedMs: 8000, outputSizeBytes: 2048 });
    expect(message).toContain('渲染已完成');
    expect(message).toContain('0:08');
    expect(message).toContain('2.0 KB');
    expect(message).not.toContain('渲染失败');
    expect(message).toContain('请重新渲染');

    expect(formatArtifactExpiredMessage({ withStats: false })).toBe(
      '临时 .sup 产物已超过保留期被清理；请重新渲染。',
    );
  });

  it('formats epoch timestamps for TTL labels', () => {
    expect(formatDateTime(T0)).toMatch(/^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/);
    expect(formatDateTime('2026-01-01T00:00:00.000Z')).toBe(formatDateTime(T0));
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime('bad')).toBe('—');
  });
});

describe('jobReducer', () => {
  it('guards duplicate submissions while a request is pending', () => {
    const started = jobReducer(initialJobState, { type: 'request-start' });
    expect(started.phase).toBe('queued');
    expect(started.requestPending).toBe(true);

    const duplicate = jobReducer(started, { type: 'request-start' });
    expect(duplicate).toBe(started);
  });

  it('applies queued -> rendering -> done transitions', () => {
    const queued = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot(),
    });
    expect(queued.phase).toBe('queued');
    expect(queued.requestPending).toBe(false);

    const rendering = jobReducer(queued, {
      type: 'snapshot',
      snapshot: snapshot({ status: 'rendering', startedAt: T0 + 1000 }),
    });
    expect(rendering.phase).toBe('rendering');

    const done = jobReducer(rendering, {
      type: 'snapshot',
      snapshot: snapshot({
        status: 'done',
        startedAt: T0 + 1000,
        finishedAt: T0 + 9000,
        elapsedMs: 8000,
        outputSizeBytes: 2048,
      }),
    });
    expect(done.phase).toBe('done');
    expect(done.snapshot?.outputSizeBytes).toBe(2048);
    expect(isTerminalJobStatus(done.phase)).toBe(true);
  });

  it('opens the cancel panel only for active jobs and locks after confirmation', () => {
    const queued = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot(),
    });

    const opened = jobReducer(queued, { type: 'cancel-open' });
    expect(opened.cancelConfirmOpen).toBe(true);

    const confirming = jobReducer(opened, { type: 'cancel-confirm' });
    expect(confirming.cancelConfirmOpen).toBe(false);
    expect(confirming.cancelPending).toBe(true);

    // 已锁定后重复点击不再改变状态
    expect(jobReducer(confirming, { type: 'cancel-confirm' })).toBe(confirming);
    expect(jobReducer(confirming, { type: 'cancel-open' })).toBe(confirming);

    const cancelled = jobReducer(confirming, {
      type: 'cancel-success',
      snapshot: snapshot({ status: 'cancelled', elapsedMs: 500 }),
    });
    expect(cancelled.phase).toBe('cancelled');
    expect(cancelled.cancelPending).toBe(false);
  });

  it('does not open cancel for terminal jobs', () => {
    const done = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ status: 'done', elapsedMs: 1000 }),
    });
    expect(jobReducer(done, { type: 'cancel-open' })).toBe(done);
  });

  it('syncs the terminal snapshot when a cancel races with completion', () => {
    const rendering = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ status: 'rendering', startedAt: T0 + 1000 }),
    });
    const confirming = jobReducer(jobReducer(rendering, { type: 'cancel-open' }), {
      type: 'cancel-confirm',
    });

    const raced = jobReducer(confirming, {
      type: 'snapshot',
      snapshot: snapshot({
        status: 'done',
        startedAt: T0 + 1000,
        finishedAt: T0 + 5000,
        elapsedMs: 4000,
      }),
    });

    expect(raced.phase).toBe('done');
    expect(raced.cancelPending).toBe(false);
  });

  it('unlocks and preserves the 409 snapshot on cancel failure', () => {
    const rendering = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ status: 'rendering', startedAt: T0 + 1000 }),
    });
    const confirming = jobReducer(jobReducer(rendering, { type: 'cancel-open' }), {
      type: 'cancel-confirm',
    });

    const failed = jobReducer(confirming, {
      type: 'cancel-failure',
      error: '已进入终态',
      snapshot: snapshot({ status: 'done', elapsedMs: 3000 }),
    });

    expect(failed.phase).toBe('done');
    expect(failed.cancelPending).toBe(false);
    expect(failed.error).toBe('已进入终态');
  });

  it('keeps the phase on poll failure and resets cleanly', () => {
    const rendering = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ status: 'rendering' }),
    });
    const failedPoll = jobReducer(rendering, { type: 'poll-failure', error: 'network' });
    expect(failedPoll.phase).toBe('rendering');
    expect(failedPoll.error).toBe('network');

    expect(jobReducer(failedPoll, { type: 'reset' })).toEqual(initialJobState);
  });

  it('moves to a dedicated expired phase when a polled job no longer exists', () => {
    const rendering = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ status: 'rendering' }),
    });
    const expired = jobReducer(rendering, { type: 'expire', error: '任务记录已失效' });

    expect(expired.phase).toBe('expired');
    expect(expired.snapshot).toBeNull();
    expect(expired.error).toBe('任务记录已失效');
    // 记录失效不是渲染失败，不能复用 failed 阶段。
    expect(expired.phase).not.toBe('failed');
  });

  it('keeps a done snapshot whose artifact was cleaned as done + artifactExpired', () => {
    const done = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({
        status: 'done',
        elapsedMs: 8000,
        finishedAt: T0 + 9000,
        expiresAt: T0 + 1000,
        outputSizeBytes: 2,
        artifactExpired: true,
      }),
    });

    expect(done.phase).toBe('done');
    expect(done.snapshot?.artifactExpired).toBe(true);
    expect(isTerminalJobStatus(done.phase)).toBe(true);
  });

  it('marks only the matching done snapshot as artifact-expired', () => {
    const done = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ id: 'job-1', status: 'done', artifactExpired: false }),
    });

    const updated = jobReducer(done, { type: 'artifact-expired', jobId: 'job-1' });
    expect(updated.phase).toBe('done');
    expect(updated.snapshot?.artifactExpired).toBe(true);
    // 不是渲染失败。
    expect(updated.phase).not.toBe('failed');

    // 非当前任务 / 非 done 状态都应保持原状态对象不变。
    expect(jobReducer(done, { type: 'artifact-expired', jobId: 'job-2' })).toBe(done);
    const rendering = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ status: 'rendering' }),
    });
    expect(jobReducer(rendering, { type: 'artifact-expired', jobId: 'job-1' })).toBe(rendering);
    expect(jobReducer(updated, { type: 'artifact-expired', jobId: 'job-1' })).toBe(updated);
  });

  it('detects artifactExpired changes within the same terminal status', () => {
    const done = snapshot({ status: 'done', artifactExpired: false });
    const entry = toHistoryEntry(done);

    expect(shouldUpdateHistoryEntry(undefined, done)).toBe(true);
    expect(shouldUpdateHistoryEntry(entry, done)).toBe(false);
    // 同为 done，但产物从可下载变为已清理：必须落盘更新历史。
    expect(shouldUpdateHistoryEntry(entry, { ...done, artifactExpired: true })).toBe(true);
    expect(shouldUpdateHistoryEntry(entry, { ...done, status: 'failed' })).toBe(true);
  });

  it('clears a stale poll error after the next successful snapshot', () => {
    const rendering = jobReducer(initialJobState, {
      type: 'request-success',
      snapshot: snapshot({ status: 'rendering' }),
    });
    const pollFailed = jobReducer(rendering, { type: 'poll-failure', error: 'network' });
    expect(pollFailed.error).toBe('network');

    const recovered = jobReducer(pollFailed, {
      type: 'snapshot',
      snapshot: snapshot({ status: 'rendering' }),
    });
    expect(recovered.error).toBeNull();

    const jobFailed = jobReducer(recovered, {
      type: 'snapshot',
      snapshot: snapshot({ status: 'failed', error: 'ffmpeg exited 1' }),
    });
    expect(jobFailed.error).toBe('ffmpeg exited 1');
  });

  it('exposes status helpers and backoff delays', () => {
    expect(isActiveJobStatus('queued')).toBe(true);
    expect(isActiveJobStatus('rendering')).toBe(true);
    expect(isActiveJobStatus('done')).toBe(false);
    expect(isTerminalJobStatus('cancelled')).toBe(true);
    expect(isTerminalJobStatus('expired')).toBe(true);
    expect(nextPollDelayMs(1_000)).toBe(1000);
    expect(nextPollDelayMs(30_000)).toBe(2000);
    expect(jobStatusLabel('idle')).toBe('待提交');
    expect(jobStatusLabel('failed')).toBe('失败');
    expect(jobStatusLabel('expired')).toBe('记录已失效');
  });
});

// 类型层面确认 reducer 的初始状态稳定，避免将来新增字段时忘记初始化。
const _initialStateCheck: PgsJobState = initialJobState;
void _initialStateCheck;
