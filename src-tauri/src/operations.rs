use super::*;

/// 从真实 Git 状态文件与 index 冲突项推断当前操作，不依赖前端内存。
pub(crate) fn detect_operation_state(repo_path: &str) -> Result<OperationState> {
    let repo = git2::Repository::open(repo_path).map_err(|e| e.to_string())?;
    let gitdir = repo.path();
    let kind = if gitdir.join("rebase-merge").exists() || gitdir.join("rebase-apply").exists() {
        OperationKind::Rebase
    } else if gitdir.join("CHERRY_PICK_HEAD").exists() {
        OperationKind::CherryPick
    } else if gitdir.join("REVERT_HEAD").exists() {
        OperationKind::Revert
    } else if gitdir.join("MERGE_HEAD").exists() {
        OperationKind::Merge
    } else {
        let index = repo.index().map_err(|e| e.to_string())?;
        if index.iter().any(|entry| entry.flags & 0x3000 != 0) {
            OperationKind::Unmerged
        } else {
            OperationKind::None
        }
    };

    let conflicts = if kind == OperationKind::None {
        Vec::new()
    } else {
        let index = repo.index().map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        for entry in index.iter() {
            if entry.flags & 0x3000 != 0 {
                let path = String::from_utf8_lossy(&entry.path).to_string();
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
        }
        paths
    };

    let can_continue = matches!(
        kind,
        OperationKind::Merge
            | OperationKind::Rebase
            | OperationKind::CherryPick
            | OperationKind::Revert
    );
    Ok(OperationState {
        kind,
        can_continue,
        can_abort: can_continue,
        conflicts,
    })
}

fn ensure_idle(repo_path: &str) -> Result<()> {
    let state = detect_operation_state(repo_path)?;
    if state.kind != OperationKind::None {
        return Err("OPERATION_IN_PROGRESS: 请先完成或放弃当前 Git 操作".to_string());
    }
    Ok(())
}

fn combined_output(output: &std::process::Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    )
}

#[command]
pub(crate) async fn get_operation_state(repo_path: String) -> Result<OperationState> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        detect_operation_state(&repo_path)
    })
    .await
    .map_err(|e| format!("读取 Git 操作状态失败: {}", e))?
}

/// 修改最近一次提交；只作用于 index，不自动暂存工作区改动。
#[command]
pub(crate) async fn amend_commit(repo_path: String, message: Option<String>) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        ensure_idle(&repo_path)?;
        let mut cmd = git_command();
        cmd.arg("-C").arg(&repo_path).arg("commit").arg("--amend");
        if let Some(message) = message.as_deref() {
            if !message.trim().is_empty() {
                cmd.arg("-m").arg(message);
            } else {
                cmd.arg("--no-edit");
            }
        } else {
            cmd.arg("--no-edit");
        }
        let output = cmd
            .output()
            .map_err(|e| format!("无法执行 git commit --amend: {}", e))?;
        if !output.status.success() {
            return Err(combined_output(&output));
        }
        invalidate_repo_caches(&repo_path);
        let head = run_git_output(&repo_path, &["rev-parse", "HEAD"], "读取新提交 ID 失败")?;
        Ok(String::from_utf8_lossy(&head.stdout).trim().to_string())
    })
    .await
    .map_err(|e| format!("修改提交失败: {}", e))?
}

/// 把当前分支重置到指定提交。hard 的破坏性由前端二次确认。
#[command]
pub(crate) async fn reset_repository(
    repo_path: String,
    target: String,
    mode: ResetMode,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        ensure_idle(&repo_path)?;
        let repo = git2::Repository::open(&repo_path).map_err(|e| e.to_string())?;
        let oid = resolve_commit_id(&repo, &target)?;
        let flag = match mode {
            ResetMode::Soft => "--soft",
            ResetMode::Mixed => "--mixed",
            ResetMode::Hard => "--hard",
        };
        let oid = oid.to_string();
        run_git_output(&repo_path, &["reset", flag, &oid], "重置失败")?;
        invalidate_repo_caches(&repo_path);
        Ok(())
    })
    .await
    .map_err(|e| format!("重置仓库失败: {}", e))?
}

fn run_sequence_operation(
    repo_path: &str,
    operation: &str,
    commit_id: &str,
) -> Result<OperationState> {
    ensure_idle(repo_path)?;
    let repo = git2::Repository::open(repo_path).map_err(|e| e.to_string())?;
    let oid = resolve_commit_id(&repo, commit_id)?.to_string();
    let commit = repo
        .find_commit(git2::Oid::from_str(&oid).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if commit.parent_count() > 1 {
        return Err("MERGE_COMMIT: 合并提交需要指定主线父提交，暂不支持直接拣选或还原".to_string());
    }
    drop(commit);
    drop(repo);

    let mut cmd = git_command();
    cmd.arg("-C")
        .arg(repo_path)
        .arg(operation)
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true");
    if operation == "revert" {
        cmd.arg("--no-edit");
    }
    cmd.arg(&oid);
    let output = cmd
        .output()
        .map_err(|e| format!("无法执行 git {}: {}", operation, e))?;
    invalidate_repo_caches(repo_path);
    let state = detect_operation_state(repo_path)?;
    if !output.status.success() && state.kind == OperationKind::None {
        return Err(combined_output(&output));
    }
    Ok(state)
}

#[command]
pub(crate) async fn cherry_pick_commit(
    repo_path: String,
    commit_id: String,
) -> Result<OperationState> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        run_sequence_operation(&repo_path, "cherry-pick", &commit_id)
    })
    .await
    .map_err(|e| format!("拣选提交失败: {}", e))?
}

#[command]
pub(crate) async fn revert_commit(repo_path: String, commit_id: String) -> Result<OperationState> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        run_sequence_operation(&repo_path, "revert", &commit_id)
    })
    .await
    .map_err(|e| format!("还原提交失败: {}", e))?
}

#[command]
pub(crate) async fn continue_operation(repo_path: String) -> Result<OperationState> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        let state = detect_operation_state(&repo_path)?;
        let subcommand = match state.kind {
            OperationKind::Merge => "commit",
            OperationKind::Rebase => "rebase",
            OperationKind::CherryPick => "cherry-pick",
            OperationKind::Revert => "revert",
            _ => return Err("当前没有可继续的 Git 操作".to_string()),
        };
        let mut args = vec![subcommand];
        match state.kind {
            OperationKind::Merge => args.push("--no-edit"),
            OperationKind::Rebase | OperationKind::CherryPick | OperationKind::Revert => {
                args.push("--continue")
            }
            _ => {}
        }
        let mut cmd = git_command();
        cmd.arg("-C")
            .arg(&repo_path)
            .args(&args)
            .env("GIT_EDITOR", "true")
            .env("GIT_SEQUENCE_EDITOR", "true");
        let output = cmd
            .output()
            .map_err(|e| format!("无法继续 Git 操作: {}", e))?;
        invalidate_repo_caches(&repo_path);
        let next = detect_operation_state(&repo_path)?;
        if !output.status.success() && next.kind == OperationKind::None {
            return Err(combined_output(&output));
        }
        Ok(next)
    })
    .await
    .map_err(|e| format!("继续 Git 操作失败: {}", e))?
}

#[command]
pub(crate) async fn abort_operation(repo_path: String) -> Result<OperationState> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        let state = detect_operation_state(&repo_path)?;
        let subcommand = match state.kind {
            OperationKind::Merge => "merge",
            OperationKind::Rebase => "rebase",
            OperationKind::CherryPick => "cherry-pick",
            OperationKind::Revert => "revert",
            _ => return Err("当前操作不支持放弃".to_string()),
        };
        run_git_output(&repo_path, &[subcommand, "--abort"], "放弃 Git 操作失败")?;
        invalidate_repo_caches(&repo_path);
        detect_operation_state(&repo_path)
    })
    .await
    .map_err(|e| format!("放弃 Git 操作失败: {}", e))?
}
