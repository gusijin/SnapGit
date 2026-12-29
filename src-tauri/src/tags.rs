use super::*;

/// 本地标签条目。
#[derive(Debug, serde::Serialize)]
pub(crate) struct TagInfo {
    /// 标签名（refs/tags/ 之后的短名）
    pub(crate) name: String,
    /// 指向的提交短 SHA（7 位）
    pub(crate) short_id: String,
    /// 指向的提交完整 SHA（前端跳转日志用）
    pub(crate) commit_id: String,
    /// 是否为附注标签（轻量标签为 false）
    pub(crate) annotated: bool,
    /// 附注标签的消息（轻量标签为空串）
    pub(crate) message: String,
}

/// 远端标签条目（git ls-remote --tags --refs 的结果）。
#[derive(Debug, serde::Serialize)]
pub(crate) struct RemoteTagInfo {
    pub(crate) name: String,
    pub(crate) commit_id: String,
    pub(crate) remote: String,
}

/// 挡住以 '-' 开头的标签名：Command::arg 虽不走 shell，
/// 但 git 会把它当选项解析（如 `--exec`），语义完全跑偏。
fn validate_tag_name(name: &str) -> Result<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err("标签名不能为空".to_string());
    }
    if name.starts_with('-') {
        return Err("标签名不能以 '-' 开头".to_string());
    }
    Ok(())
}

/// 列出本地标签。只读引用库，不联网。
#[command]
pub(crate) async fn list_tags(repo_path: String) -> Result<Vec<TagInfo>> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        let repo = Repository::open(&repo_path).map_err(|e| e.to_string())?;
        let names = repo.tag_names(None).map_err(|e| e.to_string())?;
        let mut tags = Vec::new();

        for name in names.iter().flatten() {
            let name = name.to_string();
            let reference = match repo.find_reference(&format!("refs/tags/{}", name)) {
                Ok(r) => r,
                Err(_) => continue,
            };
            // peel_to_commit：附注标签会先解引用到 tag object 再拿到 commit。
            let commit_id = reference
                .peel_to_commit()
                .map(|c| c.id().to_string())
                .unwrap_or_default();
            let short_id = if commit_id.len() >= 7 {
                commit_id[..7].to_string()
            } else {
                commit_id.clone()
            };

            let mut annotated = false;
            let mut message = String::new();
            if let Some(oid) = reference.target() {
                if let Ok(tag) = repo.find_tag(oid) {
                    annotated = true;
                    message = tag.message().unwrap_or("").trim().to_string();
                }
            }

            tags.push(TagInfo {
                name,
                short_id,
                commit_id,
                annotated,
                message,
            });
        }

        tags.sort_by_key(|a| a.name.to_lowercase());
        Ok(tags)
    })
    .await
    .map_err(|e| format!("读取标签失败: {}", e))?
}

/// 列出远端标签（ls-remote，只读查询，不修改本地引用）。
/// 可能受网络 / 认证影响，前端按需调用，不进首屏路径。
#[command]
pub(crate) async fn list_remote_tags(
    repo_path: String,
    remote: String,
) -> Result<Vec<RemoteTagInfo>> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_read_guard();
        let output = git_command()
            .arg("-C")
            .arg(&repo_path)
            .arg("ls-remote")
            .arg("--tags")
            .arg("--refs")
            .arg(&remote)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| format!("无法执行 git ls-remote 命令: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("读取 {} 的远程标签失败", remote)
            } else {
                stderr
            });
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut tags = Vec::new();
        for line in stdout.lines() {
            // 形如 "<sha>\trefs/tags/v1.0.0"
            let Some((oid, refs)) = line.split_once('\t') else {
                continue;
            };
            let Some(name) = refs.strip_prefix("refs/tags/") else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            tags.push(RemoteTagInfo {
                name: name.to_string(),
                commit_id: oid.to_string(),
                remote: remote.clone(),
            });
        }
        tags.sort_by_key(|a| a.name.to_lowercase());
        Ok(tags)
    })
    .await
    .map_err(|e| format!("读取远程标签失败: {}", e))?
}

/// 创建标签。message 为空 = 轻量标签；非空 = 附注标签（-a -m）。
/// target 为空 = 当前 HEAD；非空可为分支名 / 提交 SHA。
#[command]
pub(crate) async fn create_tag(
    repo_path: String,
    tag_name: String,
    message: String,
    target: String,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        validate_tag_name(&tag_name)?;

        let mut cmd = git_command();
        cmd.arg("-C").arg(&repo_path).arg("tag");
        let msg = message.trim();
        if msg.is_empty() {
            cmd.arg(&tag_name);
        } else {
            cmd.arg("-a").arg("-m").arg(msg).arg(&tag_name);
        }
        let target = target.trim();
        if !target.is_empty() {
            cmd.arg(target);
        }

        let output = cmd
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| format!("无法执行 git tag 命令: {}", e))?;
        if output.status.success() {
            invalidate_repo_caches(&repo_path);
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let msg = format!("{}{}", stderr, stdout);
            Err(if msg.trim().is_empty() {
                "创建标签失败".to_string()
            } else if msg.contains("could not lock") || msg.contains("already exists") {
                format!("标签 {} 已存在\n\n{}", tag_name, msg)
            } else {
                msg
            })
        }
    })
    .await
    .map_err(|e| format!("创建标签失败: {}", e))?
}

/// 删除本地标签。
#[command]
pub(crate) async fn delete_tag(repo_path: String, tag_name: String) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        validate_tag_name(&tag_name)?;
        let output = git_command()
            .arg("-C")
            .arg(&repo_path)
            .arg("tag")
            .arg("-d")
            .arg(&tag_name)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| format!("无法执行 git tag -d 命令: {}", e))?;
        if output.status.success() {
            invalidate_repo_caches(&repo_path);
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let msg = format!("{}{}", stderr, stdout);
            Err(if msg.trim().is_empty() {
                "删除标签失败".to_string()
            } else {
                msg
            })
        }
    })
    .await
    .map_err(|e| format!("删除标签失败: {}", e))?
}

/// 把标签推送到远端，或从远端删除标签。
/// delete=false → git push <remote> refs/tags/<name>
/// delete=true  → git push <remote> :refs/tags/<name>
#[command]
pub(crate) async fn push_tag(
    repo_path: String,
    remote: String,
    tag_name: String,
    delete: bool,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        validate_tag_name(&tag_name)?;
        if remote.trim().is_empty() {
            return Err("远端名称不能为空".to_string());
        }

        let refspec = if delete {
            format!(":refs/tags/{}", tag_name)
        } else {
            format!("refs/tags/{}", tag_name)
        };
        let output = git_command()
            .arg("-C")
            .arg(&repo_path)
            .arg("push")
            .arg("--no-progress")
            .arg(&remote)
            .arg(&refspec)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| format!("无法执行 git push 命令: {}", e))?;

        if output.status.success() {
            invalidate_repo_caches(&repo_path);
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let mut msg = format!("{}{}", stderr, stdout);
            if msg.trim().is_empty() {
                msg = if delete {
                    "从远端删除标签失败（未知错误）".to_string()
                } else {
                    "推送标签失败（未知错误）".to_string()
                };
            }
            if msg.contains("Authentication failed")
                || msg.contains("could not read Username")
                || msg.contains("terminal prompts disabled")
                || msg.contains("Permission denied")
            {
                msg = format!(
                    "远程仓库认证失败。\n请确保已配置认证方式（SSH 密钥或 credential helper）。\n\n原始错误:\n{}",
                    msg
                );
            }
            Err(msg)
        }
    })
    .await
    .map_err(|e| format!("推送标签失败: {}", e))?
}

/// 从远端拉取标签到本地（git fetch --tags <remote>）。
#[command]
pub(crate) async fn fetch_tags(repo_path: String, remote: String) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        if remote.trim().is_empty() {
            return Err("远端名称不能为空".to_string());
        }
        let output = git_command()
            .arg("-C")
            .arg(&repo_path)
            .arg("fetch")
            .arg("--tags")
            .arg("--no-progress")
            .arg(&remote)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| format!("无法执行 git fetch 命令: {}", e))?;

        if output.status.success() {
            invalidate_repo_caches(&repo_path);
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let mut msg = format!("{}{}", stderr, stdout);
            if msg.trim().is_empty() {
                msg = "拉取标签失败（未知错误）".to_string();
            }
            if msg.contains("Authentication failed")
                || msg.contains("could not read Username")
                || msg.contains("terminal prompts disabled")
                || msg.contains("Permission denied")
            {
                msg = format!(
                    "远程仓库认证失败。\n请确保已配置认证方式（SSH 密钥或 credential helper）。\n\n原始错误:\n{}",
                    msg
                );
            }
            Err(msg)
        }
    })
    .await
    .map_err(|e| format!("拉取标签失败: {}", e))?
}

/// 检出标签：git checkout --detach <tag>。
/// 标签本身不可被"切换"过去继续提交，故明确进入游离 HEAD；UI 有对应提示。
#[command]
pub(crate) async fn checkout_tag(repo_path: String, tag_name: String) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let _guard = git_write_guard();
        validate_tag_name(&tag_name)?;
        let output = git_command()
            .arg("-C")
            .arg(&repo_path)
            .arg("checkout")
            .arg("--detach")
            .arg(&tag_name)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| format!("无法执行 git checkout 命令: {}", e))?;

        if output.status.success() {
            invalidate_repo_caches(&repo_path);
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let msg = format!("{}{}", stderr, stdout);
            Err(if msg.trim().is_empty() {
                "检出标签失败".to_string()
            } else {
                msg
            })
        }
    })
    .await
    .map_err(|e| format!("检出标签失败: {}", e))?
}
