import { describe, expect, it } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import { buildLlmPayload, LlmRequestError } from '@/lib/llm/llmClient';
import { runTranslationBatches } from '@/modules/translator/batchRunner';
import { STRIP_FILLER_WORDS_PROMPT_RULE } from '@/modules/translator/promptPresets';
import {
  estimateWorstCaseBatchBytes,
  prepareTranslationBatch,
  PROXY_BODY_DEFAULT_LIMIT_BYTES,
  TranslationPromptSettings,
} from '@/modules/translator/protocol';
import {
  buildTranslationCacheFingerprint,
  DEFAULT_TRANSLATOR_PREFERENCES,
  sanitizeTranslatorPreferences,
} from '@/modules/translator/resumeStore';
import { TranslateCue } from '@/modules/translator/srtCodec';

const BASE_SETTINGS: TranslationPromptSettings = {
  targetLanguage: '简体中文',
  systemPrompt: '你是字幕翻译专家。',
  glossary: '',
  contextLines: 0,
};

function makeCue(index: number, originalText = `Line ${index}`): TranslateCue {
  return {
    cueId: `cue-${index}`,
    index,
    timecode: `00:00:${String(index).padStart(2, '0')},000 --> 00:00:${String(index).padStart(2, '0')},900`,
    originalText,
    translatedText: '',
    status: 'pending',
  };
}

function extractRequestedLines(userContent: string): Array<{ id: number; text: string }> {
  const lines: Array<{ id: number; text: string }> = [];
  for (const m of userContent.matchAll(/<l id="(\d+)">([\s\S]*?)<\/l>/g)) {
    lines.push({ id: Number.parseInt(m[1], 10), text: m[2] });
  }
  return lines;
}

function requestBodyBytes(
  messages: Parameters<typeof buildLlmPayload>[1],
  config: ReturnType<typeof createDefaultLlmConfig>,
): number {
  const payload = buildLlmPayload(config.apiUrl, messages, {
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    sendSystemPrompt: config.sendSystemPrompt ?? true,
    lowLatencyMode: config.lowLatencyMode ?? false,
  });
  return new TextEncoder().encode(JSON.stringify(payload)).byteLength;
}

function translateLines(lines: Array<{ id: number; text: string }>): string {
  return lines
    .map((line) => {
      const matched = line.text.match(/Line (\d+)/);
      const label = matched ? matched[1] : String(line.id);
      return `<l id="${line.id}">译${label}</l>`;
    })
    .join('\n');
}

describe('sanitizeTranslatorPreferences - 翻译上下文与选项默认值', () => {
  it('默认值为 contextAfterLines=3、storyContext=""、stripFillerWords=false', () => {
    const prefs = sanitizeTranslatorPreferences({}, DEFAULT_TRANSLATOR_PREFERENCES);
    expect(prefs.contextAfterLines).toBe(3);
    expect(prefs.storyContext).toBe('');
    expect(prefs.stripFillerWords).toBe(false);
  });

  it('非法字段回退默认值', () => {
    const prefs = sanitizeTranslatorPreferences(
      {
        contextAfterLines: Number.NaN,
        storyContext: 123 as unknown as string,
        stripFillerWords: 'yes' as unknown as boolean,
      },
      DEFAULT_TRANSLATOR_PREFERENCES,
    );
    expect(prefs.contextAfterLines).toBe(3);
    expect(prefs.storyContext).toBe('');
    expect(prefs.stripFillerWords).toBe(false);
  });

  it('contextAfterLines 边界 clamp：-1 -> 0，99 -> 10', () => {
    expect(
      sanitizeTranslatorPreferences(
        { contextAfterLines: -1 },
        DEFAULT_TRANSLATOR_PREFERENCES,
      ).contextAfterLines,
    ).toBe(0);
    expect(
      sanitizeTranslatorPreferences(
        { contextAfterLines: 99 },
        DEFAULT_TRANSLATOR_PREFERENCES,
      ).contextAfterLines,
    ).toBe(10);
  });

  it('storyContext 裁剪首尾空白并限制最大 2000 字符', () => {
    const prefs = sanitizeTranslatorPreferences(
      { storyContext: `  ${'甲'.repeat(2500)}  ` },
      DEFAULT_TRANSLATOR_PREFERENCES,
    );
    expect(prefs.storyContext).toHaveLength(2000);
    expect(prefs.storyContext.startsWith('甲')).toBe(true);

    const trimmed = sanitizeTranslatorPreferences(
      { storyContext: '  男主角叫张三  ' },
      DEFAULT_TRANSLATOR_PREFERENCES,
    );
    expect(trimmed.storyContext).toBe('男主角叫张三');

    const enabled = sanitizeTranslatorPreferences(
      { stripFillerWords: true },
      DEFAULT_TRANSLATOR_PREFERENCES,
    );
    expect(enabled.stripFillerWords).toBe(true);
  });
});

describe('buildTranslationCacheFingerprint - 上下文与选项指纹兼容性', () => {
  const base = {
    sourceLang: 'en',
    targetLang: '简体中文',
    providerId: 'openai',
    baseUrl: 'https://example.com/v1',
    model: 'gpt-test',
    systemPrompt: '系统提示词',
    glossary: 'A:甲',
  };

  it('默认空 storyContext 与 stripFillerWords=false 时指纹 JSON 与旧版完全一致', () => {
    const legacyJson = JSON.stringify({
      v: 'v1',
      sourceLang: 'en',
      targetLang: '简体中文',
      providerId: 'openai',
      baseUrl: 'https://example.com/v1',
      model: 'gpt-test',
      systemPrompt: '系统提示词',
      glossary: 'A:甲',
    });
    expect(buildTranslationCacheFingerprint(base)).toBe(legacyJson);
    expect(
      buildTranslationCacheFingerprint({
        ...base,
        storyContext: '   ',
        stripFillerWords: false,
      }),
    ).toBe(legacyJson);
  });

  it('设置 storyContext 或 stripFillerWords=true 后指纹变化', () => {
    const fp = buildTranslationCacheFingerprint(base);
    expect(
      buildTranslationCacheFingerprint({ ...base, storyContext: '男主角是侦探' }),
    ).not.toBe(fp);
    expect(
      buildTranslationCacheFingerprint({ ...base, stripFillerWords: true }),
    ).not.toBe(fp);
  });
});

describe('prepareTranslationBatch - 上文/下文参考与选项注入', () => {
  const batch = [makeCue(1, 'First line'), makeCue(2, 'Second line')];
  const following = [
    makeCue(3, 'Third line'),
    makeCue(4, 'Fourth line'),
    makeCue(5, 'Fifth line'),
  ];

  it('下文参考按 contextAfterLines 截断并拼在待翻译正文之后', () => {
    const prepared = prepareTranslationBatch(batch, [], {
      ...BASE_SETTINGS,
      contextAfterLines: 2,
    }, following);
    const user = prepared.messages[1].content;

    expect(user).toContain('[下文参考（仅供理解后续对话与主语指代，请勿翻译输出）]');
    expect(user).toContain('(1) Third line');
    expect(user).toContain('(2) Fourth line');
    expect(user).not.toContain('Fifth line');
    expect(user.indexOf('<l id="2">Second line</l>')).toBeLessThan(
      user.indexOf('[下文参考'),
    );
  });

  it('contextAfterLines 为 0 或未提供时不注入下文参考', () => {
    const zero = prepareTranslationBatch(
      batch,
      [],
      { ...BASE_SETTINGS, contextAfterLines: 0 },
      following,
    );
    expect(zero.messages[1].content).not.toContain('[下文参考');
    const omitted = prepareTranslationBatch(batch, [], BASE_SETTINGS, following);
    expect(omitted.messages[1].content).not.toContain('[下文参考');
  });

  it('stripFillerWords=false 不注入规则，true 注入规则', () => {
    const off = prepareTranslationBatch(batch, [], {
      ...BASE_SETTINGS,
      stripFillerWords: false,
    });
    expect(off.messages[0].content).not.toContain(STRIP_FILLER_WORDS_PROMPT_RULE);

    const on = prepareTranslationBatch(batch, [], {
      ...BASE_SETTINGS,
      stripFillerWords: true,
    });
    expect(on.messages[0].content).toContain(STRIP_FILLER_WORDS_PROMPT_RULE);
  });

  it('storyContext 注入 system 消息，空白不注入', () => {
    const withStory = prepareTranslationBatch(batch, [], {
      ...BASE_SETTINGS,
      storyContext: '  背景：主角是退役特工  ',
    });
    const system = withStory.messages[0].content;
    expect(system).toContain('[影片背景与人物备注（仅供理解剧情与人物关系，请勿直接输出）]');
    expect(system).toContain('背景：主角是退役特工');

    const blankStory = prepareTranslationBatch(batch, [], {
      ...BASE_SETTINGS,
      storyContext: '   ',
    });
    expect(blankStory.messages[0].content).not.toContain('[影片背景与人物备注');
  });

  it('估算随下文参考与背景备注增长', () => {
    const cues = Array.from({ length: 6 }, (_, i) => makeCue(i + 1));
    const config = createDefaultLlmConfig();
    const plain = estimateWorstCaseBatchBytes(cues, 2, config, BASE_SETTINGS);
    const withFollowing = estimateWorstCaseBatchBytes(cues, 2, config, {
      ...BASE_SETTINGS,
      contextAfterLines: 3,
    });
    const withStory = estimateWorstCaseBatchBytes(cues, 2, config, {
      ...BASE_SETTINGS,
      storyContext: '这里是一段用于测试估算增长的影片背景与人物备注说明。',
    });
    const withFillerRule = estimateWorstCaseBatchBytes(cues, 2, config, {
      ...BASE_SETTINGS,
      stripFillerWords: true,
    });

    expect(withFollowing).toBeGreaterThan(plain);
    expect(withStory).toBeGreaterThan(plain);
    expect(withFillerRule).toBeGreaterThan(plain);
  });

  it('边界反例：估算不得低估上下文更长窗口对应的请求体', async () => {
    const lengths = [530000, 530000, 1, 1, 529999, 529999, 529999, 529999];
    const cues = lengths.map((len, i) => makeCue(i + 1, 'a'.repeat(len)));
    const config = createDefaultLlmConfig();
    const settings: TranslationPromptSettings = {
      ...BASE_SETTINGS,
      contextLines: 0,
      contextAfterLines: 2,
    };
    const capturedUserContents: string[] = [];
    const capturedBytes: number[] = [];

    const result = await runTranslationBatches({
      cues,
      llmConfig: config,
      promptSettings: settings,
      batchSize: 2,
      callLlm: async (messages) => {
        const user = messages[messages.length - 1].content;
        capturedUserContents.push(user);
        capturedBytes.push(requestBodyBytes(messages, config));
        return translateLines(extractRequestedLines(user));
      },
    });

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(capturedUserContents).toHaveLength(4);

    // 第 3 个批次为第 5–6 条正文，附带第 7–8 条下文参考。
    const targetUser = capturedUserContents[2];
    expect(targetUser).toContain('(1) ' + 'a'.repeat(529999));
    expect(targetUser).toContain('(2) ' + 'a'.repeat(529999));
    const targetRequestBytes = capturedBytes[2];
    expect(targetRequestBytes).toBeGreaterThan(PROXY_BODY_DEFAULT_LIMIT_BYTES);

    const estimate = estimateWorstCaseBatchBytes(cues, 2, config, settings);
    expect(estimate).toBeGreaterThanOrEqual(targetRequestBytes);
  });

  it('边界反例：JSON 转义后正文更长的窗口估算不得低估实际请求体', async () => {
    const originals = [
      'a'.repeat(600000),
      'a'.repeat(600000),
      '"'.repeat(550000),
      '"'.repeat(550000),
    ];
    const cues = originals.map((text, i) => makeCue(i + 1, text));
    const config = createDefaultLlmConfig();
    const settings: TranslationPromptSettings = {
      ...BASE_SETTINGS,
      contextLines: 0,
      contextAfterLines: 1,
    };
    const capturedBytes: number[] = [];

    const result = await runTranslationBatches({
      cues,
      llmConfig: config,
      promptSettings: settings,
      batchSize: 1,
      callLlm: async (messages) => {
        const user = messages[messages.length - 1].content;
        capturedBytes.push(requestBodyBytes(messages, config));
        return translateLines(extractRequestedLines(user));
      },
    });

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(capturedBytes).toHaveLength(4);
    const thirdBatchBytes = capturedBytes[2];
    expect(thirdBatchBytes).toBeGreaterThan(PROXY_BODY_DEFAULT_LIMIT_BYTES);

    const estimate = estimateWorstCaseBatchBytes(cues, 1, config, settings);
    expect(estimate).toBeGreaterThanOrEqual(thirdBatchBytes);
  });

  it('边界反例：续翻时上文参考中的超长译文估算不得低估实际请求体', async () => {
    const cues: TranslateCue[] = [
      { ...makeCue(1, 'a'.repeat(100)), status: 'done', translatedText: '已完成' },
      { ...makeCue(2, 'b'), status: 'done', translatedText: 'x'.repeat(2_100_000) },
      { ...makeCue(3, 'c'), status: 'failed', errorMessage: '此前失败' },
    ];
    const config = createDefaultLlmConfig();
    const settings: TranslationPromptSettings = {
      ...BASE_SETTINGS,
      contextLines: 1,
      contextAfterLines: 0,
    };
    const capturedBytes: number[] = [];

    const result = await runTranslationBatches({
      cues,
      llmConfig: config,
      promptSettings: settings,
      batchSize: 1,
      callLlm: async (messages) => {
        const user = messages[messages.length - 1].content;
        capturedBytes.push(requestBodyBytes(messages, config));
        return translateLines(extractRequestedLines(user));
      },
    });

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(capturedBytes).toHaveLength(1);
    expect(capturedBytes[0]).toBeGreaterThan(PROXY_BODY_DEFAULT_LIMIT_BYTES);

    const estimate = estimateWorstCaseBatchBytes(cues, 1, config, settings);
    expect(estimate).toBeGreaterThanOrEqual(capturedBytes[0]);
  });
});

describe('runTranslationBatches - 实际批次请求上下文与助词精简', () => {
  it('批次请求包含紧随其后的下文参考行且截断正确', async () => {
    const cues = Array.from({ length: 6 }, (_, i) => makeCue(i + 1));
    const userContents: string[] = [];

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: {
        ...BASE_SETTINGS,
        contextAfterLines: 2,
      },
      batchSize: 3,
      callLlm: async (messages) => {
        const user = messages[messages.length - 1].content;
        userContents.push(user);
        return translateLines(extractRequestedLines(user));
      },
    });

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(userContents).toHaveLength(2);

    const firstUser = userContents[0];
    expect(firstUser).toContain('[下文参考（仅供理解后续对话与主语指代，请勿翻译输出）]');
    expect(firstUser).toContain('(1) Line 4');
    expect(firstUser).toContain('(2) Line 5');
    expect(firstUser).not.toContain('(3) Line 6');

    const secondUser = userContents[1];
    expect(secondUser).not.toContain('[下文参考');
  });

  it('开启 stripFillerWords 时请求注入规则且译文实际清理口语助词', async () => {
    const cues = Array.from({ length: 2 }, (_, i) => makeCue(i + 1));
    let capturedSystem = '';

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: {
        ...BASE_SETTINGS,
        stripFillerWords: true,
      },
      batchSize: 2,
      callLlm: async (messages) => {
        capturedSystem = messages[0].content;
        return '<l id="1">呃 我觉得该走了</l>\n<l id="2">好的</l>';
      },
    });

    expect(capturedSystem).toContain(STRIP_FILLER_WORDS_PROMPT_RULE);
    expect(result.cues[0].translatedText).toBe('我觉得该走了');
    expect(result.cues[1].translatedText).toBe('好的');
  });

  it('413 拆分后单条因下文参考超限时可去掉下文重试成功', async () => {
    const cues = [
      makeCue(1, 'a'.repeat(1_100_000)),
      makeCue(2, 'a'.repeat(1_100_000)),
    ];
    const config = createDefaultLlmConfig();
    const maxBytes = 2 * 1024 * 1024;

    const result = await runTranslationBatches({
      cues,
      llmConfig: config,
      promptSettings: {
        ...BASE_SETTINGS,
        contextLines: 0,
        contextAfterLines: 3,
      },
      batchSize: 2,
      callLlm: async (messages) => {
        if (requestBodyBytes(messages, config) > maxBytes) {
          throw new LlmRequestError(413, 'PAYLOAD_TOO_LARGE', 'Request entity too large');
        }
        const user = messages[messages.length - 1].content;
        return translateLines(extractRequestedLines(user));
      },
    });

    expect(result.cues.map((cue) => cue.status)).toEqual(['done', 'done']);
    expect(result.stats.protocolRetries).toBe(0);
    expect(result.stats.timeoutRetries).toBe(0);
  });

  it('交错 failed/done 续翻时下文参考不重复当前批次且不越界', async () => {
    const cues = Array.from({ length: 7 }, (_, i) => makeCue(i + 1));
    cues[0] = { ...cues[0], status: 'done', translatedText: '已完成' };
    cues[1] = { ...cues[1], status: 'failed', errorMessage: '此前失败' };
    cues[2] = { ...cues[2], status: 'failed', errorMessage: '此前失败' };
    cues[3] = { ...cues[3], status: 'done', translatedText: '已完成' };
    cues[4] = { ...cues[4], status: 'done', translatedText: '已完成' };
    cues[5] = { ...cues[5], status: 'done', translatedText: '已完成' };
    cues[6] = { ...cues[6], status: 'failed', errorMessage: '此前失败' };

    const userContents: string[] = [];
    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: {
        ...BASE_SETTINGS,
        contextLines: 0,
        contextAfterLines: 2,
      },
      batchSize: 2,
      callLlm: async (messages) => {
        const user = messages[messages.length - 1].content;
        userContents.push(user);
        return translateLines(extractRequestedLines(user));
      },
    });

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    // 待翻索引分组：[2,3] 与 [7]。
    expect(userContents).toHaveLength(2);

    const firstUser = userContents[0];
    const afterMarker = '[下文参考（仅供理解后续对话与主语指代，请勿翻译输出）]';
    const afterBlock = firstUser.slice(firstUser.indexOf(afterMarker));
    expect(afterBlock).toContain('(1) Line 4');
    expect(afterBlock).toContain('(2) Line 5');
    expect(afterBlock).not.toContain('Line 2');
    expect(afterBlock).not.toContain('Line 3');
    expect(afterBlock).not.toContain('Line 6');

    // 最后一条已无后续行：不输出越界的下文参考块。
    expect(userContents[1]).not.toContain('[下文参考');
  });

  it('默认关闭 stripFillerWords 时译文保持原样', async () => {
    const cues = Array.from({ length: 2 }, (_, i) => makeCue(i + 1));
    let capturedSystem = '';

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      callLlm: async (messages) => {
        capturedSystem = messages[0].content;
        return '<l id="1">呃 我觉得该走了</l>\n<l id="2">好的</l>';
      },
    });

    expect(capturedSystem).not.toContain(STRIP_FILLER_WORDS_PROMPT_RULE);
    expect(result.cues[0].translatedText).toBe('呃 我觉得该走了');
  });
});
