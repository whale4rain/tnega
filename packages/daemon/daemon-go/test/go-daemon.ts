/**
 * Test helpers: build `tnega-daemon` once per test file and run it on
 * `--stdio`, so the runtime side (`acceptDaemon`, the remote Providers) talks
 * to the Go daemon through real JSON text, exactly as over a WebSocket.
 */
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@tnega/core'
import { TransportBase, acceptDaemon, type AcceptOptions, type DaemonLink, type Transport } from '@tnega/daemon-protocol'
import { FsService, type FsRange, type FsWriteOptions, type WorkspaceFs } from '@tnega/fs'
import { RemoteWorkspaceFs, announcedWorkspace } from '@tnega/fs-remote'
import type { ExecutionProvider } from '@tnega/process'
import { remoteExecutionProvider } from '@tnega/process-remote'

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Whether this machine can run the Go daemon tests: a Go toolchain (or a
 * built binary in TNEGA_DAEMON_GO_BIN), and not Windows yet, where the Go
 * daemon has not been run (its terminals and sandbox are not ported there).
 * The release gate's machines may have no Go; the suites skip there.
 */
export const canRunGoDaemon: boolean = process.platform !== 'win32'
  && (Boolean(process.env.TNEGA_DAEMON_GO_BIN) || spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0)
let binary: string | undefined

/** The Go daemon, built for this machine into a temporary folder. */
export function goDaemonBinary(): string {
  if (process.env.TNEGA_DAEMON_GO_BIN) return process.env.TNEGA_DAEMON_GO_BIN
  if (binary) return binary
  const out = join(mkdtempSync(join(tmpdir(), 'tnega-daemon-go-')), process.platform === 'win32' ? 'tnega-daemon.exe' : 'tnega-daemon')
  execFileSync('go', ['build', '-o', out, './cmd/tnega-daemon'], { cwd: packageDir, stdio: 'inherit', env: { ...process.env, CGO_ENABLED: '0' } })
  binary = out
  return out
}

/** A transport over the child's stdin and stdout, one JSON message per line. */
class ChildTransport extends TransportBase implements Transport {
  private buffered = ''

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    super()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.buffered += chunk
      let newline = this.buffered.indexOf('\n')
      while (newline >= 0) {
        const line = this.buffered.slice(0, newline)
        this.buffered = this.buffered.slice(newline + 1)
        if (line) this.deliver(line)
        newline = this.buffered.indexOf('\n')
      }
    })
    child.on('close', () => this.markClosed('daemon exited'))
  }

  send(message: string): void {
    if (this.closed) throw new Error('transport is closed')
    this.child.stdin.write(`${message}\n`)
  }

  close(reason?: string): void {
    if (!this.markClosed(reason)) return
    this.child.stdin.end()
  }
}

export interface GoDaemon {
  link: DaemonLink
  child: ChildProcessWithoutNullStreams
  /** What the daemon wrote to stderr. */
  log(): string
  close(): Promise<void>
}

export interface GoDaemonOptions {
  pipes?: boolean
  env?: Record<string, string>
  deviceId?: string
  /** Refuse the handshake, as a server does for an unknown device. */
  admit?: AcceptOptions['admit']
  /** Sees the child process as soon as it runs. */
  onSpawn?: (child: ChildProcessWithoutNullStreams) => void
}

/** Start the Go daemon for these workspaces and accept its handshake. */
export async function startGoDaemon(workspaces: readonly string[], options: GoDaemonOptions = {}): Promise<GoDaemon> {
  const args = ['--stdio', ...workspaces.flatMap(path => ['--workspace', path])]
  if (options.pipes) args.push('--pipes')
  if (options.deviceId) args.push('--device-id', options.deviceId)
  const child = spawn(goDaemonBinary(), args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...options.env } })
  options.onSpawn?.(child)
  let log = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => { log += chunk })
  const transport = new ChildTransport(child)
  const link = await acceptDaemon(transport, { heartbeat: false, ...(options.admit ? { admit: options.admit } : {}) })
  return {
    link,
    child,
    log: () => log,
    async close() {
      link.close()
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
      child.kill('SIGTERM')
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3_000))])
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    },
  }
}

const opened: GoDaemon[] = []

/** Close every daemon a contract test opened; returns how many there were. */
export async function closeGoDaemons(): Promise<number> {
  const all = opened.splice(0)
  await Promise.all(all.map(item => item.close()))
  return all.length
}

/** A workspace whose Go daemon starts on first use, so `workspace()` stays synchronous. */
class LazyGoFs implements WorkspaceFs {
  private readonly remote: Promise<RemoteWorkspaceFs>

  constructor(readonly root: string) {
    this.remote = startGoDaemon([root]).then(daemon => {
      opened.push(daemon)
      return new RemoteWorkspaceFs(daemon.link, announcedWorkspace(daemon.link, root))
    })
  }

  async realRoot(): Promise<string> { return await (await this.remote).realRoot() }
  async resolve(path: string): Promise<string> { return await (await this.remote).resolve(path) }
  async stat(path: string) { return await (await this.remote).stat(path) }
  async readFile(path: string, range?: FsRange) { return await (await this.remote).readFile(path, range) }
  async writeFile(path: string, data: string | Uint8Array, options?: FsWriteOptions) { await (await this.remote).writeFile(path, data, options) }
  async list(path: string) { return await (await this.remote).list(path) }
  async mkdir(path: string) { await (await this.remote).mkdir(path) }
  async remove(path: string, options?: { recursive?: boolean }) { await (await this.remote).remove(path, options) }
  async rename(from: string, to: string) { await (await this.remote).rename(from, to) }
}

class GoFs extends FsService {
  override workspace(root: string): WorkspaceFs {
    return new LazyGoFs(root)
  }
}

/** Stands in for `fsLocal`: the same plugin shape, files served by the Go daemon. */
export const goFsLocal = {
  name: 'fs-local',
  apply(ctx: Context): void {
    new GoFs(ctx)
  },
}

/**
 * Stands in for `localExecutionProvider`: each call runs on a Go daemon for
 * the folder it names, with the sandbox off (the raw boundary has none).
 * `fetchHttp` goes to the daemon too.
 */
export function goExecution(describeShell?: () => string): ExecutionProvider {
  const daemons = new Map<string, Promise<ExecutionProvider>>()
  const forCwd = async (cwd: string): Promise<ExecutionProvider> => {
    for (const [root, provider] of daemons) {
      const rel = relative(root, cwd)
      if (!rel.startsWith('..') && !isAbsolute(rel)) return await provider
    }
    const provider = startGoDaemon([cwd]).then(daemon => {
      opened.push(daemon)
      return remoteExecutionProvider(daemon.link, {
        workspaceId: daemon.link.workspaces[0]!.id,
        sandbox: () => ({ mode: 'bypass' }),
      })
    })
    daemons.set(cwd, provider)
    return await provider
  }
  let anyDaemon: Promise<ExecutionProvider> | undefined
  return {
    runShell: async request => await (await forCwd(request.cwd)).runShell(request),
    runProcess: async request => await (await forCwd(request.cwd)).runProcess(request),
    fetchHttp: async request => await (await (anyDaemon ??= forCwd(tmpdir()))).fetchHttp(request),
    startShell: async request => await (await forCwd(request.cwd)).startShell!(request),
    startProcess: async request => await (await forCwd(request.cwd)).startProcess!(request),
    ...(describeShell ? { describeShell } : {}),
  }
}
