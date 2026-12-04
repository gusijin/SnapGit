export type CommitRefType = 'branch' | 'remote' | 'tag'

export interface CommitRef {
  name: string
  type: CommitRefType
}

export interface Commit {
  id: string
  message: string
  author: string
  date: string
  // 父提交 id（合并提交有多个），用于绘制提交图谱
  parents?: string[]
  // 指向该提交的分支/标签标记
  refs?: CommitRef[]
}

export interface Branch {
  name: string
  is_current: boolean
  is_remote: boolean
  ahead: number
  behind: number
}

/** 本地 git 标签 */
export interface TagInfo {
  name: string
  /** 指向提交的短 SHA（7 位） */
  short_id: string
  /** 指向提交的完整 SHA */
  commit_id: string
  /** 是否为附注标签（轻量标签为 false） */
  annotated: boolean
  /** 附注标签消息（轻量标签为空串） */
  message: string
}

/** 远端 git 标签（git ls-remote --tags --refs 的结果） */
export interface RemoteTagInfo {
  name: string
  commit_id: string
  remote: string
}

export interface FileStatus {
  path: string
  /** XY 合并后的主状态，兼容旧逻辑；MM 会被压成 modified */
  status: string
  /** 索引（X 位）语义，空串表示没有暂存改动；未跟踪文件的 '?' 也是空串 */
  staged_status: string
  /** 工作区（Y 位）语义，空串表示工作区干净；冲突文件为 'conflict' */
  unstaged_status: string
}

// 首屏合并数据：一次 IPC 返回，单项失败为 null（前端按空值填充）
export interface InitialData {
  current_branch: string | null
  branches: Branch[] | null
  commits: Commit[] | null
  file_statuses: FileStatus[] | null
}

export interface RepositoryInfo {
  path: string
  name: string
  current_branch: string
}

export interface ScannedProject {
  path: string
  name: string
  vcs_type: string
  current_branch?: string
}

export interface FileTreeNode {
  name: string
  path: string
  is_dir: boolean
  children: FileTreeNode[]
}

export interface DiffSegment {
  text: string
  changed: boolean
}

export interface DiffLine {
  line_type: string
  content: string
  new_content: string
  old_line: number | null
  new_line: number | null
  old_segments: DiffSegment[]
  new_segments: DiffSegment[]
}

export interface FileDiff {
  old_content: string[]
  new_content: string[]
  lines: DiffLine[]
  /** 二进制文件（exe / 图片 / 压缩包等）：无文本 diff，前端展示「无法预览」提示 */
  is_binary: boolean
  /** 超大文本文件：行数超过阈值，Rust 端跳过了 LCS 计算，前端降级为「仅展示可编辑、无差异高亮」 */
  is_oversized: boolean
  /** 文件「实际」行尾符：工作区模式=工作区文件，提交模式=当前提交版本。取值 "CRLF" / "LF" / null */
  eol_actual?: string | null
  /** 文件「期望」行尾符：工作区模式=git 按 autocrlf/.gitattributes 期望的形态，提交模式=父版本。
   *  `eol_actual !== eol_expected` 即「内容字符一致、但 git 认为有差异」的根因（行尾规范化）。 */
  eol_expected?: string | null
}

/** 真实 Git unified-diff hunk；header 同时作为同一次快照内的稳定 ID。 */
export interface FileHunk {
  header: string
  old_start: number
  old_count: number
  new_start: number
  new_count: number
}

export interface FileHunkSnapshot {
  file_path: string
  staged: boolean
  fingerprint: string
  hunks: FileHunk[]
  is_binary: boolean
  is_untracked: boolean
  is_conflict: boolean
  is_oversized: boolean
}

export interface BlameLine {
  line_number: number
  content: string
  commit_id: string
  author: string
  author_time: number
  summary: string
  is_uncommitted: boolean
}

export interface FileHistoryEntry {
  id: string
  message: string
  author: string
  date: string
  parents: string[]
  path: string
}

export interface ComparedFile {
  path: string
  old_path: string | null
  status: string
}

export interface BranchCompareResult {
  base_commit_id: string
  target_commit_id: string
  merge_base_commit_id: string | null
  ahead: number
  behind: number
  commits: Commit[]
  files: ComparedFile[]
  has_more_commits: boolean
}

export type ResetMode = 'soft' | 'mixed' | 'hard'
export type OperationKind = 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'unmerged'

export interface OperationState {
  kind: OperationKind
  can_continue: boolean
  can_abort: boolean
  conflicts: string[]
}

export interface ConflictBlock {
  start_line: number
  separator_line: number
  end_line: number
  ours: string[]
  theirs: string[]
  base?: string[]
  marker_ours: string
  marker_theirs: string
  /** 畸形冲突文件专用：本块内「位置不对的标记行」行号（0-based，相对 working 文档）。
   *  例如 `>>>>>>> ` 出现在 `=======` 之前、或 ours 段里混入 `=======` —— 这些行既不属于
   *  ours 也不属于 theirs，渲染时单独标灰，避免被当成真实差异内容染色。
   *  标准冲突文件此字段为空数组。 */
  stray_marker_lines?: number[]
}

export interface ConflictFile {
  path: string
  ours_content: string[]
  theirs_content: string[]
  base_content?: string[]
  working_content: string[]
  blocks: ConflictBlock[]
}

export interface StashEntry {
  index: number
  branch: string
  message: string
  date: string
  stash_ref: string
}

export interface SubmoduleInfo {
  /** 子模块在父仓库中的相对路径 */
  path: string
  /** 展示名（path 最后一段） */
  name: string
  /** 远程地址（来自 .gitmodules） */
  url: string
  /** 跟踪分支（可空） */
  branch?: string | null
  /** 当前已检出的提交完整 SHA；未初始化为 null */
  head_commit?: string | null
  /** 当前已检出的提交短 SHA（前 7 位）；未初始化为 null */
  head_commit_short?: string | null
  /** 父仓库记录的 gitlink 提交 SHA；未记录为 null */
  recorded_commit?: string | null
  /** 是否已初始化 */
  initialized: boolean
  /** 指针是否改变：当前 HEAD ≠ 记录值 */
  modified: boolean
  /** 子模块工作树是否有未提交改动 */
  dirty: boolean
}
