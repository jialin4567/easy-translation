/**
 * 内置专有名词词典（结构化数据）。
 *
 * 设计目标：
 * - `core` 完整保留历史 `BUILTIN_CASING_NAMES` 的语义（代词 / 缩写 / 星期 / 月份 / 节日 / 称谓）；
 * - `en` / `ja` / `ko` 按语言分组，供用户在「更改大小写」中独立开关；
 * - 所有纯单词条目在构建时统一过滤 `PROPER_NOUN_BLACKLIST`，避免把高频歧义普通词误判为专名；
 * - 多词 / 含符号专名（如 `Central Park`、`Min-jun`、`Studio Ghibli`）不受单字黑名单影响。
 */

export type ProperNounLang = 'core' | 'en' | 'ja' | 'ko';
export type ProperNounKind = 'core' | 'person' | 'place' | 'org' | 'culture';

export interface ProperNounEntry {
  /** 规范写法（按此大小写整词还原） */
  canonical: string;
  lang: ProperNounLang;
  kind: ProperNounKind;
}

/**
 * 显式去歧义黑名单：这些词在英语字幕里更常作为普通词出现，
 * 即使是常见人名 / 地名 / 姓氏也不允许内置词库自动大写。
 * 用户仍可在自定义词表中显式写入（自定义词表优先级最高）。
 */
const BLACKLIST_WORDS = [
  'may', 'march', 'rip', 'bill', 'black', 'white', 'brown', 'green', 'gray', 'grey',
  'mark', 'will', 'grace', 'rose', 'lane', 'us', 'who', 'it', 'is', 'at', 'in',
  'on', 'no', 'or', 'as', 'so', 'don', 'pat', 'rob', 'bob', 'sue', 'art', 'joy',
  'hope', 'faith', 'frank', 'rich', 'park', 'son', 'song', 'shin', 'king', 'young',
  'long', 'cook', 'hunter', 'walker', 'chase', 'grant', 'dean', 'jack', 'ray', 'max',
  'miles', 'stone', 'ward', 'west', 'north', 'south', 'east', 'summer', 'winter',
  'autumn', 'male', 'miss', 'guy', 'apple', 'star', 'sun', 'moon', 'sky', 'river',
  'lake', 'hill', 'wood', 'woods', 'forest', 'ford', 'bell', 'hall', 'bond', 'cash',
  'page', 'post', 'power', 'price', 'rice', 'ring', 'rock', 'rush', 'sage', 'snow',
  'steel', 'storm', 'story', 'swan', 'temple', 'wells', 'wise', 'wolf', 'fox', 'bear',
  'bird', 'drew', 'gene', 'clay', 'reed', 'wade', 'cole', 'dale', 'gale', 'glen',
  'pierce', 'cliff', 'baker', 'mason', 'fisher', 'archer', 'porter', 'turner', 'foster',
  'cooper', 'carter', 'parker', 'butler', 'miller', 'taylor', 'wright', 'knight', 'cross',
  'sharp', 'smart', 'swift', 'strong', 'sweet', 'wild', 'best', 'good', 'short', 'small',
  'read', 'root', 'rule', 'salt', 'sand', 'seal', 'self', 'ship', 'silk', 'soul',
  'truth', 'voice', 'watch', 'water', 'wings', 'wish', 'lee',
  // 品牌 / 人名与常见英文词同形的高误伤项
  'canon', 'intel', 'adobe', 'marvel', 'oracle', 'turkey', 'phoenix',
  // 韩文罗马字姓氏与英文常用词 / 缩写同形
  'min', 'ha', 'oh', 'ma', 'woo', 'sim', 'cha', 'seo', 'yang',
  // 日文罗马字姓氏与英文常用词同形
  'goto', 'endo',
] as const;

export const PROPER_NOUN_BLACKLIST: ReadonlySet<string> = new Set(BLACKLIST_WORDS);

export const PROPER_NOUN_LANGS: readonly ProperNounLang[] = ['core', 'en', 'ja', 'ko'];

export const PROPER_NOUN_LANG_LABELS: Readonly<Record<ProperNounLang, string>> = {
  core: '核心（代词 / 缩写 / 日期 / 节日）',
  en: '英文',
  ja: '日文罗马字',
  ko: '韩文罗马字',
};

/** 历史内置词表，原样保留以兼容既有行为与测试。 */
const CORE_WORDS: readonly string[] = [
  // 代词
  "I'm", "I'll", "I've", "I'd", 'I',
  // 常见缩写
  'OK', 'TV', 'VIP', 'FBI', 'CIA', 'NASA', 'USA', 'UK', 'EU', 'UN',
  'DNA', 'GPS', 'SOS', 'CEO', 'DJ', 'AI', 'HD', '4K', 'DIY', 'FAQ',
  'POV', 'ASAP', 'ATM', 'USB', 'PDF', 'URL', 'ID', 'PC', 'VR', 'NATO',
  // 星期
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
  // 月份
  'January', 'February', 'April', 'June', 'July', 'August',
  'September', 'October', 'November', 'December',
  // 语言 / 国籍
  'English', 'French', 'German', 'Spanish', 'Italian', 'Japanese', 'Korean',
  'Chinese', 'Russian', 'Portuguese', 'Arabic', 'American', 'British',
  'Canadian', 'Australian', 'European', 'Mexican', 'Indian', 'African',
  // 节日
  'Christmas', 'Halloween', 'Thanksgiving', 'Easter', 'New Year',
  "Valentine's Day", "New Year's Eve",
  // 称谓 / 非句末缩写
  'Mr.', 'Mrs.', 'Ms.', 'Dr.', 'Prof.', 'Sgt.', 'Lt.', 'Capt.', 'Col.',
  'Gen.', 'St.', 'Jr.', 'Sr.', 'vs.', 'etc.', 'a.m.', 'p.m.',
];

// ── 英文人名 / 姓氏 ────────────────────────────────────────────────────────
const EN_PEOPLE: readonly string[] = [
  'James', 'John', 'Michael', 'Robert', 'David', 'Richard', 'Joseph', 'Thomas',
  'Charles', 'Christopher', 'Daniel', 'Matthew', 'Anthony', 'Donald', 'Steven',
  'Paul', 'Andrew', 'Joshua', 'Kenneth', 'Kevin', 'Brian', 'George', 'Edward',
  'Ronald', 'Timothy', 'Jason', 'Jeffrey', 'Ryan', 'Jacob', 'Gary', 'Nicholas',
  'Eric', 'Jonathan', 'Stephen', 'Justin', 'Scott', 'Brandon', 'Benjamin',
  'Samuel', 'Gregory', 'Alexander', 'Patrick', 'Dennis', 'Tyler', 'Aaron',
  'Adam', 'Henry', 'Nathan', 'Douglas', 'Peter',
  'Mary', 'Patricia', 'Jennifer', 'Linda', 'Elizabeth', 'Barbara', 'Susan',
  'Jessica', 'Sarah', 'Karen', 'Lisa', 'Nancy', 'Betty', 'Margaret', 'Sandra',
  'Ashley', 'Kimberly', 'Emily', 'Donna', 'Michelle', 'Amanda', 'Melissa',
  'Rebecca', 'Laura', 'Cynthia', 'Kathleen', 'Angela', 'Brenda', 'Pamela',
  'Emma', 'Nicole', 'Helen', 'Samantha', 'Katherine', 'Christine', 'Rachel',
  'Janet', 'Catherine', 'Maria', 'Heather', 'Diane', 'Olivia', 'Julie',
  'Victoria', 'Virginia', 'Lauren', 'Kelly', 'Christina', 'Evelyn', 'Andrea',
  'Smith', 'Johnson', 'Williams', 'Jones', 'Garcia', 'Martinez', 'Rodriguez',
  'Davis', 'Hernandez', 'Lopez', 'Wilson', 'Anderson', 'Moore', 'Jackson',
  'Martin', 'Thompson', 'Robinson', 'Clark', 'Lewis', 'Allen', 'Torres',
  'Nguyen', 'Flores', 'Adams', 'Nelson', 'Rivera', 'Campbell', 'Mitchell',
  'Roberts', 'Gomez', 'Phillips', 'Evans', 'Diaz', 'Cruz', 'Edwards',
  'Collins', 'Reyes', 'Stewart', 'Morris', 'Murphy', 'Rogers', 'Ortiz',
  'Morgan', 'Peterson', 'Bailey', 'Ramos', 'Cox', 'Richardson', 'Watson',
  'Brooks', 'Chavez', 'Bennett', 'Mendoza', 'Ruiz', 'Hughes', 'Patel',
];

// ── 英文地名 / 国家 / 地标 ──────────────────────────────────────────────────
const EN_PLACES: readonly string[] = [
  'London', 'Paris', 'Berlin', 'Rome', 'Madrid', 'Vienna', 'Amsterdam',
  'Brussels', 'Copenhagen', 'Stockholm', 'Oslo', 'Helsinki', 'Dublin',
  'Edinburgh', 'Lisbon', 'Prague', 'Budapest', 'Warsaw', 'Athens', 'Istanbul',
  'Moscow', 'Zurich', 'Munich', 'Frankfurt', 'Barcelona', 'Milan', 'Venice',
  'Florence', 'Oxford', 'Cambridge', 'Boston', 'Chicago', 'Seattle', 'Denver',
  'Houston', 'Miami', 'Dallas', 'Atlanta', 'Philadelphia',
  'Las Vegas', 'San Diego', 'Portland', 'New Orleans', 'Honolulu', 'Toronto',
  'Montreal', 'Ottawa', 'Vancouver', 'Sydney',
  'America', 'Canada', 'England', 'Scotland', 'Ireland', 'France', 'Germany',
  'Italy', 'Spain', 'Portugal', 'Netherlands', 'Belgium', 'Switzerland',
  'Sweden', 'Norway', 'Denmark', 'Finland', 'Poland', 'Austria', 'Greece',
  'Russia', 'Egypt', 'India', 'Brazil', 'Mexico', 'Australia',
  'Central Park', 'White House', 'Golden Gate Bridge', 'Statue of Liberty',
  'Eiffel Tower', 'Big Ben', 'Times Square', 'Empire State Building',
  'Niagara Falls', 'Mount Everest', 'Great Wall', 'Taj Mahal',
  'Sydney Opera House', 'Grand Canyon', 'Hollywood Sign',
];

// ── 英文机构 / 品牌 / 院校 ──────────────────────────────────────────────────
const EN_ORGS: readonly string[] = [
  'Google', 'Microsoft', 'Amazon', 'Facebook', 'Instagram', 'Twitter',
  'YouTube', 'Netflix', 'Disney', 'Pixar', 'Marvel', 'Starbucks',
  "McDonald's", 'Coca-Cola', 'Pepsi', 'Nike', 'Adidas', 'Walmart',
  'Nvidia', 'IBM', 'Harvard', 'Stanford', 'Yale',
  'Princeton', 'Tesla', 'Boeing', 'Ferrari', 'Porsche', 'Mercedes', 'BMW',
  'IKEA', 'Lego', 'Spotify',
];

// ── 英文文化作品 / 角色 ────────────────────────────────────────────────────
const EN_CULTURE: readonly string[] = [
  'Hollywood', 'Broadway', 'Grammy', 'Oscar', 'Star Wars', 'Harry Potter',
  'Lord of the Rings', 'Game of Thrones', 'The Simpsons', 'Breaking Bad',
  'Stranger Things', 'Jurassic Park', 'The Godfather', 'Batman', 'Spider-Man',
];

// ── 日文罗马字：姓氏 / 人名 ─────────────────────────────────────────────────
const JA_PEOPLE: readonly string[] = [
  'Tanaka', 'Suzuki', 'Takahashi', 'Watanabe', 'Ito', 'Yamamoto', 'Nakamura',
  'Kobayashi', 'Kato', 'Yoshida', 'Yamada', 'Sasaki', 'Yamaguchi',
  'Matsumoto', 'Inoue', 'Kimura', 'Hayashi', 'Shimizu', 'Saito', 'Ikeda',
  'Fujita', 'Hasegawa', 'Ishikawa', 'Ogawa', 'Okada', 'Aoki',
  'Fujii', 'Nishimura', 'Sakamoto', 'Miyazaki', 'Murakami', 'Takeuchi',
  'Kaneko', 'Wada', 'Nakajima', 'Ishii', 'Ueda', 'Morita',
  'Hiroshi', 'Takashi', 'Kenji', 'Yuki', 'Akira', 'Satoshi', 'Daiki',
  'Haruto', 'Yuto', 'Sota', 'Ren', 'Riku', 'Kaito', 'Naoki', 'Kazuki',
  'Ryota', 'Tatsuya', 'Koji', 'Masaki', 'Takuya', 'Yusuke', 'Keita',
  'Makoto', 'Kenta', 'Shinji',
];

// ── 日文罗马字：地名 / 地标 ─────────────────────────────────────────────────
const JA_PLACES: readonly string[] = [
  'Japan', 'Tokyo', 'Osaka', 'Kyoto', 'Nagoya', 'Sapporo', 'Fukuoka', 'Kobe',
  'Yokohama', 'Hiroshima', 'Nagasaki', 'Sendai', 'Chiba', 'Saitama',
  'Shizuoka', 'Nara', 'Okinawa', 'Hokkaido', 'Shinjuku', 'Shibuya',
  'Harajuku', 'Akihabara', 'Ginza', 'Ueno', 'Asakusa', 'Roppongi',
  'Ikebukuro', 'Odaiba', 'Kamakura', 'Hakone', 'Nikko', 'Mount Fuji',
  'Tokyo Tower', 'Tokyo Skytree', 'Senso-ji', 'Shibuya Crossing',
];

// ── 日文罗马字：机构 / 品牌 ─────────────────────────────────────────────────
const JA_ORGS: readonly string[] = [
  'Sony', 'Nintendo', 'Toyota', 'Honda', 'Nissan', 'Panasonic',
  'Nikon', 'Toshiba', 'Fujitsu', 'Hitachi', 'SoftBank', 'Rakuten', 'Uniqlo',
  'Muji', 'Shiseido', 'Mitsubishi', 'Subaru', 'Mazda', 'Yamaha',
  'Studio Ghibli',
];

// ── 日文罗马字：文化作品 / 角色 ─────────────────────────────────────────────
const JA_CULTURE: readonly string[] = [
  'Pokémon', 'Pikachu', 'Mario', 'Zelda', 'Godzilla', 'Doraemon',
  'Hello Kitty', 'Dragon Ball', 'Spirited Away',
];

// ── 韩文罗马字：姓氏 / 人名 ─────────────────────────────────────────────────
const KO_PEOPLE: readonly string[] = [
  'Kim', 'Choi', 'Jung', 'Jeong', 'Kang', 'Cho', 'Yoon', 'Jang', 'Lim',
  'Han', 'Kwon', 'Hwang', 'Ahn', 'Yoo', 'Hong', 'Jeon',
  'Baek', 'Heo', 'Nam', 'Noh', 'Joo', 'Koo', 'Ryu',
  'Min-jun', 'Seo-jun', 'Ji-ho', 'Ji-hoo', 'Ha-joon', 'Jun-woo', 'Do-yun',
  'Ye-jun', 'Si-woo', 'Ju-won', 'Hyun-woo', 'Ji-hun', 'Soo-bin', 'Ji-min',
  'Seo-yeon',
  'Minji', 'Minho', 'Jihun', 'Seoyeon', 'Jisoo',
];

// ── 韩文罗马字：地名 / 地标 ─────────────────────────────────────────────────
const KO_PLACES: readonly string[] = [
  'Korea', 'Seoul', 'Busan', 'Incheon', 'Daegu', 'Daejeon', 'Gwangju',
  'Ulsan', 'Suwon', 'Jeju', 'Jeonju', 'Gyeongju', 'Chuncheon', 'Gangneung',
  'Pohang', 'Changwon', 'Cheongju', 'Andong', 'Sokcho', 'Paju', 'Gangnam',
  'Hongdae', 'Myeongdong', 'Itaewon', 'Haeundae', 'Namsan', 'Gyeongbokgung',
  'Jeju Island', 'Han River', 'N Seoul Tower',
];

// ── 韩文罗马字：历史 / 文化 ─────────────────────────────────────────────────
const KO_CULTURE: readonly string[] = [
  'Joseon', 'Goryeo', 'Silla', 'Baekje', 'Goguryeo', 'Hangul', 'Hallyu',
  'Taekwondo', 'Hanbok', 'Chuseok', 'Seollal', 'K-pop', 'K-drama',
  'Squid Game', 'Bong Joon-ho', 'Park Chan-wook', 'Song Kang-ho',
];

// ── 韩文罗马字：机构 / 品牌 ─────────────────────────────────────────────────
const KO_ORGS: readonly string[] = [
  'Samsung', 'Hyundai', 'Kia', 'Naver', 'Kakao', 'Coupang', 'LG', 'SK',
  'Posco', 'Lotte', 'Hanwha', 'Doosan', 'Nongshim', 'BTS', 'BLACKPINK',
];

function toEntries(
  words: readonly string[],
  lang: ProperNounLang,
  kind: ProperNounKind,
): ProperNounEntry[] {
  return words.map((canonical) => ({ canonical, lang, kind }));
}

const RAW_ENTRIES: readonly ProperNounEntry[] = [
  ...toEntries(CORE_WORDS, 'core', 'core'),
  ...toEntries(EN_PEOPLE, 'en', 'person'),
  ...toEntries(EN_PLACES, 'en', 'place'),
  ...toEntries(EN_ORGS, 'en', 'org'),
  ...toEntries(EN_CULTURE, 'en', 'culture'),
  ...toEntries(JA_PEOPLE, 'ja', 'person'),
  ...toEntries(JA_PLACES, 'ja', 'place'),
  ...toEntries(JA_ORGS, 'ja', 'org'),
  ...toEntries(JA_CULTURE, 'ja', 'culture'),
  ...toEntries(KO_PEOPLE, 'ko', 'person'),
  ...toEntries(KO_PLACES, 'ko', 'place'),
  ...toEntries(KO_CULTURE, 'ko', 'culture'),
  ...toEntries(KO_ORGS, 'ko', 'org'),
];

/** 纯 ASCII 单词（不含空格 / 连字符 / 撇号 / 点号）才受黑名单约束。 */
const SINGLE_WORD_PATTERN = /^[A-Za-z]+$/;

function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/’/g, "'");
}

function buildBuiltinEntries(): ProperNounEntry[] {
  const seen = new Set<string>();
  const result: ProperNounEntry[] = [];

  for (const entry of RAW_ENTRIES) {
    const canonical = entry.canonical.trim();
    if (!canonical) continue;

    const key = normalizeKey(canonical);
    if (seen.has(key)) continue;

    // 多词 / 含符号专名允许包含黑名单词（如 Central Park、Song Kang-ho）。
    if (
      entry.lang !== 'core' &&
      SINGLE_WORD_PATTERN.test(canonical) &&
      PROPER_NOUN_BLACKLIST.has(key)
    ) {
      continue;
    }

    seen.add(key);
    result.push({ ...entry, canonical });
  }

  return result;
}

export const BUILTIN_PROPER_NOUNS: readonly ProperNounEntry[] = buildBuiltinEntries();

export function getBuiltinProperNouns(
  langs: readonly ProperNounLang[] = PROPER_NOUN_LANGS,
): ProperNounEntry[] {
  const enabled = new Set<ProperNounLang>(langs);
  return BUILTIN_PROPER_NOUNS.filter((entry) => enabled.has(entry.lang));
}

export interface ProperNounStats {
  total: number;
  byLang: Record<ProperNounLang, number>;
  byKind: Record<ProperNounKind, number>;
  blacklistCount: number;
  singleWordCount: number;
  multiWordCount: number;
}

export function getProperNounStats(): ProperNounStats {
  const byLang: Record<ProperNounLang, number> = { core: 0, en: 0, ja: 0, ko: 0 };
  const byKind: Record<ProperNounKind, number> = {
    core: 0,
    person: 0,
    place: 0,
    org: 0,
    culture: 0,
  };
  let singleWordCount = 0;

  for (const entry of BUILTIN_PROPER_NOUNS) {
    byLang[entry.lang] += 1;
    byKind[entry.kind] += 1;
    if (SINGLE_WORD_PATTERN.test(entry.canonical)) singleWordCount += 1;
  }

  return {
    total: BUILTIN_PROPER_NOUNS.length,
    byLang,
    byKind,
    blacklistCount: PROPER_NOUN_BLACKLIST.size,
    singleWordCount,
    multiWordCount: BUILTIN_PROPER_NOUNS.length - singleWordCount,
  };
}

export { normalizeKey as normalizeProperNounKey };
