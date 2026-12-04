<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowLeftRight, GitCompareArrows, X } from 'lucide-vue-next'
import FileList from './FileList.vue'
import FileDetailPanel from './FileDetailPanel.vue'
import { compareBranches, getCompareFileDiff } from '../api/git'
import type { Branch, BranchCompareResult, FileDiff } from '../types'

const props = defineProps<{
  repoPath: string
  branches: Branch[]
  initialBase: string
  initialTarget: string
  fileListFlex: number
  diffAreaFlex: number
  logPaneFlex: number
  logDetailFlex: number
}>()

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'resize-log-view', mouseEvent: MouseEvent): void
  (event: 'resize-log-detail', mouseEvent: MouseEvent): void
  (event: 'toast', payload: { message: string; type: 'success' | 'error' }): void
  (event: 'open-commit', commitId: string): void
}>()

const { t } = useI18n()
const baseRef = ref(props.initialBase)
const targetRef = ref(props.initialTarget)
const result = ref<BranchCompareResult | null>(null)
const selectedPath = ref('')
const selectedFile = ref<{ path: string; old_path: string | null } | null>(null)
const selectedDiff = ref<FileDiff | null>(null)
const loading = ref(false)
const diffLoading = ref(false)
const error = ref('')
let requestSeq = 0
let diffSeq = 0

const branchOptions = computed(() => props.branches.map(branch => branch.name))
const fileStatuses = computed(() => result.value?.files.map(file => ({
  path: file.path,
  status: file.status,
  staged_status: '',
  unstaged_status: '',
})) || [])

async function loadComparison() {
  if (!props.repoPath || !baseRef.value || !targetRef.value) return
  const seq = ++requestSeq
  diffSeq++
  loading.value = true
  error.value = ''
  selectedPath.value = ''
  selectedFile.value = null
  selectedDiff.value = null
  try {
    const data = await compareBranches(props.repoPath, baseRef.value, targetRef.value)
    if (seq !== requestSeq) return
    result.value = data
    const first = data.files[0]
    if (first) await selectCompareFile(first.path)
  } catch (e) {
    if (seq === requestSeq) {
      result.value = null
      error.value = typeof e === 'string' ? e : String(e)
    }
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

async function selectCompareFile(path: string) {
  const data = result.value
  if (!data) return
  const file = data.files.find(item => item.path === path)
  if (!file) return
  const seq = ++diffSeq
  selectedPath.value = path
  selectedFile.value = file
  selectedDiff.value = null
  diffLoading.value = true
  try {
    // 文件列表是 merge-base → target；单文件 diff 必须使用同一基线，避免方向不一致。
    const diff = await getCompareFileDiff(
      props.repoPath,
      file.path,
      file.old_path,
      data.merge_base_commit_id || data.base_commit_id,
      data.target_commit_id,
    )
    if (seq === diffSeq) selectedDiff.value = diff
  } catch (e) {
    if (seq === diffSeq) emit('toast', { message: typeof e === 'string' ? e : String(e), type: 'error' })
  } finally {
    if (seq === diffSeq) diffLoading.value = false
  }
}

function swapRefs() {
  const previousBase = baseRef.value
  baseRef.value = targetRef.value
  targetRef.value = previousBase
}

watch([baseRef, targetRef], () => void loadComparison(), { immediate: true })
watch(() => [props.initialBase, props.initialTarget], ([base, target]) => {
  if (base !== baseRef.value) baseRef.value = base
  if (target !== targetRef.value) targetRef.value = target
})
</script>

<template>
  <section class="branch-compare">
    <header class="compare-header">
      <GitCompareArrows :size="14" class="header-icon" />
      <span class="compare-title">{{ t('compare.title') }}</span>
      <select v-model="baseRef" class="branch-select" :aria-label="t('compare.base')">
        <option v-for="name in branchOptions" :key="name" :value="name">{{ name }}</option>
      </select>
      <button type="button" class="compare-icon-btn" :title="t('compare.swap')" @click="swapRefs">
        <ArrowLeftRight :size="13" />
      </button>
      <select v-model="targetRef" class="branch-select" :aria-label="t('compare.target')">
        <option v-for="name in branchOptions" :key="name" :value="name">{{ name }}</option>
      </select>
      <span v-if="result" class="compare-summary">
        {{ t('compare.aheadBehind', { ahead: result.ahead, behind: result.behind }) }}
      </span>
      <span v-if="result?.has_more_commits" class="compare-more">{{ t('compare.commitLimit') }}</span>
      <button type="button" class="compare-icon-btn compare-close" :title="t('compare.close')" @click="emit('close')">
        <X :size="14" />
      </button>
    </header>

    <div v-if="error" class="compare-message error">{{ error }}</div>
    <div v-else-if="loading" class="compare-message">{{ t('compare.loading') }}</div>
    <div v-else-if="result && result.files.length === 0" class="compare-message">{{ t('compare.noChanges') }}</div>
    <div v-else-if="result" class="compare-layout">
      <div class="compare-commits" :style="{ flex: logPaneFlex }">
        <div class="compare-section-title">{{ t('compare.commits') }} · {{ result.commits.length }}</div>
        <div class="compare-commit-list">
          <div v-for="commit in result.commits" :key="commit.id" class="compare-commit" :title="commit.message">
            <span class="commit-id">{{ commit.id.slice(0, 7) }}</span>
            <span class="commit-message">{{ commit.message }}</span>
            <span class="commit-author">{{ commit.author }}</span>
          </div>
          <div v-if="result.commits.length === 0" class="compare-empty">{{ t('compare.noCommits') }}</div>
        </div>
      </div>
      <div class="resize-handle-col" @mousedown="emit('resize-log-view', $event)"></div>
      <div class="compare-detail" :style="{ flex: logDetailFlex }">
        <div class="compare-files" :style="{ flex: fileListFlex }">
          <FileList
            :files="fileStatuses"
            :selected-files="selectedPath ? [selectedPath] : []"
            view-mode="commit"
            @select-files="(paths: string[]) => paths[0] && selectCompareFile(paths[0])"
          />
        </div>
        <div class="resize-handle" @mousedown="emit('resize-log-detail', $event)"></div>
        <div class="compare-diff" :style="{ flex: diffAreaFlex }">
          <FileDetailPanel
            :repo-path="repoPath"
            :file-path="selectedPath"
            :diff="selectedDiff"
            :revision="result.target_commit_id"
            :loading="diffLoading"
            view-mode="commit"
            :old-label="t('compare.mergeBase', { id: (result.merge_base_commit_id || result.base_commit_id).slice(0, 7) })"
            :new-label="targetRef"
            @open-commit="emit('open-commit', $event)"
          />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.branch-compare { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; background: var(--bg-secondary); }
.compare-header { display: flex; align-items: center; gap: 6px; height: 34px; padding: 0 8px; box-sizing: border-box; background: var(--bg-toolbar); border-bottom: 1px solid var(--border-color); flex-shrink: 0; }
.header-icon { color: var(--accent-text); }
.compare-title { font-size: 11px; font-weight: 600; color: var(--text-secondary); white-space: nowrap; }
.branch-select { max-width: 180px; height: 24px; padding: 0 6px; border: 1px solid var(--border-color); border-radius: 4px; background: var(--bg-secondary); color: var(--text-primary); font-size: 11px; }
.compare-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 23px; height: 23px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--text-secondary); cursor: pointer; }
.compare-icon-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.compare-close { margin-left: auto; }
.compare-summary, .compare-more { color: var(--text-tertiary); font-size: 10px; white-space: nowrap; }
.compare-layout { display: flex; flex: 1; min-width: 0; min-height: 0; }
.compare-commits { display: flex; flex-direction: column; min-width: 220px; min-height: 0; border-right: 1px solid var(--border-color); }
.compare-section-title { height: 28px; line-height: 28px; padding: 0 8px; background: var(--bg-toolbar); border-bottom: 1px solid var(--border-color); color: var(--text-secondary); font-size: 10px; font-weight: 600; }
.compare-commit-list { flex: 1; overflow: auto; }
.compare-commit { display: grid; grid-template-columns: 52px minmax(0, 1fr); gap: 2px 6px; padding: 5px 8px; border-bottom: 1px solid var(--border-color); font-size: 11px; }
.compare-commit:hover { background: var(--bg-hover); }
.commit-id { color: var(--accent-text); font-family: var(--font-mono); grid-row: span 2; }
.commit-message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-primary); }
.commit-author { color: var(--text-tertiary); font-size: 10px; }
.compare-empty { padding: 16px 8px; color: var(--text-tertiary); font-size: 11px; }
.compare-detail { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.compare-files, .compare-diff { min-height: 0; overflow: hidden; }
.compare-diff { display: flex; flex-direction: column; }
.resize-handle-col { width: 1px; padding: 0 3px; margin: 0 -3px; background: var(--border-color); cursor: col-resize; flex-shrink: 0; }
.resize-handle { height: 1px; padding: 3px 0; margin: -3px 0; background: var(--border-color); cursor: ns-resize; flex-shrink: 0; }
.compare-message { display: flex; align-items: center; justify-content: center; flex: 1; padding: 24px; color: var(--text-tertiary); font-size: 12px; }
.compare-message.error { color: var(--color-del); white-space: pre-wrap; }
</style>
