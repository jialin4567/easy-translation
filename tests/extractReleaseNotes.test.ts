import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_RELEASE_NOTES_CHARS,
  buildReleaseNotes,
} from '../scripts/extract-release-notes.mjs';

const scriptPath = fileURLToPath(
  new URL('../scripts/extract-release-notes.mjs', import.meta.url),
);
const realChangelogPath = fileURLToPath(new URL('../CHANGELOG.md', import.meta.url));

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-test-'));
  tempDirs.push(dir);
  return dir;
}

function runCli(args: string[], env?: Record<string, string>) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const syntheticChangelog = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '- future item',
  '',
  '## [2.1.0] - 2027-01-02',
  '',
  '### 新增',
  '',
  '- target feature',
  '',
  '## [2.0.1] - 2026-12-20',
  '',
  '- previous patch fix',
  '',
  '## [2.0.0] - 2026-12-10',
  '',
  '- previous major release',
  '',
  '## [0.1.0] - 2026-01-01',
  '',
  '- legacy release excluded from history',
  '',
].join('\n');

const oversizedHistoryChangelog = [
  '# Changelog',
  '',
  '## [3.0.0] - 2027-02-01',
  '',
  '- latest notes',
  '',
  '## [2.1.0] - 2027-01-20',
  '',
  '- keep 2.1.0',
  '',
  '## [2.0.1] - 2027-01-10',
  '',
  '- keep 2.0.1',
  '',
  '## [2.0.0] - 2027-01-01',
  '',
  `- ${'x'.repeat(MAX_RELEASE_NOTES_CHARS + 1000)}`,
  '',
  '## [1.9.0] - 2026-12-01',
  '',
  '- old 1.9.0',
  '',
].join('\n');

const oversizedFencedTargetChangelog = [
  '# Changelog',
  '',
  '## [2.0.0] - 2027-01-01',
  '',
  '```markdown',
  '## [1.9.0] - fake heading inside fence',
  '- kept line',
  'x'.repeat(MAX_RELEASE_NOTES_CHARS),
  '```',
  '',
  '## [1.9.0] - 2026-12-01',
  '',
  '- older release',
  '',
].join('\n');

describe('buildReleaseNotes', () => {
  it('extracts 1.2.0 notes and collapsible 1.0.0 ~ 1.1.1 history from real CHANGELOG.md', () => {
    const changelog = readFileSync(realChangelogPath, 'utf8');
    const notes = buildReleaseNotes(changelog, '1.2.0');

    expect(notes).toContain('视频预览与媒体流升级');
    expect(notes).toContain('MCP 服务底座与安全升级');
    expect(notes).toContain('150ms 防抖');
    expect(notes).toContain('2025-06-18');
    expect(notes).toContain('64 槽分级 LRU');
    expect(notes).toContain('mcp_token');

    expect(notes).toContain('<details>');
    expect(notes).toContain(
      '<summary>查看历史版本更新记录（v1.0.0 ~ v1.1.1）</summary>',
    );
    expect(notes).toContain('## [1.1.1] - 2026-12-22');
    expect(notes).toContain('## [1.1.0] - 2026-12-21');
    expect(notes).toContain('## [1.0.1] - 2026-12-18');
    expect(notes).toContain('## [1.0.0] - 2026-12-16');
    expect(notes).not.toContain('[Unreleased]');
    expect(notes).not.toContain('future item');
    expect(notes).not.toContain('## [0.1.0]');
    expect(notes.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
    expect(`${notes}\n`.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
  });

  it('accepts a leading v in the version argument', () => {
    const changelog = readFileSync(realChangelogPath, 'utf8');
    const plain = buildReleaseNotes(changelog, '1.2.0');
    const prefixed = buildReleaseNotes(changelog, 'v1.2.0');
    expect(prefixed).toBe(plain);
  });

  it('extracts synthetic target section with collapsible older releases', () => {
    const notes = buildReleaseNotes(syntheticChangelog, 'v2.1.0');
    expect(notes).toContain('- target feature');
    expect(notes).toContain('（v2.0.0 ~ v2.0.1）');
    expect(notes).toContain('## [2.0.1] - 2026-12-20');
    expect(notes).toContain('## [2.0.0] - 2026-12-10');
    expect(notes).not.toContain('## [2.1.0]');
    expect(notes).not.toContain('[Unreleased]');
    expect(notes).not.toContain('## [0.1.0]');
  });

  it('throws a clear error when the target version is missing', () => {
    expect(() => buildReleaseNotes(syntheticChangelog, '9.9.9')).toThrow(
      /未在 CHANGELOG\.md 中找到版本 9\.9\.9/,
    );
  });

  it('matches version headings case-sensitively and exactly', () => {
    const changelog = '## [1.2.0-beta] - 2026-12-29\n\n- beta\n';
    expect(() => buildReleaseNotes(changelog, '1.2.0')).toThrow(/1\.2\.0/);
    expect(buildReleaseNotes(changelog, '1.2.0-beta')).toContain('- beta');
  });

  it('extracts an exact pre-release section without falling back to the stable version', () => {
    const rcChangelog = [
      '## [1.2.0] - 2026-12-29',
      '',
      '- stable only note',
      '',
      '## [1.2.0-rc.1] - 2026-12-28',
      '',
      '- rc only note',
      '',
    ].join('\n');

    const notes = buildReleaseNotes(rcChangelog, 'v1.2.0-rc.1');
    expect(notes).toContain('- rc only note');
    expect(notes).not.toContain('- stable only note');

    const stableOnly = '## [1.2.0] - 2026-12-29\n\n- stable only note\n';
    expect(() => buildReleaseNotes(stableOnly, '1.2.0-rc.1')).toThrow(
      /未在 CHANGELOG\.md 中找到版本 1\.2\.0-rc\.1/,
    );
  });

  it('rejects Unreleased as a target release version', () => {
    const changelog = [
      '## [Unreleased]',
      '',
      '- future item',
      '',
      '## [1.0.0] - 2026-12-16',
      '',
      '- first release',
      '',
    ].join('\n');
    expect(() => buildReleaseNotes(changelog, 'Unreleased')).toThrow(
      /Unreleased 不是可发布的版本号/,
    );
    expect(() => buildReleaseNotes(changelog, 'unreleased')).toThrow(
      /Unreleased 不是可发布的版本号/,
    );
  });

  it('still supports 0.x target versions', () => {
    const legacyChangelog = '## [0.1.0] - 2026-12-02\n\n- first four-step pipeline\n';
    expect(buildReleaseNotes(legacyChangelog, '0.1.0')).toBe('- first four-step pipeline');
  });

  it('throws a clear error when the target section body is empty', () => {
    const changelog = '## [1.2.0] - 2026-12-29\n\n## [1.1.1] - 2026-12-22\n\n- old\n';
    expect(() => buildReleaseNotes(changelog, '1.2.0')).toThrow(
      /CHANGELOG\.md 中版本 1\.2\.0 的内容为空/,
    );
  });

  it('works without older sections in a single-version changelog', () => {
    const changelog = '# Changelog\n\n## [1.0.0] - 2026-12-16\n\n- initial release\n';
    const notes = buildReleaseNotes(changelog, '1.0.0');
    expect(notes).toBe('- initial release');
    expect(notes).not.toContain('<details>');
  });

  it('reserves one character for the trailing newline in the final output', () => {
    const body = 'a'.repeat(MAX_RELEASE_NOTES_CHARS - 1);
    const changelog = `## [1.0.0] - 2026-12-16\n\n${body}\n`;
    const notes = buildReleaseNotes(changelog, '1.0.0');
    expect(notes.length).toBe(MAX_RELEASE_NOTES_CHARS - 1);
    expect(`${notes}\n`.length).toBe(MAX_RELEASE_NOTES_CHARS);
  });

  it('rejects a single-version target whose body exceeds the 100,000-char limit', () => {
    const hugeBody = 'a'.repeat(MAX_RELEASE_NOTES_CHARS + 1);
    const changelog = `## [1.0.0] - 2026-12-16\n\n${hugeBody}\n`;
    expect(() => buildReleaseNotes(changelog, '1.0.0')).toThrow(
      /超过 GitHub Release 正文上限 100000 字符/,
    );
  });

  it('fails cleanly on an oversized fenced target with older history instead of slicing mid-fence', () => {
    expect(() => buildReleaseNotes(oversizedFencedTargetChangelog, '2.0.0')).toThrow(
      /超过 GitHub Release 正文上限/,
    );
  });

  it('keeps oversized history within 100,000 chars with balanced details and accurate summary range', () => {
    const notes = buildReleaseNotes(oversizedHistoryChangelog, '3.0.0');
    const output = `${notes}\n`;

    expect(output.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
    expect(notes).toContain('- latest notes');
    expect(notes).toContain('<summary>查看历史版本更新记录（v2.0.1 ~ v2.1.0）</summary>');
    expect(notes).toContain('## [2.1.0] - 2027-01-20');
    expect(notes).toContain('## [2.0.1] - 2027-01-10');
    expect(notes).not.toContain('## [2.0.0]');
    expect(notes).not.toContain('## [1.9.0]');
    expect(notes.match(/<details>/g)).toHaveLength(1);
    expect(notes.match(/<\/details>/g)).toHaveLength(1);
    expect(notes.indexOf('</details>')).toBeLessThan(notes.indexOf('[CHANGELOG.md]'));
  });

  it('omits <details> cleanly and appends the CHANGELOG link when no older section fits', () => {
    const changelog = [
      '## [2.0.0] - 2027-01-01',
      '',
      '- new notes',
      '',
      '## [1.9.0] - 2026-12-01',
      '',
      `- ${'y'.repeat(MAX_RELEASE_NOTES_CHARS)}`,
      '',
    ].join('\n');

    const notes = buildReleaseNotes(changelog, '2.0.0');
    expect(notes).toContain('- new notes');
    expect(notes).not.toContain('<details>');
    expect(notes).not.toContain('</details>');
    expect(notes).toContain('[CHANGELOG.md](https://github.com/jialin4567/easy-translation/blob/main/CHANGELOG.md)');
    expect(`${notes}\n`.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
  });

  it('ignores ## [version] headings inside backtick fenced code blocks', () => {
    const fencedChangelog = [
      '# Changelog',
      '',
      '## [2.1.0] - 2027-01-02',
      '',
      '```markdown',
      '## [1.9.0] - fake heading inside fence',
      '- fake body',
      '```',
      '',
      '- real target note',
      '',
      '## [2.0.1] - 2026-12-20',
      '',
      '- real patch',
      '',
      '## [2.0.0] - 2026-12-10',
      '',
      '- real major',
      '',
    ].join('\n');

    const notes = buildReleaseNotes(fencedChangelog, '2.1.0');
    expect(notes).toContain(
      '```markdown\n## [1.9.0] - fake heading inside fence\n- fake body\n```',
    );
    expect(notes).toContain('- real target note');
    expect(notes).toContain('<summary>查看历史版本更新记录（v2.0.0 ~ v2.0.1）</summary>');
    expect(notes).not.toContain('v1.9.0');
    expect(notes.match(/## \[1\.9\.0\]/g)).toHaveLength(1);
  });

  it.each([
    { label: 'LF', eol: '\n' },
    { label: 'CRLF', eol: '\r\n' },
  ])('reports missing target when the only matching heading is inside a tilde fence ($label)', ({ eol }) => {
    const changelog = [
      '# Changelog',
      '',
      '## [1.1.1] - 2026-12-22',
      '',
      '- earlier release',
      '',
      '~~~markdown',
      '## [1.2.0-rc.1] - 2026-12-29',
      '- inside tilde fence only',
      '~~~',
      '',
    ].join(eol);

    expect(() => buildReleaseNotes(changelog, '1.2.0-rc.1')).toThrow(
      /未在 CHANGELOG\.md 中找到版本 1\.2\.0-rc\.1/,
    );
  });

  it.each([
    { label: 'LF', eol: '\n' },
    { label: 'CRLF', eol: '\r\n' },
  ])('does not let a tab-indented fence line close a tilde fence ($label)', ({ eol }) => {
    const changelog = [
      '## [1.2.0]',
      '',
      '~~~markdown',
      '\t~~~',
      '## [1.2.0-rc.1]',
      '- fake RC notes',
      '~~~',
    ].join(eol);

    expect(() => buildReleaseNotes(changelog, '1.2.0-rc.1')).toThrow(
      /未在 CHANGELOG\.md 中找到版本 1\.2\.0-rc\.1/,
    );
  });
});

describe('extract-release-notes.mjs CLI', () => {
  it('writes release notes to the requested output file', () => {
    const dir = makeTempDir();
    const outputPath = join(dir, 'release-notes.md');
    const result = runCli(['v1.2.0', realChangelogPath, outputPath]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('v1.2.0');
    const written = readFileSync(outputPath, 'utf8');
    const expected = buildReleaseNotes(readFileSync(realChangelogPath, 'utf8'), '1.2.0');
    expect(written).toBe(`${expected}\n`);
    expect(written.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
  });

  it('reads RELEASE_VERSION from env when the version arg is omitted', () => {
    const dir = makeTempDir();
    const changelogPath = join(dir, 'CHANGELOG.md');
    const outputPath = join(dir, 'release-notes.md');
    writeFileSync(changelogPath, syntheticChangelog, 'utf8');

    const result = runCli(['', changelogPath, outputPath], { RELEASE_VERSION: '2.1.0' });

    expect(result.status).toBe(0);
    expect(readFileSync(outputPath, 'utf8')).toContain('- target feature');
  });

  it('exits non-zero with a clear error when the version is missing', () => {
    const dir = makeTempDir();
    const changelogPath = join(dir, 'CHANGELOG.md');
    const outputPath = join(dir, 'release-notes.md');
    writeFileSync(changelogPath, syntheticChangelog, 'utf8');

    const result = runCli(['9.9.9', changelogPath, outputPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('9.9.9');
    expect(existsSync(outputPath)).toBe(false);
  });

  it('exits non-zero without writing output for a missing pre-release section', () => {
    const dir = makeTempDir();
    const changelogPath = join(dir, 'CHANGELOG.md');
    const outputPath = join(dir, 'release-notes.md');
    writeFileSync(changelogPath, '## [1.2.0] - 2026-12-29\n\n- stable only\n', 'utf8');

    const result = runCli(['1.2.0-rc.1', changelogPath, outputPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('1.2.0-rc.1');
    expect(existsSync(outputPath)).toBe(false);
  });

  it('exits non-zero without writing output when the target is Unreleased', () => {
    const dir = makeTempDir();
    const changelogPath = join(dir, 'CHANGELOG.md');
    const outputPath = join(dir, 'release-notes.md');
    writeFileSync(changelogPath, '## [Unreleased]\n\n- future\n', 'utf8');

    const result = runCli(['Unreleased', changelogPath, outputPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Unreleased');
    expect(existsSync(outputPath)).toBe(false);
  });

  it('exits non-zero without writing output when a single-version body exceeds 100,000 chars', () => {
    const dir = makeTempDir();
    const changelogPath = join(dir, 'CHANGELOG.md');
    const outputPath = join(dir, 'release-notes.md');
    const hugeBody = 'a'.repeat(MAX_RELEASE_NOTES_CHARS + 1);
    writeFileSync(changelogPath, `## [1.0.0] - 2026-12-16\n\n${hugeBody}\n`, 'utf8');

    const result = runCli(['1.0.0', changelogPath, outputPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/超过 GitHub Release 正文上限/);
    expect(existsSync(outputPath)).toBe(false);
  });

  it('exits non-zero without writing output for an oversized fenced target with history', () => {
    const dir = makeTempDir();
    const changelogPath = join(dir, 'CHANGELOG.md');
    const outputPath = join(dir, 'release-notes.md');
    writeFileSync(changelogPath, oversizedFencedTargetChangelog, 'utf8');

    const result = runCli(['2.0.0', changelogPath, outputPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/超过 GitHub Release 正文上限/);
    expect(existsSync(outputPath)).toBe(false);
  });

  it('writes oversized history within 100,000 chars with balanced tags', () => {
    const dir = makeTempDir();
    const changelogPath = join(dir, 'CHANGELOG.md');
    const outputPath = join(dir, 'release-notes.md');
    writeFileSync(changelogPath, oversizedHistoryChangelog, 'utf8');

    const result = runCli(['3.0.0', changelogPath, outputPath]);

    expect(result.status).toBe(0);
    const written = readFileSync(outputPath, 'utf8');
    expect(written.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
    expect(written).toBe(
      `${buildReleaseNotes(oversizedHistoryChangelog, '3.0.0')}\n`,
    );
    expect(written.match(/<details>/g)).toHaveLength(1);
    expect(written.match(/<\/details>/g)).toHaveLength(1);
    expect(written).toContain('<summary>查看历史版本更新记录（v2.0.1 ~ v2.1.0）</summary>');
  });
});
