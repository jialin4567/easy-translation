#!/usr/bin/env node
/**
 * 从 CHANGELOG.md 提取指定版本的发布说明，供 GitHub Release 使用。
 *
 * 用法：
 *   node scripts/extract-release-notes.mjs <version> <changelogPath> <outputPath>
 *
 * 也可仅通过环境变量 RELEASE_VERSION 提供版本号（arg 2 省略时回退读取）。
 * 零外部依赖，导出纯函数 buildReleaseNotes(markdown, version) 供单元测试直接调用。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_RELEASE_NOTES_CHARS = 100_000;
// 兼容旧导出名：指最终写入 GitHub Release 的正文总长度上限（含末尾换行）。
export const MAX_RELEASE_BODY_LENGTH = MAX_RELEASE_NOTES_CHARS;
// CLI 写入时会在正文末尾追加一个 `\n`，因此正文本身需预留 1 个字符。
const MAX_BODY_CHARS = MAX_RELEASE_NOTES_CHARS - 1;
const CHANGELOG_URL = 'https://github.com/jialin4567/easy-translation/blob/main/CHANGELOG.md';
const SECTION_HEADING_RE = /^## \[([^\]]+)\](?:\s+-\s+.*)?$/;
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

const TRUNCATED_HISTORY_NOTE = `\n\n> 部分较早的历史版本未在此完整展示，完整记录请查看 [CHANGELOG.md](${CHANGELOG_URL})。`;
const OMITTED_HISTORY_NOTE = `\n\n> 历史版本更新记录较长，此处省略；完整记录请查看 [CHANGELOG.md](${CHANGELOG_URL})。`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeVersion(version) {
  return String(version ?? '').trim().replace(/^v/i, '');
}

function parseSections(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const headings = [];
  // 记录当前所处 Markdown 围栏代码块（``` 或 ~~~），代码块内的 `## [...]` 不作为版本边界。
  let fence = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (
        closeMatch &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.length
      ) {
        fence = null;
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2];
      // 反引号围栏的 info string 不允许再包含反引号（波浪线围栏无此限制）。
      if (!(marker[0] === '`' && info.includes('`'))) {
        fence = { char: marker[0], length: marker.length };
        continue;
      }
    }

    const match = SECTION_HEADING_RE.exec(line);
    if (match) {
      headings.push({
        index,
        label: match[1],
        heading: line,
      });
    }
  }

  return headings.map((entry, position) => {
    const next = headings[position + 1];
    const end = next ? next.index : lines.length;
    const body = lines
      .slice(entry.index + 1, end)
      .join('\n')
      .trim();
    const sectionText = lines
      .slice(entry.index, end)
      .join('\n')
      .trim();
    return {
      label: entry.label,
      heading: entry.heading,
      body,
      text: sectionText,
    };
  });
}

function buildHistoryRange(olderSections) {
  const versions = olderSections
    .map((section) => section.label)
    .filter((label) => VERSION_RE.test(label));
  if (versions.length === 0) return '';
  const newest = versions[0];
  const oldest = versions[versions.length - 1];
  return `v${oldest} ~ v${newest}`;
}

function buildDetailsBlock(olderSections) {
  const range = buildHistoryRange(olderSections);
  const history = olderSections.map((section) => section.text).join('\n\n');
  return `<details>\n<summary>查看历史版本更新记录（${range}）</summary>\n\n${history}\n\n</details>`;
}

/**
 * 根据 CHANGELOG.md 内容与版本号构建 GitHub Release 正文。
 *
 * 返回值不包含末尾换行；保证 `返回值 + '\n'` 的总长度不超过 MAX_RELEASE_NOTES_CHARS。
 *
 * @param {string} changelogMarkdown
 * @param {string} version 支持带或不带前导 `v`（如 `v1.2.0` / `1.2.0` / `v1.2.0-rc.1`）
 * @returns {string}
 */
export function buildReleaseNotes(changelogMarkdown, version) {
  const normalizedVersion = normalizeVersion(version);
  if (!normalizedVersion) {
    throw new Error('缺少版本号：请传入目标版本（例如 1.2.0 或 v1.2.0）。');
  }
  if (normalizedVersion.toLowerCase() === 'unreleased') {
    throw new Error(
      'Unreleased 不是可发布的版本号，请传入具体版本号（例如 1.2.0 或 1.2.0-rc.1）。',
    );
  }

  const targetHeadingRe = new RegExp(
    `^## \\[${escapeRegExp(normalizedVersion)}\\](?:\\s+-\\s+.*)?$`,
  );
  const sections = parseSections(changelogMarkdown);
  const targetIndex = sections.findIndex(
    (section) =>
      section.label === normalizedVersion && targetHeadingRe.test(section.heading),
  );

  if (targetIndex === -1) {
    throw new Error(
      `未在 CHANGELOG.md 中找到版本 ${normalizedVersion} 的二级标题（## [${normalizedVersion}]）。`,
    );
  }

  const target = sections[targetIndex];
  if (!target.body || target.body.length === 0) {
    throw new Error(`CHANGELOG.md 中版本 ${normalizedVersion} 的内容为空，无法生成发布说明。`);
  }
  if (target.body.length > MAX_BODY_CHARS) {
    throw new Error(
      `CHANGELOG.md 中版本 ${normalizedVersion} 的发布说明共 ${target.body.length} 字符（含结尾换行共 ${target.body.length + 1} 字符），超过 GitHub Release 正文上限 ${MAX_RELEASE_NOTES_CHARS} 字符；请先精简该版本记录。`,
    );
  }

  const olderSections = sections.slice(targetIndex + 1).filter((section) => {
    if (section.label.toLowerCase() === 'unreleased') return false;
    const match = VERSION_RE.exec(section.label);
    if (!match) return false;
    // 正式桌面版从 1.0.0 起算，历史折叠区仅收录 >= 1.0.0 的版本记录。
    return Number(match[1]) >= 1;
  });

  if (olderSections.length === 0) {
    return target.body;
  }

  const full = `${target.body}\n\n${buildDetailsBlock(olderSections)}`;
  if (full.length <= MAX_BODY_CHARS) {
    return full;
  }

  // 超长时严格按完整章节保留最新的若干个历史版本，并基于实际保留章节重新计算 summary 范围。
  for (let count = olderSections.length - 1; count >= 1; count -= 1) {
    const included = olderSections.slice(0, count);
    const candidate = `${target.body}\n\n${buildDetailsBlock(included)}${TRUNCATED_HISTORY_NOTE}`;
    if (candidate.length <= MAX_BODY_CHARS) {
      return candidate;
    }
  }

  // 没有任何历史章节能完整容纳时，干净省略 <details>，仅保留指向 CHANGELOG.md 的说明（若放得下）。
  const fallback = `${target.body}${OMITTED_HISTORY_NOTE}`;
  if (fallback.length <= MAX_BODY_CHARS) {
    return fallback;
  }
  return target.body;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function runCli() {
  const [versionArg, changelogArg, outputArg] = process.argv.slice(2);
  const version = versionArg || process.env.RELEASE_VERSION || '';
  if (!version) {
    console.error(
      '用法: node scripts/extract-release-notes.mjs <version> <changelogPath> <outputPath>',
    );
    process.exitCode = 1;
    return;
  }
  const changelogPath = changelogArg || 'CHANGELOG.md';
  const outputPath = outputArg || 'release-notes.md';

  try {
    const markdown = readFileSync(changelogPath, 'utf8');
    const notes = buildReleaseNotes(markdown, version);
    const output = `${notes}\n`;
    if (output.length > MAX_RELEASE_NOTES_CHARS) {
      throw new Error(
        `发布说明共 ${output.length} 字符，超过 GitHub Release 正文上限 ${MAX_RELEASE_NOTES_CHARS} 字符。`,
      );
    }
    writeFileSync(outputPath, output, 'utf8');
    console.log(
      `Extracted release notes for v${normalizeVersion(version)} -> ${outputPath} (${output.length} chars)`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (isDirectRun()) {
  runCli();
}
