use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;

fn read_regular_file(path: &Path) -> Result<String> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_file() {
        bail!("Refusing non-regular file or symlink: {}", path.display());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Reject leaf swaps to a symlink and avoid blocking on a FIFO swapped
        // in after validation. Validate the opened descriptor as well.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        bail!("Refusing non-regular file: {}", path.display());
    }
    if metadata.len() > MAX_FILE_BYTES {
        bail!("File too large to inspect directly: {}", path.display());
    }
    let mut content = String::new();
    file.take(MAX_FILE_BYTES + 1).read_to_string(&mut content)?;
    if content.len() as u64 > MAX_FILE_BYTES {
        bail!("File grew beyond the read limit: {}", path.display());
    }
    Ok(content)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadFileResult {
    pub path: String,
    pub content: String,
    pub total_lines: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub is_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteFileResult {
    pub path: String,
    pub bytes_written: usize,
    pub is_new_file: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchReplaceResult {
    pub path: String,
    pub replacements_count: usize,
    pub lines_changed: usize,
}

pub struct FileOps;

impl FileOps {
    /// Read a file safely with line-based windowing and max-bytes protection
    pub fn read_file<P: AsRef<Path>>(
        path: P,
        start_line: Option<usize>,
        limit_lines: Option<usize>,
        max_bytes: Option<usize>,
    ) -> Result<ReadFileResult> {
        let p = path.as_ref();
        let byte_limit = max_bytes.unwrap_or(64 * 1024); // default 64KB cap
        let raw_content = read_regular_file(p)
            .with_context(|| format!("Failed to read file as UTF-8 string: {}", p.display()))?;

        let lines: Vec<&str> = raw_content.lines().collect();
        let total_lines = lines.len();

        let s_line = start_line.unwrap_or(1).max(1);
        if total_lines == 0 || s_line > total_lines {
            return Ok(ReadFileResult {
                path: p.to_string_lossy().to_string(),
                content: String::new(),
                total_lines,
                start_line: s_line,
                end_line: 0,
                is_truncated: false,
            });
        }

        let max_lines = limit_lines.unwrap_or(300).min(1000);
        let start_idx = s_line - 1;
        let end_idx = (start_idx + max_lines).min(total_lines);

        let mut output = String::new();
        let mut current_bytes = 0;
        let mut is_truncated = end_idx < total_lines;
        let mut last_line = s_line.saturating_sub(1);

        for (idx, line) in lines[start_idx..end_idx].iter().enumerate() {
            let line_num = start_idx + idx + 1;
            let formatted_line = format!("{:4} | {}\n", line_num, line);
            if current_bytes + formatted_line.len() > byte_limit {
                is_truncated = true;
                output.push_str("\n... [Output truncated: byte budget exceeded] ...\n");
                break;
            }
            output.push_str(&formatted_line);
            current_bytes += formatted_line.len();
            last_line = line_num;
        }

        Ok(ReadFileResult {
            path: p.to_string_lossy().to_string(),
            content: output,
            total_lines,
            start_line: s_line,
            end_line: last_line,
            is_truncated,
        })
    }

    /// Safely write content to a file, creating parent directories if needed
    pub fn write_file<P: AsRef<Path>>(
        path: P,
        content: &str,
        overwrite: bool,
    ) -> Result<WriteFileResult> {
        let p = path.as_ref();
        if fs::symlink_metadata(p)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            bail!("Refusing to write through symlink: {}", p.display());
        }
        let is_new_file = !p.exists();

        if !is_new_file && !overwrite {
            bail!(
                "File already exists and overwrite is set to false: {}",
                p.display()
            );
        }

        if let Some(parent) = p.parent() {
            if !parent.exists() {
                fs::create_dir_all(parent).with_context(|| {
                    format!("Failed to create parent directory: {}", parent.display())
                })?;
            }
        }

        atomic_write_mode(p, content.as_bytes(), overwrite)?;

        Ok(WriteFileResult {
            path: p.to_string_lossy().to_string(),
            bytes_written: content.len(),
            is_new_file,
        })
    }

    pub fn search_replace_many<P: AsRef<Path>>(
        path: P,
        edits: &[(String, String)],
    ) -> Result<usize> {
        let p = path.as_ref();
        let mut content = read_regular_file(p)?;
        for (idx, (old, new)) in edits.iter().enumerate() {
            let count = content.matches(old).count();
            if old.is_empty() || count != 1 {
                bail!(
                    "Edit #{} old text must match exactly once (found {})",
                    idx + 1,
                    count
                );
            }
            content = content.replacen(old, new, 1);
        }
        atomic_write(p, content.as_bytes())?;
        Ok(edits.len())
    }

    /// Surgical exact string replacement in a file
    pub fn search_replace<P: AsRef<Path>>(
        path: P,
        old_content: &str,
        new_content: &str,
        replace_all: bool,
    ) -> Result<SearchReplaceResult> {
        if old_content.is_empty() {
            bail!("old content must not be empty");
        }
        let p = path.as_ref();
        if !p.exists() {
            bail!("Target file does not exist: {}", p.display());
        }

        let content = read_regular_file(p)
            .with_context(|| format!("Failed to read target file: {}", p.display()))?;

        let occurrences = content.matches(old_content).count();
        if occurrences == 0 {
            bail!("Target string to replace was not found in: {}", p.display());
        }

        if !replace_all && occurrences > 1 {
            bail!(
                "Target string occurs {} times in {}. Refusing ambiguous single replacement. Provide more surrounding context or set replace_all=true.",
                occurrences,
                p.display()
            );
        }

        let new_file_content = if replace_all {
            content.replace(old_content, new_content)
        } else {
            content.replacen(old_content, new_content, 1)
        };

        let old_lines = content.lines().count();
        let new_lines = new_file_content.lines().count();
        let lines_changed = old_lines.abs_diff(new_lines);

        atomic_write(p, new_file_content.as_bytes())?;

        Ok(SearchReplaceResult {
            path: p.to_string_lossy().to_string(),
            replacements_count: if replace_all { occurrences } else { 1 },
            lines_changed,
        })
    }
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    atomic_write_mode(path, bytes, true)
}

fn atomic_write_mode(path: &Path, bytes: &[u8], overwrite: bool) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.file_type().is_file() => {
            bail!("Refusing non-regular file or symlink: {}", path.display());
        }
        Ok(_) if !overwrite => bail!("File already exists: {}", path.display()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    if let Ok(metadata) = fs::metadata(path) {
        temporary
            .as_file()
            .set_permissions(metadata.permissions())?;
    }
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    if overwrite {
        temporary.persist(path)
    } else {
        // This must be enforced at publication, not only by an exists() check:
        // a concurrent writer may have created the destination in the meantime.
        temporary.persist_noclobber(path)
    }
    .map_err(|e| anyhow::anyhow!("atomic write failed: {}", e.error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_read_and_write_file() {
        let tmp = std::env::temp_dir().join(format!(
            "test_file_ops_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let test_file = tmp.join("sub").join("hello.txt");

        let write_res =
            FileOps::write_file(&test_file, "Line 1\nLine 2\nLine 3\nLine 4", true).unwrap();
        assert!(write_res.is_new_file);
        assert_eq!(write_res.bytes_written, 27);

        let read_res = FileOps::read_file(&test_file, Some(2), Some(2), None).unwrap();
        assert_eq!(read_res.total_lines, 4);
        assert!(read_res.content.contains("Line 2"));
        assert!(read_res.content.contains("Line 3"));
        assert!(!read_res.content.contains("Line 1"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_search_replace() {
        let tmp = std::env::temp_dir().join(format!(
            "test_sr_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let test_file = tmp.join("config.rs");

        FileOps::write_file(
            &test_file,
            "pub const TIMEOUT: u64 = 30;\npub const RETRIES: u32 = 3;",
            true,
        )
        .unwrap();

        let sr_res = FileOps::search_replace(
            &test_file,
            "TIMEOUT: u64 = 30;",
            "TIMEOUT: u64 = 60;",
            false,
        )
        .unwrap();
        assert_eq!(sr_res.replacements_count, 1);

        let updated = fs::read_to_string(&test_file).unwrap();
        assert!(updated.contains("TIMEOUT: u64 = 60;"));

        let _ = fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
mod safety_regressions {
    use super::*;
    #[test]
    fn atomic_no_clobber_preserves_existing_destination() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        atomic_write_mode(&file, b"first", false).unwrap();
        assert!(atomic_write_mode(&file, b"second", false).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"first");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn oversized_files_are_rejected_by_all_reading_operations() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("large");
        fs::File::create(&file)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        assert!(FileOps::read_file(&file, None, None, None).is_err());
        assert!(FileOps::search_replace(&file, "x", "y", false).is_err());
        assert!(FileOps::search_replace_many(&file, &[]).is_err());
        assert_eq!(fs::metadata(file).unwrap().len(), MAX_FILE_BYTES + 1);
    }

    #[cfg(unix)]
    #[test]
    fn special_files_are_rejected_without_opening_or_replacing_them() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("fifo");
        let name = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let (done, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            // Keep the fixture alive even on a blocking-open regression.
            let _dir = dir;
            let rejected = [
                FileOps::read_file(&fifo, None, None, None).is_err(),
                FileOps::search_replace(&fifo, "x", "y", false).is_err(),
                FileOps::search_replace_many(&fifo, &[]).is_err(),
                FileOps::write_file(&fifo, "bad", true).is_err(),
                !fs::symlink_metadata(&fifo).unwrap().is_file(),
            ];
            done.send(rejected).unwrap();
        });
        assert!(result
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("special-file operations must not block opening a FIFO")
            .into_iter()
            .all(|rejected| rejected));
        worker.join().unwrap();
    }

    #[test]
    fn concurrent_no_clobber_writers_publish_exactly_one_complete_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("raced");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = [b"first".as_slice(), b"second".as_slice()]
            .into_iter()
            .map(|bytes| {
                let file = file.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    atomic_write_mode(&file, bytes, false).is_ok()
                })
            })
            .collect();
        let wins = handles
            .into_iter()
            .map(|h| usize::from(h.join().unwrap()))
            .sum::<usize>();
        assert_eq!(wins, 1);
        assert!([b"first".as_slice(), b"second".as_slice()]
            .contains(&fs::read(file).unwrap().as_slice()));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn empty_offset_and_truncation_report_real_lines() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        FileOps::write_file(&file, "", true).unwrap();
        let r = FileOps::read_file(&file, Some(99), None, None).unwrap();
        assert_eq!(r.end_line, 0);
        assert!(r.content.is_empty());
        FileOps::write_file(&file, "short\nsecond\nthird", true).unwrap();
        let r = FileOps::read_file(&file, None, None, Some(14)).unwrap();
        assert!(r.is_truncated);
        assert_eq!(r.end_line, 1);
    }
    #[test]
    fn truncation_and_empty_file_report_consistent_line_ranges() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty");
        FileOps::write_file(&empty, "", true).unwrap();
        let result = FileOps::read_file(&empty, Some(4), Some(2), None).unwrap();
        assert_eq!(result.total_lines, 0);
        assert_eq!(result.start_line, 4);
        assert_eq!(result.end_line, 0);
        assert!(!result.is_truncated);
        let file = dir.path().join("lines");
        FileOps::write_file(
            &file,
            "first
second
third",
            true,
        )
        .unwrap();
        let result = FileOps::read_file(&file, Some(2), Some(2), Some(20)).unwrap();
        assert_eq!(result.start_line, 2);
        assert_eq!(result.end_line, 2);
        assert!(result.is_truncated);
        assert!(result.content.contains("   2 | second"));
    }

    #[test]
    fn failed_batch_has_no_partial_write() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        FileOps::write_file(&file, "alpha beta", true).unwrap();
        assert!(FileOps::search_replace_many(
            &file,
            &[
                ("alpha".into(), "changed".into()),
                ("missing".into(), "oops".into())
            ]
        )
        .is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "alpha beta");
        assert!(FileOps::search_replace(&file, "", "oops", true).is_err());
    }
    #[test]
    fn repeated_atomic_write_does_not_leak_temporary_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        for i in 0..100 {
            FileOps::write_file(&file, &i.to_string(), true).unwrap();
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), "99");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
    #[cfg(unix)]
    #[test]
    fn symlink_write_is_rejected_and_mode_preserved() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        let link = dir.path().join("link");
        FileOps::write_file(&file, "original", true).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
        symlink(&file, &link).unwrap();
        assert!(FileOps::write_file(&link, "bad", true).is_err());
        FileOps::write_file(&file, "updated", true).unwrap();
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
}
