import { createContext, useContext } from 'react'
import { ApiError, api } from './api'
import type { HostFeatures, HostInfo } from './types'

/**
 * What the host this page talks to offers the person using it: this
 * computer's own tnega, or a tnega server where the workspace lives on
 * another machine. Components ask here before they show something that only
 * works on the person's own machine, such as a native folder dialog.
 */
export interface Host {
  /** The host asks people to sign in: a tnega server, not this computer. */
  server: boolean
  features: HostFeatures
  version?: string
}

/**
 * A host from before `GET /api/info` is this computer's own: everything it
 * had then still works there (it never listed folders).
 */
export const LEGACY_LOCAL_HOST: Host = {
  server: false,
  features: { folderPicker: true, folderList: false, terminal: true, browser: true, signIn: false, speech: false, voice: false },
}

export function hostFromInfo(info: HostInfo): Host {
  const features: HostFeatures = {
    folderPicker: info.features.folderPicker === true,
    folderList: info.features.folderList === true,
    terminal: info.features.terminal === true,
    browser: info.features.browser === true,
    signIn: info.features.signIn === true,
    speech: info.features.speech === true,
    voice: info.features.voice === true,
  }
  return { server: features.signIn === true, features, ...(info.version ? { version: info.version } : {}) }
}

/** Ask the host; an old one (404) is this computer's own. */
export async function loadHost(signal?: AbortSignal): Promise<Host> {
  try {
    return hostFromInfo(await api.info(signal))
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return LEGACY_LOCAL_HOST
    throw error
  }
}

export const HostContext = createContext<Host>(LEGACY_LOCAL_HOST)

export function useHost(): Host {
  return useContext(HostContext)
}

/** How to open a workspace on this host: a native dialog, browsing its folders, or typing a path. */
export type FolderChoice = 'dialog' | 'browse' | 'type'

export function folderChoice(host: Host, desktopDialog: boolean): FolderChoice {
  if (desktopDialog || host.features.folderPicker) return 'dialog'
  if (host.features.folderList) return 'browse'
  return 'type'
}
