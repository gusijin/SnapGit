// 挂在某个提交上的引用（分支/远程分支/标签），供日志面板像 SourceTree 那样内联显示
#[derive(Debug, serde::Serialize)]
pub(crate) struct CommitRef {
    pub(crate) name: String,
    #[serde(rename = "type")]
    pub(crate) ref_type: String,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct Commit {
    pub(crate) id: String,
    pub(crate) message: String,
    pub(crate) author: String,
    pub(crate) date: String,
    // 父提交 id 列表（合并提交有多个），前端据此绘制提交图谱
    pub(crate) parents: Vec<String>,
    pub(crate) refs: Vec<CommitRef>,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct Branch {
    pub(crate) name: String,
    pub(crate) is_current: bool,
    pub(crate) is_remote: bool,
    pub(crate) ahead: usize,
    pub(crate) behind: usize,
}

/// 首屏合并数据：一次 IPC 返回当前分支 / 分支列表 / 提交日志 / 变更文件快扫。
/// 用 Option 让单项失败不影响其余面板填充（前端各自按空数组处理）。
#[derive(Debug, serde::Serialize)]
pub(crate) struct InitialData {
    pub(crate) current_branch: Option<String>,
    pub(crate) branches: Option<Vec<Branch>>,
    pub(crate) commits: Option<Vec<Commit>>,
    pub(crate) file_statuses: Option<Vec<FileStatus>>,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct UpstreamInfo {
    pub(crate) remote: String,
    pub(crate) remote_branch: String,
}

/// 检测远程分支是否可被当前用户删除。
/// 通过两步判断：
/// 1. 协议快速检查：`git://` 协议只读，直接判不可写。
/// 2. `git push --dry-run <remote> :<remote_branch>` 试运行：捕获服务端拒绝原因，
///    若错误包含"protected / denied / permission / forbidden"等关键词则不可删；
///    其他错误（如认证失败、网络错误）视为"未知"，让用户实际执行时再试。
#[derive(Debug, serde::Serialize)]
pub(crate) struct RemoteDeleteCheck {
    pub(crate) can_delete: bool,
    /// 当 can_delete=false 时，填写中文简短原因，前端用作 tooltip。
    pub(crate) reason: Option<String>,
}

#[derive(Debug, serde::Serialize, Clone)]
pub(crate) struct FileStatus {
    pub(crate) path: String,
    /// 兼容旧逻辑的主状态（XY 合并后的单一语义）。
    /// 注意：MM 会被压成 modified，无法区分「暂存 + 未暂存」两部分。
    pub(crate) status: String,
    /// 索引（X 位）语义：new/modified/deleted/renamed/typechange，空串表示没有暂存改动。
    /// 未跟踪文件的 X 位是 '?'，这里同样为空串（它不是「已暂存」）。
    pub(crate) staged_status: String,
    /// 工作区（Y 位）语义：new/modified/deleted/renamed/typechange/conflict，空串表示工作区干净。
    pub(crate) unstaged_status: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize, Clone)]
pub(crate) struct ScannedProject {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) vcs_type: String,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct FileTreeNode {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) is_dir: bool,
    pub(crate) children: Vec<FileTreeNode>,
}

#[derive(Debug, serde::Serialize, Clone)]
pub(crate) struct DiffSegment {
    pub(crate) text: String,
    pub(crate) changed: bool,
}

#[derive(Debug, serde::Serialize, Clone)]
pub(crate) struct DiffLine {
    pub(crate) line_type: String,
    pub(crate) content: String,
    pub(crate) new_content: String,
    pub(crate) old_line: Option<usize>,
    pub(crate) new_line: Option<usize>,
    pub(crate) old_segments: Vec<DiffSegment>,
    pub(crate) new_segments: Vec<DiffSegment>,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct FileDiff {
    pub(crate) old_content: Vec<String>,
    pub(crate) new_content: Vec<String>,
    pub(crate) lines: Vec<DiffLine>,
    /// 二进制文件（exe / 图片 / 压缩包等）：不做逐行 diff，前端展示「无法预览」提示
    pub(crate) is_binary: bool,
    /// 超大文本文件：行数超过 MAX_DIFF_LINES，跳过 O(m*n) 的 LCS 计算（否则会卡死/OOM），
    /// 前端降级为「仅展示可编辑、无差异高亮」并提示用户
    pub(crate) is_oversized: bool,
    /// 文件「实际」行尾符：工作区模式 = 工作区文件本身；提交模式 = 当前提交版本。
    /// 取值 "CRLF" / "LF" / None（无换行符）。
    pub(crate) eol_actual: Option<String>,
    /// 文件「期望」行尾符：工作区模式 = git 按 core.autocrlf / core.eol / .gitattributes 期望的形态；
    /// 提交模式 = 父提交版本。`eol_actual != eol_expected` 即「内容字符一致、但 git 认为有差异」的根因
    ///（行尾规范化：如 autocrlf=true 期望 CRLF，而文件实际是 LF）。
    pub(crate) eol_expected: Option<String>,
}

/// 重置模式：soft 保留暂存区与工作区，mixed 保留工作区但清空暂存区，hard 两者都丢弃。
#[derive(Debug, serde::Serialize, serde::Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ResetMode {
    Soft,
    Mixed,
    Hard,
}

/// 当前仓库正在进行的 Git 操作。由真实 Git 状态文件与 index 冲突项推断。
#[derive(Debug, serde::Serialize, serde::Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum OperationKind {
    None,
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Unmerged,
}

#[derive(Debug, serde::Serialize, Clone)]
pub(crate) struct OperationState {
    pub(crate) kind: OperationKind,
    pub(crate) can_continue: bool,
    pub(crate) can_abort: bool,
    pub(crate) conflicts: Vec<String>,
}

/// 一个真实 Git unified-diff hunk。header 同时作为同一次快照内的稳定 ID。
#[derive(Debug, serde::Serialize, Clone)]
pub(crate) struct FileHunk {
    pub(crate) header: String,
    pub(crate) old_start: usize,
    pub(crate) old_count: usize,
    pub(crate) new_start: usize,
    pub(crate) new_count: usize,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct FileHunkSnapshot {
    pub(crate) file_path: String,
    pub(crate) staged: bool,
    pub(crate) fingerprint: String,
    pub(crate) hunks: Vec<FileHunk>,
    pub(crate) is_binary: bool,
    pub(crate) is_untracked: bool,
    pub(crate) is_conflict: bool,
    pub(crate) is_oversized: bool,
}

#[derive(Debug, serde::Serialize, Clone)]
pub(crate) struct ConflictBlock {
    pub(crate) start_line: usize,
    pub(crate) separator_line: usize,
    pub(crate) end_line: usize,
    pub(crate) ours: Vec<String>,
    pub(crate) theirs: Vec<String>,
    pub(crate) base: Option<Vec<String>>,
    pub(crate) marker_ours: String,
    pub(crate) marker_theirs: String,
    /// 畸形冲突文件专用：本块内「位置不对的标记行」行号（0-based，相对 working 文档）。
    /// 例如 `>>>>>>> ` 出现在 `=======` 之前 —— 这些行不属于任何一侧内容，前端渲染时标灰。
    /// 标准冲突文件此字段为空数组。前端 ConflictSolver 会自行重算，这里保持字段对齐即可。
    #[serde(default)]
    pub(crate) stray_marker_lines: Vec<usize>,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct ConflictFile {
    pub(crate) path: String,
    pub(crate) ours_content: Vec<String>,
    pub(crate) theirs_content: Vec<String>,
    pub(crate) base_content: Option<Vec<String>>,
    pub(crate) working_content: Vec<String>,
    pub(crate) blocks: Vec<ConflictBlock>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize, Clone)]
pub(crate) struct RepositoryInfo {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) current_branch: String,
}

#[derive(Debug, serde::Serialize, Clone)]
pub(crate) struct SubmoduleInfo {
    /// 子模块在父仓库中的相对路径
    pub(crate) path: String,
    /// 展示名（取 path 最后一段）
    pub(crate) name: String,
    /// 远程地址（来自 .gitmodules）
    pub(crate) url: String,
    /// 跟踪分支（来自 .gitmodules，可空）
    pub(crate) branch: Option<String>,
    /// 当前已检出的提交完整 SHA；未初始化为 None
    pub(crate) head_commit: Option<String>,
    /// 当前已检出的提交短 SHA（前 7 位），用于界面展示；未初始化为 None
    pub(crate) head_commit_short: Option<String>,
    /// 父仓库记录的 gitlink 提交 SHA（来自索引）；未记录为 None
    pub(crate) recorded_commit: Option<String>,
    /// 是否已初始化（工作区已克隆内容）
    pub(crate) initialized: bool,
    /// 指针是否改变：已初始化且当前 HEAD ≠ 记录值
    pub(crate) modified: bool,
    /// 子模块工作树是否有未提交改动
    pub(crate) dirty: bool,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct RecentRepositories {
    pub(crate) repos: Vec<RepositoryInfo>,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct BlameLine {
    pub(crate) line_number: usize,
    pub(crate) content: String,
    pub(crate) commit_id: String,
    pub(crate) author: String,
    pub(crate) author_time: i64,
    pub(crate) summary: String,
    pub(crate) is_uncommitted: bool,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct FileHistoryEntry {
    pub(crate) id: String,
    pub(crate) message: String,
    pub(crate) author: String,
    pub(crate) date: String,
    pub(crate) parents: Vec<String>,
    pub(crate) path: String,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct ComparedFile {
    pub(crate) path: String,
    pub(crate) old_path: Option<String>,
    pub(crate) status: String,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct BranchCompareResult {
    pub(crate) base_commit_id: String,
    pub(crate) target_commit_id: String,
    pub(crate) merge_base_commit_id: Option<String>,
    pub(crate) ahead: usize,
    pub(crate) behind: usize,
    pub(crate) commits: Vec<Commit>,
    pub(crate) files: Vec<ComparedFile>,
    pub(crate) has_more_commits: bool,
}
