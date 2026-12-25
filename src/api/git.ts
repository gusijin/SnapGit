import { invoke } from '@tauri-apps/api/core'
import type { Commit, Branch, FileStatus, InitialData, RepositoryInfo, ScannedProject, FileTreeNode, FileDiff, FileHunkSnapshot, OperationState, ResetMode, ConflictFile, StashEntry, SubmoduleInfo, TagInfo, RemoteTagInfo, BlameLine, FileHistoryEntry, BranchCompareResult } from '../types'

/**
 * 首屏合并请求：一次 IPC 并发取回当前分支 / 分支列表 / 提交日志 / 变更文件快扫。
 * 替代原来 4 个独立 invoke，避免冷启动时 IPC 通道建立开销被放大 4 倍。
 */
export async function getInitialData(repoPath: string): Promise<InitialData> {
  return await invoke('get_initial_data', { repoPath })
}

export async function openRepository(path: string): Promise<RepositoryInfo> {
  return await invoke('open_repository', { path })
}

/**
 * 把指定目录初始化为新 Git 仓库（默认主分支 main）。
 * 用于"打开普通文件夹"流程：openRepository 失败 + 错误为 NOT_A_REPO 前缀时调用。
 */
export async function initRepository(path: string): Promise<RepositoryInfo> {
  return await invoke('init_repository', { repoPath: path })
}

export async function loadRecentRepositories(): Promise<RepositoryInfo[]> {
  return await invoke('load_recent_repositories')
}

export async function saveRecentRepository(repoInfo: RepositoryInfo): Promise<void> {
  await invoke('save_recent_repository', { repoInfo })
}

export async function removeRecentRepository(path: string): Promise<void> {
  await invoke('remove_recent_repository', { path })
}

export async function getCommits(repoPath: string, limit: number = 50, skip: number = 0): Promise<Commit[]> {
  return await invoke('get_commits', { repoPath, limit, skip })
}

export async function getFileBlame(repoPath: string, filePath: string, revision?: string): Promise<BlameLine[]> {
  return await invoke('get_file_blame', { repoPath, filePath, revision: revision || null })
}

export async function getFileHistory(repoPath: string, filePath: string, limit = 100, skip = 0, revision?: string): Promise<FileHistoryEntry[]> {
  return await invoke('get_file_history', { repoPath, filePath, limit, skip, revision: revision || null })
}

export async function getFileHistoryDiff(repoPath: string, filePath: string, commitId: string): Promise<FileDiff> {
  return await invoke('get_file_history_diff', { repoPath, filePath, commitId })
}

export async function compareBranches(repoPath: string, baseRef: string, targetRef: string): Promise<BranchCompareResult> {
  return await invoke('compare_branches', { repoPath, baseRef, targetRef })
}

export async function getCompareFileDiff(repoPath: string, filePath: string, oldPath: string | null, baseRef: string, targetRef: string): Promise<FileDiff> {
  return await invoke('get_compare_file_diff', { repoPath, filePath, oldPath, baseRef, targetRef })
}

export async function getBranches(repoPath: string, full: boolean = false): Promise<Branch[]> {
  return await invoke('get_branches', { repoPath, full })
}

export async function getRemotes(repoPath: string): Promise<string[]> {
  return await invoke('get_remotes', { repoPath })
}

/// 添加远程仓库（git remote add <name> <url>）。
/// 用于「拉取无远程」对话框的「创建远程」按钮。
/// - `name`：远程简称（如 `origin`）
/// - `url`：远程仓库 URL（https/ssh/git 协议均可）
export async function addRemote(repoPath: string, name: string, url: string): Promise<void> {
  await invoke('add_remote', { repoPath, name, url })
}

export async function getUpstream(repoPath: string, branchName: string): Promise<{ remote: string; remote_branch: string } | null> {
  return await invoke('get_upstream', { repoPath, branchName })
}

/**
 * 工作区变更文件。
 * - cached=true 命中后端 800ms 状态缓存（自动刷新用）。
 * - fast=true 只做首屏快扫：不递归未跟踪目录（目录折叠成一条），且不读写状态缓存；
 *   前端随后会以 fast=false 再拉一次全量，保证未跟踪文件逐个可见。
 */
export async function getFileStatus(repoPath: string, cached: boolean = true, fast: boolean = false): Promise<FileStatus[]> {
  return await invoke('get_file_status', { repoPath, cached, fast })
}

export async function stageFile(repoPath: string, filePath: string): Promise<void> {
  await invoke('stage_file', { repoPath, filePath })
}

/** 批量暂存，返回被跳过的路径（工作区与索引都已无此内容，无需暂存） */
export async function stageFiles(repoPath: string, filePaths: string[]): Promise<string[]> {
  return await invoke('stage_files', { repoPath, filePaths })
}

export async function getFileHunks(repoPath: string, filePath: string, staged: boolean): Promise<FileHunkSnapshot> {
  return await invoke('get_file_hunks', { repoPath, filePath, staged })
}

export async function applyHunks(
  repoPath: string,
  filePath: string,
  staged: boolean,
  direction: 'stage' | 'unstage',
  headers: string[],
  expectedFingerprint: string,
): Promise<void> {
  await invoke('apply_hunks', { repoPath, filePath, staged, direction, headers, expectedFingerprint })
}

export async function discardFile(repoPath: string, filePath: string): Promise<void> {
  await invoke('discard_file', { repoPath, filePath })
}

export async function commitChanges(repoPath: string, message: string): Promise<string> {
  return await invoke('commit', { repoPath, message })
}

export async function amendCommit(repoPath: string, message?: string): Promise<string> {
  return await invoke('amend_commit', { repoPath, message })
}

export async function resetRepository(repoPath: string, target: string, mode: ResetMode): Promise<void> {
  await invoke('reset_repository', { repoPath, target, mode })
}

export async function cherryPickCommit(repoPath: string, commitId: string): Promise<OperationState> {
  return await invoke('cherry_pick_commit', { repoPath, commitId })
}

export async function revertCommit(repoPath: string, commitId: string): Promise<OperationState> {
  return await invoke('revert_commit', { repoPath, commitId })
}

export async function getOperationState(repoPath: string): Promise<OperationState> {
  return await invoke('get_operation_state', { repoPath })
}

export async function continueOperation(repoPath: string): Promise<OperationState> {
  return await invoke('continue_operation', { repoPath })
}

export async function abortOperation(repoPath: string): Promise<OperationState> {
  return await invoke('abort_operation', { repoPath })
}

export async function pushChanges(repoPath: string, remote: string, localBranch: string, remoteBranch: string): Promise<void> {
  await invoke('push', { repoPath, remote, localBranch, remoteBranch })
}

export async function getRemoteUrl(repoPath: string, remoteName: string): Promise<string> {
  return await invoke('get_remote_url', { repoPath, remoteName })
}

export async function saveCredentials(repoPath: string, remoteName: string, username: string, token: string): Promise<void> {
  await invoke('save_credentials', { repoPath, remoteName, username, token })
}

/**
 * 全局「登录 GitHub」：将 OAuth 设备流拿到的 access_token 存入 git 凭证库（github.com）。
 * 之后任意 github.com 的 HTTPS 远端 push/fetch 都会自动复用，无需每次授权。
 */
export async function saveGitHubToken(token: string): Promise<void> {
  await invoke('save_github_token', { token })
}

export async function checkoutBranch(repoPath: string, branchName: string, force?: boolean): Promise<void> {
  await invoke('checkout_branch', { repoPath, branchName, force: force ?? false })
}

// 从远程分支检出：在本地创建跟踪分支并切换（如本地已存在同名分支则直接切换）
export async function checkoutRemoteBranch(repoPath: string, remoteBranch: string, force?: boolean): Promise<void> {
  await invoke('checkout_remote_branch', { repoPath, remoteBranch, force: force ?? false })
}

export async function pullBranch(repoPath: string): Promise<void> {
  await invoke('pull_branch', { repoPath })
}

export async function pullWithStrategy(repoPath: string, strategy: 'merge' | 'rebase'): Promise<void> {
  await invoke('pull_with_strategy', { repoPath, strategy })
}

/** 后台静默 fetch 所有远端；返回是否实际执行（无远端时为 false）。 */
export async function fetchAllSilent(repoPath: string): Promise<boolean> {
  return await invoke('fetch_all_silent', { repoPath })
}

export async function createBranch(repoPath: string, branchName: string): Promise<void> {
  await invoke('create_branch', { repoPath, branchName })
}

export async function getCurrentBranch(repoPath: string): Promise<string> {
  return await invoke('get_current_branch', { repoPath })
}

export async function mergeBranch(repoPath: string, branchName: string): Promise<void> {
  await invoke('merge_branch', { repoPath, branchName })
}

export async function renameBranch(repoPath: string, oldName: string, newName: string): Promise<void> {
  await invoke('rename_branch', { repoPath, oldName, newName })
}

export async function deleteBranch(
  repoPath: string,
  branchName: string,
  deleteTracking: boolean,
  deleteRemote: boolean,
): Promise<void> {
  await invoke('delete_branch', { repoPath, branchName, deleteTracking, deleteRemote })
}

export async function deleteRemoteBranch(
  repoPath: string,
  remote: string,
  remoteBranch: string,
  deleteTracking: boolean,
): Promise<void> {
  await invoke('delete_remote_branch', { repoPath, remote, remoteBranch, deleteTracking })
}

export interface RemoteDeleteCheck {
  can_delete: boolean
  reason: string | null
}

/**
 * 检测远程分支是否可被当前用户删除（dry-run + 协议快速检查）。
 * 用于删除弹窗打开时让"从远程删除"复选框在不可删时变灰、不可勾选。
 */
export async function checkRemoteBranchDeletable(
  repoPath: string,
  remote: string,
  remoteBranch: string,
): Promise<RemoteDeleteCheck> {
  return await invoke<RemoteDeleteCheck>('check_remote_branch_deletable', {
    repoPath,
    remote,
    remoteBranch,
  })
}

export async function openFolderDialog(): Promise<string | null> {
  const result = await invoke<string | null>('open_folder_dialog')
  return result
}

export async function openFileDialog(): Promise<string | null> {
  const result = await invoke<string | null>('open_file_dialog')
  return result
}

export async function openInTerminal(repoPath: string): Promise<void> {
  await invoke('open_in_terminal', { repoPath })
}

/** 在系统文件管理器中打开仓库目录。 */
export async function openInFileManager(repoPath: string): Promise<void> {
  await invoke('open_in_file_manager', { repoPath })
}

export async function setSshKeyPath(repoPath: string, keyPath: string): Promise<string> {
  return await invoke('set_ssh_key_path', { repoPath, keyPath })
}

export async function setUserIdentity(repoPath: string, name: string, email: string): Promise<void> {
  await invoke('set_user_identity', { repoPath, name, email })
}

export async function scanProjects(): Promise<ScannedProject[]> {
  return await invoke('scan_projects')
}

export async function getFileTree(repoPath: string): Promise<FileTreeNode[]> {
  return await invoke('get_file_tree', { repoPath })
}

/**
 * @param staged true = 暂存区视角（HEAD vs index），与 commitId 互斥。
 */
export async function getFileDiff(repoPath: string, filePath: string, commitId?: string, staged?: boolean): Promise<FileDiff> {
  return await invoke('get_file_diff', { repoPath, filePath, commitId: commitId ?? null, staged: staged ?? false })
}

/** 取消暂存（保留工作区内容），返回被跳过的路径 */
export async function unstageFiles(repoPath: string, filePaths: string[]): Promise<string[]> {
  return await invoke('unstage_files', { repoPath, filePaths })
}

export async function getCommitFiles(repoPath: string, commitId: string): Promise<FileStatus[]> {
  return await invoke('get_commit_files', { repoPath, commitId })
}

export async function getConflictFile(repoPath: string, filePath: string): Promise<ConflictFile> {
  return await invoke('get_conflict_file', { repoPath, filePath })
}

export async function readWorkingFile(repoPath: string, filePath: string): Promise<string> {
  return await invoke('read_working_file', { repoPath, filePath })
}

export async function writeFileContent(repoPath: string, filePath: string, content: string): Promise<void> {
  await invoke('write_file_content', { repoPath, filePath, content })
}

// 完成合并：冲突全部解决并暂存后，提交合并结果（使用 git 生成的默认合并信息）。
export async function finishMerge(repoPath: string): Promise<void> {
  await invoke('finish_merge', { repoPath })
}

// 继续变基：冲突解决并暂存后，继续 rebase 流程（非交互）。
export async function continueRebase(repoPath: string): Promise<void> {
  await invoke('continue_rebase', { repoPath })
}

// 中止合并：回退到拉取前状态（git merge --abort）。
export async function abortMerge(repoPath: string): Promise<void> {
  await invoke('abort_merge', { repoPath })
}

// 中止变基：回退到拉取前状态（git rebase --abort）。
export async function abortRebase(repoPath: string): Promise<void> {
  await invoke('abort_rebase', { repoPath })
}

// 在独立新窗口中打开文件编辑/冲突解决器。
// filesList + currentIndex 让编辑窗口在多个修改文件间支持「上一个 / 下一个」跳转，
// 单文件场景可省略（按钮自动 disabled）。
export async function openEditWindow(
  repoPath: string,
  filePath: string,
  mode: 'conflict' | 'diff',
  filesList?: string[],
  currentIndex?: number,
): Promise<void> {
  await invoke('open_edit_window', {
    repoPath,
    filePath,
    mode,
    filesList: filesList ?? null,
    currentIndex: currentIndex ?? null,
  })
}

// 关闭编辑窗口（会同时通知主窗口刷新数据）
export async function closeEditWindow(): Promise<void> {
  await invoke('close_edit_window')
}

// 独立编辑窗口启动后，主动从 Rust 端取回打开时传入的参数。
// 比 initialization_script 更稳，能避开 dev 模式下 script 注入失效的问题。
// 传入显式 label 可绕过 Tauri Window 参数自动解析的潜在问题。
export async function getEditArgs(label?: string): Promise<{ repoPath: string; filePath: string; mode: 'conflict' | 'diff' }> {
  return await invoke('get_edit_args', { label: label ?? null })
}

// ===== 储藏（Stash）=====

export async function stashCreate(
  repoPath: string,
  message: string,
  includeUntracked: boolean = true,
  keepIndex: boolean = false,
): Promise<void> {
  await invoke('stash_create', {
    repoPath,
    message,
    includeUntracked,
    keepIndex,
  })
}

export async function stashList(repoPath: string): Promise<StashEntry[]> {
  return await invoke('stash_list', { repoPath })
}

export async function stashApply(repoPath: string, stashRef: string, keepIndex: boolean = false): Promise<void> {
  await invoke('stash_apply', { repoPath, stashRef, keepIndex })
}

export async function stashDrop(repoPath: string, stashRef: string): Promise<void> {
  await invoke('stash_drop', { repoPath, stashRef })
}

export async function stashPop(repoPath: string, stashRef: string): Promise<void> {
  await invoke('stash_pop', { repoPath, stashRef })
}

export async function stashRename(repoPath: string, stashRef: string, message: string): Promise<void> {
  await invoke('stash_rename', { repoPath, stashRef, message })
}

// ===== 子模块（submodule）管理 =====

/** 列出父仓库中的所有子模块及其状态（已初始化 / 指针改变 / 工作树改动）。 */
export async function listSubmodules(repoPath: string): Promise<SubmoduleInfo[]> {
  return await invoke<SubmoduleInfo[]>('list_submodules', { repoPath })
}

/** 添加子模块：git submodule add <url> [path]。path 为空时由 git 决定目录名。 */
export async function addSubmodule(repoPath: string, url: string, path: string): Promise<void> {
  await invoke('add_submodule', { repoPath, url, path })
}

/** 更新全部子模块：git submodule update --init [--recursive] [--remote]。 */
export async function updateSubmodules(repoPath: string, recursive = false, remote = false): Promise<void> {
  await invoke('update_submodules', { repoPath, recursive, remote })
}

/** 更新单个子模块：git submodule update --init [--remote] <path>。 */
export async function updateSubmodule(repoPath: string, path: string, remote = false): Promise<void> {
  await invoke('update_submodule', { repoPath, path, remote })
}

/** 同步子模块：git submodule sync [--recursive] [<path>]。path 为空表示全部。 */
export async function syncSubmodules(repoPath: string, recursive = false, path?: string): Promise<void> {
  await invoke('sync_submodules', { repoPath, recursive, path: path ?? null })
}

/** 移除子模块：deinit + git rm，并清理 .git/modules 数据。 */
export async function removeSubmodule(repoPath: string, path: string): Promise<void> {
  await invoke('remove_submodule', { repoPath, path })
}

// ===== 标签（tag）管理 =====

/** 列出本地标签（只读引用库，不联网）。 */
export async function listTags(repoPath: string): Promise<TagInfo[]> {
  return await invoke<TagInfo[]>('list_tags', { repoPath })
}

/** 列出远端标签（git ls-remote，按需调用，可能受网络/认证影响）。 */
export async function listRemoteTags(repoPath: string, remote: string): Promise<RemoteTagInfo[]> {
  return await invoke<RemoteTagInfo[]>('list_remote_tags', { repoPath, remote })
}

/** 创建标签：message 为空 = 轻量标签，非空 = 附注标签；target 为空 = 当前 HEAD。 */
export async function createTag(repoPath: string, tagName: string, message: string, target: string): Promise<void> {
  await invoke('create_tag', { repoPath, tagName, message, target })
}

/** 删除本地标签。 */
export async function deleteTag(repoPath: string, tagName: string): Promise<void> {
  await invoke('delete_tag', { repoPath, tagName })
}

/** 推送标签到远端；deleteRemote=true 时从远端删除该标签。 */
export async function pushTag(repoPath: string, remote: string, tagName: string, deleteRemote: boolean): Promise<void> {
  await invoke('push_tag', { repoPath, remote, tagName, delete: deleteRemote })
}

/** 从远端拉取标签到本地（git fetch --tags <remote>）。 */
export async function fetchTags(repoPath: string, remote: string): Promise<void> {
  await invoke('fetch_tags', { repoPath, remote })
}

/** 检出标签（进入游离 HEAD）。 */
export async function checkoutTag(repoPath: string, tagName: string): Promise<void> {
  await invoke('checkout_tag', { repoPath, tagName })
}

// ===== 克隆仓库 =====

export interface CloneRepositoryOptions {
  url: string
  /** 最终目标目录（不存在则 git 自动创建；已存在则必须为空） */
  targetDir: string
  /** 指定检出分支；留空使用远程默认分支 */
  branch?: string
  /** 同时初始化子模块（--recurse-submodules） */
  includeSubmodules?: boolean
  /** 同时获取所有标签（--tags） */
  fetchTags?: boolean
}

export async function cloneRepository(opts: CloneRepositoryOptions): Promise<string> {
  return await invoke('clone_repository', {
    url: opts.url,
    targetDir: opts.targetDir,
    branch: opts.branch ?? '',
    includeSubmodules: opts.includeSubmodules ?? false,
    fetchTags: opts.fetchTags ?? false,
  })
}

// ===== 读取仓库配置（远程 / SSH / 凭证 等） =====

export interface RemoteConfig {
  name: string
  fetch_url: string
  push_url: string
}

export interface SshKeyInfo {
  path: string
  exists: boolean
}

export interface RepoConfig {
  remotes: RemoteConfig[]
  user_name: string | null
  user_email: string | null
  credential_helper: string | null
  core_ssh_command: string | null
  ssh_keys: SshKeyInfo[]
  git_ssh_command_env: string | null
  ssh_auth_sock_env: string | null
  local_config: Record<string, string>
}

export async function getRepoConfig(repoPath: string): Promise<RepoConfig> {
  return await invoke('get_repo_config', { repoPath })
}
