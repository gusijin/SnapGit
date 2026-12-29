import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { listen } from '@tauri-apps/api/event'
import { useI18n } from 'vue-i18n'
import {
  getCommits, getBranches, getFileStatus, getInitialData, stageFiles, unstageFiles, discardFile, commitChanges,
  checkoutBranch, pullBranch, pullWithStrategy, fetchAllSilent, openRepository, initRepository, saveRecentRepository, openFolderDialog,
  scanProjects, getFileTree, getFileDiff, getFileHunks, applyHunks, getCommitFiles,
  createBranch, getCurrentBranch, mergeBranch, renameBranch, checkoutRemoteBranch, checkoutTag,
  getUpstream, getRemotes, getRemoteUrl, pushChanges, deleteBranch, deleteRemoteBranch,
  stashCreate, stashList, stashApply, stashDrop, stashPop, stashRename, openEditWindow,
  amendCommit, resetRepository, cherryPickCommit, revertCommit,
  getOperationState, continueOperation, abortOperation,
} from '../api/git'
import { classifyPushError, cleanGitError } from '../pushError'
import type { Commit, Branch, FileStatus, ScannedProject, FileTreeNode, FileDiff, FileHunkSnapshot, StashEntry, OperationState, ResetMode } from '../types'
import {
  NOISE_DIR_RE, sanitizePath, sanitizeProjects, fileNameOf, firstCommitFilePath,
  isNothingToCommit, isGitInternalPath, isNoiseDir, isSameDiff, isValidDiff,
} from './repositoryUtils'
import { useTheme } from '../stores/theme'
import { setLocale } from '../i18n'
import { matchShortcut } from '../utils/menuShortcuts'
import { buildMenuState } from '../utils/menuState'
import {
  useLayout, flushLayout,
  LEFT_PANEL_MIN, LEFT_PANEL_MAX,
  BRANCH_PANEL_MIN_FLEX, BRANCH_PANEL_MAX_FLEX, CENTER_MIN_FLEX,
} from '../stores/layout'
import BranchPanel from '../components/BranchPanel.vue'
import SubmodulePanel from '../components/SubmodulePanel.vue'

export function useRepository() {
const { theme, toggleTheme } = useTheme()
const { t, locale } = useI18n()
const LAST_REPO_KEY = 'snapgit-last-repo'
const FIRST_LAUNCH_KEY = 'snapgit-first-launch'
const SCANNED_PROJECTS_KEY = 'snapgit-scanned-projects'
// 「视图 → 子模块」显隐偏好：默认隐藏，用户在视图菜单切换后写入，重启保留
const SUBMODULE_PANEL_KEY = 'snapgit-show-submodules'
// 「视图 → 标签」显隐偏好：与子模块面板一致，默认隐藏，切换后写入，重启保留
const TAGS_PANEL_KEY = 'snapgit-show-tags'
// 后台同步：打开仓库后执行一次，之后每 5 分钟静默 fetch 所有远端。
const AUTO_FETCH_INTERVAL_MS = 5 * 60 * 1000

// 判断操作系统：macOS 使用原生菜单栏，隐藏窗口内菜单栏
// 优先使用 navigator.platform（更可靠），userAgent 作为后备
const isMacOS = /mac/i.test(navigator.platform) || /mac|darwin/i.test(navigator.userAgent)

// 「关于」对话框：Windows 由 MenuBar 的 emit 打开，macOS 由原生菜单 menu-action('about') 打开，
// 两端共用 Repository.vue 里挂载的 AboutDialog（macOS 不渲染 MenuBar）。
const showAbout = ref(false)

// ===== 状态 =====
const repoPath = ref<string>('')
const currentBranch = ref<string>('')
const commits = ref<Commit[]>([])
// 提交日志分页：滚动到底自动加载更早的历史
const loadingMoreCommits = ref(false)
const noMoreCommits = ref(false)
const branches = ref<Branch[]>([])
// 分支列表是否已加载完成：用于区分「加载中」与「真的游离 HEAD」，避免首屏误报
const branchListReady = ref(false)
const fileStatuses = ref<FileStatus[]>([])
// 变更文件扫描中：分阶段加载把 git status 推到分支/提交日志之后，
// 期间文件列表面板显示「正在扫描变更文件…」而非误报「工作区干净」
const fileStatusLoading = ref(false)
const stashes = ref<StashEntry[]>([])

// 工作区状态弹窗所需数据
const upstreamBranch = ref<string | null>(null)
const remoteUrl = ref<string | null>(null)
const lastPullTime = ref<number | null>(null)

// 扫描状态
const scannedProjects = ref<ScannedProject[]>([])
const isScanning = ref(false)

// 文件树缓存
const fileTrees = ref<Record<string, FileTreeNode[]>>({})
const loadingFileTree = ref<string | null>(null)
// 仓库面板"切换中"指示：切换仓库超过 1 秒时，项目图标换成转圈，切换完成后恢复
const switchingPath = ref<string | null>(null)
const switchingShown = ref(false)
let switchTimer: ReturnType<typeof setTimeout> | null = null

// 差异
const selectedFiles = ref<string[]>([])
const selectedFileDiff = ref<FileDiff | null>(null)
const selectedFileHunks = ref<FileHunkSnapshot | null>(null)
const isApplyingHunks = ref(false)
const primarySelectedFile = computed(() => selectedFiles.value[0] || null)

// ===== 工作区文件自动刷新（fs watch） =====
// 监听仓库目录变化：外部修改/删除文件时自动刷新"修改的文件"面板
let unwatchFs: (() => void) | null = null
let fsRefreshTimer: ReturnType<typeof setTimeout> | null = null
let autoRefreshInFlight = false // 单飞标记：同一时刻只允许一次自动刷新在执行
let autoRefreshPending = false // 刷新执行期间的新触发合并为一次补跑
// 首屏就绪门闩：loadRepoData 的「分支+提交日志」关键路径完成前，抑制一切
// 自动刷新（窗口 focus 兜底 / fs 事件防抖），并推迟子模块面板挂载
//（list_submodules 会跑多个 git 子进程 + 逐子模块 status 扫描，很重），
// 避免与首屏抢 IO。首屏完成后阶段 3 本来就会扫一次 getFileStatus，抑制期间的变化不会丢。
const firstScreenReady = ref(false)
let diffRequestSeq = 0 // 防止旧的 diff 异步请求覆盖新结果
const diffLoading = ref(false) // 差异面板加载状态（大文件 diff 计算耗时）
let diffLoadingTimer: ReturnType<typeof setTimeout> | null = null
const diffAutoScroll = ref(true) // 用户主动切换文件时 true（滚动到变更行），自动刷新时 false（保持位置）

// 延迟显示加载状态：仅当 diff 计算超过 1 秒仍未完成时才展示，避免快速加载时 loading 闪烁
function startDiffLoading() {
  if (diffLoadingTimer) clearTimeout(diffLoadingTimer)
  diffLoadingTimer = setTimeout(() => {
    diffLoadingTimer = null
    diffLoading.value = true
  }, 1000)
}
function stopDiffLoading() {
  if (diffLoadingTimer) {
    clearTimeout(diffLoadingTimer)
    diffLoadingTimer = null
  }
  diffLoading.value = false
}

// 提交文件查看模式
const fileViewMode = ref<'working-tree' | 'commit'>('working-tree')
// 当前差异来自暂存区（HEAD vs index）还是工作区（index vs 文件），
// 由用户点击的是文件列表的「已暂存」还是「未暂存」分组决定。
const selectedFileStaged = ref(false)
const mainView = ref<'worktree' | 'log'>('worktree')
const currentCommitId = ref<string>('')
const commitFiles = ref<FileStatus[]>([])
// 文件详情页签与分支比较都是独立视图状态，不污染工作区/提交历史选择。
const detailRequest = ref<{ tab: 'diff' | 'blame' | 'history'; seq: number }>({ tab: 'diff', seq: 0 })
const branchComparison = ref<{ base: string; target: string } | null>(null)
const displayedFiles = computed(() =>
  fileViewMode.value === 'commit' ? commitFiles.value : fileStatuses.value
)

// 工作区状态弹窗：工作树变更计数（与 FileList 的状态分类保持一致）
const workingTreeCounts = computed(() => {
  const counts = { modified: 0, untracked: 0, conflict: 0 }
  for (const f of fileStatuses.value) {
    if (f.status === 'conflict' || f.status === 'unmerged') counts.conflict++
    else if (f.status === 'untracked' || f.status === 'new') counts.untracked++
    else if (f.status !== 'clean') counts.modified++
  }
  return counts
})

// 仓库名（取路径最后一段）
const repoName = computed(() => {
  const p = repoPath.value
  if (!p) return ''
  const norm = p.replace(/[\\/]+$/, '')
  return norm.split(/[\\/]/).pop() || norm
})

// 面板尺寸：从持久化 store 读取（首次启动用默认值，之后恢复上次拖拽的位置）
const {
  leftPanelWidth, branchPanelFlex, fileListFlex, diffAreaFlex, logAreaFlex,
  logPaneFlex, logDetailFlex, leftPanelCollapsed,
} = useLayout()
const isResizingBranchPanel = ref(false)
const REPO_LIST_FLEX = 1
const isResizingCenter = ref(false)
const isResizingLeftPanel = ref(false)
const isResizingLogView = ref(false)
const isResizingLogDetail = ref(false)
// 提交日志面板折叠状态：工作区视图（底部纵向）收成标题栏高度、历史视图（左侧）收成竖向窄条，
// 分别让出纵向 / 横向空间。两处 LogView 共用同一状态，切换视图时折叠偏好保持一致。
const logCollapsed = ref(false)

// 对话框
const showCommitDialog = ref(false)
const commitMessage = ref('')
const committingFiles = ref<string[]>([])
const isCommitting = ref(false)
const amendLastCommit = ref(false)
const showDeleteDialog = ref(false)
const projectToDelete = ref<ScannedProject | null>(null)

// 精细提交控制
const showResetDialog = ref(false)
const resetTarget = ref('')
const resetMode = ref<ResetMode>('mixed')
const isResetting = ref(false)
const operationState = ref<OperationState>({ kind: 'none', can_continue: false, can_abort: false, conflicts: [] })
const isContinuingOperation = ref(false)
const showStashRenameDialog = ref(false)
const stashRenameTarget = ref<StashEntry | null>(null)
const stashRenameMessage = ref('')
const isRenamingStash = ref(false)

// 文件编辑：改为在独立新窗口中打开（Rust 端 open_edit_window 创建 WebviewWindow）

// 分支切换错误对话框
const checkoutError = ref<string | null>(null)
const checkoutTargetBranch = ref('')
const checkoutTargetIsRemote = ref(false)

// ===== 分支面板拖动调整大小（仅分支可拖；子模块 / 标签保持内容自适应） =====
let resizeStartY = 0
let resizeStartFlex = 0
let leftPanelHeight = 0

function startResizeBranchPanel(e: MouseEvent) {
  if (e.button !== 0) return
  e.preventDefault()
  isResizingBranchPanel.value = true
  resizeStartY = e.clientY
  resizeStartFlex = branchPanelFlex.value

  const leftPanel = document.querySelector('.left-panel') as HTMLElement
  if (leftPanel) {
    leftPanelHeight = leftPanel.clientHeight
  }

  document.addEventListener('mousemove', onResizeBranchPanelMove)
  document.addEventListener('mouseup', stopResizeBranchPanel)
  document.body.style.cursor = 'ns-resize'
  document.body.style.userSelect = 'none'
  document.body.style.webkitUserSelect = 'none'
}

function onResizeBranchPanelMove(e: MouseEvent) {
  if (!isResizingBranchPanel.value) return
  const deltaY = resizeStartY - e.clientY
  const totalFlex = REPO_LIST_FLEX + resizeStartFlex
  const startBranchHeight = leftPanelHeight * (resizeStartFlex / totalFlex)
  const newBranchHeight = startBranchHeight + deltaY
  const newFlex = newBranchHeight / (leftPanelHeight - newBranchHeight)
  branchPanelFlex.value = Math.min(BRANCH_PANEL_MAX_FLEX, Math.max(BRANCH_PANEL_MIN_FLEX, newFlex))
}

function stopResizeBranchPanel() {
  isResizingBranchPanel.value = false
  flushLayout()
  document.removeEventListener('mousemove', onResizeBranchPanelMove)
  document.removeEventListener('mouseup', stopResizeBranchPanel)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.body.style.webkitUserSelect = ''
}

// ===== 中间面板拖动调整大小 =====
let centerStartY = 0
let centerStartFlex1 = 0
let centerStartFlex2 = 0
let centerStartTotalFlex = 0
let centerPanelHeight = 0
let centerResizeTarget: 'file-diff' | 'diff-log' = 'file-diff'

function startResizeCenter(e: MouseEvent, target: 'file-diff' | 'diff-log') {
  if (e.button !== 0) return
  e.preventDefault()
  isResizingCenter.value = true
  centerResizeTarget = target
  centerStartY = e.clientY

  const centerPanel = document.querySelector('.center-panel') as HTMLElement
  if (centerPanel) {
    centerPanelHeight = centerPanel.clientHeight
  }

  centerStartTotalFlex = fileListFlex.value + diffAreaFlex.value + logAreaFlex.value

  if (target === 'file-diff') {
    centerStartFlex1 = fileListFlex.value
    centerStartFlex2 = diffAreaFlex.value
  } else {
    centerStartFlex1 = diffAreaFlex.value
    centerStartFlex2 = logAreaFlex.value
  }

  document.addEventListener('mousemove', onResizeCenterMove)
  document.addEventListener('mouseup', stopResizeCenter)
  document.body.style.cursor = 'ns-resize'
  document.body.style.userSelect = 'none'
  document.body.style.webkitUserSelect = 'none'
}

function onResizeCenterMove(e: MouseEvent) {
  if (!isResizingCenter.value) return
  const deltaY = e.clientY - centerStartY
  const flexDelta = deltaY * centerStartTotalFlex / centerPanelHeight

  let newFlex1 = centerStartFlex1 + flexDelta
  let newFlex2 = centerStartFlex2 - flexDelta

  if (newFlex1 < CENTER_MIN_FLEX) {
    newFlex1 = CENTER_MIN_FLEX
    newFlex2 = centerStartFlex1 + centerStartFlex2 - CENTER_MIN_FLEX
  }
  if (newFlex2 < CENTER_MIN_FLEX) {
    newFlex2 = CENTER_MIN_FLEX
    newFlex1 = centerStartFlex1 + centerStartFlex2 - CENTER_MIN_FLEX
  }

  if (centerResizeTarget === 'file-diff') {
    fileListFlex.value = newFlex1
    diffAreaFlex.value = newFlex2
  } else {
    diffAreaFlex.value = newFlex1
    logAreaFlex.value = newFlex2
  }
}

function stopResizeCenter() {
  isResizingCenter.value = false
  flushLayout()
  document.removeEventListener('mousemove', onResizeCenterMove)
  document.removeEventListener('mouseup', stopResizeCenter)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.body.style.webkitUserSelect = ''
}

// ===== 左侧面板（仓库面板）左右拖拽 =====
let leftResizeStartX = 0
let leftResizeStartWidth = 0

function startResizeLeftPanel(e: MouseEvent) {
  if (e.button !== 0) return
  e.preventDefault()
  isResizingLeftPanel.value = true
  leftResizeStartX = e.clientX
  leftResizeStartWidth = leftPanelWidth.value
  document.addEventListener('mousemove', onResizeLeftPanelMove)
  document.addEventListener('mouseup', stopResizeLeftPanel)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  document.body.style.webkitUserSelect = 'none'
}

function onResizeLeftPanelMove(e: MouseEvent) {
  if (!isResizingLeftPanel.value) return
  const deltaX = e.clientX - leftResizeStartX
  const newWidth = leftResizeStartWidth + deltaX
  leftPanelWidth.value = Math.min(LEFT_PANEL_MAX, Math.max(LEFT_PANEL_MIN, newWidth))
}

function stopResizeLeftPanel() {
  isResizingLeftPanel.value = false
  flushLayout()
  document.removeEventListener('mousemove', onResizeLeftPanelMove)
  document.removeEventListener('mouseup', stopResizeLeftPanel)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.body.style.webkitUserSelect = ''
}

// ===== 历史视图：提交日志面板 ↔ 提交文件面板 左右拖拽 =====
let logViewStartX = 0
let logViewStartFlex1 = 0
let logViewStartFlex2 = 0
let logViewStartTotalFlex = 0
let logViewLayoutWidth = 0

function startResizeLogView(e: MouseEvent) {
  if (e.button !== 0) return
  e.preventDefault()
  isResizingLogView.value = true
  logViewStartX = e.clientX

  const layout = document.querySelector('.log-view-layout') as HTMLElement
  if (layout) {
    logViewLayoutWidth = layout.clientWidth
  }

  logViewStartTotalFlex = logPaneFlex.value + logDetailFlex.value
  logViewStartFlex1 = logPaneFlex.value
  logViewStartFlex2 = logDetailFlex.value

  document.addEventListener('mousemove', onResizeLogViewMove)
  document.addEventListener('mouseup', stopResizeLogView)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  document.body.style.webkitUserSelect = 'none'
}

function onResizeLogViewMove(e: MouseEvent) {
  if (!isResizingLogView.value) return
  const deltaX = e.clientX - logViewStartX
  const flexDelta = deltaX * logViewStartTotalFlex / logViewLayoutWidth

  let newFlex1 = logViewStartFlex1 + flexDelta
  let newFlex2 = logViewStartFlex2 - flexDelta

  // 约束最小 flex，防止某一侧被压没（与中央三块共用 CENTER_MIN_FLEX 下界）
  if (newFlex1 < CENTER_MIN_FLEX) {
    newFlex1 = CENTER_MIN_FLEX
    newFlex2 = logViewStartFlex1 + logViewStartFlex2 - CENTER_MIN_FLEX
  }
  if (newFlex2 < CENTER_MIN_FLEX) {
    newFlex2 = CENTER_MIN_FLEX
    newFlex1 = logViewStartFlex1 + logViewStartFlex2 - CENTER_MIN_FLEX
  }

  logPaneFlex.value = newFlex1
  logDetailFlex.value = newFlex2
}

function stopResizeLogView() {
  isResizingLogView.value = false
  flushLayout()
  document.removeEventListener('mousemove', onResizeLogViewMove)
  document.removeEventListener('mouseup', stopResizeLogView)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.body.style.webkitUserSelect = ''
}

// ===== 历史视图：提交文件面板 ↔ 查看差异面板 上下拖拽 =====
// 说明：历史视图右侧为「文件列表 + 差异」两块，与工作视图的 file-diff 共用 fileListFlex / diffAreaFlex，
// 因此这里直接调整这对 flex，行为与工作视图文件↔差异拖拽完全统一；范围以 .commit-detail-area 实际高度为准。
let logDetailStartY = 0
let logDetailStartFlex1 = 0
let logDetailStartFlex2 = 0
let logDetailStartTotalFlex = 0
let logDetailAreaHeight = 0

function startResizeLogDetail(e: MouseEvent) {
  if (e.button !== 0) return
  e.preventDefault()
  isResizingLogDetail.value = true
  logDetailStartY = e.clientY

  const area = document.querySelector('.commit-detail-area') as HTMLElement
  if (area) {
    logDetailAreaHeight = area.clientHeight
  }

  logDetailStartTotalFlex = fileListFlex.value + diffAreaFlex.value
  logDetailStartFlex1 = fileListFlex.value
  logDetailStartFlex2 = diffAreaFlex.value

  document.addEventListener('mousemove', onResizeLogDetailMove)
  document.addEventListener('mouseup', stopResizeLogDetail)
  document.body.style.cursor = 'ns-resize'
  document.body.style.userSelect = 'none'
  document.body.style.webkitUserSelect = 'none'
}

function onResizeLogDetailMove(e: MouseEvent) {
  if (!isResizingLogDetail.value) return
  const deltaY = e.clientY - logDetailStartY
  const flexDelta = deltaY * logDetailStartTotalFlex / logDetailAreaHeight

  let newFlex1 = logDetailStartFlex1 + flexDelta
  let newFlex2 = logDetailStartFlex2 - flexDelta

  if (newFlex1 < CENTER_MIN_FLEX) {
    newFlex1 = CENTER_MIN_FLEX
    newFlex2 = logDetailStartFlex1 + logDetailStartFlex2 - CENTER_MIN_FLEX
  }
  if (newFlex2 < CENTER_MIN_FLEX) {
    newFlex2 = CENTER_MIN_FLEX
    newFlex1 = logDetailStartFlex1 + logDetailStartFlex2 - CENTER_MIN_FLEX
  }

  fileListFlex.value = newFlex1
  diffAreaFlex.value = newFlex2
}

function stopResizeLogDetail() {
  isResizingLogDetail.value = false
  flushLayout()
  document.removeEventListener('mousemove', onResizeLogDetailMove)
  document.removeEventListener('mouseup', stopResizeLogDetail)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.body.style.webkitUserSelect = ''
}

// ===== 主界面逻辑 =====

// 切换仓库指示：开始计时，超过 1 秒仍未完成则显示"切换中"图标
function startSwitchIndicator(path: string) {
  switchingPath.value = path
  switchingShown.value = false
  if (switchTimer) clearTimeout(switchTimer)
  switchTimer = setTimeout(() => {
    if (switchingPath.value === path) switchingShown.value = true
  }, 1000)
}

// 切换完成（成功或失败）恢复图标
function stopSwitchIndicator() {
  if (switchTimer) {
    clearTimeout(switchTimer)
    switchTimer = null
  }
  switchingPath.value = null
  switchingShown.value = false
}

async function openScannedProject(project: ScannedProject) {
  startSwitchIndicator(project.path)
  try {
    stopFileWatcher()
    const info = await openRepository(project.path)
    await saveRecentRepository(info)
    repoPath.value = project.path
    selectedFiles.value = []
    selectedFileDiff.value = null
    fileViewMode.value = 'working-tree'
    currentCommitId.value = ''
    commitFiles.value = []
    diffRequestSeq++
    stopDiffLoading()
    localStorage.setItem(LAST_REPO_KEY, project.path)
    await loadRepoData()
  } catch (e) {
    console.error('Open repo error:', e)
  } finally {
    // 切换完成（成功或失败）恢复项目图标
    stopSwitchIndicator()
  }
}

/**
 * 在子模块面板里点「打开」：把当前仓库切换到子模块目录（复用切库流程）。
 * 子模块本身也是独立 Git 仓库，打开后它的嵌套子模块也会在面板里列出。
 */
async function openSubmodule(absPath: string) {
  startSwitchIndicator(absPath)
  try {
    stopFileWatcher()
    const info = await openRepository(absPath)
    await applyRepoInfo(absPath, info)
  } catch (e) {
    console.error('Open submodule error:', e)
  } finally {
    stopSwitchIndicator()
  }
}

// 子模块增删/更新后，父仓库工作树会变化（.gitmodules / gitlink），刷新变更文件列表
async function onSubmoduleChanged() {
  if (!repoPath.value) return
  try {
    const statuses = await getFileStatus(repoPath.value, false)
    fileStatuses.value = statuses
  } catch {
    // 忽略：子模块列表面板自己也会刷新
  }
}

let unlistenScanFound: (() => void) | null = null

async function autoScanProjects(openFirst = false) {
  isScanning.value = true
  let openedFirst = false
  const discovered: ScannedProject[] = []
  try {
    // 必须先注册监听再 invoke：否则后端事件早于监听到达，首个仓库就丢了。
    unlistenScanFound = await listen<ScannedProject>('scan-project-found', (event) => {
      const project = sanitizeProjects([event.payload])[0]
      if (!project || discovered.some(p => p.path === project.path)) return
      discovered.push(project)
      // 增量更新列表：扫描过程中用户就能点任意已发现的仓库
      if (!scannedProjects.value.some(p => p.path === project.path)) {
        scannedProjects.value.push(project)
      }
      // 首次启动：扫到第一个就立刻打开，不必等全盘扫完
      // 严格 === true：模板里「重新扫描」按钮是 @click="autoScanProjects"，
      // Vue 会把 MouseEvent 当首个参数传入，不能把它误判成 openFirst。
      if (openFirst === true && !openedFirst && project.vcs_type === 'git') {
        openedFirst = true
        perfMark(`扫到首个仓库，立即打开：${project.name}`)
        openScannedProject(project).catch(e => console.error('[SnapGit] 打开首个仓库失败:', e))
      }
    })
    const projects = sanitizeProjects(await scanProjects())
    // 合并事件增量与最终列表（重叠扫描根会让两者顺序不同），去重后按名称排序
    const merged = [...projects]
    const seen = new Set(merged.map(p => p.path))
    for (const p of discovered) {
      if (!seen.has(p.path)) { merged.push(p); seen.add(p.path) }
    }
    merged.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    scannedProjects.value = merged
    // 保存扫描结果（写入缓存，下次启动直接秒开、不再扫盘）
    localStorage.setItem(SCANNED_PROJECTS_KEY, JSON.stringify(merged))
    console.log('[SnapGit] 仓库扫描完成，已缓存', merged.length, '个仓库')
  } catch (e) {
    // 扫描失败也把已发现的仓库写入缓存：避免每次启动都重试扫盘造成反复卡顿。
    // 用户后续可用「重新扫描本地仓库」按钮或手动打开仓库重建列表。
    localStorage.setItem(SCANNED_PROJECTS_KEY, JSON.stringify(discovered))
    console.error('[SnapGit] 仓库扫描失败，已写入结果避免反复扫描:', e)
  } finally {
    unlistenScanFound?.()
    unlistenScanFound = null
    isScanning.value = false
  }
}

async function handleOpenRepo() {
  const path = await openFolderDialog()
  if (!path) return
  try {
    stopFileWatcher()
    const info = await openRepository(path)
    await applyRepoInfo(path, info)
  } catch (e) {
    // 目录不是有效 Git 仓库（Rust 端 `open_repository` 错误以 NOT_A_REPO: 为前缀）：
    // 弹"是否初始化为新仓库"对话框，让用户选择 Initialize 或取消。
    const msg = (typeof e === 'string' ? e : e?.toString?.() || String(e))
    if (msg.startsWith('NOT_A_REPO:')) {
      pendingInitPath.value = path
      initing.value = false
      showInitRepoDialog.value = true
    } else {
      // 其它错误（如打开失败）之前被静默吞掉，用户毫无感知；改为明确 toast 提示。
      console.error('Open error:', e)
      showToast(t('repository.openRepoFailed', { error: msg }), 'error')
    }
  }
}

/**
 * "打开仓库"成功后的统一副作用：
 *  - 写入 recent + scannedProjects 缓存
 *  - 重置面板选择态
 *  - 触发 loadRepoData 加载 git 数据
 * handleOpenRepo 与"打开普通文件夹后 Initialize"两条路径都复用本函数。
 */
async function applyRepoInfo(path: string, info: { name: string; current_branch: string }) {
  const cleanPath = sanitizePath(path)
  // 先更新本地仓库面板列表（响应式 + localStorage），确保「打开仓库」后侧栏立即显示该仓库，
  // 不受后续后端持久化 / 数据加载失败影响（之前 saveRecentRepository 排在 unshift 之前，
  // 一旦后端写文件抛错就会阻断列表更新，表现为"选了文件夹但列表不显示"）。
  if (!scannedProjects.value.some(p => p.path === cleanPath)) {
    scannedProjects.value.unshift({
      path: cleanPath,
      name: info.name || cleanPath.split(/[\\/]/).pop() || cleanPath,
      vcs_type: 'git',
      current_branch: info.current_branch,
    })
    localStorage.setItem(SCANNED_PROJECTS_KEY, JSON.stringify(scannedProjects.value))
  }
  repoPath.value = path
  selectedFiles.value = []
  selectedFileDiff.value = null
  fileViewMode.value = 'working-tree'
  currentCommitId.value = ''
  commitFiles.value = []
  diffRequestSeq++
  stopDiffLoading()
  localStorage.setItem(LAST_REPO_KEY, path)
  // 后端"最近仓库"持久化失败不应阻断前端流程（仅影响后端 recent 列表，前端列表已更新）
  try {
    await saveRecentRepository({
      path,
      name: info.name,
      current_branch: info.current_branch,
    } as any)
  } catch (e) {
    console.warn('保存最近仓库失败（已忽略，前端列表不受影响）:', e)
  }
  await loadRepoData()
  // 仓库打开后立即后台同步一次；不阻塞首屏，也不为无远端仓库产生错误提示。
  void runAutoFetch(path)
}

/**
 * 用户在 init 对话框里点了 Initialize：
 * 调 Rust `init_repository` 把目录初始化为新仓库（默认主分支 main），
 * 成功后走 applyRepoInfo 完成加载；失败 toast 报错、对话框保持打开供重试。
 */
async function confirmInitRepo() {
  if (!pendingInitPath.value || initing.value) return
  initing.value = true
  try {
    const info = await initRepository(pendingInitPath.value)
    showInitRepoDialog.value = false
    await applyRepoInfo(pendingInitPath.value, info)
    showToast(t('repository.initRepoSuccess', { name: info.name }), 'success')
  } catch (e) {
    console.error('Init repo error:', e)
    initing.value = false
    showToast(t('repository.initRepoFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

/**
 * 「拉取无远程」对话框的「创建远程」按钮：
 * 关闭无远程对话框，打开 AddRemoteDialog。AddRemoteDialog 成功后会触发 `added` 事件，
 * 由 onRemoteAdded 完成 toast + 面板刷新。
 */
function openAddRemoteDialog() {
  showNoRemoteDialog.value = false
  showAddRemoteDialog.value = true
}

/**
 * AddRemoteDialog 添加远程成功后回调：提示用户、刷新面板数据（让 Upstream/Runtime 等面板
 * 拿到新的 remote 信息），但**不自动重新触发拉取**——避免用户刚点完创建就要二次失败体验。
 */
async function onRemoteAdded() {
  showAddRemoteDialog.value = false
  showToast(t('repository.remoteAdded', { name: 'origin' }), 'success')
  await loadUpstreamInfo()
  // fetch 不改动工作区，添加远端后可立即建立远端引用，不重复触发拉取。
  void runAutoFetch(repoPath.value)
}

/**
 * 启动性能打点：统一用 performance.now() 输出「自页面加载起」的相对毫秒数。
 * 排查启动慢时在 DevTools Console 过滤 `SnapGit:perf`，即可拿到完整时间线，
 * 据此判断耗时究竟花在「WebView/页面启动」还是「某个具体 git 操作」上。
 */
function perfMark(label: string) {
  console.log(`[SnapGit:perf] ${label} +${Math.round(performance.now())}ms`)
}

let lastLoadedRepoPath = ''

async function loadRepoData(withFullBranches = false) {
  if (!repoPath.value) return
  // 固定本次加载的目标路径：异步回调里用它做「期间是否已切库」校验，避免旧仓库数据覆盖新仓库
  const path = repoPath.value
  const isSwitchingRepo = lastLoadedRepoPath !== path
  lastLoadedRepoPath = path
  const branchSeq = ++branchRefreshSeq
  // 切库时丢弃上一仓库的分支计数缓存；同库刷新则保留，供阶段 2 轻量数据补齐徽章。
  resetBranchCountsForPath(path)
  // 首屏门闩：任一关键数据回来就开，不再"全回来才开"，也没有 5 秒兜底。
  // 门闩只用于抑制启动瞬间的自动刷新 / 推迟子模块挂载，不再阻塞任何数据展示。
  firstScreenReady.value = false
  // 切库时清空旧仓库所有面板数据，避免数据错位/残留；
  // 同库刷新（如创建分支、切换分支、提交后）保留当前分支与列表直到新数据回填，
  // 避免 currentBranch 短暂变空导致立刻点推送时误报「无法确定当前分支」。
  selectedFiles.value = []
  selectedFileDiff.value = null
  selectedFileHunks.value = null
  commitFiles.value = []
  noMoreCommits.value = false
  loadingMoreCommits.value = false
  operationState.value = { kind: 'none', can_continue: false, can_abort: false, conflicts: [] }
  pullConflictActive.value = false
  if (isSwitchingRepo) {
    commits.value = []
    branches.value = []
    stashes.value = []
    currentBranch.value = ''
    branchListReady.value = false
    fileStatuses.value = []
    fileStatusLoading.value = true
  }
  perfMark('loadRepoData 开始（首屏一次 IPC 合并取四项，其余后台）')

  // 幂等开门：首屏数据回来就开首屏门闩。
  // 用 firstScreenReady 自身做幂等标志；path 校验防止切库后旧请求回调误开新仓库的门闩。
  const openFirstScreen = () => {
    if (repoPath.value !== path || firstScreenReady.value) return
    firstScreenReady.value = true
    perfMark('★ 首屏门闩开启（首屏数据已就绪）')
  }

  try {
    // ── 首屏关键路径：一次 IPC 并发取回当前分支 / 分支列表 / 提交日志 / 变更文件快扫 ──
    //    后端 get_initial_data 用 tokio::join! 并发跑四个既有命令，只回传一次响应；
    //    相比原来 4 个独立 invoke，省掉 3 次 IPC 通道建立开销（冷启动时被放大 4 倍）。
    //    代价是四项同时回填（以最慢一项为准），实测最慢也就 ~140ms，仍远快于多次往返。
    const initialReady = getInitialData(path)
      .then((data) => {
        if (repoPath.value !== path) return
        if (branchSeq === branchRefreshSeq || branches.value.length === 0) {
          if (data.current_branch !== null) currentBranch.value = data.current_branch
          if (data.branches !== null) {
            branches.value = applyBranchCounts(data.branches)
            syncCurrentBranchFromList(data.branches)
          }
        } else if (data.current_branch !== null && !currentBranch.value) {
          currentBranch.value = data.current_branch
        }
        branchListReady.value = true
        if (data.commits !== null) {
          commits.value = data.commits
          noMoreCommits.value = false
          loadingMoreCommits.value = false
        }
        if (data.file_statuses !== null) fileStatuses.value = data.file_statuses
        perfMark(`★ 首屏四项就绪（分支 ${data.branches?.length ?? 0} / 日志 ${data.commits?.length ?? 0} / 变更 ${data.file_statuses?.length ?? 0}）`)
      })
      .catch(() => { if (repoPath.value === path) branchListReady.value = true })
      .finally(() => {
        if (repoPath.value === path) fileStatusLoading.value = false
        openFirstScreen()
      })

    // ── 阶段 3（后台）：全量变更文件补全 + stash + 上游 + 按需分支 ──
    const deferred = () => {
      if (repoPath.value !== path) return // 期间已切库，整体丢弃
      perfMark('后台任务启动（变更文件全量补全 + 其余）')
      // 等首屏合并请求结束后再发全量请求，避免两个 git status 并发抢锁；
      // 首屏失败时照样发全量兜底。两次结果若 path→status 一致则不重写，避免闪烁。
      initialReady
        .then(() => getFileStatus(path, false))
        .then((full) => {
          if (!full || repoPath.value !== path) return
          // 必须比对 XY 双位：MM → M_ 时主 status 仍是 modified，
          // 只比 status 会让分区停留在旧状态
          const prev = new Map(fileStatuses.value.map(f => [f.path, `${f.status}|${f.staged_status}|${f.unstaged_status}`]))
          const same = full.length === fileStatuses.value.length &&
            full.every(s => prev.get(s.path) === `${s.status}|${s.staged_status}|${s.unstaged_status}`)
          if (!same) fileStatuses.value = full
          perfMark(`变更文件全量就绪（${full.length} 个变更）`)
        })
        .catch(() => {})
      stashList(path)
        .then((data) => { if (repoPath.value === path) stashes.value = data })
        .catch(() => { if (repoPath.value === path) stashes.value = [] })
      getOperationState(path)
        .then((state) => {
          if (repoPath.value !== path) return
          operationState.value = state
          pullConflictActive.value = state.kind !== 'none'
        })
        .catch(() => {})
      // 全量 ahead/behind（逐分支图遍历，最重）与上游信息都在首屏合并请求结束后触发：
      // 1) 不与 getInitialData 抢占锁与分支刷新序号，避免提前推进 branchRefreshSeq；
      // 2) 保证 loadUpstreamInfo 运行时 currentBranch 已完成校准。
      // withFullBranches 保留为兼容参数（refreshAll 仍传 true），行为已统一。
      void withFullBranches
      initialReady.then(() => {
        if (repoPath.value !== path) return
        void loadFullBranches(path)
        void loadUpstreamInfo()
      })
    }
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback
    if (typeof ric === 'function') {
      ric(deferred, { timeout: 600 })
    } else {
      setTimeout(deferred, 60)
    }
    await initialReady
  } catch (e) {
    console.error('Load repo error:', e)
    // 异常兜底：不能让门闩永久关闭（否则自动刷新全被抑制）、也不能让文件列表卡在「扫描中」
    openFirstScreen()
    if (repoPath.value === path) fileStatusLoading.value = false
  }
}

// 非当前分支的 ahead/behind 缓存。
// getInitialData / getBranches(false) 为保首屏速度只算当前分支，其余分支为 0；
// 用这份缓存补齐轻量结果，避免未选中分支的徽章在每次刷新时被冲掉或闪烁。
// 只在 full=true 成功后更新，切库时按 path 清空。
let branchCountsPath = ''
let branchCounts = new Map<string, { ahead: number; behind: number }>()

function resetBranchCountsForPath(path: string) {
  if (branchCountsPath === path) return
  branchCountsPath = path
  branchCounts = new Map()
}

function applyBranchCounts(list: Branch[]): Branch[] {
  if (branchCounts.size === 0) return list
  return list.map(b => {
    if (b.is_remote || b.is_current) return b
    const prev = branchCounts.get(b.name)
    return prev ? { ...b, ahead: prev.ahead, behind: prev.behind } : b
  })
}

function rememberBranchCounts(list: Branch[]) {
  for (const b of list) {
    if (!b.is_remote && !b.is_current) {
      branchCounts.set(b.name, { ahead: b.ahead, behind: b.behind })
    }
  }
}

function syncCurrentBranchFromList(list: Branch[]) {
  const current = list.find(b => !b.is_remote && b.is_current)
  if (current) {
    currentBranch.value = current.name
  } else if (list.some(b => !b.is_remote)) {
    // 仓库已有本地分支但无一标记 is_current：处于游离 HEAD
    currentBranch.value = ''
  }
}

// 后台补齐全部分支的 ahead/behind（逐分支图遍历，最重的一项）。
// 首屏仍走轻量数据，阶段 3 的 idle 后台任务无条件触发，
// 这样未选中的本地分支也能显示上传/下拉数量。
// 单飞按仓库隔离：同一仓库并发只跑一次，切库时新仓库仍可立即发起。
let branchRefreshSeq = 0
let fullBranchesInFlightPath = ''
async function loadFullBranches(targetPath: string = repoPath.value) {
  if (!targetPath || fullBranchesInFlightPath === targetPath) return
  fullBranchesInFlightPath = targetPath
  const seq = ++branchRefreshSeq
  try {
    const full = await getBranches(targetPath, true)
    if (repoPath.value !== targetPath || seq !== branchRefreshSeq) return
    if (branchCountsPath !== targetPath) {
      branchCountsPath = targetPath
      branchCounts = new Map()
    }
    rememberBranchCounts(full)
    branches.value = full
    syncCurrentBranchFromList(full)
    branchListReady.value = true
    perfMark('全量 ahead/behind 完成（分支徽章已补齐）')
  } catch (e) {
    console.error('加载全量分支信息失败:', e)
  } finally {
    if (fullBranchesInFlightPath === targetPath) fullBranchesInFlightPath = ''
  }
}

// 原地更新分支 ahead/behind 数量，避免推送后清空重建分支面板导致整块闪烁或滚动位置丢失。
// 若是首次 push -u 在远端新建了跟踪分支，仅增量补入新远程分支，不动现有分支节点。
function syncBranchCountsInPlace(full: Branch[]) {
  if (branches.value.length === 0) {
    branches.value = full
    return
  }
  const freshMap = new Map(full.map(b => [`${b.is_remote ? 'r' : 'l'}:${b.name}`, b]))
  for (const existing of branches.value) {
    const next = freshMap.get(`${existing.is_remote ? 'r' : 'l'}:${existing.name}`)
    if (!next) continue
    if (existing.ahead !== next.ahead) existing.ahead = next.ahead
    if (existing.behind !== next.behind) existing.behind = next.behind
  }
  const existingKeys = new Set(branches.value.map(b => `${b.is_remote ? 'r' : 'l'}:${b.name}`))
  for (const next of full) {
    if (next.is_remote && !existingKeys.has(`r:${next.name}`)) {
      branches.value.push(next)
    }
  }
}

// 推送成功后的轻量刷新：不调用 loadRepoData 清空整页，仅原地更新分支 ahead/behind 数量，
// 并静默同步提交日志上的远端 ref 标记；若经由「拉取并推送」合并过远端提交，额外静默刷新文件状态。
async function refreshAfterPush(targetPath: string = repoPath.value, options?: { pulled?: boolean }) {
  if (!targetPath) return
  const seq = ++branchRefreshSeq
  try {
    const full = await getBranches(targetPath, true)
    if (repoPath.value !== targetPath || seq !== branchRefreshSeq) return
    if (branchCountsPath !== targetPath) {
      branchCountsPath = targetPath
      branchCounts = new Map()
    }
    rememberBranchCounts(full)
    syncBranchCountsInPlace(full)
    syncCurrentBranchFromList(full)
  } catch (e) {
    console.error('推送后更新分支数量失败:', e)
  }
  if (repoPath.value !== targetPath) return
  void refreshCommitsForRefs()
  if (!upstreamBranch.value) {
    void loadUpstreamInfo()
  }
  if (options?.pulled) {
    void refreshFileStatusesAuto()
  }
}

// 后台静默 fetch：网络失败不打扰用户，只在成功后刷新轻量分支信息（含当前分支 ahead/behind）。
// 单飞 + 路径校验：切库期间旧请求不能污染新仓库状态，也不排队堆积网络请求。
let autoFetchInFlight = false
let autoFetchTimer: ReturnType<typeof setInterval> | null = null
async function runAutoFetch(targetPath: string = repoPath.value) {
  if (!targetPath || autoFetchInFlight) return
  autoFetchInFlight = true
  try {
    const fetched = await fetchAllSilent(targetPath)
    if (!fetched || repoPath.value !== targetPath) return
    const seq = ++branchRefreshSeq
    const light = await getBranches(targetPath, false)
    // 轻量结果只算当前分支；非当前分支沿用后台全量补齐的缓存，
    // 否则每次自动 fetch 都会把其它分支的徽章清零。
    if (repoPath.value === targetPath && seq === branchRefreshSeq) {
      branches.value = applyBranchCounts(light)
      syncCurrentBranchFromList(light)
    }
  } catch (e) {
    // 自动同步失败属于后台噪声：不 toast、不覆盖界面，用户手动拉取时仍会给出完整错误。
    console.debug('后台 fetch 已跳过:', e)
  } finally {
    autoFetchInFlight = false
  }
}

// 提交日志滚动到底：分页加载更早的 50 条并追加，条数由 commits.length 驱动自动更新
async function loadMoreCommits() {
  if (!repoPath.value || loadingMoreCommits.value || noMoreCommits.value) return
  loadingMoreCommits.value = true
  try {
    const more = await getCommits(repoPath.value, 50, commits.value.length)
    if (more.length === 0) {
      noMoreCommits.value = true
      return
    }
    // 去重追加（skip 期间若有新提交会产生偏移）
    const existing = new Set(commits.value.map(c => c.id))
    const fresh = more.filter(c => !existing.has(c.id))
    commits.value = [...commits.value, ...fresh]
    if (more.length < 50) noMoreCommits.value = true
  } catch (e) {
    console.error('加载更多提交失败:', e)
  } finally {
    loadingMoreCommits.value = false
  }
}

async function loadStashes() {
  if (!repoPath.value) return
  try {
    stashes.value = await stashList(repoPath.value)
  } catch {
    stashes.value = []
  }
}

// 拉取当前分支的上游跟踪分支名与远程地址，供工具栏状态弹窗展示
async function loadUpstreamInfo() {
  if (!repoPath.value) return
  upstreamBranch.value = null
  remoteUrl.value = null
  try {
    const remotes = await getRemotes(repoPath.value)
    if (remotes.length === 0) return
    let upstreamRemote = remotes[0]
    if (currentBranch.value) {
      try {
        const up = await getUpstream(repoPath.value, currentBranch.value)
        if (up) {
          upstreamBranch.value = `${up.remote}/${up.remote_branch}`
          upstreamRemote = up.remote
        }
      } catch {
        // 分支未设置上游，忽略
      }
    }
    try {
      remoteUrl.value = await getRemoteUrl(repoPath.value, upstreamRemote)
    } catch {
      // 取不到远程地址，忽略
    }
  } catch {
    // 忽略上游信息获取失败，不影响主流程
  }
}

async function loadProjectFileTree(projectPath: string) {
  loadingFileTree.value = projectPath
  try {
    const tree = await getFileTree(projectPath)
    fileTrees.value = { ...fileTrees.value, [projectPath]: tree }
  } catch (e) {
    console.error('Load file tree error:', e)
    fileTrees.value = { ...fileTrees.value, [projectPath]: [] }
  } finally {
    loadingFileTree.value = null
  }
}

async function handleSelectFileFromTree(filePath: string) {
  if (!repoPath.value) return
  branchComparison.value = null
  detailRequest.value = { tab: 'diff', seq: detailRequest.value.seq + 1 }
  selectedFiles.value = [filePath]
  selectedFileStaged.value = false
  diffAutoScroll.value = true
  const seq = ++diffRequestSeq
  startDiffLoading()
  try {
    const diff = await getFileDiff(repoPath.value, filePath)
    if (seq === diffRequestSeq) {
      selectedFileDiff.value = diff
      stopDiffLoading()
    }
  } catch (e) {
    if (seq === diffRequestSeq) {
      selectedFileDiff.value = null
      stopDiffLoading()
    }
    console.error('Get diff error:', e)
  }
}

async function handleSelectFiles(paths: string[], area: 'staged' | 'working' = 'working') {
  if (!repoPath.value) return
  // 普通文件选择始终回到实时差异页；右键 Blame/历史入口随后再覆盖目标页签。
  detailRequest.value = { tab: 'diff', seq: detailRequest.value.seq + 1 }
  const previousPath = primarySelectedFile.value
  selectedFiles.value = paths
  if (paths[0] && paths[0] !== previousPath) {
    // 新文件请求期间不能把旧文件内容挂在新文件名下。
    selectedFileDiff.value = null
    selectedFileHunks.value = null
  }
  // 提交历史视图没有暂存区概念，强制走工作区/提交差异
  selectedFileStaged.value = fileViewMode.value === 'working-tree' && area === 'staged'
  diffAutoScroll.value = true
  // 显示第一个选中文件的差异；工作区视图并行加载真实 Git hunk 元数据。
  if (paths.length > 0) {
    const seq = ++diffRequestSeq
    startDiffLoading()
    try {
      const staged = selectedFileStaged.value
      const commitId = fileViewMode.value === 'commit' ? currentCommitId.value : undefined
      const [diff, hunks] = await Promise.all([
        getFileDiff(repoPath.value, paths[0], commitId, staged),
        fileViewMode.value === 'working-tree'
          ? getFileHunks(repoPath.value, paths[0], staged)
          : Promise.resolve(null),
      ])
      if (seq === diffRequestSeq) {
        selectedFileDiff.value = diff
        selectedFileHunks.value = hunks
        stopDiffLoading()
      }
    } catch (e) {
      if (seq === diffRequestSeq) {
        selectedFileDiff.value = null
        selectedFileHunks.value = null
        stopDiffLoading()
      }
      console.error('Diff error:', e)
    }
  } else {
    diffRequestSeq++
    selectedFileDiff.value = null
    selectedFileHunks.value = null
    stopDiffLoading()
  }
}

async function showFileInsight(filePath: string, tab: 'blame' | 'history', area: 'staged' | 'working' = 'working') {
  if (!repoPath.value || !filePath) return
  branchComparison.value = null
  await handleSelectFiles([filePath], area)
  detailRequest.value = { tab, seq: detailRequest.value.seq + 1 }
}

function openBranchComparison(base: string, target: string) {
  if (!repoPath.value || !base || !target) return
  if (base === target) {
    showToast(t('compare.sameBranch'), 'error')
    return
  }
  mainView.value = 'worktree'
  fileViewMode.value = 'working-tree'
  currentCommitId.value = ''
  commitFiles.value = []
  branchComparison.value = { base, target }
}

function closeBranchComparison() {
  branchComparison.value = null
}

async function handleOpenFile(file: FileStatus) {
  if (!repoPath.value) return
  const isConflict = file.status === 'conflict' || file.status === 'unmerged'
  const mode = isConflict ? 'conflict' : 'diff'
  try {
    // 取当前可见的修改文件列表（working tree 或 commit 视图下都是它），
    // 传入编辑窗口以支持「上一个/下一个文件」导航按钮。
    // 冲突窗口只收窄到「仍是冲突的文件」——IDEA 的合并窗口同样是冲突文件队列，
    // 混入普通修改文件会让上下一个跳到无需合并的文件上。
    // 编辑窗口写的是工作区文件，队列里不能混入「只有暂存改动」的文件
    const filesList = isConflict
      ? displayedFiles.value
          .filter((f) => f.status === 'conflict' || f.status === 'unmerged')
          .map((f) => f.path)
      : displayedFiles.value
          .filter((f) => !f.staged_status || !!f.unstaged_status)
          .map((f) => f.path)
    const currentIndex = filesList.indexOf(file.path)
    selectedFileStaged.value = false
    await openEditWindow(repoPath.value, file.path, mode, filesList, currentIndex >= 0 ? currentIndex : undefined)
  } catch (e) {
    console.error('Open edit window error:', e)
    showToast(t('repository.openEditFailed', { error: (typeof e === 'string' ? e : (e as any)?.toString?.() || String(e)) }), 'error')
  }
}

// 提交日志面板双击行 → 打开提交历史记录（等同工具栏「查看提交历史记录」按钮）：
// 切到历史视图并选中所双击的提交，右侧详情即时展示其文件与差异
async function openCommitHistory(commitId: string) {
  mainView.value = 'log'
  await handleSelectCommit(commitId)
}

// 选中提交后自动加载第一个文件的差异（复用 handleSelectFiles 的 diff 链路）
async function selectFirstCommitFile(files: FileStatus[]) {
  const first = firstCommitFilePath(files)
  if (first) {
    await handleSelectFiles([first])
  } else {
    selectedFiles.value = []
    selectedFileDiff.value = null
  }
}

// 提交历史视图：单击提交 → 加载该提交文件并切换右侧详情（复用现有 diff 链路）
// 同时自动选中并展示文件列表第一个文件的差异，点一次提交即可见 diff（验收点）
async function handleSelectCommit(commitId: string) {
  if (!repoPath.value) return
  try {
    const files = await getCommitFiles(repoPath.value, commitId)
    commitFiles.value = files
    currentCommitId.value = commitId
    fileViewMode.value = 'commit'
    await selectFirstCommitFile(files)
  } catch (e) {
    console.error('Get commit files error:', e)
  }
}

// 退出提交历史视图，回到工作区视图并清理提交选择态
function exitLogView() {
  mainView.value = 'worktree'
  fileViewMode.value = 'working-tree'
  currentCommitId.value = ''
  commitFiles.value = []
  selectedFiles.value = []
  selectedFileDiff.value = null
  selectedFileStaged.value = false
}

async function handleStageFiles(paths: string[]) {
  if (!repoPath.value || paths.length === 0) return
  try {
    // 一次 IPC 批量暂存，避免每个文件一个 git 进程 + 一次写锁
    const skipped = await stageFiles(repoPath.value, paths)
    if (skipped.length > 0) {
      console.warn(`${skipped.length} 个文件已无内容可暂存，跳过:`, skipped)
    }
    await loadRepoData()
    // 暂存完直接展示「即将提交的是什么」，否则用户点完暂存看不到任何反馈
    await handleSelectFiles([paths[0]], 'staged')
  } catch (e) {
    console.error('Stage error:', e)
  }
}

async function handleUnstageFiles(paths: string[]) {
  if (!repoPath.value || paths.length === 0) return
  try {
    const skipped = await unstageFiles(repoPath.value, paths)
    if (skipped.length > 0) {
      console.warn(`${skipped.length} 个文件本就没有暂存改动，跳过:`, skipped)
    }
    await loadRepoData()
    // 取消暂存后文件已不在暂存组，差异面板要回到工作区视角
    await handleSelectFiles([paths[0]], 'working')
  } catch (e) {
    console.error('Unstage error:', e)
    showToast(t('repository.unstageFailed', { error: String(e) }), 'error')
  }
}

async function handleApplyHunks(direction: 'stage' | 'unstage', headers: string[]) {
  const path = primarySelectedFile.value
  const snapshot = selectedFileHunks.value
  if (!repoPath.value || !path || !snapshot || isApplyingHunks.value || headers.length === 0) return
  isApplyingHunks.value = true
  try {
    await applyHunks(
      repoPath.value,
      path,
      snapshot.staged,
      direction,
      headers,
      snapshot.fingerprint,
    )
    // hunk 操作只刷新文件状态与当前差异，保留选中文件和滚动位置。
    fileStatuses.value = await getFileStatus(repoPath.value, false)
    await refreshPrimaryDiff()
  } catch (e: any) {
    console.error('Hunk apply error:', e)
    await refreshPrimaryDiff()
    showToast(t('repository.hunkApplyFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  } finally {
    isApplyingHunks.value = false
  }
}

async function handleDiscardFiles(paths: string[]) {
  if (!repoPath.value || paths.length === 0) return
  try {
    const results = await Promise.allSettled(
      paths.map(filePath => discardFile(repoPath.value!, filePath))
    )
    const failed = results.filter(r => r.status === 'rejected')
    if (failed.length > 0) {
      const msgs = failed.map(r => (r as PromiseRejectedResult).reason).join('\n')
      showToast(t('repository.discardFailed', { error: msgs }), 'error')
    }
    await loadRepoData()
  } catch (e) {
    console.error('Discard error:', e)
    showToast(t('repository.discardFailed', { error: String(e) }), 'error')
  }
}

function requestCommitFiles(paths: string[]) {
  if (paths.length === 0) return
  // 提交守卫：存在未解决的冲突文件时禁止提交
  if (conflictFiles.value.length > 0) {
    showToast(t('repository.conflictCommitBlocked', { n: conflictFiles.value.length }), 'error')
    return
  }
  committingFiles.value = paths
  amendLastCommit.value = false
  if (paths.length === 1) {
    commitMessage.value = t('repository.modifiedSingle', { name: paths[0].split(/[\\/]/).pop() })
  } else {
    commitMessage.value = t('repository.modifiedMultiple', { n: paths.length })
  }
  showCommitDialog.value = true
}

function handleCommitFromToolbar() {
  if (!repoPath.value) {
    showToast(t('repository.noRepoOpen'), 'error')
    return
  }
  // 提交守卫：存在未解决的冲突文件时禁止提交，引导用户先解决
  if (conflictFiles.value.length > 0) {
    showToast(t('repository.conflictCommitBlocked', { n: conflictFiles.value.length }), 'error')
    return
  }
  // 收集所有有变更的文件
  const modified = fileStatuses.value
    .filter(f => f.status !== 'clean')
    .map(f => f.path)
  if (modified.length === 0) {
    alert(t('repository.noChangesToCommit'))
    return
  }
  committingFiles.value = modified
  amendLastCommit.value = false
  commitMessage.value = modified.length === 1
    ? t('repository.modifiedSingle', { name: modified[0].split(/[\\/]/).pop() })
    : t('repository.modifiedMultiple', { n: modified.length })
  showCommitDialog.value = true
}

// 提交前校验：刷新工作区状态，剔除已不存在（被改名/删除、残留于旧列表）的幽灵路径，
// 让这些路径静默跳过而不是拖慢整批暂存（后端 stage_files 同样容忍 pathspec 不匹配，
// 覆盖「删除已暂存」这类状态里仍在、但 git add 无内容可加的情况）。
// committingFiles 为空时返回空，沿用「提交全部已暂存」旧逻辑；否则返回 { valid, skipped }。
async function resolveCommitFiles(): Promise<{ valid: string[]; skipped: string[] }> {
  const wanted = committingFiles.value
  if (wanted.length === 0) return { valid: [], skipped: [] }
  // 绕过缓存取实时状态，确保剔除已消失的文件
  const statuses = await getFileStatus(repoPath.value!, false)
  const validSet = new Set(statuses.map(s => s.path))
  const valid: string[] = []
  const skipped: string[] = []
  for (const p of wanted) {
    if (validSet.has(p)) valid.push(p)
    else skipped.push(p)
  }
  return { valid, skipped }
}

// 暂存所选文件并提交，「提交」与「提交并推送」共用同一条链路。
// 返回 false 表示已给出提示、本次未提交（调用方据此不再推送）。
async function stageAndCommit(): Promise<boolean> {
  // 提交前刷新状态并剔除已不存在的幽灵路径；全部消失则中止
  const { valid } = await resolveCommitFiles()
  if (committingFiles.value.length > 0 && valid.length === 0) {
    showToast(t('repository.filesVanished'), 'error')
    return false
  }
  if (amendLastCommit.value) {
    // amend 只修改暂存区，不能自动 git add，否则会把未暂存的工作区改动一并带入。
    await amendCommit(repoPath.value!, commitMessage.value.trim())
  } else {
    // 已在暂存区的文件不再 git add：MM 状态下再 add 会把工作区的新改动一并塞进 index，
    // 与用户在「已暂存」区看到的快照不一致（所见即所提交）。只 add 尚未暂存的那部分。
    const stagedSet = new Set(fileStatuses.value.filter(f => !!f.staged_status).map(f => f.path))
    const filesToStage = (valid.length > 0 ? valid : committingFiles.value)
      .filter(p => !stagedSet.has(p))
    if (filesToStage.length > 0) {
      await stageFiles(repoPath.value!, filesToStage)
    }
    await commitChanges(repoPath.value!, commitMessage.value.trim())
  }
  commitMessage.value = ''
  amendLastCommit.value = false
  showCommitDialog.value = false
  committingFiles.value = []
  await loadRepoData()
  selectedFiles.value = []
  selectedFileDiff.value = null
  return true
}

function handleCommitError(e: any) {
  const msg = typeof e === 'string' ? e : e?.toString?.() || String(e)
  console.error('Commit error:', msg)
  if (isNothingToCommit(msg)) {
    alert(t('repository.noChangesToCommit'))
    return
  }
  showToast(t('repository.commitFailed', { error: msg }), 'error')
}

async function handleCommit() {
  if (!repoPath.value || !commitMessage.value.trim() || isCommitting.value) return
  // 提交守卫：存在未解决的冲突文件时禁止提交
  if (conflictFiles.value.length > 0) {
    showToast(t('repository.conflictCommitBlocked', { n: conflictFiles.value.length }), 'error')
    return
  }
  isCommitting.value = true
  try {
    await stageAndCommit()
  } catch (e: any) {
    handleCommitError(e)
  } finally {
    isCommitting.value = false
  }
}

// 提交并推送：先 commit，再用 upstream 自动推送；无上游或认证失败时退化为打开推送对话框
async function handleCommitAndPush() {
  if (!repoPath.value || !commitMessage.value.trim() || isCommitting.value) return
  // 提交守卫：存在未解决的冲突文件时禁止提交
  if (conflictFiles.value.length > 0) {
    showToast(t('repository.conflictCommitBlocked', { n: conflictFiles.value.length }), 'error')
    return
  }
  isCommitting.value = true
  const committedBranch = await resolvePushBranch()
  try {
    // 1. 提交
    if (!(await stageAndCommit())) return
  } catch (e: any) {
    handleCommitError(e)
    return
  } finally {
    isCommitting.value = false
  }

  // 2. 推送（commit 已成功，push 失败不影响提交结果）
  if (!committedBranch) {
    showToast(t('repository.pushSkippedNoBranch'), 'error')
    return
  }
  isPushing.value = true
  try {
    const upstream = await getUpstream(repoPath.value, committedBranch)
    if (!upstream) {
      const remotes = await getRemotes(repoPath.value)
      if (remotes.length === 0) {
        showToast(t('repository.pushSkippedNoRemote'), 'error')
        return
      }
      // 有远程但分支未设置上游：打开推送对话框让用户配置（普通模式，不需认证）
      pushDialogBranch.value = committedBranch
      pushDialogAuthMode.value = false
      pushDialogError.value = ''
      showPushDialog.value = true
      showToast(t('repository.pushNeedsUpstream'), 'success')
      return
    }
    await pushChanges(repoPath.value, upstream.remote, committedBranch, upstream.remote_branch)
    showToast(t('repository.pushSuccess'), 'success')
    void refreshAfterPush(repoPath.value)
  } catch (e: any) {
    console.error('Push error:', e)
    const info = classifyPushError(typeof e === 'string' ? e : (e?.toString?.() || String(e)))
    // 仅凭证类失败（HTTPS 场景）才引导填令牌；SSH 公钥失败由后端改写为明确提示，不应强制要令牌
    if (info.kind === 'credential') {
      // 认证失败：让用户在推送对话框里配置凭证（直接进入认证模式，展示 GitHub 授权入口）
      pushDialogBranch.value = committedBranch
      pushDialogAuthMode.value = true
      pushDialogError.value = ''
      showPushDialog.value = true
      showToast(t('repository.pushNeedsAuth'), 'error')
    } else if (info.kind === 'non-ff') {
      // 推送被拒（非快进）：打开推送对话框并预置错误信息，直接给出「拉取并推送」出口
      pushDialogBranch.value = committedBranch
      pushDialogAuthMode.value = false
      pushDialogError.value = info.detail
      showPushDialog.value = true
      showToast(t('repository.pushRejectedHint'), 'error')
    } else {
      showToast(t('repository.pushFailed', { error: info.detail }), 'error')
    }
  } finally {
    isPushing.value = false
  }
}

function cancelCommit() {
  showCommitDialog.value = false
  committingFiles.value = []
  amendLastCommit.value = false
}

function handleAmendLastCommit() {
  if (!repoPath.value) {
    showToast(t('repository.noRepoOpen'), 'error')
    return
  }
  const latest = commits.value[0]
  if (!latest) {
    showToast(t('repository.amendNoCommit'), 'error')
    return
  }
  if (conflictFiles.value.length > 0) {
    showToast(t('repository.conflictCommitBlocked', { n: conflictFiles.value.length }), 'error')
    return
  }
  committingFiles.value = []
  commitMessage.value = latest.message
  amendLastCommit.value = true
  showCommitDialog.value = true
}

const isCheckingOut = ref(false)

// 切换分支后清理提交视图状态，避免引用旧分支的提交/文件（防止渲染或取数异常）
function resetCommitViewState() {
  currentCommitId.value = ''
  commitFiles.value = []
  selectedFiles.value = []
  selectedFileDiff.value = null
  fileViewMode.value = 'working-tree'
}

async function handleCheckoutBranch(branchName: string) {
  if (!repoPath.value || isCheckingOut.value) return
  isCheckingOut.value = true
  checkoutError.value = null
  checkoutTargetBranch.value = branchName
  checkoutTargetIsRemote.value = false
  try {
    await checkoutBranch(repoPath.value, branchName)
    await loadRepoData()
    resetCommitViewState()
    // 菜单栏入口可能传空分支名（走系统分支管理），仅真实分支切换才提示
    if (branchName) showToast(t('repository.checkoutSuccess', { branch: branchName }), 'success')
  } catch (e: any) {
    console.error('Checkout error:', e)
    checkoutError.value = e?.toString() || t('repository.checkoutFailed')
  } finally {
    isCheckingOut.value = false
  }
}

async function handleCheckoutForce(branchName: string) {
  if (!repoPath.value || isCheckingOut.value) return
  isCheckingOut.value = true
  checkoutError.value = null
  const isRemote = checkoutTargetIsRemote.value
  try {
    if (isRemote) {
      await checkoutRemoteBranch(repoPath.value, branchName, true)
    } else {
      await checkoutBranch(repoPath.value, branchName, true)
    }
    await loadRepoData()
    resetCommitViewState()
    showToast(t('repository.checkoutForceSuccess', { branch: branchName }), 'success')
  } catch (e: any) {
    console.error('Force checkout error:', e)
    showToast(t('repository.checkoutForceFailed', { error: e?.toString() || String(e) }), 'error')
  } finally {
    isCheckingOut.value = false
  }
}

async function handleCheckoutFastForward(branchName: string) {
  if (!repoPath.value || isCheckingOut.value) return
  isCheckingOut.value = true
  checkoutError.value = null
  const isRemote = checkoutTargetIsRemote.value
  try {
    if (isRemote) {
      await checkoutRemoteBranch(repoPath.value, branchName)
    } else {
      await checkoutBranch(repoPath.value, branchName)
    }
    isPulling.value = true
    beginPullProgress()
    let ok = false
    try {
      await pullBranch(repoPath.value)
      ok = true
    } finally {
      // 只有真正成功才让进度线满宽（全宽 = 拉取成功，失败直接收线）
      finishPullProgress(ok)
    }
    await loadRepoData()
    resetCommitViewState()
    showToast(t('repository.checkoutSuccess', { branch: branchName }), 'success')
  } catch (e: any) {
    console.error('Checkout with merge error:', e)
    showToast(t('repository.ffMergeFailed', { error: e?.toString() || String(e) }), 'error')
  } finally {
    isCheckingOut.value = false
  }
}

function handleCheckoutCancel() {
  checkoutError.value = null
  checkoutTargetBranch.value = ''
  checkoutTargetIsRemote.value = false
}

// 远程分支检出（右键菜单 / 双击）：在本地创建跟踪分支并切换
async function handleCheckoutRemote(remoteBranchName: string) {
  if (!repoPath.value || isCheckingOut.value) return
  isCheckingOut.value = true
  checkoutError.value = null
  checkoutTargetBranch.value = remoteBranchName
  checkoutTargetIsRemote.value = true
  const localName = remoteBranchName.split('/').slice(1).join('/') || remoteBranchName
  try {
    await checkoutRemoteBranch(repoPath.value, remoteBranchName)
    await loadRepoData()
    resetCommitViewState()
    showToast(t('repository.checkoutRemoteSuccess', { local: localName, remote: remoteBranchName }), 'success')
  } catch (e: any) {
    console.error('Checkout remote error:', e)
    checkoutError.value = e?.toString() || t('repository.checkoutRemoteFailed')
  } finally {
    isCheckingOut.value = false
  }
}

// 检出标签：进入游离 HEAD，HEAD 变化需要刷新分支/日志/工作区全部数据
async function handleCheckoutTag(tagName: string) {
  if (!repoPath.value) return
  try {
    await checkoutTag(repoPath.value, tagName)
    await refreshAll()
    showToast(t('tagPanel.checkedOut', { name: tagName }), 'success')
  } catch (e: any) {
    showToast(t('tagPanel.checkoutFailed', { error: e?.toString?.() || String(e) }), 'error')
  }
}

async function handlePull() {
  if (!repoPath.value) {
    showToast(t('repository.noRepoOpen'), 'error')
    return
  }
  if (isPulling.value) return
  isPulling.value = true
  beginPullProgress()
  let ok = false
  try {
    await pullBranch(repoPath.value)
    await loadRepoData()
    lastPullTime.value = Date.now()
    ok = true
    // 拉取成功不再弹 toast（古哥 2026-10-21）：满宽进度线就是成功反馈
  } catch (e: any) {
    console.error('Pull error:', e)
    // 没有配置任何远程（刚 init / 还没添加 origin）：弹引导式对话框，引导用户「创建远程」，
    // 而非直接吐一个底层 `fatal: ...` 错误，按下「创建远程」后可继续。
    const msg = typeof e === 'string' ? e : e?.toString?.() || String(e)
    if (msg.startsWith('NO_REMOTE:')) {
      showNoRemoteDialog.value = true
    } else if (msg.startsWith('PULL_DIVERGED:')) {
      // 分支分叉：弹「选择拉取方式」对话框，让用户决定 merge 还是 rebase
      showPullDivergedDialog.value = true
    } else if (msg.startsWith('PULL_CONFLICT:')) {
      // 选择策略后产生冲突：提示用户解决冲突后再试
      showToast(t('repository.pullConflictDesc'), 'error')
    } else {
      showToast(t('repository.pullFailed', { error: cleanGitError(msg) }), 'error')
    }
  } finally {
    // 失败 / 分叉 / 冲突 / 无远程都不算成功，进度线停在原宽度淡出，绝不铺满
    finishPullProgress(ok)
  }
}

// 分支分叉时，按用户选择的策略（merge / rebase）拉取
async function handlePullStrategy(strategy: 'merge' | 'rebase') {
  if (!repoPath.value || isPulling.value) return
  isPulling.value = true
  beginPullProgress()
  showPullDivergedDialog.value = false
  let ok = false
  try {
    await pullWithStrategy(repoPath.value, strategy)
    await loadRepoData()
    lastPullTime.value = Date.now()
    ok = true
    // 拉取成功不再弹 toast（古哥 2026-10-21）
  } catch (e: any) {
    console.error('Pull strategy error:', e)
    const msg = typeof e === 'string' ? e : e?.toString?.() || String(e)
    if (msg.startsWith('PULL_CONFLICT:')) {
      // 拉取产生冲突：不再弹窗，刷新冲突列表（冲突文件已在「变更文件」面板红字显示），
      // 并在面板底部展示冲突解决条，引导用户逐个解决后完成合并/变基。
      pendingPullStrategy.value = strategy
      pullConflictActive.value = true
      await refreshConflictList()
      const n = conflictFiles.value.length
      showToast(t('repository.pullConflictFiles', { n }), 'error')
    } else {
      showToast(t('repository.pullFailed', { error: cleanGitError(msg) }), 'error')
    }
  } finally {
    // 冲突还要用户解决，不算拉取成功 -> 不铺满全宽
    finishPullProgress(ok)
  }
}

// 重新拉取工作区状态，刷新冲突文件列表（冲突解决后用来确认还有没有遗留冲突）
async function refreshConflictList() {
  if (!repoPath.value) return
  const path = repoPath.value
  try {
    const [statuses, state] = await Promise.all([
      getFileStatus(path, false),
      getOperationState(path),
    ])
    if (repoPath.value !== path) return
    fileStatuses.value = statuses
    // stash pop 冲突只有 unmerged index，没有 MERGE_HEAD；解决并 git add 后
    // 必须同步回 none，否则冲突条会永久残留。
    applyOperationState(state)
  } catch (e) {
    console.error('刷新冲突列表失败:', e)
  }
}

// 冲突全部解决后：按真实操作类型继续 merge / rebase / cherry-pick / revert。
async function finishPullResolve() {
  if (!repoPath.value) return
  await refreshConflictList()
  if (conflictFiles.value.length > 0) {
    showToast(t('repository.conflictResolveRemaining', { n: conflictFiles.value.length }), 'error')
    return
  }
  if (operationState.value.kind === 'unmerged') {
    showToast(t('repository.unmergedCannotContinue'), 'error')
    return
  }
  isPulling.value = true
  try {
    const state = await continueOperation(repoPath.value)
    applyOperationState(state)
    await loadRepoData()
    if (state.kind !== 'none') {
      await refreshConflictList()
      showToast(t('repository.operationConflict', { n: Math.max(1, state.conflicts.length) }), 'error')
    }
  } catch (e: any) {
    const msg = typeof e === 'string' ? e : e?.toString?.() || String(e)
    showToast(t('repository.pullFailed', { error: cleanGitError(msg) }), 'error')
  } finally {
    isPulling.value = false
  }
}

// 中止当前合并/变基/拣选/还原，回退到操作前状态。
async function abortPullResolve() {
  if (!repoPath.value) return
  isPulling.value = true
  try {
    const state = await abortOperation(repoPath.value)
    applyOperationState(state)
    await loadRepoData()
    showToast(t('repository.pullAborted'), 'success')
  } catch (e: any) {
    const msg = typeof e === 'string' ? e : e?.toString?.() || String(e)
    showToast(t('repository.pullFailed', { error: cleanGitError(msg) }), 'error')
  } finally {
    isPulling.value = false
  }
}

// ===== 精细提交控制：reset / cherry-pick / revert =====
function openResetDialog(target = '') {
  if (!repoPath.value) {
    showToast(t('repository.noRepoOpen'), 'error')
    return
  }
  if (operationState.value.kind !== 'none') {
    showToast(t('repository.operationInProgress'), 'error')
    return
  }
  resetTarget.value = target || commits.value[0]?.id || 'HEAD'
  resetMode.value = 'mixed'
  showResetDialog.value = true
}

function cancelReset() {
  showResetDialog.value = false
  resetTarget.value = ''
  resetMode.value = 'mixed'
}

async function confirmReset() {
  if (!repoPath.value || !resetTarget.value.trim() || isResetting.value) return
  isResetting.value = true
  try {
    await resetRepository(repoPath.value, resetTarget.value.trim(), resetMode.value)
    showResetDialog.value = false
    await loadRepoData()
    showToast(t('repository.resetSuccess'), 'success')
  } catch (e: any) {
    console.error('Reset error:', e)
    showToast(t('repository.resetFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  } finally {
    isResetting.value = false
  }
}

function applyOperationState(state: OperationState) {
  operationState.value = state
  pullConflictActive.value = state.kind !== 'none'
}

async function handleCherryPickCommit(commitId: string) {
  if (!repoPath.value || isContinuingOperation.value) return
  isContinuingOperation.value = true
  try {
    const state = await cherryPickCommit(repoPath.value, commitId)
    applyOperationState(state)
    if (state.kind === 'none') {
      await loadRepoData()
      showToast(t('repository.cherryPickSuccess'), 'success')
    } else {
      await refreshConflictList()
      showToast(t('repository.operationConflict', { n: Math.max(1, state.conflicts.length) }), 'error')
    }
  } catch (e: any) {
    console.error('Cherry-pick error:', e)
    showToast(t('repository.cherryPickFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  } finally {
    isContinuingOperation.value = false
  }
}

async function handleRevertCommit(commitId: string) {
  if (!repoPath.value || isContinuingOperation.value) return
  isContinuingOperation.value = true
  try {
    const state = await revertCommit(repoPath.value, commitId)
    applyOperationState(state)
    if (state.kind === 'none') {
      await loadRepoData()
      showToast(t('repository.revertSuccess'), 'success')
    } else {
      await refreshConflictList()
      showToast(t('repository.operationConflict', { n: Math.max(1, state.conflicts.length) }), 'error')
    }
  } catch (e: any) {
    console.error('Revert error:', e)
    showToast(t('repository.revertFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  } finally {
    isContinuingOperation.value = false
  }
}

// ===== 储藏（Stash）=====
const showStashDialog = ref(false)
const stashMessage = ref('')
const stashIncludeUntracked = ref(true)
const stashKeepIndex = ref(false)
const isStashing = ref(false)

function handleStash() {
  if (!repoPath.value) {
    showToast(t('repository.noRepoOpen'), 'error')
    return
  }
  stashMessage.value = ''
  stashIncludeUntracked.value = true
  stashKeepIndex.value = false
  showStashDialog.value = true
}

async function confirmStash() {
  if (!repoPath.value || isStashing.value) return
  isStashing.value = true
  try {
    await stashCreate(
      repoPath.value,
      stashMessage.value.trim(),
      stashIncludeUntracked.value,
      stashKeepIndex.value,
    )
    showStashDialog.value = false
    stashMessage.value = ''
    showToast(t('repository.stashSuccess'), 'success')
    await loadRepoData()
  } catch (e: any) {
    console.error('Stash error:', e)
    showToast(t('repository.stashFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  } finally {
    isStashing.value = false
  }
}

async function handleStashApply(stashRef: string, keepIndex: boolean) {
  if (!repoPath.value) return
  try {
    await stashApply(repoPath.value, stashRef, keepIndex)
    showToast(t('repository.stashApplySuccess'), 'success')
    await loadRepoData()
  } catch (e: any) {
    console.error('Stash apply error:', e)
    showToast(t('repository.stashApplyFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

async function handleStashDrop(stashRef: string) {
  if (!repoPath.value) return
  if (!confirm(t('repository.dropStashConfirm'))) return
  try {
    await stashDrop(repoPath.value, stashRef)
    showToast(t('repository.stashDropped'), 'success')
    await loadStashes()
    // 删除储藏后刷新文件状态（可能储藏的文件恢复了）
    await loadRepoData()
  } catch (e: any) {
    console.error('Stash drop error:', e)
    showToast(t('repository.stashDropFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

async function handleStashPop(stashRef: string) {
  if (!repoPath.value) return
  try {
    await stashPop(repoPath.value, stashRef)
    showToast(t('repository.stashPopSuccess'), 'success')
    await loadRepoData()
  } catch (e: any) {
    console.error('Stash pop error:', e)
    try {
      applyOperationState(await getOperationState(repoPath.value))
      await refreshConflictList()
    } catch { /* 忽略状态刷新失败 */ }
    showToast(t('repository.stashPopFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

function openStashRenameDialog(stash: StashEntry) {
  stashRenameTarget.value = stash
  stashRenameMessage.value = stash.message
  showStashRenameDialog.value = true
}

function cancelStashRename() {
  showStashRenameDialog.value = false
  stashRenameTarget.value = null
  stashRenameMessage.value = ''
}

async function confirmStashRename() {
  if (!repoPath.value || !stashRenameTarget.value || isRenamingStash.value) return
  const message = stashRenameMessage.value.trim()
  if (!message) return
  isRenamingStash.value = true
  try {
    await stashRename(repoPath.value, stashRenameTarget.value.stash_ref, message)
    showStashRenameDialog.value = false
    stashRenameTarget.value = null
    stashRenameMessage.value = ''
    await loadStashes()
    showToast(t('repository.stashRenameSuccess'), 'success')
  } catch (e: any) {
    console.error('Stash rename error:', e)
    showToast(t('repository.stashRenameFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  } finally {
    isRenamingStash.value = false
  }
}

// Toast 提示（仅用于成功等轻量反馈）
const toastMessage = ref('')
const toastType = ref<'success' | 'error'>('success')
const toastVisible = ref(false)
let toastTimer: ReturnType<typeof setTimeout> | null = null

// 错误提示对话框：操作异常时弹出持久窗口，需用户点击「关闭」才消失（不自动消失、不是一行文字）
const errorDialogVisible = ref(false)
const errorMessage = ref('')

function showToast(message: string, type: 'success' | 'error' = 'success') {
  if (type === 'error') {
    // 异常改为持久弹窗，避免一行文字一闪而过、用户来不及看
    errorMessage.value = message
    errorDialogVisible.value = true
    return
  }
  toastMessage.value = message
  toastType.value = type
  toastVisible.value = true
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastVisible.value = false
  }, 2500)
}

const showPushDialog = ref(false)
/** 推送对话框预选分支（右键分支菜单传入；空则默认当前分支） */
const pushDialogBranch = ref('')
// 推送对话框是否直接进入认证模式：仅「认证失败」时置 true。
// 默认 false —— 已配置 SSH 私钥时点推送就是普通推送界面，按钮可用，不再强求访问令牌。
const pushDialogAuthMode = ref(false)
// 推送对话框预置的失败信息（「提交并推送」因非快进被拒时传入，直接展示「拉取并推送」出口）
const pushDialogError = ref('')
const showCloneDialog = ref(false)
const showRepoConfig = ref(false)
// 仓库配置对话框实际展示的仓库路径：菜单栏「编辑-配置」用当前仓库，
// 仓库面板右键「配置」用右键选中的那个仓库（两者共用同一对话框）
const configRepoPath = ref('')
const showCheckoutBranch = ref(false)
const branchPanelRef = ref<InstanceType<typeof BranchPanel> | null>(null)
const submodulePanelRef = ref<InstanceType<typeof SubmodulePanel> | null>(null)
// 子模块面板显隐（视图菜单可切换）：默认隐藏；只有存过 '1' 才显示，
// 未存过 / 存储不可用一律按隐藏处理，用户的切换偏好跨重启保留。
function readSubmodulePanelVisible(): boolean {
  try {
    return localStorage.getItem(SUBMODULE_PANEL_KEY) === '1'
  } catch {
    return false
  }
}
const showSubmodulePanel = ref(readSubmodulePanelVisible())

// 标签面板显隐（视图菜单可切换）：默认隐藏，只有存过 '1' 才显示
function readTagsPanelVisible(): boolean {
  try {
    return localStorage.getItem(TAGS_PANEL_KEY) === '1'
  } catch {
    return false
  }
}
const showTagsPanel = ref(readTagsPanelVisible())

// 「不是 Git 仓库 → 询问是否初始化为新仓库」对话框状态
// 用户在菜单栏/工具栏打开普通文件夹时触发，确认后调 init_repository 初始化
const showInitRepoDialog = ref(false)
const pendingInitPath = ref('')
const initing = ref(false)

// 「拉取无远程」对话框：拉取按钮在刚 init 的空仓库上点击时弹出。
// 「创建远程」按钮会进一步打开 AddRemoteDialog 引导用户添加 origin。
const showNoRemoteDialog = ref(false)
// 分支分叉（--ff-only 失败）时弹出的「选择拉取方式」对话框
const showPullDivergedDialog = ref(false)
// 拉取产生的合并/变基是否仍在进行中（存在未完成的 pull 冲突）。
// 为 true 时「变更文件」面板底部展示冲突解决条，替代原先的弹窗提示。
const pullConflictActive = ref(false)
const pendingPullStrategy = ref<'merge' | 'rebase'>('merge')
// 当前仓库所有冲突文件（status === 'conflict' 或 'unmerged'）
const conflictFiles = computed(() =>
  fileStatuses.value.filter(f => f.status === 'conflict' || f.status === 'unmerged')
)
const showAddRemoteDialog = ref(false)

// 首次/无仓库时的欢迎弹窗：未找到任何仓库时弹出，引导用户打开或扫描仓库
const showWelcomeDialog = ref(false)

watch(
  () => ({
    hasRepo: !!repoPath.value,
    hasProjects: scannedProjects.value.length > 0,
    scanning: isScanning.value,
  }),
  ({ hasRepo, hasProjects, scanning }) => {
    if (scanning) {
      showWelcomeDialog.value = false
      return
    }
    if (hasRepo || hasProjects) {
      showWelcomeDialog.value = false
      return
    }
    // 只有在没有任何仓库、没有扫描结果、且不在扫描中时展示欢迎弹窗
    showWelcomeDialog.value = true
  },
  { immediate: true }
)

// 拉取 / 推送中状态（驱动 ToolBar 按钮加载效果）
const isPulling = ref(false)
const isPushing = ref(false)

// 拉取进度：后端通过 `pull-progress` 事件实时推送 git 百分比与原始进度片段。
// 拉取一开始就立即显示（visible 直接置 true），由窗口底部状态栏的一行文字展示，无延迟。
const pullProgress = ref<{ percent: number; phase: string; detail: string; visible: boolean }>({
  percent: 0,
  phase: '',
  detail: '',
  visible: false,
})

// 从 git 原始进度片段解析「大小 · 速度 / 对象数」统计段。
// 片段形如 `remote: Receiving objects:  34% (100/238), 1.2 MiB | 300 KiB/s`：
//   - 数量/总量 `(100/238)`：counting/compressing（服务端准备）阶段用它；
//   - 已下载大小 `1.2 MiB`（`, xx` 且后跟 `|`）与速度 `300 KiB/s`（`|` 之后）：仅 receiving 有。
// resolving / done 阶段**冻结** receiving 的最终统计：delta 计数 `(5/15)` 不是对象下载数，
// 混进来会让数字对不上（古哥 2026-10-21 定过的口径）。
const pullStats = ref<string[]>([])
watch(pullProgress, (p) => {
  const phase = p.phase
  const d = p.detail || ''
  if (!p.visible || !phase) {
    pullStats.value = []
    return
  }
  if (phase === 'counting' || phase === 'compressing') {
    const cnt = d.match(/\((\d+)\/(\d+)\)/)
    pullStats.value = cnt ? [t('repository.pullPhase.objectsCount', { done: cnt[1], total: cnt[2] })] : []
    return
  }
  if (phase === 'receiving') {
    const parts: string[] = []
    const size = d.match(/,\s*([\d.]+\s*[KMGT]?iB)\s*\|/)
    if (size) parts.push(size[1])
    const speed = d.match(/\|\s*([\d.]+\s*[KMGT]?iB\/s)/)
    if (speed) parts.push(speed[1])
    pullStats.value = parts
    return
  }
  // resolving / done / pulling：保留上一阶段的统计（或空），不覆盖成 delta 计数
}, { deep: true, immediate: true })

// 状态栏的一行文字：阶段 · 百分比 · 大小 · 速度（缺哪段省哪段）。
// 连接阶段 git 尚无真实百分比 → 不显示「0%」这种假精确；完成态只留「拉取完成」。
const pullStatusText = computed(() => {
  const p = pullProgress.value
  let phase: string
  switch (p.phase) {
    case 'receiving': phase = t('repository.pullPhase.receiving'); break
    case 'resolving': phase = t('repository.pullPhase.resolving'); break
    case 'counting': phase = t('repository.pullPhase.counting'); break
    case 'compressing': phase = t('repository.pullPhase.compressing'); break
    case 'done': phase = t('repository.pullPhase.done'); break
    default: phase = t('repository.pullPhase.pulling')
  }
  if (p.phase === 'done') return phase
  const parts = [phase]
  if (p.percent > 0) parts.push(`${p.percent}%`)
  parts.push(...pullStats.value)
  return parts.join(' · ')
})

// ===== 底部状态栏：方案 A —— 严格一行文字，按模式整行替换 =====
// ① progress：拉取等临时任务进行中，优先占用整行（零延迟，不编造 0%）；
// ② alert：有冲突文件，整行转红（提交守卫要求冲突跨视图常驻可见）；
// ③ idle：仓库名 · 工作区摘要，跨视图常驻。
// 刻意不放分支名 / ↑↓ / 上次拉取：工具栏药丸与状态弹窗已经有一份，不重复播报。
const statusBarMode = computed<'progress' | 'alert' | 'idle'>(() => {
  if (pullProgress.value.visible && pullStatusText.value) return 'progress'
  if (workingTreeCounts.value.conflict > 0) return 'alert'
  return 'idle'
})

const statusBarText = computed(() => {
  const mode = statusBarMode.value
  if (mode === 'progress') return pullStatusText.value
  // 未打开仓库：状态栏留白（容器仍常驻 26px，零布局跳动）
  if (!repoPath.value) return ''
  const parts = [repoName.value]
  // 状态扫描中 fileStatuses 还是空的，此时别急着报「工作区干净」——
  // FileList 用 :loading 守的是同一个误报，这里保持一致。
  if (!fileStatusLoading.value) {
    const c = workingTreeCounts.value
    if (mode === 'alert') {
      parts.push(t('repository.statusBar.conflicts', { n: c.conflict }))
    } else {
      const n = c.modified + c.untracked
      parts.push(n > 0
        ? t('repository.statusBar.changes', { n })
        : t('repository.statusBar.clean'))
    }
  }
  return parts.join(' · ')
})

// 进入拉取：重置进度并立即显示
function beginPullProgress() {
  pullProgress.value = { percent: 0, phase: '', detail: '', visible: true }
}

// 结束拉取：只有 success=true 才切到「拉取完成」态，状态栏文字多停留一会儿再淡出。
// 失败 / 分叉 / 冲突 / 无远程直接隐藏文字，绝不给出「已完成」的误导。
// 按钮解锁仍按原 600ms 节奏，与状态栏文字的停留时长解耦。
function finishPullProgress(success: boolean) {
  setTimeout(() => {
    isPulling.value = false
  }, 600)
  if (!success) {
    pullProgress.value.visible = false
    return
  }
  pullProgress.value = { percent: 100, phase: 'done', detail: '完成', visible: true }
  setTimeout(() => {
    pullProgress.value.visible = false
  }, 900)
}

// 解析本次推送的目标分支：优先使用显式传入的分支名（如分支面板右键），
// 其次读当前响应式状态，若仍为空则向后端实时查询一次 HEAD，避免刷新窗口期误报。
async function resolvePushBranch(explicitBranch?: unknown): Promise<string> {
  const explicit = typeof explicitBranch === 'string' ? explicitBranch.trim() : ''
  if (explicit) return explicit

  const known = currentBranch.value || branches.value.find(b => !b.is_remote && b.is_current)?.name || ''
  if (known) return known

  if (!repoPath.value) return ''
  try {
    const live = (await getCurrentBranch(repoPath.value)).trim()
    if (live) {
      currentBranch.value = live
      return live
    }
  } catch {
    // 忽略实时探测异常，由调用方按无当前分支兜底提示
  }
  return ''
}

// 工具栏/菜单「推送」默认推当前分支；分支面板右键菜单传入选中的本地分支。
// 有上游 → 推到上游分支；无上游 → 推到 origin（或第一个远程）的同名分支，
// 后端带 -u，推送成功后自动建立跟踪关系。
async function handlePush(branchName?: string, showRecoveryDialog = true) {
  if (!repoPath.value) {
    showToast(t('repository.noRepoOpen'), 'error')
    return
  }
  if (isPushing.value) return

  const branch = await resolvePushBranch(branchName)
  if (!branch) {
    showToast(t('repository.pushNoBranch'), 'error')
    return
  }
  if (!repoPath.value || isPushing.value) return

  isPushing.value = true
  try {
    const upstream = await getUpstream(repoPath.value, branch)
    let remote: string
    let remoteBranch: string
    if (upstream) {
      remote = upstream.remote
      remoteBranch = upstream.remote_branch
    } else {
      const remotes = await getRemotes(repoPath.value)
      if (remotes.length === 0) {
        showToast(t('repository.pushNoRemote'), 'error')
        return
      }
      remote = remotes.includes('origin') ? 'origin' : remotes[0]
      remoteBranch = branch
    }

    await pushChanges(repoPath.value, remote, branch, remoteBranch)
    showToast(t('repository.pushSuccess'), 'success')
    void refreshAfterPush(repoPath.value)
  } catch (e: any) {
    console.error('Push error:', e)
    const info = classifyPushError(typeof e === 'string' ? e : (e?.toString?.() || String(e)))
    // 分支右键入口始终只显示结果；其他入口在需要人工处理时提供恢复窗口。
    if (!showRecoveryDialog) {
      showToast(t('repository.pushFailed', { error: info.detail }), 'error')
    } else if (info.kind === 'credential') {
      pushDialogBranch.value = branch
      pushDialogAuthMode.value = true
      pushDialogError.value = ''
      showPushDialog.value = true
      showToast(t('repository.pushAuthRequired'), 'error')
    } else if (info.kind === 'non-ff') {
      pushDialogBranch.value = branch
      pushDialogAuthMode.value = false
      pushDialogError.value = info.detail
      showPushDialog.value = true
      showToast(t('repository.pushRejectedHint'), 'error')
    } else {
      showToast(t('repository.pushFailed', { error: info.detail }), 'error')
    }
  } finally {
    isPushing.value = false
  }
}

// 右键分支菜单：推送指定分支
function handlePushBranch(branchName: string) {
  void handlePush(branchName, false)
}

// 推送对话框内「拉取并推送」时拉取产生冲突：关闭弹窗后把冲突交给主窗口「变更文件」面板解决
function handlePullConflict(strategy: 'merge' | 'rebase') {
  pendingPullStrategy.value = strategy
  pullConflictActive.value = true
  refreshConflictList().then(() => {
    showToast(t('repository.pullConflictFiles', { n: conflictFiles.value.length }), 'error')
  })
}

// 右键分支菜单：创建分支（从当前 HEAD 创建，不切换）
async function handleCreateBranch(branchName: string) {
  if (!repoPath.value) return
  try {
    await createBranch(repoPath.value, branchName)
    await loadRepoData()
    showToast(t('repository.branchCreateSuccess', { branch: branchName }), 'success')
  } catch (e: any) {
    console.error('Create branch error:', e)
    showToast(t('repository.branchCreateFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

// 右键分支菜单：将指定分支合并到当前分支
async function handleMergeBranch(branchName: string) {
  if (!repoPath.value) return
  try {
    await mergeBranch(repoPath.value, branchName)
    await loadRepoData()
    showToast(t('repository.branchMergeSuccess', { branch: branchName, current: currentBranch.value }), 'success')
  } catch (e: any) {
    console.error('Merge branch error:', e)
    showToast(t('repository.branchMergeFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

// 右键分支菜单：重命名分支
async function handleRenameBranch(payload: { oldName: string; newName: string }) {
  if (!repoPath.value) return
  try {
    await renameBranch(repoPath.value, payload.oldName, payload.newName)
    await loadRepoData()
    showToast(t('repository.branchRenameSuccess', { old: payload.oldName, new: payload.newName }), 'success')
  } catch (e: any) {
    console.error('Rename branch error:', e)
    showToast(t('repository.branchRenameFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

// 右键分支菜单：删除分支（含可选的删跟踪引用 / 删远程分支）
async function handleDeleteBranch(payload: { name: string; deleteTracking: boolean; deleteRemote: boolean }) {
  if (!repoPath.value) return
  try {
    await deleteBranch(repoPath.value, payload.name, payload.deleteTracking, payload.deleteRemote)
    await loadRepoData()
    const parts = [payload.name]
    if (payload.deleteTracking) parts.push(t('repository.branchDeleteTracking'))
    if (payload.deleteRemote) parts.push(t('repository.branchDeleteRemote'))
    showToast(t('repository.branchDeleteSuccess', { detail: parts.join(' · ') }), 'success')
  } catch (e: any) {
    console.error('Delete branch error:', e)
    showToast(t('repository.branchDeleteFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

// 右键分支菜单：删除远程分支（从远端移除 + 可选删本地跟踪引用）
async function handleDeleteRemoteBranch(payload: { remote: string; remoteBranch: string; deleteTracking: boolean }) {
  if (!repoPath.value) return
  try {
    await deleteRemoteBranch(repoPath.value, payload.remote, payload.remoteBranch, payload.deleteTracking)
    await loadRepoData()
    const detail = payload.deleteTracking
      ? `${payload.remote}/${payload.remoteBranch} · ${t('repository.branchDeleteTracking')}`
      : `${payload.remote}/${payload.remoteBranch}`
    showToast(t('repository.branchDeleteSuccess', { detail }), 'success')
  } catch (e: any) {
    console.error('Delete remote branch error:', e)
    showToast(t('repository.branchDeleteFailed', { error: (typeof e === 'string' ? e : e?.toString?.() || String(e)) }), 'error')
  }
}

function handlePushed(payload?: { pulled?: boolean }) {
  void refreshAfterPush(repoPath.value, payload)
  showToast(t('repository.pushSuccess'), 'success')
}

/** 克隆成功回调：自动加入面板列表并打开该仓库 */
async function handleCloned(targetPath: string) {
  const cleanPath = sanitizePath(targetPath)
  // 加入面板列表（避免重复）
  if (!scannedProjects.value.some(p => p.path === cleanPath)) {
    const name = cleanPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || cleanPath
    scannedProjects.value.unshift({
      path: cleanPath,
      name,
      vcs_type: 'git',
    })
    localStorage.setItem(SCANNED_PROJECTS_KEY, JSON.stringify(scannedProjects.value))
  }
  // 打开新克隆的仓库
  showToast(t('repository.cloneSuccessOpening'), 'success')
  try {
    await openScannedProject({ path: cleanPath, name: '', vcs_type: 'git' })
  } catch (e) {
    showToast(t('repository.cloneSuccessOpenFailed', { error: String(e) }), 'error')
  }
}

function requestDeleteProject(project: ScannedProject) {
  projectToDelete.value = project
  showDeleteDialog.value = true
}

// 仓库面板右键「配置」：针对右键选中的仓库打开仓库配置对话框（与菜单栏「编辑-配置」共用）
function openRepoConfig(project: ScannedProject) {
  configRepoPath.value = project.path
  showRepoConfig.value = true
}

function confirmDeleteProject() {
  if (!projectToDelete.value) return
  const path = projectToDelete.value.path
  scannedProjects.value = scannedProjects.value.filter(p => p.path !== path)
  localStorage.setItem(SCANNED_PROJECTS_KEY, JSON.stringify(scannedProjects.value))

  if (repoPath.value === path) {
    repoPath.value = ''
    localStorage.removeItem(LAST_REPO_KEY)
  }
  showDeleteDialog.value = false
  projectToDelete.value = null
}

function cancelDeleteProject() {
  showDeleteDialog.value = false
  projectToDelete.value = null
}

async function refreshAll() {
  diffRequestSeq++ // 作废在途的 diff 请求，避免旧结果回填
  await loadRepoData(true) // 用户主动刷新：顺带补齐全部分支 ahead/behind
  selectedFiles.value = []
  selectedFileDiff.value = null
  fileViewMode.value = 'working-tree'
  currentCommitId.value = ''
  commitFiles.value = []
}

// 创建标签后只重拉提交列表刷新 refs 标记：不动选中提交 / 文件详情 / 视图模式，
// 避免用户在日志视图里打个标签就被踢回工作区。
async function refreshCommitsForRefs() {
  const path = repoPath.value
  if (!path) return
  try {
    const limit = Math.max(commits.value.length, 50)
    const fresh = await getCommits(path, limit, 0)
    if (repoPath.value !== path) return
    commits.value = fresh
    noMoreCommits.value = fresh.length < limit
    loadingMoreCommits.value = false
  } catch (e) {
    console.error('刷新提交日志失败:', e)
  }
}

// ===== 工作区文件自动刷新 =====

// 判断路径是否位于 .git 内部（git 自身的写操作会频繁触发事件，必须过滤，防止自刷新死循环）
function scheduleAutoRefresh() {
  // 门闩开启前（首个关键数据还没回来）抑制自动刷新：
  // 启动瞬间窗口 focus 事件、编辑器/fs 噪声都可能触发这里，
  // 若放行会与刚发出的首屏 IPC 抢磁盘 IO。首个数据回来即开门闩，抑制窗口很短。
  if (!firstScreenReady.value) return
  if (fsRefreshTimer) clearTimeout(fsRefreshTimer)
  fsRefreshTimer = setTimeout(() => {
    fsRefreshTimer = null
    refreshFileStatusesAuto()
  }, 800)
}

// 仅刷新文件状态（不动提交/日志视图），并清理已消失的选中项。
// 单飞 + 合并：编辑器保存时 fs 监听 / 窗口聚焦 / file-edited 事件可能在极短窗口内
// 连续触发多次刷新，并发执行会导致重复的 git status/diff 请求与多轮界面重渲染
//（表现为整片闪跳甚至短暂白屏）。这里保证同一时刻只有一次刷新在跑，
// 期间的新触发只置位 pending，结束后立即补跑一次拿到最终状态。
async function refreshFileStatusesAuto() {
  if (!repoPath.value) return
  if (autoRefreshInFlight) {
    autoRefreshPending = true
    return
  }
  autoRefreshInFlight = true
  const path = repoPath.value
  try {
    // 外部终端也可能继续/放弃 cherry-pick、revert 等操作，自动刷新时同步真实状态，
    // 避免按钮和冲突条停留在旧快照。
    const [statuses, state] = await Promise.all([
      getFileStatus(path, true),
      getOperationState(path),
    ])
    if (repoPath.value !== path) return
    applyOperationState(state)
    // 不做任何文件类型过滤：git 报什么就显示什么（新增/删除/修改一律展示）

    // 内容比对（与返回顺序无关）：path→status 映射完全一致则不重写，
    // 避免 git status --porcelain 对 rename/conflict/untracked 的分组排序在不同
    // 调用间抖动，导致误判"变了"而整片重写 fileStatuses、引发重渲染与界面闪跳
    // 比对 XY 双位：暂存/取消暂存时主 status 可能不变（MM → M_），
    // 只比 status 会导致分区不更新
    const prevStatusMap = new Map(fileStatuses.value.map(f => [f.path, `${f.status}|${f.staged_status}|${f.unstaged_status}`]))
    const unchanged =
      statuses.length === fileStatuses.value.length &&
      statuses.every(s => prevStatusMap.get(s.path) === `${s.status}|${s.staged_status}|${s.unstaged_status}`)

    if (!unchanged) {
      fileStatuses.value = statuses
    }

    // 只要有选中文件就刷新差异：工作区文件保存后即使状态字符串不变（仍是 modified），
    // 内容也已更新，必须刷新 diff 才能反映最新改动。
    // refreshPrimaryDiff 内部用 isSameDiff 判定，内容实质未变则跳过赋值，不重渲染、不闪烁。
    // 注意：此处绝不清理 selectedFiles / selectedFileDiff。
    // 编辑器保存文件时该文件会短暂从 git status 消失（temp 写 + rename / 写入中间态），
    // 若在此清空选中项与差异面板，DiffViewer 会误入「选择文件」空态、整片空白。
    // 选中文件只在用户主动操作 / 切库 / 切分支时清理。
    if (fileViewMode.value === 'working-tree' && selectedFiles.value.length > 0) {
      await refreshPrimaryDiff()
    }
  } catch (e) {
    console.warn('自动刷新文件状态失败:', e)
  } finally {
    autoRefreshInFlight = false
    if (autoRefreshPending) {
      autoRefreshPending = false
      refreshFileStatusesAuto()
    }
  }
}

async function refreshPrimaryDiff() {
  const path = primarySelectedFile.value
  if (!repoPath.value || !path) return
  diffAutoScroll.value = false // 自动刷新：保持差异面板滚动位置不变
  const seq = ++diffRequestSeq
  try {
    const [diff, hunks] = await Promise.all([
      getFileDiff(repoPath.value, path, undefined, selectedFileStaged.value),
      getFileHunks(repoPath.value, path, selectedFileStaged.value),
    ])
    if (seq !== diffRequestSeq) return
    // 结构异常（如 Rust 端返回了不符合预期的 diff）直接保留旧 diff，
    // 避免把坏数据喂给 DiffViewer 触发渲染错误、进而因无 errorHandler 而整窗白屏
    if (!isValidDiff(diff)) return
    // 内容未变化则跳过赋值，避免 DiffViewer 无谓重渲染；hunk 指纹仍需单独更新。
    if (!isSameDiff(selectedFileDiff.value, diff)) {
      selectedFileDiff.value = diff
    }
    selectedFileHunks.value = hunks
  } catch (e) {
    if (seq !== diffRequestSeq) return
    // 自动刷新（diffAutoScroll=false）时即使读取失败也保留旧 diff，
    // 避免 DiffViewer 误入「选择文件」空态造成整片空白闪烁；
    // 仅在用户主动切换文件（diffAutoScroll=true）时才允许置空
    if (diffAutoScroll.value === false) return
    if (isSameDiff(selectedFileDiff.value, null)) return
    selectedFileDiff.value = null
    selectedFileHunks.value = null
  }
}

async function startFileWatcher() {
  stopFileWatcher()
  if (!repoPath.value) return
  try {
    // ⚠️ 关键：必须用 watchImmediate，不要用 watch！
    // plugin-fs 前端包 watch() 默认 delayMs=2000，会走 notify_debouncer_full 分支，
    // 其 RecommendedCache 用 walkdir 递归扫描整个目录树构建缓存（含 node_modules
    // 8709 子目录/503M 文件），切库时阻塞 IPC 线程 ~14 秒。watchImmediate 走普通
    // RecommendedWatcher（内核驱动、O(1) 建立、不预扫描），防抖由前端 800ms 防抖承担。
    const { watchImmediate: fsWatch } = await import('@tauri-apps/plugin-fs')
    const opts = { recursive: true }
    try {
      unwatchFs = await fsWatch(repoPath.value, onFsEvent, opts)
    } catch (recErr) {
      // Win32 上递归 watch 偶发失败，退回非递归监听仓库根目录
      console.warn('递归文件监听失败，退回非递归监听:', recErr)
      unwatchFs = await fsWatch(repoPath.value, onFsEvent, { recursive: false })
    }
  } catch (e) {
    console.warn(
      '文件监听不可用，自动刷新降级为窗口聚焦刷新。若此警告反复出现，请完全退出 SnapGit 并重新运行 npm run tauri dev（Rust 端改动需要重启进程才生效）:',
      e,
    )
  }
}

function onFsEvent(event: unknown) {
  const ev = event as { paths?: string[]; kind?: unknown }
  const paths: string[] = ev?.paths || []
  // 过滤 .git 内部事件（git 自身写操作），防止自我刷新死循环
  if (paths.some(p => isGitInternalPath(p))) return
  // 若事件路径全部来自噪声目录（node_modules 等依赖/编译产物），直接跳过刷新。
  // ⚠️ 只跳过刷新触发，不剔除文件：临时文件仍会出现在变更列表里（仅不主动触发扫描）。
  if (paths.length > 0 && paths.every(p => isNoiseDir(p))) return
  // 过滤纯读取类事件（access/close）：VS Code 等编辑器保存文件时除写入外还会伴随
  // 大量读取/句柄关闭事件，内容并未变化，不应触发刷新与重渲染
  const kind = (ev as { kind?: unknown })?.kind
  if (
    kind &&
    typeof kind === 'object' &&
    !Array.isArray(kind) &&
    Object.keys(kind).length > 0 &&
    Object.keys(kind).every(k => k === 'access')
  ) {
    return
  }
  scheduleAutoRefresh()
}

function stopFileWatcher() {
  if (unwatchFs) {
    try { unwatchFs() } catch { /* ignore */ }
    unwatchFs = null
  }
  if (fsRefreshTimer) {
    clearTimeout(fsRefreshTimer)
    fsRefreshTimer = null
  }
}

function onWindowFocus() {
  // 兜底：窗口重新聚焦时也刷新一次。
  // 覆盖两类场景：1) 文件监听漏报；2) 文件监听不可用（如旧二进制缺 fs 插件）时，
  // 外部编辑器保存后切回本窗口的唯一刷新入口。
  // 注意：刷新内部已有状态比对与 diff 内容比对，数据未变不会重写、不会引起闪烁，
  // 因此这里对已选中文件的场景也照常刷新。
  if (repoPath.value) scheduleAutoRefresh()
}

// ===== 原生菜单栏事件（监听后端发射的 menu-action） =====
let unlistenMenuAction: (() => void) | null = null
// 编辑窗口保存文件后发射 file-edited，主窗口监听并刷新数据
let unlistenFileEdited: (() => void) | null = null
// 后端拉取进度事件（git fetch/pull 的百分比），实时驱动工具栏百分比展示
let unlistenPullProgress: (() => void) | null = null

function handleMenuAction(payload: any) {
  // 兼容三种来源：
  //   1) 直接传字符串 action（工具栏 / 前端 MenuBar emit）
  //   2) Tauri 原生菜单事件（Windows 前端也经 menu-action 转发）
  //      Tauri v2 原生菜单的 payload 是 { id: "..." }（不是 action）
  //   3) 嵌套 payload（某些版本的 Tauri 会再包一层）
  const action: string = typeof payload === 'string'
    ? payload
    : (payload?.payload?.action ?? payload?.action ??
       payload?.payload?.id ?? payload?.id ?? '')

  // macOS 原生菜单「编辑 → 语言」发出的 set-locale-<code>
  if (action.startsWith('set-locale-')) {
    const code = action.slice('set-locale-'.length)
    // locale 变化由统一 watch 发 menu-state，同步 macOS 菜单勾选态与文案
    setLocale(code)
    return
  }

  switch (action) {
    case 'open-repo':
      handleOpenRepo()
      break
    case 'clone-repo':
      showCloneDialog.value = true
      break
    case 'commit':
      handleCommitFromToolbar()
      break
    case 'amend':
      handleAmendLastCommit()
      break
    case 'push':
      handlePush()
      break
    case 'pull':
      handlePull()
      break
    case 'refresh':
      refreshAll()
      break
    case 'new-branch':
    case 'branch':
      branchPanelRef.value?.openCreateDialog()
      break
    case 'checkout-branch':
      showCheckoutBranch.value = true
      break
    case 'show-working-tree':
      branchComparison.value = null
      if (mainView.value === 'worktree') break
      mainView.value = 'worktree'
      refreshAll()
      break
    case 'show-log':
      branchComparison.value = null
      if (mainView.value === 'log') break
      mainView.value = 'log'
      break
    case 'toggle-submodules':
      showSubmodulePanel.value = !showSubmodulePanel.value
      break
    case 'toggle-tags':
      showTagsPanel.value = !showTagsPanel.value
      break
    case 'toggle-log-panel':
      // 与 LogView 自带折叠按钮、macOS「视图 → 提交日志面板」共用同一状态
      logCollapsed.value = !logCollapsed.value
      break
    case 'toggle-sidebar':
      leftPanelCollapsed.value = !leftPanelCollapsed.value
      break
    case 'repo-config':
      configRepoPath.value = repoPath.value
      showRepoConfig.value = true
      break
    case 'stash':
      handleStash()
      break
    case 'reset':
      openResetDialog()
      break
    case 'toggle-theme':
      toggleTheme()
      break
    case 'about':
      // 与 Windows 共用 shadcn Dialog，不再用浏览器原生 alert
      showAbout.value = true
      break
    default:
      // 未处理的菜单动作
      break
  }
}

async function setupMenuListener() {
  try {
    const { listen } = await import('@tauri-apps/api/event')
    unlistenMenuAction = await listen('menu-action', (event) => {
      handleMenuAction(event)
    })
    // 编辑窗口保存后只需刷新文件状态与差异面板（提交/分支/储藏不会因保存文件而变化，避免全量刷新导致界面闪跳）
    unlistenFileEdited = await listen('file-edited', () => {
      refreshFileStatusesAuto()
    })
    // 拉取进度：实时把后端推送的 git 百分比写入 pullProgress，由窗口底部状态栏的一行文字展示（拉取开始即显示，无延迟）。
    // done 事件直接忽略（双保险，后端已不再发）：完成态唯一来源是 finishPullProgress，
    // 否则 fetch/pull 各自的 done 会把「拉取完成」闪现多次、还可能在合并中途藏掉进度文字。
    // 百分比不再封顶 96%：那是「全宽 = 成功」的进度条遗留约束，文字里出现 96% 反而像卡住；
    // 现在阶段文案（正在接收对象 / 正在应用更新）本身就说明 100% 只是当前子阶段结束。
    unlistenPullProgress = await listen<{ percent: number; phase: string; detail: string }>(
      'pull-progress',
      (event) => {
        const { percent, phase, detail } = event.payload
        if (phase === 'done' || pullProgress.value.phase === 'done') return
        pullProgress.value.percent = Math.min(Math.max(percent, 0), 100)
        pullProgress.value.phase = phase
        pullProgress.value.detail = detail
      },
    )
  } catch (e) {
    console.warn('菜单事件监听失败：', e)
  }
}

// ===== 生命周期 =====
// 仓库切换时启停文件监听（打开仓库 / 切换到最近仓库都会设置 repoPath）
watch(repoPath, (path) => {
  if (path) {
    startFileWatcher()
  } else {
    stopFileWatcher()
  }
})

// ===== macOS 原生菜单状态同步 =====
// 单一 menu-state 事件携带完整快照：语言列表、当前语言、主题、侧边栏/子模块/提交日志面板显隐、当前视图，
// 以及按当前界面语言翻译好的菜单文案。后端 native_menu.rs 一次性对齐全部勾选态与文案；
// Windows/Linux 没有原生菜单，emit 无监听者、无害。
function syncNativeMenu() {
  const payload = buildMenuState({
    locale: locale.value,
    dark: theme.value === 'dark',
    sidebarCollapsed: leftPanelCollapsed.value,
    submodulesVisible: showSubmodulePanel.value,
    tagsVisible: showTagsPanel.value,
    logPanelVisible: !logCollapsed.value,
    view: mainView.value,
    t,
  })
  import('@tauri-apps/api/event').then(({ emit }) => emit('menu-state', payload))
}

// 任一状态变化都重发完整快照；启动时 onMounted 再发一次（含从 localStorage 恢复的偏好）。
// 语言变化同时会刷新 labels，原生菜单文案跟着界面语言切换。
watch([locale, theme, leftPanelCollapsed, showSubmodulePanel, showTagsPanel, logCollapsed, mainView], syncNativeMenu)

// 应用级快捷键：Windows/Linux 全量注册（菜单不标快捷键）；macOS 只保留 ⌘B，
// 其余 ⌘S/⇧⌘P/⇧⌘L/⌘R 由原生菜单 accelerator 派发，前端注册会导致执行两次。
function onAppShortcut(e: KeyboardEvent) {
  const action = matchShortcut(e, isMacOS)
  if (!action) return
  e.preventDefault()
  switch (action) {
    case 'toggle-sidebar':
      leftPanelCollapsed.value = !leftPanelCollapsed.value
      break
    case 'commit':
      if (repoPath.value && !isCommitting.value) handleCommitFromToolbar()
      break
    case 'push':
      if (repoPath.value && !isPushing.value) handlePush()
      break
    case 'pull':
      if (repoPath.value && !isPulling.value) handlePull()
      break
    case 'refresh':
      refreshAll()
      break
  }
}

// 子模块面板显隐：视图菜单切换后写入 localStorage（下次启动恢复）
watch(showSubmodulePanel, (v) => {
  try { localStorage.setItem(SUBMODULE_PANEL_KEY, v ? '1' : '0') } catch {}
})

// 标签面板显隐：同上，偏好跨重启保留
watch(showTagsPanel, (v) => {
  try { localStorage.setItem(TAGS_PANEL_KEY, v ? '1' : '0') } catch {}
})

// 视图切换联动侧边栏：历史视图的日志面板已在左侧，再显示侧边栏会挤占提交详情区，
// 所以进历史视图自动折叠、回工作视图自动展开（覆盖双击进历史、退出按钮、工具栏/菜单切换四条路径）
watch(mainView, (view) => {
  leftPanelCollapsed.value = view === 'log'
})

watch(repoPath, () => {
  branchComparison.value = null
  detailRequest.value = { tab: 'diff', seq: detailRequest.value.seq + 1 }
})

onMounted(() => {
  setupMenuListener()
  autoFetchTimer = setInterval(() => void runAutoFetch(), AUTO_FETCH_INTERVAL_MS)
  window.addEventListener('keydown', onAppShortcut)
  // 启动同步一次：恢复的语言/主题/面板偏好 + 真实语言列表 + 当前界面菜单文案
  syncNativeMenu()
  window.addEventListener('focus', onWindowFocus)

  // 优先：加载保存的扫描结果。缓存键存在即视为「有缓存」，绝不触发扫盘。
  const savedProjects = localStorage.getItem(SCANNED_PROJECTS_KEY)
  const hasCache = savedProjects !== null
  if (hasCache) {
    try { scannedProjects.value = sanitizeProjects(JSON.parse(savedProjects)) } catch {}
    console.log(`[SnapGit] 命中仓库缓存 ${scannedProjects.value.length} 个，跳过扫盘`)
    perfMark('onMounted 完成（仓库列表来自缓存，未扫盘）')
  } else {
    console.log('[SnapGit] 无仓库缓存，将后台扫描一次')
  }

  const lastRepo = localStorage.getItem(LAST_REPO_KEY)
  const isFirstLaunch = !localStorage.getItem(FIRST_LAUNCH_KEY)

  if (isFirstLaunch) {
    // 首次启动标记只置位一次，避免后续每次都默认打开首个仓库
    localStorage.setItem(FIRST_LAUNCH_KEY, '1')
  }

  // 有最近仓库：先加载它（不 await，UI 立即渲染，数据回来后响应式填充）
  if (lastRepo) {
    repoPath.value = lastRepo
    loadRepoData()
    void runAutoFetch(lastRepo)
  } else if (hasCache && scannedProjects.value.length > 0) {
    // 缺口修复：有扫描缓存但没有 lastRepo（例如清了最近仓库记录、或首次扫描刚写完缓存），
    // 旧逻辑既不扫盘也不打开任何仓库 → 三个面板永远空着。这里自动打开列表里的第一个 Git 仓库，
    // openScannedProject 会写回 lastRepo 并触发 loadRepoData。
    const firstGit = scannedProjects.value.find(p => p.vcs_type === 'git')
    if (firstGit) {
      perfMark(`缓存启动：自动打开首个仓库 ${firstGit.name}`)
      openScannedProject(firstGit).catch(e => console.error('[SnapGit] 缓存启动打开仓库失败:', e))
    }
  }

  // 扫描本地仓库：后台执行，绝不阻塞首屏。
  // 关键：只要 localStorage 中存在扫描缓存（hasCache），就绝不扫描，直接秒开；
  // 仅在「完全无缓存」（首次启动或清过缓存）时才后台扫一次，并默认打开第一个仓库。
  if (!hasCache) {
    // 首次启动且没有上次仓库：由 autoScanProjects 的事件回调在扫到第一个仓库时立刻打开，
    // 不再等全盘扫完才显示分支。有 lastRepo 的情况上面已走快路径，这里不重复打开。
    const shouldOpenFirst = isFirstLaunch && !localStorage.getItem(LAST_REPO_KEY)
    autoScanProjects(shouldOpenFirst)
      .catch((e) => console.error('[SnapGit] 仓库扫描失败:', e))
  }
})

onBeforeUnmount(() => {
  stopResizeBranchPanel()
  stopResizeCenter()
  stopResizeLeftPanel()
  window.removeEventListener('focus', onWindowFocus)
  window.removeEventListener('keydown', onAppShortcut)
  stopFileWatcher()
  if (diffLoadingTimer) {
    clearTimeout(diffLoadingTimer)
    diffLoadingTimer = null
  }
  if (switchTimer) {
    clearTimeout(switchTimer)
    switchTimer = null
  }
  if (unlistenMenuAction) {
    unlistenMenuAction()
    unlistenMenuAction = null
  }
  if (unlistenFileEdited) {
    unlistenFileEdited()
    unlistenFileEdited = null
  }
  if (unlistenPullProgress) {
    unlistenPullProgress()
    unlistenPullProgress = null
  }
  if (unlistenScanFound) {
    unlistenScanFound()
    unlistenScanFound = null
  }
  if (autoFetchTimer !== null) {
    clearInterval(autoFetchTimer)
    autoFetchTimer = null
  }
})
  return {
    LAST_REPO_KEY,
    FIRST_LAUNCH_KEY,
    SCANNED_PROJECTS_KEY,
    SUBMODULE_PANEL_KEY,
    isMacOS,
    repoPath,
    currentBranch,
    commits,
    loadingMoreCommits,
    noMoreCommits,
    branches,
    branchListReady,
    fileStatuses,
    fileStatusLoading,
    stashes,
    upstreamBranch,
    remoteUrl,
    lastPullTime,
    scannedProjects,
    isScanning,
    fileTrees,
    loadingFileTree,
    switchingPath,
    switchingShown,
    selectedFiles,
    selectedFileDiff,
    selectedFileHunks,
    isApplyingHunks,
    selectedFileStaged,
    primarySelectedFile,
    firstScreenReady,
    diffLoading,
    diffAutoScroll,
    fileViewMode,
    mainView,
    currentCommitId,
    commitFiles,
    detailRequest,
    branchComparison,
    displayedFiles,
    workingTreeCounts,
    repoName,
    isResizingBranchPanel,
    REPO_LIST_FLEX,
    isResizingCenter,
    isResizingLeftPanel,
    isResizingLogView,
    isResizingLogDetail,
    logCollapsed,
    showCommitDialog,
    commitMessage,
    committingFiles,
    isCommitting,
    amendLastCommit,
    showResetDialog,
    resetTarget,
    resetMode,
    isResetting,
    operationState,
    isContinuingOperation,
    showStashRenameDialog,
    stashRenameTarget,
    stashRenameMessage,
    isRenamingStash,
    showDeleteDialog,
    projectToDelete,
    checkoutError,
    checkoutTargetBranch,
    isCheckingOut,
    showStashDialog,
    stashMessage,
    stashIncludeUntracked,
    stashKeepIndex,
    isStashing,
    toastMessage,
    toastType,
    toastVisible,
    errorDialogVisible,
    errorMessage,
    showPushDialog,
    pushDialogBranch,
    pushDialogAuthMode,
    pushDialogError,
    showCloneDialog,
    showRepoConfig,
    configRepoPath,
    showCheckoutBranch,
    branchPanelRef,
    submodulePanelRef,
    showSubmodulePanel,
    showTagsPanel,
    showInitRepoDialog,
    pendingInitPath,
    initing,
    showNoRemoteDialog,
    showPullDivergedDialog,
    pullConflictActive,
    pendingPullStrategy,
    conflictFiles,
    showAddRemoteDialog,
    showWelcomeDialog,
    isPulling,
    isPushing,
    pullProgress,
    pullStats,
    pullStatusText,
    statusBarMode,
    statusBarText,
    NOISE_DIR_RE,
    switchTimer,
    unwatchFs,
    fsRefreshTimer,
    autoRefreshInFlight,
    autoRefreshPending,
    diffRequestSeq,
    diffLoadingTimer,
    centerStartY,
    centerStartFlex1,
    centerStartFlex2,
    centerStartTotalFlex,
    centerPanelHeight,
    centerResizeTarget,
    leftResizeStartX,
    leftResizeStartWidth,
    logViewStartX,
    logViewStartFlex1,
    logViewStartFlex2,
    logViewStartTotalFlex,
    logViewLayoutWidth,
    logDetailStartY,
    logDetailStartFlex1,
    logDetailStartFlex2,
    logDetailStartTotalFlex,
    logDetailAreaHeight,
    toastTimer,
    unlistenMenuAction,
    unlistenFileEdited,
    unlistenPullProgress,
    startDiffLoading,
    stopDiffLoading,
    startResizeBranchPanel,
    onResizeBranchPanelMove,
    stopResizeBranchPanel,
    startResizeCenter,
    onResizeCenterMove,
    stopResizeCenter,
    startResizeLeftPanel,
    onResizeLeftPanelMove,
    stopResizeLeftPanel,
    startResizeLogView,
    onResizeLogViewMove,
    stopResizeLogView,
    startResizeLogDetail,
    onResizeLogDetailMove,
    stopResizeLogDetail,
    startSwitchIndicator,
    stopSwitchIndicator,
    openScannedProject,
    openSubmodule,
    onSubmoduleChanged,
    sanitizePath,
    sanitizeProjects,
    autoScanProjects,
    handleOpenRepo,
    applyRepoInfo,
    confirmInitRepo,
    openAddRemoteDialog,
    onRemoteAdded,
    perfMark,
    loadRepoData,
    loadMoreCommits,
    loadStashes,
    loadUpstreamInfo,
    loadProjectFileTree,
    handleSelectFileFromTree,
    handleSelectFiles,
    showFileInsight,
    openBranchComparison,
    closeBranchComparison,
    handleOpenFile,
    openCommitHistory,
    fileNameOf,
    firstCommitFilePath,
    selectFirstCommitFile,
    handleSelectCommit,
    exitLogView,
    handleStageFiles,
    handleUnstageFiles,
    handleApplyHunks,
    handleDiscardFiles,
    requestCommitFiles,
    handleCommitFromToolbar,
    resolveCommitFiles,
    stageAndCommit,
    isNothingToCommit,
    handleCommitError,
    handleCommit,
    handleCommitAndPush,
    cancelCommit,
    handleAmendLastCommit,
    openResetDialog,
    cancelReset,
    confirmReset,
    handleCherryPickCommit,
    handleRevertCommit,
    resetCommitViewState,
    handleCheckoutBranch,
    handleCheckoutForce,
    handleCheckoutFastForward,
    handleCheckoutCancel,
    handleCheckoutRemote,
    handleCheckoutTag,
    handlePull,
    handlePullStrategy,
    refreshConflictList,
    finishPullResolve,
    abortPullResolve,
    handleStash,
    confirmStash,
    handleStashApply,
    handleStashDrop,
    handleStashPop,
    openStashRenameDialog,
    cancelStashRename,
    confirmStashRename,
    showToast,
    readSubmodulePanelVisible,
    beginPullProgress,
    finishPullProgress,
    handlePush,
    handlePushBranch,
    handlePullConflict,
    handleCreateBranch,
    handleMergeBranch,
    handleRenameBranch,
    handleDeleteBranch,
    handleDeleteRemoteBranch,
    handlePushed,
    handleCloned,
    requestDeleteProject,
    openRepoConfig,
    confirmDeleteProject,
    cancelDeleteProject,
    refreshAll,
    refreshCommitsForRefs,
    loadFullBranches,
    isGitInternalPath,
    isNoiseDir,
    scheduleAutoRefresh,
    refreshFileStatusesAuto,
    isSameDiff,
    isValidDiff,
    refreshPrimaryDiff,
    startFileWatcher,
    onFsEvent,
    stopFileWatcher,
    onWindowFocus,
    handleMenuAction,
    setupMenuListener,
    onAppShortcut,
    syncNativeMenu,
    showAbout,
    toggleTheme,
    t,
    locale,
    leftPanelWidth,
    branchPanelFlex,
    fileListFlex,
    diffAreaFlex,
    logAreaFlex,
    logPaneFlex,
    logDetailFlex,
    leftPanelCollapsed,
  }
}
