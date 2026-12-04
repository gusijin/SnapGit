<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import type { FileDiff, FileHunkSnapshot, DiffLine, DiffSegment } from '../types'
import { fileLang, tokenizeLine } from '../syntaxHighlight'
import { changedRanges, markChangedTokens, type StyledToken } from '../diffTokens'
import {
  FileQuestion, CheckCircle2, GitCompare, History, Pencil, FileArchive, FileX,
  ChevronUp, ChevronDown, Check, Plus, Minus,
} from 'lucide-vue-next'

interface Props {
  diff: FileDiff | null
  filePath: string
  loading?: boolean
  viewMode?: 'working-tree' | 'commit'
  autoScroll?: boolean
  // staged=true：HEAD vs index；staged=false：index vs 工作区
  staged?: boolean
  hunkSnapshot?: FileHunkSnapshot | null
  hunkLoading?: boolean
  oldLabel?: string
  newLabel?: string
  active?: boolean
  embeddedHeader?: boolean
}

const props = defineProps<Props>()
const emit = defineEmits<{
  (event: 'apply-hunks', direction: 'stage' | 'unstage', headers: string[]): void
}>()
const { t } = useI18n()

const leftScrollRef = ref<HTMLElement | null>(null)
const rightScrollRef = ref<HTMLElement | null>(null)
const leftInnerRef = ref<HTMLElement | null>(null)
const rightInnerRef = ref<HTMLElement | null>(null)
const midBandsRef = ref<SVGElement | null>(null)

// 程序化回写会引发对端 scroll 回响，用「最近一次程序化写入的目标元素 + 120ms 窗口」吞掉，
// 避免 1:1 滚动同步下的乒乓回写。
let programmaticTarget: HTMLElement | null = null
let programmaticTime = 0

// 强制左右滚动容器 scrollHeight 一致：文件末尾存在「仅一侧有行」的 trailing newline / 空行差异时，
// 较短一侧会在 .side-inner 补 padding，使两侧可滚动高度相同，1:1 scrollTop 同步不会在某侧提前触底。
const BASE_INNER_PADDING = 10

function equalizeScrollHeights() {
  const leftEl = leftScrollRef.value
  const rightEl = rightScrollRef.value
  const leftInner = leftInnerRef.value
  const rightInner = rightInnerRef.value
  if (!leftEl || !rightEl || !leftInner || !rightInner) return

  // 先复位为 CSS 默认 padding，再测量「自然」scrollHeight，避免上一轮补偿残留叠加
  leftInner.style.paddingBottom = ''
  rightInner.style.paddingBottom = ''

  // 读 scrollHeight 会强制同步回流，复位立即生效
  const leftH = leftEl.scrollHeight
  const rightH = rightEl.scrollHeight
  if (leftH === rightH) return

  // 给较短一侧补 padding，使两侧可滚动高度一致（BASE_INNER_PADDING 为 CSS 默认值，diff 为差额）
  const diff = Math.abs(leftH - rightH)
  if (leftH < rightH) {
    leftInner.style.paddingBottom = `${BASE_INNER_PADDING + diff}px`
  } else {
    rightInner.style.paddingBottom = `${BASE_INNER_PADDING + diff}px`
  }
}

function syncScroll(source: 'left' | 'right') {
  const sourceEl = source === 'left' ? leftScrollRef.value : rightScrollRef.value
  const targetEl = source === 'left' ? rightScrollRef.value : leftScrollRef.value
  if (!sourceEl || !targetEl) return

  // 吞掉「我们刚程序化写入」触发回来的 scroll（对端回响），否则会反向改写源侧、产生错位
  if (programmaticTarget === sourceEl && performance.now() - programmaticTime < 120) {
    programmaticTarget = null
    return
  }

  // 查看面板左右两栏渲染同一份 renderLines（行数严格一致、每行固定 18px）。
  // equalizeScrollHeights() 已在 diff 渲染后补齐两侧可滚动高度，使 scrollHeight 一致，
  // 因此直接 1:1 拷贝 scrollTop 即可保证相同代码行永远在同一水平线。
  // ⚠️ 勿改用「锚定同步」（滚到上一处相同行才对齐）：两栏既然是同一份行模型，锚点钳制只会
  // 把对端停在上一锚点，在连续 add/delete 处让左右相同行错开数行
  // （古哥 2026-09-04 反馈过，已改 1:1 + 高度补齐，勿回退）。
  if (targetEl.scrollTop !== sourceEl.scrollTop) {
    programmaticTarget = targetEl
    programmaticTime = performance.now()
    targetEl.scrollTop = sourceEl.scrollTop
  }
  if (targetEl.scrollLeft !== sourceEl.scrollLeft) targetEl.scrollLeft = sourceEl.scrollLeft

  // 中间连接带图层跟随垂直滚动（用源侧真实 scrollTop，保证连接带不抖动）
  if (midBandsRef.value) {
    midBandsRef.value.style.transform = `translateY(${-sourceEl.scrollTop}px)`
  }
}

// 自动滚动到第一个变更行（异常位置）并高亮闪烁
// 仅在 autoScroll 为 true（用户主动切换文件）时滚动，自动刷新时保持滚动位置
const ROW_HEIGHT = 18 // 行高：与编辑文件对比（DiffEditor）一致
const firstChangeIdx = ref(-1)

// 虚拟滚动：超大 diff（数千到数万行）不再一次性渲染整份左右 DOM（会导致主线程长时间
// 停顿、整窗冻结），而是只渲染「可视窗口 + 上下缓冲」的行，用上下 spacer 撑开真实
// 滚动高度。用户滚动到哪、渲染到哪，滚动条位置与行号/差异色/概览标尺全部保持一致。
const OVERSCAN = 40          // 可视区外上/下各多渲染 40 行，滚动时减少空白闪烁
const VIEW_BUFFER = 20       // 可视窗口估算的额外余量（行）
const scrollTop = ref(0)
const viewportH = ref(0)

// 虚拟窗口切片参数：基于当前滚动位置 + 视口高度，算出现有渲染的 [start, end) 范围。
// ⚠️ start 必须 clamp 到 [0, total-1]：diff 刷新变短而 scrollTop 残留旧值（如从 2 万行
// 文件刷成 100 行）时，若不加 clamp 会算出 start > total、end < start，renderLines 兜底
// 显示前 200 行但 topPad = start×18 把内容顶飞到几千像素外。clamp 后窗口永远自洽。
function computeWindow(total: number): { start: number; end: number } {
  if (total <= 0) return { start: 0, end: 0 }
  const vh = viewportH.value || 600
  const visibleCount = Math.ceil(vh / ROW_HEIGHT) + VIEW_BUFFER
  const maxStart = Math.max(0, total - 1)
  const start = Math.min(Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN), maxStart)
  const end = Math.min(total, start + visibleCount + OVERSCAN * 2)
  return { start, end }
}

// 可视窗口 [start, end)（含 overscan），基于当前滚动位置 + 视口高度动态切片
const renderLines = computed(() => {
  const lines = props.diff?.lines ?? []
  if (lines.length === 0) return []
  const { start, end } = computeWindow(lines.length)
  return lines.slice(start, end)
})

// 上下 spacer 高度（px）：用 padding 撑出真实可滚动高度，虚拟窗口只渲染可视片段
const topPad = computed(() => {
  const total = (props.diff?.lines ?? []).length
  if (total === 0) return 0
  return computeWindow(total).start * ROW_HEIGHT
})
const bottomPad = computed(() => {
  const total = (props.diff?.lines ?? []).length
  if (total === 0) return 0
  return Math.max(0, (total - computeWindow(total).end) * ROW_HEIGHT)
})

// 缺失侧底纹整块绘制的遮罩：只在占位行区间露出斜纹。
// ⚠️ 不能逐行画背景：18px 行高 × DPI 1.25 = 22.5 设备像素，逐行栅格化会让
// 行缝处斜线错开半像素（看起来"折了一下"）。整块一次栅格化 + mask 裁剪才连续。
function buildStripeMask(side: 'left' | 'right'): string {
  const lines = props.diff?.lines ?? []
  if (lines.length === 0) return 'none'
  const stops: string[] = []
  let cursor = 0
  for (let i = 0; i < lines.length; i++) {
    const empty = side === 'left' ? lines[i].line_type === 'add' : lines[i].line_type === 'delete'
    if (!empty) continue
    const top = i * ROW_HEIGHT
    const bottom = top + ROW_HEIGHT
    if (top > cursor) stops.push(`transparent ${cursor}px`, `transparent ${top}px`)
    stops.push(`#000 ${top}px`, `#000 ${bottom}px`)
    cursor = bottom
  }
  // ⚠️ 不能返回 'none'：mask-image:none 表示「不裁剪」，整块实底斜纹会铺满盖住代码。
  // 没有占位行时给一条全透明渐变，让整层完全隐藏。
  if (stops.length === 0) {
    const totalNone = lines.length * ROW_HEIGHT
    return `linear-gradient(to bottom, transparent 0px, transparent ${totalNone}px)`
  }
  const total = lines.length * ROW_HEIGHT
  // ⚠️ 必须无条件在 total 处补透明收尾：若最后一处占位正好结束在 total，
  // 渐变最后色标会是 #000，CSS 会把它延续到层底，导致占位行以下整片铺满斜纹。
  if (cursor < total) stops.push(`transparent ${cursor}px`)
  stops.push(`transparent ${total}px`)
  return `linear-gradient(to bottom, ${stops.join(', ')})`
}
const leftStripeMask = computed(() => buildStripeMask('left'))
const rightStripeMask = computed(() => buildStripeMask('right'))

// 虚拟窗口起始行下标（全量 lines 里的位置），用于行号高亮 first-change 的对齐
const topIdx = computed(() => {
  const total = (props.diff?.lines ?? []).length
  return computeWindow(total).start
})

// ---- 横向滚动：原生滚动条 + sticky 行号 ----
// ⚠️ 不要引入「自定义横滚条 / scroll 事件驱动位移」：用户拖的滑块与代码位移分处两帧，
//    拖动会明显不平滑。横向滚动必须由 .side 自己的原生滚动条承担（浏览器同帧更新滑块与内容）。
//    行号列用 CSS position:sticky;left:0 由合成层固定，零 JS 位移、不抖动；
//    轨道左端 45px 用行号列底色分段，视觉上滚条只压代码区，滑块仍完整可见。
// 记录滚动位置，供 renderLines 动态切片
function onScroll(e: Event) {
  const el = e.target as HTMLElement
  scrollTop.value = el.scrollTop
  viewportH.value = el.clientHeight
}

// 左右栏滚动：同时做 1:1 滚动同步 + 虚拟窗口切片（更新 scrollTop/viewportH）
function onLeftScroll(e: Event) {
  onScroll(e)
  syncScroll('left')
}
function onRightScroll(e: Event) {
  onScroll(e)
  syncScroll('right')
}

// 测量可视高度（挂载 + 尺寸变化时）
function measureViewport() {
  const el = leftScrollRef.value || rightScrollRef.value
  if (el) viewportH.value = el.clientHeight
}

watch(
  () => props.diff,
  async (newDiff) => {
    firstChangeIdx.value = -1
    currentHunkIdx.value = -1
    // 切换文件：重置虚拟窗口到顶部，避免旧 scrollTop 残留导致 spacer 高度错乱
    scrollTop.value = 0
    measureViewport()
    if (!newDiff || newDiff.lines.length === 0) return
    // 自动刷新（autoScroll=false）时不重算 firstChangeIdx，避免高亮闪烁动画
    if (props.autoScroll === false) return
    // 找第一个变更行（现在虚拟滚动能定位到全文件的任意差异，不再受渲染上限约束）
    let idx = -1
    for (let i = 0; i < newDiff.lines.length; i++) {
      if (newDiff.lines[i].line_type !== 'context') {
        idx = i
        break
      }
    }
    if (idx === -1) return
    firstChangeIdx.value = idx
    await nextTick()
    equalizeScrollHeights()
    const rightEl = rightScrollRef.value
    const leftEl = leftScrollRef.value
    if (rightEl) {
      const scrollTo = Math.max(0, idx * ROW_HEIGHT - ROW_HEIGHT * 3)
      rightEl.scrollTop = scrollTo
      if (leftEl) {
        leftEl.scrollTop = scrollTo
      }
    }
  }
)

// diff 渲染完成后同步两侧可滚动高度（不受 autoScroll 开关影响）
watch(
  () => props.diff,
  async () => {
    await nextTick()
    equalizeScrollHeights()
  },
  { immediate: true }
)

onMounted(() => {
  window.addEventListener('resize', onResize)
  window.addEventListener('keydown', onDiffKey)
  measureViewport()
  equalizeScrollHeights()
})

onUnmounted(() => {
  window.removeEventListener('resize', onResize)
  window.removeEventListener('keydown', onDiffKey)
})

function onResize() {
  measureViewport()
  equalizeScrollHeights()
}

function getLineTypeClass(type: string): string {
  switch (type) {
    case 'add': return 'line-add'
    case 'delete': return 'line-del'
    case 'modified': return 'line-modified'
    default: return 'line-context'
  }
}

// 差异位置标记：基于【完整 diff.lines】（而非虚拟窗口切片），概览标尺才能覆盖全文件
const diffMarkers = computed(() => {
  const lines = props.diff?.lines ?? []
  return lines
    .map((line, idx) => ({ idx, type: line.line_type }))
    .filter(m => m.type !== 'context')
})

// 总行数：基于完整 diff.lines，用于概览标尺的比例计算与 diff 全貌
const totalLines = computed(() => (props.diff?.lines ?? []).length)

// ---- Beyond Compare / IDEA 风格差异连接带 ----
// 连续非 context 行合并为一个差异块（hunk），分别取左/右侧「有内容行」的视觉纵向范围，
// 在中间 gutter 画弧形四边形（S 曲线上下沿）。两侧行数不同时形成梯形/漏斗；
// 纯新增/删除时无内容一侧塌缩为块中点。
interface DiffHunk {
  kind: 'del' | 'add' | 'mod'
  path: string
  /** 块首行（含）在 diff.lines 中的下标，用于「上一处/下一处」跳转与当前块标注 */
  start: number
  /** 块尾行（不含） */
  end: number
}

const GUTTER_W = 26 // 中间 gutter 宽度（与 .middle-gutter CSS 一致）

// 连接带总高度与 hunk 列表都基于【完整 diff.lines】，虚拟滚动只影响「渲染哪些行」，
// 不影响连接带的几何计算（否则带子会随窗口切片错位）
const bandsHeight = computed(() => totalLines.value * ROW_HEIGHT)

const hunks = computed<DiffHunk[]>(() => {
  const lines = props.diff?.lines ?? []
  const result: DiffHunk[] = []
  const x0 = 0.75              // 左边缘（内缩避免描边裁剪）
  const x1 = GUTTER_W - 0.75   // 右边缘
  const c = GUTTER_W / 2       // 贝塞尔控制点 x：两端水平切线
  let i = 0
  while (i < lines.length) {
    if (lines[i].line_type === 'context') { i++; continue }
    let j = i + 1
    while (j < lines.length && lines[j].line_type !== 'context') j++
    // hunk = [i, j)：add 行仅右侧有内容，delete 行仅左侧有内容
    let lFirst = -1, lLast = -1, rFirst = -1, rLast = -1
    let hasDel = false, hasMod = false
    for (let k = i; k < j; k++) {
      const lt = lines[k].line_type
      if (lt !== 'add') { if (lFirst < 0) lFirst = k; lLast = k }
      if (lt !== 'delete') { if (rFirst < 0) rFirst = k; rLast = k }
      if (lt === 'delete') hasDel = true
      else if (lt === 'modified') hasMod = true
    }
    const mid = (i * ROW_HEIGHT + j * ROW_HEIGHT) / 2 // 无内容侧塌缩点：块垂直中点
    const lTop = lFirst >= 0 ? lFirst * ROW_HEIGHT : mid
    const lBot = lFirst >= 0 ? (lLast + 1) * ROW_HEIGHT : mid
    const rTop = rFirst >= 0 ? rFirst * ROW_HEIGHT : mid
    const rBot = rFirst >= 0 ? (rLast + 1) * ROW_HEIGHT : mid
    const kind: DiffHunk['kind'] = hasMod ? 'mod' : hasDel ? 'del' : 'add'
    result.push({
      kind,
      start: i,
      end: j,
      path: [
        `M ${x0} ${lTop}`,
        `C ${c} ${lTop} ${c} ${rTop} ${x1} ${rTop}`,
        `L ${x1} ${rBot}`,
        `C ${c} ${rBot} ${c} ${lBot} ${x0} ${lBot}`,
        'Z',
      ].join(' '),
    })
    i = j
  }
  return result
})

// ---- 真实 Git hunk 选择（与上面的视觉连接带分离）----
const selectedHunkHeaders = ref<Set<string>>(new Set())
watch(
  () => props.hunkSnapshot,
  () => { selectedHunkHeaders.value = new Set() },
)

const canApplyHunks = computed(() => {
  const snapshot = props.hunkSnapshot
  return props.viewMode !== 'commit'
    && !!snapshot
    && !snapshot.is_binary
    && !snapshot.is_untracked
    && !snapshot.is_conflict
    && !snapshot.is_oversized
    && snapshot.hunks.length > 0
})

// 用 old/new 行号把 Git hunk 映射到当前展示行；只用于放置选择按钮，不参与 patch 生成。
const gitHunkUi = computed(() => {
  const snapshot = props.hunkSnapshot
  const lines = props.diff?.lines ?? []
  if (!snapshot) return []
  return snapshot.hunks.map((hunk) => {
    let start = -1
    let end = -1
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const inNew = line.new_line != null
        && hunk.new_count > 0
        && line.new_line >= hunk.new_start
        && line.new_line < hunk.new_start + hunk.new_count
      const inOld = line.old_line != null
        && hunk.old_count > 0
        && line.old_line >= hunk.old_start
        && line.old_line < hunk.old_start + hunk.old_count
      if (inNew || inOld) {
        if (start < 0) start = i
        end = i + 1
      }
    }
    return { header: hunk.header, start, end }
  }).filter((hunk) => hunk.start >= 0)
})

// 只渲染可视窗口内的 hunk 按钮，避免大文件生成成千上万个 DOM。
const visibleHunkActions = computed(() => {
  const height = viewportH.value || 600
  return gitHunkUi.value
    .map((hunk, index) => ({
      ...hunk,
      index,
      top: ((hunk.start + hunk.end) / 2) * ROW_HEIGHT - scrollTop.value - 7,
    }))
    .filter((hunk) => hunk.top > -18 && hunk.top < height + 18)
})

function toggleHunk(header: string) {
  if (props.hunkLoading) return
  const next = new Set(selectedHunkHeaders.value)
  if (next.has(header)) next.delete(header)
  else next.add(header)
  selectedHunkHeaders.value = next
}

function applySelectedHunks() {
  if (selectedHunkHeaders.value.size === 0 || props.hunkLoading) return
  emit('apply-hunks', props.staged ? 'unstage' : 'stage', Array.from(selectedHunkHeaders.value))
}

// ---- 差异导航（IDEA 的 F6 / Shift+F6 逐处跳转）----
// 跳转位置只由「当前滚动到的顶部行」推导，不依赖 currentHunkIdx 状态：
// 落点故意在目标块上方留 JUMP_PAD_LINES 行（看得见上下文），若用状态推进，
// 连按「下一处」会因 topLine = start - JUMP_PAD 而再次命中同一块（原地不动）。
const JUMP_PAD_LINES = 3
const currentHunkIdx = ref(-1)

function gotoHunk(idx: number) {
  const list = hunks.value
  if (list.length === 0) return
  const target = Math.max(0, Math.min(list.length - 1, idx))
  currentHunkIdx.value = target
  const top = Math.max(0, list[target].start * ROW_HEIGHT - JUMP_PAD_LINES * ROW_HEIGHT)
  const leftEl = leftScrollRef.value
  const rightEl = rightScrollRef.value
  if (rightEl) rightEl.scrollTop = top
  if (leftEl) leftEl.scrollTop = top
  if (midBandsRef.value) midBandsRef.value.style.transform = `translateY(${-top}px)`
  scrollTop.value = top
}

function stepHunk(dir: 1 | -1) {
  const list = hunks.value
  if (list.length === 0) return
  const topLine = Math.floor(scrollTop.value / ROW_HEIGHT)
  let idx = -1
  if (dir === 1) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].start > topLine + JUMP_PAD_LINES) { idx = i; break }
    }
  } else {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].start < topLine - JUMP_PAD_LINES) { idx = i; break }
    }
  }
  // 已到首/末边界则回绕，连按可循环遍历（与 IDEA 一致）
  gotoHunk(idx < 0 ? (dir === 1 ? 0 : list.length - 1) : idx)
}

// 概览标尺改为可点：按点击位置换算目标行，跳到该行起第一处差异（IDEA 的 changes view）
function onRulerClick(e: MouseEvent) {
  const list = hunks.value
  if (list.length === 0) return
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  if (rect.height <= 0) return
  const targetLine = Math.round(((e.clientY - rect.top) / rect.height) * totalLines.value)
  const idx = list.findIndex((h) => h.start >= targetLine)
  gotoHunk(idx < 0 ? list.length - 1 : idx)
}

// 快捷键只在差异面板之外无输入焦点时接管：主窗口的搜索框/提交框正在输入时不能抢键
function onDiffKey(e: KeyboardEvent) {
  if (props.active === false) return
  const el = e.target as HTMLElement | null
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
  if (hunks.value.length === 0) return
  if (e.key === 'F6') {
    e.preventDefault()
    stepHunk(e.shiftKey ? -1 : 1)
  } else if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault()
    stepHunk(e.key === 'ArrowDown' ? 1 : -1)
  }
}

// 计数文案：未跳转过时只报总数，跳过后报「第几处 / 总数」
const navLabel = computed(() => {
  const total = hunks.value.length
  if (total === 0) return ''
  return currentHunkIdx.value >= 0
    ? t('diffViewer.changesPosition', { current: currentHunkIdx.value + 1, total })
    : t('diffViewer.changesTotal', { total })
})

function markerClass(type: string): string {
  switch (type) {
    case 'add': return 'marker-add'
    case 'delete': return 'marker-del'
    case 'modified': return 'marker-mod'
    default: return ''
  }
}

// 按行号比例计算标记条位置与高度，保证位置精确
function rulerStyle(idx: number): { top: string; height: string } {
  const total = totalLines.value
  if (total <= 0) return { top: '0%', height: '0%' }
  const height = Math.max(2, 100 / total)
  const top = (idx / total) * 100
  return { top: `${top}%`, height: `${height}%` }
}

const fileName = () => {
  // 使用 props 避免警告
  void props.diff
  if (!props.filePath) return ''
  const parts = props.filePath.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || props.filePath
}

// 当文件「实际」行尾符与 git「期望」行尾符不一致时，在标题栏显示灰色提示。
// 这正是「内容没变、但 git status 标 M」的根因：如 autocrlf=true 期望 CRLF，文件实际是 LF。
const eolLabel = computed(() => {
  const diff = props.diff
  if (!diff) return ''
  const actual = diff.eol_actual
  const expected = diff.eol_expected
  // 新文件（仓库里原本不存在，old_content 为空）没有「git 期望 vs 实际」的冲突，不显示行尾提示
  if (!diff.old_content || diff.old_content.length === 0) return ''
  if (!actual || !expected || actual === expected) return ''
  return t('diffViewer.eolMismatch', { actual, expected })
})

// ---- 语法高亮（IDEA 风格，按关键字着色）----
const lang = computed(() => fileLang(props.filePath))

function segText(segs: DiffSegment[], fallback: string): string {
  return segs && segs.length ? segs.map((s) => s.text).join('') : fallback
}

// 左栏（旧版本）展示文本：add 行左侧为空占位；modified 取 old_segments 拼接（=整行原文）
function leftDisplay(line: DiffLine): string {
  if (line.line_type === 'add') return ''
  if (line.line_type === 'modified') return segText(line.old_segments, line.content)
  return line.content
}

// 右栏（新版本）展示文本：delete 行右侧为空占位；modified 取 new_segments 拼接。
// 兜底用 new_content（=新版本整行），不能用 content（那是旧版本整行，兜底时左右会显示同一句）
function rightDisplay(line: DiffLine): string {
  if (line.line_type === 'delete') return ''
  if (line.line_type === 'modified') return segText(line.new_segments, line.new_content)
  return line.content
}

// 词级差异：Rust 的 diff_chars 已给出 old/new_segments（changed 标记真正改动的那几段），
// 投影到语法 token 的逻辑与编辑窗口共用 src/diffTokens.ts。
function sideTokens(line: DiffLine, side: 'left' | 'right'): StyledToken[] {
  const text = side === 'left' ? leftDisplay(line) : rightDisplay(line)
  if (text === '') return []
  const ranges = line.line_type === 'modified'
    ? changedRanges(side === 'left' ? line.old_segments : line.new_segments)
    : []
  return markChangedTokens(tokenizeLine(text, lang.value), ranges)
}

// 标题栏被 FileDetailPanel 合并后，仍由其提供导航和 hunk 暂存入口。
defineExpose({
  fileName,
  eolLabel,
  canApplyHunks,
  selectedHunkCount: computed(() => selectedHunkHeaders.value.size),
  hunkCount: computed(() => hunks.value.length),
  navLabel,
  applySelectedHunks,
  stepHunk,
})
</script>

<template>
  <!-- @contextmenu.prevent：差异面板内禁用右键，不弹出任何菜单 -->
  <div class="diff-viewer" @contextmenu.prevent>
    <div v-if="!embeddedHeader" class="panel-header">
      <GitCompare :size="13" class="header-icon" />
      <span>{{ t('diffViewer.title') }}</span>
      <span v-if="filePath" class="file-title">{{ fileName() }}</span>
      <span v-if="eolLabel" class="file-eol">{{ eolLabel }}</span>
      <div v-if="canApplyHunks" class="hunk-toolbar">
        <span class="hunk-selected-count">{{ t('diffViewer.hunksSelected', { n: selectedHunkHeaders.size }) }}</span>
        <button
          type="button"
          class="hunk-apply-btn"
          :disabled="selectedHunkHeaders.size === 0 || hunkLoading"
          @click="applySelectedHunks"
        >
          <Minus v-if="staged" :size="12" />
          <Plus v-else :size="12" />
          <span>{{ staged ? t('diffViewer.unstageHunks') : t('diffViewer.stageHunks') }}</span>
        </button>
      </div>
      <!-- 差异导航：逐处跳转 + 当前处计数（F6 / Shift+F6 / Alt+↑↓，也可点右侧标尺） -->
      <div v-if="hunks.length > 0" class="diff-nav">
        <button type="button" class="nav-btn" :title="t('diffViewer.prevChange')" @click="stepHunk(-1)">
          <ChevronUp :size="14" />
        </button>
        <span class="nav-count">{{ navLabel }}</span>
        <button type="button" class="nav-btn" :title="t('diffViewer.nextChange')" @click="stepHunk(1)">
          <ChevronDown :size="14" />
        </button>
      </div>
    </div>

    <div v-if="loading" class="empty">
      <div class="spinner"></div>
      <p>{{ t('diffViewer.loading') }}</p>
    </div>

    <div v-else-if="!diff" class="empty">
      <FileQuestion :size="48" class="empty-icon" />
      <p>{{ t('diffViewer.selectHint') }}</p>
    </div>

    <!-- 二进制文件（exe/图片/压缩包）：后端不产出文本 diff，此处显式提示，避免误显示成"无变化" -->
    <div v-else-if="diff.is_binary" class="empty">
      <FileArchive :size="48" class="empty-icon" />
      <p>{{ t('diffViewer.binaryFile') }}</p>
      <p class="empty-sub">{{ t('diffViewer.binaryFileHint') }}</p>
    </div>

    <!-- 超大文本文件：行数超阈值，后端跳过了 LCS 计算避免卡死，此处提示而非渲染空 diff -->
    <div v-else-if="diff.is_oversized" class="empty">
      <FileX :size="48" class="empty-icon" />
      <p>{{ t('diffViewer.oversized') }}</p>
      <p class="empty-sub">{{ t('diffViewer.oversizedHint') }}</p>
    </div>

    <div v-else-if="diff.lines.length === 0 && diff.new_content.length === 0" class="empty">
      <CheckCircle2 :size="48" class="empty-icon" />
      <p>{{ t('diffViewer.noChanges') }}</p>
    </div>

    <div v-else class="diff-content">
      <!-- 表格标题 -->
      <div class="diff-table-header">
        <div class="header-side">
          <History :size="12" class="side-icon" />
          <span class="header-title">{{ oldLabel || (viewMode === 'commit' ? t('diffViewer.oldParentCommit') : (staged ? t('diffViewer.oldHead') : t('diffViewer.oldIndex'))) }}</span>
        </div>
        <div class="header-divider"></div>
        <div class="header-side">
          <Pencil :size="12" class="side-icon" />
          <span class="header-title">{{ newLabel || (viewMode === 'commit' ? t('diffViewer.newThisCommit') : (staged ? t('diffViewer.newStaged') : t('diffViewer.newWorkingTree'))) }}</span>
        </div>
      </div>

      <!-- 左右对比表格 -->
      <div class="diff-container">
        <div class="side-wrapper">
          <div
            class="side left-side"
            ref="leftScrollRef"
            @scroll="onLeftScroll"
          >
            <div
              class="side-inner"
              ref="leftInnerRef"
              :style="{ '--stripe-mask': leftStripeMask }"
            >
              <div class="empty-stripes-layer" aria-hidden="true"></div>
              <div :style="{ height: topPad + 'px' }"></div>
              <div
                v-for="(line, idx) in renderLines"
                :key="topIdx + idx"
                class="table-row"
                :class="[line.line_type !== 'add' ? getLineTypeClass(line.line_type) : '', {
                  'diff-empty-cell': line.line_type === 'add',
                  'first-change': (topIdx + idx) === firstChangeIdx
                }]"
              >
                <span class="line-num">{{ line.old_line ?? '' }}</span>
                <span class="line-content">
                  <span
                    v-for="(tk, ti) in sideTokens(line, 'left')"
                    :key="ti"
                    :class="['tok-' + tk.type, { 'seg-chg': tk.changed }]"
                  >{{ tk.text }}</span>
                </span>
              </div>
              <div :style="{ height: bottomPad + 'px' }"></div>
            </div>
          </div>
        </div>

        <!-- 中间 gutter：连接带 + Git hunk 选择按钮（按钮跟随滚动位置，只渲染可视窗口） -->
        <div class="middle-gutter">
          <svg
            v-if="renderLines.length > 0"
            ref="midBandsRef"
            class="diff-bands"
            :viewBox="`0 0 ${GUTTER_W} ${bandsHeight}`"
            :style="{ height: bandsHeight + 'px' }"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path
              v-for="h in hunks"
              :key="h.start"
              class="band"
              :class="'band-' + h.kind"
              :d="h.path"
              vector-effect="non-scaling-stroke"
            />
          </svg>
          <div v-if="canApplyHunks" class="hunk-actions">
            <button
              v-for="h in visibleHunkActions"
              :key="h.header"
              type="button"
              class="hunk-check"
              :class="{ selected: selectedHunkHeaders.has(h.header) }"
              :style="{ top: h.top + 'px' }"
              :title="t('diffViewer.selectHunk', { n: h.index + 1 })"
              :disabled="hunkLoading"
              @click.stop="toggleHunk(h.header)"
            >
              <Check v-if="selectedHunkHeaders.has(h.header)" :size="10" />
            </button>
          </div>
        </div>

        <div class="side-wrapper">
          <div
            class="side right-side"
            ref="rightScrollRef"
            @scroll="onRightScroll"
          >
            <div
              class="side-inner"
              ref="rightInnerRef"
              :style="{ '--stripe-mask': rightStripeMask }"
            >
              <div class="empty-stripes-layer" aria-hidden="true"></div>
              <div :style="{ height: topPad + 'px' }"></div>
              <div
                v-for="(line, idx) in renderLines"
                :key="topIdx + idx"
                class="table-row"
                :class="[line.line_type !== 'delete' ? getLineTypeClass(line.line_type) : '', {
                  'diff-empty-cell': line.line_type === 'delete',
                  'first-change': (topIdx + idx) === firstChangeIdx
                }]"
              >
                <span class="line-num">{{ line.new_line ?? '' }}</span>
                <span class="line-content">
                  <span
                    v-for="(tk, ti) in sideTokens(line, 'right')"
                    :key="ti"
                    :class="['tok-' + tk.type, { 'seg-chg': tk.changed }]"
                  >{{ tk.text }}</span>
                </span>
              </div>
              <div :style="{ height: bottomPad + 'px' }"></div>
            </div>
          </div>
          <!-- 差异位置标记条（固定，不随滚动移动）：点击跳到该位置起第一处差异 -->
          <div class="overview-ruler" @click="onRulerClick">
            <div
              v-for="m in diffMarkers"
              :key="m.idx"
              class="ruler-mark"
              :class="markerClass(m.type)"
              :style="rulerStyle(m.idx)"
            ></div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.diff-viewer {
  display: flex;
  flex-direction: column;
  height: 100%;
  background-color: var(--bg-secondary);
  min-height: 0;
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
  -webkit-user-select: none;
  -webkit-user-drag: none;
  user-select: none;
}

.file-title {
  font-family: Consolas, Monaco, monospace;
  color: var(--accent-text);
  font-weight: 500;
  text-transform: none;
  /* 空间不足时优先省略文件名，保证行尾标签完整可见 */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-eol {
  color: var(--text-muted);
  font-weight: 400;
  text-transform: none;
  font-size: 11px;
  white-space: nowrap;
  flex-shrink: 0;
}

.header-icon {
  color: var(--accent-text);
  flex-shrink: 0;
}

.hunk-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: 4px;
  flex-shrink: 0;
}

.hunk-selected-count {
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 400;
  text-transform: none;
  white-space: nowrap;
}

.hunk-apply-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  padding: 0 7px;
  border: 1px solid var(--border-color);
  border-radius: 4px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: 10px;
  font-weight: 500;
  text-transform: none;
  cursor: pointer;
}

.hunk-apply-btn:hover:not(:disabled) {
  background: var(--bg-active);
  border-color: var(--brand-primary);
  color: var(--brand-primary);
}

.hunk-apply-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

/* 差异导航：贴到标题栏最右，扁平无边框（与工具栏同一视觉，不引入按钮盒子） */
.diff-nav {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.nav-count {
  min-width: 42px;
  text-align: center;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.nav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: background-color 0.1s, color 0.1s;
}

.nav-btn:hover {
  background-color: var(--bg-hover);
  color: var(--text-bright);
}

.side-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-muted);
  padding: 40px;
  min-height: 0;
}

.empty-icon {
  color: var(--text-muted);
  opacity: 0.5;
}

.spinner {
  width: 30px;
  height: 30px;
  border: 3px solid var(--border-medium);
  border-top-color: var(--accent-primary);
  border-radius: 50%;
  animation: diff-spin 0.8s linear infinite;
}

@keyframes diff-spin {
  to { transform: rotate(360deg); }
}

.empty p {
  margin: 0;
  font-size: 13px;
}

/* 二进制提示的副标题（选择器需压过 `.empty p` 的 13px） */
.empty p.empty-sub {
  margin: 0;
  font-size: 11px;
  opacity: 0.75;
  max-width: 340px;
  text-align: center;
  line-height: 1.6;
}

.diff-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.diff-table-header {
  display: flex;
  background-color: var(--bg-toolbar);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.header-side {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  padding: 5px 10px;
  font-size: 10px;
  color: var(--text-tertiary);
  font-weight: 600;
  text-transform: uppercase;
  white-space: nowrap;
  overflow: hidden;
}

.header-divider {
  width: 1px;
  background-color: var(--border-color);
  flex-shrink: 0;
}

.diff-container {
  flex: 1;
  display: flex;
  min-height: 0;
}

.side-wrapper {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
}

/* 中间 gutter：Beyond Compare / IDEA 风格连接带容器，隐藏溢出、不占滚动条 */
.middle-gutter {
  width: 26px; /* 与脚本 GUTTER_W 一致 */
  flex-shrink: 0;
  position: relative;
  overflow: hidden;
}

.diff-bands {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  pointer-events: none;
  will-change: transform;
}

.diff-bands .band {
  stroke-width: 1;
  stroke-linejoin: round;
  stroke-opacity: 0.45; /* 描边降不透明度，视觉更柔和 */
}

.diff-bands .band-del {
  fill: rgba(214, 48, 49, 0.09);
  stroke: var(--color-del);
}

.diff-bands .band-add {
  fill: rgba(46, 160, 67, 0.09);
  stroke: var(--color-add);
}

.diff-bands .band-mod {
  fill: rgba(188, 129, 20, 0.09);
  stroke: var(--color-mod);
}

.hunk-actions {
  position: absolute;
  inset: 0;
  z-index: 1;
  pointer-events: none;
}

.hunk-check {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 1px solid var(--border-medium);
  border-radius: 3px;
  background: var(--bg-secondary);
  color: #fff;
  pointer-events: auto;
  cursor: pointer;
}

.hunk-check:hover:not(:disabled) {
  border-color: var(--brand-primary);
}

.hunk-check.selected {
  background: var(--brand-primary);
  border-color: var(--brand-primary);
}

.hunk-check:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 连接带描边统一为 1px / 0.45：不再对「当前差异块」加粗描边——
   加粗会让同屏弧线粗细不一（2026-11-26 古哥反馈）。当前块位置由工具栏「N/M」提示。 */

.side {
  flex: 1;
  overflow-y: auto;
  /* 横向滚动条常驻（IDEA 式）：避免一侧内容宽出现横滚条、另一侧没有
     导致两栏视口高度差 10px，滚到底部附近 scrollTop 被钳制而行错位。
     ⚠️ 必须是原生横滚条：自定义滚条要靠 scroll 事件回写 scrollLeft，
        滑块与代码差一帧，左右拖动不平滑（古哥 2026-11-28 反馈）。 */
  overflow-x: scroll;
  min-width: 0;
}

.side::-webkit-scrollbar {
  width: 10px;
  height: 10px;
}

/* 轨道左端 45px 染成行号列底色：视觉上滚动条只压代码区、行号列延伸到底，
   但不遮挡 thumb —— 滑块始终完整可见、可原生拖动（遮罩会在超长行时把窄滑块整块盖掉）。 */
.side::-webkit-scrollbar-track {
  background: linear-gradient(
    to right,
    var(--bg-toolbar) 0,
    var(--bg-toolbar) 45px,
    var(--bg-tertiary) 45px,
    var(--bg-tertiary) 100%
  );
}

.side::-webkit-scrollbar-thumb {
  background: var(--border-medium);
  border-radius: 5px;
}

.side::-webkit-scrollbar-thumb:hover {
  background: var(--text-muted);
}

.side-inner {
  display: flex;
  flex-direction: column;
  /* 内容层撑到最长代码行的宽度：所有 .table-row 才能 stretch 到同一宽度，
     sticky 行号的约束矩形也才有足够宽度一直粘在左侧（滚到行尾不会被顶走）。 */
  width: max-content;
  min-width: 100%;
  min-height: 100%;
  position: relative;
  /* 补偿 .side 常驻原生横滚条占用的底部 10px，否则滚到最底时末行被滚条盖住一截。
     div 滚动容器的 padding 不会增加 scrollHeight，故补偿必须加在内容层。 */
  padding-bottom: 10px;
}

/* 缺失侧斜纹：整块绘制一次再按占位行 mask 裁剪。逐行画会在 DPI 1.25 的
   半像素行缝处错位（18px × 1.25 = 22.5px），整块绘制天然跨行连续。
   层放在行内容之下（z-index:0），行号列 z-index:1 保持纯色不受污染。 */
.empty-stripes-layer {
  position: absolute;
  top: 0;
  bottom: 10px;
  left: 45px; /* 行号列 40px + 右边框 1px + gap 4px，斜纹只从代码区开始，与逐行版一致 */
  right: 0;
  background-color: var(--bg-empty);
  background-image: var(--bg-empty-stripes);
  -webkit-mask-image: var(--stripe-mask, none);
  mask-image: var(--stripe-mask, none);
  pointer-events: none;
  z-index: 0;
}

.left-side {
  border-right: 1px solid var(--border-color);
}

/* 旧版本隐藏垂直滚动条，仅保留水平滚动条；垂直滚动由新版本控制 */
.left-side::-webkit-scrollbar {
  width: 0;
  height: 10px;
}

.table-row {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  height: 18px;
  line-height: 18px;
  font-size: 12px;
  font-family: Consolas, Monaco, 'Courier New', monospace;
  white-space: pre;
  padding: 0 4px 0 0; /* 左侧不留白，行号 gutter 顶到面板边缘（与编辑文件对比一致） */
  box-sizing: border-box;
  border-bottom: 1px solid transparent;
  /* 代码行永远在斜纹层之上；占位行 line-content 透明，斜纹从下方透出。
     即使遮罩异常也不会盖住文字。 */
  position: relative;
  z-index: 1;
}

/* ⚠️ 勿用 .empty：本组件「无内容提示」占位也用 .empty（flex:1 + flex-direction:column），
   同名会让此行被拉高、行号列竖排，格子底铺满整片空白。 */
.table-row.diff-empty-cell {
  flex: 0 0 auto;
  align-items: stretch;
  gap: 0;
  min-height: 18px; /* 空占位行（add/delete 对侧）不得被压缩，保证两侧行高一致 */
  padding-right: 0;
  border-bottom-width: 0;
}

/* 行号列：中性 gutter（与编辑文件对比一致，不随差异行染色）。
   sticky 由浏览器合成层原生处理：横滚时行号纹丝不动、代码正常滚，
   彻底避免旧方案「scroll 事件写变量 + translateX 补偿」的一帧滞后抖动。 */
.line-num {
  width: 40px;
  flex-shrink: 0;
  text-align: right;
  color: var(--text-muted);
  font-size: 10px;
  padding-right: 6px;
  -webkit-user-select: none;
  -webkit-user-drag: none;
  user-select: none;
  background: var(--bg-toolbar) !important;
  position: sticky;
  left: 0;
  z-index: 2; /* 高于斜纹层(0)与代码行(1)：横滚时行号盖住下面滑过的代码 */
  border-right: 1px solid var(--border-color);
}

.line-content {
  flex: 1;
  padding-left: 6px;
  min-width: 0;
  overflow-x: visible;
  word-break: break-all;
}

.line-context {
  background-color: var(--bg-secondary);
  color: var(--text-primary);
}

/* 行级只铺底色；文字着色交给语法高亮（.tok-*），行号列保持中性 */
.line-add {
  background-color: var(--bg-add);
}

.line-del {
  background-color: var(--bg-del);
}

.line-modified {
  background-color: var(--bg-tertiary);
  color: var(--text-primary);
}

/* 占位行自身不画背景（斜纹由 .empty-stripes-layer 整块绘制 + mask 裁剪）。
   逐行画会在 DPI 1.25 的半像素行缝处错位；行号列仍由 .line-num 保持中性纯色。 */
.table-row.diff-empty-cell .line-content {
  background: transparent;
}

/* 语法高亮 token 颜色（IDEA 风格，随主题切换 var(--syntax-*)） */
.tok-keyword  { color: var(--syntax-keyword); }
.tok-string   { color: var(--syntax-string); }
.tok-comment  { color: var(--syntax-comment); font-style: italic; }
.tok-number   { color: var(--syntax-number); }
.tok-function { color: var(--syntax-function); }
.tok-type     { color: var(--syntax-type); }
.tok-constant { color: var(--syntax-constant); }
.tok-plain    { color: var(--text-primary); }

/* 词级差异：只画下划线，不在行底色上再叠一层背景（与 ConflictSolver 的 .seg-chg 同一套视觉，
   两层底色压在一起发脏）。左=旧版本侧用删除色，右=新版本侧用新增色。 */
.seg-chg {
  text-decoration-line: underline;
  text-decoration-color: var(--color-del);
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
}

.right-side .seg-chg {
  text-decoration-color: var(--color-add);
}

.line-context:hover {
  background-color: var(--bg-hover);
}

/* 第一个变更行高亮闪烁 */
.first-change {
  animation: flash-highlight 1.2s ease-out;
}

@keyframes flash-highlight {
  0% { box-shadow: inset 0 0 0 20px rgba(255, 210, 0, 0.35); }
  60% { box-shadow: inset 0 0 0 20px rgba(255, 210, 0, 0.15); }
  100% { box-shadow: none; }
}

/* 差异位置标记条（紧贴垂直滚动条左侧）：可点，按位置跳到对应差异块 */
.overview-ruler {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 5px;
  cursor: pointer;
  overflow: hidden;
}

.ruler-mark {
  position: absolute;
  left: 0;
  width: 100%;
}

.ruler-mark.marker-add {
  background-color: var(--color-add);
}

.ruler-mark.marker-del {
  background-color: var(--color-del);
}

.ruler-mark.marker-mod {
  background-color: var(--accent-primary);
}

/* 超大文件截断提示 */
.diff-truncated {
  flex-shrink: 0;
  padding: 5px 10px;
  background-color: var(--bg-toolbar);
  border-top: 1px solid var(--border-color);
  color: var(--text-tertiary);
  font-size: 11px;
  text-align: center;
}
</style>
