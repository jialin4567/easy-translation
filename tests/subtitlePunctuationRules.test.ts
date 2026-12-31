import { describe, expect, it } from 'vitest';
import {
  applyEnPunctuationRule,
  applySubtitleCleanup,
  applyZhPunctuationRule,
  EnPunctuationRule,
  SubtitleCleanupRule,
  ZhPunctuationRule,
} from '@/lib/subtitlePunctuationRules';
import {
  DEFAULT_TRANSLATOR_PREFERENCES,
  sanitizeTranslatorPreferences,
} from '@/modules/translator/resumeStore';
import {
  formatPreviewSourceText,
  formatTranslatedSrt,
  parseSrtForTranslation,
  TranslateCue,
} from '@/modules/translator/srtCodec';

function makeCue(partial: Partial<TranslateCue> & Pick<TranslateCue, 'originalText'>): TranslateCue {
  return {
    cueId: partial.cueId ?? 'cue-1',
    index: partial.index ?? 1,
    timecode: partial.timecode ?? '00:00:01,000 --> 00:00:02,000',
    originalText: partial.originalText,
    translatedText: partial.translatedText ?? '',
    rawTranslatedText: partial.rawTranslatedText,
    status: partial.status ?? 'done',
    errorMessage: partial.errorMessage,
  };
}

describe('applyZhPunctuationRule - golden cases aligned with Rust', () => {
  it('keep_all normalizes half-width marks and collapses duplicates', () => {
    const rule: ZhPunctuationRule = { mode: 'keep_all' };
    expect(applyZhPunctuationRule('你好,世界?!', rule)).toBe('你好，世界？！');
    expect(applyZhPunctuationRule('你好，，世界？？真的！！', rule)).toBe(
      '你好，世界？真的！',
    );
    expect(applyZhPunctuationRule('等等……我来了。。', rule)).toBe('等等……我来了。');
    expect(applyZhPunctuationRule('你好，', rule)).toBe('你好');
    expect(applyZhPunctuationRule('价格 1,000 元, 时间 12:30', rule)).toBe(
      '价格 1,000 元， 时间 12:30',
    );
    expect(applyZhPunctuationRule('第一行，\n第二行', rule)).toBe('第一行\n第二行');
  });

  it('strip_all replaces pauses and protects numbers', () => {
    const rule: ZhPunctuationRule = { mode: 'strip_all' };
    expect(applyZhPunctuationRule('你好，世界。真的吗？太好了！', rule)).toBe(
      '你好 世界 真的吗 太好了',
    );
    expect(applyZhPunctuationRule('喂，布莱恩！“别慌。”', rule)).toBe('喂 布莱恩 别慌');
    expect(applyZhPunctuationRule('你知道吗？快点。', rule)).toBe('你知道吗 快点');
    expect(applyZhPunctuationRule('“喂！”', rule)).toBe('喂');
    expect(applyZhPunctuationRule('你好？！世界', rule)).toBe('你好 世界');
    expect(applyZhPunctuationRule('你好！', rule)).toBe('你好');
    expect(applyZhPunctuationRule('喂,布莱恩!"别慌."', rule)).toBe('喂 布莱恩 别慌');
    expect(applyZhPunctuationRule('你知道吗?快点.', rule)).toBe('你知道吗 快点');
    expect(applyZhPunctuationRule('<i>“喂！”</i>', rule)).toBe('<i>喂</i>');
    expect(applyZhPunctuationRule('<i>“喂，布莱恩！”“别慌。”</i>', rule)).toBe(
      '<i>喂 布莱恩 别慌</i>',
    );
    expect(applyZhPunctuationRule('<i>“！喂”</i>', rule)).toBe('<i>喂</i>');
    expect(applyZhPunctuationRule('你好,世界;再见:好的', rule)).toBe('你好 世界 再见 好的');
    expect(applyZhPunctuationRule('圆周率 3.14，时间 12:30，数字 1,000', rule)).toBe(
      '圆周率 3.14 时间 12:30 数字 1,000',
    );
    expect(applyZhPunctuationRule('《书名》“引号”（注释）【标签】', rule)).toBe(
      '书名引号注释标签',
    );
    expect(applyZhPunctuationRule('你好。\n世界，再见', rule)).toBe('你好\n世界 再见');
  });

  it('keep_only supports full-width and half-width keep_chars', () => {
    const full: ZhPunctuationRule = { mode: 'keep_only', keepChars: '，？！' };
    expect(applyZhPunctuationRule('你好，世界？！', full)).toBe('你好，世界？！');
    expect(applyZhPunctuationRule('你好。世界《书》', full)).toBe('你好 世界书');
    expect(applyZhPunctuationRule('你好，', full)).toBe('你好');

    const excludedMarks: ZhPunctuationRule = { mode: 'keep_only', keepChars: '，' };
    expect(applyZhPunctuationRule('你好？世界！', excludedMarks)).toBe('你好 世界');
    expect(applyZhPunctuationRule('你好？', excludedMarks)).toBe('你好');
    expect(applyZhPunctuationRule('{\\i1}（快点?）{\\i0}', excludedMarks)).toBe(
      '{\\i1}快点{\\i0}',
    );

    const protectedOnly: ZhPunctuationRule = { mode: 'keep_only', keepChars: '？！' };
    expect(applyZhPunctuationRule('3.14，12:30，1,000', protectedOnly)).toBe(
      '3.14 12:30 1,000',
    );

    const half: ZhPunctuationRule = { mode: 'keep_only', keepChars: ',?!' };
    expect(applyZhPunctuationRule('你好,世界?!', half)).toBe('你好，世界？！');
    expect(applyZhPunctuationRule('你好,世界,,真的??', half)).toBe('你好，世界，真的？');
    expect(applyZhPunctuationRule('你好,世界', half)).toBe('你好，世界');
  });

  it('protects inline HTML/ASS tags and URLs', () => {
    const stripAll: ZhPunctuationRule = { mode: 'strip_all' };
    expect(applyZhPunctuationRule('<i>你好</i>，世界', stripAll)).toBe(
      '<i>你好</i> 世界',
    );
    expect(applyZhPunctuationRule('{\\an8}你好，世界', stripAll)).toBe(
      '{\\an8}你好 世界',
    );
    const keepAll: ZhPunctuationRule = { mode: 'keep_all' };
    expect(applyZhPunctuationRule('打开 https://example.com/a?q=1 现在?', keepAll)).toBe(
      '打开 https://example.com/a?q=1 现在？',
    );
  });
});

describe('applyEnPunctuationRule - golden cases aligned with Rust', () => {
  it('keep_all normalizes spacing around punctuation', () => {
    const keepAll: EnPunctuationRule = { mode: 'keep_all' };
    expect(applyEnPunctuationRule('What ?  Really !', keepAll)).toBe('What? Really!');
    expect(applyEnPunctuationRule("don't  stop", keepAll)).toBe("don't stop");
  });

  it('strip_all removes punctuation and protects contractions/numbers', () => {
    const stripAll: EnPunctuationRule = { mode: 'strip_all' };
    expect(applyEnPunctuationRule('Hello, world!', stripAll)).toBe('Hello world');
    expect(applyEnPunctuationRule("don't ask, I'm sure", stripAll)).toBe(
      "don't ask I'm sure",
    );
    expect(applyEnPunctuationRule('wait--what', stripAll)).toBe('wait what');
    expect(applyEnPunctuationRule('a,b', stripAll)).toBe('a b');
    expect(applyEnPunctuationRule('no...way', stripAll)).toBe('no way');
    expect(applyEnPunctuationRule("'hello'", stripAll)).toBe('hello');
    expect(applyEnPunctuationRule('3.14 at 12:30 costs 1,000', stripAll)).toBe(
      '3.14 at 12:30 costs 1,000',
    );
    expect(applyEnPunctuationRule('Hello! Really?\nNext, line', stripAll)).toBe(
      'Hello Really\nNext line',
    );
    expect(applyEnPunctuationRule('Hello !  World ?', stripAll)).toBe('Hello World');
  });

  it('keep_only retains allowed marks and trims space before !/?', () => {
    const keepOnly: EnPunctuationRule = { mode: 'keep_only', keepChars: '!?' };
    expect(applyEnPunctuationRule('Hello ! Really ?', keepOnly)).toBe('Hello! Really?');
    expect(applyEnPunctuationRule("don't,stop! now;go?", keepOnly)).toBe(
      "don't stop! now go?",
    );
  });

  it('respects preserveContractionApostrophe and replaceSeparatorsWithSpace toggles', () => {
    const noPreserve: EnPunctuationRule = {
      mode: 'strip_all',
      preserveContractionApostrophe: false,
    };
    expect(applyEnPunctuationRule("don't", noPreserve)).toBe('dont');

    const noSpace: EnPunctuationRule = {
      mode: 'strip_all',
      replaceSeparatorsWithSpace: false,
    };
    expect(applyEnPunctuationRule('wait--what a,b', noSpace)).toBe('waitwhat ab');

    const keepAllNoSpace: EnPunctuationRule = {
      mode: 'keep_all',
      replaceSeparatorsWithSpace: false,
    };
    expect(applyEnPunctuationRule('What ?  yes', keepAllNoSpace)).toBe('What ? yes');
  });

  it('protects inline tags and URLs', () => {
    const stripAll: EnPunctuationRule = { mode: 'strip_all' };
    expect(applyEnPunctuationRule('<i>Hello,</i> world!', stripAll)).toBe(
      '<i>Hello</i> world',
    );
    // 与 Rust protected_text_regex 对齐：ASCII 标点属于 URL 字符集，整体受保护
    expect(applyEnPunctuationRule('see https://example.com/a?b=1!', stripAll)).toBe(
      'see https://example.com/a?b=1!',
    );
    expect(applyEnPunctuationRule('看 https://example.com/a，世界！', stripAll)).toBe(
      '看 https://example.com/a世界',
    );
  });
});

describe('Rust Unicode parity', () => {
  it('aligns White_Space (NEL) and Alphabetic (combining marks) with Rust', () => {
    expect(applyZhPunctuationRule('甲，\u0085', { mode: 'keep_all' })).toBe('甲\u0085');
    expect(applyZhPunctuationRule('甲，\u0085', { mode: 'strip_all' })).toBe('甲');
    expect(applyEnPunctuationRule("\u05D0\u05B0'\u05D1", { mode: 'strip_all' })).toBe(
      "\u05D0\u05B0'\u05D1",
    );
    expect(applySubtitleCleanup('<i\u0085class=x>Hello</i>', { stripHtmlTags: true })).toBe(
      'Hello',
    );
    expect(
      applyEnPunctuationRule('https://example.com\u0085?!', { mode: 'strip_all' }),
    ).toBe('https://example.com\u0085');
  });
});

describe('applySubtitleCleanup - golden cases aligned with Rust', () => {
  it('strips HTML tags while preserving math comparison and unclosed braces', () => {
    const html: SubtitleCleanupRule = { stripHtmlTags: true };
    expect(applySubtitleCleanup('<i>Hi</i> <b>there</b>', html)).toBe('Hi there');
    expect(applySubtitleCleanup('<font color="red">x</font>', html)).toBe('x');
    expect(applySubtitleCleanup('a < b', html)).toBe('a < b');
    expect(applySubtitleCleanup('<s>old</s><u>new</u><br/>next', html)).toBe('oldnewnext');
  });

  it('strips closed ASS override blocks but preserves unclosed brace', () => {
    const ass: SubtitleCleanupRule = { stripAssTags: true };
    expect(applySubtitleCleanup('{\\an8}Text {\\i1}tail', ass)).toBe('Text tail');
    expect(applySubtitleCleanup('{\\pos(100,200)}x', ass)).toBe('x');
    expect(applySubtitleCleanup('{\\an8 unclosed', ass)).toBe('{\\an8 unclosed');
  });

  it('collapses lines and trims', () => {
    const collapse: SubtitleCleanupRule = { collapseLines: true };
    expect(applySubtitleCleanup('第一行\n第二行', collapse)).toBe('第一行 第二行');
    expect(applySubtitleCleanup('line one\r\n  line two ', collapse)).toBe(
      'line one line two',
    );
  });
});

describe('formatTranslatedSrt - unified rules integration', () => {
  it('applies cleanup + zh/en rules and keeps bilingual strictly 1 ZH + 1 EN line', () => {
    const cue = makeCue({
      originalText: '{\\an8}<i>Hello,</i>\n<i>world!</i>',
      rawTranslatedText: '{\\an8}<i>你好，</i>\n<i>世界！</i>',
      translatedText: '{\\an8}<i>你好，</i>\n<i>世界！</i>',
    });
    const out = formatTranslatedSrt([cue], 'bilingual', {
      cleanup: { stripHtmlTags: true, stripAssTags: true, collapseLines: true },
      zhPunctuation: { mode: 'keep_all' },
      enPunctuation: { mode: 'keep_only', keepChars: '!?' },
    });
    expect(out).toContain('你好， 世界！\nHello world!');
    const bodyLines = out.split('\n').filter((line) => line.length > 0);
    // 序号 + 时间码 + 2 行正文
    expect(bodyLines).toHaveLength(4);
  });

  it('collapses multi-line ZH and multi-line EN into strict 2-line bilingual cue', () => {
    const cue = makeCue({
      originalText: 'Line one\nLine two',
      rawTranslatedText: '第一行\n第二行',
    });
    const out = formatTranslatedSrt([cue], 'bilingual', {
      cleanup: { collapseLines: true },
    });
    expect(out).toContain('第一行 第二行\nLine one Line two');
  });

  it('applies rules to manual translatedText without rawTranslatedText', () => {
    const cue = makeCue({
      originalText: 'Hello, world?',
      translatedText: '你好，世界？',
    });
    const out = formatTranslatedSrt([cue], 'bilingual', {
      zhPunctuation: { mode: 'keep_all' },
      enPunctuation: { mode: 'strip_all' },
    });
    expect(out).toContain('你好，世界？\nHello world');
  });

  it('keeps backwards compatibility when rule options are omitted', () => {
    const cue = makeCue({
      originalText: 'Hello, world?',
      rawTranslatedText: '你好，世界？',
      translatedText: '你好，世界？',
    });
    const out = formatTranslatedSrt([cue], 'bilingual', { targetLanguage: '简体中文' });
    expect(out).toContain('你好 世界\nHello, world?');
  });

  it('ASS cleanup with positioned cues does not re-inject stripped tags', () => {
    const cue = makeCue({
      originalText: '{\\an8}Hello',
      translatedText: '你好',
    });
    const stripped = formatTranslatedSrt([cue], 'bilingual', {
      stripBilingualForPositioned: true,
      positionedLineKeep: 'target',
      cleanup: { stripAssTags: true },
    });
    expect(stripped).not.toContain('{\\an8}');
    expect(stripped).toContain('你好');

    const preserved = formatTranslatedSrt([cue], 'bilingual', {
      stripBilingualForPositioned: true,
      positionedLineKeep: 'target',
      cleanup: { stripAssTags: false },
    });
    expect(preserved).toContain('{\\an8}你好');
  });

  it('empty cleaned bilingual side: never emits a blank line after stripping', () => {
    const cues = [
      makeCue({
        cueId: 'cue-1',
        index: 1,
        timecode: '00:00:01,000 --> 00:00:02,000',
        originalText: '?!',
        rawTranslatedText: '怎么了',
        translatedText: '怎么了',
      }),
      makeCue({
        cueId: 'cue-2',
        index: 2,
        timecode: '00:00:02,000 --> 00:00:03,000',
        originalText: 'Hello',
        rawTranslatedText: '你好',
        translatedText: '你好',
      }),
    ];
    for (const bilingualOrder of ['targetFirst', 'originalFirst'] as const) {
      const out = formatTranslatedSrt(cues, 'bilingual', {
        bilingualOrder,
        enPunctuation: { mode: 'strip_all' },
      });
      const reparsed = parseSrtForTranslation(out);
      expect(reparsed).toHaveLength(2);
      expect(reparsed[0].originalText).toBe('怎么了');
      expect(out).not.toContain('00:00:02,000\n\n');
    }
  });

  it('preview and export source parity', () => {
    const rawOriginal = '<i>Hello, world!</i>';
    const enabledOptions = {
      cleanup: { stripHtmlTags: true },
      enPunctuation: { mode: 'strip_all' as const },
    };
    const previewEnabled = formatPreviewSourceText(rawOriginal, enabledOptions);
    expect(previewEnabled).toBe('Hello world');
    const cue = makeCue({ originalText: rawOriginal, translatedText: '你好' });
    const exportedEnabled = formatTranslatedSrt([cue], 'bilingual', enabledOptions);
    expect(exportedEnabled).toContain(`${previewEnabled}\n`);
    expect(exportedEnabled).toContain('\nHello world\n');

    const disabledOptions = {};
    expect(formatPreviewSourceText(rawOriginal, disabledOptions)).toBe(rawOriginal);
    const exportedDisabled = formatTranslatedSrt([cue], 'bilingual', disabledOptions);
    expect(exportedDisabled).toContain(rawOriginal);
  });

  it('legacy workspace defaults keep legacy behavior and do not enable new rules', () => {
    const legacyPrefs = sanitizeTranslatorPreferences(
      {
        exportMode: 'bilingual',
        targetLanguage: '简体中文',
        postRemoveChars: '',
      },
      DEFAULT_TRANSLATOR_PREFERENCES,
    );
    expect(legacyPrefs.punctuationRulesEnabled).toBe(false);
    const formatOptions = {
      bilingualOrder: legacyPrefs.bilingualOrder,
      stripBilingualForPositioned: legacyPrefs.stripBilingualForPositioned,
      positionedTagScope: legacyPrefs.positionedTagScope,
      positionedLineKeep: legacyPrefs.positionedLineKeep,
      postRemoveChars: legacyPrefs.postRemoveChars,
      targetLanguage: legacyPrefs.targetLanguage,
      stripFillerWords: legacyPrefs.stripFillerWords,
      ...(legacyPrefs.punctuationRulesEnabled
        ? {
            cleanup: legacyPrefs.cleanupRule,
            zhPunctuation: legacyPrefs.zhPunctuationRule,
            enPunctuation: legacyPrefs.enPunctuationRule,
          }
        : {}),
    };

    const zhCue = makeCue({
      originalText: 'Hello, world?',
      rawTranslatedText: '你好，世界？',
      translatedText: '你好，世界？',
    });
    const zhOut = formatTranslatedSrt([zhCue], 'bilingual', formatOptions);
    expect(zhOut).toContain('你好 世界\nHello, world?');

    const whatCue = makeCue({
      cueId: 'cue-2',
      index: 2,
      originalText: 'What ?',
      rawTranslatedText: '什么',
      translatedText: '什么',
    });
    const whatOut = formatTranslatedSrt([whatCue], 'bilingual', formatOptions);
    expect(whatOut).toContain('What ?');
    expect(whatOut).not.toContain('What?');
  });
});

describe('TranslatorPreferences - rule preference normalization', () => {
  it('provides safe defaults for legacy local storage without rule fields', () => {
    const prefs = sanitizeTranslatorPreferences({}, DEFAULT_TRANSLATOR_PREFERENCES);
    expect(prefs.punctuationRulesEnabled).toBe(false);
    expect(prefs.zhPunctuationRule).toEqual({ mode: 'keep_all' });
    expect(prefs.enPunctuationRule).toEqual({
      mode: 'keep_all',
      preserveContractionApostrophe: true,
      replaceSeparatorsWithSpace: true,
    });
    expect(prefs.cleanupRule).toEqual({
      stripHtmlTags: false,
      stripAssTags: false,
      collapseLines: false,
    });
  });

  it('normalizes persisted rule preferences and rejects invalid values', () => {
    const prefs = sanitizeTranslatorPreferences(
      {
        punctuationRulesEnabled: true,
        zhPunctuationRule: { mode: 'keep_only', keepChars: '，？！' },
        enPunctuationRule: {
          mode: 'bogus' as never,
          keepChars: '!?',
          preserveContractionApostrophe: 'yes' as never,
          replaceSeparatorsWithSpace: false,
        },
        cleanupRule: {
          stripHtmlTags: true,
          stripAssTags: 'no' as never,
          collapseLines: true,
        },
      },
      DEFAULT_TRANSLATOR_PREFERENCES,
    );
    expect(prefs.punctuationRulesEnabled).toBe(true);
    expect(prefs.zhPunctuationRule).toEqual({ mode: 'keep_only', keepChars: '，？！' });
    expect(prefs.enPunctuationRule).toEqual({
      mode: 'keep_all',
      keepChars: '!?',
      preserveContractionApostrophe: true,
      replaceSeparatorsWithSpace: false,
    });
    expect(prefs.cleanupRule).toEqual({
      stripHtmlTags: true,
      stripAssTags: false,
      collapseLines: true,
    });
  });
});
