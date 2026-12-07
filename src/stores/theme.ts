import { invoke } from '@tauri-apps/api/core'
import { ref, watch } from 'vue'

export type ThemeName = 'dark' | 'light'

const STORAGE_KEY = 'snapgit-theme'

const theme = ref<ThemeName>(loadTheme())

function loadTheme(): ThemeName {
  const saved = localStorage.getItem(STORAGE_KEY)
  if (saved === 'dark' || saved === 'light') {
    return saved
  }
  // First time: default to light
  return 'light'
}

function applyTheme(t: ThemeName) {
  document.documentElement.setAttribute('data-theme', t)
}

// macOS 原生标题栏不是 DOM，不随 data-theme / CSS 变量变化；
// 初始化（恢复 localStorage 偏好）与每次切换都通知 Rust 重设窗口背景色。
// 浏览器环境下 invoke 会失败，静默忽略即可。
watch(theme, (t) => {
  void invoke('set_native_theme', { dark: t === 'dark' }).catch(() => {})
}, { immediate: true })

export function useTheme() {
  watch(theme, (t) => {
    applyTheme(t)
    localStorage.setItem(STORAGE_KEY, t)
  }, { immediate: true })

  function toggleTheme() {
    theme.value = theme.value === 'dark' ? 'light' : 'dark'
  }

  function setTheme(t: ThemeName) {
    theme.value = t
  }

  return { theme, toggleTheme, setTheme }
}
