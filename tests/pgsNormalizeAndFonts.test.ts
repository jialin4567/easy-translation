import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyFallbackFonts,
  extractAssFonts,
  normalizeStyleColors,
  renameAssFonts,
  sanitizeBaseName,
  validateAssContent,
} from '@/lib/pgs/normalize';
import { buildEngineFontDir, checkAssFonts, getPgsFontCatalog } from '@/lib/pgs/fonts';

interface NameRecordInput {
  nameId: number;
  text: string;
  platformId?: number;
  encodingId?: number;
  languageId?: number;
}

function utf16be(text: string): Buffer {
  const buffer = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i += 1) buffer.writeUInt16BE(text.charCodeAt(i), i * 2);
  return buffer;
}

function buildNameTable(records: NameRecordInput[]): Buffer {
  const encoded = records.map((record) => ({ record, bytes: utf16be(record.text) }));
  const stringOffset = 6 + encoded.length * 12;
  const table = Buffer.alloc(
    stringOffset + encoded.reduce((sum, item) => sum + item.bytes.length, 0),
  );
  table.writeUInt16BE(0, 0);
  table.writeUInt16BE(encoded.length, 2);
  table.writeUInt16BE(stringOffset, 4);

  let cursor = stringOffset;
  encoded.forEach(({ record, bytes }, index) => {
    const offset = 6 + index * 12;
    table.writeUInt16BE(record.platformId ?? 3, offset);
    table.writeUInt16BE(record.encodingId ?? 1, offset + 2);
    table.writeUInt16BE(record.languageId ?? 0x0409, offset + 4);
    table.writeUInt16BE(record.nameId, offset + 6);
    table.writeUInt16BE(bytes.length, offset + 8);
    table.writeUInt16BE(cursor - stringOffset, offset + 10);
    bytes.copy(table, cursor);
    cursor += bytes.length;
  });
  return table;
}

/** 构造只含 name 表的最小 sfnt，供字体家族解析测试使用。 */
function buildSfnt(records: NameRecordInput[]): Buffer {
  const nameTable = buildNameTable(records);
  const directoryOffset = 12;
  const tableOffset = directoryOffset + 16;
  const header = Buffer.alloc(tableOffset);
  header.write('\u0000\u0001\u0000\u0000', 0, 'latin1');
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(16, 6);
  header.write('name', directoryOffset, 'latin1');
  header.writeUInt32BE(tableOffset, directoryOffset + 8);
  header.writeUInt32BE(nameTable.length, directoryOffset + 12);
  return Buffer.concat([header, nameTable]);
}

/** 模拟单字重字体：nameID 16 是家族名，nameID 1 带上了字重。 */
function singleWeightFont(family: string, weight: string): Buffer {
  return buildSfnt([
    { nameId: 1, text: `${family} ${weight}` },
    { nameId: 4, text: `${family} ${weight}` },
    { nameId: 16, text: family },
  ]);
}

const SAMPLE_ASS = `\uFEFF[Script Info]
Title: sample
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Noto Sans CJK SC,52,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,60,60,60,1
Style: Vertical,@Noto Sans CJK SC,52,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,60,60,60,1
Style: Sign,Missing Font,40,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,60,60,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\fnMissing Font}hello
Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,0,,{\\fnArial}world
Dialogue: 0,0:00:03.00,0:00:04.00,Vertical,,0,0,0,,plain
`;

describe('ASS 校验与规范化', () => {
  it('接受带 BOM 的 ASS 并统一为 LF', () => {
    const withCrlf = `\uFEFF[Script Info]\r\nTitle: x\r\n\r\n[Events]\r\n`;
    const result = validateAssContent(withCrlf, 1024 * 1024);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text.startsWith('[Script Info]')).toBe(true);
      expect(result.text).not.toContain('\r');
    }
  });

  it('缺少 [Script Info] 或 [Events] 时报 INVALID_ASS', () => {
    expect(validateAssContent('[Events]\n', 1024)).toMatchObject({
      ok: false,
      code: 'INVALID_ASS',
    });
    expect(validateAssContent('[Script Info]\n', 1024)).toMatchObject({
      ok: false,
      code: 'INVALID_ASS',
    });
  });

  it('非字符串与空内容被拒绝', () => {
    expect(validateAssContent(undefined, 1024)).toMatchObject({ ok: false, code: 'INVALID_BODY' });
    expect(validateAssContent('   ', 1024)).toMatchObject({ ok: false, code: 'EMPTY_ASS' });
  });

  it('超出体积上限时返回 ASS_TOO_LARGE', () => {
    const text = `[Script Info]\n${'#'.repeat(200)}\n[Events]\n`;
    expect(validateAssContent(text, 64)).toMatchObject({ ok: false, code: 'ASS_TOO_LARGE' });
  });

  it('清理文件名中的路径与非法字符', () => {
    expect(sanitizeBaseName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeBaseName('EP01.ass')).toBe('EP01');
    expect(sanitizeBaseName('a/b:c*?.ass')).toBe('bc');
    expect(sanitizeBaseName('')).toBe('subtitle');
  });
});

describe('字体名提取', () => {
  it('同时覆盖样式列与行内 \\fn，并区分竖排', () => {
    const fonts = extractAssFonts(SAMPLE_ASS);
    const byKey = new Map(fonts.map((item) => [`${item.isVertical}:${item.normalizedName}`, item]));

    expect(byKey.get('false:Noto Sans CJK SC')?.usages.styles).toEqual(['Default']);
    expect(byKey.get('true:Noto Sans CJK SC')?.usages.styles).toEqual(['Vertical']);
    expect(byKey.get('false:Missing Font')).toMatchObject({
      name: 'Missing Font',
      usages: { styles: ['Sign'], inlineCount: 1 },
    });
    expect(byKey.get('false:Arial')).toMatchObject({
      name: 'Arial',
      usages: { styles: [], inlineCount: 1 },
    });
  });

  it('同名样式多次引用只累计一次 style、inline 逐次计数', () => {
    const ass = `[Script Info]\n[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,Target Font,40
Style: B,Target Font,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,{\\fnTarget Font}x
Dialogue: 0,0:00:01.00,0:00:02.00,B,,0,0,0,,{\\fnTarget Font}y
`;
    const [entry] = extractAssFonts(ass);
    expect(entry.usages.styles).toEqual(['A', 'B']);
    expect(entry.usages.inlineCount).toBe(2);
  });
});

describe('临时回退字体替换', () => {
  it('只替换缺失字体，保留竖排 @ 前缀，不动其他字体与正文', () => {
    const fonts = extractAssFonts(SAMPLE_ASS);
    const missing = fonts.filter(
      (item) => item.normalizedName === 'Missing Font' || item.isVertical,
    );

    const patched = applyFallbackFonts(SAMPLE_ASS, missing, 'Fallback Sans');

    expect(patched).toContain('Style: Sign,Fallback Sans,40,');
    expect(patched).toContain('Style: Vertical,@Fallback Sans,52,');
    expect(patched).toContain('{\\fnFallback Sans}hello');
    // 未命中字体与正文必须原样保留。
    expect(patched).toContain('{\\fnArial}world');
    expect(patched).toContain('Style: Default,Noto Sans CJK SC,52,');
  });

  it('不修改入参字符串', () => {
    const fonts = extractAssFonts(SAMPLE_ASS);
    const before = SAMPLE_ASS;
    applyFallbackFonts(SAMPLE_ASS, fonts, 'X');
    expect(SAMPLE_ASS).toBe(before);
  });

  it('不把作为前缀的短字体名误伤长字体名', () => {
    const ass = `[Script Info]\n[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,Arial,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,{\\fnArial Black}keep
Dialogue: 0,0:00:01.00,0:00:02.00,A,,0,0,0,,{\\fnArial}swap
`;
    const fonts = extractAssFonts(ass);
    const onlyArial = fonts.filter((item) => item.name === 'Arial');
    const patched = applyFallbackFonts(ass, onlyArial, 'FB');
    expect(patched).toContain('{\\fnArial Black}keep');
    expect(patched).toContain('{\\fnFB}swap');
  });
});

describe('字体池与引擎字体目录', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pgs-fonts-'));
    const builtin = path.join(root, 'builtin');
    const custom = path.join(root, 'custom');
    await fs.mkdir(builtin, { recursive: true });
    await fs.mkdir(custom, { recursive: true });
    // 只关心文件名回退路径：内容不是合法 sfnt 时 listServerFonts 会退回文件名。
    await fs.writeFile(path.join(builtin, 'TestFont-Regular.ttf'), Buffer.alloc(64, 1));
    await fs.writeFile(path.join(builtin, 'notes.txt'), 'ignore me');
    await fs.writeFile(path.join(custom, 'Other.otf'), Buffer.alloc(64, 2));
    vi.stubEnv('BUILTIN_FONTS_DIR', builtin);
    vi.stubEnv('CUSTOM_FONTS_DIR', custom);
    vi.stubEnv('PGS_FONT_DIR', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('合并内置与自定义目录并给出计数', async () => {
    const catalog = await getPgsFontCatalog();
    expect(catalog.counts).toEqual({ builtinCount: 1, customCount: 1, totalCount: 2 });
    expect(catalog.families.map((item) => item.source).sort()).toEqual(['builtin', 'custom']);
    expect(catalog.files).toHaveLength(2);
  });

  it('把字体池聚合到临时目录且只收录字体文件', async () => {
    const catalog = await getPgsFontCatalog();
    const target = path.join(root, 'engine-fonts');
    const result = await buildEngineFontDir(catalog, target);

    expect(result.dir).toBe(target);
    const entries = await fs.readdir(target);
    expect(entries.sort()).toEqual(['Other.otf', 'TestFont-Regular.ttf']);
    expect(entries).not.toContain('notes.txt');
    expect(result.linked + result.copied).toBe(2);
  });

  it('字体预检区分命中与缺失', async () => {
    const ass = `[Script Info]\n[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,TestFont,40
Style: B,Ghost Font,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi
`;
    const result = await checkAssFonts(extractAssFonts(ass));
    expect(result.matched.map((item) => item.normalizedName)).toEqual(['TestFont']);
    expect(result.missing.map((item) => item.normalizedName)).toEqual(['Ghost Font']);
    // 命中项必须带来源，供前端标注「内置 / 自定义 / 系统」。
    expect(result.matched[0].source).toBe('builtin');
    expect(result.availableFonts.length).toBeGreaterThan(0);
  });
});

describe('ASS 解析健壮性（V4 Styles / 缺失 Format / 覆写块边界）', () => {
  it('兼容 [V4 Styles]（SSA）写法', () => {
    const ass = `[Script Info]
ScriptType: v4.00

[V4 Styles]
Format: Name, Fontname, Fontsize, PrimaryColour
Style: SsaStyle,SSA Font,40,&H00FFFFFF

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,SsaStyle,,0,0,0,,hi
`;
    const fonts = extractAssFonts(ass);
    expect(fonts.map((item) => item.normalizedName)).toEqual(['SSA Font']);
    expect(fonts[0].usages.styles).toEqual(['SsaStyle']);

    const patched = applyFallbackFonts(ass, fonts, 'FB');
    expect(patched).toContain('Style: SsaStyle,FB,40,&H00FFFFFF');
  });

  it('样式区缺少 Format 行时只取第二列作为 Fontname', () => {
    const ass = `[Script Info]
[V4+ Styles]
Style: A,Arial,40,Extra,More Fields
[Events]
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi
`;
    const fonts = extractAssFonts(ass);
    expect(fonts).toHaveLength(1);
    expect(fonts[0].normalizedName).toBe('Arial');

    const patched = applyFallbackFonts(ass, fonts, 'FB');
    expect(patched).toContain('Style: A,FB,40,Extra,More Fields');
  });

  it('只解析 Dialogue 覆写块内的 \\fn，忽略 Script Info / 注释 / 正文', () => {
    const ass = `[Script Info]
Title: {\\fn GhostScript}info

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Real Font,40

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn GhostComment}x
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn GhostInline}text \\fn GhostPlain
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,plain \\fn GhostPlain2
`;
    const names = extractAssFonts(ass).map((item) => item.normalizedName);
    expect(names).toEqual(expect.arrayContaining(['Real Font', 'GhostInline']));
    expect(names).not.toContain('GhostScript');
    expect(names).not.toContain('GhostComment');
    expect(names).not.toContain('GhostPlain');
    expect(names).not.toContain('GhostPlain2');
  });

  it('支持 {\\fn Name } 带空白的写法，且不触碰块外正文', () => {
    const ass = `[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Real Font,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn Arial }hello \\fn Arial
`;
    const fonts = extractAssFonts(ass);
    expect(fonts.map((item) => item.normalizedName)).toContain('Arial');

    const arial = fonts.filter((item) => item.normalizedName === 'Arial');
    const patched = applyFallbackFonts(ass, arial, 'FB');
    expect(patched).toContain('{\\fnFB}hello');
    // 块外的 `\fn Arial` 属于普通正文，必须原样保留。
    expect(patched).toContain('hello \\fn Arial');
  });

  it('单遍替换：不会把替换结果再当成下一个缺失字体二次替换', () => {
    const ass = `[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fnArial}hi
`;
    const missing = [
      { name: 'Arial', normalizedName: 'Arial', isVertical: false, usages: { styles: ['Default'], inlineCount: 1 } },
      { name: '@X', normalizedName: 'X', isVertical: true, usages: { styles: [], inlineCount: 0 } },
    ];
    const patched = applyFallbackFonts(ass, missing, 'X');
    expect(patched).toContain('{\\fnX}hi');
    expect(patched).not.toContain('@X');
  });
});

describe('PGS 字体池只收录引擎可读文件', () => {
  let root: string;
  let builtin: string;
  let custom: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pgs-fontpool-'));
    builtin = path.join(root, 'builtin');
    custom = path.join(root, 'custom');
    await fs.mkdir(builtin, { recursive: true });
    await fs.mkdir(custom, { recursive: true });
    vi.stubEnv('BUILTIN_FONTS_DIR', builtin);
    vi.stubEnv('CUSTOM_FONTS_DIR', custom);
    vi.stubEnv('PGS_FONT_DIR', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('排除 .woff / .woff2，避免预检假命中', async () => {
    await fs.writeFile(path.join(builtin, 'Real.ttf'), Buffer.alloc(64, 1));
    await fs.writeFile(path.join(builtin, 'WebOnly.woff2'), Buffer.alloc(64, 2));
    await fs.writeFile(path.join(builtin, 'WebOnly.woff'), Buffer.alloc(64, 3));

    const catalog = await getPgsFontCatalog();
    expect(catalog.families.map((item) => item.family)).toEqual(['Real']);
    expect(catalog.counts).toEqual({ builtinCount: 1, customCount: 0, totalCount: 1 });

    const ass = `[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,WebOnly,40
[Events]
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi
`;
    const check = await checkAssFonts(extractAssFonts(ass));
    expect(check.matched).toHaveLength(0);
    expect(check.missing.map((item) => item.normalizedName)).toEqual(['WebOnly']);
  });

  it('同家族的全部字重都保留在字体池并链接进引擎目录', async () => {
    for (const name of ['Family-Regular.ttf', 'Family-Bold.ttf', 'Family-Italic.ttf']) {
      await fs.writeFile(path.join(builtin, name), Buffer.alloc(64, 1));
    }

    const catalog = await getPgsFontCatalog();
    expect(catalog.files).toHaveLength(3);
    expect(new Set(catalog.files.map((item) => item.family))).toEqual(new Set(['Family']));
    expect(catalog.families).toEqual([{ family: 'Family', source: 'builtin' }]);

    const target = path.join(root, 'engine-fonts');
    const result = await buildEngineFontDir(catalog, target);
    const entries = await fs.readdir(target);
    expect(entries.sort()).toEqual(['Family-Bold.ttf', 'Family-Italic.ttf', 'Family-Regular.ttf']);
    expect(result.linked + result.copied).toBe(3);
  });

  it('同名文件以自定义字体为准，不被内置覆盖', async () => {
    await fs.writeFile(path.join(builtin, 'Shared.ttf'), Buffer.alloc(64, 1));
    await fs.writeFile(path.join(custom, 'Shared.ttf'), Buffer.alloc(64, 2));

    const catalog = await getPgsFontCatalog();
    expect(catalog.files).toHaveLength(1);
    expect(catalog.files[0]).toMatchObject({ source: 'custom' });
    expect(catalog.families).toEqual([{ family: 'Shared', source: 'custom' }]);
    expect(catalog.counts).toEqual({ builtinCount: 0, customCount: 1, totalCount: 1 });
  });
});

describe('引擎字体名改写（单字重字体）', () => {
  const ass = `[Script Info]
Title: {\\fn Fancy Family}info

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Fancy Family,40
Style: Vertical,@Fancy Family,40
Style: Other,Keep Font,40

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fnFancy Family}comment
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn Fancy Family}hi \\fn Fancy Family
`;

  it('重写样式与覆写块，保留竖排 @ 前缀且不碰正文', () => {
    const patched = renameAssFonts(ass, [{ from: 'Fancy Family', to: 'Fancy Family Medium' }]);
    expect(patched).toContain('Style: Default,Fancy Family Medium,40');
    expect(patched).toContain('Style: Vertical,@Fancy Family Medium,40');
    expect(patched).toContain('Style: Other,Keep Font,40');
    // 块内 \fn 替换，块外的同名文本保持原样。
    expect(patched).toContain('{\\fnFancy Family Medium}hi \\fn Fancy Family');
    // Comment 行与 Script Info 不属于渲染范围。
    expect(patched).not.toContain('{\\fnFancy Family Medium}comment');
    expect(patched).toContain('Title: {\\fn Fancy Family}info');
  });

  it('没有命中映射时原样返回', () => {
    expect(renameAssFonts(ass, [])).toBe(ass);
    expect(renameAssFonts(ass, [{ from: 'Ghost', to: 'X' }])).toBe(ass);
  });
});

describe('单字重字体的引擎家族名映射', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pgs-fontalias-'));
    const builtin = path.join(root, 'builtin');
    const custom = path.join(root, 'custom');
    await fs.mkdir(builtin, { recursive: true });
    await fs.mkdir(custom, { recursive: true });
    await fs.writeFile(
      path.join(builtin, 'FancyFamily-Medium.ttf'),
      singleWeightFont('Fancy Family', 'Medium'),
    );
    vi.stubEnv('BUILTIN_FONTS_DIR', builtin);
    vi.stubEnv('CUSTOM_FONTS_DIR', custom);
    vi.stubEnv('PGS_FONT_DIR', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('暴露 engineRenames，并让预检同时接受家族名与完整名', async () => {
    const catalog = await getPgsFontCatalog();
    expect(catalog.engineRenames).toEqual([
      { from: 'Fancy Family', to: 'Fancy Family Medium' },
    ]);

    const source = `[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,Fancy Family,40
Style: B,Fancy Family Medium,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi
`;
    const result = await checkAssFonts(extractAssFonts(source));
    expect(result.missing).toEqual([]);
    expect(result.matched.map((item) => item.normalizedName).sort()).toEqual([
      'Fancy Family',
      'Fancy Family Medium',
    ]);
    expect(result.matched.every((item) => item.source === 'builtin')).toBe(true);
  });
});


describe('Style 颜色尾 & 清理（SSA 兼容）', () => {
  it('只清理样式区 Style 行的颜色列，保留行内 \\c 的尾 &', () => {
    const source = `[Script Info]
Title: &H00FFFFFF&

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour
Style: Default,Arial,20,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H80000000&

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\c&H0000FF&}hi
`;
    const cleaned = normalizeStyleColors(source);
    expect(cleaned).toContain(
      'Style: Default,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000',
    );
    expect(cleaned).not.toMatch(/Style: [^\n]*&H[0-9A-F]{8}&/);
    // 行内颜色与 Script Info 不在清理范围。
    expect(cleaned).toContain('Title: &H00FFFFFF&');
    expect(cleaned).toContain('{\\c&H0000FF&}hi');
    expect(normalizeStyleColors(cleaned)).toBe(cleaned);
  });

  it('无样式区时原样返回（仅去 BOM / 统一换行）', () => {
    const source = '\uFEFF[Script Info]\r\nTitle: x\r\n';
    expect(normalizeStyleColors(source)).toBe('[Script Info]\nTitle: x\n');
  });

  it('兼容小写 &h 与短色值，且不误伤 Style Name 等非颜色列', () => {
    const source = `[Script Info]
Title: &H00FFFFFF&

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour
Style: &HABCD&,Arial,20,&h0&,&h00ffffff&,&H80000000&,&H12345678&

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\c&H0000FF&}hi
`;
    const cleaned = normalizeStyleColors(source);
    expect(cleaned).toContain(
      'Style: &HABCD&,Arial,20,&h0,&h00ffffff,&H80000000,&H12345678',
    );
    // 非颜色列（Style Name）与行内覆写标签保持原样。
    expect(cleaned).toContain('Style: &HABCD&');
    expect(cleaned).toContain('{\\c&H0000FF&}hi');
  });
});

describe('真实内置字体池 fonts-builtin', () => {
  it('Noto Sans SC 自动生成引擎家族名重命名，预检接受两种写法', async () => {
    const builtinDir = path.resolve(process.cwd(), 'fonts-builtin');
    const present = await fs
      .stat(builtinDir)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    if (!present) return;

    const customDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pgs-custom-empty-'));
    vi.stubEnv('BUILTIN_FONTS_DIR', builtinDir);
    vi.stubEnv('CUSTOM_FONTS_DIR', customDir);
    vi.stubEnv('PGS_FONT_DIR', '');
    try {
      const catalog = await getPgsFontCatalog();
      expect(catalog.counts.builtinCount).toBe(5);
      expect(catalog.families.map((item) => item.family)).toEqual(
        expect.arrayContaining([
          'Noto Sans SC',
          'Noto Sans JP',
          'Pretendard',
          'Roboto',
          'Roboto Condensed',
        ]),
      );
      expect(catalog.engineRenames).toContainEqual({
        from: 'Noto Sans SC',
        to: 'Noto Sans SC Medium',
      });

      const usages = extractAssFonts(`[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,Noto Sans SC,40
Style: B,Noto Sans SC Medium,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi
`);
      const result = await checkAssFonts(usages);
      expect(result.missing).toEqual([]);
      expect(result.matched.every((item) => item.source === 'builtin')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(customDir, { recursive: true, force: true });
    }
  });
});
