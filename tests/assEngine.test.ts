import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  containsChinese,
  exportAssFile,
  fileToAss,
  formatAssForExport,
  isLyricCue,
  lineToAssText,
  msToAssTime,
  parseSRT,
  splitCue,
} from '@/modules/ass-converter/assEngine';
import {
  createDefaultAssConfig,
  getResolutionFontHint,
} from '@/modules/ass-converter/presets';

const bilingualFixturePath = path.resolve(__dirname, 'fixtures/bilingual-sample.srt');
const bilingualSrt = fs.readFileSync(bilingualFixturePath, 'utf-8');

describe('assEngine', () => {
  it('parses SRT without reordering non-monotonic blocks by default', () => {
    const cues = parseSRT(`\uFEFF${bilingualSrt.replace(/\n/g, '\r\n')}`);
    expect(cues).toHaveLength(6);
    // Cue #5 has start=1000ms (earlier than cue #1 start=5000ms), order must be preserved
    expect(cues[0].start).toBe(5000);
    expect(cues[4].start).toBe(1000);
    expect(cues[4].lines[0]).toContain('片头曲');
  });

  it('splits bilingual cues and auto-classifies single-line cues by Chinese presence', () => {
    expect(containsChinese('中文测试')).toBe(true);
    expect(containsChinese('Pure English line')).toBe(false);

    expect(splitCue({ start: 0, end: 1000, lines: ['你好', 'Hello'] })).toEqual({
      zh: '你好',
      other: 'Hello',
    });

    expect(
      splitCue({ start: 0, end: 1000, lines: ['Fallback untranslated English line'] }),
    ).toEqual({
      zh: null,
      other: 'Fallback untranslated English line',
    });

    expect(splitCue({ start: 0, end: 1000, lines: ['只有中文的单行字幕'] })).toEqual({
      zh: '只有中文的单行字幕',
      other: null,
    });
  });

  it('converts HTML formatting tags and escapes braces in lineToAssText', () => {
    expect(lineToAssText('<b>Bold</b> <i>Italic</i> {note}')).toBe(
      '{\\b1}Bold{\\b0} {\\i1}Italic{\\i0} (note)',
    );
    expect(lineToAssText('<font color="#FF5500">Hot</font>')).toBe(
      '{\\c&H000055FF&}Hot{\\c}',
    );
    expect(msToAssTime(3661234)).toBe('1:01:01.23');
  });

  it('preserves legal ASS override tags while escaping plain braces', () => {
    expect(lineToAssText('{\\an8}♪ Song ♪')).toBe('{\\an8}♪ Song ♪');
    expect(lineToAssText('{\\i1}Italic{\\i0}')).toBe('{\\i1}Italic{\\i0}');
    expect(lineToAssText('{\\an8}{\\i1}Both')).toBe('{\\an8}{\\i1}Both');
    expect(lineToAssText('{笑声} text')).toBe('(笑声) text');
    expect(lineToAssText('{music}')).toBe('(music)');
    expect(lineToAssText('{}')).toBe('()');
    expect(lineToAssText('{\\an8}{笑声}')).toBe('{\\an8}(笑声)');
    // 嵌套花括号不是合法覆盖标签：必须整体转义，绝不产出非法 {\an8 {laugh}} 嵌套。
    expect(lineToAssText('{\\an8 {laugh}}')).toBe('(\\an8 (laugh))');

    // SRT→ASS Dialogue 拼装时，行首位置标签必须原样透传而非变成可见文字
    const config = createDefaultAssConfig('default');
    const ass = fileToAss(
      { name: 'song.srt', cues: [{ start: 0, end: 2000, lines: ['{\\an8}♪ Hello ♪'] }] },
      config,
    );
    expect(ass).toContain('{\\an8}♪ Hello ♪');
    expect(ass).not.toContain('(\\an8)');
  });

  it('detects lyric cues and generates Bilingual + Lyric ASS styles accurately', () => {
    const cues = parseSRT(bilingualSrt);
    const config = createDefaultAssConfig('default');

    expect(isLyricCue(cues[0], config.lyric.symbols)).toBe(false);
    expect(isLyricCue(cues[4], config.lyric.symbols)).toBe(true);
    expect(isLyricCue(cues[5], config.lyric.symbols)).toBe(true);

    const ass = fileToAss({ name: 'episode01.srt', cues }, config);

    expect(ass).toContain('Title: episode01');
    expect(ass).toContain('Style: Bilingual,Noto Sans SC,20,');
    // Style 颜色列为标准 `&HAABBGGRR`（无尾 `&`）。
    expect(ass).toContain('Style: Lyric,Noto Sans SC,20,&H00C0E87F,');
    expect(ass).not.toMatch(/Style: [^\n]*&H[0-9A-F]{8}&/);

    const dialogues = ass.split('\n').filter((line) => line.startsWith('Dialogue:'));
    expect(dialogues).toHaveLength(6);

    // Cue 1: bilingual normal dialogue
    expect(dialogues[0]).toContain(',Bilingual,,0,0,0,,你好，世界！\\N{\\fnRoboto\\fs15');
    // Cue 3: single English line -> Bilingual style + otherOverrideTag
    expect(dialogues[2]).toContain(',Bilingual,,0,0,0,,{\\fnRoboto\\fs15');
    expect(dialogues[2]).toContain('Fallback untranslated English line');
    // Cue 4: single Chinese line -> Bilingual style directly without override tag
    expect(dialogues[3]).toBe('Dialogue: 0,0:00:20.00,0:00:22.00,Bilingual,,0,0,0,,只有中文的单行字幕');
    // Cue 5: bilingual lyric cue stays at index 4 by default
    expect(dialogues[4]).toContain(',0:00:01.00,0:00:04.50,Lyric,,0,0,0,,');
    // Cue 6: single English lyric cue uses Lyric style + lyric.other override tag
    expect(dialogues[5]).toContain(',Lyric,,0,0,0,,{\\fnRoboto\\fs15\\b0\\i0\\c&H00C0E87F&');
  });

  it('supports optional sortByStartTime on export without mutating input cues', () => {
    const cues = parseSRT(bilingualSrt);
    const config = createDefaultAssConfig('default');

    const sortedAss = fileToAss({ name: 'episode01.srt', cues }, config, {
      sortByStartTime: true,
    });
    const dialogues = sortedAss.split('\n').filter((line) => line.startsWith('Dialogue:'));

    // Opening lyric at 00:00:01.00 is now first
    expect(dialogues[0]).toContain('0:00:01.00,0:00:04.50,Lyric');
    expect(dialogues[1]).toContain('0:00:05.00,0:00:08.00,Bilingual');
    // Input array was not mutated
    expect(cues[0].start).toBe(5000);
  });

  it('enforces UTF-8 BOM and CRLF line endings for ASS export', () => {
    const cues = parseSRT(bilingualSrt);
    const config = createDefaultAssConfig('default');
    const exported = exportAssFile({ name: 'episode01.srt', cues }, config);

    expect(exported.startsWith('\uFEFF[Script Info]\r\n')).toBe(true);
    // Every \n must be preceded by \r
    expect(exported.replace(/\r\n/g, '')).not.toContain('\n');
    expect(formatAssForExport('a\nb\r\nc')).toBe('\uFEFFa\r\nb\r\nc');
  });

  it('provides resolution-based recommended font size hints', () => {
    expect(getResolutionFontHint(1920, 1080)).toEqual({
      resX: 1920,
      resY: 1080,
      zh: 64,
      other: 48,
    });
    expect(getResolutionFontHint(3840, 2160)).toEqual({
      resX: 3840,
      resY: 2160,
      zh: 128,
      other: 96,
    });
    expect(getResolutionFontHint(1024, 768)).toBeUndefined();
  });
});
