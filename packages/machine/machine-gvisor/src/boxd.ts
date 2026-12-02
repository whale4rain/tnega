import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, chown, lstat, mkdir, open, readFile, readlink, readdir, realpath, rm, rmdir } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@tnega/core'
import {
  BOX_ISOLATION_LEVELS,
  MachineError,
  MachineService,
  validateBoxSpec,
  type BoxIsolation,
  type BoxNetwork,
  type BoxResources,
  type BoxSpec,
  type MachineErrorCode,
  type MachineFence,
  type MachineProvider,
  type MachineRef,
  type MachineState,
  type MachineStats,
} from '@tnega/machine'

/**
 * `tnega boxd`: the one root process of a gVisor host (issue #91). The server
 * runs as an ordinary user and asks boxd, over a unix socket, to start,
 * pause, stop or look at a box; boxd alone runs runsc, `ip`, `nft` and the
 * cgroups. A server that is taken over can only start and stop boxes from
 * the templates already on the host, in the folders the operator allowed.
 *
 * The protocol is one JSON object per line, answered by `id`:
 *
 * ```jsonc
 * {"id":1,"method":"start","params":{"key":"<machine row id>","spec":{ … BoxSpec … }}}
 * {"id":2,"method":"pause","params":{"ref":"tnega-0123456789abcdef"}}
 * {"id":1,"result":{"ref":"tnega-0123456789abcdef"}}
 * {"id":2,"error":{"code":"MACHINE_INVALID","message":"…"}}
 * ```
 *
 * boxd trusts nothing the server sends: keys and refs are checked, the spec is
 * parsed field by field and validated again, and a host folder must lie
 * strictly below a workspace root the operator named and belong to an owner
 * the operator allowed (never root). The folder is opened once and bind
 * mounted from that open handle to a root-only pin folder, so a link swapped
 * in after the check is not followed and runsc still sees an ordinary folder.
 */

export type BoxdMethod = 'start' | 'pause' | 'stop' | 'status' | 'freeze' | 'thaw' | 'stats'

export const BOXD_METHODS: readonly BoxdMethod[] = ['start', 'pause', 'stop', 'status', 'freeze', 'thaw', 'stats']

/** The box ids boxd hands out (`boxId`): nothing else is ever passed to runsc. */
export const BOX_REF = /^tnega-[0-9a-f]{16}$/u

export const MAX_KEY_LENGTH = 512

/** A request line longer than this is not a box request; the connection is closed. */
export const MAX_LINE_BYTES = 256 * 1024

const MACHINE_ERROR_CODES: readonly MachineErrorCode[] = ['SANDBOX_UNAVAILABLE', 'MACHINE_UNAVAILABLE', 'MACHINE_INVALID', 'MACHINE_SPEC_CHANGED', 'STALE_EPOCH', 'MACHINE_FAILED']

/** An optional lease epoch: a whole number, or nothing. */
function parseFence(value: unknown): MachineFence | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 0) {
    return invalid('fence must be { epoch: a whole number }')
  }
  return { epoch: value.epoch }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(message: string): never {
  throw new MachineError(message, 'MACHINE_INVALID')
}

function stringField(value: Record<string, unknown>, name: string): string {
  const field = value[name]
  if (typeof field !== 'string') invalid(`${name} must be a string`)
  return field
}

function optionalString(value: Record<string, unknown>, name: string): string | undefined {
  const field = value[name]
  if (field === undefined) return undefined
  if (typeof field !== 'string') invalid(`${name} must be a string`)
  return field
}

function stringMap(value: unknown, name: string): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) invalid(`${name} must be an object of strings`)
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') invalid(`${name}.${key} must be a string`)
    out[key] = entry
  }
  return out
}

function optionalNumber(value: Record<string, unknown>, name: string): number | undefined {
  const field = value[name]
  if (field === undefined) return undefined
  if (typeof field !== 'number' || !Number.isFinite(field)) invalid(`resources.${name} must be a number`)
  return field
}

function parseResources(value: unknown): BoxResources | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) invalid('resources must be an object')
  const cpus = optionalNumber(value, 'cpus')
  const memoryMb = optionalNumber(value, 'memoryMb')
  const pids = optionalNumber(value, 'pids')
  return {
    ...(cpus === undefined ? {} : { cpus }),
    ...(memoryMb === undefined ? {} : { memoryMb }),
    ...(pids === undefined ? {} : { pids }),
  }
}

function parseNetwork(value: unknown): BoxNetwork {
  if (!isRecord(value)) invalid('network must be an object')
  if (value.mode === 'open') return { mode: 'open' }
  if (value.mode === 'none') return { mode: 'none' }
  if (value.mode !== 'egress') invalid('network.mode must be egress, none or open')
  const egress = value.egress
  if (!isRecord(egress)) invalid('network.egress must be an object')
  const addresses = egress.proxyAddresses
  if (!Array.isArray(addresses)) invalid('network.egress.proxyAddresses must be a list')
  const proxyAddresses = addresses.map(address => typeof address === 'string' ? address : invalid('network.egress.proxyAddresses must be strings'))
  return {
    mode: 'egress',
    egress: {
      proxyUrl: stringField(egress, 'proxyUrl'),
      proxyAddresses,
      token: stringField(egress, 'token'),
      caCertificate: stringField(egress, 'caCertificate'),
    },
  }
}

function parseIsolation(value: unknown): BoxIsolation | undefined {
  if (value === undefined) return undefined
  const level = BOX_ISOLATION_LEVELS.find(entry => entry === value)
  return level ?? invalid(`isolation must be one of ${BOX_ISOLATION_LEVELS.join(', ')}`)
}

/**
 * A {@link BoxSpec} from untrusted JSON: every field read by name and type,
 * unknown fields dropped, then {@link validateBoxSpec}. Throws
 * `MACHINE_INVALID` for anything else.
 */
export function parseBoxSpec(value: unknown): BoxSpec {
  if (!isRecord(value)) invalid('spec must be an object')
  const daemon = value.daemon
  if (!isRecord(daemon)) invalid('spec.daemon must be an object')
  const hostWorkspace = optionalString(value, 'hostWorkspace')
  const env = stringMap(value.env, 'env')
  const resources = parseResources(value.resources)
  const isolation = parseIsolation(value.isolation)
  const labels = stringMap(value.labels, 'labels')
  const specHash = optionalString(value, 'specHash')
  const spec: BoxSpec = {
    template: stringField(value, 'template'),
    daemon: { serverUrl: stringField(daemon, 'serverUrl'), token: stringField(daemon, 'token') },
    workspacePath: stringField(value, 'workspacePath'),
    network: parseNetwork(value.network),
    ...(hostWorkspace === undefined ? {} : { hostWorkspace }),
    ...(env === undefined ? {} : { env }),
    ...(resources === undefined ? {} : { resources }),
    ...(isolation === undefined ? {} : { isolation }),
    ...(labels === undefined ? {} : { labels }),
    ...(specHash === undefined ? {} : { specHash }),
  }
  validateBoxSpec(spec)
  return spec
}

export function assertBoxKey(key: unknown): string {
  if (typeof key !== 'string' || !key.trim() || key.length > MAX_KEY_LENGTH) invalid(`key must be a non-empty string of at most ${MAX_KEY_LENGTH} characters`)
  return key
}

export function assertBoxRef(ref: unknown): string {
  if (typeof ref !== 'string' || !BOX_REF.test(ref)) invalid('ref must be a box id (tnega- and 16 hex digits)')
  return ref
}

/** Whether `path` is strictly below `root`: the root itself is never a box's folder. */
function isBelow(root: string, path: string): boolean {
  const rest = relative(root, path)
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

/** Which host folders a box may mount, and as whom it may then write. */
export interface WorkspacePolicy {
  /** Real paths (links resolved when boxd started); a box's folder lies strictly below one. */
  roots: readonly string[]
  /** The only uids a mounted folder may belong to (the box writes as that owner). Never 0. */
  owners: readonly number[]
}

/**
 * A host folder boxd checked and bind mounted under its pin root, so the box
 * sees the very folder that was checked.
 */
export interface PinnedFolder {
  /** A folder under the pin root that is a bind mount of the checked folder. */
  path: string
  uid: number
  /** Device and inode of the checked folder: two pins of one folder share them. */
  dev: number
  ino: number
  close(): Promise<void>
}

/** Where boxd mounts the folders it pinned; root-only, never inside a workspace root. */
export const DEFAULT_PIN_ROOT = '/run/tnega/pins'

/**
 * Run `mount` (or `umount`) and turn a failure into an answer the server can
 * show. `invalid` on the caller's side keeps MACHINE_INVALID for bad input;
 * this is the host refusing to do its part, so it is SANDBOX_UNAVAILABLE.
 */
function hostMount(args: string[], what: string): Promise<void> {
  return new Promise<void>((done, fail) => {
    execFile(args[0]!, args.slice(1), { timeout: 10_000 }, (error, _stdout, stderr) => {
      if (error) {
        const detail = String(stderr).trim().split('\n')[0]?.slice(0, 200) || error.message
        fail(new MachineError(`boxd could not ${what}: ${detail}`, 'SANDBOX_UNAVAILABLE'))
        return
      }
      done()
    })
  })
}

/** Undo the octal escapes `/proc/self/mountinfo` writes for spaces, tabs, newlines and backslashes. */
function unescapeMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/gu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 8)))
}

/** Whether `path` (a real path) is a mount point in boxd's own mount namespace. */
export async function isMountPoint(path: string, mountinfo = '/proc/self/mountinfo'): Promise<boolean> {
  const text = await readFile(mountinfo, 'utf8').catch(() => '')
  // Field 5 of each line is the mount point.
  return text.split('\n').some(line => {
    const point = line.split(' ')[4]
    return point !== undefined && unescapeMountPath(point) === path
  })
}

/**
 * Make sure the pin root is boxd's own folder: real, owned by boxd's uid and
 * closed to everybody else, so a server or a member cannot plant or replace a
 * pin. As root it also turns the folder into a private mount point, bind
 * mounting it onto itself first when it is not one yet (`--make-rprivate`
 * only works on a mount point), so a pin does not spread to other mount
 * namespaces. Answers whether boxd made that self mount, so close can undo it.
 */
async function assertPinRoot(pinRoot: string): Promise<boolean> {
  await mkdir(pinRoot, { recursive: true, mode: 0o700 })
  const entry = await lstat(pinRoot)
  const me = process.getuid?.() ?? 0
  if (!entry.isDirectory()) throw new Error(`${pinRoot} is not a folder; boxd keeps its pinned folders in a folder of its own`)
  if (entry.uid !== me) throw new Error(`${pinRoot} belongs to uid ${entry.uid}; boxd needs it to be its own (uid ${me})`)
  if ((entry.mode & 0o077) !== 0) throw new Error(`${pinRoot} is reachable by others; make it 0700`)
  // Only root can pin at all; a boxd that is not root refuses every host folder at mount time.
  if (process.platform !== 'linux' || me !== 0) return false
  const bound = !await isMountPoint(pinRoot)
  if (bound) await hostMount(['mount', '--bind', pinRoot, pinRoot], `make ${pinRoot} a mount point`)
  try {
    await hostMount(['mount', '--make-rprivate', pinRoot], `make ${pinRoot} a private mount point`)
  } catch (error) {
    if (bound) await hostMount(['umount', pinRoot], `unmount ${pinRoot}`).catch(() => undefined)
    throw error
  }
  return bound
}

/**
 * Remove an empty pin folder. Never recursive: if the unmount did not take,
 * the folder still shows a member's files, and those must not be deleted.
 */
async function removePinFolder(path: string): Promise<void> {
  await rmdir(path).catch((error: unknown) => {
    if (isRecord(error) && error.code === 'ENOENT') return
    throw error
  })
}

/** The real path of `path`, or of its nearest existing ancestor plus the rest: pins may not exist yet. */
async function realTarget(path: string): Promise<string> {
  const real = await realpath(path).catch(() => undefined)
  if (real !== undefined) return real
  const parent = dirname(path)
  if (parent === path) return path
  return join(await realTarget(parent), path.slice(parent.length + 1))
}

/** Unmount and remove pins a previous boxd left behind; no box from it can restore them anyway. */
async function clearStalePins(pinRoot: string): Promise<void> {
  for (const entry of await readdir(pinRoot).catch(() => [] as string[])) {
    const path = join(pinRoot, entry)
    await hostMount(['umount', '-R', path], `unmount stale pin ${path}`).catch(() => undefined)
    // A pin that would not unmount stays: rmdir refuses it rather than emptying the folder behind it.
    await removePinFolder(path).catch(() => undefined)
  }
}

/**
 * Open a host folder once and check what was opened: a folder, not a link,
 * strictly below a workspace root, and owned by an allowed, non-root uid.
 * Then bind mount it from the open handle to a fresh folder under the pin
 * root, and hand back that folder. runsc cannot bind `/proc/<pid>/fd/<n>`
 * (`mount` rejects the source), but mounting it here keeps the same promise:
 * {@link PinnedFolder.path} names the folder that was checked even if its own
 * path is swapped for a link afterwards (issue #91 review: the server owns the
 * members folder and could otherwise race the check).
 */
export async function pinHostWorkspace(path: string, policy: WorkspacePolicy, pinRoot = DEFAULT_PIN_ROOT): Promise<PinnedFolder> {
  if (!policy.roots.length) invalid('this box host mounts no host folders: start boxd with --workspace-root')
  if (!policy.owners.length) invalid('this box host mounts no host folders: start boxd with --owner')
  if (!isAbsolute(path)) invalid('hostWorkspace must be an absolute path')
  // O_NOFOLLOW: the folder itself may not be a link; the real path below is read from the open folder.
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch(() => invalid(`host folder ${path} does not exist, is not a folder, or is a link`))
  let pin: string | undefined
  try {
    const entry = await handle.stat()
    if (!entry.isDirectory()) invalid(`host folder ${path} is not a folder`)
    if (entry.uid === 0) invalid(`host folder ${path} belongs to root; a box may not write as root`)
    if (!policy.owners.includes(entry.uid)) invalid(`host folder ${path} belongs to uid ${entry.uid}, which this box host does not let boxes write as`)
    const real = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => invalid('boxd needs /proc to pin a host folder'))
    if (!policy.roots.some(root => isBelow(root, real))) invalid(`host folder ${path} is not inside the workspace roots this box host allows`)
    // The mount source is the open handle, so the mount cannot be raced onto another folder.
    pin = join(pinRoot, randomUUID())
    await mkdir(pin, { mode: 0o700 })
    try {
      await hostMount(['mount', '--bind', `/proc/${process.pid}/fd/${handle.fd}`, pin], `pin host folder ${path}`)
    } catch (error) {
      await removePinFolder(pin).catch(() => undefined)
      throw error
    }
    const pinned = pin
    return {
      path: pinned,
      uid: entry.uid,
      dev: entry.dev,
      ino: entry.ino,
      close: async () => {
        try {
          await hostMount(['umount', '-R', pinned], `unmount pin ${pinned}`)
        } finally {
          await handle.close()
        }
        // Only once the unmount took: an empty folder of boxd's own is all that is left.
        await removePinFolder(pinned)
      },
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export interface BoxdOptions {
  /** The unix socket to listen on. */
  socket: string
  /** What runs the boxes: `GvisorMachines` in production. */
  machines: MachineProvider
  /** Folders whose subfolders a box may mount. Resolved once, when boxd starts. */
  workspaceRoots: readonly string[]
  /** The uids a mounted folder may belong to (`--owner`). */
  owners: readonly number[]
  /** The group allowed to connect (socket mode 0660, this gid). Without it only root may connect. */
  gid?: number
  /** Where host folders are pinned by bind mount. Default {@link DEFAULT_PIN_ROOT}. */
  pinRoot?: string
}

export interface Boxd {
  readonly socket: string
  close(): Promise<void>
}

type Answer = { result: unknown } | { error: { code: MachineErrorCode; message: string; ref?: string } }

function errorAnswer(error: unknown): Answer {
  if (error instanceof MachineError) {
    return { error: { code: error.code, message: error.message, ...(error.ref === undefined ? {} : { ref: error.ref }) } }
  }
  return { error: { code: 'MACHINE_FAILED', message: error instanceof Error ? error.message : String(error) } }
}

/** A pin a box mounts, by the box's ref, with the key it was started under. */
interface LivePin {
  key: string
  pinned: PinnedFolder
}

/** boxd's state between requests. */
interface BoxdState {
  options: BoxdOptions
  policy: WorkspacePolicy
  pinRoot: string
  pins: Map<string, LivePin>
  /** The start under way for each key: starts of one box run one after another. */
  starting: Map<string, Promise<unknown>>
}

/** Run starts of one key one after another, so two of them never pin and unpin across each other. */
async function serially<T>(state: BoxdState, key: string, run: () => Promise<T>): Promise<T> {
  const previous = state.starting.get(key) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(run)
  state.starting.set(key, next)
  try {
    return await next
  } finally {
    if (state.starting.get(key) === next) state.starting.delete(key)
  }
}

async function startWithPin(state: BoxdState, key: string, spec: BoxSpec, hostWorkspace: string): Promise<MachineRef> {
  const { options, pins } = state
  // The box gets the folder that was checked, pinned under boxd's root, never the name again.
  const pinned = await pinHostWorkspace(hostWorkspace, state.policy, state.pinRoot)
  const current = [...pins.entries()].find(([, live]) => live.key === key)
  if (current && await options.machines.status(current[0]) === 'running') {
    // A running box already mounts its pin; the Provider answers a second start
    // with the same box, so the new pin is not needed and the old one must stay.
    await pinned.close()
    const [, live] = current
    if (live.pinned.dev !== pinned.dev || live.pinned.ino !== pinned.ino) {
      throw new MachineError(`box ${current[0]} already runs on another host folder; stop it before starting it on ${hostWorkspace}`, 'MACHINE_INVALID', { ref: current[0] })
    }
    return options.machines.start(key, { ...spec, hostWorkspace: live.pinned.path })
  }
  let ref: MachineRef
  try {
    ref = await options.machines.start(key, { ...spec, hostWorkspace: pinned.path })
  } catch (error) {
    await pinned.close()
    throw error
  }
  // Keep the pin while the box lives: a checkpoint restores its mounts by this path.
  const previous = pins.get(ref.ref)
  pins.set(ref.ref, { key, pinned })
  if (previous) await previous.pinned.close()
  return ref
}

async function releasePin(state: BoxdState, ref: string): Promise<void> {
  const live = state.pins.get(ref)
  if (!live) return
  state.pins.delete(ref)
  await live.pinned.close()
}

async function answer(state: BoxdState, method: unknown, params: unknown): Promise<Answer> {
  const { options } = state
  try {
    const fields = isRecord(params) ? params : invalid('params must be an object')
    switch (method) {
      case 'start': {
        const key = assertBoxKey(fields.key)
        const spec = parseBoxSpec(fields.spec)
        const { hostWorkspace } = spec
        const ref = await serially(state, key, () => hostWorkspace === undefined
          ? options.machines.start(key, spec)
          : startWithPin(state, key, spec, hostWorkspace))
        return { result: { ref: ref.ref } }
      }
      case 'pause':
        await options.machines.pause(assertBoxRef(fields.ref), parseFence(fields.fence))
        return { result: {} }
      case 'stop': {
        const ref = assertBoxRef(fields.ref)
        await options.machines.stop(ref, parseFence(fields.fence))
        await releasePin(state, ref)
        return { result: {} }
      }
      case 'freeze':
      case 'thaw': {
        const ref = assertBoxRef(fields.ref)
        const fence = parseFence(fields.fence)
        const act = method === 'freeze' ? options.machines.freeze : options.machines.thaw
        if (!act) return invalid(`this host's boxes cannot ${method}`)
        await act.call(options.machines, ref, fence)
        return { result: {} }
      }
      case 'stats': {
        const stats = await options.machines.stats?.(assertBoxRef(fields.ref)) ?? {}
        return { result: { ...stats } }
      }
      case 'status': {
        const ref = assertBoxRef(fields.ref)
        const machineState = await options.machines.status(ref)
        if (machineState === 'missing') await releasePin(state, ref)
        return { result: { state: machineState } }
      }
      default:
        return invalid(`unknown method; boxd answers ${BOXD_METHODS.join(', ')}`)
    }
  } catch (error) {
    return errorAnswer(error)
  }
}

/** Lines from a socket, at most {@link MAX_LINE_BYTES} each; a longer one ends the connection. */
function onLines(socket: Socket, handle: (line: string) => void): void {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line) handle(line)
      newline = buffer.indexOf('\n')
    }
    if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) socket.destroy()
  })
}

async function removeStaleSocket(path: string): Promise<void> {
  const entry = await lstat(path).catch(() => undefined)
  if (!entry) return
  if (!entry.isSocket()) throw new Error(`${path} exists and is not a socket; refusing to replace it`)
  // A socket nobody answers on is left from a boxd that did not exit cleanly.
  const live = await new Promise<boolean>(done => {
    const probe = createConnection(path)
    probe.once('connect', () => { probe.destroy(); done(true) })
    probe.once('error', () => done(false))
  })
  if (live) throw new Error(`another boxd is listening on ${path}`)
  await rm(path, { force: true })
}

/**
 * The socket's folder must be a real folder owned by boxd's own user and
 * writable by nobody else; otherwise someone could swap the socket for a link
 * between listen and chown.
 */
async function assertSocketFolder(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o755 })
  const entry = await lstat(dir)
  const me = process.getuid?.() ?? 0
  if (!entry.isDirectory()) throw new Error(`${dir} is not a folder; boxd keeps its socket in a folder of its own`)
  if (entry.uid !== me) throw new Error(`${dir} belongs to uid ${entry.uid}; boxd needs it to be its own (uid ${me})`)
  if ((entry.mode & 0o022) !== 0) throw new Error(`${dir} is writable by others; make it 0755`)
}

/** Listen on `options.socket` and serve the four box verbs. */
export async function startBoxd(options: BoxdOptions): Promise<Boxd> {
  const socketPath = resolve(options.socket)
  if (options.owners.includes(0)) throw new Error('boxd never lets a box write as root: drop uid 0 from --owner')
  const policy: WorkspacePolicy = {
    roots: await Promise.all(options.workspaceRoots.map(root => realpath(root).catch(() => {
      throw new Error(`workspace root ${root} does not exist`)
    }))),
    owners: options.owners,
  }
  const pinRoot = await realTarget(resolve(options.pinRoot ?? DEFAULT_PIN_ROOT))
  for (const root of policy.roots) {
    if (root === pinRoot || isBelow(pinRoot, root) || isBelow(root, pinRoot)) {
      throw new Error(`the pin root ${pinRoot} may not overlap workspace root ${root}`)
    }
  }
  await assertSocketFolder(dirname(socketPath))
  await removeStaleSocket(socketPath)
  const boundPinRoot = await assertPinRoot(pinRoot)
  await clearStalePins(pinRoot)
  const state: BoxdState = { options, policy, pinRoot, pins: new Map(), starting: new Map() }
  const connections = new Set<Socket>()
  const server: Server = createServer(socket => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
    socket.on('error', () => undefined)
    onLines(socket, line => {
      let request: unknown
      try { request = JSON.parse(line) } catch { request = undefined }
      const id = isRecord(request) && (typeof request.id === 'number' || typeof request.id === 'string') ? request.id : null
      const pending = isRecord(request)
        ? answer(state, request.method, request.params)
        : Promise.resolve(errorAnswer(new MachineError('a request is one JSON object per line', 'MACHINE_INVALID')))
      void pending.then(reply => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ id, ...reply })}\n`)
      })
    })
  })
  // Nobody but root and the socket's group may connect: a narrow umask closes the gap before chmod.
  const umask = process.umask(0o177)
  try {
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(socketPath, () => { server.off('error', fail); done() })
    })
  } finally {
    process.umask(umask)
  }
  // Only ever hand out the socket we made: the folder is ours alone, and this is still a socket.
  if (!(await lstat(socketPath)).isSocket()) {
    server.close()
    throw new Error(`${socketPath} is no longer boxd's socket`)
  }
  if (options.gid !== undefined) await chown(socketPath, process.getuid?.() ?? 0, options.gid)
  await chmod(socketPath, options.gid === undefined ? 0o600 : 0o660)
  return {
    socket: socketPath,
    async close() {
      for (const socket of connections) socket.destroy()
      await new Promise<void>(done => server.close(() => done()))
      await rm(socketPath, { force: true })
      for (const live of state.pins.values()) await live.pinned.close().catch(() => undefined)
      state.pins.clear()
      // The self mount that made the pin root private goes with boxd; a restart makes it again.
      if (boundPinRoot) await hostMount(['umount', pinRoot], `unmount ${pinRoot}`).catch(() => undefined)
    },
  }
}

/** The uid of a user in `/etc/passwd`, for `--owner`. */
export async function userId(name: string, file = '/etc/passwd'): Promise<number> {
  if (/^\d+$/u.test(name)) return Number(name)
  const text = await readFile(file, 'utf8').catch(() => '')
  for (const line of text.split('\n')) {
    const [user, , uid] = line.split(':')
    if (user === name && uid !== undefined && /^\d+$/u.test(uid)) return Number(uid)
  }
  throw new Error(`no user named ${name}`)
}

/** The gid of a group in `/etc/group`, for `--group`. */
export async function groupId(name: string, file = '/etc/group'): Promise<number> {
  if (/^\d+$/u.test(name)) return Number(name)
  const text = await readFile(file, 'utf8').catch(() => '')
  for (const line of text.split('\n')) {
    const [group, , gid] = line.split(':')
    if (group === name && gid !== undefined && /^\d+$/u.test(gid)) return Number(gid)
  }
  throw new Error(`no group named ${name}; create it with groupadd ${name}`)
}

export interface GvisorClientConfig {
  /** boxd's socket. */
  socket: string
  /** How long one call may take. Default 3 minutes: a start restores a checkpoint. */
  timeoutMs?: number
}

let nextRequestId = 1

/**
 * `ctx.machines` on a server that is not root: every call goes to boxd over
 * its socket. It runs no host command itself.
 */
export class GvisorMachinesClient extends MachineService {
  readonly kind = 'gvisor'

  constructor(ctx: Context, private readonly config: GvisorClientConfig) {
    super(ctx)
  }

  private call(method: BoxdMethod, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = nextRequestId++
    return new Promise((done, fail) => {
      const socket = createConnection(this.config.socket)
      let settled = false
      const finish = (outcome: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        outcome()
      }
      const timer = setTimeout(() => finish(() => fail(new MachineError(`boxd did not answer ${method} within ${Math.round((this.config.timeoutMs ?? 180_000) / 1000)} s`, 'MACHINE_FAILED'))), this.config.timeoutMs ?? 180_000)
      socket.once('error', (error: Error) => finish(() => fail(new MachineError(`cannot reach boxd at ${this.config.socket} (${error.message}); is tnega boxd running, and is this user in its group?`, 'MACHINE_UNAVAILABLE', { cause: error }))))
      socket.once('close', () => finish(() => fail(new MachineError(`boxd closed the connection during ${method}`, 'MACHINE_FAILED'))))
      onLines(socket, line => {
        let reply: unknown
        try { reply = JSON.parse(line) } catch { reply = undefined }
        if (!isRecord(reply) || reply.id !== id) return
        const { error, result } = reply
        if (isRecord(error)) {
          const code = MACHINE_ERROR_CODES.find(entry => entry === error.code) ?? 'MACHINE_FAILED'
          const message = typeof error.message === 'string' ? error.message : 'boxd refused the request'
          const ref = typeof error.ref === 'string' ? error.ref : undefined
          finish(() => fail(new MachineError(message, code, ref === undefined ? undefined : { ref })))
          return
        }
        finish(() => done(isRecord(result) ? result : {}))
      })
      socket.once('connect', () => socket.write(`${JSON.stringify({ id, method, params })}\n`))
    })
  }

  async start(key: string, spec: BoxSpec): Promise<MachineRef> {
    validateBoxSpec(spec)
    const { ref } = await this.call('start', { key, spec })
    if (typeof ref !== 'string') throw new MachineError('boxd answered start without a ref', 'MACHINE_FAILED')
    return { ref }
  }

  async pause(ref: string, fence?: MachineFence): Promise<void> {
    await this.call('pause', { ref, ...(fence ? { fence } : {}) })
  }

  async stop(ref: string, fence?: MachineFence): Promise<void> {
    await this.call('stop', { ref, ...(fence ? { fence } : {}) })
  }

  override async freeze(ref: string, fence?: MachineFence): Promise<void> {
    await this.call('freeze', { ref, ...(fence ? { fence } : {}) })
  }

  override async thaw(ref: string, fence?: MachineFence): Promise<void> {
    await this.call('thaw', { ref, ...(fence ? { fence } : {}) })
  }

  override async stats(ref: string): Promise<MachineStats> {
    const { memoryBytes, cpuNanos } = await this.call('stats', { ref })
    return {
      ...(typeof memoryBytes === 'number' ? { memoryBytes } : {}),
      ...(typeof cpuNanos === 'number' ? { cpuNanos } : {}),
    }
  }

  async status(ref: string): Promise<MachineState> {
    const { state } = await this.call('status', { ref })
    if (state === 'running' || state === 'frozen' || state === 'paused' || state === 'exited' || state === 'missing') return state
    throw new MachineError('boxd answered status without a state', 'MACHINE_FAILED')
  }
}
