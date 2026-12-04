use super::*;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

/// 生成单文件的真实 unified diff。展示层仍使用 Myers，但暂存操作只信任 Git patch。
fn build_file_diff(repo_path: &str, file_path: &str, staged: bool) -> Result<String> {
    let mut cmd = git_command();
    cmd.arg("-C")
        .arg(repo_path)
        .arg("diff")
        .arg("--no-color")
        .arg("--no-ext-diff")
        .arg("--no-textconv")
        .arg("--unified=3");
    if staged {
        cmd.arg("--cached");
    }
    cmd.arg("--").arg(file_path);
    let output = cmd
        .output()
        .map_err(|e| format!("无法生成文件差异: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(format!("{}{}", stderr, stdout));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn parse_range(value: &str) -> Option<(usize, usize)> {
    let value = value
        .strip_prefix('-')
        .or_else(|| value.strip_prefix('+'))?;
    if let Some((start, count)) = value.split_once(',') {
        Some((start.parse().ok()?, count.parse().ok()?))
    } else {
        Some((value.parse().ok()?, 1))
    }
}

fn parse_hunks(diff: &str) -> Vec<FileHunk> {
    let mut hunks = Vec::new();
    for line in diff.lines() {
        let Some(rest) = line.strip_prefix("@@ ") else {
            continue;
        };
        let Some((ranges, _)) = rest.split_once(" @@") else {
            continue;
        };
        let mut parts = ranges.split_whitespace();
        let Some((old_start, old_count)) = parts.next().and_then(parse_range) else {
            continue;
        };
        let Some((new_start, new_count)) = parts.next().and_then(parse_range) else {
            continue;
        };
        hunks.push(FileHunk {
            header: line.to_string(),
            old_start,
            old_count,
            new_start,
            new_count,
        });
    }
    hunks
}

/// 拆成文件头与 (hunk header, hunk 正文)，正文保留原始字节文本，供 git apply 使用。
fn split_file_diff(diff: &str) -> (String, Vec<(String, String)>) {
    let mut file_header = String::new();
    let mut hunks: Vec<(String, String)> = Vec::new();
    let mut current: Option<(String, String)> = None;
    for line in diff.split_inclusive('\n') {
        if line.starts_with("@@ ") {
            if let Some(done) = current.take() {
                hunks.push(done);
            }
            // parse_hunks 的 ID 来自 str::lines()，不含行尾；这里必须保持一致，
            // 否则指纹虽匹配，选中 header 永远无法在 patch 中定位。
            let header = line.trim_end_matches(['\r', '\n']).to_string();
            current = Some((header, line.to_string()));
        } else if let Some((_, body)) = current.as_mut() {
            body.push_str(line);
        } else {
            file_header.push_str(line);
        }
    }
    if let Some(done) = current {
        hunks.push(done);
    }
    (file_header, hunks)
}

fn fingerprint(diff: &str) -> String {
    let mut hasher = DefaultHasher::new();
    diff.hash(&mut hasher);
    // JSON/JavaScript 的 Number 不能无损承载 u64，IPC 指纹统一使用十六进制字符串。
    format!("{:016x}", hasher.finish())
}

fn has_conflict(index: &git2::Index, file_path: &str) -> bool {
    let path = Path::new(file_path);
    (1..=3).any(|stage| index.get_path(path, stage).is_some())
}

#[command]
pub(crate) async fn get_file_hunks(
    repo_path: String,
    file_path: String,
    staged: bool,
) -> Result<FileHunkSnapshot> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        let full_path = resolve_repo_relative_path(&repo_path, &file_path)?;
        let repo = open_repo(&repo_path)?;
        let index = repo.index().map_err(|e| e.to_string())?;
        let is_conflict = has_conflict(&index, &file_path);
        let is_untracked = !staged
            && !is_conflict
            && index.get_path(Path::new(&file_path), 0).is_none()
            && full_path.exists();
        let diff = build_file_diff(&repo_path, &file_path, staged)?;
        let hunks = parse_hunks(&diff);
        let is_binary = diff.contains("Binary files ") || diff.contains("GIT binary patch");
        let is_oversized = diff.len() > 8 * 1024 * 1024 || hunks.len() > 2000;
        Ok(FileHunkSnapshot {
            file_path,
            staged,
            fingerprint: fingerprint(&diff),
            hunks,
            is_binary,
            is_untracked,
            is_conflict,
            is_oversized,
        })
    })
    .await
    .map_err(|e| format!("加载文件差异块失败: {}", e))?
}

#[command]
pub(crate) async fn apply_hunks(
    repo_path: String,
    file_path: String,
    staged: bool,
    direction: String,
    headers: Vec<String>,
    expected_fingerprint: String,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        let _full_path = resolve_repo_relative_path(&repo_path, &file_path)?;
        if direction != "stage" && direction != "unstage" {
            return Err("无效的差异块操作".to_string());
        }
        if (direction == "stage" && staged) || (direction == "unstage" && !staged) {
            return Err("差异块操作与当前视图不匹配".to_string());
        }
        if headers.is_empty() {
            return Err("请先选择要操作的差异块".to_string());
        }

        let repo = open_repo(&repo_path)?;
        let index = repo.index().map_err(|e| e.to_string())?;
        if has_conflict(&index, &file_path) {
            return Err("冲突文件不能按差异块暂存，请先解决冲突".to_string());
        }
        drop(index);
        drop(repo);

        let diff = build_file_diff(&repo_path, &file_path, staged)?;
        if fingerprint(&diff) != expected_fingerprint {
            return Err("STALE_DIFF: 文件差异已变化，请刷新后重新选择".to_string());
        }
        if diff.contains("Binary files ") || diff.contains("GIT binary patch") {
            return Err("二进制文件不支持按差异块暂存".to_string());
        }

        let (file_header, hunks) = split_file_diff(&diff);
        let selected: Vec<&String> = hunks
            .iter()
            .filter(|(header, _)| headers.iter().any(|id| id == header))
            .map(|(_, body)| body)
            .collect();
        if selected.is_empty() {
            return Err("STALE_DIFF: 选中的差异块已不存在，请刷新后重试".to_string());
        }

        let mut patch = file_header;
        for body in selected {
            patch.push_str(body);
        }
        if !patch.ends_with('\n') {
            patch.push('\n');
        }

        let mut check_args = vec!["apply", "--cached", "--check", "--whitespace=nowarn"];
        let mut apply_args = vec!["apply", "--cached", "--whitespace=nowarn"];
        if direction == "unstage" {
            check_args.push("--reverse");
            apply_args.push("--reverse");
        }
        run_git_with_stdin(&repo_path, &check_args, patch.as_bytes(), "差异块校验失败")?;
        run_git_with_stdin(&repo_path, &apply_args, patch.as_bytes(), "差异块应用失败")?;
        invalidate_repo_caches(&repo_path);
        Ok(())
    })
    .await
    .map_err(|e| format!("差异块操作失败: {}", e))?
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
                "snapgit-hunks-{}-{}-{}",
                std::process::id(),
                unique,
                id
            ));
            fs::create_dir_all(&path).unwrap();
            let repo = Self { path };
            repo.git(&["init", "-b", "main"]);
            repo.git(&["config", "user.name", "SnapGit Tests"]);
            repo.git(&["config", "user.email", "tests@snapgit.local"]);
            repo
        }

        fn git(&self, args: &[&str]) -> String {
            let output =
                run_git_output(self.path.to_str().unwrap(), args, "test git command failed")
                    .unwrap();
            String::from_utf8_lossy(&output.stdout).to_string()
        }

        fn write_file(&self, contents: &str) {
            fs::write(self.path.join("sample.txt"), contents).unwrap();
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            // Windows 上只读文件可能被 git2/索引短暂占用；测试失败时仍保留目录便于诊断。
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn file_lines() -> String {
        (1..=30)
            .map(|n| format!("line{:02}\n", n))
            .collect::<Vec<_>>()
            .concat()
    }

    #[test]
    fn stages_unstages_and_rejects_stale_hunks() {
        let repo = TestRepo::new();
        repo.write_file(&file_lines());
        repo.git(&["add", "sample.txt"]);
        repo.git(&["commit", "-m", "initial"]);

        let modified = file_lines()
            .replace("line03\n", "line03 changed\n")
            .replace("line28\n", "line28 changed\n");
        repo.write_file(&modified);

        let repo_path = repo.path.to_str().unwrap().to_string();
        let working = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(get_file_hunks(
                repo_path.clone(),
                "sample.txt".to_string(),
                false,
            ))
            .unwrap();
        assert_eq!(working.hunks.len(), 2, "{:?}", working.hunks);
        assert_eq!(working.fingerprint.len(), 16);
        let json = serde_json::to_string(&working.fingerprint).unwrap();
        assert_eq!(
            serde_json::from_str::<String>(&json).unwrap(),
            working.fingerprint
        );
        let first_header = working.hunks[0].header.clone();
        let second_header = working.hunks[1].header.clone();

        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(apply_hunks(
                repo_path.clone(),
                "sample.txt".to_string(),
                false,
                "stage".to_string(),
                vec![first_header.clone()],
                working.fingerprint.clone(),
            ))
            .unwrap();

        let cached = repo.git(&["diff", "--cached", "--", "sample.txt"]);
        assert_eq!(parse_hunks(&cached).len(), 1);
        assert!(cached.contains("line03 changed"));
        assert!(!cached.contains("line28 changed"));
        let remaining = repo.git(&["diff", "--", "sample.txt"]);
        assert_eq!(parse_hunks(&remaining).len(), 1);
        assert!(!remaining.contains("line03 changed"));
        assert!(remaining.contains("line28 changed"));

        let staged = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(get_file_hunks(
                repo_path.clone(),
                "sample.txt".to_string(),
                true,
            ))
            .unwrap();
        assert_eq!(staged.hunks.len(), 1);
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(apply_hunks(
                repo_path.clone(),
                "sample.txt".to_string(),
                true,
                "unstage".to_string(),
                vec![staged.hunks[0].header.clone()],
                staged.fingerprint,
            ))
            .unwrap();
        assert!(repo
            .git(&["diff", "--cached", "--", "sample.txt"])
            .is_empty());
        let restored = repo.git(&["diff", "--", "sample.txt"]);
        assert_eq!(parse_hunks(&restored).len(), 2);
        assert!(restored.contains("line03 changed"));
        assert!(restored.contains("line28 changed"));

        // 工作区在快照之后再次变化，旧指纹必须阻止误应用。
        repo.write_file(&(modified + "line11\n"));
        let stale_error = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(apply_hunks(
                repo_path.clone(),
                "sample.txt".to_string(),
                false,
                "stage".to_string(),
                vec![second_header],
                working.fingerprint.clone(),
            ))
            .unwrap_err();
        assert!(stale_error.contains("STALE_DIFF"), "{}", stale_error);
        assert!(repo
            .git(&["diff", "--cached", "--", "sample.txt"])
            .is_empty());

        // 刷新后可正常暂存剩余内容。
        let refreshed = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(get_file_hunks(repo_path, "sample.txt".to_string(), false))
            .unwrap();
        assert_eq!(refreshed.hunks.len(), 2);
        let headers = refreshed
            .hunks
            .iter()
            .map(|hunk| hunk.header.clone())
            .collect();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(apply_hunks(
                repo.path.to_str().unwrap().to_string(),
                "sample.txt".to_string(),
                false,
                "stage".to_string(),
                headers,
                refreshed.fingerprint,
            ))
            .unwrap();
        let all_staged = repo.git(&["diff", "--cached", "--", "sample.txt"]);
        assert_eq!(parse_hunks(&all_staged).len(), 2);
        assert!(repo.git(&["diff", "--", "sample.txt"]).is_empty());
    }
}
