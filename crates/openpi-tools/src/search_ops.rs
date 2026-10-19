use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use walkdir::WalkDir;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".openpi",
    ".cache",
    "coverage",
    "__pycache__",
    ".venv",
    ".tox",
    "Pods",
    ".gradle",
    ".idea",
    ".vscode",
    "Library",
    "Applications",
    "Music",
    "Movies",
    "Pictures",
    "Downloads",
    "Documents",
    ".Trash",
    ".npm",
    ".cargo",
    ".rustup",
    ".pyenv",
    ".nvm",
    ".docker",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrepMatch {
    pub file_path: String,
    pub line_number: usize,
    pub line_content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResult {
    pub query: String,
    pub total_matches: usize,
    pub is_truncated: bool,
    pub matches: Vec<GrepMatch>,
}

pub struct SearchOps;

impl SearchOps {
    fn is_ignored(name: &str) -> bool {
        IGNORED_DIRS.contains(&name)
    }

    /// Fast, safe recursive file finder that never traverses noise/binary directories
    pub fn find_files<P: AsRef<Path>>(
        root: P,
        query: &str,
        max_depth: usize,
        limit: usize,
    ) -> Vec<String> {
        let root_path = root.as_ref();
        let q = query.trim();

        let mut results = Vec::new();
        let max_results = limit.clamp(1, 100);
        let depth = max_depth.clamp(1, 10);

        for entry in WalkDir::new(root_path)
            .max_depth(depth)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| !Self::is_ignored(&e.file_name().to_string_lossy()))
            .filter_map(|e| e.ok())
        {
            if entry.file_type().is_file() {
                let file_name = entry.file_name().to_string_lossy().to_string();
                let rel_path = entry
                    .path()
                    .strip_prefix(root_path)
                    .unwrap_or_else(|_| entry.path())
                    .to_string_lossy()
                    .to_string();
                let file_name_lower = file_name.to_lowercase();
                let rel_path_lower = rel_path.to_lowercase();
                let pattern = q.to_lowercase();
                let plain = !pattern.contains('*') && !pattern.contains('?');
                let matches = pattern.is_empty()
                    || Self::glob_match(&file_name_lower, &pattern)
                    || Self::glob_match(&rel_path_lower, &pattern)
                    || (plain
                        && (file_name_lower == pattern
                            || file_name_lower.starts_with(&(pattern.clone() + "."))));
                if matches {
                    results.push(rel_path);
                    if results.len() >= max_results {
                        break;
                    }
                }
            }
        }

        results
    }

    /// Fast, bounded content search across workspace files
    pub fn grep_search<P: AsRef<Path>>(
        root: P,
        pattern: &str,
        file_extension: Option<&str>,
        max_results: usize,
    ) -> Result<SearchResult> {
        Self::grep_search_mode(root, pattern, file_extension, max_results, false)
    }

    pub fn grep_search_mode<P: AsRef<Path>>(
        root: P,
        pattern: &str,
        file_extension: Option<&str>,
        max_results: usize,
        is_regex: bool,
    ) -> Result<SearchResult> {
        let root_path = root.as_ref();
        let limit = max_results.clamp(1, 80);

        let regex = if is_regex {
            regex::RegexBuilder::new(pattern)
                .case_insensitive(true)
                .build()?
        } else {
            regex::RegexBuilder::new(&regex::escape(pattern))
                .case_insensitive(true)
                .build()?
        };

        let mut matches = Vec::new();
        let mut is_truncated = false;

        for entry in WalkDir::new(root_path)
            .max_depth(7)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| !Self::is_ignored(&e.file_name().to_string_lossy()))
            .filter_map(|e| e.ok())
        {
            if !entry.file_type().is_file() {
                continue;
            }

            let path = entry.path();

            // Optional extension filter
            if let Some(ext) = file_extension {
                if let Some(file_ext) = path.extension().and_then(|e| e.to_str()) {
                    if !file_ext.eq_ignore_ascii_case(ext.trim_start_matches('.')) {
                        continue;
                    }
                } else {
                    continue;
                }
            }

            // Skip files larger than 1.5MB
            if let Ok(meta) = entry.metadata() {
                if meta.len() > 1_500_000 {
                    continue;
                }
            }

            // Quick binary check: read first 512 bytes for null byte
            if Self::is_binary_file(path) {
                continue;
            }

            if let Ok(file) = File::open(path) {
                let reader = BufReader::new(file);
                let rel_path = path
                    .strip_prefix(root_path)
                    .unwrap_or(path)
                    .to_string_lossy()
                    .to_string();

                for (line_idx, line_res) in reader.lines().enumerate() {
                    if let Ok(line) = line_res {
                        if regex.is_match(&line) {
                            if matches.len() >= limit {
                                is_truncated = true;
                                break;
                            }
                            matches.push(GrepMatch {
                                file_path: rel_path.clone(),
                                line_number: line_idx + 1,
                                line_content: line.trim().to_string(),
                            });
                        }
                    }
                }
            }

            if is_truncated {
                break;
            }
        }

        let total_matches = matches.len();
        Ok(SearchResult {
            query: pattern.to_string(),
            total_matches,
            is_truncated,
            matches,
        })
    }

    fn glob_match(text: &str, pattern: &str) -> bool {
        // Each (pattern, character) pair is visited once. Recursive wildcard
        // backtracking can otherwise monopolize an agent worker exponentially
        // on an ordinary non-matching filename and a model-supplied pattern.
        let text: Vec<char> = text.chars().collect();
        let mut matched = vec![false; text.len() + 1];
        matched[0] = true;
        for token in pattern.chars() {
            if token == '*' {
                for i in 1..=text.len() {
                    matched[i] |= matched[i - 1];
                }
            } else {
                for i in (1..=text.len()).rev() {
                    matched[i] = matched[i - 1]
                        && (token == '?' || token.eq_ignore_ascii_case(&text[i - 1]));
                }
                matched[0] = false;
            }
        }
        matched[text.len()]
    }

    fn is_binary_file(path: &Path) -> bool {
        let mut buf = [0u8; 512];
        if let Ok(mut file) = File::open(path) {
            if let Ok(bytes_read) = file.read(&mut buf) {
                return buf[..bytes_read].contains(&0);
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn wildcard_matching_is_bounded_and_unicode_aware() {
        let (done, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            done.send(SearchOps::glob_match(
                &"a".repeat(200),
                &format!("{}b", "*a".repeat(100)),
            ))
            .unwrap();
        });
        assert!(!result
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("pathological wildcard matching must finish without exponential backtracking"));
        worker.join().unwrap();
        assert!(SearchOps::glob_match("文.rs", "?.rs"));
        assert!(SearchOps::glob_match("src/文.rs", "*/*.rs"));
        assert!(SearchOps::glob_match("", "**"));
        assert!(!SearchOps::glob_match("", "?"));
        assert!(SearchOps::glob_match("A.rs", "a.RS"));
        assert!(SearchOps::glob_match("文", "*"));
        assert!(!SearchOps::glob_match("文", "??"));
        assert!(!SearchOps::glob_match("a", "*b*"));
    }

    #[test]
    fn glob_patterns_match_relative_paths_case_insensitively() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("Src/Nested")).unwrap();
        fs::write(dir.path().join("Src/Nested/README.RS"), "").unwrap();
        assert_eq!(
            SearchOps::find_files(dir.path(), "src/*.rs", 5, 10),
            vec!["Src/Nested/README.RS"]
        );
        assert_eq!(
            SearchOps::find_files(dir.path(), "*.RS", 5, 10),
            vec!["Src/Nested/README.RS"]
        );
    }

    #[test]
    fn regex_search_preserves_regex_and_reports_exact_limit() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("data.txt"),
            "zero
one
two
",
        )
        .unwrap();
        fs::write(dir.path().join("empty.txt"), "").unwrap();
        let result =
            SearchOps::grep_search_mode(dir.path(), r"^(one|two)$", Some("txt"), 2, true).unwrap();
        assert_eq!(result.total_matches, 2);
        assert!(!result.is_truncated);
        assert_eq!(result.matches[0].line_number, 2);
        let result =
            SearchOps::grep_search_mode(dir.path(), r"^.+$", Some("txt"), 1, true).unwrap();
        assert_eq!(result.total_matches, 1);
        assert!(result.is_truncated);
    }

    #[test]
    fn test_search_ops() {
        let tmp = std::env::temp_dir().join(format!(
            "test_search_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let src_dir = tmp.join("src");
        fs::create_dir_all(&src_dir).unwrap();

        fs::write(
            src_dir.join("main.rs"),
            "fn main() {\n    println!(\"Hello World\");\n}\n",
        )
        .unwrap();
        fs::write(
            src_dir.join("lib.rs"),
            "pub fn compute_sum() -> i32 {\n    42\n}\n",
        )
        .unwrap();

        // Test find_files
        let files = SearchOps::find_files(&tmp, "main", 3, 10);
        assert_eq!(files.len(), 1);
        assert!(files[0].contains("main.rs"));

        // Test grep_search
        let grep_res = SearchOps::grep_search(&tmp, "compute_sum", None, 10).unwrap();
        assert_eq!(grep_res.total_matches, 1);
        assert_eq!(grep_res.matches[0].line_number, 1);
        assert!(grep_res.matches[0]
            .line_content
            .contains("pub fn compute_sum"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
