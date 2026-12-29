import { useSyncExternalStore } from 'react'

const darkMode = () => window.matchMedia('(prefers-color-scheme: dark)')

/** Whether the app is dark now. */
export function useDark(): boolean {
  return useSyncExternalStore((changed) => {
    const media = darkMode()
    media.addEventListener('change', changed)
    return () => media.removeEventListener('change', changed)
  }, () => darkMode().matches)
}

/** Apply the `dark` class (used by the theme tokens) whenever the OS is in dark mode. */
export function followSystemTheme() {
  const media = darkMode()
  const apply = () => document.documentElement.classList.toggle('dark', media.matches)
  apply()
  media.addEventListener('change', apply)
}
