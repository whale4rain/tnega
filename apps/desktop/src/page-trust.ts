/**
 * How far the app trusts a page in its window.
 *
 * - `local`: this computer's own host. It gets the whole bridge: the folder
 *   dialog, opening files, the native browser view.
 * - `server`: the tnega server the person chose in Connection. It runs
 *   somewhere else, so nothing on this computer is handed to it (no folders,
 *   files or browser view), only window chrome, notices, updates and the
 *   Connection setting itself, so the person can always come back.
 * - `none`: anything else, which gets nothing.
 */
export type PageTrust = 'local' | 'server' | 'none'

export function pageTrust(pageUrl: string, localOrigin: string, serverOrigin: string | undefined): PageTrust {
  let origin: string
  try {
    origin = new URL(pageUrl).origin
  } catch {
    return 'none'
  }
  // `null` is the origin of file:, data: and about: pages; never trust it, even if a setting were empty.
  if (origin === 'null') return 'none'
  if (localOrigin && origin === localOrigin) return 'local'
  if (serverOrigin && origin === serverOrigin) return 'server'
  return 'none'
}
