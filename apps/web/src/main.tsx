import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AuthGate } from './components/AuthGate'
import { ConfirmHost } from './components/ConfirmHost'
import { TooltipHost } from './components/TooltipHost'
import { DeskApp } from './components/desk/DeskApp'
import { deskRouteFromHash } from './components/desk/model'
import { trackViewport } from './lib/viewport'
import { dropStaleGuard } from './lib/back-layers'
// Faces are bundled so desktop, Web and every OS render the same type (tnega-design §6.1): Geist for Latin,
// Noto Sans SC for Chinese (its unicode-range files load only when CJK text appears), JetBrains Mono for code.
// Titles (--font-display) are Geist at 700 too (Umbrella, §6.1): no separate display face.
import '@fontsource-variable/geist/wght.css'
import '@fontsource-variable/noto-sans-sc/wght.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/project.css'
import './styles/workbench.css'
import './styles/phone.css'
// The Desk (#desk) has the super-agent designs' own look and its greeting face.
import '@fontsource-variable/fraunces/opsz.css'
import './styles/desk.css'

/** The Desk screen when the URL names it (`#desk…`), else the app. */
function Root() {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onHash = () => setHash(location.hash)
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const desk = deskRouteFromHash(hash)
  return desk ? <DeskApp route={desk} /> : <App />
}

// Phones: the visible height and the keyboard, for styles/phone.css (lib/viewport.ts).
trackViewport(document.documentElement)
// A reload with a sheet open: its Back step is stale (lib/back-layers.ts).
dropStaleGuard()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>
      <Root />
    </AuthGate>
    <ConfirmHost />
    <TooltipHost />
  </StrictMode>,
)
