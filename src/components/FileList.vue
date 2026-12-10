<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import type { FileStatus, OperationKind } from '../types'
// 文件类型图标映射统一从共享工具引入（与仓库面板文件树共用一套，保证风格一致）
import { getFileIcon } from '../utils/fileIcons'
import {
  CheckCircle2, Check, Plus, Trash2, RefreshCw, Files, Undo2, History, Fingerprint, Copy,
} from 'lucide-vue-next'

interface Props {
  files: FileStatus[]
  selectedFiles: string[]
  viewMode: 'working-tree' | 'commit' | 'log'
  // 变更文件扫描进行中（首屏分阶段加载时，git status 延后到分支/提交日志之后）：
  // 空列表在扫描期间显示「正在扫描变更文件…」，而非误报「工作区干净」
  loading?: boolean
  // 拉取产生的合并/变基是否仍在进行中（存在未完成的 pull 冲突）。
  // 仅 working-tree 视图使用：为 true 时在面板底部展示「冲突解决条」，
  // 提供「完成合并/继续变基」与「放弃」入口，替代原先的弹窗。
  conflictActive?: boolean
  // 当前 Git 操作类型，决定冲突解决条按钮文案。
  operationKind?: OperationKind
  // 兼容旧调用方；operationKind 缺省时回退到拉取策略。
  pullStrategy?: 'merge' | 'rebase' | null
}

const props = defineProps<Props>()
const emit = defineEmits(['select-files', 'stage-files', 'unstage-files', 'commit-files', 'discard-files', 'open-file', 'refresh', 'resolve-conflicts', 'abort-conflicts', 'show-file-history', 'show-blame'])

// 文件所属区域决定差异数据的来源：staged = HEAD vs index，working = index vs 工作区。
// MM（暂存后又改了工作区）会同时出现在两个区，靠这个标记区分单击/右键作用于哪一半。
type FileArea = 'staged' | 'working'
const { t } = useI18n()

const canContinueOperation = computed(() => props.operationKind !== 'unmerged')
const resolveLabel = computed(() => {
  switch (props.operationKind) {
    case 'rebase': return t('fileList.continueRebase')
    case 'cherry-pick': return t('fileList.continueCherryPick')
    case 'revert': return t('fileList.continueRevert')
    default: return t('fileList.finishMerge')
  }
})
const abortLabel = computed(() => {
  switch (props.operationKind) {
    case 'rebase': return t('fileList.abortRebase')
    case 'cherry-pick': return t('fileList.abortCherryPick')
    case 'revert': return t('fileList.abortRevert')
    default: return t('fileList.abortMerge')
  }
})

const pendingClickTimer = ref<number | null>(null)
const PENDING_CLICK_DELAY = 200

const fileListRef = ref<HTMLElement | null>(null)
const rightClickFile = ref<FileStatus | null>(null)
const rightClickArea = ref<FileArea>('working')
const showContextMenu = ref(false)
const contextMenuPos = ref({ x: 0, y: 0 })
const lastSelectedIndex = ref(-1)

// 当文件列表刷新（新增/删除/重排序）时钉住滚动位置（像素），
// 避免视口内容因列表结构变化而跳动或闪烁。
// 注：曾用"锚定首行 path 并滚回顶部"方案，但列表在首行上方增删文件时，
// 会把某个文件顶到视口顶部造成明显跳动；钉住 scrollTop 像素可彻底消除该跳变。
watch(() => props.files, () => {
  const el = fileListRef.value
  if (!el) return
  const prevTop = el.scrollTop
  lastSelectedIndex.value = -1
  nextTick(() => {
    const newEl = fileListRef.value
    if (newEl) newEl.scrollTop = prevTop
  })
})

function getStatusInfo(status: string): { color: string; textKey: string | null; bg: string } {
  switch (status) {
    case 'new':
    case 'untracked':
      return { color: 'var(--color-add)', textKey: 'fileList.statusNew', bg: 'var(--bg-add)' }
    case 'modified':
      return { color: 'var(--color-mod)', textKey: 'fileList.statusModified', bg: 'var(--bg-mod)' }
    case 'deleted':
      return { color: 'var(--color-del)', textKey: 'fileList.statusDeleted', bg: 'var(--bg-del)' }
    case 'conflict':
    case 'unmerged':
      return { color: 'var(--color-del)', textKey: 'fileList.statusConflict', bg: 'var(--bg-del)' }
    case 'renamed':
      return { color: 'var(--accent-primary)', textKey: 'fileList.statusRenamed', bg: 'var(--brand-bg)' }
    default:
      return { color: 'var(--text-tertiary)', textKey: null, bg: 'var(--bg-tertiary)' }
  }
}

function getFileName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || path
}

function getFilePathDir(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  parts.pop()
  return parts.join('/') || '.'
}

function isSelected(path: string): boolean {
  return props.selectedFiles.includes(path)
}

function scheduleSelectFile(file: FileStatus, event: MouseEvent, area: FileArea) {
  if (pendingClickTimer.value !== null) {
    window.clearTimeout(pendingClickTimer.value)
    pendingClickTimer.value = null
  }
  pendingClickTimer.value = window.setTimeout(() => {
    pendingClickTimer.value = null
    executeSelectFile(file, event, area)
  }, PENDING_CLICK_DELAY)
}

function executeSelectFile(file: FileStatus, event: MouseEvent, area: FileArea) {
  const files = sortedFiles.value
  const currentIndex = files.findIndex(f => f.path === file.path)
  const currentSelected = isSelected(file.path)
  const isShift = event.shiftKey
  const isCtrl = event.ctrlKey || event.metaKey

  let newSelected: string[]

  if (isShift && lastSelectedIndex.value >= 0) {
    // Shift+click: range selection from last selected to current
    const start = Math.min(lastSelectedIndex.value, currentIndex)
    const end = Math.max(lastSelectedIndex.value, currentIndex)
    newSelected = files.slice(start, end + 1).map(f => f.path)
  } else if (isCtrl || event.metaKey) {
    // Ctrl/Cmd+click: toggle single file
    newSelected = [...props.selectedFiles]
    if (currentSelected) {
      newSelected = newSelected.filter(p => p !== file.path)
    } else {
      newSelected.push(file.path)
    }
    lastSelectedIndex.value = currentIndex
  } else if (currentSelected) {
    // Click on already selected file: deselect it
    newSelected = props.selectedFiles.filter(p => p !== file.path)
    lastSelectedIndex.value = currentIndex
  } else {
    // Normal click on unselected file: select only this file
    newSelected = [file.path]
    lastSelectedIndex.value = currentIndex
  }

  emit('select-files', newSelected, area)
  fileListRef.value?.focus()
  closeContextMenu()
}

function handleOpenFile(file: FileStatus, event: MouseEvent, area: FileArea) {
  // 双击时取消待处理的单击选择，避免先选中再取消的闪烁
  if (pendingClickTimer.value !== null) {
    window.clearTimeout(pendingClickTimer.value)
    pendingClickTimer.value = null
  }
  // 提交历史文件：仅单击查看差异，双击不打开编辑（降级为选中并显示差异）
  // 工作区文件：未暂存区双击才打开编辑窗口。
  // 已暂存区的「右侧」是 index 快照，编辑保存却会写回工作区，两者不是同一个东西；
  // 单击已能查看暂存差异，要改内容先「取消暂存」。
  if (props.viewMode === 'working-tree') {
    if (area === 'working') emit('open-file', file)
  } else {
    executeSelectFile(file, event, area)
  }
  closeContextMenu()
}

function handleRightClick(e: MouseEvent, file: FileStatus, area: FileArea) {
  e.preventDefault()
  // 阻止冒泡到根元素的空白右键处理（否则会覆盖成"无目标文件"菜单）
  e.stopPropagation()
  // Right-click on an unselected file: select only that file first
  if (!isSelected(file.path)) {
    emit('select-files', [file.path], area)
    lastSelectedIndex.value = sortedFiles.value.findIndex(f => f.path === file.path)
  }
  rightClickFile.value = file
  rightClickArea.value = area
  showContextMenu.value = true
  contextMenuPos.value = { x: e.clientX, y: e.clientY }
}

/** 空白处右键：无目标文件，菜单只含「刷新」 */
function handleBlankRightClick(e: MouseEvent) {
  e.preventDefault()
  rightClickFile.value = null
  showContextMenu.value = true
  contextMenuPos.value = { x: e.clientX, y: e.clientY }
}

function handleRefresh() {
  emit('refresh')
  closeContextMenu()
}

/** 右键「复制相对路径」：多选且右键点在选中项上时复制全部选中项，否则只复制该项。 */
async function handleCopyRelativePath() {
  const file = rightClickFile.value
  if (!file) return

  const copyAll = isMultiSelected.value && props.selectedFiles.includes(file.path)
  const paths = copyAll
    ? sortedFiles.value.filter(f => props.selectedFiles.includes(f.path)).map(f => f.path)
    : [file.path]
  // git 路径统一用正斜杠，避免 Windows 反斜杠粘到 shell / issue 里
  const text = paths.map(p => p.replace(/\\/g, '/')).join('\n')

  closeContextMenu()
  try {
    await navigator.clipboard.writeText(text)
  } catch (e) {
    console.error('复制相对路径失败:', e)
  }
}

function closeContextMenu() {
  showContextMenu.value = false
  rightClickFile.value = null
}

function handleStage() {
  emit('stage-files', props.selectedFiles)
  closeContextMenu()
}

function handleUnstage() {
  emit('unstage-files', props.selectedFiles)
  closeContextMenu()
}

function handleCommitFile() {
  // 存在未解决冲突时禁止提交（提交守卫由「变更文件」面板内冲突条统一处理）
  if (hasConflicts.value) return
  emit('commit-files', props.selectedFiles)
  closeContextMenu()
}

function handleDiscard() {
  emit('discard-files', props.selectedFiles)
  closeContextMenu()
}

const sortedFiles = computed(() => {
  void props.viewMode
  return [...props.files].sort((a, b) => {
    const nameA = getFileName(a.path).toLowerCase()
    const nameB = getFileName(b.path).toLowerCase()
    return nameA.localeCompare(nameB)
  })
})

// 工作区分两组：已暂存（index 快照）与未暂存（工作区）。
// MM（暂存后又改了工作区）两边都要出现 —— 两个半区各有自己的差异，不能只显示一个。
// 冲突文件 staged_status 为空、unstaged_status='conflict'，自然留在未暂存区。
const fileGroups = computed<{ key: FileArea; files: FileStatus[] }[]>(() => {
  if (props.viewMode !== 'working-tree') return []
  const staged = sortedFiles.value.filter(f => !!f.staged_status)
  const unstaged = sortedFiles.value.filter(f => !f.staged_status || !!f.unstaged_status)
  const groups: { key: FileArea; files: FileStatus[] }[] = []
  if (staged.length > 0) groups.push({ key: 'staged', files: staged })
  if (unstaged.length > 0) groups.push({ key: 'working', files: unstaged })
  return groups
})

/** 分组内显示的状态：已暂存区看 X 位，未暂存区看 Y 位（未跟踪/冲突用主状态兜底） */
function displayStatus(file: FileStatus, area: FileArea): string {
  return area === 'staged' ? file.staged_status : (file.unstaged_status || file.status)
}

function selectAllFiles() {
  if (sortedFiles.value.length === 0) return
  emit('select-files', sortedFiles.value.map(f => f.path))
}

const isMultiSelected = computed(() => props.selectedFiles.length > 1)

// 当前列表中的冲突文件数（status 为 conflict / unmerged），用于面板内冲突条与提交守卫
const conflictCount = computed(() =>
  props.files.filter(f => f.status === 'conflict' || f.status === 'unmerged').length,
)
const hasConflicts = computed(() => conflictCount.value > 0)

// 拉取进度已上移到工具栏下沿的 2px 全宽线（见 ToolBar.vue），本面板不再承载进度展示。
</script>

<template>
  <div
    class="file-list"
    ref="fileListRef"
    tabindex="-1"
    @click.self="closeContextMenu"
    @contextmenu="handleBlankRightClick"
    @keydown.ctrl.a.prevent="selectAllFiles"
    @keydown.meta.a.prevent="selectAllFiles"
  >
    <div class="panel-header">
      <Files :size="13" class="header-icon" />
      <span v-if="viewMode === 'working-tree'">{{ t('fileList.changedFiles') }}</span>
      <span v-else>{{ t('fileList.commitFiles') }}</span>
      <span class="count" v-if="files.length > 0">{{ files.length }}</span>
      <span class="count" v-else-if="loading && viewMode === 'working-tree'">…</span>
      <span class="count" v-else>0</span>
      <span class="selected-count" v-if="selectedFiles.length > 0">{{ t('fileList.selected', { n: selectedFiles.length }) }}</span>
    </div>

    <!-- 拉取进度已上移到工具栏下沿的 2px 全宽线（ToolBar.vue），此处不再占位 -->

    <div v-if="sortedFiles.length === 0 && loading && viewMode === 'working-tree'" class="empty">
      <div class="spinner"></div>
      <p>{{ t('fileList.scanning') }}</p>
    </div>

    <div v-else-if="sortedFiles.length === 0" class="empty">
      <CheckCircle2 :size="44" class="empty-icon" />
      <p v-if="viewMode === 'working-tree'">{{ t('fileList.wsClean') }}</p>
      <p v-else>{{ t('fileList.noFileChanges') }}</p>
    </div>

    <div v-else class="file-list-content">
      <!-- 工作区视图：已暂存 / 未暂存 两组，各自展示 XY 位中属于自己的那一半 -->
      <template v-if="viewMode === 'working-tree'">
        <section v-for="group in fileGroups" :key="group.key" class="file-group">
          <div v-if="fileGroups.length > 1 || group.key === 'staged'" class="group-header">
            <span class="group-dot" :class="group.key"></span>
            <span class="group-title">{{ group.key === 'staged' ? t('fileList.stagedGroup') : t('fileList.unstagedGroup') }}</span>
            <!-- 只有一个分组时，总数已由面板标题展示，不再重复分组计数。 -->
            <span v-if="fileGroups.length > 1" class="group-count">{{ group.files.length }}</span>
          </div>
          <div
            v-for="file in group.files"
            :key="group.key + ':' + file.path"
            :data-path="file.path"
            :data-area="group.key"
            class="file-item"
            :class="{ selected: isSelected(file.path), conflict: displayStatus(file, group.key) === 'conflict' }"
            @click="scheduleSelectFile(file, $event, group.key)"
            @dblclick="handleOpenFile(file, $event, group.key)"
            @contextmenu="handleRightClick($event, file, group.key)"
          >
            <component :is="getFileIcon(getFileName(file.path))" :size="16" class="file-icon" />
            <div class="file-info">
              <span class="file-name">{{ getFileName(file.path) }}</span>
              <span :style="{ color: getStatusInfo(displayStatus(file, group.key)).color }" class="file-status">
                <template v-if="getStatusInfo(displayStatus(file, group.key)).textKey">{{ t(getStatusInfo(displayStatus(file, group.key)).textKey!) }}</template>
                <template v-else>{{ displayStatus(file, group.key) }}</template>
              </span>
              <span class="file-path">{{ getFilePathDir(file.path) }}</span>
            </div>
          </div>
        </section>
      </template>

      <!-- 提交历史视图：不分组，沿用原有列表 -->
      <template v-else>
        <div
          v-for="file in sortedFiles"
          :key="file.path"
          :data-path="file.path"
          class="file-item"
          :class="{ selected: isSelected(file.path), conflict: file.status === 'conflict' || file.status === 'unmerged' }"
          @click="scheduleSelectFile(file, $event, 'working')"
          @dblclick="handleOpenFile(file, $event, 'working')"
          @contextmenu="handleRightClick($event, file, 'working')"
        >
          <component :is="getFileIcon(getFileName(file.path))" :size="16" class="file-icon" />
          <div class="file-info">
            <span class="file-name">{{ getFileName(file.path) }}</span>
            <span :style="{ color: getStatusInfo(file.status).color }" class="file-status">
              <template v-if="getStatusInfo(file.status).textKey">{{ t(getStatusInfo(file.status).textKey!) }}</template>
              <template v-else>{{ file.status }}</template>
            </span>
            <span class="file-path">{{ getFilePathDir(file.path) }}</span>
          </div>
        </div>
      </template>
    </div>

    <!-- 面板内冲突解决条：拉取产生合并/变基冲突时显示，替代原先的弹窗。
         未解决前「完成合并/继续变基」禁用，必须在上方逐一点开解决；冲突全部解决后该按钮才可点击。 -->
    <div
      v-if="viewMode === 'working-tree' && conflictActive"
      class="conflict-banner"
      :class="{ resolved: !hasConflicts }"
    >
      <div class="cb-text">
        <span class="cb-title">{{ t('fileList.conflictBannerTitle') }}</span>
        <span class="cb-desc">
          <template v-if="hasConflicts">{{ t('fileList.conflictBannerDesc', { n: conflictCount }) }}</template>
          <template v-else>{{ t('fileList.conflictBannerResolved') }}</template>
        </span>
      </div>
      <div class="cb-actions">
        <template v-if="canContinueOperation">
          <button
            type="button"
            class="cb-btn cb-primary"
            :disabled="hasConflicts"
            @click="$emit('resolve-conflicts')"
          >
            {{ resolveLabel }}
          </button>
          <button
            type="button"
            class="cb-btn"
            @click="$emit('abort-conflicts')"
          >
            {{ abortLabel }}
          </button>
        </template>
        <span v-else class="cb-desc">{{ t('fileList.manualResolve') }}</span>
      </div>
    </div>

    <Teleport to="body">
      <div
        v-if="showContextMenu"
        class="context-menu"
        :style="{ left: contextMenuPos.x + 'px', top: contextMenuPos.y + 'px' }"
        @click.stop
      >
        <template v-if="rightClickFile && viewMode === 'working-tree'">
          <div :class="['menu-item', { disabled: hasConflicts }]" @click="handleCommitFile">
            <Check :size="14" class="menu-icon" />
            <span v-if="isMultiSelected">{{ t('fileList.commitSelected') }}</span>
            <span v-else>{{ t('fileList.commitThis') }}</span>
          </div>
          <!-- 按右键所在分区决定暂存还是取消暂存：已暂存文件再 git add 会把工作区新改动带进 index -->
          <div v-if="rightClickArea === 'working'" class="menu-item" @click="handleStage">
            <Plus :size="14" class="menu-icon" />
            <span v-if="isMultiSelected">{{ t('fileList.stageSelected') }}</span>
            <span v-else>{{ t('fileList.stageThis') }}</span>
          </div>
          <div v-else class="menu-item" @click="handleUnstage">
            <Undo2 :size="14" class="menu-icon" />
            <span v-if="isMultiSelected">{{ t('fileList.unstageSelected') }}</span>
            <span v-else>{{ t('fileList.unstageThis') }}</span>
          </div>
          <div v-if="rightClickArea === 'working'" class="menu-item danger" @click="handleDiscard">
            <Trash2 :size="14" class="menu-icon" />
            <span v-if="isMultiSelected">{{ t('fileList.discardSelected') }}</span>
            <span v-else>{{ t('fileList.discardThis') }}</span>
          </div>
          <div class="menu-divider"></div>
        </template>
        <template v-if="rightClickFile">
          <div class="menu-divider"></div>
          <div class="menu-item" @click="handleCopyRelativePath">
            <Copy :size="14" class="menu-icon" />
            <span v-if="isMultiSelected && selectedFiles.includes(rightClickFile.path)">{{ t('fileList.copySelectedPaths') }}</span>
            <span v-else>{{ t('fileList.copyRelativePath') }}</span>
          </div>
          <div class="menu-divider"></div>
          <div class="menu-item" @click="emit('show-blame', { path: rightClickFile.path, area: rightClickArea }); closeContextMenu()">
            <Fingerprint :size="14" class="menu-icon" />
            <span>{{ t('fileList.showBlame') }}</span>
          </div>
          <div class="menu-item" @click="emit('show-file-history', { path: rightClickFile.path, area: rightClickArea }); closeContextMenu()">
            <History :size="14" class="menu-icon" />
            <span>{{ t('fileList.showFileHistory') }}</span>
          </div>
        </template>
        <div class="menu-item" @click="handleRefresh">
          <RefreshCw :size="14" class="menu-icon" />
          <span>{{ t('fileList.refresh') }}</span>
        </div>
      </div>
      <div
        v-if="showContextMenu"
        class="context-mask"
        @click="closeContextMenu"
        @contextmenu.prevent="closeContextMenu"
      ></div>
    </Teleport>
  </div>
</template>

<style scoped>
.file-list {
  display: flex;
  flex-direction: column;
  height: 100%;
  background-color: var(--bg-secondary);
  border-right: 1px solid var(--border-color);
  min-height: 0;
  -webkit-user-select: none;
  -webkit-user-drag: none;
  user-select: none;
  outline: none;
}

.panel-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background-color: var(--bg-toolbar);
  border-bottom: 1px solid var(--border-color);
  font-size: 11px;
  color: var(--text-secondary);
  font-weight: 600;
  text-transform: uppercase;
  flex-shrink: 0;
}

.header-icon {
  color: var(--accent-text);
  flex-shrink: 0;
}

.count {
  font-size: 10px;
  padding: 1px 6px;
  background-color: var(--bg-tertiary);
  border-radius: 8px;
  color: var(--text-tertiary);
}

.selected-count {
  font-size: 10px;
  padding: 1px 6px;
  background-color: var(--accent-bg);
  border-radius: 8px;
  color: var(--accent-text);
  margin-left: auto;
}

.file-list-content {
  flex: 1;
  overflow: auto;
  min-height: 0;
}

/* 已暂存 / 未暂存 分组标题 */
.file-group {
  display: flex;
  flex-direction: column;
}

.file-group + .file-group {
  border-top: 1px solid var(--border-color);
}

.group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  background-color: var(--bg-toolbar);
  border-bottom: 1px solid var(--border-color);
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.02em;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.group-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.group-dot.staged {
  background-color: var(--color-add);
}

.group-dot.working {
  background-color: var(--color-mod);
}

.group-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.group-count {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 8px;
  background-color: var(--bg-tertiary);
  color: var(--text-tertiary);
}

.file-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  cursor: pointer;
  transition: background-color 0.1s;
}

.file-item:hover {
  background-color: var(--bg-hover);
}

.file-item.selected {
  background-color: var(--bg-selected);
}

.file-item.conflict .file-name {
  color: var(--color-del);
}

.file-icon {
  flex-shrink: 0;
  color: var(--text-tertiary);
}

.file-info {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 70px minmax(0, 1fr);
  gap: 0 12px;
  min-width: 0;
  align-items: center;
  flex: 1;
}

.file-name {
  font-size: 12px;
  color: var(--text-primary);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-status {
  font-size: 10px;
  font-weight: 600;
  font-family: Consolas, Monaco, monospace;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-path {
  font-size: 10px;
  color: var(--text-tertiary);
  font-family: Consolas, Monaco, monospace;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-muted);
  padding: 20px;
  min-height: 0;
}

.empty-icon {
  color: var(--text-muted);
  opacity: 0.55;
}

/* 扫描中加载指示器（与 DiffViewer .spinner 同款，保持视觉一致） */
.spinner {
  width: 26px;
  height: 26px;
  border: 3px solid var(--border-medium);
  border-top-color: var(--accent-primary);
  border-radius: 50%;
  animation: file-list-spin 0.8s linear infinite;
}

@keyframes file-list-spin {
  to { transform: rotate(360deg); }
}

.empty p {
  font-size: 13px;
  margin: 0;
}

/* 右键菜单 */
.context-menu {
  position: fixed;
  z-index: 9999;
  background-color: var(--bg-secondary);
  border: 1px solid var(--border-medium);
  border-radius: 6px;
  box-shadow: var(--shadow-dialog);
  padding: 4px 0;
  min-width: 160px;
  animation: fadeIn 0.1s ease-out;
}

@keyframes fadeIn {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}

.context-mask {
  position: fixed;
  inset: 0;
  z-index: 9998;
}

.menu-divider {
  height: 1px;
  margin: 4px 0;
  background-color: var(--border-light);
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 16px;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
  transition: background-color 0.1s;
}

.menu-item:hover {
  background-color: var(--bg-active);
  color: var(--text-bright);
}

.menu-item.danger {
  color: var(--danger-color, #f44747);
}

.menu-item.danger:hover {
  background-color: var(--danger-bg, rgba(244, 71, 71, 0.15));
  color: var(--danger-color, #f44747);
}

/* 面板底部冲突解决条（替代原有的拉取冲突弹窗，显示在「变更文件」面板内） */
.conflict-banner {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  background-color: var(--bg-del, rgba(239, 68, 68, 0.12));
  border-top: 1px solid var(--border-color);
}
.conflict-banner.resolved {
  background-color: var(--bg-add, rgba(34, 197, 94, 0.12));
}
.cb-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}
.cb-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-bright);
}
.cb-desc {
  font-size: 11px;
  color: var(--text-tertiary);
  line-height: 1.35;
}
.cb-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}
.cb-btn {
  font-size: 12px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--border-medium);
  background-color: var(--bg-secondary);
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.1s, opacity 0.1s;
}
.cb-btn:hover:not(:disabled) {
  background-color: var(--bg-hover);
  color: var(--text-bright);
}
.cb-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.cb-btn.cb-primary {
  border-color: var(--accent-primary, #3b82f6);
  color: var(--accent-primary, #3b82f6);
  background-color: transparent;
}
.cb-btn.cb-primary:hover:not(:disabled) {
  background-color: var(--bg-active);
}

/* 拉取进度样式已迁移到 ToolBar.vue 的 .global-pull-line（工具栏下沿 2px 全宽线） */

.menu-item.disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.menu-item.disabled:hover {
  background-color: transparent;
  color: var(--text-secondary);
}

.menu-icon {
  flex-shrink: 0;
  color: var(--text-tertiary);
}

.menu-item.danger .menu-icon {
  color: var(--danger-color, #f44747);
}
</style>
