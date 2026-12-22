import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PROMPT_TEMPLATES,
  getBuiltInPromptById,
  isBuiltInPromptModified,
  loadPromptTemplateStore,
  PROMPT_TEMPLATES_STORAGE_KEY,
  STRIP_FILLER_WORDS_PROMPT_RULE,
} from '@/modules/translator/promptPresets';
import {
  applyConservativeFillerCleanup,
  finalizeTranslatedText,
  formatTranslatedSrt,
  normalizeChinesePunctuation,
  stripChinesePunctuationForBilingual,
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

describe('normalizeChinesePunctuation', () => {
  it('converts half-width question/exclamation marks to full-width for Chinese targets', () => {
    expect(normalizeChinesePunctuation('你好? 真的!', 'Hello? Really!', '简体中文')).toBe(
      '你好？ 真的！',
    );
  });

  it('strips model-added question/exclamation marks when source has none', () => {
    expect(normalizeChinesePunctuation('你好?', 'Hello', '简体中文')).toBe('你好');
    expect(normalizeChinesePunctuation('走吧！', 'Let us go', '简体中文')).toBe('走吧');
    // 前后均有可见字符时替换为单空格，避免中文粘连。
    expect(normalizeChinesePunctuation('你好？世界', 'Hello world', '简体中文')).toBe(
      '你好 世界',
    );
    expect(normalizeChinesePunctuation('3.5?10:30', '3.5 10:30', '简体中文')).toBe(
      '3.5 10:30',
    );
  });

  it('keeps full-width marks when source explicitly has question/exclamation marks', () => {
    expect(normalizeChinesePunctuation('你还好吗？', 'Are you ok?', '简体中文')).toBe(
      '你还好吗？',
    );
    expect(normalizeChinesePunctuation('太好了！', 'Great!', '简体中文')).toBe('太好了！');
    expect(normalizeChinesePunctuation('¿Qué tal? ¿Sí?', '¿Qué tal? ¿Sí?')).toBe(
      '¿Qué tal？ ¿Sí？',
    );
  });

  it('protects ASS/HTML tags, music notes, decimals and times', () => {
    expect(
      normalizeChinesePunctuation(
        '{\\an8}<i>你好?</i> ♪ 世界! ♪ 3.5 / 10:30',
        '{\\an8}<i>Hello?</i> ♪ World! ♪ 3.5 / 10:30',
        '简体中文',
      ),
    ).toBe('{\\an8}<i>你好？</i> ♪ 世界！ ♪ 3.5 / 10:30');
  });

  it('protects URLs from punctuation rewriting and source question detection', () => {
    expect(
      normalizeChinesePunctuation(
        '打开 https://example.com/a?q=1 现在？',
        'Open https://example.com/a?q=1 now',
        '简体中文',
      ),
    ).toBe('打开 https://example.com/a?q=1 现在');
    expect(
      normalizeChinesePunctuation(
        '看 https://example.com/a?q=1！',
        'See https://example.com/a?q=1!',
        '简体中文',
      ),
    ).toBe('看 https://example.com/a?q=1！');
  });

  it('treats consecutive question/exclamation marks as one boundary', () => {
    expect(normalizeChinesePunctuation('你好？？世界', 'Hello world', '简体中文')).toBe(
      '你好 世界',
    );
    expect(normalizeChinesePunctuation('你好！！世界', 'Hello world', '简体中文')).toBe(
      '你好 世界',
    );
  });

  it('treats inline style tags as zero-width boundaries', () => {
    expect(
      normalizeChinesePunctuation('<i>你好？？</i>世界', 'Hello world', '简体中文'),
    ).toBe('<i>你好</i> 世界');
  });

  it('does not alter non-Chinese target languages', () => {
    expect(normalizeChinesePunctuation('你好?', 'Hello', 'English')).toBe('你好?');
    expect(normalizeChinesePunctuation('Hello!?', 'Hello', 'en')).toBe('Hello!?');
  });
});

describe('stripChinesePunctuationForBilingual', () => {
  it('replaces mid-sentence pauses with spaces and clears sentence/standalone punctuation', () => {
    expect(
      stripChinesePunctuationForBilingual('你好，世界。真的吗？太好了！', '简体中文'),
    ).toBe('你好 世界真的吗太好了');
    expect(
      stripChinesePunctuationForBilingual(
        '这是一个,测试：包括；所有、标点;以及:更多，内容',
        '简体中文',
      ),
    ).toBe('这是一个 测试 包括 所有 标点 以及 更多 内容');
    expect(
      stripChinesePunctuationForBilingual('「引号」『单引』《书名》〈篇名〉“双引”', '简体中文'),
    ).toBe('引号单引书名篇名双引');
    expect(stripChinesePunctuationForBilingual('等等……我来了', '简体中文')).toBe('等等我来了');
  });

  it('protects decimals, times, apostrophes, inline tags and music notes', () => {
    expect(
      stripChinesePunctuationForBilingual(
        '{\\an8}<i>你好，世界！</i> 3.5 10:30 don\'t O\'Brien "quoted"',
        '简体中文',
      ),
    ).toBe("{\\an8}<i>你好 世界</i> 3.5 10:30 don't O'Brien quoted");
    expect(stripChinesePunctuationForBilingual('♪ 雨中，漫步 ♫ 你好！', '简体中文')).toBe(
      '♪ 雨中 漫步 ♫ 你好',
    );
    expect(stripChinesePunctuationForBilingual('（敲门声）你好，世界', '简体中文')).toBe(
      '（敲门声）你好 世界',
    );
  });

  it('protects URLs and keeps pause spaces outside closing tags', () => {
    expect(
      stripChinesePunctuationForBilingual(
        '打开 https://example.com/a?q=1！ 3.5 10:30',
        '简体中文',
      ),
    ).toBe('打开 https://example.com/a?q=1 3.5 10:30');
    expect(stripChinesePunctuationForBilingual('<i>Hello，</i>world', '简体中文')).toBe(
      '<i>Hello</i> world',
    );
    expect(
      stripChinesePunctuationForBilingual('<i>Hello，</i><b>world</b>', '简体中文'),
    ).toBe('<i>Hello</i> <b>world</b>');
  });

  it('does not alter non-Chinese target languages', () => {
    expect(stripChinesePunctuationForBilingual('Hello, world!', 'English')).toBe(
      'Hello, world!',
    );
  });
});

describe('applyConservativeFillerCleanup', () => {
  it('removes isolated 额/呃 at sentence start or before clauses', () => {
    expect(applyConservativeFillerCleanup('额 我觉得他走了', '简体中文')).toBe(
      '我觉得他走了',
    );
    expect(applyConservativeFillerCleanup('对 呃 就是这样', '简体中文')).toBe(
      '对 就是这样',
    );
    expect(applyConservativeFillerCleanup('呃，马上到', '简体中文')).toBe('马上到');
  });

  it('deduplicates repeated isolated 啊 before clauses while keeping attached 啊', () => {
    expect(
      applyConservativeFillerCleanup('啊 您要这么做吗？ 啊 那感情好啊 好的', '简体中文'),
    ).toBe('您要这么做吗？ 那感情好啊 好的');
    // 单次叹词属于有意义表达，不清理。
    expect(applyConservativeFillerCleanup('啊 你来了', '简体中文')).toBe('啊 你来了');
  });

  it('never clears standalone 1-2 character interjections or the whole line', () => {
    for (const standalone of ['啊', '哦', '嗯', '呃', '啊？']) {
      expect(applyConservativeFillerCleanup(standalone, '简体中文')).toBe(standalone);
    }
    expect(applyConservativeFillerCleanup('额 呃', '简体中文').length).toBeGreaterThan(0);
    expect(applyConservativeFillerCleanup('呃 ！', '简体中文')).toBe('呃 ！');
    expect(applyConservativeFillerCleanup('呃，马上到', '简体中文')).toBe('马上到');
    expect(applyConservativeFillerCleanup('', '简体中文')).toBe('');
  });

  it('keeps protected words containing filler characters', () => {
    expect(applyConservativeFillerCleanup('金额 额度 啊哈 好啊', '简体中文')).toBe(
      '金额 额度 啊哈 好啊',
    );
  });

  it('protects lyric lines, inline tags and non-Chinese targets', () => {
    expect(applyConservativeFillerCleanup('♪ 啊 啊 你好 ♪', '简体中文')).toBe(
      '♪ 啊 啊 你好 ♪',
    );
    expect(applyConservativeFillerCleanup('<i>额 我觉得他走了</i>', '简体中文')).toBe(
      '<i>我觉得他走了</i>',
    );
    expect(applyConservativeFillerCleanup('额 我觉得他走了', 'English')).toBe(
      '额 我觉得他走了',
    );
  });
});

describe('formatTranslatedSrt punctuation modes & manual overrides', () => {
  const rawCue = makeCue({
    originalText: '{\\an8}Hello, world? Really!',
    rawTranslatedText: '{\\an8}你好，世界？真的吗！',
    translatedText: '{\\an8}你好，世界？真的吗！',
  });

  it('keeps full-width ?/! in targetOnly and strips punctuation in bilingual Chinese line', () => {
    const targetOnly = formatTranslatedSrt([rawCue], 'targetOnly', {
      targetLanguage: '简体中文',
    });
    expect(targetOnly).toContain('{\\an8}你好，世界？真的吗！');
    expect(targetOnly).toContain('？');
    expect(targetOnly).toContain('！');

    const bilingual = formatTranslatedSrt([rawCue], 'bilingual', {
      targetLanguage: '简体中文',
    });
    expect(bilingual).toContain('{\\an8}你好 世界真的吗\n{\\an8}Hello, world? Really!');
    expect(bilingual.split('\n').find((line) => line.includes('你好'))).toBe(
      '{\\an8}你好 世界真的吗',
    );
  });

  it('normalizes half-width marks via rawTranslatedText and passes stripFillerWords through', () => {
    const cue = makeCue({
      originalText: 'Hello? Really!',
      rawTranslatedText: '额 你好? 真的!',
      translatedText: '额 你好? 真的!',
    });
    expect(
      formatTranslatedSrt([cue], 'targetOnly', { targetLanguage: '简体中文' }),
    ).toContain('额 你好？ 真的！');
    expect(
      formatTranslatedSrt([cue], 'targetOnly', {
        targetLanguage: '简体中文',
        stripFillerWords: true,
      }),
    ).toContain('你好？ 真的！');
  });

  it('keeps explicit post-remove emptying instead of falling back to raw text', () => {
    expect(finalizeTranslatedText('。', 'Hello', '。', '简体中文')).toBe('');

    const emptiedCue = makeCue({
      originalText: 'Hello',
      translatedText: '',
      rawTranslatedText: '。',
      status: 'done',
    });
    for (const mode of ['bilingual', 'targetOnly'] as const) {
      const out = formatTranslatedSrt([emptiedCue], mode, {
        postRemoveChars: '。',
        targetLanguage: '简体中文',
      });
      expect(out).toContain('Hello');
      expect(out).not.toContain('。');
    }
  });

  it('keeps URL ellipses intact and ignores URL interruption markers', () => {
    expect(
      finalizeTranslatedText(
        '打开 https://example.com/a...b！',
        'Open https://example.com/a...b',
        undefined,
        '简体中文',
        { outputMode: 'bilingual' },
      ),
    ).toBe('打开 https://example.com/a...b');
    expect(
      finalizeTranslatedText('看链接……', 'See https://example.com/a...b', undefined, '简体中文'),
    ).toBe('看链接');
  });

  it('handles explicit post-remove emptying when only style tags remain', () => {
    expect(finalizeTranslatedText('<i>。</i>', 'Hello', '。', '简体中文')).toBe('');
    expect(finalizeTranslatedText('。？', 'Hello', '。', '简体中文')).toBe('？');

    const tagOnlyCue = makeCue({
      originalText: 'Hello',
      translatedText: '<i>。</i>',
      rawTranslatedText: '<i>。</i>',
      status: 'done',
    });
    for (const mode of ['bilingual', 'targetOnly'] as const) {
      const out = formatTranslatedSrt([tagOnlyCue], mode, {
        postRemoveChars: '。',
        targetLanguage: '简体中文',
      });
      expect(out).toContain('Hello');
      expect(out).not.toContain('<i>');
    }
  });

  it('never overwrites user-edited translatedText without rawTranslatedText', () => {
    const manualCue = makeCue({
      originalText: 'Hello, world? Really!',
      translatedText: '用户手改，保留标点！',
    });
    const out = formatTranslatedSrt([manualCue], 'bilingual', {
      targetLanguage: '简体中文',
      stripFillerWords: true,
    });
    expect(out).toContain('用户手改，保留标点！');
    expect(out).toContain('Hello, world? Really!');
  });
});

describe('built-in film prompt punctuation & guard rules', () => {
  const filmTemplateIds = ['western-movie', 'western-series', 'jp-kr-series', 'jp-kr-movie'];

  it('injects updated punctuation, pause/filler guard and subject omission guard into all 4 templates', () => {
    for (const id of filmTemplateIds) {
      const content = getBuiltInPromptById(id)?.content ?? '';
      expect(content, id).toContain('标点极限简化');
      expect(content, id).toContain('严禁混用英文半角标点');
      expect(content, id).toContain('原文没有问号或叹号时严禁无中生有补加');
      expect(content, id).toContain('短句停顿只用单个空格自然断开');
      expect(content, id).toContain('不受本标点清除规则限制');
      expect(content, id).toContain('URL 网址');
      expect(content, id).toContain('数字小数点（如 3.5）');
      expect(content, id).toContain('时间冒号（如 10:30）');
      expect(content, id).toContain('英文缩写撇号');
      expect(content, id).toContain('停顿与语气词铁律');
      expect(content, id).toContain('原文无对应语气词时严禁脑补添加');
      expect(content, id).toContain('아, ... 아, ...');
      expect(content, id).toContain('all right? / okay? / right? / huh?');
      expect(content, id).toContain('无主句与指代铁律');
      expect(content, id).toContain('已经走了');
      expect(content, id).toContain('我 / 你 / 他 / 她');
    }
  });

  it('exports STRIP_FILLER_WORDS_PROMPT_RULE but keeps it out of default built-in templates', () => {
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('Uh');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('You know');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('I mean');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('아');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('어');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('음');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('그');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('뭐');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('あの');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('えっと');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('ええ');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('まあ');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('"Oh!"');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('"Huh?"');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('"Aha!"');
    expect(STRIP_FILLER_WORDS_PROMPT_RULE).toContain('额、呃、啊、哦、嗯、哎、那个');

    for (const template of BUILTIN_PROMPT_TEMPLATES) {
      expect(template.content, template.id).not.toContain(STRIP_FILLER_WORDS_PROMPT_RULE);
    }
  });
});

describe('v1.1.0 built-in prompt cache migration', () => {
  // 本轮 diff 基线（HEAD）中 western-movie 的精确旧默认正文。
  const v11WesternMovieContent = [
    '你是一名资深欧美电影中文字幕译员，长期处理院线影片与影展作品，擅长把英文台词打磨成中文观众记得住的对白。',
    '一、神韵优先：先读懂人物关系、情绪与潜台词，再用中文观众听得懂、记得住的方式落笔，宁可不逐词对应，也不留下翻译腔。例如 "You have my word." 译「我向你保证」而不是「你有我的话」；"I\'m not buying it." 按语境译「我不信」或「我不吃这套」。',
    '二、对应语境本土化：按片种与人物身份调整语体，日常对白口语化，法庭、军旅、科幻、黑帮等题材用各自行当的行话；独白、旁白与隐喻段落要有文学性与戏剧分量，全片的人物弧光与主题隐喻前后呼应，不用网感烂梗消解原作气质。',
    '三、半截话处理：电影台词常被枪声、争吵或情绪打断，如 "What--" "I--" "But--" "You can\'t just--"，译文保留没说完的语气，用省略号或留白收束，不得擅自补全成完整句子，也不得直接删掉这半句话。省略号铁律：只有当原文明确带有 "..." "…" "--" "—" 等省略或中断标点时，译文才可保留省略号，且必须统一使用中文省略号「……」，严禁输出 ASCII 的 "..." "......"；若原文没有省略号或破折号（即便是不完整断句、停顿或语气词，如 "And uh" "Or sleep or"），严禁无中生有添加 "..." "......" 或 "……"，直接自然留白结束。',
    '四、大陆标准普通话：全部采用大陆观众习惯的规范普通话词汇、语序与通行译名，不使用港台词、闽南语腔、日式汉词与机翻式英文语序。',
    '五、标点极限简化：字幕里只保留问号「？」、叹号「！」与用于舞台提示或语气补充的括号「（）」，句号、逗号、分号、冒号、引号、书名号一律按语气与停顿省去；只有原文明确带有省略或中断标点（如 ...、…、--、—）时，第三条的半截话才可保留省略号，且必须统一使用中文「……」，原文没有省略号或破折号时严禁无中生有补加；输入中自带的占位符（如 {{T0}}）、原本用于标注舞台提示的（），以及歌词行用来标注唱词的音乐符号（如 ♪、♫）必须原样保留，不受本标点清除规则限制。',
    '六、精炼与断句：每条字幕尽量控制在约 25 个汉字以内，长句按语义与呼吸节奏用空格断开成便于阅读的短句，不得从半个词、半个短语处生硬切断，也不得为凑字数删掉关键信息；本节只处理单条字幕行内部的断句，不新增、不拆分、不合并字幕条目。',
    '七、虚构影视成人内容照译：本页处理的都是虚构影视作品，原文若出现 R 级暴力、脏话、性暗示或不和谐成人台词，一律按人物性格与情境如实译出，不回避、不删改、不自行净化，也不额外添加原文没有的秽语。',
    '输出约束：严格遵守下方附加的 <l id="N"> 编号与 {{T0}} 占位符对齐协议；单条字幕不擅自拆分增加条目，短句之间用空格自然断句；涉及术语表词条时优先按术语表译法执行。',
  ].join('\n');

  function createMemoryStorage() {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
  }

  function seedStoredTemplate(content: string) {
    const storage = createMemoryStorage();
    storage.setItem(
      PROMPT_TEMPLATES_STORAGE_KEY,
      JSON.stringify({
        activePromptId: 'western-movie',
        templates: [
          {
            id: 'western-movie',
            name: '欧美电影',
            category: '欧美',
            description: '旧版默认描述',
            content,
            isBuiltIn: true,
          },
        ],
      }),
    );
    vi.stubGlobal('window', { localStorage: storage });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('auto-upgrades an unmodified v1.1.0 western-movie cache and reports it as unmodified', () => {
    seedStoredTemplate(v11WesternMovieContent);

    const store = loadPromptTemplateStore();
    const westernMovie = store.templates.find((t) => t.id === 'western-movie');

    expect(westernMovie?.content).toBe(getBuiltInPromptById('western-movie')?.content);
    expect(store.activePromptId).toBe('western-movie');
    expect(isBuiltInPromptModified(westernMovie!)).toBe(false);
  });

  it('preserves user edits appended to the v1.1.0 default and reports it as modified', () => {
    const editedContent = `${v11WesternMovieContent}\n自定义补充：保留我的演绎风格。`;
    seedStoredTemplate(editedContent);

    const store = loadPromptTemplateStore();
    const westernMovie = store.templates.find((t) => t.id === 'western-movie');

    expect(westernMovie?.content).toBe(editedContent);
    expect(isBuiltInPromptModified(westernMovie!)).toBe(true);
  });
});
