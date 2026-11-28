import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { constants, homedir, hostname } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { assertSecureServerUrl, connectWebSocket, startDaemon, type Daemon } from '@tnega/daemon'
import type { PlaywrightBrowserHost } from '@tnega/browser-playwright'
import { CliError } from './commands.js'
import { computerSwitch, terminalKeys } from './daemon-computer.js'

export interface DaemonArgs {
  server: string
  /** Absent when `pair` gives one, or the saved token file holds one. */
  token?: string
  /** A pairing code (`tnega server pair <login> --daemon`) to trade for a token. */
  pair?: string
  /** `ws://` to another host is allowed (`TNEGA_DAEMON_ALLOW_WS=1`): a box on the server's own host. */
  allowPlain?: boolean
  workspaces: string[]
  deviceId?: string
  /** Serve a browser on this machine for the runtime to drive. */
  browser?: boolean
  /** Let the runtime see and use the apps on this machine. */
  computer?: boolean
  /** Serve stdio processes (MCP servers) with no sandbox: only for a daemon that is itself the sandbox (a box). */
  pipes?: boolean
}

/** Environment variable for the token, so it stays out of the process list. */
export const DAEMON_TOKEN_ENV = 'TNEGA_DAEMON_TOKEN'
/** `1`: dial `ws://` to a host other than localhost. Set by the server for boxes on its own host. */
export const DAEMON_ALLOW_WS_ENV = 'TNEGA_DAEMON_ALLOW_WS'

/** `go`: run the Go daemon (`tnega-daemon`) instead of this one, as `--go` does. */
export const DAEMON_IMPL_ENV = 'TNEGA_DAEMON_IMPL'
/** Where the Go daemon is, when it is not `tnega-daemon` on PATH. */
export const DAEMON_GO_BIN_ENV = 'TNEGA_DAEMON_GO_BIN'

export interface GoDaemonLaunch {
  binary: string
  /** The same flags, without `--go`: both daemons take them. */
  args: string[]
}

function onPath(name: string, env: NodeJS.ProcessEnv, exists: (path: string) => boolean): string | undefined {
  const names = process.platform === 'win32' ? [`${name}.exe`, name] : [name]
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue
    for (const file of names) {
      const candidate = join(dir, file)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Whether to hand over to the Go daemon: `--go` or `TNEGA_DAEMON_IMPL=go`.
 * It speaks the same protocol and takes the same flags; it is found at
 * `TNEGA_DAEMON_GO_BIN` or as `tnega-daemon` on PATH.
 */
export function goDaemonLaunch(args: readonly string[], env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): GoDaemonLaunch | undefined {
  const flagged = args.includes('--go')
  if (!flagged && env[DAEMON_IMPL_ENV]?.trim().toLowerCase() !== 'go') return undefined
  const binary = env[DAEMON_GO_BIN_ENV]?.trim() || onPath('tnega-daemon', env, exists)
  if (!binary || !exists(binary)) {
    throw new CliError(`the Go daemon (tnega-daemon) is not here: build it with \`node packages/daemon/daemon-go/scripts/build.mjs\` and put it on PATH, or set ${DAEMON_GO_BIN_ENV}`)
  }
  return { binary, args: args.filter(arg => arg !== '--go') }
}

/** Run the Go daemon in this process's place: its output is ours, signals go to it, its exit code is ours. */
/**
 * The exit code for the Go daemon's end: its own code, or 0 when it died of
 * the SIGINT / SIGTERM we passed on, or 128 + the signal number (as a shell
 * reports it) when something else killed it.
 */
export function goDaemonExitCode(code: number | null, signal: NodeJS.Signals | null, forwarded: ReadonlySet<NodeJS.Signals>): number {
  if (code !== null) return code
  if (!signal) return 1
  if (forwarded.has(signal)) return 0
  return 128 + (constants.signals[signal] ?? 0)
}

async function runGoDaemon(launch: GoDaemonLaunch): Promise<number> {
  const env = { ...process.env }
  delete env[DAEMON_IMPL_ENV]
  const child = spawn(launch.binary, launch.args, { stdio: 'inherit', env })
  const forwarded = new Set<NodeJS.Signals>()
  const forward = (signal: NodeJS.Signals) => () => {
    forwarded.add(signal)
    child.kill(signal)
  }
  const onInt = forward('SIGINT')
  const onTerm = forward('SIGTERM')
  process.on('SIGINT', onInt)
  process.on('SIGTERM', onTerm)
  try {
    return await new Promise<number>((done, fail) => {
      child.once('error', fail)
      child.once('close', (code, signal) => done(goDaemonExitCode(code, signal, forwarded)))
    })
  } finally {
    process.off('SIGINT', onInt)
    process.off('SIGTERM', onTerm)
  }
}

/** Where `--pair` keeps the token it was given, so later starts need no flag. */
export function daemonTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.TNEGA_HOME ?? join(homedir(), '.tnega'), 'daemon.token')
}

/** The server's HTTP origin for a daemon URL: `wss://h/daemon` → `https://h`. */
export function httpOrigin(server: URL): string {
  return `${server.protocol === 'wss:' ? 'https:' : 'http:'}//${server.host}`
}

/** Trade a pairing code for a daemon token at the server. */
export async function redeemPairing(server: URL, code: string, device: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const response = await fetchImpl(`${httpOrigin(server)}/api/auth/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tnega-client': '1' },
    body: JSON.stringify({ code, purpose: 'daemon', device }),
  })
  const body: unknown = await response.json().catch(() => undefined)
  const record = typeof body === 'object' && body !== null ? body : {}
  if (!response.ok) {
    const message = 'error' in record && typeof record.error === 'string' ? record.error : `HTTP ${response.status}`
    throw new CliError(`the server refused the pairing code: ${message}`)
  }
  if (!('token' in record) || typeof record.token !== 'string') throw new CliError('the server answered the pairing without a token')
  return record.token
}

export function parseDaemonArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): DaemonArgs {
  let server: string | undefined
  let token: string | undefined = env[DAEMON_TOKEN_ENV]
  let deviceId: string | undefined
  let pair: string | undefined
  let browser = false
  let computer = false
  let pipes = false
  const workspaces: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    const value = (): string => {
      const next = inline ?? args[++index]
      if (next === undefined || next === '') throw new CliError(`${flag} needs a value`)
      return next
    }
    switch (flag) {
      case '--server': server = value(); break
      case '--token': token = value(); break
      case '--workspace': workspaces.push(resolve(value())); break
      case '--device-id': deviceId = value(); break
      case '--pair': pair = value(); break
      case '--browser':
        if (inline !== undefined) throw new CliError('--browser takes no value')
        browser = true
        break
      case '--computer':
        if (inline !== undefined) throw new CliError('--computer takes no value')
        computer = true
        break
      case '--pipes':
        if (inline !== undefined) throw new CliError('--pipes takes no value')
        pipes = true
        break
      default: throw new CliError(`unknown option for tnega daemon: ${arg}`)
    }
  }
  if (!server) throw new CliError('tnega daemon needs --server <url>')
  if (pair && token) throw new CliError('--pair or a token, not both')
  return {
    server,
    ...(token ? { token } : {}),
    ...(pair ? { pair } : {}),
    ...(env[DAEMON_ALLOW_WS_ENV] === '1' ? { allowPlain: true } : {}),
    workspaces: workspaces.length ? workspaces : [resolve(process.cwd())],
    ...(deviceId ? { deviceId } : {}),
    ...(browser ? { browser: true } : {}),
    ...(computer ? { computer: true } : {}),
    ...(pipes ? { pipes: true } : {}),
  }
}

async function openBrowser(): Promise<PlaywrightBrowserHost> {
  const { PlaywrightBrowserHost, launchPageSource } = await import('@tnega/browser-playwright')
  return new PlaywrightBrowserHost(launchPageSource())
}

/** This machine's `ctx.computer` (cua-driver), in a scope of its own that closes the driver. */
async function openComputer() {
  const [{ Context }, { computerCua }] = await Promise.all([import('@tnega/core'), import('@tnega/computer-cua')])
  const ctx = new Context()
  const fiber = ctx.plugin(computerCua, {})
  await fiber
  return { computer: ctx.get('computer'), close: () => fiber.dispose() }
}

/** The token to dial with: given, traded for a pairing code (and saved), or saved earlier. */
async function daemonToken(parsed: DaemonArgs, server: URL): Promise<string> {
  if (parsed.token) return parsed.token
  const file = daemonTokenFile()
  if (parsed.pair) {
    const token = await redeemPairing(server, parsed.pair, hostname())
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, `${token}\n`, { mode: 0o600 })
    process.stderr.write(`tnega daemon: paired; the token is saved in ${file}\n`)
    return token
  }
  const saved = (await readFile(file, 'utf8').catch(() => '')).trim()
  if (saved) return saved
  throw new CliError(`tnega daemon needs --pair <code>, --token <token> or ${DAEMON_TOKEN_ENV}`)
}

/**
 * `tnega daemon`: serve this machine's files and commands to a tnega server.
 * Runs until interrupted; a dropped connection is dialled again.
 */
export async function runDaemonCommand(args: readonly string[]): Promise<number> {
  const go = goDaemonLaunch(args)
  if (go) return await runGoDaemon(go)
  const parsed = parseDaemonArgs(args)
  // Commands the daemon runs inherit its environment; the token is not theirs.
  delete process.env[DAEMON_TOKEN_ENV]
  delete process.env[DAEMON_ALLOW_WS_ENV]
  // A refused address is a mistake to report, not a connection to retry.
  const serverUrl = assertSecureServerUrl(parsed.server, { allowPlain: parsed.allowPlain === true })
  const token = await daemonToken(parsed, serverUrl)
  let interrupted = false
  let settle: (code: number) => void = () => {}
  // Ends with 0 on SIGINT / SIGTERM, with 1 when the daemon stops by itself (a refused reconnect).
  const finished = new Promise<number>(done => { settle = done })
  // A browser of its own (a fresh profile, not the person's), started on first use.
  const browser = parsed.browser ? await openBrowser() : undefined
  // Computer use only when the person here asked for it, with a pause key while it runs.
  const computer = parsed.computer ? await openComputer() : undefined
  const guard = computer
    ? computerSwitch({ keys: terminalKeys(), write: line => process.stderr.write(`${line}\n`), onQuit: () => stop() })
    : undefined
  const closeExtras = async (): Promise<void> => {
    guard?.dispose()
    await browser?.close().catch(() => undefined)
    await computer?.close().catch(() => undefined)
  }
  const daemon: Daemon = startDaemon({
    ...(browser ? { browser } : {}),
    ...(computer ? { computer: { computer: computer.computer, ...(guard ? { guard } : {}) } } : {}),
    ...(parsed.pipes ? { pipes: true } : {}),
    connect: () => connectWebSocket(parsed.server, { token, allowPlain: parsed.allowPlain === true }),
    workspaces: parsed.workspaces.map(path => ({ path })),
    ...(parsed.deviceId ? { deviceId: parsed.deviceId } : {}),
    onState: (state, detail) => {
      process.stderr.write(`tnega daemon: ${state}${detail ? ` (${detail})` : ''}\n`)
      if (state === 'stopped' && !interrupted) settle(1)
    },
  })
  const stop = (): void => {
    interrupted = true
    void daemon.close().catch(() => undefined).then(closeExtras).then(() => settle(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    for (const workspace of daemon.workspaces) process.stderr.write(`tnega daemon: serving ${workspace.path} as ${workspace.id}\n`)
    // Interrupted before the first handshake is a normal stop, not a failure.
    const first = await Promise.race([daemon.ready.then(() => undefined), finished])
    if (first !== undefined) return first
    return await finished
  } catch (error) {
    if (interrupted) return await finished
    await daemon.close()
    throw error
  } finally {
    if (!interrupted) await closeExtras()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
