import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import { buildLlmPayload, LlmRequestError } from '@/lib/llm/llmClient';
import { parseSRT, splitCue } from '@/modules/ass-converter/assEngine';
import { runTranslationBatches } from '@/modules/translator/batchRunner';
import {
  BUILTIN_PROMPT_TEMPLATES,
  getBuiltInPromptById,
  LEGACY_BUILTIN_PROMPT_CONTENT,
  loadPromptTemplateStore,
  PROMPT_TEMPLATES_STORAGE_KEY,
  PromptTemplate,
  savePromptTemplateStore,
} from '@/modules/translator/promptPresets';
import {
  applyPostRemoveChars,
  DEFAULT_TRANSLATION_SYSTEM_PROMPT,
  LOCKED_ALIGNMENT_PROTOCOL_RULES,
  normalizeTranslatedEllipsis,
  parseAndValidateTranslationResponse,
  prepareTranslationBatch,
  TranslationPromptSettings,
} from '@/modules/translator/protocol';
import {
  formatTranslatedSrt,
  parseSrtForTranslation,
  protectInlineTags,
  validateAndRestoreInlineTags,
} from '@/modules/translator/srtCodec';

const SAMPLE_SRT = `1
00:00:01,000 --> 00:00:03,000
{\\an8}Hello world,
how are you?

2
00:00:04,000 --> 00:00:06,500
<i>Wait for me!</i>

3
00:00:07,000 --> 00:00:09,000
We need to leave now.

4
00:00:10,000 --> 00:00:12,000
See you tomorrow.
`;

const BASE_SETTINGS: TranslationPromptSettings = {
  targetLanguage: '简体中文',
  systemPrompt: DEFAULT_TRANSLATION_SYSTEM_PROMPT,
  glossary: '',
  contextLines: 2,
};

function makeSeqIdGen() {
  let n = 0;
  return () => `cue-${++n}`;
}

function extractRequestedLines(userContent: string): Array<{ id: number; text: string }> {
  const lines: Array<{ id: number; text: string }> = [];
  for (const m of userContent.matchAll(/<l id="(\d+)">([\s\S]*?)<\/l>/g)) {
    lines.push({ id: Number.parseInt(m[1], 10), text: m[2] });
  }
  return lines;
}

function translateMockLine(item: { id: number; text: string }): string {
  const placeholders = item.text.match(/\{\{T\d+\}\}/g) ?? [];
  return `<l id="${item.id}">${placeholders.join('')}译文${item.id}</l>`;
}

describe('srtCodec - inline tag protection & bilingual normalization', () => {
  it('protects ASS/HTML inline tags and restores only on 100% exact placeholder match', () => {
    const protectedText = protectInlineTags('{\\an8}<i>Hello</i> <font color="#ff0">there</font>');
    expect(protectedText.maskedText).toBe('{{T0}}{{T1}}Hello{{T2}} {{T3}}there{{T4}}');
    expect(protectedText.tokens).toEqual(['{\\an8}', '<i>', '</i>', '<font color="#ff0">', '</font>']);

    const ok = validateAndRestoreInlineTags(
      '{{T0}}{{T1}}你好{{T2}} {{T3}}那里{{T4}}',
      protectedText.tokens,
    );
    expect(ok.ok).toBe(true);
    expect(ok.restoredText).toBe('{\\an8}<i>你好</i> <font color="#ff0">那里</font>');

    const missing = validateAndRestoreInlineTags('{{T0}}你好{{T2}} {{T3}}那里{{T4}}', protectedText.tokens);
    expect(missing.ok).toBe(false);

    const dup = validateAndRestoreInlineTags(
      '{{T0}}{{T0}}{{T1}}你好{{T2}} {{T3}}那里{{T4}}',
      protectedText.tokens,
    );
    expect(dup.ok).toBe(false);

    const unknown = validateAndRestoreInlineTags(
      '{{T0}}{{T1}}你好{{T2}} {{T3}}那里{{T4}}{{T5}}',
      protectedText.tokens,
    );
    expect(unknown.ok).toBe(false);
  });

  it('normalizes bilingual output to strictly 2 lines and keeps failed cues single-line for Step 3 splitCue()', () => {
    const cues = parseSrtForTranslation(SAMPLE_SRT, makeSeqIdGen());
    cues[0].translatedText = '{\\an8}你好世界，\n你还好吗？';
    cues[0].status = 'done';
    cues[1].translatedText = '<i>等等我！</i>';
    cues[1].status = 'done';
    // Cue 3 fails translation -> retains original single-line English
    cues[2].translatedText = '';
    cues[2].status = 'failed';
    cues[2].errorMessage = 'mock failure';
    cues[3].translatedText = '明天见。';
    cues[3].status = 'done';

    const srtOut = formatTranslatedSrt(cues, 'bilingual');
    const parsedByAss = parseSRT(srtOut);
    expect(parsedByAss).toHaveLength(4);

    // Cue 1: multi-line original & multi-line translation collapsed to exact 2 lines
    expect(parsedByAss[0].lines).toHaveLength(2);
    expect(splitCue(parsedByAss[0])).toEqual({
      zh: '{\\an8}你好世界， 你还好吗？',
      other: '{\\an8}Hello world, how are you?',
    });

    // Cue 2: exact 2 lines
    expect(parsedByAss[1].lines).toHaveLength(2);
    expect(splitCue(parsedByAss[1])).toEqual({
      zh: '<i>等等我！</i>',
      other: '<i>Wait for me!</i>',
    });

    // Cue 3 (failed): strictly 1 line of English -> splitCue classifies into `other`, zh is null
    expect(parsedByAss[2].lines).toHaveLength(1);
    expect(splitCue(parsedByAss[2])).toEqual({
      zh: null,
      other: 'We need to leave now.',
    });

    // Cue 4: unaffected, zero alignment drift
    expect(parsedByAss[3].lines).toHaveLength(2);
    expect(splitCue(parsedByAss[3])).toEqual({
      zh: '明天见。',
      other: 'See you tomorrow.',
    });
  });
});

describe('protocol & batchRunner - 3-branch error degradation', () => {
  it('detects missing lines, duplicate IDs, and missing placeholders in response validation', () => {
    const cues = parseSrtForTranslation(SAMPLE_SRT, makeSeqIdGen()).slice(0, 2);
    const prepared = prepareTranslationBatch(cues, [], BASE_SETTINGS);

    const missingLine = parseAndValidateTranslationResponse('<l id="1">{{T0}}你好世界</l>', prepared.items);
    expect(missingLine.ok).toBe(false);
    if (!missingLine.ok) expect(missingLine.errorType).toBe('COUNT_MISMATCH');

    const dupId = parseAndValidateTranslationResponse(
      '<l id="1">{{T0}}你好</l>\n<l id="1">{{T0}}再见</l>',
      prepared.items,
    );
    expect(dupId.ok).toBe(false);
    if (!dupId.ok) expect(dupId.errorType).toBe('DUPLICATE_ID');

    const missingTag = parseAndValidateTranslationResponse(
      '<l id="1">你好世界</l>\n<l id="2">{{T0}}等等我！{{T1}}</l>',
      prepared.items,
    );
    expect(missingTag.ok).toBe(false);
    if (!missingTag.ok) expect(missingTag.errorType).toBe('PLACEHOLDER_MISMATCH');
  });

  it('retries protocol/placeholder failures twice then bisects down to single-cue fallback', async () => {
    const cues = parseSrtForTranslation(SAMPLE_SRT, makeSeqIdGen());

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 4,
      maxProtocolRetries: 2,
      timeoutBackoffMs: 0,
      sleep: async () => {},
      callLlm: async (messages) => {
        const userMsg = messages[messages.length - 1].content;
        const reqLines = extractRequestedLines(userMsg);
        // Batch of 4: simulate model dropping line 4 (count mismatch)
        if (reqLines.length === 4) {
          return reqLines.slice(0, 3).map(translateMockLine).join('\n');
        }
        // Any batch containing cue 2 ("Wait for me!"): drop {{T1}} placeholder to force degradation to single cue
        if (reqLines.some((l) => l.text.includes('Wait for me!'))) {
          return reqLines
            .map((l) => {
              if (l.text.includes('Wait for me!')) {
                return `<l id="${l.id}">{{T0}}等等我！</l>`; // intentionally missing {{T1}}
              }
              return translateMockLine(l);
            })
            .join('\n');
        }
        return reqLines.map(translateMockLine).join('\n');
      },
    });

    expect(result.stats.protocolRetries).toBeGreaterThanOrEqual(4);
    expect(result.stats.protocolSplits).toBeGreaterThanOrEqual(2);
    expect(result.stats.payload413Splits).toBe(0);
    expect(result.stats.timeout504Splits).toBe(0);

    // Cue 2 fails cleanly while cues 1, 3, 4 succeed
    expect(result.cues[0].status).toBe('done');
    expect(result.cues[0].translatedText).toContain('{\\an8}');
    expect(result.cues[1].status).toBe('failed');
    expect(result.cues[1].errorMessage).toContain('样式标签校验失败');
    expect(result.cues[2].status).toBe('done');
    expect(result.cues[3].status).toBe('done');
  });

  it('handles HTTP 413 by directly bisecting without consuming protocol or timeout retries', async () => {
    const cues = parseSrtForTranslation(SAMPLE_SRT, makeSeqIdGen());

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 4,
      maxProtocolRetries: 2,
      maxTimeoutRetries: 2,
      timeoutBackoffMs: 0,
      sleep: async () => {},
      callLlm: async (messages) => {
        const userMsg = messages[messages.length - 1].content;
        const reqLines = extractRequestedLines(userMsg);
        // Simulate HTTP 413 whenever batch has > 2 items
        if (reqLines.length > 2) {
          throw new LlmRequestError(413, 'PAYLOAD_TOO_LARGE', 'Body exceeds 2MB');
        }
        // Also simulate single-cue 413 for cue 4 to verify immediate abort with guidance
        if (reqLines.some((l) => l.text.includes('See you tomorrow.'))) {
          throw new LlmRequestError(413, 'PAYLOAD_TOO_LARGE', 'Body exceeds 2MB');
        }
        return reqLines.map(translateMockLine).join('\n');
      },
    });

    // Crucial invariant: 413 MUST NOT consume protocolRetries or timeoutRetries
    expect(result.stats.protocolRetries).toBe(0);
    expect(result.stats.timeoutRetries).toBe(0);
    expect(result.stats.payload413Splits).toBeGreaterThanOrEqual(2);

    expect(result.cues[0].status).toBe('done');
    expect(result.cues[1].status).toBe('done');
    expect(result.cues[2].status).toBe('done');
    expect(result.cues[3].status).toBe('failed');
    expect(result.cues[3].errorMessage).toContain('提示词');
  });

  it('handles HTTP 504 with independent timeout retry budget, then bisects and gives tuning hint on single-cue timeout', async () => {
    const cues = parseSrtForTranslation(SAMPLE_SRT, makeSeqIdGen());
    let batchOf4Calls = 0;

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 4,
      maxProtocolRetries: 2,
      maxTimeoutRetries: 2,
      timeoutBackoffMs: 0,
      sleep: async () => {},
      callLlm: async (messages) => {
        const userMsg = messages[messages.length - 1].content;
        const reqLines = extractRequestedLines(userMsg);
        // Batch of 4 always times out -> exhausts 2 independent timeout retries -> bisects into 2 + 2
        if (reqLines.length === 4) {
          batchOf4Calls++;
          throw new LlmRequestError(504, 'GATEWAY_TIMEOUT', 'Upstream timeout');
        }
        // Cue 3 always times out even when single -> gives LLM_PROXY_TIMEOUT_MS hint
        if (reqLines.some((l) => l.text.includes('We need to leave now.'))) {
          throw new LlmRequestError(504, 'GATEWAY_TIMEOUT', 'Upstream timeout');
        }
        return reqLines.map(translateMockLine).join('\n');
      },
    });

    // 1 initial + 2 timeout retries on batch of 4
    expect(batchOf4Calls).toBe(3);
    // Crucial invariant: 504 MUST NOT consume protocolRetries
    expect(result.stats.protocolRetries).toBe(0);
    expect(result.stats.timeoutRetries).toBeGreaterThanOrEqual(4);
    expect(result.stats.timeout504Splits).toBeGreaterThanOrEqual(2);

    expect(result.cues[0].status).toBe('done');
    expect(result.cues[1].status).toBe('done');
    expect(result.cues[2].status).toBe('failed');
    expect(result.cues[2].errorMessage).toContain('LLM_PROXY_TIMEOUT_MS');
    expect(result.cues[3].status).toBe('done');
  });
});

describe('multi-genre prompts, locked alignment rules, sendSystemPrompt & postRemoveChars', () => {
  it('provides distinct built-in genre prompts and always auto-appends locked alignment rules', () => {
    const names = BUILTIN_PROMPT_TEMPLATES.map((t) => t.name);
    expect(names).toContain('欧美电影');
    expect(names).toContain('欧美剧集');
    expect(names).toContain('日韩剧集');
    expect(names).toContain('日韩电影');
    expect(names).toContain('日本动漫');
    expect(names).toContain('通用影视 / 纪录片');

    const cues = parseSrtForTranslation(SAMPLE_SRT, makeSeqIdGen()).slice(0, 1);
    const prepared = prepareTranslationBatch(cues, [], {
      sourceLanguage: '日语',
      targetLanguage: '简体中文',
      systemPrompt: '只写日剧风格要求，完全不提 XML 标签格式。',
      glossary: '',
      contextLines: 0,
    });

    const sysContent = prepared.messages[0].content;
    expect(sysContent).toContain('只写日剧风格要求');
    expect(sysContent).toContain('源语言：日语 -> 目标语言：简体中文');
    expect(sysContent).toContain(LOCKED_ALIGNMENT_PROTOCOL_RULES);
    expect(sysContent).toContain('<l id="编号">');
    expect(sysContent).toContain('{{T0}}');
  });

  it('merges system prompt into user message when sendSystemPrompt is false and respects maxTokens', () => {
    const messages = [
      { role: 'system' as const, content: '你是日剧翻译专家。' },
      { role: 'user' as const, content: '<l id="1">おはよう</l>' },
    ];

    const chatNoSys = buildLlmPayload('https://api.example.com/v1/chat/completions', messages, {
      model: 'gemma-3-27b',
      temperature: 0.3,
      maxTokens: 4096,
      sendSystemPrompt: false,
    });
    const chatMessages = chatNoSys.messages as Array<{ role: string; content: string }>;
    expect(chatMessages).toHaveLength(1);
    expect(chatMessages[0].role).toBe('user');
    expect(chatMessages[0].content).toContain('你是日剧翻译专家。');
    expect(chatMessages[0].content).toContain('<l id="1">おはよう</l>');
    expect(chatNoSys.max_tokens).toBe(4096);

    const chatUnlimited = buildLlmPayload('https://api.example.com/v1/chat/completions', messages, {
      model: 'deepseek-chat',
      temperature: 0.3,
      maxTokens: 0,
      sendSystemPrompt: true,
    });
    expect(chatUnlimited.max_tokens).toBeUndefined();
    expect((chatUnlimited.messages as Array<{ role: string }>)[0].role).toBe('system');

    const responsesPayload = buildLlmPayload('https://api.example.com/v1/responses', messages, {
      model: 'gpt-4.1-mini',
      maxTokens: 2048,
      sendSystemPrompt: false,
    });
    expect(responsesPayload.instructions).toBeUndefined();
    expect(responsesPayload.max_output_tokens).toBe(2048);
    const respInput = responsesPayload.input as Array<{ role: string; content: string }>;
    expect(respInput[0].content).toContain('你是日剧翻译专家。');
  });

  it('strips postRemoveChars from translated prose while preserving ASS/HTML inline tags', () => {
    const cleaned = applyPostRemoveChars('{\\an8}<i>你好，世界。</i>', '。，<>\\{}');
    expect(cleaned).toBe('{\\an8}<i>你好世界</i>');
  });
});

describe('normalizeTranslatedEllipsis - 禁止无中生有补省略号', () => {
  it('strips model-added ellipsis when source has no ellipsis or interruption marker', () => {
    expect(normalizeTranslatedEllipsis('你好......', 'Hello')).toBe('你好');
    expect(normalizeTranslatedEllipsis('你好……', 'Hello')).toBe('你好');
    expect(normalizeTranslatedEllipsis('走吧 ', 'And uh')).toBe('走吧 ');
    expect(normalizeTranslatedEllipsis('Or sleep or……', 'Or sleep or')).toBe('Or sleep or');
  });

  it('normalizes to Chinese ellipsis when source really contains ... / -- / —', () => {
    expect(normalizeTranslatedEllipsis('等等...', 'Wait...')).toBe('等等……');
    expect(normalizeTranslatedEllipsis('等等......', 'Wait --')).toBe('等等……');
    expect(normalizeTranslatedEllipsis('等等...', 'Wait—')).toBe('等等……');
    expect(normalizeTranslatedEllipsis('等等…', 'Wait…')).toBe('等等……');
  });

  it('protects ASS/HTML inline tags and closing music notes while stripping tails', () => {
    expect(normalizeTranslatedEllipsis('{\\an8}你好……♪', '{\\an8}Hello')).toBe('{\\an8}你好♪');
    expect(normalizeTranslatedEllipsis('<i>你好......</i>', '<i>Hello</i>')).toBe('<i>你好</i>');
    expect(normalizeTranslatedEllipsis('{\\an8}你好......', '{\\an8}Hello')).toBe('{\\an8}你好');
    // 尾部 ASS 闭合标签与 ♩/♬ 也必须视作装饰，省略号要干净剥离。
    expect(normalizeTranslatedEllipsis('{\\i1}你好……{\\i0}', '{\\i1}Hello{\\i0}')).toBe(
      '{\\i1}你好{\\i0}',
    );
    expect(normalizeTranslatedEllipsis('你好……♩', 'Hello')).toBe('你好♩');
    expect(normalizeTranslatedEllipsis('你好……♬', 'Hello')).toBe('你好♬');
  });

  it('does not force Chinese ellipsis for non-Chinese target languages', () => {
    expect(normalizeTranslatedEllipsis('Wait...', 'Wait...', 'English')).toBe('Wait...');
    // 原文没有省略号时仍要避免模型乱加英文省略号。
    expect(normalizeTranslatedEllipsis('Hello...', 'Hello', 'English')).toBe('Hello');
    expect(normalizeTranslatedEllipsis('Wait...', 'Wait...', '简体中文')).toBe('Wait……');
  });

  it('does not strip ellipsis in the middle of a sentence', () => {
    expect(normalizeTranslatedEllipsis('等等……我马上来', 'Wait... I am coming')).toBe(
      '等等……我马上来',
    );
  });

  it('applies ellipsis guard through the batch runner result write-back', async () => {
    const cues = [
      {
        cueId: 'no-marker',
        index: 1,
        timecode: '00:00:01,000 --> 00:00:02,000',
        originalText: 'Hello',
        translatedText: '',
        status: 'pending' as const,
      },
      {
        cueId: 'with-marker',
        index: 2,
        timecode: '00:00:03,000 --> 00:00:04,000',
        originalText: 'Wait...',
        translatedText: '',
        status: 'pending' as const,
      },
    ];

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: { ...BASE_SETTINGS, contextLines: 0 },
      batchSize: 2,
      callLlm: async (messages) => {
        const reqLines = extractRequestedLines(messages[messages.length - 1].content);
        return reqLines
          .map((line) =>
            line.text.includes('Wait')
              ? `<l id="${line.id}">等等......</l>`
              : `<l id="${line.id}">你好......</l>`,
          )
          .join('\n');
      },
    });

    expect(result.cues[0].translatedText).toBe('你好');
    expect(result.cues[1].translatedText).toBe('等等……');
  });
});

class MemoryStorage {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

const NEW_GENRE_PROMPT_IDS = ['western-movie', 'western-series', 'jp-kr-series', 'jp-kr-movie'];
const EXPECTED_BUILTIN_ORDER = [
  'western-movie',
  'western-series',
  'jp-kr-series',
  'jp-kr-movie',
  'jp-anime',
  'general-cinema',
];

function seedLegacyStore(options?: { modified?: Record<string, string> }): MemoryStorage {
  const modified = options?.modified ?? {};
  const legacyTemplates: PromptTemplate[] = [
    'western-movie',
    'western-series',
    'jp-drama',
    'jp-anime',
    'kr-drama',
    'general-cinema',
  ].map((id) => {
    const legacyContent = LEGACY_BUILTIN_PROMPT_CONTENT[id];
    const builtIn = getBuiltInPromptById(id);
    const content = modified[id] ?? legacyContent ?? builtIn?.content ?? '';
    return {
      id,
      name: builtIn?.name ?? id,
      category: builtIn?.category ?? '自定义',
      description: builtIn?.description ?? '自定义翻译提示词',
      content,
      isBuiltIn: true,
    };
  });

  const storage = new MemoryStorage();
  storage.setItem(
    PROMPT_TEMPLATES_STORAGE_KEY,
    JSON.stringify({ activePromptId: 'kr-drama', templates: legacyTemplates }),
  );
  return storage;
}

describe('内置影视翻译提示词（欧美/日韩 电影与剧集）与老缓存平滑升级', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('把 4 套新影视提示词排在内置列表最前且包含全部核心业务原则', () => {
    expect(BUILTIN_PROMPT_TEMPLATES.map((t) => t.id)).toEqual(EXPECTED_BUILTIN_ORDER);
    expect(BUILTIN_PROMPT_TEMPLATES.slice(0, 4).map((t) => t.name)).toEqual([
      '欧美电影',
      '欧美剧集',
      '日韩剧集',
      '日韩电影',
    ]);

    for (const id of NEW_GENRE_PROMPT_IDS) {
      const template = getBuiltInPromptById(id);
      expect(template, `内置模板 ${id} 应存在`).toBeDefined();
      expect(template?.isBuiltIn).toBe(true);
      const content = template?.content ?? '';
      for (const keyword of [
        '神韵优先',
        '半截话',
        '标点极限简化',
        '大陆标准普通话',
        '不和谐成人台词',
        '{{T0}}',
        '<l id="N">',
        '♪',
      ]) {
        expect(content, `${id} 应包含「${keyword}」`).toContain(keyword);
      }
      // 与 <l id="N"> 批处理协议冲突的旧输出要求必须移除
      expect(content).not.toContain('只返回翻译后的字幕本身');
      expect(content).not.toContain('逐行对应输出');
    }

    // 半截话示例：英文 / 日韩各自特征
    expect(getBuiltInPromptById('western-movie')?.content).toContain('What--');
    expect(getBuiltInPromptById('western-series')?.content).toContain('Look, I didn');
    expect(getBuiltInPromptById('jp-kr-series')?.content).toContain('え--');
    expect(getBuiltInPromptById('jp-kr-series')?.content).toContain('근데--');
    expect(getBuiltInPromptById('jp-kr-movie')?.content).toContain('저기--');

    // 日韩敬语层级与称谓后缀
    const jpKrSeries = getBuiltInPromptById('jp-kr-series')?.content ?? '';
    expect(jpKrSeries).toContain('존댓말');
    expect(jpKrSeries).toContain('오빠');
    expect(jpKrSeries).toContain('さん');
    // 日韩电影额外承载独白 / 旁白 / 主题隐喻
    const jpKrMovie = getBuiltInPromptById('jp-kr-movie')?.content ?? '';
    expect(jpKrMovie).toContain('独白');
    expect(jpKrMovie).toContain('旁白');
    expect(jpKrMovie).toContain('隐喻');

    // 标点简化条款不得误删占位符与舞台提示括号
    for (const id of NEW_GENRE_PROMPT_IDS) {
      const content = getBuiltInPromptById(id)?.content ?? '';
      expect(content).toContain('「（）」');
      expect(content).toContain('不受本标点清除规则限制');
    }
  });

  it('4 套影视提示词明确禁止无中生有补省略号并统一使用中文省略号', () => {
    for (const id of NEW_GENRE_PROMPT_IDS) {
      const content = getBuiltInPromptById(id)?.content ?? '';
      expect(content).toContain('原文明确带有');
      expect(content).toContain('严禁无中生有添加');
      expect(content).toContain('……');
      expect(content).toContain('"..."');
      expect(content).toContain('And uh');
      expect(content).toContain('Or sleep or');
      expect(content).toContain('直接自然留白结束');
    }
  });

  it('老用户未魔改的旧内置模板自动升级，activePromptId 由 kr-drama 迁移到 jp-kr-series', () => {
    const storage = seedLegacyStore();
    vi.stubGlobal('window', { localStorage: storage });

    const store = loadPromptTemplateStore();

    expect(store.activePromptId).toBe('jp-kr-series');
    expect(store.templates.map((t) => t.id)).toEqual(EXPECTED_BUILTIN_ORDER);

    const westernMovie = store.templates[0];
    expect(westernMovie.content).toBe(getBuiltInPromptById('western-movie')?.content);
    expect(westernMovie.content).not.toBe(LEGACY_BUILTIN_PROMPT_CONTENT['western-movie']);

    const westernSeries = store.templates[1];
    expect(westernSeries.content).toBe(getBuiltInPromptById('western-series')?.content);

    // 旧 jp-drama / kr-drama 的未改默认项被清理，合并后的新模板补齐
    expect(store.templates.some((t) => t.id === 'jp-drama')).toBe(false);
    expect(store.templates.some((t) => t.id === 'kr-drama')).toBe(false);
    expect(getBuiltInPromptById('jp-kr-movie')).toBeDefined();
    expect(store.templates.filter((t) => t.isBuiltIn)).toHaveLength(6);
  });

  it('老用户魔改过的模板不被覆盖，旧 jp-drama 降级为自定义模板保留', () => {
    const storage = seedLegacyStore({
      modified: {
        'western-series': '我自己的美剧风格：只用短句。',
        'jp-drama': '我自己的日剧风格：保留关西腔。',
      },
    });
    vi.stubGlobal('window', { localStorage: storage });

    const store = loadPromptTemplateStore();
    const ids = store.templates.map((t) => t.id);

    // 内置模板仍按既定顺序排在最前，用户自建 / 保留项紧随其后
    expect(ids.slice(0, 6)).toEqual(EXPECTED_BUILTIN_ORDER);
    expect(ids.slice(6)).toEqual(['jp-drama']);

    const westernSeries = store.templates.find((t) => t.id === 'western-series');
    expect(westernSeries?.content).toBe('我自己的美剧风格：只用短句。');

    const keptJpDrama = store.templates.find((t) => t.id === 'jp-drama');
    expect(keptJpDrama?.content).toBe('我自己的日剧风格：保留关西腔。');
    expect(keptJpDrama?.isBuiltIn).toBe(false);

    // 未魔改的 western-movie 仍然升级为新版文案
    expect(store.templates[0].content).toBe(getBuiltInPromptById('western-movie')?.content);
    // 旧 activePromptId 依旧平滑映射（不会停留在已合并的 id 上）
    expect(store.activePromptId).toBe('jp-kr-series');
  });

  it('魔改过的 jp-drama 被选中后，二次加载仍保持选中', () => {
    const storage = seedLegacyStore({
      modified: { 'jp-drama': '我自己的日剧风格：保留关西腔。' },
    });
    const raw = JSON.parse(
      storage.getItem(PROMPT_TEMPLATES_STORAGE_KEY) as string,
    ) as { activePromptId: string; templates: PromptTemplate[] };
    raw.activePromptId = 'jp-drama';
    storage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify(raw));
    vi.stubGlobal('window', { localStorage: storage });

    const first = loadPromptTemplateStore();
    expect(first.activePromptId).toBe('jp-drama');
    expect(first.templates.find((t) => t.id === 'jp-drama')?.content).toBe(
      '我自己的日剧风格：保留关西腔。',
    );

    // 第一次加载会把魔改项降级为自定义模板；回写后二次加载不得再迁移走。
    savePromptTemplateStore(first);
    const second = loadPromptTemplateStore();
    expect(second.activePromptId).toBe('jp-drama');
    expect(second.templates.find((t) => t.id === 'jp-drama')?.content).toBe(
      '我自己的日剧风格：保留关西腔。',
    );
    expect(second.templates.find((t) => t.id === 'jp-drama')?.isBuiltIn).toBe(false);
  });

  it('合法 activePromptId 原样保留，用户自建模板不会被内置模板挤掉', () => {
    const storage = seedLegacyStore();
    const raw = JSON.parse(
      storage.getItem(PROMPT_TEMPLATES_STORAGE_KEY) as string,
    ) as { activePromptId: string; templates: PromptTemplate[] };
    raw.activePromptId = 'jp-anime';
    raw.templates.push({
      id: 'my-custom',
      name: '我的自定义',
      category: '自定义',
      description: '自定义翻译提示词',
      content: '把我的台词翻译得简短有力。',
      isBuiltIn: false,
    });
    storage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify(raw));
    vi.stubGlobal('window', { localStorage: storage });

    const store = loadPromptTemplateStore();
    expect(store.activePromptId).toBe('jp-anime');
    expect(store.templates.map((t) => t.id).slice(0, 6)).toEqual(EXPECTED_BUILTIN_ORDER);
    expect(store.templates[6].id).toBe('my-custom');
    expect(store.templates[6].content).toBe('把我的台词翻译得简短有力。');
  });
});
