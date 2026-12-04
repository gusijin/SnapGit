<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RotateCcw, TriangleAlert } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import type { ResetMode } from '../types'

const props = defineProps<{
  open: boolean
  target: string
  mode: ResetMode
  submitting: boolean
}>()

const emit = defineEmits<{
  (event: 'update:open', value: boolean): void
  (event: 'update:target', value: string): void
  (event: 'update:mode', value: ResetMode): void
  (event: 'confirm'): void
  (event: 'cancel'): void
}>()

const { t } = useI18n()
const hardArmed = ref(false)

watch(
  () => [props.open, props.target, props.mode],
  () => { hardArmed.value = false },
)

const modes: { value: ResetMode; title: string; description: string }[] = [
  { value: 'soft', title: 'Soft', description: 'softDesc' },
  { value: 'mixed', title: 'Mixed', description: 'mixedDesc' },
  { value: 'hard', title: 'Hard', description: 'hardDesc' },
]

const confirmLabel = computed(() => {
  if (props.mode === 'hard' && hardArmed.value) return t('repository.resetHardConfirm')
  return t('repository.resetConfirm')
})

function confirm() {
  if (props.submitting || !props.target.trim()) return
  if (props.mode === 'hard' && !hardArmed.value) {
    hardArmed.value = true
    return
  }
  emit('confirm')
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="max-w-[480px] gap-4 p-5">
      <DialogHeader class="gap-2">
        <div class="flex items-center gap-2">
          <div class="flex h-8 w-8 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
            <RotateCcw class="h-4 w-4" />
          </div>
          <DialogTitle class="text-[15px]">{{ t('repository.resetDialogTitle') }}</DialogTitle>
        </div>
        <DialogDescription class="text-xs">{{ t('repository.resetDialogDesc') }}</DialogDescription>
      </DialogHeader>

      <div class="grid gap-2">
        <Label for="reset-target" class="text-xs">{{ t('repository.resetTarget') }}</Label>
        <Input
          id="reset-target"
          :model-value="target"
          class="font-mono text-xs"
          placeholder="HEAD"
          @update:model-value="emit('update:target', String($event))"
        />
      </div>

      <div class="grid gap-2">
        <Label class="text-xs">{{ t('repository.resetMode') }}</Label>
        <button
          v-for="item in modes"
          :key="item.value"
          type="button"
          class="reset-mode-row"
          :class="{ active: mode === item.value, danger: item.value === 'hard' && mode === 'hard' }"
          @click="emit('update:mode', item.value)"
        >
          <span class="reset-mode-radio" :class="{ checked: mode === item.value }"></span>
          <span class="min-w-0">
            <span class="reset-mode-title">{{ t(`repository.reset${item.title}`) }}</span>
            <span class="reset-mode-desc">{{ t(`repository.${item.description}`) }}</span>
          </span>
        </button>
      </div>

      <div v-if="mode === 'hard'" class="reset-hard-warning">
        <TriangleAlert :size="15" class="shrink-0" />
        <p>{{ t('repository.resetHardWarning') }}</p>
      </div>

      <DialogFooter class="gap-2">
        <Button variant="outline" size="sm" :disabled="submitting" @click="emit('cancel')">
          {{ t('common.cancel') }}
        </Button>
        <Button
          :variant="mode === 'hard' ? 'destructive' : 'default'"
          size="sm"
          :disabled="submitting || !target.trim()"
          @click="confirm"
        >
          {{ submitting ? t('repository.resetting') : confirmLabel }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.reset-mode-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  width: 100%;
  padding: 9px 10px;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
}
.reset-mode-row:hover {
  background: var(--bg-hover);
}
.reset-mode-row.active {
  border-color: var(--brand-primary);
  background: var(--bg-active);
}
.reset-mode-row.danger {
  border-color: var(--color-del);
  background: color-mix(in srgb, var(--color-del) 8%, var(--bg-secondary));
}
.reset-mode-radio {
  width: 12px;
  height: 12px;
  margin-top: 2px;
  flex-shrink: 0;
  border: 1px solid var(--border-medium);
  border-radius: 50%;
}
.reset-mode-radio.checked {
  border: 3px solid var(--brand-primary);
}
.reset-mode-row.danger .reset-mode-radio.checked {
  border-color: var(--color-del);
}
.reset-mode-title {
  display: block;
  font-size: 12px;
  font-weight: 600;
}
.reset-mode-desc {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-muted);
}
.reset-hard-warning {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--color-del) 10%, var(--bg-secondary));
  color: var(--color-del);
  font-size: 11px;
  line-height: 1.5;
}
</style>
