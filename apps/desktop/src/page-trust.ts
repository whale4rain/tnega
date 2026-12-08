/**
 * How far the app trusts a page in its window.
 *
 * - `local`: this computer's own host. It gets the whole bridge: the folder
 *   dialog, opening files, the native browser view. Sessions on linked tnega
 *   servers show inside this page too (Settings → Servers), through the host.
 * - `none`: anything else, which gets nothing and does not stay in the window.
 */
export type PageTrust = 'local' | 'none'

export function pageTrust(pageUrl: string, localOrigin: string): PageTrust {
  let origin: string
  try {
    origin = new URL(pageUrl).origin
  } catch {
    return 'none'
  }
  // `null` is the origin of file:, data: and about: pages; never trust it, even if a setting were empty.
  if (origin === 'null') return 'none'
  if (localOrigin && origin === localOrigin) return 'local'
  return 'none'
}
