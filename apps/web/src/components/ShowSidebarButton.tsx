import { PanelLeft } from 'lucide-react'

const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent || navigator.platform) ? '⌘' : 'Ctrl+'

/**
 * The page header's Show sidebar button: the same panel icon as the sidebar's own Hide sidebar
 * button, so folding and unfolding the sidebar is one control that stays an icon (app.md, "Sidebar").
 * Always rendered: it folds away while the sidebar is open, so the title glides instead of jumping.
 */
export function ShowSidebarButton({ sidebarOpen, onToggle }: { sidebarOpen?: boolean; onToggle?: () => void }) {
  return (
    <button type="button" className="icon-button header-sidebar-toggle" onClick={onToggle} aria-label="Show sidebar" title={`Show sidebar (${MOD}B)`}
      aria-hidden={sidebarOpen || undefined} tabIndex={sidebarOpen ? -1 : undefined}>
      <PanelLeft size={16} strokeWidth={1.75} aria-hidden />
    </button>
  )
}
