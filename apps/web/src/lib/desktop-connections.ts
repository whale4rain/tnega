/**
 * The desktop app's saved servers (`apps/desktop/src/connections.ts`): the
 * window shows this computer's own tnega or one of them. In a browser there
 * is no bridge; a browser reaches a server by opening its address.
 */
export interface DesktopServer {
  id: string
  label: string
  url: string
}

export interface ConnectionState {
  /** `local` is this computer. */
  active: string
  servers: DesktopServer[]
  /** Why the chosen server could not be shown. */
  error?: string
}

export interface ConnectionsBridge {
  /** Which page this is: this computer's own, or a server's shown in the app. */
  page: 'local' | 'server'
  state(): Promise<ConnectionState | undefined>
  add(label: string, url: string): Promise<{ state: ConnectionState; id: string } | { error: string }>
  remove(id: string): Promise<ConnectionState | undefined>
  use(id: string): Promise<{ state: ConnectionState } | { error: string }>
}

function parseServer(value: unknown): DesktopServer | undefined {
  if (!value || typeof value !== 'object') return undefined
  const id: unknown = Reflect.get(value, 'id')
  const label: unknown = Reflect.get(value, 'label')
  const url: unknown = Reflect.get(value, 'url')
  return typeof id === 'string' && typeof label === 'string' && typeof url === 'string' ? { id, label, url } : undefined
}

export function parseConnectionState(value: unknown): ConnectionState | undefined {
  if (!value || typeof value !== 'object') return undefined
  const active: unknown = Reflect.get(value, 'active')
  const servers: unknown = Reflect.get(value, 'servers')
  if (typeof active !== 'string' || !Array.isArray(servers)) return undefined
  const error: unknown = Reflect.get(value, 'error')
  return {
    active,
    servers: servers.map(parseServer).filter(server => server !== undefined),
    ...(typeof error === 'string' && error ? { error } : {}),
  }
}

function errorOf(value: unknown): string | undefined {
  const error: unknown = value && typeof value === 'object' ? Reflect.get(value, 'error') : undefined
  return typeof error === 'string' ? error : undefined
}

const UNKNOWN_ANSWER = 'The app did not answer; restart it and try again.'

export function desktopConnections(): ConnectionsBridge | undefined {
  const desktop: unknown = Reflect.get(globalThis, 'tnegaDesktop')
  if (!desktop || typeof desktop !== 'object') return undefined
  const raw: unknown = Reflect.get(desktop, 'connections')
  if (!raw || typeof raw !== 'object') return undefined
  const method = (name: string): ((...args: unknown[]) => Promise<unknown>) | undefined => {
    const fn: unknown = Reflect.get(raw, name)
    return typeof fn === 'function' ? (...args: unknown[]) => Promise.resolve(Reflect.apply(fn, raw, args)) : undefined
  }
  const state = method('state')
  const add = method('add')
  const remove = method('remove')
  const use = method('use')
  if (!state || !add || !remove || !use) return undefined
  return {
    page: Reflect.get(desktop, 'connection') === 'server' ? 'server' : 'local',
    state: async () => parseConnectionState(await state()),
    add: async (label, url) => {
      const answer = await add(label, url)
      const parsed = parseConnectionState(answer && typeof answer === 'object' ? Reflect.get(answer, 'state') : undefined)
      const id: unknown = answer && typeof answer === 'object' ? Reflect.get(answer, 'id') : undefined
      if (parsed && typeof id === 'string') return { state: parsed, id }
      return { error: errorOf(answer) ?? UNKNOWN_ANSWER }
    },
    remove: async id => parseConnectionState(await remove(id)),
    use: async id => {
      const answer = await use(id)
      const parsed = parseConnectionState(answer && typeof answer === 'object' ? Reflect.get(answer, 'state') : undefined)
      return parsed ? { state: parsed } : { error: errorOf(answer) ?? UNKNOWN_ANSWER }
    },
  }
}
