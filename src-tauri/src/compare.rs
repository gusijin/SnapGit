use super::*;

const COMPARE_COMMIT_LIMIT: usize = 100;

#[command]
pub(crate) async fn compare_branches(
    repo_path: String,
    base_ref: String,
    target_ref: String,
) -> Result<BranchCompareResult> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        let repo = open_repo(&repo_path)?;
        let result = (|| -> Result<BranchCompareResult> {
            let base_oid = resolve_commit_id(&repo, &base_ref)?;
            let target_oid = resolve_commit_id(&repo, &target_ref)?;
            let base_id = base_oid.to_string();
            let target_id = target_oid.to_string();
            let ahead_range = format!("{}..{}", base_id, target_id);
            let behind_range = format!("{}..{}", target_id, base_id);
            let ahead = parse_rev_count(&run_git_output(
                &repo_path,
                &["rev-list", "--count", &ahead_range],
                "统计目标分支提交数失败",
            )?)?;
            let behind = parse_rev_count(&run_git_output(
                &repo_path,
                &["rev-list", "--count", &behind_range],
                "统计基线分支提交数失败",
            )?)?;

            const MERGE_BASE_CONTEXT: &str = "查找分支共同祖先失败";
            let merge_base_output = run_git_output(
                &repo_path,
                &["merge-base", &base_id, &target_id],
                MERGE_BASE_CONTEXT,
            )
            .map_err(|error| {
                if error == MERGE_BASE_CONTEXT {
                    "两个分支没有共同祖先，无法比较".to_string()
                } else {
                    error
                }
            })?;
            let merge_base_id = String::from_utf8_lossy(&merge_base_output.stdout)
                .trim()
                .to_string();
            if merge_base_id.is_empty() {
                return Err("两个分支没有共同祖先，无法比较".to_string());
            }

            let rev_range = format!("{}..{}", base_id, target_id);
            let max_count = format!("--max-count={}", COMPARE_COMMIT_LIMIT);
            let output = run_git_output(
                &repo_path,
                &["rev-list", &max_count, &rev_range],
                "加载分支提交失败",
            )?;
            let mut refs_by_oid = commit_refs_by_oid(&repo);
            let mut commits = Vec::new();
            for line in String::from_utf8_lossy(&output.stdout).lines() {
                let oid = git2::Oid::from_str(line).map_err(|e| e.to_string())?;
                let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
                commits.push(Commit {
                    id: oid.to_string(),
                    message: commit.message().unwrap_or("").trim().to_string(),
                    author: commit.author().name().unwrap_or("").to_string(),
                    date: commit.time().seconds().to_string(),
                    parents: commit
                        .parent_ids()
                        .map(|parent| parent.to_string())
                        .collect(),
                    refs: refs_by_oid.remove(&oid).unwrap_or_default(),
                });
            }

            let files_output = run_git_output(
                &repo_path,
                &[
                    "diff",
                    "--name-status",
                    "-z",
                    "-M",
                    &merge_base_id,
                    &target_id,
                ],
                "加载分支文件变更失败",
            )?;
            let mut files = Vec::new();
            for change in parse_name_status_z(&files_output.stdout)? {
                let status = match change.status.as_bytes().first() {
                    Some(b'A') | Some(b'C') => "new",
                    Some(b'M') => "modified",
                    Some(b'D') => "deleted",
                    Some(b'R') => "renamed",
                    Some(b'T') => "typechange",
                    _ => return Err(format!("不支持的文件变更状态: {}", change.status)),
                };
                files.push(ComparedFile {
                    path: change.path,
                    old_path: if status == "renamed" {
                        change.old_path
                    } else {
                        None
                    },
                    status: status.to_string(),
                });
            }

            Ok(BranchCompareResult {
                base_commit_id: base_id,
                target_commit_id: target_id,
                merge_base_commit_id: Some(merge_base_id),
                ahead,
                behind,
                has_more_commits: ahead > COMPARE_COMMIT_LIMIT,
                commits,
                files,
            })
        })();
        return_repo(&repo_path, repo);
        result
    })
    .await
    .map_err(|e| format!("比较分支失败: {}", e))?
}

fn parse_rev_count(output: &std::process::Output) -> Result<usize> {
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<usize>()
        .map_err(|_| "无法解析 Git 提交数量".to_string())
}

#[command]
pub(crate) async fn get_compare_file_diff(
    repo_path: String,
    file_path: String,
    old_path: Option<String>,
    base_ref: String,
    target_ref: String,
) -> Result<FileDiff> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        let file_path = validate_git_path_text(&file_path)?;
        let old_path = validate_git_path_text(old_path.as_deref().unwrap_or(&file_path))?;
        let repo = open_repo(&repo_path)?;
        let result = (|| -> Result<FileDiff> {
            // 这里必须直接比较参数指定的两棵树，不能使用 merge-base。
            let base_oid = resolve_commit_id(&repo, &base_ref)?;
            let target_oid = resolve_commit_id(&repo, &target_ref)?;
            let base_commit = repo.find_commit(base_oid).map_err(|e| e.to_string())?;
            let target_commit = repo.find_commit(target_oid).map_err(|e| e.to_string())?;
            let base_tree = base_commit.tree().map_err(|e| e.to_string())?;
            let target_tree = target_commit.tree().map_err(|e| e.to_string())?;
            Ok(build_tree_file_diff(
                &repo,
                &base_tree,
                &target_tree,
                &old_path,
                &file_path,
            ))
        })();
        return_repo(&repo_path, repo);
        result
    })
    .await
    .map_err(|e| format!("加载分支文件差异失败: {}", e))?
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
                "snapgit-compare-{}-{}-{}",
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
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn parses_nul_name_status_with_rename_paths() {
        let output = b"R100\0old name.txt\0new name.txt\0A\0added.txt\0M\0modified.txt\0D\0deleted.txt\0T\0type.txt\0";
        let changes = parse_name_status_z(output).unwrap();
        assert_eq!(changes.len(), 5);
        assert_eq!(changes[0].status, "R100");
        assert_eq!(changes[0].path, "new name.txt");
        assert_eq!(changes[0].old_path.as_deref(), Some("old name.txt"));
        assert_eq!(changes[1].path, "added.txt");
        assert_eq!(changes[1].old_path, None);
    }

    #[test]
    fn compares_branches_and_diffs_the_requested_trees_directly() {
        let repo = TestRepo::new();
        fs::write(repo.path.join("old name.txt"), "line01\nline02\nline03\n").unwrap();
        repo.git(&["add", "old name.txt"]);
        repo.git(&["commit", "-m", "initial"]);
        repo.git(&["checkout", "-b", "feature"]);
        repo.git(&["mv", "old name.txt", "new name.txt"]);
        fs::write(repo.path.join("new name.txt"), "line01\nline02\ntarget\n").unwrap();
        repo.git(&["commit", "-am", "rename and edit"]);
        repo.git(&["checkout", "main"]);
        fs::write(
            repo.path.join("old name.txt"),
            "line01\nline02\nbase branch\n",
        )
        .unwrap();
        repo.git(&["commit", "-am", "edit base branch"]);

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let repo_path = repo.path.to_str().unwrap().to_string();
        let compared = runtime
            .block_on(compare_branches(
                repo_path.clone(),
                "main".to_string(),
                "feature".to_string(),
            ))
            .unwrap();
        assert_eq!(compared.ahead, 1);
        assert_eq!(compared.behind, 1);
        assert_eq!(compared.commits.len(), 1);
        assert!(compared.commits[0]
            .refs
            .iter()
            .any(|reference| reference.name == "feature"));
        assert_eq!(compared.files.len(), 1);
        assert_eq!(compared.files[0].status, "renamed");
        assert_eq!(compared.files[0].path, "new name.txt");
        assert_eq!(compared.files[0].old_path.as_deref(), Some("old name.txt"));

        let diff = runtime
            .block_on(get_compare_file_diff(
                repo_path,
                "new name.txt".to_string(),
                Some("old name.txt".to_string()),
                "main".to_string(),
                "feature".to_string(),
            ))
            .unwrap();
        assert_eq!(diff.old_content, vec!["line01", "line02", "base branch"]);
        assert_eq!(diff.new_content, vec!["line01", "line02", "target"]);
    }
}
