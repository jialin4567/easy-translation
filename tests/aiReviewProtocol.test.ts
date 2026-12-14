import { describe, expect, it } from 'vitest';
import {
  applyAiReviewOverrides,
  buildAiReviewMessages,
  buildCueOverrideMapFromSuggestions,
  buildDefaultAiReviewSystemPrompt,
  computeInlineDiff,
  normalizeForReviewCompare,
  normalizeReviewCategory,
  parseAndValidateAiReviewResponse,
  prepareReviewBatch,
} from '@/modules/cleaner/aiReviewProtocol';
import { cleanSubtitleBlocks, parseRawSrtForCleaner } from '@/modules/cleaner/cleanEngine';
import { reorderSubtitleCues } from '@/modules/cleaner/lyricReorderEngine';
import { createCleanOptions } from '@/modules/cleaner/presets';

const SAMPLE_REVIEW_SRT = `1
00:00:01,000 --> 00:00:03,000
♪ Walking down the street ♪

2
00:00:04,000 --> 00:00:06,500
Here are grandmothers remnants

3
00:00:07,000 --> 00:00:09,500
Okay lets put them in the urn

4
00:00:10,000 --> 00:00:12,500
What happened? Youre the next of kin
`;

function makeSeqIdGen() {
  let n = 0;
  return () => `stable-cue-${++n}`;
}

describe('aiReviewProtocol - normalization, anti-hallucination, and cueId stability', () => {
  it('normalizes whitespace, curly/straight quotes, and full/half-width punctuation for before comparison', () => {
    expect(normalizeForReviewCompare('  “Hello”,  world！  ')).toBe('"Hello", world!');
    expect(normalizeForReviewCompare("You’re   here，right？")).toBe("You're here,right?");
  });

  it('accepts normalized before matches and rejects hallucinated entries', () => {
    const rawBlocks = parseRawSrtForCleaner(SAMPLE_REVIEW_SRT, makeSeqIdGen());
    const cleaned = cleanSubtitleBlocks(rawBlocks, createCleanOptions('standard'), makeSeqIdGen());
    const batch = prepareReviewBatch(cleaned.cues, 0, 20);

    const mockLlmOutput = `\`\`\`json
[
  {
    "id": 2,
    "category": "punctuation",
    "before": "Here are   grandmothers remnants",
    "after": "Here are grandmother's remnants",
    "reason": "Missing possessive apostrophe"
  },
  {
    "id": 3,
    "category": "punctuation",
    "before": "Totally hallucinated sentence that does not exist",
    "after": "Okay, let's put them in the urn",
    "reason": "Hallucinated before"
  },
  {
    "id": 4,
    "category": "punctuation",
    "before": "What happened？ Youre the next of kin",
    "after": "What happened? You're the next of kin.",
    "reason": "Missing apostrophe and period"
  },
  {
    "id": 99,
    "category": "spelling",
    "before": "Unknown ID",
    "after": "Fixed",
    "reason": "Out of range ID"
  }
]
\`\`\``;

    const parsed = parseAndValidateAiReviewResponse(mockLlmOutput, batch);
    expect(parsed.suggestions).toHaveLength(2);
    expect(parsed.rejectedHallucinations).toBe(2);

    expect(parsed.suggestions[0].cueId).toBe(cleaned.cues[1].cueId);
    expect(parsed.suggestions[0].category).toBe('punctuation');
    expect(parsed.suggestions[0].prevContext).toContain('Walking down the street');
    expect(parsed.suggestions[0].nextContext).toContain('Okay lets put them in the urn');

    expect(parsed.suggestions[1].cueId).toBe(cleaned.cues[3].cueId);
  });

  it('preserves AI review edits (including user inline edits) across 1C lyric reorder and timecode changes via immutable cueId', () => {
    const rawBlocks = parseRawSrtForCleaner(SAMPLE_REVIEW_SRT, makeSeqIdGen());
    const cleaned = cleanSubtitleBlocks(rawBlocks, createCleanOptions('standard'), makeSeqIdGen());
    const batch = prepareReviewBatch(cleaned.cues, 0, 20);

    const parsed = parseAndValidateAiReviewResponse(
      JSON.stringify([
        {
          id: 2,
          category: 'punctuation',
          before: 'Here are grandmothers remnants',
          after: "Here are grandmother's remnants",
          reason: 'Missing possessive apostrophe',
        },
        {
          id: 3,
          category: 'punctuation',
          before: 'Okay lets put them in the urn',
          after: "Okay, let's put them in the urn",
          reason: 'Missing comma and apostrophe',
        },
      ]),
      batch,
    );

    // Simulate user manually editing AI suggestion #2 inside the preview table!
    parsed.suggestions[0].after = "Here are Grandmother's remains.";
    // Simulate user unchecking suggestion #3
    parsed.suggestions[1].selected = false;

    const overrides = buildCueOverrideMapFromSuggestions(parsed.suggestions);
    expect(Object.keys(overrides)).toEqual([cleaned.cues[1].cueId]);

    // Simulate timecode tweak + 1C lyric reorder (moves cue 1 ♪ to end, shifting every display index!)
    const tweakedCues = cleaned.cues.map((c) => ({
      ...c,
      timestamp: '00:00:99,000 --> 00:01:02,000',
    }));
    const reorderedBeforeApply = reorderSubtitleCues(tweakedCues, '♪');
    const appliedAfterReorder = applyAiReviewOverrides(reorderedBeforeApply.cues, overrides);

    // Display index 1 is now the former cue 2 (since cue 1 ♪ moved to index 4)
    expect(appliedAfterReorder[0].cueId).toBe(cleaned.cues[1].cueId);
    expect(appliedAfterReorder[0].lines).toEqual(["Here are Grandmother's remains."]);
    // Unselected suggestion #3 remains untouched
    expect(appliedAfterReorder[1].lines).toEqual(['Okay lets put them in the urn']);
    // Lyric cue moved to end untouched
    expect(appliedAfterReorder[3].lines).toEqual(['♪ Walking down the street ♪']);
  });

  it('computes precise word/punctuation inline diff for the After preview column', () => {
    const diff = computeInlineDiff(
      'Okay lets put them in the urn',
      "Okay, let's put them in the urn",
    );
    const addedTexts = diff.filter((d) => d.type === 'added').map((d) => d.text);
    expect(addedTexts.join('')).toContain(',');
    expect(addedTexts.join('')).toContain("let's");
  });
});

describe('aiReviewProtocol - prompt building and casing aliases', () => {
  const batch = prepareReviewBatch(
    [
      {
        cueId: 'c1',
        index: 1,
        timestamp: '00:00:01,000 --> 00:00:02,000',
        lines: ['HELLO WORLD'],
      },
    ],
    0,
    10,
  );

  it('always requires merging multiple fixes for one subtitle into a single suggestion', () => {
    const prompt = buildDefaultAiReviewSystemPrompt('English');
    expect(prompt).toContain('SINGLE suggestion object');
    expect(prompt).not.toContain('ALL-CAPS (all uppercase) OR all-lowercase');
    expect(prompt).not.toContain('stylistically consistent');
    expect(prompt).toContain('Return ONLY a valid JSON array');
  });

  it('keeps rule 2 conservative when the toggle is off', () => {
    const prompt = buildDefaultAiReviewSystemPrompt('English', { allCapsToNormal: false });
    expect(prompt).toContain('DO NOT rewrite stylistically correct dialogue; only fix concrete errors.');
    expect(prompt).not.toContain('Never accept an ALL-CAPS');
    expect(prompt).not.toContain('ALL-CAPS (all uppercase) OR all-lowercase');
  });

  it('adds ALL-CAPS and all-lowercase normalization without conflicting with rule 2', () => {
    const prompt = buildDefaultAiReviewSystemPrompt('English', { allCapsToNormal: true });
    // 规则 2 不再以「风格一致」为由放行全大写/全小写
    expect(prompt).toContain('Never accept an ALL-CAPS (all uppercase) or all-lowercase subtitle');
    expect(prompt).toContain('casing normalization is mandatory under rule 7');
    // 规则 7 同时覆盖全大写与全小写
    expect(prompt).toContain('ALL-CAPS (all uppercase) OR all-lowercase');
    expect(prompt).toContain('Do not skip any ALL-CAPS or all-lowercase line in the batch');
    expect(prompt).toContain('FBI');
    expect(prompt).toContain('TV');
    expect(prompt).toContain('"casing"');
    // 保留 I / 缩写 / 专有名词
    expect(prompt).toContain('"I\'m"');
    // 一对示例
    expect(prompt).toContain('"I\'M MOVING ON." -> "I\'m moving on."');
    expect(prompt).toContain('"i don\'t think so." -> "I don\'t think so."');
  });

  it('does not let rule 2 be read as a blanket pass for stylistic casing', () => {
    const prompt = buildDefaultAiReviewSystemPrompt('English', { allCapsToNormal: true });
    const rule2 = prompt.split('\n').find((line) => line.startsWith('2.'));
    expect(rule2).toBeDefined();
    expect(rule2).toContain('Never accept an ALL-CAPS');
    expect(rule2).toContain('all-lowercase');
  });

  it('sends the generated prompt as system message and appends the batch lines', () => {
    const messages = buildAiReviewMessages(batch, 'English', { allCapsToNormal: true });
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('ALL-CAPS (all uppercase) OR all-lowercase');
    expect(messages[1].role).toBe('user');
    expect(messages[1].content).toContain('[1] HELLO WORLD');
  });

  it('lets a custom prompt fully override the default (including toggle and language)', () => {
    const messages = buildAiReviewMessages(batch, 'Chinese', {
      allCapsToNormal: true,
      systemPromptOverride: '  Custom JSON prompt  ',
    });
    expect(messages[0].content).toBe('Custom JSON prompt');
    expect(messages[0].content).not.toContain('ALL-CAPS (all uppercase) OR all-lowercase');
  });

  it('maps casing aliases (spaces / underscores / hyphens / capitalization) to casing', () => {
    for (const alias of [
      'casing',
      'CASE',
      'Capitalization',
      'capitalisation',
      'uppercase',
      'ALL CAPS',
      'all_caps',
      'letter-case',
      'ALL-CAPS',
      '大小写',
    ]) {
      expect(normalizeReviewCategory(alias)).toBe('casing');
    }

    expect(normalizeReviewCategory('typo')).toBe('spelling');
    expect(normalizeReviewCategory('punct')).toBe('punctuation');
    expect(normalizeReviewCategory(null)).toBe('other');
  });
});
