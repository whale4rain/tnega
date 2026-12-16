import type { MemoryFolder } from '@tnega/memory'
import { DurableInbox, AgentRegistry, type LiveAgent } from '@tnega/agent'
import { Context } from '@tnega/core'
import type { PtcRuntimeQuickjsConfig } from '@tnega/ptc-runtime-quickjs'
import { PlaywrightBrowserHost } from '@tnega/browser-playwright'
import { ProcessRegistry, type ToolsService } from '@tnega/tools'
import { ApprovalBroker, type PermissionMode } from '@tnega/approval-host'
import { ProjectHost, type ProjectExtension, type PullRequestForge, type PullRequestLookup, type ThreadMachines, type UnattendedLimits } from '@tnega/project-host'
import type { HotPluginHost } from '@tnega/plugin-host'
import type { PluginWorkshop } from '@tnega/plugin-host'
import type { WebServerService } from '@tnega/web-kit'
import type { SqliteSessionIndex } from '@tnega/session-search-sqlite'
import type { SecretVault } from '@tnega/secrets-local'
import type { SessionStore } from '@tnega/session-store'
import type { EffectService } from '@tnega/effects'
import type { MachineSpec } from '@tnega/runtime'
import type { RunFeeds } from './run-feed.js'

/**
 * A run's place in a box: the daemon's link (files, commands, search go
 * there), the workspace's path inside the box, and the lease to end when the
 * run ends so the box can pause.
 */
export interface BoxRun {
  machine: MachineSpec
  /** The workspace inside the box (`/workspace`). */
  cwd: string
  /** Same box and connection as another `BoxRun`: a resident runtime built on one can be reused. */
  identity: string
  release(): void
}

export interface ResidentAgentEntry {
  root: Context
  agent: LiveAgent
  registry: AgentRegistry
  tools: ToolsService
  dispose: () => Promise<void>
  signature: string
}

export interface ProjectHostEntry {
  host: ProjectHost
  signature: string
}

export interface ServerContext {
  ptcRuntime?: PtcRuntimeQuickjsConfig
  /** The host's fetch for the HTTP tools (see `WebServerOptions.fetch`). */
  hostFetch?: typeof fetch
  webRoot: string
  configFile?: string
  activeRuns: Map<string, AbortController>
  /** The live frames of those runs, for a client that attaches after its stream was cut. */
  runFeeds: RunFeeds
  approvals: ApprovalBroker
  resident?: boolean
  residentAgents?: Map<string, ResidentAgentEntry>
  questionRoots?: Map<string, Context>
  questionInboxes?: Map<string, DurableInbox>
  /** Resident startup must persist its first prompt before accepting corrections. */
  steeringReady: Map<string, Promise<boolean>>
  residentCreation?: Map<string, Promise<ResidentAgentEntry>>
  projectHosts?: Map<string, ProjectHostEntry>
  projectPermission: PermissionMode
  /**
   * Workspaces whose commands always run in the sandbox (server members'
   * folders): no `bypass`, and approved escalations stay confined.
   */
  sandboxRequired?: (workspace: string) => boolean
  /**
   * The user memory of the person a workspace belongs to, when it is kept on
   * the server (a member's own rows on Postgres) rather than in the tnega home.
   */
  userMemory?: (workspace: string) => MemoryFolder | undefined
  /**
   * The box a signed-in person's run works in, when the server runs boxes
   * (`TNEGA_MACHINE`). Undefined: the run works on this host.
   */
  machineFor?: (input: { workspace: string; sessionId: string; accountId: string; signal?: AbortSignal }) => Promise<BoxRun | undefined>
  browser?: PlaywrightBrowserHost
  /** Background processes per workspace; they outlive the runs that start them. */
  processes: Map<string, ProcessRegistry>
  hotPlugins?: HotPluginHost
  pluginWorkshop?: PluginWorkshop
  /** The shared index behind the agent's session search tools. */
  sessionIndex?: SqliteSessionIndex
  /** Secrets users gave their Sessions; outlives every Agent runtime. */
  secrets?: SecretVault
  /** The named-route table requests are dispatched through. */
  web: WebServerService
  /** Where Sessions are listed, read and changed (`ctx.sessionStore` on the host root). */
  sessions: SessionStore
  /**
   * Where Project Thread Sessions live when not in files: the server's
   * Postgres store. Unset in local mode, where they stay JSONL files.
   */
  projectThreadLogs?: SessionStore
  /** The server's effects queue and schedules (`ctx.effects`); unset in local mode. */
  effects?: EffectService
  /** A box per Project thread of a member's folder, when the server runs boxes. */
  projectThreadMachines?: (workspace: string) => ThreadMachines | undefined
  /** Limits for Project turns nobody watches (a server). */
  unattended?: UnattendedLimits
  /** Where a folder's pull requests stand, when not from the `gh` login on this host (a server). */
  pullRequestLookup?: (workspace: string) => PullRequestLookup
  /** Where a folder's threads open pull requests, when not with `gh` (a server). */
  pullRequestForge?: (workspace: string) => PullRequestForge
  /** Plugins every project scope mounts (a server extension's tools). */
  projectExtensions?: readonly ProjectExtension[]
}
