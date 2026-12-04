<script setup lang="ts">
import type { Commit, FileDiff, FileHunkSnapshot, FileStatus, OperationKind } from '../../types'
import FileList from '../FileList.vue'
import LogView from '../LogView.vue'
import FileDetailPanel from '../FileDetailPanel.vue'
import BranchCompareView from '../BranchCompareView.vue'
import type { Branch } from '../../types'

defineProps<{
  mainView: 'worktree' | 'log'
  fileListFlex: number
  diffAreaFlex: number
  logAreaFlex: number
  logPaneFlex: number
  logDetailFlex: number
  logCollapsed: boolean
  repoPath: string
  commits: Commit[]
  selectedCommitId: string
  loadingMoreCommits: boolean
  noMoreCommits: boolean
  displayedFiles: FileStatus[]
  commitFiles: FileStatus[]
  selectedFiles: string[]
  fileStatusLoading: boolean
  pullConflictActive: boolean
  pullStrategy: 'merge' | 'rebase'
  selectedFileDiff: FileDiff | null
  selectedFileHunks: FileHunkSnapshot | null
  hunkLoading: boolean
  operationKind: OperationKind
  selectedFileStaged: boolean
  primarySelectedFile: string | null
  diffLoading: boolean
  fileViewMode: 'working-tree' | 'commit'
  diffAutoScroll: boolean
  detailRequest: { tab: 'diff' | 'blame' | 'history'; seq: number }
  branchComparison: { base: string; target: string } | null
  branches: Branch[]
}>()

const emit = defineEmits<{
  (event: 'update:logCollapsed', value: boolean): void
  (eventName: 'resize-center', event: MouseEvent, target: 'file-diff' | 'diff-log'): void
  (eventName: 'resize-log-view', event: MouseEvent): void
  (eventName: 'resize-log-detail', event: MouseEvent): void
  (event: 'select-files', paths: string[], area: 'staged' | 'working'): void
  (event: 'stage-files', paths: string[]): void
  (event: 'unstage-files', paths: string[]): void
  (event: 'apply-hunks', direction: 'stage' | 'unstage', headers: string[]): void
  (event: 'revert-commit', commitId: string): void
  (event: 'cherry-pick-commit', commitId: string): void
  (event: 'reset-to-commit', commitId: string): void
  (event: 'commit-files', paths: string[]): void
  (event: 'discard-files', paths: string[]): void
  (event: 'open-file', file: FileStatus): void
  (event: 'refresh'): void
  (event: 'resolve-conflicts'): void
  (event: 'abort-conflicts'): void
  (event: 'select-commit', id: string): void
  (event: 'open-history', id: string): void
  (event: 'load-more'): void
  (event: 'exit-log'): void
  (event: 'toast', payload: { message: string; type: 'success' | 'error' }): void
  (event: 'tag-created'): void
  (event: 'show-file-history', payload: { path: string; area: 'staged' | 'working' }): void
  (event: 'show-blame', payload: { path: string; area: 'staged' | 'working' }): void
  (event: 'close-branch-compare'): void
  (event: 'open-commit', commitId: string): void
}>()

const updateCollapsed = (value: boolean) => emit('update:logCollapsed', value)
const onSelectFiles = (paths: string[], area: 'staged' | 'working') => emit('select-files', paths, area)
</script>

<template>
  <section class="center-panel">
        <BranchCompareView
          v-if="branchComparison"
          :repo-path="repoPath"
          :branches="branches"
          :initial-base="branchComparison.base"
          :initial-target="branchComparison.target"
          :file-list-flex="fileListFlex"
          :diff-area-flex="diffAreaFlex"
          :log-pane-flex="logPaneFlex"
          :log-detail-flex="logDetailFlex"
          @close="emit('close-branch-compare')"
          @resize-log-view="emit('resize-log-view', $event)"
          @resize-log-detail="emit('resize-log-detail', $event)"
          @toast="emit('toast', $event)"
          @open-commit="emit('open-commit', $event)"
        />
        <!-- 工作区视图（默认三段式：文件列表 / 差异 / 提交日志） -->
        <template v-else-if="mainView === 'worktree'">
          <!-- 上部：修改的文件列表 -->
          <div class="file-list-area" :style="{ flex: fileListFlex }">
            <FileList 
              :files="displayedFiles"
              :selected-files="selectedFiles"
              :view-mode="fileViewMode"
              :loading="fileStatusLoading"
              :conflict-active="pullConflictActive"
              :operation-kind="operationKind"
              :pull-strategy="pullStrategy"
              @select-files="onSelectFiles"
              @stage-files="emit('stage-files', $event)"
              @unstage-files="emit('unstage-files', $event)"
              @commit-files="emit('commit-files', $event)"
              @discard-files="emit('discard-files', $event)"
              @open-file="emit('open-file', $event)"
              @refresh="emit('refresh')"
              @resolve-conflicts="emit('resolve-conflicts')"
              @abort-conflicts="emit('abort-conflicts')"
              @show-file-history="emit('show-file-history', $event)"
              @show-blame="emit('show-blame', $event)"
            />
          </div>
          <!-- 拖拉分隔条 -->
          <div class="resize-handle" @mousedown="emit('resize-center', $event, 'file-diff')"></div>
          <!-- 中部：差异查看器 -->
          <div class="diff-area" :style="{ flex: diffAreaFlex }">
            <FileDetailPanel
              :repo-path="repoPath"
              :diff="selectedFileDiff"
              :file-path="primarySelectedFile || ''"
              :loading="diffLoading"
              :view-mode="fileViewMode"
              :auto-scroll="diffAutoScroll"
              :staged="selectedFileStaged"
              :hunk-snapshot="selectedFileHunks"
              :hunk-loading="hunkLoading"
              :requested-tab="detailRequest.tab"
              :request-seq="detailRequest.seq"
              :revision="fileViewMode === 'commit' ? selectedCommitId : undefined"
              @apply-hunks="(direction, headers) => emit('apply-hunks', direction, headers)"
              @open-commit="emit('open-commit', $event)"
            />
          </div>
          <!-- 拖拉分隔条 -->
          <div class="resize-handle" @mousedown="emit('resize-center', $event, 'diff-log')"></div>
          <!-- 下部：提交日志 -->
          <div class="log-area" :style="{ flex: logCollapsed ? '0 0 30px' : logAreaFlex }">
            <LogView 
              :collapsed="logCollapsed" @update:collapsed="updateCollapsed"
              :repo-path="repoPath"
              :commits="commits"
              :selected-id="selectedCommitId"
              :loading-more="loadingMoreCommits"
              :no-more="noMoreCommits"
              :disable-single-click="true"
              @revert-commit="emit('revert-commit', $event)"
              @cherry-pick-commit="emit('cherry-pick-commit', $event)"
              @reset-to-commit="emit('reset-to-commit', $event)"
              @select-commit="emit('select-commit', $event)"
              @open-history="emit('open-history', $event)"
              @load-more="emit('load-more')"
              @toast="emit('toast', $event)"
              @tag-created="emit('tag-created')"
            />
          </div>
        </template>

        <!-- 提交历史视图：左侧日志 / 右侧提交详情（文件 + 差异） -->
        <template v-else>
          <div class="log-view-layout">
            <div class="log-pane" :style="{ flex: logCollapsed ? '0 0 32px' : logPaneFlex }">
              <LogView 
                :collapsed="logCollapsed" @update:collapsed="updateCollapsed"
                :collapse-to-side="true"
                :repo-path="repoPath"
                :commits="commits"
                :selected-id="selectedCommitId"
                :loading-more="loadingMoreCommits"
                :no-more="noMoreCommits"
              @select-commit="emit('select-commit', $event)"
              @open-history="emit('open-history', $event)"
              @load-more="emit('load-more')"
              @toast="emit('toast', $event)"
              @tag-created="emit('tag-created')"
              @revert-commit="emit('revert-commit', $event)"
              @cherry-pick-commit="emit('cherry-pick-commit', $event)"
              @reset-to-commit="emit('reset-to-commit', $event)"
              :show-exit-button="true"
              @exit-log="emit('exit-log')"
            />
            </div>
            <!-- 提交日志面板 ↔ 提交文件面板 左右拖拽分隔条 -->
            <div class="resize-handle-col" @mousedown="emit('resize-log-view', $event)"></div>
            <!-- 右侧：提交详情（复用现有组件与 diff 链路） -->
            <div class="commit-detail-area" :style="{ flex: logDetailFlex }">
              <div class="file-list-area" :style="{ flex: fileListFlex }">
                <FileList 
                  :files="commitFiles"
                  :selected-files="selectedFiles"
                  view-mode="commit"
                  @select-files="onSelectFiles"
                  @open-file="emit('open-file', $event)"
                  @refresh="emit('refresh')"
                  @show-file-history="emit('show-file-history', $event)"
                  @show-blame="emit('show-blame', $event)"
                />
              </div>
              <div class="resize-handle" @mousedown="emit('resize-log-detail', $event)"></div>
              <div class="diff-area" :style="{ flex: diffAreaFlex }">
                <FileDetailPanel
                  :repo-path="repoPath"
                  :diff="selectedFileDiff"
                  :file-path="primarySelectedFile || ''"
                  :loading="diffLoading"
                  view-mode="commit"
                  :auto-scroll="diffAutoScroll"
                  :revision="selectedCommitId"
                  :requested-tab="detailRequest.tab"
                  :request-seq="detailRequest.seq"
                  @open-commit="emit('open-commit', $event)"
                />
              </div>
            </div>
          </div>
        </template>
      </section>
</template>

<style src="./RepositoryWorkspace.css" scoped></style>
