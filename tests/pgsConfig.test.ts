import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveMkvtoolBin } from '@/lib/pgs/config';

const CWD = path.resolve('/srv/subtitle-pipeline');

describe('resolveMkvtoolBin', () => {
  it('优先使用 PGS_MKVTOOL_BIN（即使文件不存在也原样返回）', () => {
    expect(
      resolveMkvtoolBin({
        env: { PGS_MKVTOOL_BIN: '  /opt/custom/mkvtool  ' },
        platform: 'linux',
        cwd: CWD,
        fileExists: () => false,
      }),
    ).toBe('/opt/custom/mkvtool');
  });

  it('空白的 PGS_MKVTOOL_BIN 视为未配置，继续查 bin/ 目录', () => {
    expect(
      resolveMkvtoolBin({
        env: { PGS_MKVTOOL_BIN: '   ' },
        platform: 'linux',
        cwd: CWD,
        fileExists: (file) => file.endsWith('mkvtool-linux-arm64'),
      }),
    ).toBe(path.join(CWD, 'bin', 'mkvtool-linux-arm64'));
  });

  it('Windows 优先查找 bin/mkvtool.exe', () => {
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'win32',
        cwd: CWD,
        fileExists: (file) => file.endsWith(path.join('bin', 'mkvtool.exe')),
      }),
    ).toBe(path.join(CWD, 'bin', 'mkvtool.exe'));
  });

  it('Windows 识别 bin/mkvtool-windows-amd64.exe', () => {
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'win32',
        cwd: CWD,
        fileExists: (file) => file.endsWith('mkvtool-windows-amd64.exe'),
      }),
    ).toBe(path.join(CWD, 'bin', 'mkvtool-windows-amd64.exe'));
  });

  it('Windows 在 bin/ 缺失时兜底识别根目录 mkvtool.exe', () => {
    const rootBin = path.join(CWD, 'mkvtool.exe');
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'win32',
        cwd: CWD,
        fileExists: (file) => file === rootBin,
      }),
    ).toBe(rootBin);
  });

  it('Windows 在 bin/ 缺失时兜底识别根目录 mkvtool-windows-amd64.exe', () => {
    const rootBin = path.join(CWD, 'mkvtool-windows-amd64.exe');
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'win32',
        cwd: CWD,
        fileExists: (file) => file === rootBin,
      }),
    ).toBe(rootBin);
  });

  it('bin/ 中的引擎优先于项目根目录', () => {
    const binPath = path.join(CWD, 'bin', 'mkvtool.exe');
    const rootPath = path.join(CWD, 'mkvtool.exe');
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'win32',
        cwd: CWD,
        fileExists: (file) => file === binPath || file === rootPath,
      }),
    ).toBe(binPath);
  });

  it('Linux 在 bin/ 缺失时兜底识别根目录 mkvtool-linux-amd64', () => {
    const rootBin = path.join(CWD, 'mkvtool-linux-amd64');
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'linux',
        cwd: CWD,
        fileExists: (file) => file === rootBin,
      }),
    ).toBe(rootBin);
  });

  it('Linux 识别 bin/mkvtool-linux-amd64', () => {
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'linux',
        cwd: CWD,
        fileExists: (file) => file.endsWith('mkvtool-linux-amd64'),
      }),
    ).toBe(path.join(CWD, 'bin', 'mkvtool-linux-amd64'));
  });

  it('bin/ 中都没有时回退到 PATH 中的 mkvtool', () => {
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'linux',
        cwd: CWD,
        fileExists: () => false,
      }),
    ).toBe('mkvtool');
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'darwin',
        cwd: CWD,
        fileExists: () => false,
      }),
    ).toBe('mkvtool');
  });

  it('Windows 兜底为 mkvtool.exe', () => {
    expect(
      resolveMkvtoolBin({
        env: {},
        platform: 'win32',
        cwd: CWD,
        fileExists: () => false,
      }),
    ).toBe('mkvtool.exe');
  });
});
