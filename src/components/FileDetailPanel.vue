<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Fingerprint, GitCompare, History, X, ExternalLink, ChevronUp, ChevronDown, Plus, Minus } from 'lucide-vue-next'
import DiffViewer from './DiffViewer.vue'
import { getFileBlame, getFileHistory, getFileHistoryDiff } from '../api/git'
import { fileLang, tokenizeLine } from '../syntaxHighlight'
import type { BlameLine, FileDiff, FileHistoryEntry, FileHunkSnapshot } from '../types'

type DetailTab = 'diff' | 'blame' | 'history'

const props = withDefaults(defineProps<{
  repoPath: string
  filePath: string
  diff: FileDiff | null
  revision?: string
  loading?: boolean
  viewMode?: 'working-tree' | 'commit'
  autoScroll?: boolean
  staged?: boolean
  hunkSnapshot?: FileHunkSnapshot | null
  hunkLoading?: boolean
  requestedTab?: DetailTab
  requestSeq?: number
  oldLabel?: string
  newLabel?: string
}>(), {
  requestedTab: 'diff',
  requestSeq: 0,
})

const emit = defineEmits<{
  (event: 'apply-hunks', direction: 'stage' | 'unstage', headers: string[]): void
  (event: 'open-commit', commitId: string): void
}>()

const { t } = useI18n()
const activeTab = ref<DetailTab>('diff')
const blameLoading = ref(false)
const previewLoading = ref(false)
const error = ref('')
const blameLines = ref<BlameLine[]>([])
const historyEntries = ref<FileHistoryEntry[]>([])
const historyLoadingMore = ref(false)
const historyHasMore = ref(false)
const historyDiff = ref<FileDiff | null>(null)
const historyTarget = ref<FileHistoryEntry | null>(null)
const blameScrollTop = ref(0)
let blameSeq = 0
let historySeq = 0
let previewSeq = 0
const isLoading = computed(() => props.loading
  || (activeTab.value === 'blame' && blameLoading.value)
  || (activeTab.value === 'history' && (previewLoading.value || (historyLoadingMore.value && historyEntries.value.length === 0))))

const diffViewerRef = ref<InstanceType<typeof DiffViewer> | null>(null)
const diffFileName = computed(() => props.filePath.replace(/\\/g, '/').split('/').pop() || props.filePath)
const diffEolLabel = computed(() => diffViewerRef.value?.eolLabel || '')
const diffHunkCount = computed(() => diffViewerRef.value?.hunkCount || 0)
const diffNavLabel = computed(() => diffViewerRef.value?.navLabel || '')
const diffCanApplyHunks = computed(() => diffViewerRef.value?.canApplyHunks || false)
const diffSelectedHunkCount = computed(() => diffViewerRef.value?.selectedHunkCount || 0)

function stepDiffHunk(direction: 1 | -1) {
  diffViewerRef.value?.stepHunk(direction)
}
function applyDiffHunks() {
  diffViewerRef.value?.applySelectedHunks()
}

const shortId = (id: string) => id.slice(0, 7)
const formatTime = (seconds: number | string) => {
  const value = Number(seconds)
  return Number.isFinite(value) ? new Date(value * 1000).toLocaleString() : ''
}

// 追溯首列用紧凑时间（YYYY-MM-DD HH:mm），完整时间与提交信息放进 title。
function formatBlameTime(seconds: number | string) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return ''
  const d = new Date(value * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function blameTitle(line: BlameLine) {
  if (line.is_uncommitted) return `${t('fileDetail.uncommitted')} · ${line.summary || ''}`.trim()
  return `${formatTime(line.author_time)} · ${shortId(line.commit_id)} · ${line.author}${line.summary ? ' · ' + line.summary : ''}`
}

// 语法高亮与差异对比共用同一套 tokenizeLine / .tok-* 配色。
const blameLang = computed(() => fileLang(props.filePath))
function blameTokens(line: BlameLine) {
  return tokenizeLine(line.content || ' ', blameLang.value)
}

function resetDetailState() {
  blameSeq++
  historySeq++
  previewSeq++
  blameLoading.value = false
  previewLoading.value = false
  historyLoadingMore.value = false
  blameLines.value = []
  historyEntries.value = []
  historyDiff.value = null
  historyTarget.value = null
  error.value = ''
  historyHasMore.value = false
  blameScrollTop.value = 0
  if (activeTab.value === 'blame') void loadBlame()
  if (activeTab.value === 'history') void loadHistory(true)
}

watch(() => [props.filePath, props.revision], resetDetailState, { immediate: true })
watch(() => props.requestSeq, () => {
  // 新文件选择不能继续展示上一文件的历史提交差异。
  historyDiff.value = null
  historyTarget.value = null
  if (props.requestedTab) activeTab.value = props.requestedTab
})
watch(activeTab, (tab) => {
  error.value = ''
  if (tab !== 'history' && previewLoading.value) {
    previewSeq++
    previewLoading.value = false
  }
  if (tab === 'blame') void loadBlame()
  if (tab === 'history') void loadHistory(true)
})

async function loadBlame() {
  if (!props.repoPath || !props.filePath) return
  const seq = ++blameSeq
  blameLoading.value = true
  error.value = ''
  try {
    const lines = await getFileBlame(props.repoPath, props.filePath, props.revision)
    if (seq === blameSeq) blameLines.value = lines
  } catch (e) {
    if (seq === blameSeq) {
      blameLines.value = []
      error.value = typeof e === 'string' ? e : String(e)
    }
  } finally {
    if (seq === blameSeq) blameLoading.value = false
  }
}

async function loadHistory(reset = false) {
  if (!props.repoPath || !props.filePath || historyLoadingMore.value) return
  if (reset) {
    historyEntries.value = []
    historyHasMore.value = false
  } else if (!historyHasMore.value) {
    return
  }
  const seq = ++historySeq
  historyLoadingMore.value = true
  error.value = ''
  try {
    const entries = await getFileHistory(props.repoPath, props.filePath, 100, historyEntries.value.length, props.revision)
    if (seq !== historySeq) return
    historyEntries.value = reset ? entries : [...historyEntries.value, ...entries]
    historyHasMore.value = entries.length === 100
  } catch (e) {
    if (seq === historySeq) error.value = typeof e === 'string' ? e : String(e)
  } finally {
    if (seq === historySeq) historyLoadingMore.value = false
  }
}

function onHistoryScroll(e: Event) {
  const el = e.currentTarget as HTMLElement
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) void loadHistory()
}

async function previewHistory(entry: FileHistoryEntry) {
  if (!props.repoPath) return
  const seq = ++previewSeq
  previewLoading.value = true
  error.value = ''
  try {
    const diff = await getFileHistoryDiff(props.repoPath, props.filePath, entry.id)
    if (seq !== previewSeq) return
    historyDiff.value = diff
    historyTarget.value = entry
    activeTab.value = 'diff'
  } catch (e) {
    if (seq === previewSeq) error.value = typeof e === 'string' ? e : String(e)
  } finally {
    if (seq === previewSeq) previewLoading.value = false
  }
}

function retryCurrentTab() {
  if (activeTab.value === 'blame') void loadBlame()
  else if (activeTab.value === 'history') void loadHistory(historyEntries.value.length === 0)
}

function clearHistoryPreview() {
  historyDiff.value = null
  historyTarget.value = null
}

// Blame 固定行高虚拟滚动，避免大文件生成整份 DOM。
const ROW_HEIGHT = 20
const OVERSCAN = 30
const blameViewport = ref<HTMLElement | null>(null)
const blameViewportHeight = ref(600)
const blameWindow = computed(() => {
  const total = blameLines.value.length
  const start = Math.max(0, Math.min(Math.floor(blameScrollTop.value / ROW_HEIGHT) - OVERSCAN, Math.max(0, total - 1)))
  const count = Math.ceil(blameViewportHeight.value / ROW_HEIGHT) + OVERSCAN * 2
  return { start, end: Math.min(total, start + count) }
})
const visibleBlameLines = computed(() => blameLines.value.slice(blameWindow.value.start, blameWindow.value.end))
const blameTopPad = computed(() => blameWindow.value.start * ROW_HEIGHT)
const blameBottomPad = computed(() => (blameLines.value.length - blameWindow.value.end) * ROW_HEIGHT)

function measureBlame() {
  if (blameViewport.value) blameViewportHeight.value = blameViewport.value.clientHeight || 600
}
function onBlameScroll(e: Event) {
  blameScrollTop.value = (e.currentTarget as HTMLElement).scrollTop
}
function onBlameKeydown(e: KeyboardEvent) {
  if (!blameViewport.value) return
  if (e.key === 'ArrowDown') blameViewport.value.scrollTop += ROW_HEIGHT * 3
  else if (e.key === 'ArrowUp') blameViewport.value.scrollTop -= ROW_HEIGHT * 3
  else return
  e.preventDefault()
}

onMounted(() => {
  nextTick(measureBlame)
  window.addEventListener('resize', measureBlame)
})
onBeforeUnmount(() => window.removeEventListener('resize', measureBlame))
</script>

<template>
  <div class="file-detail-panel">
    <div class="detail-tabs">
      <button type="button" :class="{ active: activeTab === 'diff' }" @click="activeTab = 'diff'">
        <GitCompare :size="12" /> {{ t('fileDetail.diff') }}
      </button>
      <button type="button" :class="{ active: activeTab === 'blame' }" @click="activeTab = 'blame'">
        <Fingerprint :size="12" /> {{ t('fileDetail.blame') }}
      </button>
      <button type="button" :class="{ active: activeTab === 'history' }" @click="activeTab = 'history'">
        <History :size="12" /> {{ t('fileDetail.history') }}
      </button>
      <template v-if="activeTab === 'diff' && filePath">
        <span class="detail-file-name" :title="filePath">{{ diffFileName }}</span>
        <span v-if="diffEolLabel" class="detail-file-eol" :title="diffEolLabel">{{ diffEolLabel }}</span>
        <div v-if="diffCanApplyHunks" class="detail-hunk-apply">
          <span>{{ t('diffViewer.hunksSelected', { n: diffSelectedHunkCount }) }}</span>
          <button
            type="button"
            :title="staged ? t('diffViewer.unstageHunks') : t('diffViewer.stageHunks')"
            :disabled="diffSelectedHunkCount === 0 || hunkLoading"
            @click="applyDiffHunks"
          >
            <Minus v-if="staged" :size="11" />
            <Plus v-else :size="11" />
          </button>
        </div>
        <div v-if="diffHunkCount > 0" class="detail-diff-nav">
          <button type="button" :title="t('diffViewer.prevChange')" @click="stepDiffHunk(-1)">
            <ChevronUp :size="12" />
          </button>
          <span>{{ diffNavLabel }}</span>
          <button type="button" :title="t('diffViewer.nextChange')" @click="stepDiffHunk(1)">
            <ChevronDown :size="12" />
          </button>
        </div>
      </template>
    </div>

    <div v-if="historyTarget && activeTab === 'diff'" class="history-preview-bar">
      <span :title="historyTarget.message">{{ t('fileDetail.historyPreview', { id: shortId(historyTarget.id) }) }}</span>
      <button type="button" :title="t('fileDetail.openCommit')" @click="emit('open-commit', historyTarget.id)">
        <ExternalLink :size="12" />
      </button>
      <button type="button" :title="t('fileDetail.closePreview')" @click="clearHistoryPreview">
        <X :size="12" />
      </button>
    </div>

    <div v-if="error" class="detail-error">
      <span>{{ error }}</span>
      <button type="button" @click="retryCurrentTab">{{ t('fileDetail.retry') }}</button>
    </div>
    <div v-if="isLoading && (activeTab !== 'history' || historyEntries.length === 0)" class="detail-message">{{ t('fileDetail.loading') }}</div>

    <div v-show="activeTab === 'diff'" class="detail-content">
        <DiffViewer
          ref="diffViewerRef"
          :diff="historyDiff || diff"
          :file-path="filePath"
          :embedded-header="true"
          :loading="isLoading"
          :active="activeTab === 'diff'"
          :view-mode="viewMode"
          :auto-scroll="autoScroll"
          :staged="staged"
          :hunk-snapshot="hunkSnapshot"
          :hunk-loading="hunkLoading"
          :old-label="historyTarget ? t('fileDetail.parentCommit') : oldLabel"
          :new-label="historyTarget ? shortId(historyTarget.id) : newLabel"
          @apply-hunks="(direction, headers) => emit('apply-hunks', direction, headers)"
        />
      </div>

      <div v-show="activeTab === 'blame'" class="detail-content">
        <div v-if="!filePath" class="detail-message">{{ t('fileDetail.selectFile') }}</div>
        <div v-else-if="blameLines.length === 0" class="detail-message">{{ t('fileDetail.noBlame') }}</div>
        <div v-else ref="blameViewport" class="blame-viewport" tabindex="0" @scroll="onBlameScroll" @keydown="onBlameKeydown">
          <div class="blame-spacer" :style="{ height: blameTopPad + 'px' }"></div>
          <div v-for="line in visibleBlameLines" :key="line.line_number" class="blame-row" :title="line.summary">
            <button
              type="button"
              class="blame-time"
              :disabled="line.is_uncommitted"
              :title="blameTitle(line)"
              @click="!line.is_uncommitted && emit('open-commit', line.commit_id)"
            >
              {{ line.is_uncommitted ? t('fileDetail.uncommitted') : formatBlameTime(line.author_time) }}
            </button>
            <span class="blame-author" :title="`${line.author} · ${formatTime(line.author_time)}`">{{ line.author }}</span>
            <span class="blame-line-no">{{ line.line_number }}</span>
            <code class="blame-code"><span
              v-for="(tk, ti) in blameTokens(line)"
              :key="ti"
              :class="'tok-' + tk.type"
            >{{ tk.text }}</span></code>
          </div>
          <div class="blame-spacer" :style="{ height: blameBottomPad + 'px' }"></div>
        </div>
      </div>

      <div v-show="activeTab === 'history'" class="detail-content">
        <div v-if="!filePath" class="detail-message">{{ t('fileDetail.selectFile') }}</div>
        <div v-else-if="historyEntries.length === 0" class="detail-message">{{ t('fileDetail.noHistory') }}</div>
        <div v-else class="history-list" @scroll="onHistoryScroll">
          <button v-for="entry in historyEntries" :key="entry.id" type="button" class="history-row" @click="previewHistory(entry)">
            <span class="history-id">{{ shortId(entry.id) }}</span>
            <span class="history-message" :title="entry.message">{{ entry.message }}</span>
            <span class="history-author">{{ entry.author }}</span>
            <span class="history-date">{{ formatTime(entry.date) }}</span>
          </button>
          <div v-if="historyLoadingMore" class="history-more">{{ t('fileDetail.loading') }}</div>
        </div>
    </div>
  </div>
</template>

<style scoped>
.file-detail-panel { display: flex; flex: 1; flex-direction: column; width: 100%; min-height: 0; background: var(--bg-secondary); }
.detail-tabs { display: flex; align-items: center; gap: 2px; height: 30px; padding: 0 6px; box-sizing: border-box; background: var(--bg-toolbar); border-bottom: 1px solid var(--border-color); flex-shrink: 0; }
.detail-tabs button { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px; border: 0; border-radius: 4px; background: transparent; color: var(--text-secondary); font-size: 11px; cursor: pointer; }
.detail-tabs button:hover { background: var(--bg-hover); color: var(--text-primary); }
.detail-tabs button.active { background: var(--bg-active); color: var(--accent-text); }
.detail-file-name { min-width: 0; margin-left: 6px; padding-left: 8px; border-left: 1px solid var(--border-color); color: var(--text-secondary); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.detail-file-eol { flex-shrink: 0; color: var(--text-tertiary); font-size: 10px; white-space: nowrap; }
.detail-hunk-apply, .detail-diff-nav { display: flex; align-items: center; gap: 3px; flex-shrink: 0; color: var(--text-tertiary); font-size: 10px; white-space: nowrap; }
.detail-diff-nav { margin-left: auto; }
.detail-hunk-apply { margin-left: 8px; }
.detail-tabs button.nav-btn, .detail-hunk-apply button { display: inline-flex; align-items: center; justify-content: center; width: 19px; height: 19px; padding: 0; border: 0; border-radius: 3px; background: transparent; color: var(--text-secondary); }
.detail-tabs button.nav-btn:hover:not(:disabled), .detail-hunk-apply button:hover:not(:disabled) { background: var(--bg-hover); color: var(--text-primary); }
.detail-tabs button.nav-btn:disabled, .detail-hunk-apply button:disabled { color: var(--text-tertiary); cursor: default; }
.detail-content { flex: 1 1 auto; min-height: 0; overflow: hidden; }
.history-preview-bar { display: flex; align-items: center; gap: 6px; min-height: 26px; padding: 3px 8px; background: var(--bg-tertiary); border-bottom: 1px solid var(--border-color); color: var(--text-secondary); font-size: 11px; }
.history-preview-bar > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-preview-bar button { display: inline-flex; padding: 2px; border: 0; background: transparent; color: var(--text-secondary); cursor: pointer; }
.detail-message { display: flex; align-items: center; justify-content: center; height: 100%; padding: 20px; color: var(--text-tertiary); font-size: 12px; text-align: center; }
.detail-message.error { color: var(--color-del); white-space: pre-wrap; }
.detail-error { display: flex; align-items: center; gap: 8px; padding: 5px 8px; background: var(--danger-bg, rgba(244, 71, 71, 0.12)); color: var(--color-del); font-size: 11px; flex-shrink: 0; }
.detail-error span { flex: 1; min-width: 0; white-space: pre-wrap; }
.detail-error button { padding: 2px 7px; border: 1px solid currentColor; border-radius: 4px; background: transparent; color: inherit; cursor: pointer; }
.blame-viewport { height: 100%; overflow: auto; outline: none; padding: 6px 0; box-sizing: border-box; font-family: var(--font-mono); }
.blame-row { display: grid; grid-template-columns: 118px minmax(70px, 140px) 42px minmax(0, 1fr); align-items: center; height: 20px; font-size: 11px; line-height: 20px; }
.blame-row:hover { background: var(--bg-hover); }
.blame-time { height: 20px; padding: 0 6px; border: 0; background: transparent; color: var(--text-secondary); font: inherit; font-variant-numeric: tabular-nums; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.blame-time:hover:not(:disabled) { color: var(--accent-text); }
.blame-time:disabled { color: var(--text-tertiary); cursor: default; }
.blame-author { padding: 0 6px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.blame-line-no { padding-right: 8px; color: var(--text-tertiary); text-align: right; user-select: none; }
.blame-code { padding-left: 8px; color: var(--text-primary); white-space: pre; overflow: hidden; text-overflow: ellipsis; }
/* 语法高亮 token 颜色与 DiffViewer 保持一致（--syntax-* 随主题切换），只着色不铺背景 */
.tok-keyword  { color: var(--syntax-keyword); }
.tok-string   { color: var(--syntax-string); }
.tok-comment  { color: var(--syntax-comment); font-style: italic; }
.tok-number   { color: var(--syntax-number); }
.tok-function { color: var(--syntax-function); }
.tok-type     { color: var(--syntax-type); }
.tok-constant { color: var(--syntax-constant); }
.tok-plain    { color: var(--text-primary); }
.blame-spacer { pointer-events: none; }
.history-list { height: 100%; overflow: auto; padding: 4px 0; }
.history-row { display: grid; grid-template-columns: 58px minmax(0, 1fr) 100px 130px; align-items: center; gap: 8px; width: 100%; min-height: 26px; padding: 3px 8px; border: 0; background: transparent; color: var(--text-primary); font-size: 11px; text-align: left; cursor: pointer; }
.history-row:hover { background: var(--bg-hover); }
.history-id { color: var(--accent-text); font-family: var(--font-mono); }
.history-message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-author, .history-date { color: var(--text-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-more { padding: 8px; color: var(--text-tertiary); font-size: 11px; text-align: center; }
</style>
