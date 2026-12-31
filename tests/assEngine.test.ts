import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeAutoFitOverride,
  containsChinese,
  estimateAssLineWidth,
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
import {
  buildPreviewLineStyle,
  resolveMarginOverrideCommit,
  resolveScaleXNumberInputCommit,
} from '@/modules/ass-converter/AssWorkspace';

const bilingualFixturePath = path.resolve(__dirname, 'fixtures/bilingual-sample.srt');
const bilingualSrt = fs.readFileSync(bilingualFixturePath, 'utf-8');

function dialogueText(ass: string): string {
  const line = ass.split('\n').find((l) => l.startsWith('Dialogue:'));
  if (!line) throw new Error('missing Dialogue line');
  return line.split(',,').at(-1) ?? '';
}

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

  it('emits YCbCr Matrix TV.709 for HD/4K and TV.601 for SD', () => {
    const base = createDefaultAssConfig('default');
    const uhd = { ...base, style: { ...base.style, resX: 3840, resY: 2160 } };
    const fhd = { ...base, style: { ...base.style, resX: 1920, resY: 1080 } };
    const hd = { ...base, style: { ...base.style, resX: 1280, resY: 720 } };
    const uhdWide = { ...base, style: { ...base.style, resX: 3840, resY: 1608 } };
    const uhdHeightOnly = { ...base, style: { ...base.style, resX: 1920, resY: 2160 } };
    const sd = { ...base, style: { ...base.style, resX: 720, resY: 480 } };

    expect(fileToAss({ name: 'uhd.srt', cues: [] }, uhd)).toContain(
      'YCbCr Matrix: TV.709\n',
    );
    expect(fileToAss({ name: 'fhd.srt', cues: [] }, fhd)).toContain(
      'YCbCr Matrix: TV.709\n',
    );
    expect(fileToAss({ name: 'hd.srt', cues: [] }, hd)).toContain(
      'YCbCr Matrix: TV.709\n',
    );
    expect(fileToAss({ name: 'uhd-wide.srt', cues: [] }, uhdWide)).toContain(
      'YCbCr Matrix: TV.709\n',
    );
    expect(fileToAss({ name: 'uhd-height.srt', cues: [] }, uhdHeightOnly)).toContain(
      'YCbCr Matrix: TV.709\n',
    );
    expect(fileToAss({ name: 'sd.srt', cues: [] }, sd)).toContain(
      'YCbCr Matrix: TV.601\n',
    );
    expect(fileToAss({ name: 'sd.srt', cues: [] }, sd)).not.toContain('TV.709');
  });

  it('emits per-style ScaleX columns and inherits base ScaleX in English override tags', () => {
    const base = createDefaultAssConfig('default');
    const config = {
      ...base,
      style: {
        ...base.style,
        zh: { ...base.style.zh, scaleX: 88 },
        other: { ...base.style.other, scaleX: 96 },
      },
    };
    const ass = fileToAss(
      {
        name: 'scale.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English'] }],
      },
      config,
    );
    const styleLine = ass.split('\n').find((line) => line.startsWith('Style: Bilingual,'));
    expect(styleLine).toBeDefined();
    expect(styleLine!.split(',')[11]).toBe('88');
    expect(styleLine!.split(',')[12]).toBe('100');
    const dialogue = ass.split('\n').find((line) => line.startsWith('Dialogue:'));
    expect(dialogue).toContain('\\N{\\fnRoboto\\fs15\\fscx96');

    const englishTo100 = {
      ...config,
      style: {
        ...config.style,
        other: { ...config.style.other, scaleX: 100 },
      },
    };
    const singleEnglish = fileToAss(
      {
        name: 'scale2.srt',
        cues: [{ start: 0, end: 2000, lines: ['English only'] }],
      },
      englishTo100,
    );
    expect(singleEnglish).toContain('\\fscx100');
  });

  it('auto-fit respects non-100 base ScaleX and resets to it across \\N', () => {
    expect(computeAutoFitOverride('a'.repeat(50), 64, 1920, 20, 20, 100)).toBe(
      '{\\fscx96}',
    );
    expect(computeAutoFitOverride('a'.repeat(50), 64, 1920, 20, 20, 80)).toBeNull();

    const base = createDefaultAssConfig('default');
    const config = {
      ...base,
      style: {
        ...base.style,
        resX: 1920,
        resY: 1080,
        autoFitLongLine: true,
        zh: { ...base.style.zh, fontSize: 64, scaleX: 88 },
        other: { ...base.style.other, fontSize: 48, scaleX: 88 },
      },
    };
    const longEnglish = 'a'.repeat(80);
    const ass = fileToAss(
      {
        name: 'autofit-scale.srt',
        cues: [{ start: 0, end: 1000, lines: ['中文正常', longEnglish, 'short tail'] }],
      },
      config,
    );
    const dialogue = ass.split('\n').find((line) => line.startsWith('Dialogue:'));
    expect(dialogue).toContain('\\fscx80');
    expect(dialogue).toContain('{\\fscx88}short tail');
    expect(dialogue).not.toContain('\\fscx100');
  });

  it('bilingualSeparateLayers emits Default/Secondary styles and Layer 1/0 dialogues', () => {
    const base = createDefaultAssConfig('default');
    const config = {
      ...base,
      style: {
        ...base.style,
        marginV: 40,
        gap: 6,
        align: 2,
        bilingualSeparateLayers: true,
        zh: { ...base.style.zh, scaleX: 88 },
        other: { ...base.style.other, scaleX: 96 },
      },
    };
    const ass = fileToAss(
      {
        name: 'separate.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English'] }],
      },
      config,
    );
    expect(ass).not.toContain('Style: Bilingual,');
    const defaultStyle = ass
      .split('\n')
      .find((line) => line.startsWith('Style: Default,'));
    const secondaryStyle = ass
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(defaultStyle).toBeDefined();
    expect(secondaryStyle).toBeDefined();
    expect(defaultStyle!.split(',')[11]).toBe('88');
    expect(defaultStyle!.split(',')[21]).toBe('40');
    expect(secondaryStyle!.split(',')[11]).toBe('96');
    expect(secondaryStyle!.split(',')[21]).toBe('40');

    const dialogues = ass.split('\n').filter((line) => line.startsWith('Dialogue:'));
    expect(dialogues).toEqual([
      'Dialogue: 1,0:00:00.00,0:00:02.00,Default,,0,0,61,,中文',
      'Dialogue: 0,0:00:00.00,0:00:02.00,Secondary,,0,0,0,,English',
    ]);
  });

  it('separate-layer placement centers middle alignment and offsets multi-line blocks', () => {
    const base = createDefaultAssConfig('default');
    const middleConfig = {
      ...base,
      style: {
        ...base.style,
        align: 5,
        marginL: 20,
        marginR: 20,
        gap: 6,
        bilingualSeparateLayers: true,
      },
    };
    const middleAss = fileToAss(
      {
        name: 'middle.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English'] }],
      },
      middleConfig,
    );
    const middleDialogues = middleAss
      .split('\n')
      .filter((line) => line.startsWith('Dialogue:'));
    expect(middleDialogues).toHaveLength(2);
    const zhPos = middleDialogues[0].match(/\\pos\((\d+),(\d+)\)/);
    const otherPos = middleDialogues[1].match(/\\pos\((\d+),(\d+)\)/);
    expect(zhPos).not.toBeNull();
    expect(otherPos).not.toBeNull();
    expect(Number(zhPos![1])).toBe(192);
    expect(Number(otherPos![1])).toBe(192);
    expect(Number(zhPos![2])).toBeLessThan(Number(otherPos![2]));
    expect(Number(zhPos![2]) + 20 / 2).toBeLessThan(Number(otherPos![2]) - 15 / 2);

    const bottomConfig = {
      ...base,
      style: {
        ...base.style,
        align: 2,
        marginV: 40,
        gap: 6,
        bilingualSeparateLayers: true,
        other: { ...base.style.other, fontSize: 15 },
      },
    };
    const multiAss = fileToAss(
      {
        name: 'multi-separate.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English first', 'English second'] }],
      },
      bottomConfig,
    );
    const secondaryStyle = multiAss
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(secondaryStyle!.split(',')[21]).toBe('40');
    const multiDialogues = multiAss
      .split('\n')
      .filter((line) => line.startsWith('Dialogue:'));
    expect(multiDialogues[0]).toContain(',Default,,0,0,76,,');
    expect(multiDialogues[1]).toContain(',Secondary,,0,0,0,,');

    const oneLineAss = fileToAss(
      {
        name: 'one-line.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English first'] }],
      },
      bottomConfig,
    );
    const oneLineDefault = oneLineAss
      .split('\n')
      .find((line) => line.startsWith('Dialogue: 1,'));
    expect(oneLineDefault).toContain(',Default,,0,0,61,,');

    const topConfig = {
      ...base,
      style: {
        ...base.style,
        align: 8,
        marginV: 40,
        gap: 6,
        bilingualSeparateLayers: true,
        zh: { ...base.style.zh, fontSize: 20 },
      },
    };
    const htmlTitleAss = fileToAss(
      {
        name: 'html-title.srt',
        cues: [
          {
            start: 0,
            end: 2000,
            lines: ['<span title="a\\Nb">中文</span>', 'English'],
          },
        ],
      },
      topConfig,
    );
    const htmlTitleDialogues = htmlTitleAss
      .split('\n')
      .filter((line) => line.startsWith('Dialogue:'));
    expect(htmlTitleDialogues[0]).toContain(',Default,,0,0,0,,中文');
    expect(htmlTitleDialogues[0]).not.toContain('<span');
    expect(htmlTitleDialogues[1]).toContain(',Secondary,,0,0,66,,English');

    const hardBreakAss = fileToAss(
      {
        name: 'hard-break.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文\\N第二行', 'English'] }],
      },
      topConfig,
    );
    const hardBreakDialogues = hardBreakAss
      .split('\n')
      .filter((line) => line.startsWith('Dialogue:'));
    expect(hardBreakDialogues[0]).toContain(',Default,,0,0,0,,中文\\N第二行');
    expect(hardBreakDialogues[1]).toContain(',Secondary,,0,0,86,,English');
  });

  it('single-language anchor uses base MarginV in separate layers', () => {
    const base = createDefaultAssConfig('default');
    const bottomConfig = {
      ...base,
      style: {
        ...base.style,
        align: 2,
        marginV: 40,
        bilingualSeparateLayers: true,
      },
    };
    const zhOnlyAss = fileToAss(
      {
        name: 'zh-only.srt',
        cues: [{ start: 0, end: 2000, lines: ['只有中文'] }],
      },
      bottomConfig,
    );
    const defaultStyle = zhOnlyAss
      .split('\n')
      .find((line) => line.startsWith('Style: Default,'));
    const secondaryStyle = zhOnlyAss
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(defaultStyle!.split(',')[21]).toBe('40');
    expect(secondaryStyle!.split(',')[21]).toBe('40');
    const zhDialogue = zhOnlyAss
      .split('\n')
      .find((line) => line.startsWith('Dialogue:'));
    expect(zhDialogue).toBe(
      'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,只有中文',
    );

    const topConfig = {
      ...base,
      style: {
        ...base.style,
        align: 8,
        marginV: 0,
        bilingualSeparateLayers: true,
      },
    };
    const otherOnlyAss = fileToAss(
      {
        name: 'other-only.srt',
        cues: [{ start: 0, end: 2000, lines: ['English only'] }],
      },
      topConfig,
    );
    const topDefaultStyle = otherOnlyAss
      .split('\n')
      .find((line) => line.startsWith('Style: Default,'));
    const topSecondaryStyle = otherOnlyAss
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(topDefaultStyle!.split(',')[21]).toBe('0');
    expect(topSecondaryStyle!.split(',')[21]).toBe('0');
    const otherDialogue = otherOnlyAss
      .split('\n')
      .find((line) => line.startsWith('Dialogue:'));
    expect(otherDialogue).toBe(
      'Dialogue: 0,0:00:00.00,0:00:02.00,Secondary,,0,0,0,,English only',
    );
  });

  it('low base ScaleX emits effective width-safe tags and resets fs/fscx', () => {
    expect(computeAutoFitOverride('中'.repeat(10), 100, 220, 0, 0, 20)).toBe(
      '{\\fs93}',
    );
    expect(computeAutoFitOverride('中'.repeat(10), 100, 190, 0, 0, 21)).toBe(
      '{\\fscx20\\fs80}',
    );

    const base = createDefaultAssConfig('default');
    const config = {
      ...base,
      style: {
        ...base.style,
        resX: 190,
        resY: 1080,
        marginL: 0,
        marginR: 0,
        autoFitLongLine: true,
        zh: { ...base.style.zh, fontSize: 100, scaleX: 21 },
        other: { ...base.style.other, fontSize: 100, scaleX: 21 },
      },
    };
    const ass = fileToAss(
      {
        name: 'low-scale.srt',
        cues: [{ start: 0, end: 1000, lines: ['中'.repeat(10), 'short'] }],
      },
      config,
    );
    const dialogue = ass.split('\n').find((line) => line.startsWith('Dialogue:'));
    expect(dialogue).toContain('{\\fscx20\\fs80}');
    expect(dialogue).toContain('\\fscx21\\fs100}short');
  });

  it('preserves imported ScaleX on blur', () => {
    expect(resolveScaleXNumberInputCommit('20', 20)).toBeNull();
    expect(resolveScaleXNumberInputCommit('180', 180)).toBeNull();
    expect(resolveScaleXNumberInputCommit('88', 20)).toBe(88);
    expect(resolveScaleXNumberInputCommit('999', 180)).toBe(300);

    const base = createDefaultAssConfig('default');
    for (const scaleX of [20, 180]) {
      const sub = { ...base.style.zh, scaleX };
      const preview = buildPreviewLineStyle(sub, 288, 288);
      expect(preview.transform).toBe(`scaleX(${scaleX / 100})`);
      const ass = fileToAss(
        { name: 'scale-import.srt', cues: [{ start: 0, end: 1000, lines: ['中文'] }] },
        {
          ...base,
          style: {
            ...base.style,
            zh: { ...base.style.zh, scaleX },
          },
        },
      );
      const styleLine = ass.split('\n').find((line) => line.startsWith('Style: Bilingual,'));
      expect(styleLine!.split(',')[11]).toBe(String(scaleX));
    }
  });

  it('auto-fits only overlong lines without breaking bilingual override tags', () => {
    const base = createDefaultAssConfig('default');
    const config = {
      ...base,
      style: {
        ...base.style,
        resX: 1920,
        resY: 1080,
        autoFitLongLine: true,
        zh: { ...base.style.zh, fontSize: 64 },
        other: { ...base.style.other, fontSize: 48 },
      },
    };

    const normal = fileToAss(
      { name: 'normal.srt', cues: [{ start: 0, end: 1000, lines: ['中文正常', 'Short line'] }] },
      config,
    );
    expect(normal).not.toContain('\\fscx');

    const longEnglish = 'a'.repeat(80);
    const bilingual = fileToAss(
      {
        name: 'long.srt',
        cues: [{ start: 0, end: 1000, lines: ['中文正常', longEnglish] }],
      },
      config,
    );
    const [zhPart, otherPart] = dialogueText(bilingual).split('\\N');
    expect(zhPart).toBe('中文正常');
    expect(zhPart).not.toContain('\\fscx');
    expect(otherPart).toMatch(/^\{\\fnRoboto\\fs48[^}]*\\fscx80\}a+$/);

    const ultraZh = '中'.repeat(40);
    const ultraAss = fileToAss(
      { name: 'ultra.srt', cues: [{ start: 0, end: 1000, lines: [ultraZh] }] },
      config,
    );
    expect(dialogueText(ultraAss)).toMatch(/^\{\\fscx80\\fs51\}中+$/);

    const longZhBilingual = fileToAss(
      {
        name: 'longzh.srt',
        cues: [{ start: 0, end: 1000, lines: [ultraZh, 'short'] }],
      },
      config,
    );
    const [longZhPart, shortOtherPart] = dialogueText(longZhBilingual).split('\\N');
    expect(longZhPart).toMatch(/^\{\\fscx80\\fs51\}中+$/);
    expect(shortOtherPart).toMatch(
      /^\{\\fnRoboto\\fs48[^}]*\\fscx100\\fs48\}short$/,
    );

    const multiOther = fileToAss(
      {
        name: 'multi.srt',
        cues: [{ start: 0, end: 1000, lines: ['中文正常', longEnglish, 'short tail'] }],
      },
      config,
    );
    const multiSegments = dialogueText(multiOther).split('\\N');
    expect(multiSegments[1]).toContain('\\fscx80');
    expect(multiSegments[2]).toBe('{\\fscx100}short tail');

    const disabled = {
      ...config,
      style: { ...config.style, autoFitLongLine: false },
    };
    const disabledAss = fileToAss(
      { name: 'disabled.srt', cues: [{ start: 0, end: 1000, lines: [longEnglish] }] },
      disabled,
    );
    expect(disabledAss).not.toContain('\\fscx');

    const omitted = fileToAss(
      { name: 'omitted.srt', cues: [{ start: 0, end: 1000, lines: [longEnglish] }] },
      base,
    );
    expect(omitted).not.toContain('\\fscx');
  });

  it('handles auto-fit narrow/negative available width and unclosed override braces', () => {
    // availWidth = 1920 - 800 - 800 = 320，safeWidth = 272，文本宽度 10 * 64 = 640。
    expect(computeAutoFitOverride('中'.repeat(10), 64, 1920, 800, 800)).not.toBeNull();

    // availWidth = 1920 - 1000 - 1000 = -80：干净降级，不假设半屏安全宽度。
    expect(computeAutoFitOverride('中'.repeat(40), 64, 1920, 1000, 1000)).toBeNull();

    // 未闭合 `{` 不得吞掉后续可见文本。
    expect(estimateAssLineWidth('{' + '中'.repeat(40), 64)).toBeGreaterThanOrEqual(2560);
    expect(computeAutoFitOverride('{\\an8}' + '{' + '中'.repeat(40), 64, 1920, 30, 30)).not.toBeNull();
  });
  it('exports cinema-style custom configs with explicit primary/secondary margins and TV.709', () => {
    const base = createDefaultAssConfig('default');
    const uhd = {
      ...base,
      style: {
        ...base.style,
        resX: 3840,
        resY: 2160,
        marginV: 120,
        primaryMarginV: 120,
        secondaryMarginV: 42,
        bilingualSeparateLayers: true,
        zh: {
          ...base.style.zh,
          font: 'HarmonyOS Sans SC',
          fontSize: 156,
          scaleX: 88,
        },
        other: {
          ...base.style.other,
          font: 'Open Sans SemiCondensed',
          fontSize: 96,
          scaleX: 96,
        },
      },
    };
    const uhdAss = fileToAss(
      {
        name: 'cinema-4k.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English'] }],
      },
      uhd,
    );
    expect(uhdAss).toContain('YCbCr Matrix: TV.709\n');
    const uhdDefault = uhdAss
      .split('\n')
      .find((line) => line.startsWith('Style: Default,'));
    const uhdSecondary = uhdAss
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(uhdDefault).toBeDefined();
    expect(uhdSecondary).toBeDefined();
    expect(uhdDefault!.split(',')[1]).toBe('HarmonyOS Sans SC');
    expect(uhdDefault!.split(',')[2]).toBe('156');
    expect(uhdDefault!.split(',')[11]).toBe('88');
    expect(uhdDefault!.split(',')[21]).toBe('120');
    expect(uhdSecondary!.split(',')[1]).toBe('Open Sans SemiCondensed');
    expect(uhdSecondary!.split(',')[2]).toBe('96');
    expect(uhdSecondary!.split(',')[11]).toBe('96');
    expect(uhdSecondary!.split(',')[21]).toBe('42');
    const uhdDialogues = uhdAss
      .split('\n')
      .filter((line) => line.startsWith('Dialogue:'));
    expect(uhdDialogues).toEqual([
      'Dialogue: 1,0:00:00.00,0:00:02.00,Default,,0,0,0,,中文',
      'Dialogue: 0,0:00:00.00,0:00:02.00,Secondary,,0,0,0,,English',
    ]);

    const fhd = {
      ...base,
      style: {
        ...base.style,
        resX: 1920,
        resY: 1080,
        marginV: 60,
        primaryMarginV: 60,
        secondaryMarginV: 21,
        bilingualSeparateLayers: true,
        zh: { ...base.style.zh, fontSize: 78, scaleX: 88 },
        other: { ...base.style.other, fontSize: 48, scaleX: 96 },
      },
    };
    const fhdAss = fileToAss(
      {
        name: 'cinema-1080.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English'] }],
      },
      fhd,
    );
    expect(fhdAss).toContain('YCbCr Matrix: TV.709\n');
    const fhdDefault = fhdAss
      .split('\n')
      .find((line) => line.startsWith('Style: Default,'));
    const fhdSecondary = fhdAss
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(fhdDefault!.split(',')[2]).toBe('78');
    expect(fhdDefault!.split(',')[11]).toBe('88');
    expect(fhdDefault!.split(',')[21]).toBe('60');
    expect(fhdSecondary!.split(',')[2]).toBe('48');
    expect(fhdSecondary!.split(',')[11]).toBe('96');
    expect(fhdSecondary!.split(',')[21]).toBe('21');
  });

  it('uses explicit margins for middle alignment separation instead of legacy formula', () => {
    const base = createDefaultAssConfig('default');
    const config = {
      ...base,
      style: {
        ...base.style,
        align: 5,
        marginV: 40,
        primaryMarginV: 100,
        secondaryMarginV: 30,
        marginL: 20,
        marginR: 20,
        gap: 6,
        resX: 1920,
        resY: 1080,
        bilingualSeparateLayers: true,
        zh: { ...base.style.zh, fontSize: 64 },
        other: { ...base.style.other, fontSize: 48 },
      },
    };
    const ass = fileToAss(
      {
        name: 'middle-explicit.srt',
        cues: [{ start: 0, end: 2000, lines: ['中文', 'English'] }],
      },
      config,
    );
    const defaultStyle = ass
      .split('\n')
      .find((line) => line.startsWith('Style: Default,'));
    const secondaryStyle = ass
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(defaultStyle!.split(',')[21]).toBe('100');
    expect(secondaryStyle!.split(',')[21]).toBe('30');
    const dialogues = ass
      .split('\n')
      .filter((line) => line.startsWith('Dialogue:'));
    expect(dialogues[0]).toContain(',0,0,0,,{\\pos(960,100)}中文');
    expect(dialogues[1]).toContain(',0,0,0,,{\\pos(960,162)}English');
  });

  it('applies explicit primary/secondary margins to monolingual cues at top and bottom alignments', () => {
    const base = createDefaultAssConfig('default');
    for (const align of [8, 2]) {
      const config = {
        ...base,
        style: {
          ...base.style,
          align,
          marginV: 40,
          primaryMarginV: 100,
          secondaryMarginV: 30,
          gap: 6,
          resX: 1920,
          resY: 1080,
          bilingualSeparateLayers: true,
          zh: { ...base.style.zh, fontSize: 64 },
          other: { ...base.style.other, fontSize: 48 },
        },
      };
      const ass = fileToAss(
        {
          name: `mono-align-${align}.srt`,
          cues: [
            { start: 0, end: 1000, lines: ['只有中文'] },
            { start: 1000, end: 2000, lines: ['English only'] },
          ],
        },
        config,
      );
      const defaultStyle = ass
        .split('\n')
        .find((line) => line.startsWith('Style: Default,'));
      const secondaryStyle = ass
        .split('\n')
        .find((line) => line.startsWith('Style: Secondary,'));
      expect(defaultStyle!.split(',')[21]).toBe('100');
      expect(secondaryStyle!.split(',')[21]).toBe('30');
      expect(defaultStyle!.split(',')[18]).toBe(String(align));
      expect(secondaryStyle!.split(',')[18]).toBe(String(align));

      const dialogues = ass
        .split('\n')
        .filter((line) => line.startsWith('Dialogue:'));
      expect(dialogues).toEqual([
        'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,只有中文',
        'Dialogue: 0,0:00:01.00,0:00:02.00,Secondary,,0,0,0,,English only',
      ]);
    }
  });

  it('exports hydrated 420->421 primary margin override and reverts cleared secondary override to auto', () => {
    const base = createDefaultAssConfig('default');
    const baseStyle = {
      ...base.style,
      resX: 1920,
      resY: 1080,
      marginV: 40,
      align: 2,
      bilingualSeparateLayers: true,
      zh: { ...base.style.zh, fontSize: 64 },
      other: { ...base.style.other, fontSize: 48 },
      primaryMarginV: 420,
    };
    const cues = [{ start: 0, end: 1000, lines: ['中文', 'English'] }];

    // 未改值失焦：保持不变，仍使用 420。
    const unchanged = resolveMarginOverrideCommit('420', 420);
    expect(unchanged.action).toBe('unchanged');
    const ass420 = exportAssFile({ name: 'margin-420.srt', cues }, { ...base, style: baseStyle });
    const default420 = ass420.split('\n').find((line) => line.startsWith('Style: Default,'));
    expect(default420!.split(',')[21]).toBe('420');

    // 编辑为 421：导出使用 421。
    const edited = resolveMarginOverrideCommit('421', 420);
    expect(edited).toMatchObject({ action: 'set', value: 421 });
    if (edited.action !== 'set') return;
    const config421 = {
      ...base,
      style: { ...baseStyle, primaryMarginV: edited.value },
    };
    const ass421 = exportAssFile({ name: 'margin-421.srt', cues }, config421);
    const default421 = ass421.split('\n').find((line) => line.startsWith('Style: Default,'));
    expect(default421!.split(',')[21]).toBe('421');

    // 清空 secondaryMarginV=2000：字段移除后退回基础 marginV 自动边距。
    const withSecondary = {
      ...baseStyle,
      primaryMarginV: undefined,
      secondaryMarginV: 2000,
    };
    const beforeClear = exportAssFile(
      { name: 'margin-secondary.srt', cues },
      { ...base, style: withSecondary },
    );
    const secondaryBefore = beforeClear
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(secondaryBefore!.split(',')[21]).toBe('540');

    const cleared = resolveMarginOverrideCommit('', 2000);
    expect(cleared).toEqual({ action: 'clear', value: undefined, draft: '' });
    if (cleared.action !== 'clear') return;
    const clearedStyle = {
      ...baseStyle,
      primaryMarginV: undefined,
      secondaryMarginV: undefined,
    };
    const afterClear = exportAssFile(
      { name: 'margin-cleared.srt', cues },
      { ...base, style: clearedStyle },
    );
    const defaultAfter = afterClear
      .split('\n')
      .find((line) => line.startsWith('Style: Default,'));
    const secondaryAfter = afterClear
      .split('\n')
      .find((line) => line.startsWith('Style: Secondary,'));
    expect(defaultAfter!.split(',')[21]).toBe('40');
    expect(secondaryAfter!.split(',')[21]).toBe('40');
  });

});
