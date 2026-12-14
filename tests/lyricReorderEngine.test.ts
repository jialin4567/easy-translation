import { describe, expect, it } from 'vitest';
import { cleanSrtContent } from '@/modules/cleaner/cleanEngine';
import {
  applyLyricAnPositionToLines,
  reorderSrtText,
  reorderSubtitleCues,
} from '@/modules/cleaner/lyricReorderEngine';
import type { LyricAnPosition } from '@/modules/cleaner/cleanerPrefs';

describe('lyricReorderEngine', () => {
  it('moves lyric cues to the end stably while preserving immutable cueIds', () => {
    let seq = 1;
    const idGen = () => `stable-${seq++}`;
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:03,000',
      '♪ Opening song 1 ♪',
      '',
      '2',
      '00:00:04,000 --> 00:00:06,000',
      'First dialogue line',
      '',
      '3',
      '00:00:07,000 --> 00:00:09,000',
      '♪ Opening song 2 ♪',
      '',
      '4',
      '00:00:10,000 --> 00:00:12,000',
      'Second dialogue line',
    ].join('\n');

    const cleaned = cleanSrtContent(srt, {}, idGen);
    const idByLine = new Map(cleaned.cues.map((c) => [c.lines[0], c.cueId]));

    const reordered = reorderSubtitleCues(cleaned.cues, '♪');

    expect(reordered.total).toBe(4);
    expect(reordered.normalCount).toBe(2);
    expect(reordered.lyricCount).toBe(2);
    expect(reordered.changedCount).toBe(4);

    // Order: normal cues first, lyric cues appended in original relative order
    expect(reordered.cues.map((c) => c.lines[0])).toEqual([
      'First dialogue line',
      'Second dialogue line',
      '♪ Opening song 1 ♪',
      '♪ Opening song 2 ♪',
    ]);

    // Display index renumbered 1..4
    expect(reordered.cues.map((c) => c.index)).toEqual([1, 2, 3, 4]);

    // Every cue keeps its exact original immutable cueId
    for (const cue of reordered.cues) {
      expect(cue.cueId).toBe(idByLine.get(cue.lines[0]));
    }

    // Non-monotonic timestamps preserved intact
    expect(reordered.cues[0].timestamp).toBe('00:00:04,000 --> 00:00:06,000');
    expect(reordered.cues[2].timestamp).toBe('00:00:01,000 --> 00:00:03,000');
  });

  it('handles UTF-8 BOM, CRLF, and custom markers in reorderSrtText', () => {
    const raw =
      '\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\n[SONG] Intro\r\n\r\n' +
      '2\r\n00:00:03,000 --> 00:00:04,000\r\nHello world\r\n';

    const result = reorderSrtText(raw, '[SONG]');
    expect(result.total).toBe(2);
    expect(result.normalCount).toBe(1);
    expect(result.lyricCount).toBe(1);
    expect(result.changedCount).toBe(2);
    expect(result.text).toBe(
      '1\n00:00:03,000 --> 00:00:04,000\nHello world\n\n' +
        '2\n00:00:01,000 --> 00:00:02,000\n[SONG] Intro\n',
    );
  });

  it('reports changedCount = 0 when lyrics are already at the end', () => {
    const raw =
      '1\n00:00:01,000 --> 00:00:02,000\nDialogue\n\n' +
      '2\n00:00:03,000 --> 00:00:04,000\n♪ Ending song ♪\n';
    const result = reorderSrtText(raw, '♪');
    expect(result.changedCount).toBe(0);
    expect(result.normalCount).toBe(1);
    expect(result.lyricCount).toBe(1);
  });

  it('writes all nine ASS \\an positions to the first line of lyric cues', () => {
    const positions: Array<Exclude<LyricAnPosition, 'none'>> = [
      'an7',
      'an8',
      'an9',
      'an4',
      'an5',
      'an6',
      'an1',
      'an2',
      'an3',
    ];

    for (const position of positions) {
      const result = reorderSubtitleCues(
        [
          {
            cueId: 'lyric-1',
            index: 1,
            timestamp: '00:00:01,000 --> 00:00:03,000',
            lines: ['♪ La la ♪'],
          },
        ],
        '♪',
        position,
      );
      expect(result.cues[0].lines[0]).toBe(`{\\${position}}♪ La la ♪`);
    }
  });

  it('leaves output byte-identical when anPosition is none or omitted', () => {
    const cues = [
      {
        cueId: 'normal',
        index: 1,
        timestamp: '00:00:01,000 --> 00:00:02,000',
        lines: ['Dialogue'],
      },
      {
        cueId: 'lyric',
        index: 2,
        timestamp: '00:00:03,000 --> 00:00:04,000',
        lines: ['♪ Song ♪'],
      },
    ];

    const omitted = reorderSubtitleCues(cues, '♪');
    const none = reorderSubtitleCues(cues, '♪', 'none');

    expect(none).toEqual(omitted);
    expect(none.text).toBe('1\n00:00:01,000 --> 00:00:02,000\nDialogue\n\n2\n00:00:03,000 --> 00:00:04,000\n♪ Song ♪\n');
    expect(none.text).not.toContain('\\an');
  });

  it('replaces an existing \\an tag instead of stacking duplicates', () => {
    expect(
      applyLyricAnPositionToLines(['{\\an8}♪ Song ♪'], 'an2'),
    ).toEqual(['{\\an2}♪ Song ♪']);

    expect(
      applyLyricAnPositionToLines(['{\\an8}{\\an8}♪ Song ♪'], 'an2'),
    ).toEqual(['{\\an2}♪ Song ♪']);

    // 其他行内 ASS 覆盖标签保留并合并到新位置标签之后
    expect(
      applyLyricAnPositionToLines(['{\\an8}{\\i1}♪ Song ♪'], 'an2'),
    ).toEqual(['{\\an2}{\\i1}♪ Song ♪']);
  });

  it('strips \\an tags anywhere on the line and never stacks HTML/ASS combinations', () => {
    expect(applyLyricAnPositionToLines(['<i>{\\an8}♪ song ♪</i>'], 'an2')).toEqual([
      '{\\an2}<i>♪ song ♪</i>',
    ]);
    // 行内后置旧标签也要清除，避免 {\an8} 残留
    expect(applyLyricAnPositionToLines(['♪ song ♪{\\an8}'], 'an2')).toEqual([
      '{\\an2}♪ song ♪',
    ]);
  });

  it('does not truncate non-standard two-digit \\an10 tags', () => {
    expect(applyLyricAnPositionToLines(['{\\an10}♪ song ♪'], 'an2')).toEqual([
      '{\\an2}{\\an10}♪ song ♪',
    ]);
  });

  it('does not touch non-lyric cues or add tags beyond the first lyric line', () => {
    const result = reorderSubtitleCues(
      [
        {
          cueId: 'normal',
          index: 1,
          timestamp: '00:00:01,000 --> 00:00:02,000',
          lines: ['{\\i1}Plain dialogue{\\i0}'],
        },
        {
          cueId: 'lyric',
          index: 2,
          timestamp: '00:00:03,000 --> 00:00:05,000',
          lines: ['♪ First lyric line ♪', 'Second line stays clean'],
        },
      ],
      '♪',
      'an8',
    );

    expect(result.cues[0].lines).toEqual(['{\\i1}Plain dialogue{\\i0}']);
    expect(result.cues[1].lines).toEqual([
      '{\\an8}♪ First lyric line ♪',
      'Second line stays clean',
    ]);
  });

  it('tags the first non-empty line when the leading line is empty', () => {
    expect(applyLyricAnPositionToLines(['', '♪ Song ♪'], 'an5')).toEqual([
      '',
      '{\\an5}♪ Song ♪',
    ]);
  });
});
