import type { Context, Plugin } from '@tnega/core'
import { systemPrompt } from '@tnega/agent'
import { skillTools } from '@tnega/coding-agent'
import { localExecutionProvider, networkPolicy } from '@tnega/process-local'
import { processBoundary } from '@tnega/process'
import { secretEnvExecution, type SecretEnvOptions } from '@tnega/execution-secrets'
import { sandboxedExecution } from '@tnega/execution-sandbox'
import { computerCua } from '@tnega/computer-cua'
import { jobsLocal } from '@tnega/jobs-local'
import type { MemoryFolder } from '@tnega/memory'
import { memoryLocal } from '@tnega/memory-local'
import { ptcRuntimeQuickjs, type PtcRuntimeQuickjsConfig } from '@tnega/ptc-runtime-quickjs'
import { canonicalPath, resolveSandboxPolicy, type SandboxExecutionPolicy, type SandboxNetworkRequest } from '@tnega/sandbox'
import { sandboxLocal } from '@tnega/sandbox-local'
import { searchRipgrep } from '@tnega/search-ripgrep'
import { fsLocal } from '@tnega/fs-local'
import { announcedWorkspace, fsRemote } from '@tnega/fs-remote'
import { browserRemote } from '@tnega/browser-remote'
import { computerRemote } from '@tnega/computer-remote'
import { toolBrowser } from '@tnega/tool-browser'
import { remoteExecutionProvider } from '@tnega/process-remote'
import type { DaemonLink, SandboxParams } from '@tnega/daemon-protocol'
import { secretsLocal, type SecretVault } from '@tnega/secrets-local'
import type { SessionLog } from '@tnega/session'
import { spillLocal } from '@tnega/spill-local'
import { runSummary } from '@tnega/run-summary'
import { loopGuard, type LoopGuardConfig } from '@tnega/loop-guard'
import { requestRetry, type RequestRetryConfig } from '@tnega/request-retry'
import { toolCatalog, type ToolCatalogConfig } from '@tnega/tool-catalog'
import { toolComputer, type ComputerApprovalMode } from '@tnega/tool-computer'
import { computerTiers, type ComputerTier } from '@tnega/computer-tiers'
import { toolJobs } from '@tnega/tool-jobs'
import { toolRecall } from '@tnega/tool-recall'
import { toolMemory } from '@tnega/tool-memory'
import { toolPtc } from '@tnega/tool-ptc'
import { toolSendFile } from '@tnega/tool-send-file'
import { toolPullReview } from '@tnega/tool-pull-review'
import { libraryLocal } from '@tnega/library-local'
import { toolArtifact } from '@tnega/tool-artifact'
import { workspaceStateDir } from '@tnega/home'
import { toolUi } from '@tnega/tool-ui'
import { toolSearch } from '@tnega/tool-search'
import { toolSecrets } from '@tnega/tool-secrets'
import { toolSpill } from '@tnega/tool-spill'
import { NetworkGrants, toolNetworkAccess, withGrants } from '@tnega/tool-network-access'
import { tools, type ToolPolicy } from '@tnega/tools'
import { builtinTools, type BuiltinToolsConfig } from './builtins.js'
import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { PermissionMode } from '@tnega/approval-host'
import { workspacePrompt } from '@tnega/workspace-prompt'
import { sandboxedPermission, withoutEscalation } from './sandbox-floor.js'

/**
 * Composition of one Agent scope.
 *
 * The capability slice — sandbox, builtin tools, search, spill, office, skills,
 * memory — used to be copied into the CLI runtime, the resident runtime, the
 * Project host and every Project thread. It lives here once, as plugins that
 * mount their Provider and their model-facing Consumer together:
 *
 * ```text
 * @tnega/fs-local ─→ capability:fs ─→ @tnega/tool-fs, @tnega/tool-send-file
 * @tnega/process-local ─→ capability:sandbox (+ secrets, sandbox decorators) ─→ ctx.process ─→ @tnega/tool-shell, @tnega/tool-web-fetch
 * @tnega/sandbox-local ─→ capability:sandbox ─→ @tnega/execution-sandbox
 * @tnega/search-ripgrep ─→ capability:search ─→ @tnega/tool-search
 * @tnega/spill-local ─→ capability:spill ─→ @tnega/tool-spill
 * @tnega/secrets-local ─→ capability:secrets ─→ @tnega/execution-secrets, @tnega/tool-secrets
 * @tnega/computer-cua or @tnega/computer-remote ─→ capability:computer ─→ @tnega/tool-computer
 * ```
 *
 * A caller only states what its role needs; adding a capability means adding
 * one entry here, not editing four composition roots.
 */

const OFFICE_EXTENSIONS = ['.xlsx', '.docx', '.pptx']
const SCAN_EXCLUDES = new Set(['node_modules', '.git', '.worktrees', '.pnpm-store', '.tnega', 'dist', 'out'])

/**
 * Whether a workspace holds Office files at all.
 *
 * Two levels deep, skipping the directories nobody keeps a deliverable in. The
 * four office tools cost more schema text than everything else in the CLI put
 * together, so they are mounted when there is something to open — or when the
 * caller says so, which is what a documents-oriented persona does.
 */
export async function hasOfficeFiles(workspace: string): Promise<boolean> {
  const walk = async (directory: string, depth: number): Promise<boolean> => {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of entries) {
      if (entry.isFile() && OFFICE_EXTENSIONS.some(extension => entry.name.toLowerCase().endsWith(extension))) {
        return true
      }
      if (entry.isDirectory() && depth > 1 && !SCAN_EXCLUDES.has(entry.name)) {
        if (await walk(join(directory, entry.name), depth - 1)) return true
      }
    }
    return false
  }
  return await walk(workspace, 2)
}

/** A sandbox mode, or a resolver for a permission that can change per call. */
export type Permission = PermissionMode | (() => PermissionMode | Promise<PermissionMode>)

/**
 * Network access for sandboxed commands, or a resolver read before every
 * command so a change in Settings applies without restarting. Absent is open.
 */
export type SandboxNetworkSource =
  | SandboxNetworkRequest
  | (() => SandboxNetworkRequest | undefined | Promise<SandboxNetworkRequest | undefined>)
  | SandboxNetworkSettings

/** Command network settings a host can also write: "always allow" from an approval saves here. */
export interface SandboxNetworkSettings {
  read: () => SandboxNetworkRequest | undefined | Promise<SandboxNetworkRequest | undefined>
  remember?: (domains: readonly string[]) => Promise<void>
}

function isNetworkSettings(source: SandboxNetworkSource): source is SandboxNetworkSettings {
  return typeof source === 'object' && 'read' in source && typeof source.read === 'function'
}

async function networkOf(source: SandboxNetworkSource | undefined): Promise<SandboxNetworkRequest | undefined> {
  if (source === undefined) return undefined
  if (typeof source === 'function') return await source()
  return isNetworkSettings(source) ? await source.read() : source
}

/**
 * Where a scope's files and commands live. Absent is this machine. A daemon
 * link puts `ctx.fs`, `ctx.process` and search on the daemon; the sandbox is
 * then the daemon's to enforce, at the permission this scope sends with each
 * command.
 */
export interface MachineSpec {
  link: DaemonLink
  /**
   * How this machine's commands get secrets. A person's own daemon gets them
   * as variables, as on this machine. A box (v2) keeps keys out: names the
   * egress proxy adds come through as placeholders, and `withholdOthers`
   * keeps every other value out too.
   */
  secrets?: SecretEnvOptions
  /**
   * The folder on this host the machine's workspace is (a box that mounts
   * it). What this host keeps per workspace (the prompt's instructions, the
   * agent's memory, remembered secrets) is keyed by it, not by the path inside
   * the machine, which is the same `/workspace` in every box.
   */
  hostWorkspace?: string
  /**
   * The machine is itself the sandbox (a box): its commands run without an
   * inner one, which a box template does not have. The box's own walls and its
   * egress rule confine them, and approvals still apply on this side.
   */
  isolated?: boolean
}

export interface RuntimeSpec {
  workspace: string
  /** Run files, commands and search on a daemon instead of this machine. */
  machine?: MachineSpec
  /** Sandbox mode for builtin tools. Defaults to `read-only`. */
  permission?: Permission
  /**
   * Commands always run in the sandbox (a server member's scope): `bypass`
   * acts as `workspace-write` and approved escalations stay confined.
   */
  sandboxRequired?: boolean
  /** Network access for sandboxed commands. Defaults to open. */
  sandboxNetwork?: SandboxNetworkSource
  /** Identity for the sandbox policy; defaults to the workspace. */
  sessionId?: string
  /** Tool registry policy (validation, authorization, truncation). */
  tools?: ToolPolicy
  /**
   * Builtin tool surface. `false` disables the sandbox and the capability
   * tools that depend on it; an object is forwarded as the tool config.
   */
  builtin?: BuiltinToolsConfig | false
  /** Mount the offline user-skill tools. Defaults to on with builtin tools. */
  skills?: boolean
  /** Mount search tools. Defaults to on with builtin tools. */
  search?: boolean
  /** Mount the tool-output spill policy. Defaults to on with builtin tools. */
  spill?: boolean
  /** Mount the office tools. Defaults to `auto`: only when the workspace holds one. */
  office?: boolean | 'auto'
  /**
   * Mount the memory service and its tool. `workspace` overrides whose
   * workspace memory this is; `shared` adds a third scope kept elsewhere,
   * such as a Project's shared records; `user` keeps the user scope
   * elsewhere, such as a server account's rows.
   */
  memory?: boolean | { workspace?: string; shared?: MemoryFolder; user?: MemoryFolder }
  /** Mount the run summary tool. */
  summary?: boolean
  /**
   * Watch turns for stalls (repeats, cycles, no progress) instead of capping
   * their length; lifts the default step cap to a high backstop.
   */
  loopGuard?: boolean | LoopGuardConfig
  /**
   * Keep large, rarely used tool families (MCP, browser, computer, office)
   * out of the request until the model loads them with `tool_search`, and
   * tell it at the tail when tools change.
   */
  toolCatalog?: boolean | ToolCatalogConfig
  /** Send a step's model request again after a transient failure, such as a stream that broke halfway. */
  requestRetry?: boolean | RequestRetryConfig
  /** Mount background jobs; `provider: false` reuses an inherited registry. */
  jobs?: false | {
    provider?: boolean
    resolveSession?: (agentId?: string) => SessionLog | undefined
  }
  /**
   * Mount `recall`, which reads back what compaction took out of the context;
   * on by default with the builtin tools. Its Session defaults to the jobs one.
   */
  recall?: boolean | { resolveSession?: (agentId?: string) => SessionLog | undefined }
  /** Mount the PTC runtime and its tool. */
  ptc?: false | {
    mode?: 'native' | 'both' | 'ptc'
    runtime?: PtcRuntimeQuickjsConfig
    resolveSession?: (agentId?: string) => SessionLog | undefined
  }
  /** Workspace whose user instructions feed the prompt; defaults to `workspace`. */
  promptWorkspace?: string
  /**
   * Where the scope keeps its own state and skills (spilled tool output,
   * `.tnega/skills`) when `workspace` is a folder handed to it, such as a
   * checkout of someone else's code; defaults to `workspace`.
   */
  stateWorkspace?: string
  /** Secrets the user gives this Session; without it, secret questions are refused. */
  secrets?: SecretsCapabilitySpec
  /** Let the agent see and use apps on this machine; only when the person turned it on. */
  computer?: ComputerCapabilitySpec
  /** Let replies carry files and small interfaces (`send_file`, `show_ui`); only for a client that renders them. */
  reply?: boolean
  /**
   * On a daemon that serves a browser, give the agent that browser. Defaults
   * to on there; a scope on this machine gets its browser from its host.
   */
  browser?: boolean
}

async function permissionOf(permission: Permission): Promise<PermissionMode> {
  return typeof permission === 'function' ? await permission() : permission
}

export interface SandboxCapabilitySpec {
  workspace: string
  machine?: MachineSpec
  permission: Permission
  /** See {@link RuntimeSpec.sandboxRequired}. */
  sandboxRequired?: boolean
  network?: SandboxNetworkSource
  sessionId?: string
  builtin?: BuiltinToolsConfig
}

/** The spec with `bypass` floored when the scope requires the sandbox. */
function flooredSpec<T extends SandboxCapabilitySpec>(spec: T): T {
  if (!spec.sandboxRequired) return spec
  const permission = spec.permission
  return {
    ...spec,
    permission: typeof permission === 'function'
      ? async () => sandboxedPermission(await permission())
      : sandboxedPermission(permission),
  }
}

/**
 * Sandbox seam: pick the local provider, then provide `ctx.process` as the
 * local boundary wrapped by the secrets and sandbox decorators, and mount the
 * builtin tools on it. `shell` only knows the boundary it stands on, so
 * pointing the provider elsewhere moves it without touching the tool, and
 * nothing in a sandboxed scope can reach the undecorated boundary.
 */
export const sandboxCapability: Plugin = {
  name: 'capability:sandbox',
  inject: ['tools'],
  async apply(ctx: Context, given: SandboxCapabilitySpec) {
    const spec = flooredSpec(given)
    if (spec.machine) {
      await ctx.plugin(remoteSandboxCapability, { ...spec, machine: spec.machine })
      return
    }
    const workspaceRoot = canonicalPath(resolve(spec.workspace))
    await ctx.plugin(sandboxLocal, {
      workspaceRoot,
      // Allowed connections leave through the proxy set in Settings, else HTTPS_PROXY.
      upstreamProxy: () => networkPolicy().proxy,
    })
    // Domains the person approved through request_network_access, rebuilt from the Session.
    const grants = new NetworkGrants(() => ctx.get('session', false))
    const policy = async (): Promise<SandboxExecutionPolicy> => {
      const network = await withGrants(await networkOf(spec.network), grants)
      return resolveSandboxPolicy({
        mode: await permissionOf(spec.permission),
        workspaceRoot,
        sessionId: spec.sessionId ?? spec.workspace,
        ...(network !== undefined ? { network } : {}),
      })
    }
    const sandboxed = sandboxedExecution(ctx, {
      // Commands get this scope's secrets as variables when a store is mounted.
      inner: secretEnvExecution(ctx, localExecutionProvider),
      policy: await policy(),
      resolvePolicy: policy,
    })
    await ctx.plugin(processBoundary, { boundary: spec.sandboxRequired ? withoutEscalation(sandboxed) : sandboxed })
    // Always the decorated boundary, whatever the builtin config says.
    await ctx.plugin(builtinTools, { ...(spec.builtin ?? {}), cwd: spec.workspace, execution: ctx.get('process') })
    // Only hosts that read live settings (and so have a person to approve) get the tool.
    const source = spec.network
    if (source !== undefined && isNetworkSettings(source)) {
      await ctx.plugin(toolNetworkAccess, {
        grants,
        network: () => networkOf(source),
        ...(source.remember ? { remember: source.remember } : {}),
      })
    }
  },
}

/** The sandbox a remote scope asks the daemon to enforce for one command. */
async function remoteSandbox(spec: SandboxCapabilitySpec, grants: NetworkGrants, isolated: boolean): Promise<SandboxParams> {
  // A box is the boundary: an inner sandbox would only fail for want of a mechanism in it.
  if (isolated) return { mode: 'bypass', sessionId: spec.sessionId ?? spec.workspace }
  const network = await withGrants(await networkOf(spec.network), grants)
  return {
    mode: await permissionOf(spec.permission),
    sessionId: spec.sessionId ?? spec.workspace,
    ...(network !== undefined ? { network } : {}),
  }
}

/**
 * The sandbox capability for a scope on a daemon: commands run there, and the
 * daemon confines them with its own mechanism at the mode sent per call. The
 * secrets decorator still applies here, before the call leaves.
 */
const remoteSandboxCapability: Plugin = {
  name: 'capability:sandbox-remote',
  inject: ['tools'],
  async apply(ctx: Context, given: SandboxCapabilitySpec & { machine: MachineSpec }) {
    const spec = flooredSpec(given)
    const { link } = spec.machine
    const grants = new NetworkGrants(() => ctx.get('session', false))
    const boundary = remoteExecutionProvider(link, {
      workspaceId: announcedWorkspace(link, spec.workspace).id,
      sandbox: () => remoteSandbox(spec, grants, spec.machine.isolated === true),
    })
    const withSecrets = secretEnvExecution(ctx, boundary, spec.machine.secrets)
    await ctx.plugin(processBoundary, { boundary: spec.sandboxRequired ? withoutEscalation(withSecrets) : withSecrets })
    await ctx.plugin(builtinTools, { ...(spec.builtin ?? {}), cwd: spec.workspace, execution: ctx.get('process') })
    const source = spec.network
    if (source !== undefined && isNetworkSettings(source)) {
      await ctx.plugin(toolNetworkAccess, {
        grants,
        network: () => networkOf(source),
        ...(source.remember ? { remember: source.remember } : {}),
      })
    }
  },
}

export interface SecretsCapabilitySpec {
  /** The host's vault; it outlives this scope. */
  vault: SecretVault
  sessionId: string
}

/**
 * Secrets seam: the store bound to this Session, then the policy that masks
 * values in tool results. The command environment is wired by
 * `capability:sandbox`, which wraps its execution boundary.
 */
export const secretsCapability: Plugin = {
  name: 'capability:secrets',
  inject: ['tools'],
  async apply(ctx: Context, spec: SecretsCapabilitySpec & { workspace: string }) {
    await ctx.plugin(secretsLocal, { vault: spec.vault, workspace: spec.workspace, sessionId: spec.sessionId })
    await ctx.plugin(toolSecrets)
  },
}

export interface WorkspaceCapabilitySpec { workspace: string; machine?: MachineSpec }

/**
 * File system seam: the Provider of `ctx.fs` for this scope. The file tools,
 * `send_file` and anything else that touches the workspace's files open it
 * from here, so pointing it at another machine moves them all.
 */
export const fsCapability: Plugin = {
  name: 'capability:fs',
  async apply(ctx: Context, spec: { machine?: MachineSpec } = {}) {
    if (spec.machine) await ctx.plugin(fsRemote, { link: spec.machine.link })
    else await ctx.plugin(fsLocal)
  },
}

/** Search seam: provider then the model-facing `glob` / `grep`. */
export const searchCapability: Plugin = {
  name: 'capability:search',
  inject: ['tools'],
  async apply(ctx: Context, spec: WorkspaceCapabilitySpec) {
    if (spec.machine) {
      const { link } = spec.machine
      // Search reads only and ran unconfined locally too; on a daemon `rg` is found there.
      await ctx.plugin(searchRipgrep, {
        cwd: spec.workspace,
        locateBinary: false,
        execution: remoteExecutionProvider(link, {
          workspaceId: announcedWorkspace(link, spec.workspace).id,
          sandbox: () => ({ mode: 'bypass' }),
        }),
      })
    } else {
      await ctx.plugin(searchRipgrep, { cwd: spec.workspace })
    }
    await ctx.plugin(toolSearch, { cwd: spec.workspace })
  },
}

/** Spill seam: a store to write to, then the post-execute policy that reads it. */
export const spillCapability: Plugin = {
  name: 'capability:spill',
  inject: ['tools'],
  async apply(ctx: Context, spec: WorkspaceCapabilitySpec) {
    await ctx.plugin(spillLocal, { cwd: spec.workspace })
    await ctx.plugin(toolSpill)
  },
}

/**
 * Mount a capability whose absence should not take the Agent scope down.
 *
 * `ctx.plugin()` rejects with whatever its `apply` threw, and an unhandled
 * rejection here would abandon every capability queued behind it — one broken
 * package would leave the person with no tools at all and no explanation. The
 * fiber has already rolled its own effects back by the time this catches, so
 * what is left behind is the absence of that one capability.
 *
 * It fails loudly rather than silently: the reason reaches the host's stderr
 * (the same channel a failed hot reload uses) and the context logger. Turning
 * that into an interface element belongs to whichever client is showing the
 * run — this layer cannot know what a person is looking at.
 */
export async function mountOptional(ctx: Context, name: string, mount: () => PromiseLike<unknown>): Promise<void> {
  try {
    await mount()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    ctx.logger.error(`capability ${name} is unavailable: ${reason}`)
    console.error(`[tnega] capability ${name} is unavailable: ${reason}`)
  }
}

/**
 * Office tools, loaded when a workspace actually has an office file.
 *
 * `@tnega/tool-office` drags in exceljs, docx, pptxgenjs and jszip: about 30
 * seconds of module graph under vitest, and a visible cost at every CLI start
 * that never touches a spreadsheet. The capability is only mounted when
 * `hasOfficeFiles` already said the files are there, so the import belongs
 * here rather than at the top of this barrel.
 */
export const officeCapability: Plugin = {
  name: 'capability:office',
  inject: ['tools'],
  async apply(ctx: Context, spec: WorkspaceCapabilitySpec) {
    const { toolOffice } = await import('@tnega/tool-office')
    await ctx.plugin(toolOffice, { cwd: spec.workspace })
  },
}

export const skillsCapability: Plugin = {
  name: 'capability:skills',
  inject: ['tools'],
  async apply(ctx: Context, spec: WorkspaceCapabilitySpec) {
    await ctx.plugin(skillTools, { cwd: spec.workspace })
  },
}

export interface MemoryCapabilitySpec { workspace: string; writeTool?: boolean; shared?: MemoryFolder; user?: MemoryFolder }

export const memoryCapability: Plugin = {
  name: 'capability:memory',
  inject: ['tools'],
  async apply(ctx: Context, spec: MemoryCapabilitySpec) {
    await ctx.plugin(memoryLocal, { cwd: spec.workspace, ...(spec.shared ? { shared: spec.shared } : {}), ...(spec.user ? { user: spec.user } : {}) })
    await ctx.plugin(toolMemory, { writeTool: spec.writeTool !== false })
  },
}

export interface PtcCapabilitySpec {
  mode?: 'native' | 'both' | 'ptc'
  runtime?: PtcRuntimeQuickjsConfig
  resolveSession?: (agentId?: string) => SessionLog | undefined
}

/**
 * PTC runtime plus its model-facing `run_code`. Kept separate from the rest of
 * the slice because a caller may need to mount host/profile plugins first: a
 * failing PTC startup must still unwind whatever was mounted before it.
 */
export const ptcCapability: Plugin = {
  name: 'capability:ptc',
  inject: ['tools'],
  async apply(ctx: Context, spec: PtcCapabilitySpec) {
    await ctx.plugin(ptcRuntimeQuickjs, spec.runtime ?? {})
    await ctx.plugin(toolPtc, {
      mode: spec.mode ?? 'native',
      resolveSession: spec.resolveSession ?? (() => ctx.get('session', false)),
    })
  },
}

export interface ComputerCapabilitySpec {
  /** Path to the `cua-driver` binary; found on PATH or in the installer's folder otherwise. */
  driverPath?: string
  /** Screenshots one Session may take (see `ToolComputerConfig.maxScreenshots`). */
  maxScreenshots?: number
  /** Whether the current model can see images (see `ToolComputerConfig.vision`). */
  vision?: () => boolean | Promise<boolean>
  /** Prompt for no app (`auto`, default) or once per app (see `ToolComputerConfig.approval`). */
  approval?: ComputerApprovalMode
  /** Number elements on screenshots (see `ToolComputerConfig.marks`). */
  marks?: boolean
  /** How far the agent may go in each app (see `@tnega/computer-tiers`); unlisted apps are `full`. */
  apps?: Readonly<Record<string, ComputerTier>>
  /**
   * The scope runs on a daemon: use that machine's apps, and only when the
   * person there offers them (`tnega daemon --computer`). Never this machine's.
   */
  machine?: MachineSpec
}

/**
 * Computer seam: cua-driver is the Provider, the `computer_*` tools the
 * Consumer, app tiers a policy on `computer/pre-action`. Mount it only when
 * the person turned computer use on. The tools run without asking unless
 * `approval` is `per-app`; an action the agent flags as risky always asks.
 */
export const computerCapability: Plugin = {
  name: 'capability:computer',
  inject: ['tools'],
  async apply(ctx: Context, spec: ComputerCapabilitySpec) {
    if (spec.machine) {
      const { link } = spec.machine
      if (!link.capabilities.services?.includes('computer')) {
        ctx.logger('computer').info(`daemon ${link.deviceId} does not offer computer use; no computer tools in this scope`)
        return
      }
      await ctx.plugin(computerRemote, { link })
    } else {
      await ctx.plugin(computerCua, spec.driverPath ? { driverPath: spec.driverPath } : {})
    }
    await ctx.plugin(computerTiers, spec.apps ? { apps: spec.apps } : {})
    await ctx.plugin(toolComputer, {
      ...(spec.maxScreenshots !== undefined ? { maxScreenshots: spec.maxScreenshots } : {}),
      ...(spec.vision ? { vision: spec.vision } : {}),
      ...(spec.approval ? { approval: spec.approval } : {}),
      ...(spec.marks ? { marks: true } : {}),
    })
  },
}

/**
 * Browser seam on a daemon: the daemon's browser (its own profile, on that
 * machine), then the same model-visible tools a scope on this machine gets.
 */
export const remoteBrowserCapability: Plugin = {
  name: 'capability:browser-remote',
  inject: ['tools'],
  async apply(ctx: Context, spec: { machine: MachineSpec }) {
    await ctx.plugin(browserRemote, { link: spec.machine.link })
    await ctx.plugin(toolBrowser)
  },
}

/**
 * Replies that carry more than words: workspace files shown in the chat and
 * small agent-rendered interfaces (A2UI). Both are durable tool calls the
 * clients render, so only a host with a person looking mounts them.
 */
export const replyCapability: Plugin = {
  name: 'capability:reply',
  inject: ['tools'],
  async apply(ctx: Context, spec: { workspace: string; local?: boolean; sessionId?: string }) {
    // The chat serves a shown file from this machine's disk, so a scope on a
    // daemon cannot show one yet; it keeps the agent-rendered interfaces.
    if (spec.local !== false) await ctx.plugin(toolSendFile, { cwd: spec.workspace })
    // A task's artifacts, with versions, kept in the workspace's state folder in the tnega home
    // (the host's /api/artifacts routes read the same folder). Projects have their own Library.
    if (spec.local !== false) {
      await ctx.plugin(libraryLocal, { root: join(workspaceStateDir(spec.workspace), 'artifacts') })
      await ctx.plugin(toolArtifact, { cwd: spec.workspace, ...(spec.sessionId ? { sessionId: spec.sessionId } : {}) })
    }
    await ctx.plugin(toolUi)
    // Draft review notes the app's review screen shows beside a pull request's diff; never posted by tnega.
    await ctx.plugin(toolPullReview)
  },
}

/**
 * The capability slice of one Agent scope, assembled from a spec.
 *
 * Mount it on the scope's own context — a Project thread passes the context it
 * isolated for that thread, so every provider lands in the thread's scope.
 */
export const runtimeCapabilities: Plugin = {
  name: 'runtime:capabilities',
  async apply(ctx: Context, spec: RuntimeSpec) {
    const builtinOn = spec.builtin !== false
    const office = spec.office ?? 'auto'
    const builtin = spec.builtin === false ? false : spec.builtin ?? {}
    await ctx.plugin(tools, spec.tools ?? {})
    await ctx.plugin(fsCapability, spec.machine ? { machine: spec.machine } : {})
    await ctx.plugin(systemPrompt)
    // Per-workspace state on this host: the box's own folder when it mounts one.
    const hostWorkspace = spec.machine?.hostWorkspace ?? spec.workspace
    await ctx.plugin(workspacePrompt, { workspace: spec.promptWorkspace ?? hostWorkspace })
    if (spec.summary) await ctx.plugin(runSummary)
    if (spec.loopGuard) await ctx.plugin(loopGuard, spec.loopGuard === true ? {} : spec.loopGuard)
    if (spec.requestRetry) await ctx.plugin(requestRetry, spec.requestRetry === true ? {} : spec.requestRetry)
    if (spec.toolCatalog) await ctx.plugin(toolCatalog, spec.toolCatalog === true ? {} : spec.toolCatalog)

    if (spec.secrets) await ctx.plugin(secretsCapability, { ...spec.secrets, workspace: hostWorkspace })
    if (builtinOn) {
      await ctx.plugin(sandboxCapability, {
        workspace: spec.workspace,
        permission: spec.permission ?? 'read-only',
        ...(spec.sandboxRequired ? { sandboxRequired: true } : {}),
        ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}),
        ...(spec.sandboxNetwork !== undefined ? { network: spec.sandboxNetwork } : {}),
        ...(builtin ? { builtin } : {}),
        ...(spec.machine ? { machine: spec.machine } : {}),
      })
    }
    if (spec.search ?? builtinOn) await ctx.plugin(searchCapability, { workspace: spec.workspace, ...(spec.machine ? { machine: spec.machine } : {}) })
    // Office and skills read the workspace from this machine's disk, so a scope
    // on a daemon never mounts them. Spill stores the full result on this machine
    // where `read_file` (on the daemon) cannot reach it, so it is local only too.
    const local = !spec.machine
    if (local && (spec.spill ?? builtinOn)) await ctx.plugin(spillCapability, { workspace: spec.stateWorkspace ?? spec.workspace })
    if (local && (office === true || (office === 'auto' && builtinOn && await hasOfficeFiles(spec.workspace)))) {
      // Optional by nature: a workspace with a spreadsheet should get the tools,
      // and a broken one of them must not cost the run every other tool.
      await mountOptional(ctx, 'office', () => ctx.plugin(officeCapability, { workspace: spec.workspace }))
    }
    if (local && (spec.skills ?? builtinOn)) await ctx.plugin(skillsCapability, { workspace: spec.stateWorkspace ?? spec.workspace })
    if (spec.memory) {
      const options = typeof spec.memory === 'object' ? spec.memory : {}
      const { shared, user } = options
      await ctx.plugin(memoryCapability, { workspace: options.workspace ?? hostWorkspace, writeTool: builtinOn, ...(shared ? { shared } : {}), ...(user ? { user } : {}) })
    }

    if (spec.jobs) {
      if (spec.jobs.provider !== false) await ctx.plugin(jobsLocal)
      await ctx.plugin(toolJobs, {
        resolveSession: spec.jobs.resolveSession ?? (() => ctx.get('session', false)),
      })
    }
    if (spec.recall ?? builtinOn) {
      const own = typeof spec.recall === 'object' ? spec.recall.resolveSession : undefined
      const jobs = spec.jobs ? spec.jobs.resolveSession : undefined
      await ctx.plugin(toolRecall({ resolveSession: own ?? jobs ?? (() => ctx.get('session', false)) }))
    }
    if (spec.ptc) await ctx.plugin(ptcCapability, spec.ptc)
    if (spec.computer) await ctx.plugin(computerCapability, spec.machine ? { ...spec.computer, machine: spec.machine } : spec.computer)
    if (spec.reply) await ctx.plugin(replyCapability, { workspace: spec.workspace, local, ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}) })
    if (spec.machine && spec.browser !== false && spec.machine.link.capabilities.services?.includes('browser')) {
      await ctx.plugin(remoteBrowserCapability, { machine: spec.machine })
    }

    // Every executable tool is a schema provider, so the assembled prompt and
    // the registry can never disagree about what the model may call.
    const promptService = ctx.get('systemPrompt')
    const toolRegistry = ctx.get('tools')
    ctx.effect(() => promptService.registerTools(() => toolRegistry.list().map(tool => tool.schema)))
  },
}
