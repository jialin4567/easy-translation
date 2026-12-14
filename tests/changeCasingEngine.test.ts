import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CASING_NAMES_STORAGE_KEY,
  endsWithSentenceTerminator,
  isAllCapsOrAllLower,
  loadCustomCasingNames,
  parseCustomCasingNames,
  previewChangeCasing,
  saveCustomCasingNames,
} from '@/modules/cleaner/changeCasingEngine';
import { SubtitleCue } from '@/modules/cleaner/cleanEngine';

function cue(id: string, index: number, ...lines: string[]): SubtitleCue {
  return { cueId: id, index, timestamp: '00:00:01,000 --> 00:00:02,000', lines };
}

class MemoryStorage {
  private store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('changeCasingEngine - normal mode', () => {
  it('converts ALL CAPS to natural sentence casing', () => {
    const items = previewChangeCasing([cue('c1', 1, 'HELLO WORLD')]);
    expect(items).toHaveLength(1);
    expect(items[0].after).toBe('Hello world');
  });

  it('converts all-lowercase to natural sentence casing', () => {
    const items = previewChangeCasing([cue('c1', 1, 'hello world')]);
    expect(items[0].after).toBe('Hello world');
  });

  it('skips already mixed-case cues when onlyAllCapsOrLower is on', () => {
    expect(previewChangeCasing([cue('c1', 1, 'Hello World')])).toEqual([]);
  });

  it('normalizes mixed-case cues when onlyAllCapsOrLower is off', () => {
    const items = previewChangeCasing([cue('c1', 1, 'Hello World')], {
      onlyAllCapsOrLower: false,
    });
    expect(items[0].after).toBe('Hello world');
  });

  it('capitalizes a new sentence after terminal punctuation', () => {
    const items = previewChangeCasing([
      cue('c1', 1, 'HELLO THERE.'),
      cue('c2', 2, 'AND WELCOME'),
    ]);
    expect(items.map((item) => item.after)).toEqual(['Hello there.', 'And welcome']);
  });

  it('keeps continuation lowercase after a comma-ended cue', () => {
    const items = previewChangeCasing([
      cue('c1', 1, 'HELLO THERE,'),
      cue('c2', 2, 'AND WELCOME'),
    ]);
    expect(items[1].after).toBe('and welcome');
  });

  it('treats Dr. as a non-terminal abbreviation across cues', () => {
    const items = previewChangeCasing([
      cue('c1', 1, 'HELLO DR.'),
      cue('c2', 2, 'WHO IS IT'),
    ]);
    expect(items[0].after).toBe('Hello Dr.');
    expect(items[1].after).toBe('who is it');
  });

  it('can ignore cross-cue continuation rules', () => {
    const items = previewChangeCasing(
      [cue('c1', 1, 'HELLO THERE,'), cue('c2', 2, 'AND WELCOME')],
      { respectCrossCueSentence: false },
    );
    expect(items[1].after).toBe('And welcome');
  });

  it('protects HTML and ASS tags while casing visible text', () => {
    const items = previewChangeCasing([
      cue('c1', 1, '{\\an8}<i>HELLO</i> WORLD'),
    ]);
    expect(items[0].after).toBe('{\\an8}<i>Hello</i> world');
  });

  it('preserves the pronoun I and its contractions', () => {
    const items = previewChangeCasing([
      cue('c1', 1, "i think i'm right and i'll go"),
    ]);
    expect(items[0].after).toBe("I think I'm right and I'll go");
  });

  it('restores built-in names and abbreviations', () => {
    const items = previewChangeCasing([cue('c1', 1, 'nasa and the fbi use ok')]);
    expect(items[0].after).toBe('NASA and the FBI use OK');
  });

  it('capitalizes dialogue after a hyphen and inside opening quotes', () => {
    const items = previewChangeCasing([
      cue('c1', 1, '- "hello there."'),
      cue('c2', 2, '- AND GOODBYE'),
    ]);
    expect(items[0].after).toBe('- "Hello there."');
    expect(items[1].after).toBe('- And goodbye');
  });

  it('restores multi-word custom proper names', () => {
    const items = previewChangeCasing(
      [cue('c1', 1, 'welcome to raccoon city')],
      { customNames: ['Raccoon City'] },
    );
    expect(items[0].after).toBe('Welcome to Raccoon City');
  });

  it('only returns cues whose text actually changed', () => {
    const items = previewChangeCasing([
      cue('c1', 1, 'Hello World'),
      cue('c2', 2, 'HELLO WORLD'),
    ]);
    expect(items.map((item) => item.cueId)).toEqual(['c2']);
  });
});

describe('changeCasingEngine - other modes', () => {
  it('fixNamesOnly only fixes names and I without touching sentence casing', () => {
    const items = previewChangeCasing(
      [cue('c1', 1, 'hello nasa i am here')],
      { mode: 'fixNamesOnly' },
    );
    expect(items[0].after).toBe('hello NASA I am here');
  });

  it('allUpper uppercases visible text only', () => {
    const items = previewChangeCasing(
      [cue('c1', 1, 'Hello <i>World</i> ♪')],
      { mode: 'allUpper' },
    );
    expect(items[0].after).toBe('HELLO <i>WORLD</i> ♪');
  });

  it('allLower lowercases visible text only', () => {
    const items = previewChangeCasing(
      [cue('c1', 1, 'HELLO <b>WORLD</b>')],
      { mode: 'allLower' },
    );
    expect(items[0].after).toBe('hello <b>world</b>');
  });
});

describe('changeCasingEngine - regression fixes', () => {
  // 高 2：句中点号 / 小数点 / 域名 / 带点缩写 / 句首数字
  it('keeps a.m. / p.m. lowercase and does not treat internal dots as sentence ends', () => {
    expect(previewChangeCasing([cue('c1', 1, 'AT 9 A.M. TODAY')])).toEqual([
      expect.objectContaining({ after: 'At 9 a.m. today' }),
    ]);
  });

  it('preserves dotted initialisms like U.S.A. and lowercases the following word', () => {
    const items = previewChangeCasing([cue('c1', 1, 'MADE IN THE U.S.A. TODAY')]);
    expect(items[0].after).toBe('Made in the U.S.A. today');
  });

  it('does not capitalize letters after domain dots', () => {
    const items = previewChangeCasing([cue('c1', 1, 'VISIT WWW.EXAMPLE.COM')]);
    expect(items[0].after).toBe('Visit www.example.com');
  });

  it('treats decimals as word-internal dots', () => {
    const items = previewChangeCasing([cue('c1', 1, 'VERSION 2.0 IS OUT')]);
    expect(items[0].after).toBe('Version 2.0 is out');
  });

  it('does not capitalize the word after a leading number', () => {
    expect(previewChangeCasing([cue('c1', 1, '30 MINUTES LATER')])[0].after).toBe(
      '30 minutes later',
    );
    expect(previewChangeCasing([cue('c2', 2, '100% SURE')])[0].after).toBe('100% sure');
  });

  // 高 3：高歧义内置词、词边界、自定义词优先
  it('no longer force-capitalizes ambiguous ordinary words May / March / RIP', () => {
    expect(previewChangeCasing([cue('c1', 1, 'YOU MAY GO')])[0].after).toBe('You may go');
    expect(previewChangeCasing([cue('c1', 1, "DON'T RIP IT")])[0].after).toBe("Don't rip it");
  });

  it('does not match a custom name inside a contraction', () => {
    const items = previewChangeCasing([cue('c1', 1, "I DON'T KNOW")], {
      customNames: ['Don'],
    });
    expect(items[0].after).toBe("I don't know");
  });

  it('lets custom names override built-in casing', () => {
    expect(previewChangeCasing([cue('c1', 1, 'nasa')])[0].after).toBe('NASA');
    expect(
      previewChangeCasing([cue('c2', 2, 'nasa')], { customNames: ['Nasa'] })[0].after,
    ).toBe('Nasa');
  });

  it('does not match St. / 4K inside numbers or abbreviations', () => {
    // 旧实现会把 `1ST.` 误还原为 `1St.`；现在应完全无改动。
    expect(
      previewChangeCasing([cue('c1', 1, 'THE 1ST. FLOOR')], { mode: 'fixNamesOnly' }),
    ).toEqual([]);
    expect(previewChangeCasing([cue('c1', 1, 'I BOUGHT A 14K RING')])[0].after).toBe(
      'I bought a 14k ring',
    );
  });

  it('still supports possessive forms of custom names', () => {
    expect(
      previewChangeCasing([cue('c1', 1, "stroud's house")], { customNames: ['Stroud'] })[0]
        .after,
    ).toBe("Stroud's house");
  });

  it('does not split non-possessive apostrophe words like ren\'ai / un\'altra', () => {
    // Ren / UN 都在内置词表中，但 `'ai` / `'altra` 不是所有格或 I 缩约，必须整词跳过。
    expect(
      previewChangeCasing([cue('c1', 1, "ren'ai and un'altra")], { mode: 'fixNamesOnly' }),
    ).toEqual([]);
  });

  it('normalizes uppercase possessives in fixNamesOnly while preserving the apostrophe', () => {
    expect(
      previewChangeCasing([cue('c1', 1, "JOHN'S CAR")], { mode: 'fixNamesOnly' })[0].after,
    ).toBe("John's CAR");
    expect(
      previewChangeCasing([cue('c2', 2, 'JOHN’S CAR')], { mode: 'fixNamesOnly' })[0].after,
    ).toBe('John’s CAR');
  });

  it('keeps I-contractions intact in fixNamesOnly', () => {
    expect(
      previewChangeCasing([cue('c1', 1, "i'm sure i've i'll i'd")], { mode: 'fixNamesOnly' })[0]
        .after,
    ).toBe("I'm sure I've I'll I'd");
  });

  // 中 5：句中引号 / 括号不强行大写，双人对话第二行正确大写
  it('does not force capitalization inside mid-sentence quotes or parentheses', () => {
    expect(previewChangeCasing([cue('c1', 1, 'THE "BEST" DAY')])[0].after).toBe(
      'The "best" day',
    );
    expect(previewChangeCasing([cue('c1', 1, 'HE WALKED IN (QUIETLY)')])[0].after).toBe(
      'He walked in (quietly)',
    );
  });

  it('capitalizes each dialogue line after a leading dash', () => {
    const items = previewChangeCasing([cue('c1', 1, '- WAIT A SECOND\n- NO, STOP!')]);
    expect(items[0].after).toBe('- Wait a second\n- No, stop!');
  });

  it('capitalizes a dialogue continuation cue even without previous terminator', () => {
    const items = previewChangeCasing([
      cue('c1', 1, 'WAIT A SECOND'),
      cue('c2', 2, "- NO, I CAN'T."),
    ]);
    expect(items.map((item) => item.after)).toEqual(["Wait a second", "- No, I can't."]);
  });

  // 低 8：HTML 保护正则不吞比较符
  it('does not treat comparison operators as HTML tags', () => {
    const items = previewChangeCasing([cue('c1', 1, '5 < 10 AND 20 > 15')]);
    expect(items[0].after).toBe('5 < 10 and 20 > 15');
  });

  it('still protects real HTML tags after tightening the pattern', () => {
    const items = previewChangeCasing([cue('c1', 1, '5 < 10 <i>AND</i> 20 > 15')]);
    expect(items[0].after).toBe('5 < 10 <i>and</i> 20 > 15');
  });
});

describe('changeCasingEngine - built-in proper noun dictionary', () => {
  it('restores English people, places, organizations and multi-word names', () => {
    expect(
      previewChangeCasing([cue('c1', 1, 'john met mary at google in london')])[0].after,
    ).toBe('John met Mary at Google in London');
    expect(
      previewChangeCasing([cue('c1', 1, 'welcome to central park and the white house')])[0]
        .after,
    ).toBe('Welcome to Central Park and the White House');
  });

  it('restores Japanese romanized names, places and brands', () => {
    expect(
      previewChangeCasing([
        cue('c1', 1, 'tanaka went to tokyo and saw mount fuji'),
      ])[0].after,
    ).toBe('Tanaka went to Tokyo and saw Mount Fuji');
    expect(
      previewChangeCasing([cue('c1', 1, 'studio ghibli made spirited away')])[0].after,
    ).toBe('Studio Ghibli made Spirited Away');
  });

  it('restores Korean romanized names, places, hyphenated names and brands', () => {
    expect(
      previewChangeCasing([cue('c1', 1, 'min-jun flew from seoul to jeju island')])[0].after,
    ).toBe('Min-jun flew from Seoul to Jeju Island');
    expect(
      previewChangeCasing([cue('c1', 1, 'samsung and hyundai are in korea')])[0].after,
    ).toBe('Samsung and Hyundai are in Korea');
    expect(previewChangeCasing([cue('c1', 1, 'the han river in seoul')])[0].after).toBe(
      'The Han River in Seoul',
    );
  });

  it('restores possessives without breaking contractions', () => {
    expect(previewChangeCasing([cue('c1', 1, "tokyo's skyline and john's car")])[0].after).toBe(
      "Tokyo's skyline and John's car",
    );
    expect(
      previewChangeCasing([cue('c1', 1, "i don't know why i'm here")], {
        customNames: ['Don'],
      })[0].after,
    ).toBe("I don't know why I'm here");
  });

  it('never auto-capitalizes ambiguous blacklisted words', () => {
    expect(
      previewChangeCasing([cue('c1', 1, 'i will pay the bill in the park in may')])[0].after,
    ).toBe('I will pay the bill in the park in may');
  });

  it('lets custom names explicitly enable blacklisted words and override built-ins', () => {
    expect(
      previewChangeCasing([cue('c1', 1, 'bill parked his car near the park')], {
        customNames: ['Bill', 'Park'],
      })[0].after,
    ).toBe('Bill parked his car near the Park');

    expect(
      previewChangeCasing([cue('c1', 1, 'tokyo')], { customNames: ['TOKYO'] })[0].after,
    ).toBe('TOKYO');
  });

  it('honors language group switches for ja / ko while core and en stay on', () => {
    const options = {
      mode: 'fixNamesOnly' as const,
      enabledDictLangs: ['core', 'en'] as const,
    };
    expect(
      previewChangeCasing([cue('c1', 1, 'tokyo and seoul and john')], options)[0].after,
    ).toBe('tokyo and seoul and John');

    expect(
      previewChangeCasing(
        [cue('c1', 1, 'tokyo and seoul and john')],
        { mode: 'fixNamesOnly', enabledDictLangs: ['core', 'en', 'ja', 'ko'] },
      )[0].after,
    ).toBe('Tokyo and Seoul and John');
  });

  it('stays fast for large subtitle files (500 cues)', () => {
    const cues = Array.from({ length: 500 }, (_, index) =>
      cue(
        `c${index + 1}`,
        index + 1,
        index % 2 === 0 ? 'john went to tokyo with samsung' : 'min-jun met tanaka in seoul',
      ),
    );

    const started = Date.now();
    const items = previewChangeCasing(cues);
    const elapsed = Date.now() - started;

    expect(items).toHaveLength(500);
    expect(items[0].after).toBe('John went to Tokyo with Samsung');
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('changeCasingEngine - helpers', () => {
  it('detects all-caps / all-lower cues with at least two letters', () => {
    expect(isAllCapsOrAllLower('HELLO')).toBe(true);
    expect(isAllCapsOrAllLower('hello')).toBe(true);
    expect(isAllCapsOrAllLower('Hello')).toBe(false);
    expect(isAllCapsOrAllLower('A')).toBe(false);
    expect(isAllCapsOrAllLower('<i>HELLO</i>')).toBe(true);
  });

  it('excludes abbreviation dots from sentence terminators', () => {
    expect(endsWithSentenceTerminator('Hello.')).toBe(true);
    expect(endsWithSentenceTerminator('Hello...')).toBe(true);
    expect(endsWithSentenceTerminator('Saw Dr.')).toBe(false);
    expect(endsWithSentenceTerminator('At 9 a.m.')).toBe(false);
    expect(endsWithSentenceTerminator('Hello,')).toBe(false);
  });

  it('parses comma/newline separated custom names and dedupes', () => {
    expect(
      parseCustomCasingNames('Raccoon City, Umbrella Corporation\nmr. smith, RACCOON CITY'),
    ).toEqual(['Raccoon City', 'Umbrella Corporation', 'mr. smith']);
  });

  it('persists custom names safely through localStorage', () => {
    const storage = new MemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });

    saveCustomCasingNames('Raccoon City');
    expect(storage.getItem(CASING_NAMES_STORAGE_KEY)).toBe('Raccoon City');
    expect(loadCustomCasingNames()).toBe('Raccoon City');
  });

  it('returns empty custom names when window is unavailable', () => {
    vi.stubGlobal('window', undefined);
    expect(loadCustomCasingNames()).toBe('');
    expect(() => saveCustomCasingNames('Raccoon City')).not.toThrow();
  });
});
