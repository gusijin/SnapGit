<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import type { TagInfo, RemoteTagInfo } from '../types'
import {
  listTags, listRemoteTags, createTag, deleteTag, pushTag, fetchTags, getRemotes,
} from '../api/git'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Tooltip, TooltipContent, TooltipProvider, TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  Tag, Plus, RefreshCw, Download, MoreVertical, ChevronDown, ChevronRight,
  ArrowUpFromLine, Trash2, GitBranch,
} from 'lucide-vue-next'

const props = defineProps<{
  repoPath: string
  /** 首屏未就绪时挂起列表加载，避免与分支/提交日志抢磁盘 IO */
  deferLoad?: boolean
}>()
const emit = defineEmits<{
  (e: 'toast', payload: { message: string; type: 'success' | 'error' }): void
  /** 检出标签会改变 HEAD，交给父组件统一 refreshAll */
  (e: 'checkout', tagName: string): void
}>()

const { t } = useI18n()

// 默认折叠：不挤占左栏（与子模块面板一致），有标签也不自动展开，
// 尊重用户上次的选择；用户手动展开过就不再自动改。
const collapsed = ref(true)

const localExpanded = ref(true)
const remoteExpanded = ref(false)
const loading = ref(false)
const busy = ref(false)
const error = ref('')

const tags = ref<TagInfo[]>([])
const remotes = ref<string[]>([])
const selectedRemote = ref('')
const remoteTags = ref<RemoteTagInfo[]>([])
const remoteLoading = ref(false)
const remoteLoaded = ref(false)

const remoteTagNames = computed(() => new Set(remoteTags.value.map(r => r.name)))

function toErr(e: unknown): string {
  return typeof e === 'string' ? e : e instanceof Error ? e.message : String(e)
}

// ===== 加载 =====
async function loadList() {
  if (!props.repoPath) {
    tags.value = []
    return
  }
  loading.value = true
  error.value = ''
  try {
    tags.value = await listTags(props.repoPath)
  } catch (e) {
    error.value = toErr(e)
    tags.value = []
  } finally {
    loading.value = false
  }
}

async function loadRemotes() {
  if (!props.repoPath) {
    remotes.value = []
    selectedRemote.value = ''
    return
  }
  try {
    remotes.value = await getRemotes(props.repoPath)
    if (!remotes.value.includes(selectedRemote.value)) {
      selectedRemote.value = remotes.value[0] ?? ''
    }
    // 远端可能变了，允许下次展开时重新拉远程标签
    remoteLoaded.value = false
  } catch {
    remotes.value = []
    selectedRemote.value = ''
  }
}

async function loadRemoteList() {
  if (!props.repoPath || !selectedRemote.value) return
  remoteLoading.value = true
  try {
    remoteTags.value = await listRemoteTags(props.repoPath, selectedRemote.value)
    remoteLoaded.value = true
  } catch (e) {
    error.value = toErr(e)
    remoteTags.value = []
    remoteLoaded.value = true
  } finally {
    remoteLoading.value = false
  }
}

async function refresh() {
  await Promise.all([loadList(), loadRemotes()])
  if (remoteExpanded.value && selectedRemote.value) await loadRemoteList()
}

watch([() => props.repoPath, () => props.deferLoad], ([, deferred]) => {
  tags.value = []
  remoteTags.value = []
  error.value = ''
  remoteLoaded.value = false
  if (deferred) return
  void loadList()
  void loadRemotes()
}, { immediate: true })

defineExpose({ refresh })

function toggleCollapsed() {
  collapsed.value = !collapsed.value
  if (!collapsed.value && !remoteLoaded.value && remoteExpanded.value) void loadRemoteList()
}

function toggleRemoteGroup() {
  remoteExpanded.value = !remoteExpanded.value
  if (remoteExpanded.value && !remoteLoaded.value) void loadRemoteList()
}

// ===== 行操作菜单 =====
const menu = reactive<{
  visible: boolean
  x: number
  y: number
  tag: TagInfo | null
  remoteTag: RemoteTagInfo | null
}>({ visible: false, x: 0, y: 0, tag: null, remoteTag: null })

function openMenu(e: MouseEvent, tag: TagInfo) {
  e.preventDefault()
  e.stopPropagation()
  menu.tag = tag
  menu.remoteTag = null
  menu.x = Math.min(e.clientX, window.innerWidth - 180)
  menu.y = Math.min(e.clientY, window.innerHeight - 220)
  menu.visible = true
  document.addEventListener('mousedown', closeMenuOutside)
  document.addEventListener('keydown', onMenuKey)
}

function openRemoteMenu(e: MouseEvent, tag: RemoteTagInfo) {
  e.preventDefault()
  e.stopPropagation()
  menu.remoteTag = tag
  menu.tag = null
  menu.x = Math.min(e.clientX, window.innerWidth - 180)
  menu.y = Math.min(e.clientY, window.innerHeight - 160)
  menu.visible = true
  document.addEventListener('mousedown', closeMenuOutside)
  document.addEventListener('keydown', onMenuKey)
}

function closeMenu() {
  menu.visible = false
  menu.tag = null
  menu.remoteTag = null
  document.removeEventListener('mousedown', closeMenuOutside)
  document.removeEventListener('keydown', onMenuKey)
}

function closeMenuOutside(e: MouseEvent) {
  const el = document.getElementById('tag-row-menu')
  if (el && !el.contains(e.target as Node)) closeMenu()
}
function onMenuKey(e: KeyboardEvent) {
  if (e.key === 'Escape') closeMenu()
}
function onDocScroll() {
  if (menu.visible) closeMenu()
}

onMounted(() => document.addEventListener('scroll', onDocScroll, true))
onBeforeUnmount(() => {
  document.removeEventListener('scroll', onDocScroll, true)
  document.removeEventListener('mousedown', closeMenuOutside)
  document.removeEventListener('keydown', onMenuKey)
})

// ===== 操作 =====
async function runWithBusy(fn: () => Promise<string>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const message = await fn()
    emit('toast', { message, type: 'success' })
  } catch (e) {
    emit('toast', { message: toErr(e), type: 'error' })
  } finally {
    // 部分成功（如本地已删、远端删失败）也必须重拉列表，不能让 UI 继续显示已删除的本地标签
    await loadList()
    if (remoteExpanded.value) await loadRemoteList()
    busy.value = false
  }
}

// 创建
const showCreate = ref(false)
const newTagName = ref('')
const newTagMessage = ref('')
const newTagTarget = ref('')

function openCreateDialog() {
  closeMenu()
  newTagName.value = ''
  newTagMessage.value = ''
  newTagTarget.value = ''
  showCreate.value = true
}

function confirmCreate() {
  const name = newTagName.value.trim()
  if (!name) return
  showCreate.value = false
  void runWithBusy(async () => {
    await createTag(props.repoPath, name, newTagMessage.value, newTagTarget.value)
    return t('tagPanel.created', { name })
  })
}

// 删除
const showDelete = ref(false)
const deleteTarget = ref<TagInfo | null>(null)
const deleteRemoteTarget = ref<RemoteTagInfo | null>(null)
const deleteRemoteChecked = ref(false)

function askDelete(tag: TagInfo) {
  closeMenu()
  deleteTarget.value = tag
  deleteRemoteChecked.value = false
  showDelete.value = true
}

function confirmDelete() {
  const tag = deleteTarget.value
  const remoteTag = deleteRemoteTarget.value
  if (!tag && !remoteTag) return
  const alsoRemote = !!tag && deleteRemoteChecked.value && !!selectedRemote.value
  const remote = selectedRemote.value
  showDelete.value = false
  deleteTarget.value = null
  deleteRemoteTarget.value = null
  void runWithBusy(async () => {
    // 本地删除是主操作，勾选「同时删除远端」也必须删本地；
    // 先删本地再删远端，远端网络失败时至少本地已清掉（可在远端分组重试）。
    if (tag) {
      await deleteTag(props.repoPath, tag.name)
      if (alsoRemote) {
        try {
          await pushTag(props.repoPath, remote, tag.name, true)
        } catch (e) {
          throw new Error(t('tagPanel.localDeletedRemoteFailed', {
            name: tag.name, remote, error: toErr(e),
          }))
        }
      }
      return alsoRemote
        ? t('tagPanel.deletedRemote', { name: tag.name, remote })
        : t('tagPanel.deleted', { name: tag.name })
    }
    await pushTag(props.repoPath, remoteTag!.remote, remoteTag!.name, true)
    return t('tagPanel.deletedRemote', { name: remoteTag!.name, remote: remoteTag!.remote })
  })
}

// 删除远端标签（远程分组行菜单，本地无需先存在该标签）——同样走确认对话框
function askDeleteRemote() {
  const tag = menu.remoteTag
  closeMenu()
  if (!tag) return
  deleteTarget.value = null
  deleteRemoteTarget.value = tag
  showDelete.value = true
}

// 推送本地标签
function pushLocal() {
  const tag = menu.tag
  closeMenu()
  if (!tag || !selectedRemote.value) return
  void runWithBusy(async () => {
    await pushTag(props.repoPath, selectedRemote.value, tag.name, false)
    return t('tagPanel.pushed', { name: tag.name, remote: selectedRemote.value })
  })
}

// 拉取远程标签
function fetchRemote() {
  closeMenu()
  if (!selectedRemote.value) return
  void runWithBusy(async () => {
    await fetchTags(props.repoPath, selectedRemote.value)
    return t('tagPanel.fetched', { remote: selectedRemote.value })
  })
}

// 检出（游离 HEAD）
const showCheckout = ref(false)
const checkoutTarget = ref<TagInfo | null>(null)

function askCheckout(tag: TagInfo) {
  closeMenu()
  checkoutTarget.value = tag
  showCheckout.value = true
}

function confirmCheckout() {
  const tag = checkoutTarget.value
  showCheckout.value = false
  checkoutTarget.value = null
  if (tag) emit('checkout', tag.name)
}
</script>

<template>
  <section class="tag-panel" :class="{ collapsed }" @contextmenu.prevent>
    <!-- 组头：与子模块面板同一套 30px 标题栏 -->
    <header class="tg-header" @click="toggleCollapsed">
      <button class="tg-collapse" :title="collapsed ? t('submodule.expand') : t('submodule.collapse')">
        <ChevronDown v-if="!collapsed" :size="12" />
        <ChevronRight v-else :size="12" />
      </button>
      <Tag :size="13" class="tg-icon" />
      <span class="tg-title">{{ t('tagPanel.title') }}</span>
      <span v-if="tags.length" class="tg-count">{{ tags.length }}</span>
      <span class="tg-spacer" />

      <TooltipProvider v-if="!collapsed" :delay-duration="260">
        <div class="tg-actions" @click.stop>
          <Tooltip>
            <TooltipTrigger as-child>
              <button class="tg-btn" :disabled="busy" :title="t('tagPanel.create')" @click="openCreateDialog">
                <Plus :size="13" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{{ t('tagPanel.create') }}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger as-child>
              <button class="tg-btn" :disabled="busy" :title="t('tagPanel.refreshRemote')" @click="refresh">
                <RefreshCw :size="13" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{{ t('tagPanel.refreshRemote') }}</TooltipContent>
          </Tooltip>
        </div>
      </TooltipProvider>
    </header>

    <div v-show="!collapsed" class="tg-body">
      <div v-if="error" class="tg-error">{{ error }}</div>

      <!-- 本地标签 -->
      <div class="tg-group">
        <div class="tg-group-title" @click="localExpanded = !localExpanded">
          <ChevronRight v-if="!localExpanded" :size="12" class="tg-caret" />
          <ChevronDown v-else :size="12" class="tg-caret" />
          <span>{{ t('tagPanel.local') }}</span>
        </div>
        <div v-show="localExpanded">
          <div v-if="loading" class="tg-empty">{{ t('tagPanel.loading') }}</div>
          <div v-else-if="tags.length === 0" class="tg-empty">{{ t('tagPanel.empty') }}</div>
          <div
            v-for="tag in tags"
            v-else
            :key="tag.name"
            class="tg-row"
            @contextmenu="openMenu($event, tag)"
          >
            <Tag :size="12" class="tg-row-icon" />
            <span class="tg-name" :title="tag.message || tag.name">{{ tag.name }}</span>
            <span class="tg-kind">{{ tag.annotated ? t('tagPanel.annotated') : t('tagPanel.lightweight') }}</span>
            <code class="tg-sha">{{ tag.short_id }}</code>
            <button class="tg-more" :title="t('submodule.actions')" @click.stop="openMenu($event, tag)">
              <MoreVertical :size="14" />
            </button>
          </div>
        </div>
      </div>

      <!-- 远程标签：按需加载，不进首屏路径 -->
      <div class="tg-group">
        <div class="tg-group-title" @click="toggleRemoteGroup">
          <ChevronRight v-if="!remoteExpanded" :size="12" class="tg-caret" />
          <ChevronDown v-else :size="12" class="tg-caret" />
          <span>{{ t('tagPanel.remote') }}</span>
        </div>
        <div v-show="remoteExpanded">
          <div v-if="remotes.length === 0" class="tg-empty">{{ t('tagPanel.noRemote') }}</div>
          <template v-else>
            <div class="tg-remote-bar">
              <select v-model="selectedRemote" class="tg-select" @change="loadRemoteList">
                <option v-for="r in remotes" :key="r" :value="r">{{ r }}</option>
              </select>
              <TooltipProvider :delay-duration="260">
                <Tooltip>
                  <TooltipTrigger as-child>
                    <button class="tg-btn" :disabled="busy" :title="t('tagPanel.refreshRemote')" @click="loadRemoteList">
                      <RefreshCw :size="13" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{{ t('tagPanel.refreshRemote') }}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
            <div v-if="remoteLoading" class="tg-empty">{{ t('tagPanel.loading') }}</div>
            <div v-else-if="remoteTags.length === 0" class="tg-empty">{{ t('tagPanel.emptyRemote') }}</div>
            <div
              v-for="rt in remoteTags"
              v-else
              :key="`${rt.remote}/${rt.name}`"
              class="tg-row"
              @contextmenu="openRemoteMenu($event, rt)"
            >
              <Tag :size="12" class="tg-row-icon" />
              <span class="tg-name" :title="`${rt.remote}/${rt.name}`">{{ rt.name }}</span>
              <span v-if="remoteTagNames.has(rt.name)" class="tg-kind">{{ t('tagPanel.local') }}</span>
              <code class="tg-sha">{{ rt.commit_id.slice(0, 7) }}</code>
              <button class="tg-more" :title="t('submodule.actions')" @click.stop="openRemoteMenu($event, rt)">
                <MoreVertical :size="14" />
              </button>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- 行菜单 -->
    <div
      v-if="menu.visible"
      id="tag-row-menu"
      class="tg-menu"
      :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
      @click.stop
    >
      <template v-if="menu.tag">
        <button class="tg-menu-item" :title="t('tagPanel.checkoutTitle', { name: menu.tag.name })" @click="askCheckout(menu.tag!)">
          <GitBranch :size="14" /> {{ t('tagPanel.checkout') }}
        </button>
        <button
          class="tg-menu-item"
          :disabled="!selectedRemote"
          :title="selectedRemote ? t('tagPanel.pushTitle', { name: menu.tag.name, remote: selectedRemote }) : t('tagPanel.noRemote')"
          @click="pushLocal"
        >
          <ArrowUpFromLine :size="14" /> {{ t('tagPanel.push') }}
        </button>
        <div class="tg-menu-sep" />
        <button class="tg-menu-item tg-menu-danger" :title="t('tagPanel.deleteTitle', { name: menu.tag.name })" @click="askDelete(menu.tag!)">
          <Trash2 :size="14" /> {{ t('tagPanel.delete') }}
        </button>
      </template>
      <template v-else-if="menu.remoteTag">
        <button class="tg-menu-item" :title="t('tagPanel.fetchTitle', { remote: menu.remoteTag.remote })" @click="fetchRemote">
          <Download :size="14" /> {{ t('tagPanel.fetch') }}
        </button>
        <button class="tg-menu-item tg-menu-danger" @click="askDeleteRemote">
          <Trash2 :size="14" /> {{ t('tagPanel.delete') }}
        </button>
      </template>
    </div>

    <!-- 创建标签 -->
    <Dialog :open="showCreate" @update:open="showCreate = $event">
      <DialogContent class="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{{ t('tagPanel.createDialogTitle') }}</DialogTitle>
          <DialogDescription>{{ t('tagPanel.createDialogHint') }}</DialogDescription>
        </DialogHeader>
        <div class="grid gap-3 py-1">
          <div class="grid gap-1.5">
            <Label for="tag-name">{{ t('tagPanel.nameLabel') }}</Label>
            <Input id="tag-name" v-model="newTagName" :placeholder="t('tagPanel.namePlaceholder')" autofocus @keydown.enter="confirmCreate" />
          </div>
          <div class="grid gap-1.5">
            <Label for="tag-message">{{ t('tagPanel.messageLabel') }}</Label>
            <Input id="tag-message" v-model="newTagMessage" :placeholder="t('tagPanel.messagePlaceholder')" @keydown.enter="confirmCreate" />
          </div>
          <div class="grid gap-1.5">
            <Label for="tag-target">{{ t('tagPanel.targetLabel') }}</Label>
            <Input id="tag-target" v-model="newTagTarget" :placeholder="t('tagPanel.targetPlaceholder')" @keydown.enter="confirmCreate" />
          </div>
        </div>
        <DialogFooter class="!justify-end gap-2">
          <Button variant="outline" @click="showCreate = false">{{ t('tagPanel.cancel') }}</Button>
          <Button :disabled="!newTagName.trim() || busy" @click="confirmCreate">
            <Plus :size="14" /> {{ t('tagPanel.createBtn') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- 删除标签 -->
    <Dialog
      :open="!!deleteTarget || !!deleteRemoteTarget"
      @update:open="(v: boolean) => { if (!v) { deleteTarget = null; deleteRemoteTarget = null } }"
    >
      <DialogContent class="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{{ t('tagPanel.deleteDialogTitle') }}</DialogTitle>
          <DialogDescription>
            {{ t('tagPanel.deleteDialogDesc', { name: deleteTarget?.name || deleteRemoteTarget?.name || '' }) }}
          </DialogDescription>
        </DialogHeader>
        <p class="text-xs text-[var(--text-muted)]">
          {{ deleteRemoteTarget ? t('tagPanel.deleteRemoteDialogWarning') : t('tagPanel.deleteDialogWarning') }}
        </p>
        <label v-if="deleteTarget && remotes.length > 0" class="tg-check">
          <input type="checkbox" v-model="deleteRemoteChecked" />
          <span>{{ t('tagPanel.deleteRemote', { remote: selectedRemote }) }}</span>
        </label>
        <DialogFooter class="!justify-end gap-2">
          <Button variant="outline" :disabled="busy" @click="deleteTarget = null">{{ t('tagPanel.cancel') }}</Button>
          <Button variant="destructive" :disabled="busy" @click="confirmDelete">{{ t('tagPanel.deleteBtn') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- 检出标签 -->
    <Dialog :open="!!checkoutTarget" @update:open="(v: boolean) => { if (!v) checkoutTarget = null }">
      <DialogContent class="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{{ t('tagPanel.checkoutDialogTitle') }}</DialogTitle>
          <DialogDescription>
            {{ t('tagPanel.checkoutDialogDesc', { name: checkoutTarget?.name || '' }) }}
          </DialogDescription>
        </DialogHeader>
        <p class="text-xs text-[var(--text-muted)]">{{ t('tagPanel.checkoutDialogHint') }}</p>
        <DialogFooter class="!justify-end gap-2">
          <Button variant="outline" @click="checkoutTarget = null">{{ t('tagPanel.cancel') }}</Button>
          <Button @click="confirmCheckout">{{ t('tagPanel.checkoutConfirm') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>

<style scoped>
.tag-panel {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  max-height: 40%;
  overflow: hidden;
  border-top: 1px solid var(--border-color);
  background-color: var(--bg-secondary);
}
.tag-panel.collapsed { max-height: none; }

.tg-header {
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
  cursor: pointer;
  user-select: none;
  flex: 0 0 auto;
}
.tg-collapse {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
}
.tg-icon { color: var(--accent-text); flex-shrink: 0; }
.tg-title { font-size: 11px; font-weight: 600; color: var(--text-secondary); }
.tg-count {
  font-size: 10px;
  color: var(--text-tertiary);
  background: var(--bg-tertiary);
  border-radius: 8px;
  padding: 1px 6px;
  flex-shrink: 0;
}
.tg-spacer { flex: 1 1 auto; }
.tg-actions { display: flex; gap: 2px; }
.tg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 4px;
  border: none;
  background: none;
  color: var(--text-secondary);
  cursor: pointer;
}
.tg-btn:hover:not(:disabled) { background: var(--bg-tertiary); color: var(--text-primary); }
.tg-btn:disabled { opacity: 0.45; cursor: default; }

.tg-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 2px 0 6px; }
.tg-empty { padding: 10px 12px; font-size: 12px; color: var(--text-muted, #64748b); }
.tg-error {
  margin: 6px 10px;
  padding: 6px 8px;
  font-size: 12px;
  color: var(--color-del, #ef4444);
  background: var(--bg-add, rgba(239, 68, 68, 0.06));
  border-radius: 4px;
  word-break: break-word;
}

.tg-group + .tg-group { border-top: 1px solid var(--border-light); }
.tg-group-title {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 12px;
  font-size: 10px;
  color: var(--text-secondary);
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  cursor: pointer;
  user-select: none;
}
.tg-caret { flex-shrink: 0; color: var(--text-tertiary); }

.tg-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px 5px 12px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: default;
}
.tg-row:hover { background: var(--bg-hover); color: var(--text-primary); }
.tg-row-icon { flex-shrink: 0; color: var(--text-tertiary); }
.tg-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: Consolas, Monaco, monospace;
}
.tg-kind {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-tertiary);
}
.tg-sha {
  flex-shrink: 0;
  font-size: 10px;
  font-family: Consolas, Monaco, monospace;
  color: var(--text-tertiary);
}
.tg-more {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 4px;
  border: none;
  background: none;
  color: var(--text-muted, #64748b);
  cursor: pointer;
  opacity: 0;
}
.tg-row:hover .tg-more { opacity: 1; }
.tg-more:hover { background: var(--bg-primary, #fff); color: var(--text-strong, #0f172a); }

.tg-remote-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px 6px 12px;
}
.tg-select {
  flex: 1 1 auto;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  font-size: 11px;
  color: var(--text-primary);
  background: var(--bg-primary, #fff);
  border: 1px solid var(--border-medium);
  border-radius: 4px;
  outline: none;
}

.tg-menu {
  position: fixed;
  z-index: 1000;
  min-width: 160px;
  background: var(--bg-primary, #fff);
  border: 1px solid var(--border-light, #e2e8f0);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.18);
  padding: 4px;
}
.tg-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 7px 10px;
  font-size: 13px;
  color: var(--text-strong, #0f172a);
  background: none;
  border: none;
  border-radius: 5px;
  cursor: pointer;
}
.tg-menu-item:hover:not(:disabled) { background: var(--bg-tertiary, #eef2f7); }
.tg-menu-item:disabled { opacity: 0.45; cursor: default; }
.tg-menu-danger { color: var(--color-del, #ef4444); }
.tg-menu-danger:hover { background: var(--bg-add, rgba(239, 68, 68, 0.08)); }
.tg-menu-sep { height: 1px; background: var(--border-light, #e2e8f0); margin: 4px 2px; }

.tg-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-primary);
  cursor: pointer;
}
</style>
