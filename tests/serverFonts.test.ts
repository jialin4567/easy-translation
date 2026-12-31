import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { listServerFonts } from '@/lib/serverFonts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'server-fonts-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeFakeFont(dir: string, fileName: string): void {
  // 非有效 sfnt 头，字体家族名由文件名回退解析。
  writeFileSync(path.join(dir, fileName), Buffer.alloc(64, 1));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('listServerFonts', () => {
  it('counts deduplicated fonts by source after family deduplication', async () => {
    const builtinDir = makeTempDir();
    const customDir = makeTempDir();

    // 内置目录：Roboto 会被自定义同家族遮蔽，Condensed 保留。
    writeFakeFont(builtinDir, 'Roboto-Regular.ttf');
    writeFakeFont(builtinDir, 'Condensed-Regular.ttf');
    // 自定义目录：Roboto 覆盖内置；Noto 的 Regular/Bold 同家族只保留 Regular。
    writeFakeFont(customDir, 'Roboto-Bold.ttf');
    writeFakeFont(customDir, 'Noto-Bold.ttf');
    writeFakeFont(customDir, 'Noto-Regular.ttf');

    const catalog = await listServerFonts({ builtinDir, customDir });

    expect(catalog.fonts.map((font) => `${font.source}:${font.file}`)).toEqual([
      'builtin:Condensed-Regular.ttf',
      'custom:Noto-Regular.ttf',
      'custom:Roboto-Bold.ttf',
    ]);
    expect(catalog.dirs).toEqual({ builtinCount: 1, customCount: 2 });
    expect(catalog.dirs.customCount).toBe(
      catalog.fonts.filter((font) => font.source === 'custom').length,
    );
    expect(catalog.dirs.builtinCount).toBe(
      catalog.fonts.filter((font) => font.source === 'builtin').length,
    );
    expect(catalog.dirs.builtinCount + catalog.dirs.customCount).toBe(catalog.fonts.length);
  });
});
