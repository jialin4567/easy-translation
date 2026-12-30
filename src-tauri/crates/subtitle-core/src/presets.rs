//! 内置 ASS 样式预设与内置 AI 翻译提示词预设的唯一数据源。
//!
//! 所有定义均来自仓库根目录 `shared/builtin-presets.json`：
//! TypeScript 前端（`src/modules/ass-converter/presets.ts`、
//! `src/modules/translator/promptPresets.ts`）与 Rust 侧（本模块）共用同一份 JSON，
//! 避免两端内置文案或样式参数发生漂移。

use crate::subtitle::SrtToAssOptions;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::OnceLock;

/// 共享 JSON 的原始文本（编译期内嵌）。
pub const BUILTIN_PRESETS_JSON: &str =
    include_str!("../../../../shared/builtin-presets.json");

/// 单行字幕样式（对应 TS `AssLineStyle`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssLineStyle {
    pub font: String,
    pub font_size: f64,
    pub color: String,
    pub outline_color: String,
    pub outline_width: f64,
    pub shadow: f64,
    pub bold: bool,
    pub italic: bool,
}

/// 内置 ASS 样式预设（对应 TS `AssStyleConfig`，不含运行时占位的 `custom`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssStylePreset {
    pub align: u8,
    pub margin_v: u32,
    pub margin_l: u32,
    pub margin_r: u32,
    pub gap: u32,
    pub res_x: u32,
    pub res_y: u32,
    pub encoding: u32,
    pub zh: AssLineStyle,
    pub other: AssLineStyle,
}

/// 内置翻译提示词的公共规则片段。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptRules {
    pub output_alignment_rule: String,
    pub mainland_mandarin_rule: String,
    pub minimal_punctuation_rule: String,
    pub pause_and_filler_guard_rule: String,
    pub subject_omission_guard_rule: String,
    pub ellipsis_guard_rule: String,
    pub concise_line_rule: String,
    pub adult_content_rule: String,
    pub strip_filler_words_prompt_rule: String,
}

/// 内置翻译提示词模板（对应 TS `PromptTemplate`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationPromptPreset {
    pub id: String,
    pub name: String,
    pub category: String,
    pub description: String,
    pub content: String,
    pub is_built_in: bool,
}

/// 共享 JSON 解析后的完整目录。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinPresetsCatalog {
    pub ass_style_presets: BTreeMap<String, AssStylePreset>,
    pub prompt_rules: PromptRules,
    pub translation_prompt_presets: Vec<TranslationPromptPreset>,
}

/// 解析并缓存共享 JSON（只解析一次）。
pub fn builtin_presets_catalog() -> &'static BuiltinPresetsCatalog {
    static CATALOG: OnceLock<BuiltinPresetsCatalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(BUILTIN_PRESETS_JSON)
            .expect("shared/builtin-presets.json 应为合法且结构完整的 JSON")
    })
}

/// 返回全部内置 ASS 样式预设（键为预设 id）。
pub fn builtin_ass_style_presets() -> &'static BTreeMap<String, AssStylePreset> {
    &builtin_presets_catalog().ass_style_presets
}

/// 按预设 id（忽略 ASCII 大小写与首尾空白）查找内置 ASS 样式预设。
pub fn find_ass_style_preset(id_or_name: &str) -> Option<&'static AssStylePreset> {
    let needle = id_or_name.trim();
    if needle.is_empty() {
        return None;
    }
    builtin_ass_style_presets().iter().find_map(|(id, preset)| {
        (id.eq_ignore_ascii_case(needle) || ass_preset_name_matches(id, needle))
            .then_some(preset)
    })
}

/// 兼容前端 UI 中文预设标签（与 `AssWorkspace.tsx` 中展示名一致）。
fn ass_preset_name_matches(id: &str, needle: &str) -> bool {
    matches!(
        (id, needle),
        ("default", "默认")
            | ("cinematic", "电影感")
            | ("large", "大字号")
            | ("box", "底框")
    )
}

/// 返回全部内置翻译提示词预设（保持 JSON 中的展示顺序）。
pub fn builtin_translation_prompt_presets() -> &'static [TranslationPromptPreset] {
    &builtin_presets_catalog().translation_prompt_presets
}

/// 按 id 或中文展示名查找内置翻译提示词预设。
pub fn find_translation_prompt_preset(
    id_or_name: &str,
) -> Option<&'static TranslationPromptPreset> {
    let needle = id_or_name.trim();
    if needle.is_empty() {
        return None;
    }
    builtin_translation_prompt_presets().iter().find(|preset| {
        preset.id.eq_ignore_ascii_case(needle) || preset.name.trim() == needle
    })
}

/// 返回内置翻译提示词的公共规则片段（与 TS 端逐字节一致）。
pub fn builtin_prompt_rules() -> &'static PromptRules {
    &builtin_presets_catalog().prompt_rules
}

impl AssStylePreset {
    /// 将内置 ASS 样式预设映射为 `SrtToAssOptions`。
    ///
    /// 预设中的中文字体/字号/颜色/描边/阴影/粗斜体映射为主样式，
    /// 外语对应字段映射为次要样式（Secondary）；并开启双语拆分，
    /// 使双语字幕条的后续外语行实际套用 Secondary 样式。
    pub fn to_srt_to_ass_options(&self) -> SrtToAssOptions {
        let mut options = SrtToAssOptions::default();
        options.play_res_x = self.res_x;
        options.play_res_y = self.res_y;
        options.primary_font = self.zh.font.clone();
        options.primary_font_size = self.zh.font_size.round().clamp(0.0, u32::MAX as f64) as u32;
        options.secondary_font = Some(self.other.font.clone());
        options.secondary_font_size =
            Some(self.other.font_size.round().clamp(0.0, u32::MAX as f64) as u32);
        options.primary_color = self.zh.color.clone();
        options.secondary_color = Some(self.other.color.clone());
        options.outline_color = self.zh.outline_color.clone();
        options.secondary_outline_color = Some(self.other.outline_color.clone());
        options.outline = self.zh.outline_width as f32;
        options.secondary_outline = Some(self.other.outline_width as f32);
        options.shadow = self.zh.shadow as f32;
        options.secondary_shadow = Some(self.other.shadow as f32);
        options.primary_bold = self.zh.bold;
        options.primary_italic = self.zh.italic;
        options.secondary_bold = Some(self.other.bold);
        options.secondary_italic = Some(self.other.italic);
        options.margin_l = self.margin_l;
        options.margin_r = self.margin_r;
        options.margin_v = self.margin_v;
        options.alignment = self.align;
        options.encoding = self.encoding;
        options.bilingual_split = true;
        options
    }
}

impl From<&AssStylePreset> for SrtToAssOptions {
    fn from(preset: &AssStylePreset) -> Self {
        preset.to_srt_to_ass_options()
    }
}

impl From<AssStylePreset> for SrtToAssOptions {
    fn from(preset: AssStylePreset) -> Self {
        preset.to_srt_to_ass_options()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subtitle::srt_to_ass;

    #[test]
    fn shared_json_parses_with_expected_catalog_shape() {
        let catalog = builtin_presets_catalog();
        let ass_ids: Vec<&str> = catalog
            .ass_style_presets
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(ass_ids, vec!["box", "cinematic", "default", "large"]);

        let prompt_ids: Vec<&str> = builtin_translation_prompt_presets()
            .iter()
            .map(|p| p.id.as_str())
            .collect();
        assert_eq!(
            prompt_ids,
            vec![
                "western-movie",
                "western-series",
                "jp-kr-series",
                "jp-kr-movie",
                "jp-anime",
                "general-cinema",
            ]
        );
        assert!(builtin_translation_prompt_presets()
            .iter()
            .all(|p| p.is_built_in));
    }

    #[test]
    fn ass_style_presets_match_frontend_values() {
        let default = find_ass_style_preset("default").expect("default preset");
        assert_eq!(default.res_x, 384);
        assert_eq!(default.res_y, 288);
        assert_eq!(default.margin_v, 22);
        assert_eq!(default.align, 2);
        assert_eq!(default.zh.font, "Noto Sans SC");
        assert_eq!(default.zh.font_size, 20.0);
        assert_eq!(default.zh.color, "#FFFFFF");
        assert_eq!(default.other.font, "Roboto");
        assert_eq!(default.other.font_size, 15.0);
        assert_eq!(default.other.color, "#FFD166");
        assert_eq!(default.other.outline_width, 1.5);

        let cinematic = find_ass_style_preset("CINEMATIC").expect("cinematic preset");
        assert_eq!(cinematic.res_x, 1920);
        assert_eq!(cinematic.res_y, 1080);
        assert_eq!(cinematic.margin_v, 30);
        assert_eq!(cinematic.zh.font_size, 28.0);
        assert_eq!(cinematic.other.shadow, 2.0);

        let large = find_ass_style_preset("大字号").expect("large preset");
        assert_eq!(large.zh.font_size, 38.0);
        assert_eq!(large.other.font_size, 28.0);
        assert_eq!(large.margin_v, 18);

        let boxed = find_ass_style_preset("box").expect("box preset");
        assert_eq!(boxed.zh.outline_color, "#1A1A1A");
        assert_eq!(boxed.zh.outline_width, 4.0);
        assert_eq!(boxed.zh.shadow, 0.0);
        assert_eq!(boxed.other.font_size, 18.0);

        assert!(find_ass_style_preset("custom").is_none());
        assert!(find_ass_style_preset("not-found").is_none());
    }

    #[test]
    fn translation_prompt_lookup_and_rules_are_consistent() {
        let rules = builtin_prompt_rules();
        assert!(rules.output_alignment_rule.contains("<l id=\"N\">"));
        assert!(rules.strip_filler_words_prompt_rule.contains("You know"));

        let western_movie = find_translation_prompt_preset("western-movie").expect("preset");
        assert_eq!(western_movie.name, "欧美电影");
        assert_eq!(western_movie.category, "欧美");
        assert_eq!(
            western_movie.content.lines().last(),
            Some(rules.output_alignment_rule.as_str())
        );
        assert!(western_movie
            .content
            .contains(&rules.minimal_punctuation_rule));
        assert!(western_movie.content.contains("What--"));

        let by_name = find_translation_prompt_preset("日韩电影").expect("jp-kr-movie by name");
        assert_eq!(by_name.id, "jp-kr-movie");
        assert!(by_name.content.contains("独白"));
        assert!(by_name.content.contains("旁白"));

        assert!(find_translation_prompt_preset("missing").is_none());
        for preset in builtin_translation_prompt_presets() {
            assert!(!preset
                .content
                .contains(&rules.strip_filler_words_prompt_rule));
        }
    }

    #[test]
    fn preset_converts_to_srt_to_ass_options() {
        let default = find_ass_style_preset("default").expect("default preset");
        let options: SrtToAssOptions = default.into();
        assert_eq!(options.play_res_x, 384);
        assert_eq!(options.play_res_y, 288);
        assert_eq!(options.primary_font, "Noto Sans SC");
        assert_eq!(options.primary_font_size, 20);
        assert_eq!(options.secondary_font.as_deref(), Some("Roboto"));
        assert_eq!(options.secondary_font_size, Some(15));
        assert_eq!(options.primary_color, "#FFFFFF");
        assert_eq!(options.secondary_color.as_deref(), Some("#FFD166"));
        assert_eq!(options.outline_color, "#000000");
        assert_eq!(options.outline, 2.0);
        assert_eq!(options.secondary_outline, Some(1.5));
        assert_eq!(options.shadow, 1.0);
        assert_eq!(options.secondary_shadow, Some(1.0));
        assert_eq!(options.secondary_outline_color.as_deref(), Some("#000000"));
        assert_eq!(options.primary_bold, false);
        assert_eq!(options.primary_italic, false);
        assert_eq!(options.secondary_bold, Some(false));
        assert_eq!(options.secondary_italic, Some(false));
        assert_eq!(options.margin_l, 20);
        assert_eq!(options.margin_r, 20);
        assert_eq!(options.margin_v, 22);
        assert_eq!(options.alignment, 2);
        assert_eq!(options.encoding, 1);
        assert!(options.bilingual_split);

        let boxed = find_ass_style_preset("box").expect("box preset");
        let boxed_options: SrtToAssOptions = boxed.to_srt_to_ass_options();
        assert_eq!(boxed_options.outline, 4.0);
        assert_eq!(boxed_options.secondary_outline, Some(3.5));
        assert_eq!(boxed_options.shadow, 0.0);
        assert_eq!(boxed_options.secondary_color.as_deref(), Some("#FFE89A"));

        let input = "1\n00:00:01,000 --> 00:00:02,000\n中文\nEnglish\n";
        let result = srt_to_ass(input, &boxed_options);
        assert!(result.ass.contains(
            "Style: Default,Noto Sans SC,24,&H00FFFFFF,&H00FFFFFF,&H001A1A1A,&H80000000,"
        ));
        assert!(result.ass.contains(
            "Style: Secondary,Roboto,18,&H009AE8FF,&H009AE8FF,&H001A1A1A,&H80000000,"
        ));
    }

    fn style_columns(ass: &str, name: &str) -> Vec<String> {
        let prefix = format!("Style: {name},");
        let line = ass
            .lines()
            .find(|line| line.starts_with(&prefix))
            .unwrap_or_else(|| panic!("缺少 {name} Style 行"));
        line.split(',').map(str::to_string).collect()
    }

    fn dialogue_lines(ass: &str) -> Vec<&str> {
        ass.lines()
            .filter(|line| line.starts_with("Dialogue:"))
            .collect()
    }

    #[test]
    fn preset_conversion_preserves_supported_play_res_288() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\n你好\n";

        // default 预设为 384x288，不得被旧下限 320 改写为 384x320。
        let default = find_ass_style_preset("default").expect("default preset");
        let default_result = srt_to_ass(input, &default.to_srt_to_ass_options());
        assert!(default_result
            .ass
            .contains("PlayResX: 384\nPlayResY: 288\n"));

        // box 在共享 JSON 中实际定义为 1920x1080（与前端 presets.ts 一致）。
        let boxed = find_ass_style_preset("box").expect("box preset");
        let boxed_result = srt_to_ass(input, &boxed.to_srt_to_ass_options());
        assert!(boxed_result
            .ass
            .contains("PlayResX: 1920\nPlayResY: 1080\n"));
    }

    #[test]
    fn preset_conversion_maps_primary_and_secondary_style_columns_independently() {
        let mut preset = find_ass_style_preset("default").expect("default preset").clone();
        preset.zh.bold = true;
        preset.other.italic = true;
        preset.other.shadow = 3.0;
        preset.other.outline_color = "#123456".to_string();
        let options = preset.to_srt_to_ass_options();

        let input = "1\n00:00:01,000 --> 00:00:02,000\n中文\nEnglish\n";
        let result = srt_to_ass(input, &options);
        let primary = style_columns(&result.ass, "Default");
        let secondary = style_columns(&result.ass, "Secondary");

        // 列序：Name, Font, Size, Primary, Secondary, Outline, Back, Bold, Italic, ..., Outline, Shadow, ... MarginL, MarginR, MarginV, Encoding
        assert_eq!(primary[7], "-1");
        assert_eq!(primary[8], "0");
        assert_eq!(primary[5], "&H00000000");
        assert_eq!(primary[17], "1");
        assert_eq!(secondary[7], "0");
        assert_eq!(secondary[8], "-1");
        assert_eq!(secondary[5], "&H00563412");
        assert_eq!(secondary[17], "3");
    }

    #[test]
    fn preset_conversion_maps_margin_and_encoding_columns() {
        let mut preset = find_ass_style_preset("default").expect("default preset").clone();
        preset.margin_l = 36;
        preset.margin_r = 48;
        preset.encoding = 128;
        let options = preset.to_srt_to_ass_options();
        assert_eq!(options.margin_l, 36);
        assert_eq!(options.margin_r, 48);
        assert_eq!(options.encoding, 128);

        let input = "1\n00:00:01,000 --> 00:00:02,000\n中文\n";
        let result = srt_to_ass(input, &options);
        for name in ["Default", "Secondary"] {
            let columns = style_columns(&result.ass, name);
            assert_eq!(columns[19], "36", "{name} MarginL");
            assert_eq!(columns[20], "48", "{name} MarginR");
            assert_eq!(columns[22], "128", "{name} Encoding");
        }
    }

    #[test]
    fn preset_conversion_applies_secondary_to_bilingual_foreign_lines_only() {
        let boxed = find_ass_style_preset("box").expect("box preset");
        let bi_options = boxed.to_srt_to_ass_options();
        let bilingual = "1\n00:00:01,000 --> 00:00:02,000\n中文\nEnglish\n";
        let bi_result = srt_to_ass(bilingual, &bi_options);
        let bi_dialogues = dialogue_lines(&bi_result.ass);
        assert_eq!(bi_dialogues.len(), 2);
        assert!(bi_dialogues
            .iter()
            .any(|line| line
                == &"Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,中文"));
        assert!(bi_dialogues
            .iter()
            .any(|line| line
                == &"Dialogue: 0,0:00:01.00,0:00:02.00,Secondary,,0,0,0,,English"));

        // 遗留默认选项：纯中文多行保持单个 Default 事件。
        let mono_input = "1\n00:00:03,000 --> 00:00:04,000\n第一行\n第二行\n";
        let legacy_result = srt_to_ass(mono_input, &SrtToAssOptions::default());
        let legacy_dialogues = dialogue_lines(&legacy_result.ass);
        assert_eq!(legacy_dialogues.len(), 1);
        assert!(legacy_dialogues[0].contains(",Default,,0,0,0,,第一行\\N第二行"));

        // 预设开启双语拆分后，纯中文多行也不得误用 Secondary。
        let mono_result = srt_to_ass(mono_input, &bi_options);
        let mono_dialogues = dialogue_lines(&mono_result.ass);
        assert_eq!(mono_dialogues.len(), 1);
        assert!(mono_dialogues[0].contains(",Default,,0,0,0,,第一行\\N第二行"));
        assert!(!mono_dialogues[0].contains(",Secondary,"));

        // 纯外语多行同样不得被拆分。
        let foreign_input = "1\n00:00:05,000 --> 00:00:06,000\nHello\nWorld\n";
        let foreign_result = srt_to_ass(foreign_input, &bi_options);
        let foreign_dialogues = dialogue_lines(&foreign_result.ass);
        assert_eq!(foreign_dialogues.len(), 1);
        assert!(foreign_dialogues[0].contains(",Default,,0,0,0,,Hello\\NWorld"));

        // 反向顺序 English\n中文：仍按语言归类，中文进 Default、English 进 Secondary。
        let reversed_input = "1\n00:00:01,000 --> 00:00:02,000\nEnglish\n中文\n";
        let reversed_result = srt_to_ass(reversed_input, &bi_options);
        let reversed_dialogues = dialogue_lines(&reversed_result.ass);
        assert_eq!(reversed_dialogues.len(), 2);
        assert!(reversed_dialogues.iter().any(|line| line
            == &"Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,中文"));
        assert!(reversed_dialogues.iter().any(|line| line
            == &"Dialogue: 0,0:00:01.00,0:00:02.00,Secondary,,0,0,0,,English"));

        // 纯标点第二行不算外语行：不拆分，保持单条 Default。
        let punctuation_input = "1\n00:00:01,000 --> 00:00:02,000\n中文\n……\n";
        let punctuation_result = srt_to_ass(punctuation_input, &bi_options);
        let punctuation_dialogues = dialogue_lines(&punctuation_result.ass);
        assert_eq!(punctuation_dialogues.len(), 1);
        assert!(punctuation_dialogues[0].starts_with(
            "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,中文\\N……"
        ));
        assert!(!punctuation_result.ass.contains(",Secondary,,0,0,0,,"));

        // 多行外语归入同一条 Secondary 事件，顺序保持不变。
        let multi_foreign_input =
            "1\n00:00:01,000 --> 00:00:02,000\n中文\nEnglish line\nMore\n";
        let multi_foreign_result = srt_to_ass(multi_foreign_input, &bi_options);
        let multi_foreign_dialogues = dialogue_lines(&multi_foreign_result.ass);
        assert_eq!(multi_foreign_dialogues.len(), 2);
        assert!(multi_foreign_dialogues.iter().any(|line| line
            == &"Dialogue: 0,0:00:01.00,0:00:02.00,Secondary,,0,0,0,,English line\\NMore"));
    }
}
