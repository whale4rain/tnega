import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AuthGate } from './components/AuthGate'
import { ConfirmHost } from './components/ConfirmHost'
import { TooltipHost } from './components/TooltipHost'
import { trackViewport } from './lib/viewport'
import { dropStaleGuard } from './lib/back-layers'
// Faces are bundled so desktop, Web and every OS render the same type (tnega-design §6.1): Geist for Latin,
// Noto Sans SC for Chinese (its unicode-range files load only when CJK text appears), JetBrains Mono for code.
// Titles (--font-display) are Geist at 700 too (Umbrella, §6.1): no separate display face.
import '@fontsource-variable/geist/wght.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/project.css'
import './styles/workbench.css'
import './styles/frame.css'
import './styles/chat.css'
import './styles/panel.css'
import './styles/memory.css'
import './styles/pulls.css'
import './styles/artifacts.css'
import './styles/phone.css'

// Noto Sans SC adds ~108 kB raw / ~44 kB gz of @font-face CSS (101 unicode-range rules). Load its
// stylesheet asynchronously while keeping every .woff2 file bundled locally for offline desktop use.
const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F]/
let cjkFontLoaded = false
function loadCjkFont(): void {
  if (cjkFontLoaded) return
  cjkFontLoaded = true
  void import('@fontsource-variable/noto-sans-sc/wght.css')
}
function ensureCjkFont(): void {
  if (/^zh\b/i.test(navigator.language) || /^zh\b/i.test(document.documentElement.lang)) {
    loadCjkFont()
    return
  }
  const body = document.body
  if (!body) {
    loadCjkFont()
    return
  }
  if (CJK_RE.test(body.textContent ?? '')) {
    loadCjkFont()
    return
  }
  const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      if (mutation.type === 'characterData' && mutation.target.nodeValue && CJK_RE.test(mutation.target.nodeValue)) {
        observer.disconnect()
        loadCjkFont()
        return
      }
      for (const node of mutation.addedNodes) {
        if (node.textContent && CJK_RE.test(node.textContent)) {
          observer.disconnect()
          loadCjkFont()
          return
        }
      }
    }
  })
  observer.observe(body, { childList: true, characterData: true, subtree: true })
  const idle = typeof requestIdleCallback === 'function'
    ? (callback: () => void) => requestIdleCallback(callback, { timeout: 2000 })
    : (callback: () => void) => setTimeout(callback, 1500)
  idle(() => {
    observer.disconnect()
    loadCjkFont()
  })
}
ensureCjkFont()

// Phones: the visible height and the keyboard, for styles/phone.css (lib/viewport.ts).
trackViewport(document.documentElement)
// A reload with a sheet open: its Back step is stale (lib/back-layers.ts).
dropStaleGuard()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>
      <App />
    </AuthGate>
    <ConfirmHost />
    <TooltipHost />
  </StrictMode>,
)
