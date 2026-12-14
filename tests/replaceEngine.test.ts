import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubtitleCue } from '@/modules/cleaner/cleanEngine';
import {
  applyReplaceTextEdits,
  buildReplaceEdits,
  buildReplaceRuleGroupsExport,
  collectReplaceMatches,
  compileRule,
  computeReplaceDiff,
  createDefaultReplaceRules,
  createEmptyReplaceRule,
  createEmptyReplaceRuleGroup,
  exportReplaceRuleGroupsJson,
  filterReplaceRuleGroups,
  filterReplaceRules,
  findNextMatch,
  findPreviousMatch,
  flattenReplaceGroupRules,
  importReplaceRuleGroupsJson,
  isWholeWordMatch,
  loadReplaceRuleGroups,
  loadReplaceRules,
  MAX_REPLACE_RULES,
  migrateLegacyReplaceRules,
  previewReplace,
  previewReplaceDetailed,
  previewReplaceGroups,
  REPLACE_RULE_GROUPS_STORAGE_KEY,
  REPLACE_RULES_STORAGE_KEY,
  replaceAllMatches,
  replaceSingleMatch,
  ReplaceRule,
  ReplaceRuleGroup,
  saveReplaceRuleGroups,
  saveReplaceRules,
  sanitizeReplaceRuleGroups,
  sanitizeReplaceRules,
  summarizeReplaceMatches,
} from '@/modules/cleaner/replaceEngine';

function rule(patch: Partial<Omit<ReplaceRule, 'id'>> & { id?: string } = {}): ReplaceRule {
  return { ...createEmptyReplaceRule(patch), id: patch.id ?? 'rule-1' };
}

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

function stubWindow() {
  const localStorage = new MemoryStorage();
  vi.stubGlobal('window', { localStorage });
  return localStorage;
}

describe('replaceEngine - rule compilation', () => {
  it('treats plain mode as case-insensitive literal text', () => {
    const compiled = compileRule(rule({ find: 'TEH', replace: 'the', mode: 'plain' }));
    expect(compiled.error).toBeUndefined();
    expect('Teh cat and teh dog'.replace(compiled.re as RegExp, 'the')).toBe(
      'the cat and the dog',
    );
  });

  it('escapes regex metacharacters in non-regex modes', () => {
    const compiled = compileRule(rule({ find: 'a.b', mode: 'caseSensitive' }));
    expect(compiled.re?.test('a.b')).toBe(true);
    expect(compiled.re?.test('axb')).toBe(false);
  });

  it('keeps case sensitivity in caseSensitive mode and supports groups in regex mode', () => {
    const literal = compileRule(rule({ find: 'OK', mode: 'caseSensitive' }));
    expect('ok'.replace(literal.re as RegExp, 'X')).toBe('ok');
    expect('OK'.replace(literal.re as RegExp, 'X')).toBe('X');

    const regex = compileRule(rule({ find: '(\\d+)fps', replace: '$1 FPS', mode: 'regex' }));
    expect('24fps'.replace(regex.re as RegExp, '$1 FPS')).toBe('24 FPS');
  });

  it('reports invalid regex instead of throwing', () => {
    const compiled = compileRule(rule({ find: '(', mode: 'regex' }));
    expect(compiled.re).toBeNull();
    expect(compiled.error).toBeTruthy();
  });

  it('treats an empty find string as a no-op', () => {
    expect(compileRule(rule({ find: '' })).re).toBeNull();
  });
});

describe('replaceEngine - preview', () => {
  it('applies enabled rules in array order and only returns changed cues', () => {
    const cues = [
      cue('c1', 1, 'Teh  cat'),
      cue('c2', 2, 'clean line'),
      cue('c3', 3, '  extra   spaces  '),
    ];
    const rules = [
      rule({ id: 'r1', find: 'teh', replace: 'the', mode: 'plain' }),
      rule({ id: 'r2', find: '[ ]{2,}', replace: ' ', mode: 'regex' }),
      rule({ id: 'r3', find: 'ignored', replace: 'x', mode: 'plain', enabled: false }),
    ];

    const preview = previewReplace(cues, rules);
    expect(preview.map((item) => item.cueId)).toEqual(['c1', 'c3']);
    expect(preview[0].after).toBe('the cat');
    expect(preview[1].after).toBe(' extra spaces ');
    expect(preview[0].hitRuleIds).toEqual(['r1', 'r2']);
    expect(preview[0].hitCount).toBe(2);
    expect(preview[1].hitRuleIds).toEqual(['r2']);
  });

  it('skips rules with invalid regex and still applies the remaining ones', () => {
    const rules = [
      rule({ id: 'bad', find: '(', mode: 'regex' }),
      rule({ id: 'ok', find: 'teh', replace: 'the' }),
    ];
    const preview = previewReplace([cue('c1', 1, 'teh')], rules);
    expect(preview).toHaveLength(1);
    expect(preview[0].after).toBe('the');
    expect(preview[0].hitRuleIds).toEqual(['ok']);
  });

  it('keeps multi-line text intact and returns empty list when nothing matches', () => {
    const preview = previewReplace([cue('c1', 1, 'line one', 'line two')], [
      rule({ find: 'two', replace: '2' }),
    ]);
    expect(preview[0].before).toBe('line one\nline two');
    expect(preview[0].after).toBe('line one\nline 2');

    expect(previewReplace([cue('c1', 1, 'abc')], [rule({ find: 'zzz' })])).toEqual([]);
    expect(previewReplace([], [rule({ find: 'a' })])).toEqual([]);
  });

  it('does not interpret $ references in plain replacement text', () => {
    const preview = previewReplace([cue('c1', 1, 'price')], [
      rule({ find: 'price', replace: '$1 100', mode: 'plain' }),
    ]);
    expect(preview[0].after).toBe('$1 100');
  });

  it('extracts edits only for selected cue ids', () => {
    const preview = previewReplace(
      [cue('c1', 1, 'a'), cue('c2', 2, 'a')],
      [rule({ find: 'a', replace: 'b' })],
    );
    expect(buildReplaceEdits(preview, new Set(['c2']))).toEqual({ c2: 'b' });
    expect(buildReplaceEdits(preview, new Set())).toEqual({});
  });

  it('drops replacements whose result is empty or whitespace only', () => {
    const preview = previewReplace(
      [cue('c1', 1, 'delete me'), cue('c2', 2, 'wipe me')],
      [
        rule({ id: 'r1', find: 'delete me', replace: '' }),
        rule({ id: 'r2', find: 'wipe me', replace: '   ' }),
      ],
    );
    expect(preview).toEqual([]);
  });
});

describe('replaceEngine - applying edits into manual overrides', () => {
  const baseCues = [
    cue('c1', 1, 'foo'),
    cue('c2', 2, 'hello'),
  ];

  it('writes text overrides and reports only actually changed cues', () => {
    const { overrides, appliedCount } = applyReplaceTextEdits(baseCues, {}, { c1: 'bar' });
    expect(appliedCount).toBe(1);
    expect(overrides).toEqual({ c1: { lines: ['bar'] } });
  });

  it('removes the override when the replacement restores the baseline text', () => {
    // 先 foo -> bar，再 bar -> foo（与基准一致）
    const first = applyReplaceTextEdits(baseCues, {}, { c1: 'bar' });
    expect(first.overrides.c1).toEqual({ lines: ['bar'] });

    const reverted = applyReplaceTextEdits(baseCues, first.overrides, { c1: 'foo' });
    expect(reverted.appliedCount).toBe(1);
    expect(reverted.overrides.c1).toBeUndefined();

    // 已经是基准文本时再应用同一替换不算生效
    const noop = applyReplaceTextEdits(baseCues, {}, { c1: 'foo' });
    expect(noop.appliedCount).toBe(0);
    expect(noop.overrides).toEqual({});
  });

  it('ignores blank results and unknown cue ids without creating dirty overrides', () => {
    const { overrides, appliedCount } = applyReplaceTextEdits(baseCues, {}, {
      c1: '   ',
      missing: 'x',
    });
    expect(appliedCount).toBe(0);
    expect(overrides).toEqual({});
  });

  it('preserves an existing timestamp-only override while applying text', () => {
    const existing = { c1: { timestamp: '00:00:01,100 --> 00:00:02,400' } };
    const { overrides } = applyReplaceTextEdits(baseCues, existing, { c1: 'bar' });
    expect(overrides.c1).toEqual({
      lines: ['bar'],
      timestamp: '00:00:01,100 --> 00:00:02,400',
    });
  });
});

describe('replaceEngine - rule set persistence and sanitizing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ships disabled sample rules only', () => {
    const defaults = createDefaultReplaceRules();
    expect(defaults.length).toBeGreaterThan(0);
    expect(defaults.every((item) => item.enabled === false)).toBe(true);
    expect(new Set(defaults.map((item) => item.id)).size).toBe(defaults.length);
  });

  it('drops empty finds, unknown modes and duplicate ids, and caps the list length', () => {
    const raw = [
      { id: 'a', find: 'x', replace: 'y', mode: 'bogus' },
      { id: 'a', find: 'dup', replace: 'y', mode: 'plain' },
      { id: 'b', find: '', replace: 'y', mode: 'plain' },
      'not-an-object',
      { id: '', find: 'keep', replace: 123, mode: 'regex' },
      ...Array.from({ length: MAX_REPLACE_RULES + 20 }, (_, i) => ({
        id: `bulk-${i}`,
        find: `f${i}`,
        replace: 'v',
        mode: 'plain',
      })),
    ];

    const rules = sanitizeReplaceRules({ version: 1, rules: raw });
    expect(rules.length).toBeLessThanOrEqual(MAX_REPLACE_RULES);
    expect(rules.length).toBeGreaterThan(MAX_REPLACE_RULES - 5);
    expect(rules[0]).toMatchObject({ id: 'a', find: 'x', mode: 'plain' });
    expect(rules[1]).toMatchObject({ find: 'keep', replace: '', mode: 'regex' });
    expect(rules[1].id).toBeTruthy();
    expect(rules.every((item) => item.find.length > 0)).toBe(true);
  });

  it('reads defaults on empty / corrupt storage and round-trips saved rules', () => {
    const storage = stubWindow();
    expect(loadReplaceRules().length).toBe(createDefaultReplaceRules().length);

    storage.setItem(REPLACE_RULES_STORAGE_KEY, '{broken json');
    expect(loadReplaceRules().length).toBe(createDefaultReplaceRules().length);

    saveReplaceRules([rule({ id: 'persisted', find: 'foo', replace: 'bar' })]);
    const stored = JSON.parse(storage.getItem(REPLACE_RULES_STORAGE_KEY) ?? '{}');
    expect(stored.version).toBe(1);
    expect(stored.rules).toHaveLength(1);
    expect(loadReplaceRules()[0]).toMatchObject({ id: 'persisted', find: 'foo', replace: 'bar' });
  });

  it('is SSR-safe when window is undefined', () => {
    vi.stubGlobal('window', undefined);
    expect(() => saveReplaceRules([rule({ find: 'a' })])).not.toThrow();
    expect(loadReplaceRules().length).toBe(createDefaultReplaceRules().length);
  });
});

function group(
  patch: Partial<Omit<ReplaceRuleGroup, 'id' | 'rules'>> & {
    id?: string;
    rules?: ReplaceRule[];
  } = {},
): ReplaceRuleGroup {
  return {
    id: patch.id ?? 'group-1',
    name: patch.name ?? '默认规则组',
    enabled: patch.enabled ?? true,
    rules: patch.rules ?? [],
  };
}

describe('replaceEngine - whole word matching', () => {
  it('does not hit substrings inside English words', () => {
    const preview = previewReplace([cue('c1', 1, 'the he said')], [
      rule({ find: 'he', replace: 'X', wholeWord: true }),
    ]);
    expect(preview[0].after).toBe('the X said');
  });

  it('still matches terms that start or end with punctuation', () => {
    const preview = previewReplace([cue('c1', 1, 'well... ok')], [
      rule({ find: '...', replace: '…', wholeWord: true }),
    ]);
    expect(preview[0].after).toBe('well… ok');
  });

  it('treats CJK as word characters and blocks partial compounds', () => {
    const preview = previewReplace([cue('c1', 1, '青苹果 苹果。')], [
      rule({ find: '苹果', replace: '橙子', wholeWord: true }),
    ]);
    expect(preview[0].after).toBe('青苹果 橙子。');
    expect(isWholeWordMatch('青苹果', 1, 3)).toBe(false);
    expect(isWholeWordMatch('苹果。', 0, 2)).toBe(true);
  });

  it('never matches digits glued to letters', () => {
    const preview = previewReplace([cue('c1', 1, 'route66 66')], [
      rule({ find: '66', replace: '77', wholeWord: true }),
    ]);
    expect(preview[0].after).toBe('route66 77');
  });
});

describe('replaceEngine - case sensitivity switches', () => {
  it('supports explicit caseSensitive on plain rules', () => {
    const cues = [cue('c1', 1, 'OK ok')];
    expect(
      previewReplace(cues, [
        rule({ find: 'ok', replace: 'X', mode: 'plain', caseSensitive: true }),
      ])[0].after,
    ).toBe('OK X');
    expect(
      previewReplace(cues, [
        rule({ find: 'ok', replace: 'X', mode: 'plain', caseSensitive: false }),
      ])[0].after,
    ).toBe('X X');
  });

  it('adds the i flag to regex rules when caseSensitive is false', () => {
    const cues = [cue('c1', 1, 'ok OK')];
    expect(
      previewReplace(cues, [
        rule({ find: 'ok', replace: 'X', mode: 'regex', caseSensitive: false }),
      ])[0].after,
    ).toBe('X X');
    expect(
      previewReplace(cues, [
        rule({ find: 'ok', replace: 'X', mode: 'regex', caseSensitive: true }),
      ])[0].after,
    ).toBe('X OK');
  });

  it('keeps legacy caseSensitive mode case-sensitive unless explicitly overridden', () => {
    const cues = [cue('c1', 1, 'OK ok')];
    expect(
      previewReplace(cues, [rule({ find: 'ok', replace: 'X', mode: 'caseSensitive' })])[0]
        .after,
    ).toBe('OK X');
    expect(
      previewReplace(cues, [
        rule({ find: 'ok', replace: 'X', mode: 'caseSensitive', caseSensitive: false }),
      ])[0].after,
    ).toBe('X X');
  });
});

describe('replaceEngine - single match navigation', () => {
  const cues = [cue('c1', 1, 'he he', 'he'), cue('c2', 2, 'he')];

  it('collects positions, occurrence indexes and line indexes', () => {
    const matches = collectReplaceMatches(cues, [
      rule({ find: 'he', wholeWord: true }),
    ]);
    expect(matches.map((item) => [item.cueId, item.occurrenceIndex, item.start, item.lineIndex])).toEqual([
      ['c1', 0, 0, 0],
      ['c1', 1, 3, 0],
      ['c1', 2, 6, 1],
      ['c2', 0, 0, 0],
    ]);
    expect(matches[0].matchedText).toBe('he');
    expect(summarizeReplaceMatches(matches)).toEqual({
      matchCount: 4,
      cueCount: 2,
      lineCount: 3,
    });
  });

  it('cycles forward and backward through matches', () => {
    const matches = collectReplaceMatches(cues, [rule({ find: 'he' })]);
    expect(findNextMatch(matches)?.start).toBe(0);
    expect(findNextMatch(matches, { cueId: 'c1', start: 0 })?.start).toBe(3);
    expect(findNextMatch(matches, { cueId: 'c2', start: 0 })?.cueId).toBe('c1');
    expect(findPreviousMatch(matches)?.cueId).toBe('c2');
    expect(findPreviousMatch(matches, { cueId: 'c1', start: 0 })?.cueId).toBe('c2');
    expect(findNextMatch([], null)).toBeNull();
  });

  it('replaces only the targeted occurrence and returns the caret', () => {
    const result = replaceSingleMatch(cues, rule({ find: 'he', replace: 'she' }), {
      cueId: 'c1',
      start: 3,
    });
    expect(result?.before).toBe('he he\nhe');
    expect(result?.after).toBe('he she\nhe');
    expect(result?.caret).toBe(6);
    expect(result?.replacementText).toBe('she');
  });

  it('returns null for stale positions', () => {
    expect(
      replaceSingleMatch(cues, rule({ find: 'he' }), { cueId: 'c1', start: 1 }),
    ).toBeNull();
    expect(
      replaceSingleMatch(cues, rule({ find: 'he' }), { cueId: 'missing', start: 0 }),
    ).toBeNull();
  });

  it('keeps $ literal in plain mode and expands groups in regex mode', () => {
    expect(
      replaceSingleMatch([cue('c1', 1, 'price')], rule({ find: 'price', replace: '$& 100' }), {
        cueId: 'c1',
        start: 0,
      })?.after,
    ).toBe('$& 100');
    expect(
      replaceSingleMatch(
        [cue('c1', 1, '24fps 30fps')],
        rule({ find: '(\\d+)fps', replace: '$1 FPS', mode: 'regex' }),
        { cueId: 'c1', start: 6 },
      )?.after,
    ).toBe('24fps 30 FPS');
  });
});

describe('replaceEngine - replace all', () => {
  it('returns edits plus stats and skips blank results', () => {
    const cues = [cue('c1', 1, 'he he'), cue('c2', 2, 'he'), cue('c3', 3, 'wipe')];
    const all = replaceAllMatches(cues, rule({ find: 'he', replace: 'she' }));
    expect(all.edits).toEqual({ c1: 'she she', c2: 'she' });
    expect(all.stats).toEqual({ matchCount: 3, cueCount: 2, lineCount: 2 });

    const wiped = replaceAllMatches(cues, rule({ find: 'wipe', replace: '   ' }));
    expect(wiped.edits.c3).toBeUndefined();
    expect(wiped.stats.matchCount).toBe(0);
  });
});

describe('replaceEngine - groups and persistence', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sanitizes groups and dedupes group / rule ids across groups', () => {
    const groups = sanitizeReplaceRuleGroups({
      version: 1,
      groups: [
        {
          id: 'g1',
          name: '  OCR  ',
          rules: [{ id: 'r1', find: 'a', replace: 'b' }],
        },
        { id: 'g1', name: 'dup', rules: [{ id: 'r2', find: 'c', replace: 'd' }] },
        { name: '  ', rules: [{ id: 'r1', find: 'e', replace: 'f' }] },
      ],
    });
    expect(groups.map((item) => item.name)).toEqual(['OCR', '规则组 3']);
    expect(groups[1].id).toBeTruthy();
    expect(groups[1].rules).toEqual([]);
  });

  it('migrates legacy flat rules into a default group', () => {
    const migrated = migrateLegacyReplaceRules({
      version: 1,
      rules: [{ id: 'r1', find: 'a', replace: 'b', mode: 'plain', note: '' }],
    });
    expect(migrated).toHaveLength(1);
    expect(migrated[0]).toMatchObject({ id: 'replace-default-group', enabled: true });
    expect(migrated[0].rules.map((item) => item.id)).toEqual(['r1']);

    // 空规则不生成幽灵分组
    expect(migrateLegacyReplaceRules({ rules: [] })).toEqual([]);
  });

  it('loads legacy storage as a default group and mirrors groups back to flat rules', () => {
    const storage = stubWindow();
    storage.setItem(
      REPLACE_RULES_STORAGE_KEY,
      JSON.stringify({ version: 1, rules: [{ id: 'legacy', find: 'a', replace: 'b' }] }),
    );
    expect(loadReplaceRuleGroups()[0].rules.map((item) => item.id)).toEqual(['legacy']);

    saveReplaceRuleGroups([
      group({
        id: 'g1',
        rules: [
          rule({ id: 'r1', find: 'a', replace: 'b' }),
          rule({ id: 'r2', find: 'c', replace: 'd' }),
        ],
      }),
    ]);
    expect(JSON.parse(storage.getItem(REPLACE_RULE_GROUPS_STORAGE_KEY) ?? '{}').groups).toHaveLength(1);
    expect(
      JSON.parse(storage.getItem(REPLACE_RULES_STORAGE_KEY) ?? '{}').rules.map(
        (item: { id: string }) => item.id,
      ),
    ).toEqual(['r1', 'r2']);
    expect(loadReplaceRuleGroups()[0].rules).toHaveLength(2);
  });

  it('creates empty groups with sane defaults', () => {
    const created = createEmptyReplaceRuleGroup();
    expect(created.enabled).toBe(true);
    expect(created.rules).toEqual([]);
    expect(created.id).toBeTruthy();
  });

  it('filters rules by keyword, mode and enabled state', () => {
    const rules = [
      rule({ id: 'r1', find: 'OCR', replace: 'x', note: 'typo', enabled: true }),
      rule({ id: 'r2', find: 'a', replace: 'b', mode: 'regex', enabled: false }),
      rule({ id: 'r3', find: 'hello', replace: 'hi', description: 'greeting' }),
    ];
    expect(filterReplaceRules(rules, { keyword: 'greet' }).map((item) => item.id)).toEqual(['r3']);
    expect(filterReplaceRules(rules, { mode: 'regex' }).map((item) => item.id)).toEqual(['r2']);
    expect(filterReplaceRules(rules, { enabled: false }).map((item) => item.id)).toEqual(['r2']);
    expect(
      filterReplaceRuleGroups([group({ rules })], { enabled: true })[0].rules.map(
        (item) => item.id,
      ),
    ).toEqual(['r1', 'r3']);
  });
});

describe('replaceEngine - group preview, diff and stats', () => {
  it('only runs enabled groups and enabled rules', () => {
    const cues = [cue('c1', 1, 'teh teh')];
    const rules = [rule({ id: 'r1', find: 'teh', replace: 'the' })];
    expect(previewReplaceGroups(cues, [group({ enabled: false, rules })])).toEqual([]);
    expect(
      previewReplaceGroups(cues, [
        group({ id: 'g1', rules: [rule({ id: 'r1', find: 'teh', replace: 'the', enabled: false })] }),
      ]),
    ).toEqual([]);

    const preview = previewReplaceGroups(cues, [group({ rules })]);
    expect(preview[0].after).toBe('the the');
    expect(preview[0].hitRuleIds).toEqual(['r1']);
    expect(preview[0].hitCount).toBe(2);
    expect(preview[0].changedLineCount).toBe(1);
    expect(flattenReplaceGroupRules([group({ enabled: false, rules })], true)).toEqual([]);
  });

  it('reports stats and inline diff segments', () => {
    const result = previewReplaceDetailed(
      [cue('c1', 1, 'teh cat', 'teh dog'), cue('c2', 2, 'clean')],
      [rule({ id: 'r1', find: 'teh', replace: 'the' })],
    );
    expect(result.stats).toEqual({ cueCount: 1, lineCount: 2, replacementCount: 2 });
    const types = new Set(result.items[0].diff.map((segment) => segment.type));
    expect(types.has('equal')).toBe(true);
    expect(types.has('removed')).toBe(true);
    expect(types.has('added')).toBe(true);
    expect(computeReplaceDiff('a b', 'a c')).toEqual([
      { type: 'equal', text: 'a ' },
      { type: 'removed', text: 'b' },
      { type: 'added', text: 'c' },
    ]);
    expect(computeReplaceDiff('same', 'same')).toEqual([{ type: 'equal', text: 'same' }]);
  });
});

describe('replaceEngine - group import / export', () => {
  const groups = [
    group({
      id: 'g1',
      name: 'OCR',
      rules: [rule({ id: 'r1', find: 'teh', replace: 'the' })],
    }),
    group({
      id: 'g2',
      name: '标点',
      enabled: false,
      rules: [rule({ id: 'r2', find: '\\.\\.\\.', replace: '…', mode: 'regex' })],
    }),
  ];

  it('exports all groups or a single selected group', () => {
    const all = buildReplaceRuleGroupsExport(groups);
    expect(all.app).toBe('subtitle-pipeline');
    expect(all.kind).toBe('replace-rule-groups');
    expect(all.groups).toHaveLength(2);
    expect(JSON.parse(exportReplaceRuleGroupsJson(groups, { groupIds: ['g2'] })).groups).toHaveLength(1);
  });

  it('imports groups, resolving id conflicts and dropping invalid regex', () => {
    const payload = JSON.stringify({
      groups: [
        {
          id: 'g1',
          name: 'OCR',
          rules: [
            { id: 'r1', find: 'teh', replace: 'the' },
            { id: 'bad', find: '(', replace: 'x', mode: 'regex' },
          ],
        },
      ],
    });
    const existing = [group({ id: 'g1', rules: [rule({ id: 'r1', find: 'a', replace: 'b' })] })];
    const result = importReplaceRuleGroupsJson(payload, existing);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.groups).toHaveLength(2);
    expect(result.renamedGroupCount).toBe(1);
    expect(result.importedGroupCount).toBe(1);
    expect(result.importedRuleCount).toBe(1);
    expect(result.skippedRuleCount).toBe(1);

    const imported = result.groups[1];
    expect(imported.id).toBe('g1-2');
    expect(imported.rules[0].id).toBe('r1-2');
  });

  it('rejects corrupt or empty payloads', () => {
    expect(importReplaceRuleGroupsJson('{oops').ok).toBe(false);
    expect(importReplaceRuleGroupsJson('{}').ok).toBe(false);
    expect(
      importReplaceRuleGroupsJson(JSON.stringify({ groups: [{ name: 'x', rules: [] }] })).ok,
    ).toBe(true);
  });
});

describe('replaceEngine - 200 rule import limits', () => {
  function groupWithRules(id: string, count: number): ReplaceRuleGroup {
    return group({
      id,
      rules: Array.from({ length: count }, (_, index) =>
        rule({
          id: `${id}-r${index}`,
          find: `${id}-find-${index}`,
          replace: 'x',
        }),
      ),
    });
  }

  it('truncates imported rules at the global 200 cap and counts skips', () => {
    const payload = {
      groups: [
        {
          id: 'incoming',
          name: '导入组',
          rules: Array.from({ length: 20 }, (_, index) =>
            rule({ id: `new-${index}`, find: `new-${index}`, replace: 'y' }),
          ),
        },
      ],
    };

    const result = importReplaceRuleGroupsJson(
      JSON.stringify(payload),
      [groupWithRules('base', 190)],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.importedRuleCount).toBe(10);
    expect(result.skippedRuleCount).toBe(10);
    expect(result.groups.reduce((sum, item) => sum + item.rules.length, 0)).toBe(
      MAX_REPLACE_RULES,
    );
  });

  it('keeps empty groups importable even when rules are already full', () => {
    const payload = {
      groups: [
        { id: 'empty-group', name: '空组', rules: [] },
        {
          id: 'overflow',
          name: '溢出组',
          rules: [rule({ id: 'overflow-r1', find: 'a', replace: 'b' })],
        },
      ],
    };

    const result = importReplaceRuleGroupsJson(
      JSON.stringify(payload),
      [groupWithRules('base', MAX_REPLACE_RULES)],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.groups.map((item) => item.id)).toEqual(['base', 'empty-group']);
    expect(result.groups[1].rules).toEqual([]);
    expect(result.importedGroupCount).toBe(1);
    expect(result.importedRuleCount).toBe(0);
    expect(result.skippedRuleCount).toBe(1);
  });

  it('keeps trailing empty groups when sanitize hits the rule quota', () => {
    const sanitized = sanitizeReplaceRuleGroups({
      version: 1,
      groups: [
        {
          id: 'full',
          name: '满组',
          rules: Array.from({ length: MAX_REPLACE_RULES }, (_, index) =>
            rule({ id: `r${index}`, find: `f${index}`, replace: 'x' }),
          ),
        },
        { id: 'empty', name: '空组', rules: [] },
      ],
    });

    expect(sanitized.map((item) => item.id)).toEqual(['full', 'empty']);
    expect(sanitized[1].rules).toEqual([]);
  });
});

describe('replaceEngine - regex replacement capture bounds', () => {
  function replaceWith(find: string, template: string, text: string): string | undefined {
    return replaceSingleMatch(
      [cue('c1', 1, text)],
      rule({ find, replace: template, mode: 'regex' }),
      { cueId: 'c1', start: 0 },
    )?.after;
  }

  it('leaves out-of-range $NN untouched instead of swallowing the dollar', () => {
    expect(replaceWith('a', '$10', 'a')).toBe('$10');
    expect(replaceWith('(a)', '$99', 'a')).toBe('$99');
  });

  it('expands $NN as single group plus literal digit only when the group exists', () => {
    expect(replaceWith('(a)', '$10', 'a')).toBe('a0');
    expect(replaceWith('(a)(b)', '$21', 'ab')).toBe('b1');
  });

  it('keeps $0 literal', () => {
    expect(replaceWith('(a)', '$0', 'a')).toBe('$0');
  });
});

describe('replaceEngine - effective mode filtering', () => {
  const rules = [
    rule({ id: 'plain', find: 'a', replace: 'b', mode: 'plain' }),
    rule({ id: 'sensitive', find: 'a', replace: 'b', mode: 'plain', caseSensitive: true }),
    rule({ id: 'legacy', find: 'a', replace: 'b', mode: 'caseSensitive' }),
    rule({
      id: 'legacy-off',
      find: 'a',
      replace: 'b',
      mode: 'caseSensitive',
      caseSensitive: false,
    }),
    rule({ id: 'regex', find: 'a', replace: 'b', mode: 'regex' }),
  ];

  it('classifies plain and Aa by effective case sensitivity, not the raw mode', () => {
    expect(filterReplaceRules(rules, { mode: 'plain' }).map((item) => item.id)).toEqual([
      'plain',
      'legacy-off',
    ]);
    expect(
      filterReplaceRules(rules, { mode: 'caseSensitive' }).map((item) => item.id),
    ).toEqual(['sensitive', 'legacy']);
    expect(filterReplaceRules(rules, { mode: 'regex' }).map((item) => item.id)).toEqual([
      'regex',
    ]);
  });
});

describe('replaceEngine - ReDoS guard', () => {
  it('rejects nested unbounded quantifiers with a readable error', () => {
    for (const find of ['(a+)+', '(.*)*', '(\\w+){2,}', '(?:\\d+)+']) {
      const compiled = compileRule(rule({ find, mode: 'regex' }));
      expect(compiled.re).toBeNull();
      expect(compiled.error).toContain('灾难性回溯');
    }
  });

  it('detects multi-level nested groups', () => {
    for (const find of ['((a+))+', '(?:(\\w+))+']) {
      const compiled = compileRule(rule({ find, mode: 'regex' }));
      expect(compiled.re).toBeNull();
      expect(compiled.error).toContain('灾难性回溯');
    }
  });

  it('does not reject bounded nested groups', () => {
    const compiled = compileRule(rule({ find: '((ab){2})+', mode: 'regex' }));
    expect(compiled.error).toBeUndefined();
    expect(compiled.re).not.toBeNull();
  });

  it('does not reject safe or bounded patterns', () => {
    for (const find of [
      '(\\d{1,3}\\.){3}',
      '(ab)+',
      '(a+)?',
      '(a+){2}',
      '[+*]+',
      '(a\\+)+',
      '\\p{L}+',
    ]) {
      const compiled = compileRule(rule({ find, mode: 'regex' }));
      expect(compiled.error).toBeUndefined();
      expect(compiled.re).not.toBeNull();
    }
  });

  it('drops risky regex rules during import', () => {
    const result = importReplaceRuleGroupsJson(
      JSON.stringify({
        groups: [
          {
            id: 'g',
            name: '风险',
            rules: [{ id: 'r1', find: '(a+)+', replace: 'x', mode: 'regex' }],
          },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.importedRuleCount).toBe(0);
    expect(result.skippedRuleCount).toBe(1);
    expect(result.groups[0].rules).toEqual([]);
  });
});
