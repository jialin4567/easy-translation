import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  getActiveAssCues,
  parseAssColorToRgba,
  parseAssForPreview,
  parseAssTimestampMs,
} from '@/modules/ass-to-pgs/lib/assPreviewParser';
import {
  decodePgsSup,
  findActivePgsDisplaySet,
  renderPgsItemToRgba,
} from '@/modules/ass-to-pgs/lib/pgsDecoder';
import type { PgsDisplaySet, PgsTrack } from '@/modules/ass-to-pgs/lib/pgsDecoder';

const BILINGUAL_FIXTURE_ASS = fs.readFileSync(
  path.resolve(__dirname, 'fixtures/bilingual-sample.ass'),
  'utf-8',
);

const SAMPLE_ASS = [
  '[Script Info]',
  'PlayResX: 1280',
  'PlayResY: 720',
  'ScaledBorderAndShadow: no',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
  'Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,-1,0,1,2,1,2,30,30,20',
  'Style: Top,Noto Sans,36,&H00FF0000,&H0000FF00,&H00000000,0,-1,3,3,2,8,40,40,10',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Dialogue: 1,0:00:02.00,0:00:05.00,Default,,0,0,0,,Second, with, commas',
  'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ignored',
  'Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,15,0,,{\\an8\\pos(640,80)\\b1\\i1\\fs60\\c&H0000FF&\\3c&HFF0000&\\bord4\\shad2}Top\\Nline{\\r}Bottom',
  'Dialogue: 0,0:00:03.00,0:00:04.00,Top,,0,0,0,,{\\p1}m 0 0 l 10 0 10 10{\\p0}Shown',
  'Dialogue: 0,0:00:06.00,0:00:05.00,Default,,0,0,0,,invalid time',
].join('\r\n');

function u16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function u24(value: number): number[] {
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function segment(type: number, payload: number[] | Uint8Array, ptsMs = 0): number[] {
  const data = Array.from(payload);
  const pts = Math.round(ptsMs * 90);
  return [0x50, 0x47, ...u32(pts), ...u32(0), type, ...u16(data.length), ...data];
}

function pcsPayload(options: {
  width: number;
  height: number;
  state?: number;
  paletteId?: number;
  paletteUpdate?: boolean;
  objects?: Array<{
    objectId: number;
    windowId?: number;
    x: number;
    y: number;
    crop?: { x: number; y: number; w: number; h: number };
  }>;
}): number[] {
  const objects = options.objects ?? [];
  const payload: number[] = [
    ...u16(options.width),
    ...u16(options.height),
    0x10,
    ...u16(0),
    options.state ?? 0x00,
    options.paletteUpdate ? 0x80 : 0x00,
    options.paletteId ?? 0,
    objects.length,
  ];
  for (const object of objects) {
    payload.push(...u16(object.objectId), object.windowId ?? 1, object.crop ? 0x40 : 0x00);
    payload.push(...u16(object.x), ...u16(object.y));
    if (object.crop) {
      payload.push(
        ...u16(object.crop.x),
        ...u16(object.crop.y),
        ...u16(object.crop.w),
        ...u16(object.crop.h),
      );
    }
  }
  return payload;
}

function pdsPayload(
  paletteId: number,
  entries: Array<[id: number, y: number, cr: number, cb: number, alpha: number]>,
): number[] {
  const payload: number[] = [paletteId, 0];
  for (const [id, y, cr, cb, alpha] of entries) {
    payload.push(id, y, cr, cb, alpha);
  }
  return payload;
}

function odsSinglePayload(
  objectId: number,
  width: number,
  height: number,
  rle: number[],
): number[] {
  return [
    ...u16(objectId),
    0,
    0xc0,
    ...u24(rle.length),
    ...u16(width),
    ...u16(height),
    ...rle,
  ];
}

function odsFirstPayload(
  objectId: number,
  width: number,
  height: number,
  rleLength: number,
  part: number[],
): number[] {
  const rleLengthBytes = u24(rleLength);
  return [
    ...u16(objectId),
    0,
    0x80,
    ...rleLengthBytes,
    ...u16(width),
    ...u16(height),
    ...part,
  ];
}

function odsContinuationPayload(objectId: number, part: number[], isLast: boolean): number[] {
  return [...u16(objectId), 0, isLast ? 0x40 : 0x00, ...part];
}

function buildSup(segments: number[][]): Uint8Array {
  return new Uint8Array(segments.flat());
}

function bytesToRgba(bytes: Uint8ClampedArray): number[][] {
  const pixels: number[][] = [];
  for (let i = 0; i < bytes.length; i += 4) {
    pixels.push([bytes[i] ?? 0, bytes[i + 1] ?? 0, bytes[i + 2] ?? 0, bytes[i + 3] ?? 0]);
  }
  return pixels;
}

describe('assPreviewParser', () => {
  it('parses ASS colors with inverted alpha', () => {
    expect(parseAssColorToRgba('&H00FF0000')).toBe('rgba(0, 0, 255, 1)');
    expect(parseAssColorToRgba('&H000000FF')).toBe('rgba(255, 0, 0, 1)');
    expect(parseAssColorToRgba('&HFF0000FF')).toBe('rgba(255, 0, 0, 0)');
    expect(parseAssColorToRgba('&H8000FF00&')).toBe('rgba(0, 255, 0, 0.498)');
    expect(parseAssColorToRgba('&HFF0000&')).toBe('rgba(0, 0, 255, 1)');
    expect(parseAssColorToRgba('not-a-color')).toBe('rgba(255, 255, 255, 1)');
  });

  it('parses ASS timestamps with centiseconds', () => {
    expect(parseAssTimestampMs('0:00:01.00')).toBe(1000);
    expect(parseAssTimestampMs('1:02:03.45')).toBe(3_723_450);
    expect(parseAssTimestampMs('0:00:12.5')).toBe(12_500);
    expect(parseAssTimestampMs('bad')).toBeNull();
  });

  it('parses PlayRes, styles and comma-containing dialogues', () => {
    const parsed = parseAssForPreview(SAMPLE_ASS);
    expect(parsed.playResX).toBe(1280);
    expect(parsed.playResY).toBe(720);
    expect(parsed.scaledBorderAndShadow).toBe(false);
    expect(parsed.styles.Default).toMatchObject({
      fontName: 'Arial',
      fontSize: 48,
      primaryColor: 'rgba(255, 255, 255, 1)',
      outlineColor: 'rgba(255, 0, 0, 1)',
      bold: true,
      italic: false,
      outline: 2,
      shadow: 1,
      alignment: 2,
      marginL: 30,
      marginR: 30,
      marginV: 20,
      borderStyle: 1,
    });
    expect(parsed.styles.Top).toMatchObject({
      fontName: 'Noto Sans',
      primaryColor: 'rgba(0, 0, 255, 1)',
      alignment: 8,
      borderStyle: 3,
    });

    expect(parsed.dialogues).toHaveLength(3);
    expect(parsed.dialogues.map((cue) => cue.startMs)).toEqual([500, 2000, 3000]);
    expect(parsed.dialogues[1]?.plainText).toBe('Second, with, commas');
    expect(parsed.dialogues[1]?.marginL).toBe(30);
    expect(parsed.dialogues[2]?.plainText).toBe('Shown');
    expect(parsed.dialogues[2]?.styleName).toBe('Top');
    expect(parsed.dialogues[2]?.marginL).toBe(40);
  });

  it('resolves override tags, line breaks and resets', () => {
    const parsed = parseAssForPreview(SAMPLE_ASS);
    const cue = parsed.dialogues[0]!;
    expect(cue.overrideAlign).toBe(8);
    expect(cue.pos).toEqual({ x: 640, y: 80 });
    expect(cue.marginL).toBe(30);
    expect(cue.marginR).toBe(15);
    expect(cue.plainText).toBe('Top\nlineBottom');
    expect(cue.segments).toHaveLength(2);

    const [first, second] = cue.segments;
    expect(first).toMatchObject({
      text: 'Top\nline',
      bold: true,
      italic: true,
      fontSize: 60,
      primaryColor: 'rgba(255, 0, 0, 1)',
      outlineColor: 'rgba(0, 0, 255, 1)',
      outline: 4,
      shadow: 2,
      alignment: 8,
    });
    expect(second).toMatchObject({
      text: 'Bottom',
      bold: true,
      italic: false,
      fontSize: 48,
      primaryColor: 'rgba(255, 255, 255, 1)',
      outline: 2,
      shadow: 1,
      alignment: 2,
    });
  });

  it('filters active cues by half-open interval and sorts by layer', () => {
    const parsed = parseAssForPreview(SAMPLE_ASS);
    const active = getActiveAssCues(parsed.cues, 3000);
    expect(active.map((cue) => cue.layer)).toEqual([0, 1]);
    expect(active.map((cue) => cue.plainText)).toEqual(['Shown', 'Second, with, commas']);
    expect(getActiveAssCues(parsed.cues, 500).map((cue) => cue.layer)).toEqual([0]);
    expect(getActiveAssCues(parsed.cues, 5000)).toEqual([]);
  });
});

describe('bilingual ASS fixture', () => {
  it('parses 1080p styles, bilingual cues and an8 top alignment reproducibly', () => {
    expect(BILINGUAL_FIXTURE_ASS).toContain('YCbCr Matrix: TV.709');
    const parsed = parseAssForPreview(BILINGUAL_FIXTURE_ASS);
    expect(parsed.playResX).toBe(1920);
    expect(parsed.playResY).toBe(1080);
    expect(parsed.scaledBorderAndShadow).toBe(true);
    expect(Object.keys(parsed.styles).sort()).toEqual(['Default', 'Secondary', 'TopNote']);
    expect(parsed.styles.Default).toMatchObject({
      fontName: 'Noto Sans SC',
      fontSize: 64,
      primaryColor: 'rgba(255, 255, 255, 1)',
      bold: false,
      outline: 3,
      shadow: 1,
      alignment: 2,
      marginL: 60,
      marginR: 60,
      marginV: 50,
    });
    expect(parsed.styles.Secondary).toMatchObject({
      fontName: 'Noto Sans SC',
      fontSize: 44,
      // Trailing & style color (&H0000FFFF&) parses as opaque yellow.
      primaryColor: 'rgba(255, 255, 0, 1)',
      italic: false,
      outline: 2,
      alignment: 2,
      marginV: 36,
    });
    expect(parsed.styles.TopNote).toMatchObject({
      fontName: 'Roboto',
      fontSize: 38,
      bold: true,
      outline: 2,
      shadow: 1,
      alignment: 8,
      marginL: 50,
      marginR: 50,
      marginV: 32,
    });
    expect(parsed.styles.TopNote?.backColor).toBe('rgba(0, 0, 0, 0.498)');

    expect(parsed.dialogues).toHaveLength(4);
    expect(parsed.dialogues.map((cue) => cue.startMs)).toEqual([500, 1000, 1000, 5000]);

    const [topNote, secondary, primary, chapter] = parsed.dialogues;
    expect(topNote).toMatchObject({
      layer: 2,
      styleName: 'TopNote',
      overrideAlign: 8,
      plainText: 'Episode 01 · 第一集',
    });
    expect(topNote?.pos).toBeUndefined();
    expect(topNote?.segments).toHaveLength(1);
    expect(topNote?.segments[0]).toMatchObject({
      text: 'Episode 01 · 第一集',
      bold: true,
      fontName: 'Roboto',
      fontSize: 38,
      alignment: 8,
      primaryColor: 'rgba(255, 255, 255, 1)',
    });

    expect(secondary).toMatchObject({
      layer: 0,
      styleName: 'Secondary',
      plainText: 'Hello, world! 双语字幕',
    });
    expect(secondary?.segments.map((segment) => segment.text)).toEqual([
      'Hello, world!',
      ' ',
      '双语字幕',
    ]);
    expect(secondary?.segments[0]).toMatchObject({
      italic: true,
      fontName: 'Noto Sans SC',
      fontSize: 44,
      primaryColor: 'rgba(255, 255, 0, 1)',
    });
    expect(secondary?.segments[2]).toMatchObject({
      italic: false,
      primaryColor: 'rgba(0, 255, 255, 1)',
    });

    expect(primary).toMatchObject({
      layer: 1,
      styleName: 'Default',
      plainText: '你好，世界！\nHello, world!',
    });
    expect(primary?.segments).toHaveLength(2);
    expect(primary?.segments[0]).toMatchObject({
      text: '你好，世界！',
      bold: true,
      italic: false,
      fontName: 'Roboto',
      fontSize: 64,
      primaryColor: 'rgba(255, 255, 255, 1)',
    });
    expect(primary?.segments[1]).toMatchObject({
      text: '\nHello, world!',
      bold: false,
      fontName: 'Noto Sans SC',
      fontSize: 64,
    });

    expect(chapter).toMatchObject({
      layer: 2,
      styleName: 'Default',
      overrideAlign: 8,
      plainText: 'Chapter 2\n第二章节',
    });
    expect(chapter?.segments).toHaveLength(1);
    expect(chapter?.segments[0]).toMatchObject({
      text: 'Chapter 2\n第二章节',
      bold: true,
      alignment: 8,
      primaryColor: 'rgba(255, 255, 0, 1)',
    });
  });

  it('returns active fixture cues ordered by layer across time ranges', () => {
    const parsed = parseAssForPreview(BILINGUAL_FIXTURE_ASS);

    expect(getActiveAssCues(parsed.cues, 0)).toEqual([]);
    expect(getActiveAssCues(parsed.cues, 500).map((cue) => cue.plainText)).toEqual([
      'Episode 01 · 第一集',
    ]);

    const at1500 = getActiveAssCues(parsed.cues, 1500);
    expect(at1500.map((cue) => cue.layer)).toEqual([0, 1, 2]);
    expect(at1500.map((cue) => cue.plainText)).toEqual([
      'Hello, world! 双语字幕',
      '你好，世界！\nHello, world!',
      'Episode 01 · 第一集',
    ]);

    const at3500 = getActiveAssCues(parsed.cues, 3500);
    expect(at3500.map((cue) => cue.layer)).toEqual([0, 1]);
    expect(getActiveAssCues(parsed.cues, 4000)).toEqual([]);

    const at5000 = getActiveAssCues(parsed.cues, 5000);
    expect(at5000.map((cue) => cue.plainText)).toEqual(['Chapter 2\n第二章节']);
    expect(at5000[0]?.overrideAlign).toBe(8);
    expect(getActiveAssCues(parsed.cues, 8000)).toEqual([]);
  });
});

describe('pgsDecoder', () => {
  it('decodes BT.709 palette and single-packet RLE with all 5 encodings', () => {
    // width=6, height=2:
    // row1: single(1), long zero 3, short color(2 of idx 2), endline
    // row2: long color(3 of idx 3), short zero 2, single(4)
    const rle = [
      1,
      0x00, 0x40, 0x03,
      0x00, 0x82, 0x02,
      0x00, 0x00,
      0x00, 0xc0, 0x03, 0x03,
      0x00, 0x02,
      4,
    ];
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({
          width: 1920,
          height: 1080,
          state: 0x80,
          objects: [{ objectId: 7, x: 100, y: 200 }],
        }),
        1000,
      ),
      segment(
        0x14,
        pdsPayload(0, [
          [0, 16, 128, 128, 0],
          [1, 235, 128, 128, 255],
          [2, 81, 240, 90, 255],
          [3, 81, 240, 90, 200],
          [4, 81, 240, 90, 255],
        ]),
        1000,
      ),
      segment(0x15, odsSinglePayload(7, 6, 2, rle), 1000),
      segment(0x80, [], 1000),
    ]);

    const track = decodePgsSup(sup);
    expect(track.warnings).toEqual([]);
    expect(track.videoWidth).toBe(1920);
    expect(track.videoHeight).toBe(1080);
    expect(track.displaySets).toHaveLength(1);
    const ds = track.displaySets[0]!;
    expect(ds.ptsMs).toBe(1000);
    expect(ds.endMs).toBeNull();
    expect(ds.items).toHaveLength(1);
    const item = ds.items[0]!;
    expect(item).toMatchObject({ objectId: 7, x: 100, y: 200, width: 6, height: 2 });
    expect(Array.from(item.indices)).toEqual([1, 0, 0, 0, 2, 2, 3, 3, 3, 0, 0, 4]);

    const pixels = bytesToRgba(renderPgsItemToRgba(item));
    // BT.709: (81, Cr=240, Cb=90) -> approximately rgb(255, 24, 0).
    expect(pixels[0]).toEqual([255, 255, 255, 255]);
    expect(pixels[1]).toEqual([0, 0, 0, 0]);
    expect(pixels[4]).toEqual([255, 24, 0, 255]);
    expect(pixels[6]).toEqual([255, 24, 0, 200]);
    expect(pixels[11]).toEqual([255, 24, 0, 255]);
  });

  it('uses BT.601 conversion when videoHeight < 720', () => {
    const rle = [2];
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({ width: 640, height: 480, state: 0x80, objects: [{ objectId: 1, x: 0, y: 0 }] }),
        0,
      ),
      segment(0x14, pdsPayload(0, [[2, 81, 240, 90, 255]]), 0),
      segment(0x15, odsSinglePayload(1, 1, 1, rle), 0),
      segment(0x80, [], 0),
    ]);
    const track = decodePgsSup(sup);
    const ds = track.displaySets[0]!;
    const pixels = bytesToRgba(renderPgsItemToRgba(ds.items[0]!));
    expect(pixels[0]).toEqual([254, 0, 0, 255]);
  });

  it('assembles multi-packet fragmented ODS and applies crop', () => {
    const rleData = [
      9, 1, 9, 9, 0, 0,
      9, 1, 9, 9, 0, 0,
      9, 9, 9, 9,
    ];
    const expectedIndices = [
      9, 1, 9, 9,
      9, 1, 9, 9,
      9, 9, 9, 9,
    ];
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({
          width: 1920,
          height: 1080,
          state: 0x80,
          objects: [{ objectId: 3, x: 50, y: 60, crop: { x: 1, y: 0, w: 2, h: 2 } }],
        }),
        100,
      ),
      segment(
        0x14,
        pdsPayload(0, [
          [1, 235, 128, 128, 255],
          [9, 16, 128, 128, 255],
        ]),
        100,
      ),
      segment(0x15, odsFirstPayload(3, 4, 3, rleData.length, rleData.slice(0, 5)), 100),
      segment(0x15, odsContinuationPayload(3, rleData.slice(5, 10), false), 100),
      segment(0x15, odsContinuationPayload(3, rleData.slice(10), true), 100),
      segment(0x80, [], 100),
    ]);
    const track = decodePgsSup(sup);
    expect(track.warnings).toEqual([]);
    const item = track.displaySets[0]!.items[0]!;
    expect(item.width).toBe(4);
    expect(item.height).toBe(3);
    expect(Array.from(item.indices)).toEqual(expectedIndices);
    expect(item.crop).toEqual({ x: 1, y: 0, w: 2, h: 2 });

    const pixels = bytesToRgba(renderPgsItemToRgba(item));
    expect(pixels).toHaveLength(4);
    // crop x=1,y=0,w=2,h=2 from rows [9,1,9,9],[9,1,9,9] -> indices [1,9,1,9]
    expect(pixels[0]).toEqual([255, 255, 255, 255]);
    expect(pixels[1]).toEqual([0, 0, 0, 255]);
    expect(pixels[2]).toEqual([255, 255, 255, 255]);
    expect(pixels[3]).toEqual([0, 0, 0, 255]);
  });

  it('invalidates cached objects on Acquisition Point (0x40) PCS without new ODS', () => {
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x80, objects: [{ objectId: 1, x: 0, y: 0 }] }),
        100,
      ),
      segment(0x14, pdsPayload(0, [[1, 235, 128, 128, 255]]), 100),
      segment(0x15, odsSinglePayload(1, 2, 1, [1, 1]), 100),
      segment(0x80, [], 100),
      // Acquisition Point 引用 object 1，但本 epoch 未重新提供 ODS。
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x40, objects: [{ objectId: 1, x: 10, y: 20 }] }),
        200,
      ),
      segment(0x80, [], 200),
    ]);
    const track = decodePgsSup(sup);
    expect(track.displaySets).toHaveLength(2);
    expect(track.displaySets[1]!.items).toEqual([]);
    expect(track.displaySets[1]!.ptsMs).toBe(200);
    expect(track.warnings.some((warning) => warning.includes('missing object 1'))).toBe(true);
  });

  it('invalidates cached objects on Epoch Continue (0xC0) PCS even with new palette', () => {
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x80, objects: [{ objectId: 1, x: 0, y: 0 }] }),
        100,
      ),
      segment(0x14, pdsPayload(0, [[1, 235, 128, 128, 255]]), 100),
      segment(0x15, odsSinglePayload(1, 2, 1, [1, 1]), 100),
      segment(0x80, [], 100),
      // Epoch Continue 只提供新调色板，不提供新 ODS，不得复用旧 object 1。
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0xc0, objects: [{ objectId: 1, x: 5, y: 6 }] }),
        200,
      ),
      segment(0x14, pdsPayload(0, [[1, 16, 128, 128, 255]]), 200),
      segment(0x80, [], 200),
    ]);
    const track = decodePgsSup(sup);
    expect(track.displaySets).toHaveLength(2);
    expect(track.displaySets[1]!.items).toEqual([]);
    expect(track.displaySets[1]!.ptsMs).toBe(200);
    expect(track.warnings.some((warning) => warning.includes('missing object 1'))).toBe(true);
  });

  it('chains endMs across display sets and treats clear frame as ending visibility', () => {
    const rle = [1];
    const colorPalette = pdsPayload(0, [[1, 235, 128, 128, 255]]);
    const sup = buildSup([
      // Display set 1 at 100ms
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x80, objects: [{ objectId: 1, x: 0, y: 0 }] }),
        100,
      ),
      segment(0x14, colorPalette, 100),
      segment(0x15, odsSinglePayload(1, 1, 1, rle), 100),
      segment(0x80, [], 100),
      // Display set 2 at 300ms using cached object
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x00, objects: [{ objectId: 1, x: 10, y: 20 }] }),
        300,
      ),
      segment(0x80, [], 300),
      // Clear display set at 500ms
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x00, objects: [] }),
        500,
      ),
      segment(0x80, [], 500),
    ]);
    const track = decodePgsSup(sup);
    expect(track.warnings).toEqual([]);
    expect(track.displaySets).toHaveLength(3);
    expect(track.displaySets.map((ds) => ds.ptsMs)).toEqual([100, 300, 500]);
    expect(track.displaySets.map((ds) => ds.endMs)).toEqual([300, 500, null]);
    expect(track.displaySets[2]!.items).toEqual([]);
    expect(track.visibleCueCount).toBe(2);
    expect(track.durationMs).toBe(500);

    expect(findActivePgsDisplaySet(track, 50)).toBeNull();
    expect(findActivePgsDisplaySet(track, 100)?.ptsMs).toBe(100);
    expect(findActivePgsDisplaySet(track, 299)?.ptsMs).toBe(100);
    expect(findActivePgsDisplaySet(track, 300)?.ptsMs).toBe(300);
    expect(findActivePgsDisplaySet(track, 499)?.items[0]?.x).toBe(10);
    expect(findActivePgsDisplaySet(track, 500)).toBeNull();
    expect(findActivePgsDisplaySet(track, 9000)).toBeNull();
  });

  it('handles empty output and tolerates truncated or corrupt bytes without throwing', () => {
    const empty = decodePgsSup(new Uint8Array(0));
    expect(empty.displaySets).toEqual([]);
    expect(empty.warnings).toEqual([]);

    const garbage = decodePgsSup(new Uint8Array([1, 2, 3, 4, 5, 0x50, 0x47]));
    expect(garbage.displaySets).toEqual([]);
    expect(garbage.warnings.length).toBeGreaterThan(0);

    const valid = buildSup([
      segment(
        0x16,
        pcsPayload({ width: 640, height: 360, state: 0x80, objects: [{ objectId: 1, x: 0, y: 0 }] }),
        0,
      ),
    ]);
    expect(() => decodePgsSup(valid.slice(0, valid.length - 3))).not.toThrow();
    const truncated = decodePgsSup(valid.slice(0, 8));
    expect(truncated.warnings.length).toBeGreaterThan(0);
    expect(truncated.displaySets).toEqual([]);

    const badPcs = decodePgsSup(
      buildSup([segment(0x16, [0, 1, 2], 0), segment(0x80, [], 0)]),
    );
    expect(badPcs.displaySets).toEqual([]);
    expect(badPcs.warnings.length).toBeGreaterThan(0);
  });

  it('exposes display set rendering helpers with expected shapes', () => {
    const track: PgsTrack = decodePgsSup(
      buildSup([
        segment(
          0x16,
          pcsPayload({ width: 320, height: 180, state: 0x80, objects: [{ objectId: 1, x: 5, y: 6 }] }),
          0,
        ),
        segment(0x14, pdsPayload(0, [[1, 235, 128, 128, 255]]), 0),
        segment(0x15, odsSinglePayload(1, 2, 1, [1, 0x00, 0x81, 1]), 0),
        segment(0x80, [], 0),
      ]),
    );
    const ds: PgsDisplaySet = track.displaySets[0]!;
    const rgba = renderPgsItemToRgba(ds.items[0]!);
    expect(rgba).toBeInstanceOf(Uint8ClampedArray);
    expect(rgba.length).toBe(2 * 1 * 4);
    expect(Array.from(rgba)).toEqual([255, 255, 255, 255, 255, 255, 255, 255]);
  });

  it('composes two objects with distinct coordinates, crops and palette entries in one display set', () => {
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({
          width: 1920,
          height: 1080,
          state: 0x80,
          objects: [
            { objectId: 1, windowId: 1, x: 100, y: 200 },
            {
              objectId: 2,
              windowId: 2,
              x: 400,
              y: 600,
              crop: { x: 1, y: 0, w: 2, h: 2 },
            },
          ],
        }),
        500,
      ),
      segment(
        0x14,
        pdsPayload(0, [
          [0, 16, 128, 128, 0],
          [1, 235, 128, 128, 255], // white
          [2, 81, 240, 90, 255], // red-ish
          [3, 145, 54, 34, 255], // green-ish
          [4, 81, 90, 240, 255], // blue-ish
        ]),
        500,
      ),
      // Object 1: 2x2 rows [1, 2] / [2, 1].
      segment(0x15, odsSinglePayload(1, 2, 2, [1, 2, 0x00, 0x00, 2, 1, 0x00, 0x00]), 500),
      // Object 2: 3x2 rows [2, 3, 3] / [2, 4, 4]; cropped-out column x=0 uses palette 2 (red).
      segment(
        0x15,
        odsSinglePayload(
          2,
          3,
          2,
          [2, 0x00, 0x82, 3, 0x00, 0x00, 2, 0x00, 0x82, 4, 0x00, 0x00],
        ),
        500,
      ),
      segment(0x80, [], 500),
    ]);

    const track = decodePgsSup(sup);
    expect(track.warnings).toEqual([]);
    expect(track.displaySets).toHaveLength(1);
    const ds = track.displaySets[0]!;
    expect(ds.items).toHaveLength(2);

    const [first, second] = ds.items;
    expect(first).toMatchObject({
      objectId: 1,
      windowId: 1,
      x: 100,
      y: 200,
      width: 2,
      height: 2,
    });
    expect(first!.crop).toBeUndefined();
    expect(Array.from(first!.indices)).toEqual([1, 2, 2, 1]);
    expect(second).toMatchObject({
      objectId: 2,
      windowId: 2,
      x: 400,
      y: 600,
      width: 3,
      height: 2,
      crop: { x: 1, y: 0, w: 2, h: 2 },
    });
    expect(Array.from(second!.indices)).toEqual([2, 3, 3, 2, 4, 4]);

    expect(bytesToRgba(renderPgsItemToRgba(first!))).toEqual([
      [255, 255, 255, 255],
      [255, 24, 0, 255],
      [255, 24, 0, 255],
      [255, 255, 255, 255],
    ]);
    // Object 2 is cropped to x=1..2 of both rows: [3, 3] then [4, 4]; x=0 (red) must be skipped.
    expect(bytesToRgba(renderPgsItemToRgba(second!))).toEqual([
      [18, 210, 0, 255],
      [18, 210, 0, 255],
      [8, 72, 255, 255],
      [8, 72, 255, 255],
    ]);
  });

  it('decodes RLE transparent runs, long runs, colored runs and EOL markers from .sup', () => {
    const rle = [
      // Row 0: literal(1), short color(2x idx 2), long color(4x idx 3), short zero(5),
      // long zero(65) at cols 12..76, literal idx 4 at col 77, EOL
      0x01,
      0x00, 0x82, 0x02,
      0x00, 0xc0, 0x04, 0x03,
      0x00, 0x05,
      0x00, 0x40, 0x41,
      0x04,
      0x00, 0x00,
      // Row 1: short color(3x idx 2), short zero(5), literal(1), EOL
      0x00, 0x83, 0x02,
      0x00, 0x05,
      0x01,
      0x00, 0x00,
      // Row 2: long color(5x idx 3), literal(2), EOL
      0x00, 0xc0, 0x05, 0x03,
      0x02,
      0x00, 0x00,
    ];
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x80, objects: [{ objectId: 5, x: 0, y: 0 }] }),
        300,
      ),
      segment(
        0x14,
        pdsPayload(0, [
          [1, 235, 128, 128, 255],
          [2, 81, 240, 90, 255],
          [3, 145, 54, 34, 255],
          [4, 81, 90, 240, 255],
        ]),
        300,
      ),
      segment(0x15, odsSinglePayload(5, 78, 3, rle), 300),
      segment(0x80, [], 300),
    ]);

    const track = decodePgsSup(sup);
    expect(track.warnings).toEqual([]);
    const item = track.displaySets[0]!.items[0]!;
    expect(item).toMatchObject({ objectId: 5, x: 0, y: 0, width: 78, height: 3 });
    expect(item.indices).toHaveLength(78 * 3);

    const row0 = Array.from(item.indices.subarray(0, 78));
    expect(row0.slice(0, 12)).toEqual([1, 2, 2, 3, 3, 3, 3, 0, 0, 0, 0, 0]);
    expect(row0.filter((index) => index !== 0)).toHaveLength(8);
    expect(row0[76]).toBe(0);
    expect(row0[77]).toBe(4);

    const row1 = Array.from(item.indices.subarray(78, 156));
    expect(row1.slice(0, 9)).toEqual([2, 2, 2, 0, 0, 0, 0, 0, 1]);
    expect(row1.filter((index) => index !== 0)).toHaveLength(4);

    const row2 = Array.from(item.indices.subarray(156, 234));
    expect(row2.slice(0, 6)).toEqual([3, 3, 3, 3, 3, 2]);
    expect(row2.filter((index) => index !== 0)).toHaveLength(6);

    const pixels = bytesToRgba(renderPgsItemToRgba(item));
    expect(pixels[0]).toEqual([255, 255, 255, 255]);
    expect(pixels[1]).toEqual([255, 24, 0, 255]);
    expect(pixels[3]).toEqual([18, 210, 0, 255]);
    expect(pixels[7]).toEqual([0, 0, 0, 0]);
    // Literal color placed after the 65px transparent run lands at exact column 77.
    expect(pixels[77]).toEqual([8, 72, 255, 255]);
    expect(pixels[78]).toEqual([255, 24, 0, 255]);
    expect(pixels[161]).toEqual([255, 24, 0, 255]);
  });

  it('clears the previous subtitle with an empty display set at its end timestamp', () => {
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x80, objects: [{ objectId: 1, x: 10, y: 20 }] }),
        0,
      ),
      segment(0x14, pdsPayload(0, [[1, 235, 128, 128, 255]]), 0),
      segment(0x15, odsSinglePayload(1, 1, 1, [1]), 0),
      segment(0x80, [], 0),
      segment(
        0x16,
        pcsPayload({ width: 1920, height: 1080, state: 0x00, objects: [] }),
        2000,
      ),
      segment(0x80, [], 2000),
    ]);

    const track = decodePgsSup(sup);
    expect(track.warnings).toEqual([]);
    expect(track.displaySets).toHaveLength(2);
    expect(track.displaySets[0]!.ptsMs).toBe(0);
    expect(track.displaySets[0]!.endMs).toBe(2000);
    expect(track.displaySets[0]!.items).toHaveLength(1);
    expect(track.displaySets[1]).toMatchObject({
      ptsMs: 2000,
      endMs: null,
      videoWidth: 1920,
      videoHeight: 1080,
    });
    expect(track.displaySets[1]!.items).toEqual([]);
    expect(track.visibleCueCount).toBe(1);
    expect(track.durationMs).toBe(2000);
    expect(findActivePgsDisplaySet(track, 1999)?.ptsMs).toBe(0);
    expect(findActivePgsDisplaySet(track, 2000)).toBeNull();
    expect(findActivePgsDisplaySet(track, 2001)).toBeNull();
  });

  it('applies palette alpha transparency to rendered pixels', () => {
    const sup = buildSup([
      segment(
        0x16,
        pcsPayload({ width: 640, height: 360, state: 0x80, objects: [{ objectId: 1, x: 0, y: 0 }] }),
        0,
      ),
      segment(
        0x14,
        pdsPayload(0, [
          [1, 235, 128, 128, 0], // fully transparent
          [2, 235, 128, 128, 128], // semi-transparent
          [3, 235, 128, 128, 255], // opaque
        ]),
        0,
      ),
      segment(0x15, odsSinglePayload(1, 3, 1, [1, 2, 3]), 0),
      segment(0x80, [], 0),
    ]);

    const track = decodePgsSup(sup);
    expect(track.warnings).toEqual([]);
    const pixels = bytesToRgba(renderPgsItemToRgba(track.displaySets[0]!.items[0]!));
    expect(pixels).toEqual([
      [255, 255, 255, 0],
      [255, 255, 255, 128],
      [255, 255, 255, 255],
    ]);
  });

  it('warns on invalid magic, truncated segments and malformed PDS/ODS without throwing', () => {
    const recovered = decodePgsSup(
      new Uint8Array([
        0x00,
        0x01,
        ...segment(
          0x16,
          pcsPayload({ width: 640, height: 360, state: 0x80, objects: [] }),
          100,
        ),
        ...segment(0x80, [], 100),
      ]),
    );
    expect(recovered.warnings.some((warning) => warning.includes('Invalid segment magic'))).toBe(
      true,
    );
    expect(recovered.displaySets).toHaveLength(1);

    const truncatedHeader = decodePgsSup(new Uint8Array([0x50, 0x47, 0x00, 0x00]));
    expect(truncatedHeader.displaySets).toEqual([]);
    expect(truncatedHeader.warnings).toContain('Truncated segment header');

    const truncatedPayload = decodePgsSup(new Uint8Array(segment(0x14, [0, 0], 0).slice(0, 14)));
    expect(truncatedPayload.displaySets).toEqual([]);
    expect(
      truncatedPayload.warnings.some((warning) =>
        warning.includes('Truncated segment payload (type 0x14)'),
      ),
    ).toBe(true);

    const malformedBytes = buildSup([
      segment(0x14, [0], 0),
      segment(0x15, [1, 2], 0),
      segment(0x15, [0, 1, 0, 0x40], 0),
      segment(0x16, [0, 1, 2], 0),
      segment(0x99, [], 0),
      segment(0x80, [], 0),
    ]);
    expect(() => decodePgsSup(malformedBytes)).not.toThrow();
    const malformed = decodePgsSup(malformedBytes);
    expect(malformed.displaySets).toEqual([]);
    expect(malformed.warnings).toEqual(
      expect.arrayContaining([
        'PDS payload too short',
        'ODS payload too short',
        'ODS continuation without first packet for object 1',
        'Malformed PCS payload',
        'Unknown segment type 0x99',
        'END segment without preceding PCS',
      ]),
    );
  });
});
