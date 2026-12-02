import { readFile } from 'node:fs/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { networkInterfaces, totalmem } from 'node:os'
import { join } from 'node:path'
import type { Context, Plugin } from '@tnega/core'
import { daemonGateway, type DaemonGatewayConfig } from '@tnega/daemon-gateway'
import { daemons } from '@tnega/daemons'
import { createRootCertificate, type KeyPairPem } from '@tnega/egress-proxy'
/** The remembered secret the egress proxy sends to GitHub for a box, and a server reads pull request states with. */
export { GITHUB_TOKEN_SECRET } from '@tnega/environment'
import { machineE2B, type E2BMachineConfig } from '@tnega/machine-e2b'
import { machineGvisor, type GvisorMachineConfig } from '@tnega/machine-gvisor'
import { DEFAULT_BOX_MEMORY_MB, machinePool, type MachineLease, type MachinePoolConfig } from '@tnega/machine-pool'
import { MAX_PAYLOAD_BYTES, type DaemonLink } from '@tnega/daemon-protocol'
import { MCP_CONFIG_FILE, parseMcpConfig, type McpLaunchOptions } from '@tnega/coding-agent'
import { RemoteWorkspaceFs, announcedWorkspace } from '@tnega/fs-remote'
import { remoteExecutionProvider, remotePipes } from '@tnega/process-remote'
import { proxiedSecretEnv } from '@tnega/execution-secrets'
import type { WorkspaceFs } from '@tnega/fs'
import type { ExecutionProvider } from '@tnega/process'
import type { MachineSpec } from './compose.js'

export { BOX_WORKSPACE } from '@tnega/machine-pool'

/**
 * Boxes on a server (v2 milestone 3): where each person's runs work. The
 * composition picks the Provider of `ctx.machines` from the host's setting,
 * opens the daemon door (`ctx.daemons` plus the `/daemon` gateway) and the
 * pool that starts, pauses and reclaims boxes. Off unless the host turned it
 * on: nothing here falls back from one Provider to another.
 */
export type MachineProviderSpec =
  | { kind: 'gvisor'; config?: GvisorMachineConfig }
  | { kind: 'e2b'; config: E2BMachineConfig }

export interface MachinesCapabilitySpec {
  provider: MachineProviderSpec
  /** The server's database, for the pool's rows. */
  databaseUrl: string
  pool: Omit<MachinePoolConfig, 'url' | 'sql'>
  /** A listener of the gateway's own on the box-facing address (gVisor). */
  gatewayListen?: { host: string; port: number }
}

/**
 * The server's daemon door: `ctx.daemons` and the `/daemon` WebSocket that
 * `tnega daemon --server` and boxes dial with a daemon token. Every server
 * with sign-in has it; `listen` adds the box-facing listener.
 */
export const daemonDoorCapability: Plugin = {
  name: 'capability:daemon-door',
  inject: ['accounts', 'webServer'],
  async apply(ctx: Context, spec: { listen?: { host: string; port: number }; admit?: DaemonGatewayConfig['admit'] } = {}) {
    await ctx.plugin(daemons)
    await ctx.plugin(daemonGateway, { ...(spec.listen ? { listen: spec.listen } : {}), ...(spec.admit ? { admit: spec.admit } : {}) })
  },
}

/** Boxes on the door: the Provider the host picked and the pool. Mount {@link daemonDoorCapability} first. */
export const machinesCapability: Plugin = {
  name: 'capability:machines',
  inject: ['accounts', 'daemons'],
  async apply(ctx: Context, spec: MachinesCapabilitySpec) {
    if (spec.provider.kind === 'gvisor') await ctx.plugin(machineGvisor, spec.provider.config ?? {})
    else await ctx.plugin(machineE2B, spec.provider.config)
    await ctx.plugin(machinePool, { ...spec.pool, url: spec.databaseUrl })
  },
}

/**
 * The `MachineSpec` a run in a box gets: its daemon's link, and no secret
 * values in the box. `proxied` names the secrets the egress proxy adds
 * (`MachinePool.proxiedSecrets`): commands see a placeholder for each.
 */
export function boxMachine(lease: MachineLease, hostWorkspace: string, proxied?: () => Promise<readonly string[]>): MachineSpec {
  return boxLinkMachine(lease.link, hostWorkspace, proxied)
}

/** A box reached through any link to its daemon (a Project thread's leased link). */
export function boxLinkMachine(link: DaemonLink, hostWorkspace: string, proxied?: () => Promise<readonly string[]>): MachineSpec {
  return { link, secrets: { withholdOthers: true, ...(proxied ? { proxied } : {}) }, hostWorkspace, isolated: true }
}

/**
 * A coding session's MCP servers in a box: read from the box's own
 * `.tnega/mcp.json` and started there over stdin and stdout, beside the files
 * they work on. Undefined when the box's daemon cannot run them (an image
 * built before it could): the session then goes without MCP servers.
 */
export function boxMcp(machine: MachineSpec, cwd: string): McpLaunchOptions | undefined {
  const launch = remotePipes(machine.link)
  if (!launch) return undefined
  const secrets = machine.secrets
  return {
    cwd,
    launch,
    // Servers in a box reach the egress proxy like its commands do: with placeholders, never the keys.
    ...(secrets?.proxied ? { env: () => proxiedSecretEnv(secrets) } : {}),
    readConfig: async () => {
      const files = new RemoteWorkspaceFs(machine.link, announcedWorkspace(machine.link, cwd), cwd)
      if (!(await files.stat(MCP_CONFIG_FILE))) return {}
      return parseMcpConfig(Buffer.from(await files.readFile(MCP_CONFIG_FILE)).toString('utf8'))
    },
  }
}

/**
 * The Workbench's view of a box's workspace, for boxes that keep the work on
 * their own volume (E2B): its files, and git and ripgrep run in the box. The
 * box is its own sandbox, so these run without an inner one; files stay
 * fenced to the workspace by the box's daemon. `release` ends the lease.
 */
export function boxWorkbench(lease: MachineLease): { fs: WorkspaceFs; runProcess: ExecutionProvider['runProcess']; key: string; maxFileBytes: number; release(): void } {
  const workspace = announcedWorkspace(lease.link, lease.workspacePath)
  const execution = remoteExecutionProvider(lease.link, {
    workspaceId: workspace.id,
    sandbox: () => ({ mode: 'bypass', sessionId: 'workbench' }),
  })
  return {
    fs: new RemoteWorkspaceFs(lease.link, workspace, lease.workspacePath),
    runProcess: request => execution.runProcess(request),
    key: `box:${lease.machineId}`,
    // One daemon message carries a whole file: a larger one gets a clear 413, not a protocol error.
    maxFileBytes: MAX_PAYLOAD_BYTES,
    release: () => lease.release(),
  }
}

/** This host's first private IPv4 address: where its boxes reach it. */
export function hostPrivateAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('10.88.')) return entry.address
    }
  }
  return undefined
}

/** The egress CA, kept in the server folder so boxes and restarts agree on it. */
export async function loadEgressRoot(dir: string): Promise<KeyPairPem> {
  const file = join(dir, 'egress-ca.json')
  const saved = await readFile(file, 'utf8').then(text => {
    const value: unknown = JSON.parse(text)
    if (typeof value === 'object' && value !== null && 'certificatePem' in value && 'keyPem' in value
      && typeof value.certificatePem === 'string' && typeof value.keyPem === 'string') {
      return { certificatePem: value.certificatePem, keyPem: value.keyPem }
    }
    throw new Error(`${file} is not an egress CA`)
  }, (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (saved) return saved
  const root = createRootCertificate()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify(root), { mode: 0o600, flag: 'wx' })
  return root
}

export interface MachinesEnvContext {
  /** The server folder: the egress CA is kept there. */
  dir: string
  databaseUrl: string
  publicUrl?: string
}

/**
 * The memory gVisor boxes may use on this host when `TNEGA_BOX_MEMORY_MB` is
 * unset: three quarters of what is left after 1 GiB for the server and
 * Postgres, and never less than one box.
 */
export function defaultBoxMemoryBudgetMb(totalBytes = totalmem()): number {
  return Math.max(DEFAULT_BOX_MEMORY_MB, Math.floor((totalBytes / 2 ** 20 - 1024) * 0.75))
}

/** `TNEGA_BOX_DOZE_MS`: how long after its last call a box is frozen; `off` never. */
function dozeSetting(env: NodeJS.ProcessEnv): { dozeAfterMs?: number | false } {
  const raw = env.TNEGA_BOX_DOZE_MS?.trim().toLowerCase()
  if (!raw) return {}
  if (raw === 'off') return { dozeAfterMs: false }
  return { dozeAfterMs: wholePositive(env, 'TNEGA_BOX_DOZE_MS', 1_000) }
}

/** A whole number of at least 1, or the fallback when unset. */
function wholePositive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = positive(env, name, fallback)
  if (!Number.isInteger(value)) throw new Error(`${name} must be a whole number of at least 1`)
  return value
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`)
  return value
}

/**
 * The boxes a server's environment asks for, or undefined when they are off.
 *
 * - `TNEGA_MACHINE`: `gvisor`, `e2b` or `off` (default). Anything else is refused.
 * - `TNEGA_BOX_TEMPLATE`: the template (default `tnega-box`).
 * - `TNEGA_BOX_NETWORK`: `egress` (default), `none` or `open`.
 * - `TNEGA_BOX_ADDRESS`: the IPv4 address boxes reach this host at (gVisor; default the first private one).
 * - `TNEGA_BOX_SERVER_URL`: where a box's daemon dials; for gVisor default `ws://<box address>:<TNEGA_BOX_DAEMON_PORT>/daemon`,
 *   for E2B the `wss://` form of `TNEGA_PUBLIC_URL`.
 * - `TNEGA_BOX_DAEMON_PORT` (default 7779) and `TNEGA_EGRESS_PORT` (default 7778) on the box address.
 * - `TNEGA_BOX_DAEMON`: `node` (default) or `go`, the daemon a box starts (the Go one needs a template built with it).
 * - Host budgets (v2 box scheduling §3.2): `TNEGA_BOX_MEMORY_MB`, the memory gVisor boxes may hold on
 *   this host (default {@link defaultBoxMemoryBudgetMb}); `TNEGA_BOX_SLOTS`, boxes running a tool call at
 *   once (default the CPU count); `TNEGA_BOX_MAX`, an extra cap on running boxes (E2B: default 3, the only cap).
 * - `TNEGA_BOX_DOZE_MS`: freeze a box this long after its last call (default 1000), `off` never (§3.5).
 * - `TNEGA_BOX_IDLE_MINUTES` (default 10), `TNEGA_BOX_RECLAIM_DAYS` (default 7).
 * - gVisor: `TNEGA_BOXD_SOCKET`, the socket of `tnega boxd`. Set, this server
 *   runs no box command itself and needs no root; unset, it runs them and must be root.
 * - E2B: `E2B_API_KEY`, `E2B_API_URL` (default `https://api.e2b.app`).
 */
export async function machinesSpecFromEnv(env: NodeJS.ProcessEnv, host: MachinesEnvContext): Promise<MachinesCapabilitySpec | undefined> {
  const kind = env.TNEGA_MACHINE?.trim().toLowerCase() || 'off'
  if (kind === 'off') return undefined
  if (kind !== 'gvisor' && kind !== 'e2b') throw new Error(`unknown TNEGA_MACHINE: ${env.TNEGA_MACHINE}; use gvisor, e2b or off`)
  const network = env.TNEGA_BOX_NETWORK?.trim() || 'egress'
  if (network !== 'egress' && network !== 'none' && network !== 'open') throw new Error('TNEGA_BOX_NETWORK must be egress, none or open')
  const daemon = env.TNEGA_BOX_DAEMON?.trim().toLowerCase() || 'node'
  if (daemon !== 'node' && daemon !== 'go') throw new Error('TNEGA_BOX_DAEMON must be node or go')
  const address = env.TNEGA_BOX_ADDRESS?.trim() || hostPrivateAddress()
  if (!address) throw new Error('no private IPv4 address for boxes to reach this host; set TNEGA_BOX_ADDRESS')
  const egressPort = positive(env, 'TNEGA_EGRESS_PORT', 7778)
  const daemonPort = positive(env, 'TNEGA_BOX_DAEMON_PORT', 7779)
  const pool = {
    template: env.TNEGA_BOX_TEMPLATE?.trim() || 'tnega-box',
    network,
    ...(daemon === 'go' ? { daemon } : {}),
    ...(env.TNEGA_BOX_MAX?.trim() ? { maxRunning: wholePositive(env, 'TNEGA_BOX_MAX', 3) } : {}),
    ...(env.TNEGA_BOX_SLOTS?.trim() ? { activeSlots: wholePositive(env, 'TNEGA_BOX_SLOTS', 1) } : {}),
    ...dozeSetting(env),
    idlePauseMs: positive(env, 'TNEGA_BOX_IDLE_MINUTES', 10) * 60_000,
    reclaimAfterMs: positive(env, 'TNEGA_BOX_RECLAIM_DAYS', 7) * 24 * 3_600_000,
    ...(network === 'egress'
      ? { egress: { listen: { host: address, port: egressPort }, advertise: address, root: await loadEgressRoot(host.dir) } }
      : {}),
  } satisfies Partial<MachinePoolConfig>
  if (kind === 'gvisor') {
    const serverUrl = env.TNEGA_BOX_SERVER_URL?.trim() || `ws://${address}:${daemonPort}/daemon`
    const socket = env.TNEGA_BOXD_SOCKET?.trim()
    return {
      provider: socket ? { kind: 'gvisor', config: { socket } } : { kind: 'gvisor' },
      databaseUrl: host.databaseUrl,
      // The box reaches the gateway over its own link to this host, never past it.
      pool: {
        ...pool,
        memoryBudgetMb: wholePositive(env, 'TNEGA_BOX_MEMORY_MB', defaultBoxMemoryBudgetMb()),
        serverUrl,
        plainServer: serverUrl.startsWith('ws://'),
        hostWorkspace: true,
        isolation: 'gvisor',
      },
      gatewayListen: { host: address, port: daemonPort },
    }
  }
  const apiKey = env.E2B_API_KEY?.trim()
  if (!apiKey) throw new Error('TNEGA_MACHINE=e2b needs E2B_API_KEY')
  const publicUrl = env.TNEGA_BOX_SERVER_URL?.trim() || (host.publicUrl?.startsWith('https://') ? `wss://${new URL(host.publicUrl).host}/daemon` : undefined)
  if (!publicUrl?.startsWith('wss://')) throw new Error('TNEGA_MACHINE=e2b needs the server on https (TNEGA_PUBLIC_URL) or TNEGA_BOX_SERVER_URL=wss://…')
  return {
    provider: { kind: 'e2b', config: { apiUrl: env.E2B_API_URL?.trim() || 'https://api.e2b.app', apiKey } },
    databaseUrl: host.databaseUrl,
    // An E2B box cannot mount this host's folder: its workspace is its own volume.
    pool: { ...pool, serverUrl: publicUrl, hostWorkspace: false, isolation: 'microvm' },
  }
}
