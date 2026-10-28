use crate::config::{agent_dir, openpi_dir};
use anyhow::Result;
use std::fs;
use std::path::PathBuf;
use tracing::info;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SynthesizedSkill {
    pub name: String,
    pub description: String,
    pub content: String,
    pub file_path: PathBuf,
    pub synthesized: bool,
    pub scripts_dir: Option<PathBuf>,
}

/// Directory where synthesized skills are stored
pub fn synthesized_skills_dir() -> PathBuf {
    openpi_dir().join("memories").join("skills")
}

/// Sanitizes a string into a clean, lowercase kebab-case slug for skill folder names
pub fn sanitize_skill_slug(raw: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = true;

    for c in raw.chars() {
        if c.is_alphanumeric() {
            slug.push(if c.is_ascii() {
                c.to_ascii_lowercase()
            } else {
                c
            });
            last_dash = false;
        } else if (c == '-' || c == '_' || c.is_whitespace() || c == '/' || c == '.') && !last_dash
        {
            slug.push('-');
            last_dash = true;
        }
    }

    let trimmed = slug.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!("skill-{}", chrono::Local::now().format("%m%d-%H%M"))
    } else {
        trimmed
    }
}

/// Persists a synthesized skill to ~/.openpi/memories/skills/<slug>/SKILL.md
pub fn save_synthesized_skill(name: &str, description: &str, raw_content: &str) -> Result<PathBuf> {
    let slug = sanitize_skill_slug(name);
    let target_dir = synthesized_skills_dir().join(&slug);
    fs::create_dir_all(&target_dir)?;

    let skill_file = target_dir.join("SKILL.md");
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();

    let clean_desc = description.trim().replace('"', "\\\"");
    let trimmed_content = raw_content.trim();

    let formatted_content = if trimmed_content.starts_with("---") {
        trimmed_content.to_string()
    } else {
        format!(
            "---\nname: {}\ndescription: \"{}\"\nsynthesized: true\ncreated_at: {}\n---\n\n{}\n",
            slug,
            clean_desc,
            today,
            if trimmed_content.is_empty() {
                format!("# {}\n\n{}", name, description)
            } else {
                trimmed_content.to_string()
            }
        )
    };

    fs::write(&skill_file, formatted_content)?;
    info!(
        "Synthesized skill successfully saved: {}",
        skill_file.display()
    );
    Ok(skill_file)
}

/// Scans both user-curated skills (~/.openpi/agent/skills) and synthesized skills (~/.openpi/memories/skills)
pub fn scan_all_skills() -> Vec<SynthesizedSkill> {
    let mut skills = Vec::new();
    let mut seen = std::collections::HashSet::new();

    let scan_dirs = [synthesized_skills_dir(), agent_dir().join("skills")];

    for dir in &scan_dirs {
        if !dir.exists() {
            continue;
        }
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                // 仅接受 <name>/SKILL.md 目录形式。顶层散落的 .md（INDEX.md、
                // CONTRIBUTING.md、tool-index.md 等索引/文档）不是技能，跳过以免
                // 污染注入列表并挤占真正的技能名额。
                let skill_file = if path.is_dir() {
                    let direct = path.join("SKILL.md");
                    if direct.exists() {
                        direct
                    } else {
                        continue;
                    }
                } else {
                    continue;
                };

                let name = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("skill")
                    .to_string();
                if seen.contains(&name) {
                    continue;
                }
                seen.insert(name.clone());

                let content = fs::read_to_string(&skill_file).unwrap_or_default();
                let mut desc = String::new();
                let mut is_synth = false;

                for line in content.lines().take(25) {
                    if line.starts_with("description:") {
                        desc = line
                            .trim_start_matches("description:")
                            .trim()
                            .trim_matches('"')
                            .trim_matches('\'')
                            .to_string();
                    } else if line.contains("synthesized: true") {
                        is_synth = true;
                    }
                }

                if desc.is_empty() {
                    for line in content.lines().take(10) {
                        if line.starts_with('#') {
                            desc = line.trim_start_matches('#').trim().to_string();
                            break;
                        }
                    }
                }

                let mut scripts_dir = None;
                if let Some(parent) = skill_file.parent() {
                    let potential_scripts = parent.join("scripts");
                    if potential_scripts.is_dir() {
                        scripts_dir = Some(potential_scripts);
                    }
                }

                skills.push(SynthesizedSkill {
                    name,
                    description: desc,
                    content,
                    file_path: skill_file,
                    synthesized: is_synth,
                    scripts_dir,
                });
            }
        }
    }

    skills
}

/// 注入系统提示的技能数量上限。相关度预筛后仍不允许无限膨胀，
/// 防止技能清单本身挤占上下文预算（此前 50 太紧：手工技能已占满��
/// 160 个合成技能全部被挤出注入名单）。
pub const SKILL_INJECTION_CAP: usize = 64;

/// 从提示词提取词元：ASCII 按非字母数字切词（小写化，长度 >= 2），
/// CJK 连续段按相邻二元组（bigram）切分（单字段保留单字）。
/// 中文没有空格分词，bigram 是最廉价且足够判别「技能描述相关吗」的方案。
fn prompt_tokens(prompt: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let lower = prompt.to_lowercase();
    let mut ascii_word = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let flush_ascii = |word: &mut String, out: &mut Vec<String>| {
        if word.chars().count() >= 2 {
            out.push(word.clone());
        }
        word.clear();
    };

    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() {
            // 连续 ASCII 字母才构成单词，只在边界（非字母数字）处 flush。
            flush_cjk_run(&mut cjk_run, &mut tokens);
            ascii_word.push(ch);
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_word, &mut tokens);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_word, &mut tokens);
            flush_cjk_run(&mut cjk_run, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_word, &mut tokens);
    flush_cjk_run(&mut cjk_run, &mut tokens);
    tokens
}

fn is_cjk(ch: char) -> bool {
    matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF)
}

fn flush_cjk_run(run: &mut Vec<char>, out: &mut Vec<String>) {
    if run.len() == 1 {
        out.push(run.iter().collect());
    } else {
        for w in run.windows(2) {
            out.push(w.iter().collect());
        }
    }
    run.clear();
}

/// 技能与任务的相关度打分：名称按词边界精确命中（权重 3，全名相同 10），
/// 描述子串命中权重 1。返回 0 表示与当前任务无关。
/// 名称用词边界而非子串：避免 "aigithub" 因含 "git" 被误判相关。
fn skill_relevance_score(skill_name: &str, description: &str, prompt: &str) -> u32 {
    let name_lower = skill_name.to_lowercase();
    let name_words: Vec<&str> = name_lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 2)
        .collect();
    let desc_lower = description.to_lowercase();
    let mut score = 0u32;
    for token in prompt_tokens(prompt) {
        if name_lower == token {
            score += 10;
        } else if name_words.iter().any(|w| *w == token) {
            score += 3;
        }
        if desc_lower.contains(&token) {
            score += 1;
        }
    }
    score
}

/// 合成技能的入选门槛：它们是自动沉淀的，描述全带同一句模板
/// （「…标准排错与自动化解决规约」），模板词会白送 1 分；
/// 要求 ≥2 分（名称命中或多次描述命中）才允许进入注入名单。
const SYNTHETIC_MIN_SCORE: u32 = 2;

/// 相关度预筛 + 手工优先的技能选取：
/// 1. 打分 > 0 的技能按「分数降序、手工优先」注入，上限 [`SKILL_INJECTION_CAP`]；
/// 2. 全部 0 分（任务与技能库无交集，或空提示）时回退旧行为——
///    手工技能优先注入前 50 个，保证通用规约（如执�� SOP）不丢。
pub fn select_skills_for_prompt<'a>(
    skills: &'a [SynthesizedSkill],
    user_prompt: &str,
    cap: usize,
) -> Vec<&'a SynthesizedSkill> {
    if skills.is_empty() {
        return Vec::new();
    }

    let mut scored: Vec<(u32, bool, usize, &SynthesizedSkill)> = skills
        .iter()
        .enumerate()
        .map(|(i, s)| {
            (
                skill_relevance_score(&s.name, &s.description, user_prompt),
                s.synthesized,
                i,
                s,
            )
        })
        .filter(|(score, _, _, s)| {
            if s.synthesized {
                *score >= SYNTHETIC_MIN_SCORE
            } else {
                *score > 0
            }
        })
        .collect();

    if scored.is_empty() {
        // 回退：无任何相关信号时只注入手工技能（前 50），
        // 不把自动沉淀的合成噪音灌进与任务无关的会话。
        let mut ordered: Vec<&SynthesizedSkill> =
            skills.iter().filter(|s| !s.synthesized).collect();
        ordered.truncate(50);
        return ordered;
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
    scored.truncate(cap);
    scored.into_iter().map(|(_, _, _, s)| s).collect()
}

/// Formats active skills into a concise, high-signal system prompt directive
pub fn format_skills_prompt_directive(skills: &[SynthesizedSkill], user_prompt: &str) -> String {
    if skills.is_empty() {
        return String::new();
    }

    let ordered = select_skills_for_prompt(skills, user_prompt, SKILL_INJECTION_CAP);

    let mut lines = Vec::new();
    for s in ordered.into_iter() {
        let desc = if s.description.is_empty() {
            "标准执行规约"
        } else {
            s.description.as_str()
        };
        let scripts_info = if let Some(ref sdir) = s.scripts_dir {
            format!(" [含确定性资产脚本: {}]", sdir.display())
        } else {
            String::new()
        };
        // 用技能真实来源路径，避免把 agent/skills 的技能误标成 memories/skills。
        lines.push(format!(
            "- **{}**: {} (规约定义: {}){}",
            s.name,
            desc,
            s.file_path.display(),
            scripts_info
        ));
    }

    format!(
        "\n\n【自进化技能库与标准执行规约 (Synthesized Skills & Execution SOPs)】\n\
         当前系统已沉淀以下标准技能规范。若当前任务触及相关技术栈、环境排错或流程，必须严格遵守相应规范执行；亦可使用 save_skill 工具将新踩坑排错经验固化为新技能：\n\
         {}\n",
        lines.join("\n")
    )
}

/// Evaluates if a set of troubleshooting decisions represents a generalizable technical pattern
/// and synthesizes a structured skill if appropriate.
pub fn evaluate_and_distill_skill(topic: &str, decisions: &str) -> Option<SynthesizedSkill> {
    if topic.trim().is_empty() || decisions.trim().is_empty() {
        return None;
    }

    // Must be substantial technical work (contains commands, configs, or multi-step fixes)
    let is_substantial = decisions.contains("bash")
        || decisions.contains("npm")
        || decisions.contains("cargo")
        || decisions.contains("node")
        || decisions.contains("tauri")
        || decisions.contains("fix")
        || decisions.contains("配置")
        || decisions.contains("排查")
        || decisions.contains("编译")
        || decisions.contains("重构")
        || decisions.contains("解决")
        || decisions.lines().count() >= 2;

    if !is_substantial {
        return None;
    }

    let slug = sanitize_skill_slug(topic);
    let title =
        topic.trim_matches(|c: char| c == '【' || c == '】' || c == '#' || c.is_whitespace());

    let content = format!(
        "# {} - 标准自愈与排障操作规约 (Synthesized SOP)\n\n\
         ## 1. 触发场景与识别特征 (Trigger Criteria)\n\
         - **适用场景**: {}\n\
         - **核心特征**: 针对该类技术栈或命令在特定系统环境下的典型踩坑与冲突解决。\n\n\
         ## 2. 根因分析与避坑指南 (Root Cause & Anti-Patterns)\n\
         - 避免盲目全量覆盖或暴力重装；\n\
         - 严格检查前置依赖与系统锁，防止并发冲突。\n\n\
         ## 3. 标准解决闭环流程 (Verified Resolution Steps)\n\
         {}\n\n\
         ## 4. 交付验收准则 (Verification Protocol)\n\
         - 必须通过原生测试或真实环境命令校验；\n\
         - 保证进程稳定存活且无内存/资源泄漏。\n",
        title,
        title,
        decisions.trim()
    );

    let description = format!("针对「{}」场景的标准排错与自动化解决规约", title);

    Some(SynthesizedSkill {
        name: slug,
        description,
        content,
        file_path: PathBuf::new(),
        synthesized: true,
        scripts_dir: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_slug_sanitization() {
        assert_eq!(
            sanitize_skill_slug("MacPorts Node.js 升级至 v22"),
            "macports-node-js-升级至-v22"
        );
        assert_eq!(
            sanitize_skill_slug("tauri_sqlite_build-fix"),
            "tauri-sqlite-build-fix"
        );
        assert_eq!(sanitize_skill_slug("  TDD Workflow !!  "), "tdd-workflow");
    }

    fn mk_skill(name: &str, desc: &str, synthesized: bool) -> SynthesizedSkill {
        SynthesizedSkill {
            name: name.to_string(),
            description: desc.to_string(),
            content: "# x".to_string(),
            file_path: PathBuf::from(format!("skills/{}/SKILL.md", name)),
            synthesized,
            scripts_dir: None,
        }
    }

    #[test]
    fn test_format_skills_directive() {
        let skills = vec![mk_skill("tdd-workflow", "测试驱动开发红绿循环", false)];
        // 空提示 → 回退路径，手工技能照样注入。
        let directive = format_skills_prompt_directive(&skills, "");
        assert!(directive.contains("tdd-workflow"));
        assert!(directive.contains("测试驱动开发红绿循环"));
        // 相关提示 → 打分命中。
        let directive = format_skills_prompt_directive(&skills, "请按 tdd-workflow 重构这个模块");
        assert!(directive.contains("tdd-workflow"));
    }

    #[test]
    fn relevance_prefers_name_hit_over_desc_hit() {
        let skills = vec![
            mk_skill("git-drama", "如何处理 git 合并冲突", false),
            mk_skill("merge-conflict-toolkit", "git 工作流助手", false),
        ];
        let selected = select_skills_for_prompt(&skills, "解决 git merge conflict", 64);
        // 名称同时命中 git 与 merge 的 merge-conflict-toolkit 得分更高。
        assert_eq!(selected[0].name, "merge-conflict-toolkit");
    }

    #[test]
    fn relevance_filters_unrelated_synthesized_noise() {
        let curated = mk_skill("openpi-workflow", "OpenPI 引擎执行规约", false);
        let mut noise = Vec::new();
        for i in 0..80 {
            noise.push(mk_skill(
                &format!("skill-noise-{}", i),
                "针对某次构建排错的自动沉淀经验，与本任务毫无交集",
                true,
            ));
        }
        let mut all = vec![curated];
        all.extend(noise);
        let selected = select_skills_for_prompt(&all, "帮我看看 rust 编译错误", 64);
        // 相关任务下不再回退到「手工占满 50」：只有命中者入选。
        assert!(selected.iter().all(|s| !s.synthesized));
    }

    #[test]
    fn relevance_caps_at_limit() {
        let mut skills = Vec::new();
        for i in 0..100 {
            skills.push(mk_skill(
                &format!("tauri-skill-{}", i),
                "tauri 桌面应用构建指南",
                false,
            ));
        }
        let selected = select_skills_for_prompt(&skills, "tauri 打包问题", 64);
        assert_eq!(selected.len(), 64);
    }

    #[test]
    fn cjk_bigram_matching_works() {
        let skills = vec![mk_skill(
            "memory-decay",
            "艾宾浩斯记忆衰减与保鲜策略",
            false,
        )];
        let selected = select_skills_for_prompt(&skills, "帮我调一下记忆衰减的半衰期参数", 64);
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].name, "memory-decay");
    }

    #[test]
    fn test_evaluate_and_distill() {
        let topic = "Node.js MacPorts 代理中转与反代";
        let decisions = "- 切换 Node 默认版本至 v22\n- 配置 PATH 环境变量生效并验证退出码为 0";
        let skill = evaluate_and_distill_skill(topic, decisions);
        assert!(skill.is_some());
        let s = skill.unwrap();
        assert!(s.content.contains("Node.js MacPorts"));
        assert!(s.content.contains("Verified Resolution Steps"));
    }
}


