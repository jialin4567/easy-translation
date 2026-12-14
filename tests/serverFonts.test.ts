import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  FontFileError,
  MAX_FONT_BYTES,
  inferLangGroup,
  listServerFonts,
  parseFontFamilyFromSfnt,
  resolveSafeFontFile,
} from '@/lib/serverFonts';
import { GET as getFontCatalog } from '@/app/api/fonts/route';
import { GET as getFontFile } from '@/app/api/fonts/file/route';
import {
  ensureServerFontLoaded,
  formatCssFontFamily,
  getCachedServerFonts,
  isServerFontLoaded,
  refreshServerFonts,
} from '@/modules/ass-converter/fontLoader';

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
  const encoded = records.map((record) => ({
    record,
    bytes: utf16be(record.text),
  }));
  const stringOffset = 6 + encoded.length * 12;
  const table = Buffer.alloc(stringOffset + encoded.reduce((sum, item) => sum + item.bytes.length, 0));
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

function buildSfnt(records: NameRecordInput[], tag = '\u0000\u0001\u0000\u0000'): Buffer {
  const nameTable = buildNameTable(records);
  const directoryOffset = 12;
  const tableOffset = directoryOffset + 16;
  const header = Buffer.alloc(tableOffset);
  header.write(tag, 0, 'latin1');
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(16, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  header.write('name', directoryOffset, 'latin1');
  header.writeUInt32BE(0, directoryOffset + 4);
  header.writeUInt32BE(tableOffset, directoryOffset + 8);
  header.writeUInt32BE(nameTable.length, directoryOffset + 12);
  return Buffer.concat([header, nameTable]);
}

function fontWithFamily(family: string, fullName = family, tag?: string): Buffer {
  return buildSfnt(
    [
      { nameId: 1, text: `${family} Legacy` },
      { nameId: 4, text: fullName },
      { nameId: 16, text: family, platformId: 1, encodingId: 0 },
      { nameId: 16, text: family, platformId: 3, encodingId: 1 },
    ],
    tag,
  );
}

describe('OpenType name table parser', () => {
  it('prefers nameID 16 on Windows Unicode over nameID 1/4 and Mac records', () => {
    const family = parseFontFamilyFromSfnt(fontWithFamily('Typographic Family'));
    expect(family).toBe('Typographic Family');
  });

  it('supports OTTO (CFF/OTF) fonts', () => {
    const family = parseFontFamilyFromSfnt(fontWithFamily('Cff Family', 'Cff Full', 'OTTO'));
    expect(family).toBe('Cff Family');
  });

  it('returns null for TTC collections and malformed buffers', () => {
    const ttc = Buffer.alloc(24);
    ttc.write('ttcf', 0, 'latin1');
    expect(parseFontFamilyFromSfnt(ttc)).toBeNull();
    expect(parseFontFamilyFromSfnt(Buffer.from('not-a-font'))).toBeNull();
    expect(parseFontFamilyFromSfnt(Buffer.alloc(0))).toBeNull();
  });

  it('falls back to nameID 1 when nameID 16 is absent', () => {
    const family = parseFontFamilyFromSfnt(
      buildSfnt([
        { nameId: 1, text: 'Legacy Family' },
        { nameId: 4, text: 'Legacy Family Full' },
      ]),
    );
    expect(family).toBe('Legacy Family');
  });

  it('prefers en-US (0x0409) over zh-TW / zh-CN localised family names', () => {
    const family = parseFontFamilyFromSfnt(
      buildSfnt([
        { nameId: 16, text: '本地化家族名', languageId: 0x0404 },
        { nameId: 16, text: '简体家族名', languageId: 0x0804 },
        { nameId: 16, text: 'Canonical Family', languageId: 0x0409 },
      ]),
    );
    expect(family).toBe('Canonical Family');
  });

  it('prefers zh-CN (0x0804) when en-US is unavailable', () => {
    const family = parseFontFamilyFromSfnt(
      buildSfnt([
        { nameId: 16, text: '本地化家族名', languageId: 0x0404 },
        { nameId: 16, text: '简体家族名', languageId: 0x0804 },
      ]),
    );
    expect(family).toBe('简体家族名');
  });
});

describe('server font scanning', () => {
  let root: string;
  let builtinDir: string;
  let customDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'server-fonts-'));
    builtinDir = path.join(root, 'builtin');
    customDir = path.join(root, 'custom');
    await fs.mkdir(builtinDir, { recursive: true });
    await fs.mkdir(customDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('merges builtin and custom dirs with custom winning same-family conflicts', async () => {
    await fs.writeFile(path.join(builtinDir, 'Alpha.ttf'), fontWithFamily('Shared Family'));
    await fs.writeFile(path.join(builtinDir, 'Beta.otf'), Buffer.from('not-a-real-font'));
    await fs.writeFile(path.join(builtinDir, '.hidden.ttf'), fontWithFamily('Hidden'));
    await fs.writeFile(path.join(builtinDir, 'notes.txt'), 'ignore me');
    await fs.mkdir(path.join(builtinDir, 'nested'));
    await fs.writeFile(path.join(builtinDir, 'nested', 'Nested.ttf'), fontWithFamily('Nested'));

    await fs.writeFile(path.join(customDir, 'Alpha.ttf'), fontWithFamily('Shared Family'));
    await fs.writeFile(path.join(customDir, 'Gamma.woff2'), Buffer.from('fake-woff2'));
    await fs.writeFile(
      path.join(customDir, 'manifest.json'),
      JSON.stringify({
        'Gamma.woff2': { label: '伽马字幕体', langGroup: 'zh' },
      }),
    );

    const catalog = await listServerFonts({ builtinDir, customDir });
    expect(catalog.dirs).toEqual({ builtinCount: 2, customCount: 2 });

    const shared = catalog.fonts.filter((font) => font.family === 'Shared Family');
    expect(shared).toHaveLength(1);
    expect(shared[0].source).toBe('custom');

    const gamma = catalog.fonts.find((font) => font.file === 'Gamma.woff2');
    expect(gamma).toMatchObject({
      source: 'custom',
      family: 'Gamma',
      label: '伽马字幕体',
      langGroup: 'zh',
      format: 'woff2',
    });

    const beta = catalog.fonts.find((font) => font.file === 'Beta.otf');
    expect(beta).toMatchObject({ family: 'Beta', langGroup: 'other', format: 'otf' });
    expect(catalog.fonts.some((font) => font.file === '.hidden.ttf')).toBe(false);
    expect(catalog.fonts.some((font) => font.file === 'nested')).toBe(false);
  });

  it('infers Chinese groups from family/file keywords and supports manifest arrays', async () => {
    await fs.writeFile(
      path.join(builtinDir, 'SourceHanSansCN-Regular.otf'),
      Buffer.from('invalid-font'),
    );
    await fs.writeFile(
      path.join(customDir, 'custom-font.ttf'),
      fontWithFamily('Custom Display'),
    );
    await fs.writeFile(
      path.join(customDir, 'manifest.json'),
      JSON.stringify([
        { file: 'custom-font.ttf', label: '自定义展示体', langGroup: 'other' },
      ]),
    );

    const catalog = await listServerFonts({ builtinDir, customDir });
    const sourceHan = catalog.fonts.find((font) => font.file === 'SourceHanSansCN-Regular.otf');
    expect(sourceHan?.family).toBe('SourceHanSansCN');
    expect(sourceHan?.langGroup).toBe('zh');

    const custom = catalog.fonts.find((font) => font.file === 'custom-font.ttf');
    expect(custom).toMatchObject({ family: 'Custom Display', label: '自定义展示体' });
    expect(custom?.langGroup).toBe('other');
  });

  it('handles empty and missing directories without throwing', async () => {
    const empty = await listServerFonts({
      builtinDir: path.join(root, 'missing-builtin'),
      customDir: path.join(root, 'missing-custom'),
    });
    expect(empty.fonts).toEqual([]);
    expect(empty.dirs).toEqual({ builtinCount: 0, customCount: 0 });
  });

  it('infers zh for common CJK naming hints', () => {
    expect(inferLangGroup('Noto Sans SC')).toBe('zh');
    expect(inferLangGroup('WenQuanYi Zen Hei')).toBe('zh');
    expect(inferLangGroup('Something', '黑体.ttf')).toBe('zh');
    expect(inferLangGroup('Arial')).toBe('other');
  });

  it('deterministically prefers Regular over Bold for the same family', async () => {
    await fs.writeFile(path.join(customDir, 'Weight-Bold.ttf'), fontWithFamily('Weight Family'));
    await fs.writeFile(
      path.join(customDir, 'Weight-Regular.ttf'),
      fontWithFamily('Weight Family'),
    );

    const catalog = await listServerFonts({ builtinDir, customDir });
    const weight = catalog.fonts.filter((font) => font.family === 'Weight Family');
    expect(weight).toHaveLength(1);
    expect(weight[0].file).toBe('Weight-Regular.ttf');
  });

  it('adds an mtime+size fingerprint to builtin and custom font URLs', async () => {
    await fs.writeFile(path.join(builtinDir, 'Fingerprint.ttf'), fontWithFamily('Fingerprint'));
    await fs.writeFile(path.join(customDir, 'FingerprintCustom.ttf'), fontWithFamily('Fingerprint Custom'));

    const catalog = await listServerFonts({ builtinDir, customDir });
    const builtin = catalog.fonts.find((font) => font.file === 'Fingerprint.ttf');
    const custom = catalog.fonts.find((font) => font.file === 'FingerprintCustom.ttf');
    expect(builtin?.url).toMatch(/[?&]v=\d+-\d+/);
    expect(custom?.url).toMatch(/[?&]v=\d+-\d+/);
  });
});

describe('resolveSafeFontFile', () => {
  let root: string;
  let builtinDir: string;
  let customDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'server-font-path-'));
    builtinDir = path.join(root, 'builtin');
    customDir = path.join(root, 'custom');
    await fs.mkdir(builtinDir, { recursive: true });
    await fs.mkdir(customDir, { recursive: true });
    await fs.writeFile(path.join(builtinDir, 'Builtin.ttf'), fontWithFamily('Builtin'));
    await fs.writeFile(path.join(customDir, 'Custom.otf'), fontWithFamily('Custom', 'Custom', 'OTTO'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('resolves allowed files inside each source dir', async () => {
    const custom = await resolveSafeFontFile('custom', 'Custom.otf', { builtinDir, customDir });
    expect(custom.format).toBe('otf');
    expect(custom.contentType).toBe('font/otf');
    expect(custom.source).toBe('custom');

    const builtin = await resolveSafeFontFile('builtin', 'Builtin.ttf', { builtinDir, customDir });
    expect(builtin.contentType).toBe('font/ttf');
  });

  it.each([
    ['system', 'Builtin.ttf'],
    ['custom', '../Builtin.ttf'],
    ['custom', '/etc/passwd'],
    ['custom', 'nested/evil.ttf'],
    ['custom', 'evil.exe'],
    ['custom', 'evil\u0000.ttf'],
    ['custom', '.hidden.ttf'],
    ['custom', ''],
  ])('rejects source=%s file=%s', async (source, file) => {
    await expect(resolveSafeFontFile(source, file, { builtinDir, customDir })).rejects.toBeInstanceOf(
      FontFileError,
    );
  });

  it('rejects symlinks that escape the base directory', async () => {
    const outside = path.join(root, 'outside.ttf');
    await fs.writeFile(outside, fontWithFamily('Outside'));
    await fs.symlink(outside, path.join(customDir, 'link.ttf'));

    await expect(
      resolveSafeFontFile('custom', 'link.ttf', { builtinDir, customDir }),
    ).rejects.toMatchObject({ status: 403, code: 'FONT_OUTSIDE_DIR' });
  });

  it('returns 404 for missing files and missing dirs', async () => {
    await expect(
      resolveSafeFontFile('custom', 'Missing.ttf', { builtinDir, customDir }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      resolveSafeFontFile('custom', 'Custom.otf', {
        builtinDir,
        customDir: path.join(root, 'no-custom-dir'),
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('font API routes', () => {
  let root: string;
  let builtinDir: string;
  let customDir: string;
  const originalBuiltin = process.env.BUILTIN_FONTS_DIR;
  const originalCustom = process.env.CUSTOM_FONTS_DIR;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'font-api-'));
    builtinDir = path.join(root, 'builtin');
    customDir = path.join(root, 'custom');
    await fs.mkdir(builtinDir, { recursive: true });
    await fs.mkdir(customDir, { recursive: true });
    await fs.writeFile(path.join(builtinDir, 'Builtin.ttf'), fontWithFamily('Builtin'));
    await fs.writeFile(path.join(customDir, 'Custom.ttf'), fontWithFamily('Custom'));
    process.env.BUILTIN_FONTS_DIR = builtinDir;
    process.env.CUSTOM_FONTS_DIR = customDir;
  });

  afterEach(async () => {
    if (originalBuiltin === undefined) delete process.env.BUILTIN_FONTS_DIR;
    else process.env.BUILTIN_FONTS_DIR = originalBuiltin;
    if (originalCustom === undefined) delete process.env.CUSTOM_FONTS_DIR;
    else process.env.CUSTOM_FONTS_DIR = originalCustom;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('GET /api/fonts returns a no-store catalog with counts', async () => {
    const response = await getFontCatalog();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as {
      fonts: Array<{ family: string; source: string }>;
      dirs: { builtinCount: number; customCount: number };
    };
    expect(body.dirs).toEqual({ builtinCount: 1, customCount: 1 });
    expect(body.fonts.map((font) => font.family).sort()).toEqual(['Builtin', 'Custom']);
  });

  it('GET /api/fonts/file serves builtin fonts with immutable caching and ETag', async () => {
    const response = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=builtin&file=Builtin.ttf'),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('font/ttf');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toContain('immutable');
    const etag = response.headers.get('etag');
    expect(etag).toBeTruthy();
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const notModified = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=builtin&file=Builtin.ttf', {
        headers: { 'if-none-match': etag ?? '' },
      }),
    );
    expect(notModified.status).toBe(304);
  });

  it('GET /api/fonts/file serves custom fonts with no-cache revalidation', async () => {
    const response = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=custom&file=Custom.ttf'),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('font/ttf');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('etag')).toBeTruthy();
  });

  it('returns 400 for invalid params and 404 for missing files', async () => {
    const invalidSource = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=system&file=Builtin.ttf'),
    );
    expect(invalidSource.status).toBe(400);

    const traversal = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=custom&file=..%2FBuiltin.ttf'),
    );
    expect(traversal.status).toBe(400);

    const missing = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=custom&file=Missing.ttf'),
    );
    expect(missing.status).toBe(404);
  });

  it('returns 413 for fonts larger than 50MB without reading them into memory', async () => {
    const hugePath = path.join(customDir, 'Huge.ttf');
    await fs.writeFile(hugePath, Buffer.alloc(0));
    await fs.truncate(hugePath, MAX_FONT_BYTES + 1);

    const response = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=custom&file=Huge.ttf'),
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'FONT_TOO_LARGE' },
    });
  });

  it('returns 400 for zero-byte font files', async () => {
    await fs.writeFile(path.join(customDir, 'Empty.ttf'), Buffer.alloc(0));

    const response = await getFontFile(
      new NextRequest('http://localhost/api/fonts/file?source=custom&file=Empty.ttf'),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'FONT_EMPTY' },
    });
  });
});

describe('fontLoader concurrency & FontFace lifecycle', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('drops stale catalog responses when refreshes overlap', async () => {
    let resolveOlder: (value: Response) => void = () => undefined;
    let resolveNewer: (value: Response) => void = () => undefined;
    const older = new Promise<Response>((resolve) => {
      resolveOlder = resolve;
    });
    const newer = new Promise<Response>((resolve) => {
      resolveNewer = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(older)
      .mockReturnValueOnce(newer);
    vi.stubGlobal('fetch', fetchMock);

    const catalog = (family: string): Response =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          fonts: [{ source: 'custom', file: `${family}.ttf`, family, url: `/${family}.ttf` }],
          dirs: { builtinCount: 0, customCount: 1 },
        }),
      }) as Response;

    const olderPromise = refreshServerFonts();
    const newerPromise = refreshServerFonts();

    resolveNewer(catalog('Newer Family'));
    await newerPromise;
    resolveOlder(catalog('Older Family'));
    const stale = await olderPromise;

    expect(stale.fonts.map((font) => font.family)).toEqual(['Newer Family']);
    expect(getCachedServerFonts()?.fonts.map((font) => font.family)).toEqual(['Newer Family']);
  });

  it('unregisters the old same-family FontFace and keeps the family name intact', async () => {
    const added: Array<{
      family: string;
      source: string;
      descriptors?: { weight?: string; style?: string };
    }> = [];
    const deleted: Array<{ family: string; source: string }> = [];

    class MockFontFace {
      family: string;
      source: string;

      constructor(
        family: string,
        source: string,
        descriptors?: { weight?: string; style?: string },
      ) {
        this.family = family;
        this.source = source;
        this.descriptors = descriptors;
      }

      descriptors?: { weight?: string; style?: string };

      async load(): Promise<this> {
        return this;
      }
    }

    vi.stubGlobal('FontFace', MockFontFace);
    vi.stubGlobal('document', {
      fonts: {
        add: (face: MockFontFace) => {
          added.push(face);
        },
        delete: (face: MockFontFace) => {
          deleted.push(face);
          return true;
        },
      },
    });

    const family = '9 (Mock) "Family"';
    const first = {
      source: 'custom' as const,
      file: 'a.ttf',
      family,
      label: family,
      langGroup: 'other' as const,
      format: 'ttf' as const,
      size: 1,
      mtimeMs: 0,
      url: '/a.ttf',
    };
    const second = { ...first, file: 'b.ttf', url: '/b.ttf' };

    expect(await ensureServerFontLoaded(first)).toBe(true);
    expect(await ensureServerFontLoaded(second)).toBe(true);

    expect(added).toHaveLength(2);
    expect(deleted).toEqual([added[0]]);
    // 非法 <custom-ident> 名字必须加引号并转义，避免浏览器 FontFace 抛 SyntaxError。
    expect(added[1].family).toBe('"9 (Mock) \\"Family\\""');
    expect(added[1].source).toBe(`url("${second.url}")`);
    expect(added[1].descriptors).toEqual({ weight: '400', style: 'normal' });
    expect(isServerFontLoaded(first)).toBe(false);
    expect(isServerFontLoaded(second)).toBe(true);
  });

  it('formatCssFontFamily 只对非法名字加引号', () => {
    expect(formatCssFontFamily('Noto Sans SC')).toBe('Noto Sans SC');
    expect(formatCssFontFamily('Roboto Condensed')).toBe('Roboto Condensed');
    expect(formatCssFontFamily('思源黑体')).toBe('思源黑体');
    expect(formatCssFontFamily('9 Family')).toBe('"9 Family"');
    expect(formatCssFontFamily('Bad"Name')).toBe('"Bad\\"Name"');
    expect(formatCssFontFamily('Line\nBreak')).toBe('"Line\\a Break"');
  });

  it('常规字体名注册时不加引号，便于浏览器命中同名字体', async () => {
    const added: Array<{ family: string; descriptors?: { weight?: string; style?: string } }> = [];
    class MockFontFace {
      family: string;
      source: string;
      descriptors?: { weight?: string; style?: string };
      constructor(
        family: string,
        source: string,
        descriptors?: { weight?: string; style?: string },
      ) {
        this.family = family;
        this.source = source;
        this.descriptors = descriptors;
      }
      async load(): Promise<this> {
        return this;
      }
    }
    vi.stubGlobal('FontFace', MockFontFace);
    vi.stubGlobal('document', {
      fonts: { add: (face: MockFontFace) => added.push(face), delete: () => true },
    });

    const font = {
      source: 'builtin' as const,
      file: 'NotoSansSC-Medium.ttf',
      family: 'Noto Sans CN Test',
      label: 'Noto Sans CN Test',
      langGroup: 'zh' as const,
      format: 'ttf' as const,
      size: 1,
      mtimeMs: 0,
      url: '/NotoSansSC-Medium.ttf',
    };
    expect(await ensureServerFontLoaded(font)).toBe(true);
    expect(added[0].family).toBe('Noto Sans CN Test');
    expect(added[0].descriptors).toEqual({ weight: '400', style: 'normal' });
  });
});
