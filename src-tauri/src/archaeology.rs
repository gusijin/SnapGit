use super::*;

const MAX_BLAME_OUTPUT: usize = 16 * 1024 * 1024;
const HISTORY_FORMAT: &str = "--format=%x1e%H%x00%P%x00%an%x00%at%x00%s%x00";

#[command]
pub(crate) async fn get_file_blame(
    repo_path: String,
    file_path: String,
    revision: Option<String>,
) -> Result<Vec<BlameLine>> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        let file_path = validate_git_path_text(&file_path)?;
        let repo = open_repo(&repo_path)?;
        let result = (|| -> Result<Vec<BlameLine>> {
            let resolved = resolve_blame_revision(&repo, revision.as_deref(), &file_path)?;
            let Some(resolved) = resolved else {
                // 新文件尚未进入目标提交：没有可追溯的版本，属于正常空结果。
                return Ok(Vec::new());
            };
            let mut args = vec!["--literal-pathspecs", "blame", "--line-porcelain", "--root"];
            args.push(&resolved);
            args.extend(["--", &file_path]);
            let output = run_git_output_limited(
                &repo_path,
                &args,
                "加载文件逐行追溯失败",
                MAX_BLAME_OUTPUT,
            )?;
            parse_blame_porcelain(&String::from_utf8_lossy(&output.stdout))
        })();
        return_repo(&repo_path, repo);
        result
    })
    .await
    .map_err(|e| format!("加载文件逐行追溯失败: {}", e))?
}

fn resolve_blame_revision(
    repo: &git2::Repository,
    revision: Option<&str>,
    file_path: &str,
) -> Result<Option<String>> {
    let oid = match revision {
        Some(revision) => resolve_commit_id(repo, revision)?,
        None => match repo.head() {
            Ok(head) => head
                .target()
                .ok_or_else(|| "当前 HEAD 没有有效提交".to_string())?,
            Err(error) if error.code() == git2::ErrorCode::UnbornBranch => return Ok(None),
            Err(error) => return Err(error.to_string()),
        },
    };
    let spec = format!("{}:{}", oid, file_path);
    match repo.revparse_single(&spec) {
        Ok(_) => Ok(Some(oid.to_string())),
        Err(error) if error.code() == git2::ErrorCode::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn parse_blame_porcelain(output: &str) -> Result<Vec<BlameLine>> {
    let zero_sha = "0".repeat(40);
    let mut lines = Vec::new();
    let mut current: Option<BlameLine> = None;
    let mut has_content = false;

    for line in output.lines() {
        if let Some(header) = parse_blame_header(line).filter(|_| current.is_none() || has_content)
        {
            if let Some(done) = current.take() {
                if !has_content {
                    return Err("Git blame 输出缺少行内容".to_string());
                }
                lines.push(done);
            }
            let (commit_id, line_number) = header;
            let is_uncommitted = commit_id == zero_sha;
            current = Some(BlameLine {
                line_number,
                content: String::new(),
                commit_id,
                author: String::new(),
                author_time: 0,
                summary: String::new(),
                is_uncommitted,
            });
            has_content = false;
            continue;
        }

        let Some(entry) = current.as_mut() else {
            // Git 可能在输出开头给出警告或扩展字段；命令已成功退出时无需据此判失败。
            continue;
        };
        if let Some(content) = line.strip_prefix('\t') {
            entry.content = content.to_string();
            has_content = true;
        } else if let Some(author) = line.strip_prefix("author ") {
            entry.author = author.to_string();
        } else if let Some(time) = line.strip_prefix("author-time ") {
            entry.author_time = time
                .parse::<i64>()
                .map_err(|_| "无法解析 Git blame 作者时间".to_string())?;
        } else if let Some(summary) = line.strip_prefix("summary ") {
            entry.summary = summary.to_string();
        }
        // porcelain 可能有 committer-mail、encoding、previous 等扩展字段；忽略未知行即可。
    }

    if let Some(done) = current {
        if !has_content {
            return Err("Git blame 输出缺少行内容".to_string());
        }
        lines.push(done);
    }
    Ok(lines)
}

fn parse_blame_header(line: &str) -> Option<(String, usize)> {
    // --line-porcelain 首行：`<sha> <原始行号> <最终行号> [本组行数]`。
    // 第二、三字段是行号，不是另一个 SHA；此前误判成双 SHA 导致真实输出全部无法解析。
    let mut fields = line.split_whitespace();
    let commit_id = fields.next()?;
    if commit_id.len() != 40 || !commit_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    fields.next()?.parse::<usize>().ok()?; // 原始行号
    let final_line = fields.next()?.parse::<usize>().ok()?;
    Some((commit_id.to_string(), final_line))
}

fn read_file_history(
    repo_path: &str,
    file_path: &str,
    limit: Option<usize>,
    skip: Option<usize>,
    revision: Option<&str>,
) -> Result<Vec<FileHistoryEntry>> {
    let mut args = vec![
        "--literal-pathspecs",
        "log",
        "--follow",
        "-z",
        HISTORY_FORMAT,
        "--name-only",
    ];
    let limit = limit.map(|limit| format!("--max-count={}", limit));
    let skip = skip.map(|skip| format!("--skip={}", skip));
    if let Some(limit) = &limit {
        args.push(limit);
    }
    if let Some(skip) = &skip {
        args.push(skip);
    }
    if let Some(revision) = revision {
        args.push(revision);
    }
    args.extend(["--", file_path]);
    let output = run_git_output(repo_path, &args, "加载文件历史失败")?;
    parse_file_history(&output.stdout)
}

fn parse_file_history(output: &[u8]) -> Result<Vec<FileHistoryEntry>> {
    let mut entries = Vec::new();
    for record in output.split(|byte| *byte == 0x1e).skip(1) {
        let mut fields = record.splitn(6, |byte| *byte == 0);
        let id = String::from_utf8_lossy(fields.next().unwrap_or_default()).to_string();
        let parents = String::from_utf8_lossy(fields.next().unwrap_or_default())
            .split_whitespace()
            .map(str::to_string)
            .collect();
        let author = String::from_utf8_lossy(fields.next().unwrap_or_default()).to_string();
        let date = String::from_utf8_lossy(fields.next().unwrap_or_default()).to_string();
        let message = String::from_utf8_lossy(fields.next().unwrap_or_default()).to_string();
        let path = fields
            .next()
            .map(|path| String::from_utf8_lossy(path).to_string())
            .unwrap_or_default();
        let path = path.strip_suffix('\0').unwrap_or(&path);
        let path = path.strip_prefix('\0').unwrap_or(path);
        let path = path.strip_prefix('\n').unwrap_or(path).to_string();
        if id.is_empty() || path.is_empty() {
            return Err("无法解析 Git 文件历史记录".to_string());
        }
        entries.push(FileHistoryEntry {
            id,
            message,
            author,
            date,
            parents,
            path,
        });
    }
    Ok(entries)
}

#[command]
pub(crate) async fn get_file_history(
    repo_path: String,
    file_path: String,
    limit: usize,
    skip: Option<usize>,
    revision: Option<String>,
) -> Result<Vec<FileHistoryEntry>> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        if !(1..=200).contains(&limit) {
            return Err("文件历史条数必须在 1 到 200 之间".to_string());
        }
        let file_path = validate_git_path_text(&file_path)?;
        let repo = open_repo(&repo_path)?;
        let result = (|| -> Result<Vec<FileHistoryEntry>> {
            let resolved = revision
                .as_deref()
                .map(|revision| resolve_commit_id(&repo, revision).map(|oid| oid.to_string()))
                .transpose()?;
            if resolved.is_none() && repo.head().is_err() {
                return Ok(Vec::new());
            }
            read_file_history(
                &repo_path,
                &file_path,
                Some(limit),
                skip,
                resolved.as_deref().or(Some("HEAD")),
            )
        })();
        return_repo(&repo_path, repo);
        result
    })
    .await
    .map_err(|e| format!("加载文件历史失败: {}", e))?
}

#[command]
pub(crate) async fn get_file_history_diff(
    repo_path: String,
    file_path: String,
    commit_id: String,
) -> Result<FileDiff> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        let file_path = validate_git_path_text(&file_path)?;
        let repo = open_repo(&repo_path)?;
        let result = (|| -> Result<FileDiff> {
            let oid = resolve_commit_id(&repo, &commit_id)?;
            let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
            // 从待查看提交自身追溯，而不是从当前 HEAD；分支比较允许查看未检出的目标分支。
            let history =
                read_file_history(&repo_path, &file_path, None, None, Some(&oid.to_string()))?;
            let entry = history
                .into_iter()
                .find(|entry| entry.id == oid.to_string())
                .ok_or_else(|| "该提交不属于此文件的历史记录".to_string())?;
            let new_tree = commit.tree().map_err(|e| e.to_string())?;
            let (new_content, new_binary, eol_actual) =
                file_content_from_tree(&repo, &new_tree, &entry.path);

            if commit.parent_count() == 0 {
                return Ok(build_file_diff_from_contents(
                    Vec::new(),
                    new_content,
                    false,
                    new_binary,
                    eol_actual,
                    None,
                ));
            }

            let parent = commit.parent(0).map_err(|e| e.to_string())?;
            let parent_tree = parent.tree().map_err(|e| e.to_string())?;
            let output = run_git_output(
                &repo_path,
                &[
                    "--literal-pathspecs",
                    "diff-tree",
                    "--no-commit-id",
                    "-r",
                    "-z",
                    "-M",
                    "--name-status",
                    &parent.id().to_string(),
                    &oid.to_string(),
                ],
                "定位文件历史路径失败",
            )?;
            let mut old_path = entry.path.clone();
            for change in parse_name_status_z(&output.stdout)? {
                if change.path == entry.path {
                    if let Some(previous) = change.old_path {
                        old_path = previous;
                    }
                    break;
                }
            }
            Ok(build_tree_file_diff(
                &repo,
                &parent_tree,
                &new_tree,
                &old_path,
                &entry.path,
            ))
        })();
        return_repo(&repo_path, repo);
        result
    })
    .await
    .map_err(|e| format!("加载文件历史差异失败: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_REPO_ID: AtomicU64 = AtomicU64::new(0);

    struct TestRepo {
        path: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let id = NEXT_REPO_ID.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "snapgit-archaeology-{}-{}-{}",
                std::process::id(),
                unique,
                id
            ));
            fs::create_dir_all(&path).unwrap();
            let repo = Self { path };
            repo.git(&["init", "-b", "main"]);
            repo.git(&["config", "user.name", "SnapGit Tests"]);
            repo.git(&["config", "user.email", "tests@snapgit.local"]);
            repo.git(&["config", "core.autocrlf", "false"]);
            repo
        }

        fn git(&self, args: &[&str]) -> String {
            let output =
                run_git_output(self.path.to_str().unwrap(), args, "test git failed").unwrap();
            String::from_utf8_lossy(&output.stdout).to_string()
        }

        fn write(&self, path: &str, content: &str) {
            let full_path = self.path.join(path);
            if let Some(parent) = full_path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(full_path, content).unwrap();
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn blame_returns_none_for_unborn_head_and_files_missing_from_revision() {
        let repo = TestRepo::new();
        let git_repo = open_repo(repo.path.to_str().unwrap()).unwrap();
        assert!(resolve_blame_revision(&git_repo, None, "new.txt")
            .unwrap()
            .is_none());
        drop(git_repo);

        repo.write("tracked.txt", "one\n");
        repo.git(&["add", "tracked.txt"]);
        repo.git(&["commit", "-m", "initial"]);
        let git_repo = open_repo(repo.path.to_str().unwrap()).unwrap();
        assert!(resolve_blame_revision(&git_repo, None, "tracked.txt")
            .unwrap()
            .is_some());
        assert!(resolve_blame_revision(&git_repo, None, "new.txt")
            .unwrap()
            .is_none());
        assert!(resolve_blame_revision(&git_repo, Some("HEAD"), "new.txt")
            .unwrap()
            .is_none());
        assert!(resolve_blame_revision(&git_repo, Some("missing-ref"), "tracked.txt").is_err());
    }

    #[test]
    fn parses_blame_metadata_and_uncommitted_lines() {
        let sha = "a".repeat(40);
        let output = format!(
            "{0} 1 1 1\nauthor Alice\nauthor-time 123\nsummary First\n\told line\n{1} 2 2 1\nauthor Bob\nauthor-time 456\nsummary Not Committed Yet\n\tnew line\n",
            sha, "0".repeat(40)
        );
        let lines = parse_blame_porcelain(&output).unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].line_number, 1);
        assert_eq!(lines[0].content, "old line");
        assert_eq!(lines[0].author, "Alice");
        assert_eq!(lines[0].author_time, 123);
        assert_eq!(lines[0].summary, "First");
        assert!(!lines[0].is_uncommitted);
        assert_eq!(lines[1].commit_id, "0".repeat(40));
        assert!(lines[1].is_uncommitted);
    }

    #[test]
    fn parses_real_porcelain_headers_and_ignores_extended_fields() {
        let sha = "a".repeat(40);
        let output = format!(
            "{0} 1 1 2\nauthor Alice\nauthor-mail <alice@example.com>\nauthor-time 123\nauthor-tz +0800\ncommitter Alice\ncommitter-mail <alice@example.com>\ncommitter-time 123\ncommitter-tz +0800\nsummary First\nfilename tracked.txt\n\tfirst\n{0} 2 2\nauthor Alice\nauthor-time 124\nsummary Second\n\tsecond\n",
            sha
        );
        let lines = parse_blame_porcelain(&output).unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].line_number, 1);
        assert_eq!(lines[0].content, "first");
        assert_eq!(lines[1].line_number, 2);
        assert_eq!(lines[1].content, "second");
        assert_eq!(lines[1].author_time, 124);
    }

    #[test]
    fn history_follow_returns_path_before_and_after_rename() {
        let repo = TestRepo::new();
        repo.write("old name.txt", "one\n");
        repo.git(&["add", "old name.txt"]);
        repo.git(&["commit", "-m", "create file"]);
        repo.git(&["mv", "old name.txt", "new name.txt"]);
        repo.git(&["commit", "-m", "rename file"]);

        let history = read_file_history(
            repo.path.to_str().unwrap(),
            "new name.txt",
            Some(200),
            None,
            None,
        )
        .unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].message, "rename file");
        assert_eq!(history[0].path, "new name.txt");
        assert_eq!(history[1].message, "create file");
        assert_eq!(history[1].path, "old name.txt");

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let diff = runtime
            .block_on(get_file_history_diff(
                repo.path.to_str().unwrap().to_string(),
                "new name.txt".to_string(),
                history[0].id.clone(),
            ))
            .unwrap();
        assert_eq!(diff.old_content, vec!["one"]);
        assert_eq!(diff.new_content, vec!["one"]);
        assert!(diff.lines.iter().all(|line| line.line_type == "context"));
    }

    #[test]
    fn history_diff_works_for_commit_not_reachable_from_head() {
        let repo = TestRepo::new();
        repo.write("base.txt", "base\n");
        repo.git(&["add", "base.txt"]);
        repo.git(&["commit", "-m", "initial"]);
        repo.git(&["checkout", "-b", "feature"]);
        repo.write("feature.txt", "feature only\n");
        repo.git(&["add", "feature.txt"]);
        repo.git(&["commit", "-m", "feature file"]);
        let feature_commit = repo.git(&["rev-parse", "HEAD"]).trim().to_string();
        repo.git(&["checkout", "main"]);

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let diff = runtime
            .block_on(get_file_history_diff(
                repo.path.to_str().unwrap().to_string(),
                "feature.txt".to_string(),
                feature_commit,
            ))
            .unwrap();
        assert_eq!(diff.new_content, vec!["feature only"]);
        assert!(diff.old_content.is_empty());
    }

    #[test]
    fn validates_historical_paths_without_disk_access() {
        assert_eq!(
            validate_git_path_text("dir\\old.txt").unwrap(),
            "dir/old.txt"
        );
        assert!(validate_git_path_text("../outside.txt").is_err());
        assert!(validate_git_path_text("/outside.txt").is_err());
        assert!(validate_git_path_text("C:outside.txt").is_err());
        assert!(validate_git_path_text("").is_err());
    }
}
