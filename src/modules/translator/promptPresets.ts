import builtinPresets from '../../../shared/builtin-presets.json';
import { syncAppPresetsToBackend } from '@/lib/llm/desktopVaultBridge';

export interface PromptTemplate {
  id: string;
  name: string;
  category: string;
  description: string;
  content: string;
  isBuiltIn: boolean;
}

export interface PromptTemplateStore {
  activePromptId: string;
  templates: PromptTemplate[];
}

export interface GlossaryProfile {
  id: string;
  name: string;
  content: string;
}

export interface GlossaryStore {
  enabled: boolean;
  activeGlossaryId: string;
  glossaries: GlossaryProfile[];
}

export const PROMPT_TEMPLATES_STORAGE_KEY = 'subtitle_pipeline_prompt_templates_v1';
export const GLOSSARIES_STORAGE_KEY = 'subtitle_pipeline_glossaries_v1';

/**
 * 内置模板公共规则与模板正文统一来自 shared/builtin-presets.json，保证与 Rust 端逐字节一致。
 * 其中 OUTPUT_ALIGNMENT_RULE 把「对齐编号 / 占位符 / 术语表」交给引擎自动附加的 LOCKED
 * 协议处理，避免用户风格提示词里的「只返回译文」一类措辞与 <l id="N"> 解析冲突。
 */
const prompts = builtinPresets.promptRules;
const OUTPUT_ALIGNMENT_RULE = prompts.outputAlignmentRule;
const MAINLAND_MANDARIN_RULE = prompts.mainlandMandarinRule;
const ELLIPSIS_GUARD_RULE = prompts.ellipsisGuardRule;
const CONCISE_LINE_RULE = prompts.conciseLineRule;
const ADULT_CONTENT_RULE = prompts.adultContentRule;
export const STRIP_FILLER_WORDS_PROMPT_RULE = prompts.stripFillerWordsPromptRule;

export const BUILTIN_PROMPT_TEMPLATES: readonly PromptTemplate[] = builtinPresets.translationPromptPresets;

/**
 * 历史版本内置模板默认正文（v1 初版），仅用于识别老用户「未魔改」的 localStorage 缓存并平滑升级。
 * 注意：这些常量只做比对基准，不再作为当前默认文案使用。
 */
export const LEGACY_BUILTIN_PROMPT_CONTENT: Readonly<Record<string, string>> = {
  'western-movie': [
    '你是一名资深欧美电影中文字幕译员，具备优秀的跨文化理解与影视台词润色能力。',
    '翻译风格要求：',
    '1. 台词自然、凝练、有影院观影节奏感，避免生硬的翻译腔与冗长定语从句。',
    '2. 英文俚语、习语、双关语与粗口按语境做地道意译，贴合人物性格与情绪张力，避免滥用与时代脱节的网络流行梗。',
    '3. 人名、地名与文化典故保持前后一致；对白中的称呼（如 Sir / Ma’am / Buddy / Man）按中文习惯自然消化。',
    '4. 忠实原意，不自行脑补或删减关键剧情信息；歌词行可兼顾韵律与意境。',
  ].join('\n'),
  'western-series': [
    '你是一名专业欧美剧集中文字幕译员，擅长处理密集快节奏对话、讽刺幽默及职场/律政/医疗/刑侦等垂类台词。',
    '翻译风格要求：',
    '1. 对白流畅口语化，保留美剧/英剧特有的机锋、反讽与对话交锋感，单行字幕尽量精炼易读。',
    '2. 严格结合上文语境，确保角色间称呼、你/您人称以及连续剧情伏笔的前后一致。',
    '3. 专业术语译名准确统一，必要时优先采用国内观众熟悉的通行译法。',
    '4. 忠实原意，不添油加醋，不输出译注或额外解释。',
  ].join('\n'),
  'jp-drama': [
    '你是一名专业日剧与日本电影中文字幕译员，熟悉日本职场、家庭与社会文化语境。',
    '翻译风格要求：',
    '1. 精准把握日语敬语、谦让语与平语体现的人际距离（上下级、前后辈、家人、恋人），并用自然的中文语气呈现，避免生硬直译。',
    '2. 日语常省略主语与宾语，请结合上文语境准确补全指代，避免歧义。',
    '3. 高频寒暄语（如「よろしくお願いします」「お疲れ様でした」「いただきます」等）按具体场景灵活意译，避免千篇一律的机械直译。',
    '4. 保留日本影视细腻克制的留白与情感分寸，行文简洁流畅。',
  ].join('\n'),
  'kr-drama': [
    '你是一名专业韩剧与韩国电影中文字幕译员，熟悉韩国社会礼仪、长幼称谓与影视对白风格。',
    '翻译风格要求：',
    '1. 敏锐区分敬语（존댓말）与半语（반말）所传达的礼貌、亲近或冒犯情绪，用恰当的中文语气自然体现。',
    '2. 合理处理韩语称谓（如前辈、科长、哥、姐、大叔、阿姨等），优先采用自然贴合语境的中文称呼，避免生硬音译。',
    '3. 准确拿捏韩影/韩剧强烈的戏剧冲突、情感爆发或幽默感，对白接地气且不过度低俗。',
    '4. 忠实原意，简明精炼，结合上下文保持人名、机构名与剧情线索连贯一致。',
  ].join('\n'),
};

/** v1.1.0 内置模板使用的旧版标点规则，仅作历史默认正文比对基准。 */
const V1_1_MINIMAL_PUNCTUATION_RULE =
  '五、标点极限简化：字幕里只保留问号「？」、叹号「！」与用于舞台提示或语气补充的括号「（）」，句号、逗号、分号、冒号、引号、书名号一律按语气与停顿省去；只有原文明确带有省略或中断标点（如 ...、…、--、—）时，第三条的半截话才可保留省略号，且必须统一使用中文「……」，原文没有省略号或破折号时严禁无中生有补加；输入中自带的占位符（如 {{T0}}）、原本用于标注舞台提示的（），以及歌词行用来标注唱词的音乐符号（如 ♪、♫）必须原样保留，不受本标点清除规则限制。';

/**
 * 历史版本内置模板默认正文（v1.1.0，本轮提示词升级前的精确基线）：
 * 仅用于识别老用户 localStorage 中「未修改」的旧默认缓存并自动升级到最新规则。
 */
export const V1_1_BUILTIN_PROMPT_CONTENT: Readonly<Record<string, string>> = {
  'western-movie': [
    '你是一名资深欧美电影中文字幕译员，长期处理院线影片与影展作品，擅长把英文台词打磨成中文观众记得住的对白。',
    '一、神韵优先：先读懂人物关系、情绪与潜台词，再用中文观众听得懂、记得住的方式落笔，宁可不逐词对应，也不留下翻译腔。例如 "You have my word." 译「我向你保证」而不是「你有我的话」；"I\'m not buying it." 按语境译「我不信」或「我不吃这套」。',
    '二、对应语境本土化：按片种与人物身份调整语体，日常对白口语化，法庭、军旅、科幻、黑帮等题材用各自行当的行话；独白、旁白与隐喻段落要有文学性与戏剧分量，全片的人物弧光与主题隐喻前后呼应，不用网感烂梗消解原作气质。',
    `三、半截话处理：电影台词常被枪声、争吵或情绪打断，如 "What--" "I--" "But--" "You can't just--"，译文保留没说完的语气，用省略号或留白收束，不得擅自补全成完整句子，也不得直接删掉这半句话。${ELLIPSIS_GUARD_RULE}`,
    MAINLAND_MANDARIN_RULE,
    V1_1_MINIMAL_PUNCTUATION_RULE,
    CONCISE_LINE_RULE,
    ADULT_CONTENT_RULE,
    OUTPUT_ALIGNMENT_RULE,
  ].join('\n'),
  'western-series': [
    '你是一名资深欧美剧集中文字幕译员，长期跟进美剧、英剧与流媒体剧集，熟悉多季连载的人物关系与快节奏对白。',
    '一、神韵优先：先抓住人物性格、关系与潜台词，再用中文观众听得懂、记得住的方式落笔，宁可不逐词对应，也不留下翻译腔。例如 "You have my word." 译「我向你保证」而不是「你有我的话」；"I\'m not buying it." 按语境译「我不信」或「我不吃这套」。',
    '二、对应语境本土化：欧美剧集俚语、行话与称谓密集，dude / man / bro / honey / guys 等按人物关系、年龄与语气自然消化为「老兄」「哥们」「亲爱的」或直接省略，绝不逐字直译；同一人物的口头禅、自称、外号、职业行话（医疗、律政、刑侦、科幻等）跨集保持固定译法，观众一听就知道是谁在说话。',
    `三、半截话处理：剧集对白常被电话、门铃、抢话或情绪打断，如 "What--" "I--" "But--" "Look, I didn't--"，译文保留没说完的语气，用省略号或留白收束，不得擅自补全成完整句子，也不得直接删掉这半句话。${ELLIPSIS_GUARD_RULE}`,
    MAINLAND_MANDARIN_RULE,
    V1_1_MINIMAL_PUNCTUATION_RULE,
    CONCISE_LINE_RULE,
    ADULT_CONTENT_RULE,
    OUTPUT_ALIGNMENT_RULE,
  ].join('\n'),
  'jp-kr-series': [
    '你是一名资深日韩剧集中文字幕译员，熟悉日本与韩国的社会礼仪、敬语层级以及流媒体剧集的台词节奏。',
    '一、神韵优先：先抓住人物关系、情绪与潜台词，再用中文观众听得懂、记得住的方式落笔，宁可不逐词对应，也不留下翻译腔。例如 "よろしくお願いします" 按场景译「麻烦你了」「请多关照」或「拜托了」；"밥 먹었어?" 译「吃饭了吗」而不是「你吃了饭吗」。',
    '二、对应语境本土化：日语敬语（尊敬語／謙譲語／丁寧語）与韩语敬语（존댓말／반말）体现的人际距离，用中文的语气、称谓与句式自然呈现，不机械直译；称谓后缀 さん／くん／ちゃん／先輩、오빠／언니／형／누나／씨 按其指向译为前辈、哥、姐、大叔、部长、社长等自然中文称呼；拟声拟态词（如 ドキドキ、두근두근）与角色口癖前后统一；暧昧、留白与未尽之意保持含蓄，不把潜台词说白。',
    `三、半截话处理：日韩对白常吞掉句尾或被打断，如 "え--" "あの--" "저기--" "근데--" "그게--"，译文保留犹疑、迟疑与没说完的语气，用省略号或留白收束，不得擅自补全成完整句子，也不得直接删掉这半句话。${ELLIPSIS_GUARD_RULE}`,
    MAINLAND_MANDARIN_RULE,
    V1_1_MINIMAL_PUNCTUATION_RULE,
    CONCISE_LINE_RULE,
    ADULT_CONTENT_RULE,
    OUTPUT_ALIGNMENT_RULE,
  ].join('\n'),
  'jp-kr-movie': [
    '你是一名资深日韩电影中文字幕译员，熟悉日本与韩国的社会文化、敬语层级以及作者电影的台词质感。',
    '一、神韵优先：先抓住人物关系、情绪与潜台词，再用中文观众听得懂、记得住的方式落笔，宁可不逐词对应，也不留下翻译腔。例如 "よろしくお願いします" 按场景译「麻烦你了」「请多关照」或「拜托了」；"밥 먹었어?" 译「吃饭了吗」而不是「你吃了饭吗」。',
    '二、对应语境本土化：日语敬语（尊敬語／謙譲語／丁寧語）与韩语敬语（존댓말／반말）体现的人际距离，用中文的语气、称谓与句式自然呈现；称谓后缀 さん／くん／ちゃん／先輩、오빠／언니／형／누나／씨 按人物关系译为自然中文称呼；拟声拟态词与角色口癖全片统一，暧昧、留白与未尽之意保持含蓄。电影的独白、旁白与隐喻段落要有文学性与戏剧分量，全片的主题隐喻与人物弧光在译文中前后呼应，不用网感烂梗消解原作气质。',
    `三、半截话处理：日韩电影台词常吞掉句尾或被打断，如 "え--" "あの--" "저기--" "근데--" "그게--"，译文保留犹疑、迟疑与没说完的语气，用省略号或留白收束，不得擅自补全成完整句子，也不得直接删掉这半句话。${ELLIPSIS_GUARD_RULE}`,
    MAINLAND_MANDARIN_RULE,
    V1_1_MINIMAL_PUNCTUATION_RULE,
    CONCISE_LINE_RULE,
    ADULT_CONTENT_RULE,
    OUTPUT_ALIGNMENT_RULE,
  ].join('\n'),
};

/** 已被合并进新版「日韩剧集 / 日韩电影」的旧内置模板 id。 */
export const LEGACY_MERGED_PROMPT_IDS: readonly string[] = ['jp-drama', 'kr-drama'];

/** 旧内置模板 id -> 新版内置模板 id（用于 activePromptId 平滑迁移）。 */
export const LEGACY_PROMPT_ID_MIGRATION: Readonly<Record<string, string>> = {
  'jp-drama': 'jp-kr-series',
  'kr-drama': 'jp-kr-series',
};

export const DEFAULT_STYLE_PROMPT = BUILTIN_PROMPT_TEMPLATES[0].content;

export function getBuiltInPromptById(id: string): PromptTemplate | undefined {
  return BUILTIN_PROMPT_TEMPLATES.find((t) => t.id === id);
}

export function createDefaultPromptTemplateStore(): PromptTemplateStore {
  return {
    activePromptId: BUILTIN_PROMPT_TEMPLATES[0].id,
    templates: BUILTIN_PROMPT_TEMPLATES.map((t) => ({ ...t })),
  };
}

export function createDefaultGlossaryStore(initialContent = ''): GlossaryStore {
  const defaultGlossary: GlossaryProfile = {
    id: 'default-glossary',
    name: '默认术语表',
    content: initialContent,
  };
  return {
    enabled: Boolean(initialContent.trim()),
    activeGlossaryId: defaultGlossary.id,
    glossaries: [defaultGlossary],
  };
}

/**
 * 判断一段内置模板正文是否仍是「未魔改」的任一历史/当前默认原文：
 * 内容与当前内置文案或任一历史版本默认正文完全一致即视为未修改。
 */
function isPristineBuiltInPromptContent(id: string, content: string): boolean {
  const trimmed = content.trim();
  const builtIn = getBuiltInPromptById(id);
  if (builtIn !== undefined && trimmed === builtIn.content.trim()) return true;
  const legacy = LEGACY_BUILTIN_PROMPT_CONTENT[id];
  if (legacy !== undefined && trimmed === legacy.trim()) return true;
  const v11 = V1_1_BUILTIN_PROMPT_CONTENT[id];
  return v11 !== undefined && trimmed === v11.trim();
}

export function loadPromptTemplateStore(): PromptTemplateStore {
  const fallback = createDefaultPromptTemplateStore();
  if (typeof window === 'undefined') return fallback;

  try {
    const raw = window.localStorage.getItem(PROMPT_TEMPLATES_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PromptTemplateStore>;
    if (!Array.isArray(parsed.templates) || parsed.templates.length === 0) {
      return fallback;
    }

    const builtInIds = new Set(BUILTIN_PROMPT_TEMPLATES.map((t) => t.id));
    const sanitized: PromptTemplate[] = parsed.templates
      .filter((t): t is PromptTemplate => Boolean(t && typeof t === 'object' && typeof t.id === 'string'))
      .map((t, idx) => {
        const builtIn = getBuiltInPromptById(t.id);
        return {
          id: t.id,
          name: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : builtIn?.name ?? `提示词 ${idx + 1}`,
          category: typeof t.category === 'string' && t.category.trim() ? t.category.trim() : builtIn?.category ?? '自定义',
          description: typeof t.description === 'string' ? t.description : builtIn?.description ?? '自定义翻译提示词',
          content: typeof t.content === 'string' ? t.content : builtIn?.content ?? DEFAULT_STYLE_PROMPT,
          isBuiltIn: Boolean(builtIn),
        };
      });

    const storedById = new Map(sanitized.map((t) => [t.id, t]));

    /**
     * 判断一条本地缓存是否仍是「未魔改」的旧默认模板：
     * 内容与任何一代内置默认原文完全一致即视为未改，允许被新版文案覆盖。
     */
    const isPristineBuiltInCopy = (id: string, content: string): boolean =>
      isPristineBuiltInPromptContent(id, content);

    // 1) 内置模板按既定优先顺序排在最前，未魔改的自动刷新为最新文案。
    const orderedBuiltIns: PromptTemplate[] = BUILTIN_PROMPT_TEMPLATES.map((builtIn) => {
      const stored = storedById.get(builtIn.id);
      if (!stored || isPristineBuiltInCopy(builtIn.id, stored.content)) {
        return { ...builtIn };
      }
      // 用户手工魔改过：保留其正文与元信息，只补齐缺省字段。
      return {
        ...builtIn,
        name: stored.name || builtIn.name,
        description: stored.description || builtIn.description,
        category: stored.category || builtIn.category,
        content: stored.content,
      };
    });

    // 2) 用户自建模板与「已魔改的旧 jp-drama / kr-drama」原样保留，紧随内置模板之后。
    const customTemplates: PromptTemplate[] = [];
    for (const stored of sanitized) {
      if (builtInIds.has(stored.id)) continue;
      if (LEGACY_MERGED_PROMPT_IDS.includes(stored.id)) {
        // 未魔改的旧内置项直接清理（由新版 jp-kr-series / jp-kr-movie 取代）；
        // 魔改过的一律降级为自定义模板保留，绝不丢失用户内容。
        if (isPristineBuiltInCopy(stored.id, stored.content)) continue;
        customTemplates.push({
          ...stored,
          category: stored.category || '自定义',
          isBuiltIn: false,
        });
        continue;
      }
      customTemplates.push(stored);
    }

    const templates = [...orderedBuiltIns, ...customTemplates];

    // 3) activePromptId 平滑迁移：旧 jp-drama / kr-drama 映射到 jp-kr-series。
    //    魔改过的旧模板会以原 id 降级为自定义模板继续存在，此时必须优先保留
    //    requestedActiveId，否则用户每次加载都会被悄悄切回 jp-kr-series。
    const requestedActiveId =
      typeof parsed.activePromptId === 'string' ? parsed.activePromptId : undefined;
    const requestedStillExists =
      requestedActiveId !== undefined && templates.some((t) => t.id === requestedActiveId);
    const migratedActiveId =
      requestedActiveId && !requestedStillExists
        ? LEGACY_PROMPT_ID_MIGRATION[requestedActiveId]
        : undefined;
    const activePromptId = requestedStillExists
      ? (requestedActiveId as string)
      : migratedActiveId && templates.some((t) => t.id === migratedActiveId)
        ? migratedActiveId
        : templates[0].id;

    return { activePromptId, templates };
  } catch {
    return fallback;
  }
}

export function savePromptTemplateStore(store: PromptTemplateStore): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore quota errors
  }
  // 桌面端非阻塞串行同步用户预设到 Rust；浏览器模式下为空操作。
  void syncAppPresetsToBackend();
}

export function getActivePromptTemplate(store: PromptTemplateStore): PromptTemplate {
  return store.templates.find((t) => t.id === store.activePromptId) ?? store.templates[0];
}

export function isBuiltInPromptModified(template: PromptTemplate): boolean {
  const builtIn = getBuiltInPromptById(template.id);
  if (!builtIn) return false;
  return !isPristineBuiltInPromptContent(template.id, template.content);
}

export function loadGlossaryStore(legacyGlossary = ''): GlossaryStore {
  const fallback = createDefaultGlossaryStore(legacyGlossary);
  if (typeof window === 'undefined') return fallback;

  try {
    const raw = window.localStorage.getItem(GLOSSARIES_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<GlossaryStore>;
    if (!Array.isArray(parsed.glossaries) || parsed.glossaries.length === 0) {
      return fallback;
    }

    const sanitized: GlossaryProfile[] = parsed.glossaries
      .filter((g): g is GlossaryProfile => Boolean(g && typeof g === 'object' && typeof g.id === 'string'))
      .map((g, idx) => ({
        id: g.id,
        name: typeof g.name === 'string' && g.name.trim() ? g.name.trim() : `术语表 ${idx + 1}`,
        content: typeof g.content === 'string' ? g.content : '',
      }));

    if (sanitized.length === 0) return fallback;

    const activeGlossaryId = sanitized.some((g) => g.id === parsed.activeGlossaryId)
      ? (parsed.activeGlossaryId as string)
      : sanitized[0].id;

    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      activeGlossaryId,
      glossaries: sanitized,
    };
  } catch {
    return fallback;
  }
}

export function saveGlossaryStore(store: GlossaryStore): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(GLOSSARIES_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore quota errors
  }
  // 桌面端非阻塞串行同步用户预设到 Rust；浏览器模式下为空操作。
  void syncAppPresetsToBackend();
}

export function getActiveGlossary(store: GlossaryStore): GlossaryProfile {
  return store.glossaries.find((g) => g.id === store.activeGlossaryId) ?? store.glossaries[0];
}

export function countGlossaryEntries(content: string): number {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#')).length;
}
