import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeSubtitleBytes } from '@/lib/encoding';
import {
  cleanSrtContent,
  cleanSubtitleBlocks,
  parseRawSrtForCleaner,
  serializeSubtitleCues,
} from '@/modules/cleaner/cleanEngine';
import { createCleanOptions } from '@/modules/cleaner/presets';

const fixturePath = path.resolve(__dirname, 'fixtures/sdh-sample.srt');
const sampleSrt = fs.readFileSync(fixturePath, 'utf-8');

function cleanOneLine(
  line: string,
  overrides: Partial<ReturnType<typeof createCleanOptions>> = {},
) {
  const srt = `1\n00:00:01,000 --> 00:00:03,000\n${line}\n`;
  return cleanSrtContent(srt, {
    ...createCleanOptions('standard'),
    removeSymbols: true,
    customSymbols: ['-'],
    ...overrides,
  });
}

function createSeqIdGen(prefix = 'cue') {
  let seq = 1;
  return () => `${prefix}-${seq++}`;
}

describe('cleanEngine', () => {
  it('generates immutable UUID cueIds by default in Node runtime', () => {
    const blocks = parseRawSrtForCleaner(sampleSrt);
    expect(blocks.length).toBe(9);
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const block of blocks) {
      expect(block.cueId).toMatch(uuidRe);
    }
    expect(new Set(blocks.map((b) => b.cueId)).size).toBe(blocks.length);
  });

  it('preserves cueId on unsplit blocks and assigns new unique cueIds on mixed lyric splits', () => {
    const idGen = createSeqIdGen('id');
    const parsed = parseRawSrtForCleaner(sampleSrt, idGen);
    const firstBlockId = parsed[0].cueId;
    const mixedBlock3Id = parsed[2].cueId; // block 3: same-line dialogue + lyric
    const mixedBlock4Id = parsed[3].cueId; // block 4: two-line dialogue + lyric

    const result = cleanSubtitleBlocks(parsed, createCleanOptions('standard'), idGen);

    // Block 1 was cleaned (brackets + speaker label) without splitting -> keeps original cueId
    expect(result.cues[0].cueId).toBe(firstBlockId);
    expect(result.cues[0].lines).toEqual(['Hello there.']);

    // Block 3 split into 2 cues, neither reusing old block 3 cueId and both distinct
    const block3SplitCues = result.cues.filter(
      (c) => c.timestamp === '00:00:09,000 --> 00:00:12,000',
    );
    expect(block3SplitCues).toHaveLength(2);
    expect(block3SplitCues[0].lines).toEqual(["The same thing I've been wishing for since I was 7."]);
    expect(block3SplitCues[1].lines).toEqual(['♪ But love will mend your heart ♪']);
    expect(block3SplitCues[0].cueId).not.toBe(mixedBlock3Id);
    expect(block3SplitCues[1].cueId).not.toBe(mixedBlock3Id);
    expect(block3SplitCues[0].cueId).not.toBe(block3SplitCues[1].cueId);

    // Block 4 split into 2 cues
    const block4SplitCues = result.cues.filter(
      (c) => c.timestamp === '00:00:13,000 --> 00:00:16,000',
    );
    expect(block4SplitCues).toHaveLength(2);
    expect(block4SplitCues[0].lines).toEqual(['Wait for me outside.']);
    expect(block4SplitCues[1].lines).toEqual(['♪ Singing in the rain ♪']);
    expect(block4SplitCues[0].cueId).not.toBe(mixedBlock4Id);

    // All resulting cueIds are unique
    expect(new Set(result.cues.map((c) => c.cueId)).size).toBe(result.cues.length);
  });

  it('cleans cross-line brackets, preserves ASS tags, removes empty blocks, and logs diffs', () => {
    const result = cleanSrtContent(sampleSrt, createCleanOptions('standard'), createSeqIdGen());

    // Cross-line [distant thunder\nrumbling softly] removed, JOHN: removed
    expect(result.cues[0].lines).toEqual(['Hello there.']);

    // {\an8} preserved, {narrator note} removed
    expect(result.cues[1].lines[0]).toBe("{\\an8}<i>You're</i> not going, 'right'?");

    // Block 5 ([door slams] + (sighs heavily)) became empty and was removed
    expect(
      result.cues.some((c) => c.timestamp === '00:00:17,000 --> 00:00:19,000'),
    ).toBe(false);

    expect(result.changes.length).toBeGreaterThan(0);
    expect(serializeSubtitleCues(result.cues)).toBe(result.processedContent);
  });

  it('supports keepLyrics preset (removes <i> tags while retaining music lines)', () => {
    const result = cleanSrtContent(sampleSrt, createCleanOptions('keepLyrics'), createSeqIdGen());

    expect(result.cues[1].lines[0]).toBe("{\\an8}You're not going, 'right'?");
    expect(result.cues.some((c) => c.lines.some((l) => l.includes('♪')))).toBe(true);
    // Block 9 italic tags stripped
    const lastCue = result.cues[result.cues.length - 1];
    expect(lastCue.lines).toEqual(['Line one', 'Line two']);
  });

  it('supports pureDialogue preset (removes lyric lines, pure music lines, ALL CAPS, and interjections)', () => {
    const result = cleanSrtContent(sampleSrt, createCleanOptions('pureDialogue'), createSeqIdGen());

    // No lyric lines remain
    expect(result.cues.some((c) => c.lines.some((l) => l.includes('♪')))).toBe(false);
    // Pure music note line <i>♪ ♫</i> removed
    expect(result.cues.some((c) => c.timestamp === '00:00:20,000 --> 00:00:22,000')).toBe(false);
    // ALL CAPS line removed
    expect(result.cues.some((c) => c.lines.includes('STOP RIGHT THERE!'))).toBe(false);
    // Interjection Hmm... removed
    expect(result.cues.some((c) => c.lines.includes('Hmm...'))).toBe(false);
  });

  it('protects English contractions when removing quote/apostrophe custom symbols', () => {
    const srt = `1\n00:00:01,000 --> 00:00:03,000\n'You're' sure it's ‘fine’ - don't stop...\n`;
    const result = cleanSrtContent(srt, {
      ...createCleanOptions('standard'),
      removeSymbols: true,
      customSymbols: ["'", '-', '...'],
    });
    expect(result.cues[0].lines).toEqual(["You're sure it's fine don't stop"]);
  });

  it('merges multi-line blocks while keeping matching outer HTML wrapper tags', () => {
    const result = cleanSrtContent(sampleSrt, {
      ...createCleanOptions('standard'),
      removeLineBreaks: true,
    });
    const lastCue = result.cues[result.cues.length - 1];
    expect(lastCue.lines).toEqual(['<i>Line one Line two</i>']);
  });

  it('handles UTF-8 BOM, CRLF, and GBK byte streams via decodeSubtitleBytes', () => {
    const utf8WithBom = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\n[sigh] Hello\r\n', 'utf-8'),
    ]);
    const decodedBom = decodeSubtitleBytes(utf8WithBom);
    expect(decodedBom.encoding).toBe('utf-8-bom');
    const cleaned = cleanSrtContent(decodedBom.text);
    expect(cleaned.cues).toHaveLength(1);
    expect(cleaned.cues[0].lines).toEqual(['Hello']);

    // GBK bytes for "你好" = 0xC4 0xE3 0xBA 0xC3
    const gbkBytes = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]);
    const decodedGbk = decodeSubtitleBytes(gbkBytes);
    expect(decodedGbk.encoding).toBe('gbk');
    expect(decodedGbk.text).toBe('你好');
  });

  it('removes leading custom symbols inside inline HTML tags without breaking wrapper tags', () => {
    const srt = '1\n00:00:01,000 --> 00:00:03,000\n<i>- Nursing supervisor</i>\n';
    const result = cleanSrtContent(srt, {
      ...createCleanOptions('standard'),
      removeSymbols: true,
      customSymbols: ['-'],
    });
    expect(result.cues[0].lines).toEqual(['<i>Nursing supervisor</i>']);
  });

  it('removes custom symbols inside inline tags on every line of a multi-line block', () => {
    const srt = '1\n00:00:01,000 --> 00:00:03,000\n<i>- A</i>\n<i>- B</i>\n';
    const result = cleanSrtContent(srt, {
      ...createCleanOptions('standard'),
      removeSymbols: true,
      customSymbols: ['-'],
    });
    expect(result.cues[0].lines).toEqual(['<i>A</i>', '<i>B</i>']);
  });

  it('preserves nested tags and tag attributes that contain custom symbols', () => {
    const srt =
      '1\n00:00:01,000 --> 00:00:03,000\n' +
      '<font color="#ff-00" face="sans-serif"><i><b>- A</b></i></font>\n';
    const result = cleanSrtContent(srt, {
      ...createCleanOptions('standard'),
      removeSymbols: true,
      customSymbols: ['-'],
    });
    expect(result.cues[0].lines).toEqual([
      '<font color="#ff-00" face="sans-serif"><i><b>A</b></i></font>',
    ]);
  });

  it('applies generic custom symbol removal only to text nodes, not tag markup', () => {
    const srt =
      '1\n00:00:01,000 --> 00:00:03,000\n' +
      '<i>~A~</i> <font face="a~b">x</font>\n';
    const result = cleanSrtContent(srt, {
      ...createCleanOptions('standard'),
      removeSymbols: true,
      customSymbols: ['~'],
    });
    expect(result.cues[0].lines).toEqual(['<i>A</i> <font face="a~b">x</font>']);
  });

  it('protects ASS override blocks from custom symbol removal', () => {
    const srt =
      '1\n00:00:01,000 --> 00:00:03,000\n' +
      '{\\pos(640,-20)}<i>A, B</i>\n';
    const result = cleanSrtContent(srt, {
      ...createCleanOptions('standard'),
      removeSymbols: true,
      customSymbols: [','],
      removeParentheses: false,
      removeBraces: false,
    });
    expect(result.cues[0].lines).toEqual(['{\\pos(640,-20)}<i>A B</i>']);
  });

  it('drops lines whose text becomes effectively empty inside inline tags', () => {
    const srt = '1\n00:00:01,000 --> 00:00:03,000\n<i>-</i>\nHello\n';
    const result = cleanSrtContent(srt, {
      ...createCleanOptions('standard'),
      removeSymbols: true,
      customSymbols: ['-'],
    });
    expect(result.cues[0].lines).toEqual(['Hello']);
  });

  it('keeps intra-word hyphens and tag-adjacent dashes intact', () => {
    const cases: Array<[string, string]> = [
      ['well-<i>known</i>', 'well-<i>known</i>'],
      ['<i>co</i>-op', '<i>co</i>-op'],
      ['<i>foo</i>- bar', '<i>foo</i>- bar'],
      ['foo -<i>bar</i>', 'foo -<i>bar</i>'],
    ];
    for (const [input, expected] of cases) {
      expect(cleanOneLine(input).cues[0].lines).toEqual([expected]);
    }
  });

  it('removes leading dashes from the first visible text token, allowing surrounding spaces', () => {
    expect(cleanOneLine('<i> -Nursing supervisor</i>').cues[0].lines).toEqual([
      '<i>Nursing supervisor</i>',
    ]);
    expect(cleanOneLine('<i> - Nursing supervisor</i>').cues[0].lines).toEqual([
      '<i>Nursing supervisor</i>',
    ]);
    expect(
      cleanOneLine('<i>[sigh] - Nursing supervisor</i>', {
        removeBrackets: false,
      }).cues[0].lines,
    ).toEqual(['<i>[sigh] Nursing supervisor</i>']);
  });

  it('removes trailing dashes from the last visible text token, allowing surrounding spaces', () => {
    expect(cleanOneLine('<i>foo- </i>').cues[0].lines).toEqual(['<i>foo</i>']);
    expect(cleanOneLine('<i>foo - </i>').cues[0].lines).toEqual(['<i>foo</i>']);
  });

  it('removes consecutive dashes without leaving double or trailing spaces', () => {
    expect(cleanOneLine('Wait-- what?').cues[0].lines).toEqual(['Wait what?']);
    expect(cleanOneLine('<i>Wait--</i> bar').cues[0].lines).toEqual([
      '<i>Wait</i> bar',
    ]);
  });

  it('treats isolated angle brackets and braces as plain text instead of markup', () => {
    expect(cleanOneLine('a < b - c > d').cues[0].lines).toEqual(['a < b c > d']);
    expect(
      cleanOneLine('1 < 2, 3 > 4', { customSymbols: [','] }).cues[0].lines,
    ).toEqual(['1 < 2 3 > 4']);
    expect(cleanOneLine('<i>1 < 2 - 3</i>').cues[0].lines).toEqual([
      '<i>1 < 2 3</i>',
    ]);
    expect(cleanOneLine('a < b - c <i>d</i>').cues[0].lines).toEqual([
      'a < b c <i>d</i>',
    ]);
    expect(
      cleanOneLine('{foo - bar}', { removeBraces: false }).cues[0].lines,
    ).toEqual(['{foo bar}']);
  });

  it('strips empty inline tag pairs left by symbol removal', () => {
    expect(cleanOneLine('<i>-</i> Text').cues[0].lines).toEqual(['Text']);
    expect(cleanOneLine('<i>-</I> Text').cues[0].lines).toEqual(['Text']);
    const nested = cleanOneLine('<b><i>-</i></b> Text');
    expect(nested.cues[0].lines).toEqual(['Text']);
  });

  it('preserves attribute spaces while trimming leading spaces after empty tags', () => {
    expect(cleanOneLine('<b><i>-</i> Text</b>').cues[0].lines).toEqual([
      '<b>Text</b>',
    ]);
    expect(cleanOneLine('{\\an8}<i>-</i> Text').cues[0].lines).toEqual([
      '{\\an8}Text',
    ]);
    expect(
      cleanOneLine('<font  face="My  Font"><i>-</i> Text</font>').cues[0].lines,
    ).toEqual(['<font  face="My  Font">Text</font>']);
  });

  it('records empty-tag and ASS-only lines as deletes in changes and blockDiffs', () => {
    for (const line of ['<i>-</i>', '<b><i>-</i></b>', '{\\an8}-']) {
      const srt = `1\n00:00:01,000 --> 00:00:03,000\n${line}\nHello\n`;
      const result = cleanSrtContent(srt, {
        ...createCleanOptions('standard'),
        removeSymbols: true,
        customSymbols: ['-'],
      });
      expect(result.cues[0].lines).toEqual(['Hello']);
      const change = result.changes.find((c) => c.original === line);
      expect(change?.kind).toBe('delete');
      expect(change?.processed).toBe('[已删除]');
      expect(result.blockDiffs[0].reasons).toContain('清除杂项行');
      expect(result.blockDiffs[0].status).toBe('modified');
    }
  });

  it('protects apostrophes whose adjacent visible character is across an inline tag', () => {
    const options = { customSymbols: ["'"] };
    expect(cleanOneLine("<i>don</i>'t", options).cues[0].lines).toEqual([
      "<i>don</i>'t",
    ]);
    expect(cleanOneLine("it'<i>s</i>", options).cues[0].lines).toEqual([
      "it'<i>s</i>",
    ]);
    expect(
      cleanOneLine("<font face='Arial'>x</font>", options).cues[0].lines,
    ).toEqual(["<font face='Arial'>x</font>"]);
    expect(cleanOneLine("<i>'quote'</i>", options).cues[0].lines).toEqual([
      '<i>quote</i>',
    ]);
  });

  it('produces per-block blockDiffs and structured change kinds for side-by-side comparison and filtering', () => {
    const result = cleanSrtContent(sampleSrt, createCleanOptions('standard'), createSeqIdGen());
    expect(result.blockDiffs).toHaveLength(9);

    // Block 1: modified ([distant thunder...] + JOHN:)
    expect(result.blockDiffs[0].status).toBe('modified');
    expect(result.blockDiffs[0].cleanedCues).toHaveLength(1);

    // Block 3: split into 2 cues
    expect(result.blockDiffs[2].status).toBe('split');
    expect(result.blockDiffs[2].cleanedCues).toHaveLength(2);

    // Block 5: completely deleted (empty block)
    expect(result.blockDiffs[4].status).toBe('deleted');
    expect(result.blockDiffs[4].cleanedCues).toHaveLength(0);

    // Block 7: unchanged under standard preset
    expect(result.blockDiffs[6].status).toBe('unchanged');

    // Structured change kinds present
    expect(result.changes.some((c) => c.kind === 'split')).toBe(true);
    expect(result.changes.some((c) => c.kind === 'delete')).toBe(true);
    expect(result.changes.some((c) => c.kind === 'modify')).toBe(true);
  });
});
