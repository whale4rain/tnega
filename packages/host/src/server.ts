import { accountsCapability, serverLinksCapability, agentNodeCapability, ownedDaemonAdmit, agentNodeTlsOptions, fromGateway, type NodeTls, BOX_WORKSPACE, GITHUB_TOKEN_SECRET, boxLinkMachine, boxMachine, boxWorkbench, controlCapability, memberLoginOf, daemonDoorCapability, machinesCapability, openMemberUserMemory, openSecretVault, stateCapability, stateSpecFromEnv, type AccountsCapabilitySpec, type MachinesCapabilitySpec, type StateCapabilitySpec } from '@tnega/runtime'
import { githubApiForge, githubApiLookup, hasProjectState, prepareThreadClone, threadCloneDir, threadCloneOwner, knownProjectWorkspaces, projectRoutineWakes } from '@tnega/project-host'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { drainNode, leaveWorkspace, workspaceBusy } from './ownership.js'
import { RunFeeds } from './run-feed.js'
import type { Duplex } from 'node:stream'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { readdir } from 'node:fs/promises'
import { HttpError, errorMessage, sendError, writeSse } from '@tnega/web-kit'
import { defaultWebRoot, handleStatic } from './static.js'
import type { PtcRuntimeQuickjsConfig } from '@tnega/ptc-runtime-quickjs'
import { installBuiltinSkills } from '@tnega/coding-agent'
import { launchPageSource, PlaywrightBrowserHost } from '@tnega/browser-playwright'
import { configureSystemShell } from '@tnega/process-local'
import { ApprovalBroker, type PermissionMode } from '@tnega/approval-host'
import { createHotPluginHost, type HotPluginEvent } from '@tnega/plugin-host'
import { createPluginWorkshop } from '@tnega/plugin-host'
import { effectiveApiKey, effectiveLlmConfig, MEMORY_DREAM_DEFAULTS, readSystemConfig, SystemConfigError, upsertModelRoute } from '@tnega/config'
import { memoryDream, memoryDreamRoutes } from '@tnega/memory-dream'
import { SqliteSessionIndex } from '@tnega/session-search-sqlite'
import type { MemoryFolder } from '@tnega/memory'
import { memoryLocal } from '@tnega/memory-local'
import { memoryRoutes } from '@tnega/memory-routes'
import { githubPulls } from '@tnega/pulls-github'
import { pullsRoutes } from '@tnega/pulls-routes'
import { libraryLocal } from '@tnega/library-local'
import { libraryRoutes } from '@tnega/library-routes'
import { speechDeepSeek } from '@tnega/speech-deepseek'
import { speechRoutes } from '@tnega/speech-routes'
import { voiceTalkRoutes } from '@tnega/voice-talk'
import { execFile } from 'node:child_process'
import { defaultWorkspace, workspaceStateDir } from '@tnega/home'
import { dedupe } from '@tnega/web-kit'
import { adapterFromConfig, browserWorkerRoute, compactionAdapter, deepSeekToolKey, resolveSessionLlm } from './support.js'
import { chatgptRoutes } from '@tnega/auth-chatgpt'
import { usageRoutes } from '@tnega/usage'
import { contextInsightsRoutes } from '@tnega/context-insights'
import { sideChatRoutes, type SideChatModelRequest } from '@tnega/side-chat'
import { secretRoutes, type SecretVault } from '@tnega/secrets-local'
import { workspacePromptRoutes } from '@tnega/workspace-prompt'
import { pluginRoutes } from '@tnega/plugin-host'
import { projectApi } from '@tnega/project-http'
import { daemonRoutes } from '@tnega/daemon-routes'
import { Context } from '@tnega/core'
import type { ProjectExtension } from '@tnega/project-host'
import type { ServerExtension, ServerExtensionHost } from './extension.js'
import type { ResidentAgentEntry, ProjectHostEntry, ServerContext } from './context.js'
import { CHATGPT_DEFAULT_MODEL, applyNetwork, handleApi, projectHostFor, registerApiRoutes, rejectsApiRequest } from './routes.js'
import { webServer, type WebServerService } from '@tnega/web-kit'
import { FileServeError, type FileRoutesConfig } from '@tnega/workspace-files'

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 3080

/** Whether a workspace is the folder or inside it (members' folders on a server). */
function insideFolder(folder: string): (workspace: string) => boolean {
  const root = resolve(folder)
  return workspace => {
    const rel = relative(root, resolve(workspace))
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  }
}

export interface WebServerOptions {
  /** Where Sessions are kept; default from the environment (`stateSpecFromEnv`). */
  state?: StateCapabilitySpec
  /**
   * Ask everyone to sign in (`tnega server start`): accounts on the same
   * Postgres as the Sessions. Off in local mode.
   */
  accounts?: AccountsCapabilitySpec
  /**
   * Run each signed-in person's sessions in a box of their own (needs
   * `accounts`): the Provider, the daemon door and the box pool.
   */
  machines?: MachinesCapabilitySpec
  /**
   * Add-ons built outside this repository (Virga's super-agent is one),
   * mounted on the root scope in order; see {@link ServerExtension}.
   */
  extensions?: readonly ServerExtension[]
  /** Server settings the extensions read before the environment's (`tnega server start` passes `server.env`). */
  settings?: Readonly<Record<string, string>>
  /** Runtime assets for hosts which bundle the server away from its worker/WASM. */
  ptcRuntime?: PtcRuntimeQuickjsConfig
  port?: number
  host?: string
  webRoot?: string
  configFile?: string
  /** Run auto sessions through resident durable-inbox agents. Defaults to true. */
  resident?: boolean
  /**
   * Project 作用域的授权上限。Project 里的每个 Thread 只能比它更窄；默认
   * `workspace-write`：仓库内的读写直接放行，shell 与越界访问逐个请求用户批准。
   */
  projectPermission?: PermissionMode
  /**
   * The page the agent's `browser_*` tools drive. The desktop app passes its
   * embedded view; by default the server launches the system Edge / Chrome on
   * first use (see `browser` in System Config). `false` disables the tools.
   */
  browser?: PlaywrightBrowserHost | false
  /**
   * Fetch for the HTTP tools when no proxy is configured. The desktop app
   * passes Electron's, which follows the system proxy settings.
   */
  fetch?: typeof fetch
  /**
   * Profile file whose plugins are mounted into every agent runtime and reloaded
   * in place when the profile or a local plugin module changes. Off by default;
   * `tnega web` and the desktop app pass `defaultHotProfile()`.
   */
  profile?: string
  /**
   * Plugin dev mode: the agent gets `plugin_*` tools that write plugins into
   * this directory and patch them into the running agent (see `plugin-dev.ts`).
   * `true` uses `defaultPluginDevDir()`. Off by default; `TNEGA_PLUGIN_DEV=1`
   * turns it on when the host passes nothing.
   */
  pluginDev?: string | boolean
  /** This build's version, for `GET /api/info`; clients show it next to the server's name. */
  version?: string
  /**
   * Run as an agent node behind gateways (`tnega server start --role agent`,
   * v2 gateway design §2.1): listen only for mTLS connections from the private
   * network, take the signed-in person from a gateway's `x-tnega-principal`,
   * and serve a workspace only while this node owns its key (others answer
   * 421). Needs `accounts` and Sessions on Postgres. Unset: one process does
   * everything, as before (`--role all`).
   */
  agentNode?: AgentNodeOptions
}

export interface AgentNodeOptions {
  /** The private CA and this node's certificate. */
  tls: NodeTls
  /** Where gateways reach this node: `https://10.0.0.5:8766`. */
  internalUrl: string
  /** How long a workspace stays on this node after its last request (default 5 minutes), and how often its key is renewed. */
  owner?: { idleMs?: number; renewMs?: number }
}

/**
 * Whether someone signed in to a server may use the server machine's own
 * terminal and browser: owners and admins, when sessions run on that machine.
 * With boxes the work is in the box, so a shell on the server would mislead.
 */
export function runsServerMachine(role: string | undefined, boxes: boolean): boolean {
  return (role === 'owner' || role === 'admin') && !boxes
}

/** A folder's remembered GitHub key, read when needed so a key saved later counts. */
function githubToken(vault: SecretVault, workspace: string): () => Promise<string | undefined> {
  return async () => (await vault.remembered(workspace))[GITHUB_TOKEN_SECRET]
}

/** The token `gh` is signed in with on this machine, if it is installed and signed in. */
function ghAuthToken(): Promise<string | undefined> {
  return new Promise(done => {
    execFile('gh', ['auth', 'token'], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
      const token = String(stdout).trim()
      done(error || !token ? undefined : token)
    })
  })
}

/** The Session id an extension's own secret writes use: none holds session values under it. */
const EXTENSION_SECRET_SCOPE = 'server-extension'

/**
 * Folders that may have projects: those a Project host noted, the app's
 * folders, the scratch folder and, on a server, members' folders two levels
 * down (`<members>/<login>/<folder>`), for projects from before the notes.
 */
async function projectFolders(configFile: string | undefined, membersRoot: string | undefined): Promise<string[]> {
  const folders = [...await knownProjectWorkspaces(), ...((await readSystemConfig(configFile)).workspaces ?? []), defaultWorkspace()]
  if (membersRoot) {
    const children = async (path: string): Promise<string[]> => {
      try {
        return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => join(path, entry.name))
      } catch {
        return []
      }
    }
    for (const member of await children(membersRoot)) folders.push(member, ...await children(member))
  }
  return dedupe(folders.map(folder => resolve(folder)))
}

/**
 * Project threads in boxes: each thread of a member's project gets its own
 * box in that member's account, reached through a link that holds a lease
 * only while calls run, so the box pauses while the thread waits.
 */
function threadBoxes(root: Context, membersRoot: string): NonNullable<ServerContext['projectThreadMachines']> {
  const pool = root.get('machinePool')
  const accounts = root.get('accounts')
  return workspace => {
    const login = memberLoginOf(membersRoot, workspace)
    if (!login) return undefined
    const accountOf = async (): Promise<string | undefined> => (await accounts.findAccount(login))?.id
    return {
      open: async thread => {
        const accountId = await accountOf()
        if (!accountId) return undefined
        // The box mounts the thread's own clone, never the member's folder: threads share work
        // through pull requests and artifacts, not files. A folder outside git is mounted as it is.
        const folder = await prepareThreadClone(workspace, thread.id) ?? workspace
        const link = await pool.leasedLink({ accountId, workspace: folder, scope: `thread:${thread.id}` })
        const workspaceId = link.workspaces.find(entry => entry.path === BOX_WORKSPACE)?.id ?? link.workspaces[0]?.id
        if (!workspaceId) {
          link.close()
          throw new Error(`the box for thread ${thread.id} serves no workspace`)
        }
        return {
          machine: boxLinkMachine(link, folder, () => pool.proxiedSecrets(folder)),
          cwd: BOX_WORKSPACE,
          close: () => link.close(),
          // git and gh for the thread's branch run in its box: the box is the sandbox, keys come from the egress proxy.
          run: async (command, args, cwd, signal) => {
            const result = await link.call('process/run', {
              workspaceId, cwd, argv: [command, ...args], timeoutMs: 120_000,
              sandbox: { mode: 'bypass', sessionId: thread.id },
            }, signal ? { signal } : {})
            if (result.exitCode !== 0) throw new Error(`${command} ${args[0] ?? ''} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`)
            return result.stdout.trim()
          },
        }
      },
      forget: async threadIds => {
        const accountId = await accountOf()
        if (!accountId) return
        for (const id of threadIds) {
          // Its clone's box, and a box from before clones that mounted the folder.
          await pool.stopScope({ accountId, workspace: threadCloneDir(workspace, id), scope: `thread:${id}` })
          await pool.stopScope({ accountId, workspace, scope: `thread:${id}` })
        }
      },
    }
  }
}

/**
 * The Workbench on a server whose boxes keep their own volume: the signed-in
 * person's box for the workspace, while it runs. Looking never starts or
 * wakes a box (the Workbench asks every few seconds); a box that sleeps
 * answers 503 until the next run wakes it. Someone not signed in (no account)
 * sees this host's folder.
 */
function boxFiles(root: Context, web: WebServerService): NonNullable<FileRoutesConfig['machine']> {
  const pool = root.get('machinePool')
  return async (workspace, req) => {
    const accountId = web.attributes(req).principal?.accountId
    if (!accountId) return undefined
    const lease = await pool.peek({ accountId, workspace })
    if (!lease) throw new FileServeError('your box for this folder is not running; its files show here while a run works in it', 503)
    return boxWorkbench(lease)
  }
}

/** Runs in boxes: a lease on the person's box for the workspace, ended when the run ends. */
function boxRuns(root: Context): NonNullable<ServerContext['machineFor']> {
  const pool = root.get('machinePool')
  const ids = new WeakMap<object, number>()
  let next = 0
  return async ({ workspace, sessionId, accountId, signal }) => {
    const lease = await pool.acquire({ accountId, workspace, sessionId, ...(signal ? { signal } : {}) })
    let id = ids.get(lease.link)
    if (id === undefined) ids.set(lease.link, id = ++next)
    return {
      machine: boxMachine(lease, workspace, () => pool.proxiedSecrets(workspace)),
      cwd: lease.workspacePath,
      identity: `${lease.machineId}:${id}`,
      release: lease.release,
    }
  }
}

export interface WebServer {
  url: string
  port: number
  close: () => Promise<void>
  /**
   * An agent node only: stop taking work and wait for what runs here, up to
   * `deadlineMs` (default 10 minutes), before `close` (a deploy). Answers
   * whether everything finished in time.
   */
  drain?: (options?: { deadlineMs?: number }) => Promise<boolean>
}

export async function startWebServer(
  options: WebServerOptions = {},
): Promise<WebServer> {
  await installBuiltinSkills()
  const host = options.host ?? DEFAULT_HOST
  const port = options.port ?? DEFAULT_PORT
  const webRoot = options.webRoot ?? defaultWebRoot()
  const configFile = options.configFile
  const startConfig = await readSystemConfig(configFile)
  configureSystemShell(startConfig.shell)
  applyNetwork(startConfig, options.fetch)
  const activeRuns = new Map<string, AbortController>()
  const approvals = new ApprovalBroker()
  const residentAgents = new Map<string, ResidentAgentEntry>()
  const projectHosts = new Map<string, ProjectHostEntry>()
  let actualPort = port
  // Nothing starts until the agent first uses the browser.
  const ownedBrowser = options.browser === undefined
    ? new PlaywrightBrowserHost(launchPageSource({ headless: true, ...(await readSystemConfig(configFile)).browser }))
    : undefined
  const browser = options.browser === false ? undefined : options.browser ?? ownedBrowser
  const hotPlugins = options.profile
    ? await createHotPluginHost(options.profile, { onEvent: logHotPluginEvent })
    : undefined
  const pluginDev = options.pluginDev ?? process.env.TNEGA_PLUGIN_DEV === '1'
  const pluginWorkshop = pluginDev
    ? await createPluginWorkshop(...(typeof pluginDev === 'string' ? [pluginDev] : []))
    : undefined
  const agentNode = options.agentNode
  if (agentNode && !options.accounts) throw new Error('an agent node needs sign-in: pass accounts with agentNode')
  const root = new Context()
  await root.plugin(webServer)
  // On a server, sign-in comes first: its guard sees every request.
  // Behind gateways, the person comes from the gateway, checked by its certificate.
  if (options.accounts) await root.plugin(accountsCapability, agentNode ? { ...options.accounts, forwarded: fromGateway } : options.accounts)
  if (options.machines && !options.accounts) throw new Error('boxes need sign-in: pass accounts with machines')
  // Daemons dial in with a daemon token: people's own machines, and boxes.
  if (options.accounts) {
    const listen = options.machines?.gatewayListen
    // Behind gateways, a node takes only the daemons whose key it owns (v2 gateway §2.6).
    await root.plugin(daemonDoorCapability, { ...(listen ? { listen } : {}), ...(agentNode ? { admit: ownedDaemonAdmit(root) } : {}) })
  }
  // Image bytes under the tnega home; Sessions in JSONL files there, or on
  // Postgres when TNEGA_SESSION_STORE=postgres and DATABASE_URL say so.
  const state = options.state ?? stateSpecFromEnv()
  if (agentNode && state.sessions.kind !== 'postgres') throw new Error('an agent node keeps its state on Postgres, shared with the other nodes')
  // Remembered secrets go with the state: sealed in Postgres with a master key, else the owner-only file.
  const secretVault = await openSecretVault(state)
  // A member's user memory is theirs, kept with the state: never the server's
  // own tnega home, which every member would share.
  const memberMemory = openMemberUserMemory(state, options.accounts?.membersRoot)
  const userMemory = memberMemory
    ? (workspace: string): MemoryFolder | undefined => memberMemory.forWorkspace(threadCloneOwner(workspace) ?? workspace)
    : undefined
  const openMemory = async (workspace: string, user?: MemoryFolder) => {
    const scope = new Context()
    await scope.plugin(memoryLocal, { cwd: workspace, ...(user ? { user } : {}) })
    return { memory: scope.get('memory'), dispose: () => scope.fiber.dispose() }
  }
  if (options.machines) {
    // The egress proxy adds a box's keys from its folder's remembered secrets (GITHUB_TOKEN included).
    await root.plugin(machinesCapability, {
      ...options.machines,
      pool: { rememberedSecrets: (workspace: string) => secretVault.vault.remembered(threadCloneOwner(workspace) ?? workspace), ...options.machines.pool },
    })
    // A key saved or removed while a box runs reaches its proxy now, not at the next resume.
    const pool = root.get('machinePool')
    root.fiber.effect(() => secretVault.vault.onRememberedChange(() => {
      void pool.refreshPolicies().catch((error: unknown) => console.warn('[tnega] could not refresh box keys:', error))
    }), 'refresh box keys')
  }
  await root.plugin(stateCapability, state)
  // Effects and schedules live with the state: on Postgres, routines run with no window open.
  await root.plugin(controlCapability, agentNode ? { ...state, node: { role: 'agent', internalUrl: agentNode.internalUrl } } : state)
  // A workspace is served by the node that owns its key (after sign-in, which names the person).
  if (agentNode) await root.plugin(agentNodeCapability, agentNode.owner ?? {})
  // One session index per host, in the tnega home; it opens on the first search.
  const sessionIndex = new SqliteSessionIndex({ sessions: root.get('sessionStore') })
  const web = root.get('webServer')
  const context: ServerContext = {
    ...(options.fetch ? { hostFetch: options.fetch } : {}),
    webRoot,
    activeRuns,
    runFeeds: new RunFeeds(),
    approvals,
    resident: options.resident !== false,
    residentAgents,
    projectHosts,
    questionRoots: new Map(),
    questionInboxes: new Map(),
    steeringReady: new Map(),
    residentCreation: new Map(),
    projectPermission: options.projectPermission ?? 'workspace-write',
    // A member's folder: the sandbox stays on, whatever the Session asks for.
    ...(options.accounts ? { sandboxRequired: insideFolder(options.accounts.membersRoot) } : {}),
    ...(options.machines ? { machineFor: boxRuns(root) } : {}),
    ...(options.machines && options.accounts ? { projectThreadMachines: threadBoxes(root, options.accounts.membersRoot) } : {}),
    // Nobody watches a server's Project threads and routines: their turns have limits.
    ...(options.accounts ? { unattended: {} } : {}),
    // Pull request states come from GitHub's API with the member's GITHUB_TOKEN, never the server's own gh login.
    // Threads open them the same way, so a box needs only git (its push gets the key from the egress proxy).
    ...(options.accounts ? {
      pullRequestLookup: (workspace: string) => githubApiLookup({ token: githubToken(secretVault.vault, workspace) }),
      pullRequestForge: (workspace: string) => githubApiForge({ token: githubToken(secretVault.vault, workspace) }),
    } : {}),
    ...(options.ptcRuntime ? { ptcRuntime: options.ptcRuntime } : {}),
    ...(configFile ? { configFile } : {}),
    ...(browser ? { browser } : {}),
    ...(hotPlugins ? { hotPlugins } : {}),
    ...(pluginWorkshop ? { pluginWorkshop } : {}),
    processes: new Map(),
    sessionIndex,
    secrets: secretVault.vault,
    ...(userMemory ? { userMemory } : {}),
    web,
    sessions: root.get('sessionStore'),
    // On Postgres, Project Thread logs are rows too, not files on the server's disk.
    ...(state.sessions.kind === 'postgres' ? { projectThreadLogs: root.get('sessionStore') } : {}),
    ...(root.get('effects', false) ? { effects: root.get('effects') } : {}),
  }

  // An agent node serves a workspace while it owns its key: keep the key while work runs here,
  // and drop what this node keeps for the workspace when the key goes.
  const owned = root.get('ownedKeys', false)
  if (owned) {
    root.fiber.effect(() => owned.keepWhile((_key, workspace) => workspace !== undefined && workspaceBusy(context, workspace)), 'agent node: busy workspaces')
    root.fiber.effect(() => owned.onGone(event => event.workspace === undefined ? undefined : leaveWorkspace(context, event.workspace)), 'agent node: leave workspaces')
  }

  // Files, terminals, browser view and setup hints act on this machine: the
  // in-process daemon's routes serve them.
  await root.plugin(daemonRoutes, {
    browser: () => browser,
    // A box with its own volume (E2B) holds the work: the Workbench reads the signed-in person's box.
    ...(options.machines && !root.get('machinePool').mountsHostWorkspace ? { files: { machine: boxFiles(root, web) } } : {}),
    ...(startConfig.computerDriverPath ? { computerDriverPath: startConfig.computerDriverPath } : {}),
    // On a server, a terminal or the agent browser here is a shell or page on the server itself:
    // only for the people who run it, and not at all when the work runs in boxes.
    ...(options.accounts ? { machineTools: (req: IncomingMessage) => runsServerMachine(web.attributes(req).principal?.role, Boolean(options.machines)) } : {}),
  })
  // Add-ons mount after sign-in, state and the control loop, and before the
  // Project routes, so their Project extensions reach every Project host.
  if (options.extensions?.length) {
    const membersRoot = options.accounts?.membersRoot
    const extensionHost: ServerExtensionHost = {
      ...(state.sessions.kind === 'postgres' ? { databaseUrl: state.sessions.url } : {}),
      signIn: Boolean(options.accounts),
      projectHost: (workspace: string) => projectHostFor(context, workspace),
      member: (req: IncomingMessage) => {
        const principal = web.attributes(req).principal
        return principal && membersRoot ? { accountId: principal.accountId, login: principal.login, workspace: join(membersRoot, principal.login) } : undefined
      },
      secret: async (workspace: string, name: string) => (await secretVault.vault.remembered(workspace))[name],
      // No Session: the value is the folder's, remembered for every Session there.
      rememberSecret: async (workspace: string, name: string, value: string) => {
        await secretVault.vault.set({ workspace, sessionId: EXTENSION_SECRET_SCOPE }, name, value, { remember: true })
      },
      forgetSecret: (workspace: string, name: string) => secretVault.vault.remove({ workspace, sessionId: EXTENSION_SECRET_SCOPE }, name),
      setting: (name: string) => (options.settings ? options.settings[name] : process.env[name])?.trim() || undefined,
      addProjectExtensions: (extensions: readonly ProjectExtension[]) => {
        context.projectExtensions = [...(context.projectExtensions ?? []), ...extensions]
        return () => {
          context.projectExtensions = (context.projectExtensions ?? []).filter(extension => !extensions.includes(extension))
        }
      },
    }
    for (const extension of options.extensions) await root.plugin(extension, extensionHost)
  }
  await root.plugin(projectApi, { host: (workspace: string) => projectHostFor(context, workspace) })
  if (context.effects) {
    const membersRoot = options.accounts?.membersRoot
    await root.plugin(projectRoutineWakes, {
      host: (workspace: string) => projectHostFor(context, workspace),
      // At start: schedule routines and wake working projects in every folder that has projects.
      workspaces: async () => (await projectFolders(configFile, membersRoot)).filter(hasProjectState),
      onError: (workspace: string, error: unknown) => console.warn(`[tnega] could not reconcile projects in ${workspace}:`, error),
    })
  }
  await root.plugin(usageRoutes, { configFile })
  await root.plugin(contextInsightsRoutes, { configFile })
  // /btw and the temporary chat: answered by the session's model (or the one picked), never saved.
  await root.plugin(sideChatRoutes, {
    resolveAdapter: async ({ workspace, session, model }: SideChatModelRequest) => {
      const summary = session ? await context.sessions.summary(workspace, session) : undefined
      const { effective, apiKey } = resolveSessionLlm(await readSystemConfig(configFile), model ?? summary?.model, model ? undefined : summary?.reasoningEffort)
      if (!apiKey && effective.auth !== 'chatgpt') throw new HttpError(400, 'API key is not configured')
      return adapterFromConfig(effective, apiKey ?? '')
    },
  })
  // Dictation: the composer's microphone. DeepSeek recognises speech with the chat API's key, read
  // on every call so a key saved in Settings works at once.
  await root.plugin(speechDeepSeek, { apiKey: async () => deepSeekToolKey(await readSystemConfig(configFile)) })
  await root.plugin(speechRoutes)
  // Voice mode's talker: Flash with thinking off when the default route is DeepSeek's, for a quick first word.
  // Real work goes to the session's own agent as an ordinary message.
  await root.plugin(voiceTalkRoutes, {
    resolveAdapter: async () => {
      const { effective, apiKey } = resolveSessionLlm(await readSystemConfig(configFile), undefined, undefined)
      if (!apiKey && effective.auth !== 'chatgpt') throw new HttpError(400, 'API key is not configured')
      return adapterFromConfig(browserWorkerRoute(effective), apiKey ?? '')
    },
  })
  await root.plugin(workspacePromptRoutes)
  // This computer's host links tnega servers so their sessions list next to its own; a server does not link others.
  if (!options.accounts) await root.plugin(serverLinksCapability)
  if (context.secrets) await root.plugin(secretRoutes, { vault: context.secrets })
  await root.plugin(pluginRoutes, {
    profile: () => context.hotPlugins,
    workshop: () => context.pluginWorkshop,
  })
  await root.plugin(chatgptRoutes, {
    onSignedIn: async () => {
      const config = await readSystemConfig(configFile)
      if (!config.models?.some(route => route.auth === 'chatgpt')) {
        await upsertModelRoute(
          'chatgpt',
          { model: CHATGPT_DEFAULT_MODEL, name: `ChatGPT · ${CHATGPT_DEFAULT_MODEL}`, auth: 'chatgpt' },
          configFile,
        )
      }
    },
  })
  // Dreaming: quiet sessions are folded into their workspace's project memory
  // in the background. Composition picks the memory provider and the model.
  await root.plugin(memoryDream, {
    workspaces: async () => dedupe([...((await readSystemConfig(configFile)).workspaces ?? []), defaultWorkspace()]),
    settings: async () => {
      const dream = { ...MEMORY_DREAM_DEFAULTS, ...(await readSystemConfig(configFile)).memoryDream }
      return { enabled: dream.enabled, idleMinutes: dream.idleMinutes }
    },
    resolveAdapter: async () => {
      const config = await readSystemConfig(configFile)
      const routeId = config.memoryDream?.modelId || undefined
      if (routeId && !config.models?.some(route => route.id === routeId)) return undefined
      const effective = effectiveLlmConfig(config, process.env, routeId)
      const apiKey = effectiveApiKey(config, process.env, routeId)
      return apiKey || effective.auth === 'chatgpt' ? compactionAdapter(effective, apiKey ?? '') : undefined
    },
    // Dreaming writes workspace memory only.
    openMemory: (workspace: string) => openMemory(workspace),
  })
  await root.plugin(memoryDreamRoutes)
  // The memory screens: list, edit, history and undo of a workspace's memory folder.
  // The user scope is the asker's own: a member's rows, or the home for the owner and admins.
  await root.plugin(memoryRoutes, {
    openMemory: (workspace: string, req: IncomingMessage) => {
      const principal = web.attributes(req).principal
      return openMemory(workspace, memberMemory && principal?.role === 'member' ? memberMemory.forLogin(principal.login) : undefined)
    },
  })
  // A task's artifacts and their versions: the same folder the agent's publish_artifact writes.
  await root.plugin(libraryRoutes, {
    openLibrary: async (workspace: string) => {
      const scope = new Context()
      await scope.plugin(libraryLocal, { root: join(workspaceStateDir(workspace), 'artifacts') })
      return { library: scope.library, dispose: () => scope.fiber.dispose() }
    },
  })
  // Pull requests for the side panel and Home. On a server only the member's own saved key is used;
  // on a person's machine also their environment's key or their gh login.
  await root.plugin(githubPulls)
  await root.plugin(pullsRoutes, {
    token: async (workspace: string) => {
      const saved = await githubToken(secretVault.vault, threadCloneOwner(workspace) ?? workspace)().catch(() => undefined)
      if (saved || options.accounts) return saved
      return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ghAuthToken()
    },
  })
  registerApiRoutes(context.web, options.version ? { version: options.version } : {})
  context.web.register({
    kind: 'prefix',
    method: '*',
    path: '/api/',
    handler: (req, res, url) => handleApi(req, res, url, context),
  })
  context.web.registerFallback((req, res, url) => handleStatic(req, res, url.pathname, webRoot))

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    void handleRequest(req, res, context)
  }
  // An agent node's only door is the private network's: callers need a certificate from its CA.
  const server = agentNode ? createTlsServer(agentNodeTlsOptions(agentNode.tls), onRequest) : createServer(onRequest)
  // WebSocket upgrades go to whichever plugin registered the path (a daemon dialling in).
  // The server no longer tracks an upgraded socket, and would wait for it on close: these are ended there.
  const upgraded = new Set<Duplex>()
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const handler = context.web.upgrade(pathname)
    if (!handler) {
      socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n')
      return
    }
    upgraded.add(socket)
    socket.once('close', () => upgraded.delete(socket))
    handler(req, socket, head)
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen)
      const address = server.address()
      if (address && typeof address === 'object') actualPort = address.port
      resolveListen()
    })
  })

  return {
    url: `${agentNode ? 'https' : 'http'}://${host}:${actualPort}`,
    port: actualPort,
    ...(owned ? { drain: (drainOptions?: { deadlineMs?: number }) => drainNode(context, owned, drainOptions) } : {}),
    close: async () => {
      server.closeIdleConnections()
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close(error => error ? rejectClose(error) : resolveClose())
        // Daemons connected here dial again (another node, behind gateways).
        for (const socket of upgraded) socket.destroy()
        // Streams still open (the app's event streams, a long request) end with the server
        // instead of holding its stop until the client goes away.
        setTimeout(() => server.closeAllConnections(), 1_000).unref()
      })
      // The index reads through the store: close it before the store goes.
      await sessionIndex.close()
      await root.fiber.dispose()
      const entries = [...residentAgents.values()]
      residentAgents.clear()
      await Promise.all(entries.map(entry => entry.dispose()))
      const hosts = [...projectHosts.values()]
      projectHosts.clear()
      await Promise.all(hosts.map(entry => entry.host.dispose()))
      await hotPlugins?.close()
      await pluginWorkshop?.close()
      await ownedBrowser?.close()
      const registries = [...context.processes.values()]
      context.processes.clear()
      await Promise.all(registries.map(registry => registry.dispose()))
      await secretVault.close()
      await memberMemory?.close()
    },
  }
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: ServerContext,
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname.startsWith('/api/') && rejectsApiRequest(req, res)) return
    // Plugins check requests here (sign-in on a server) before any route runs.
    if (await context.web.guard(req, res, url)) return
    const match = context.web.match(req.method ?? 'GET', url.pathname)
    if (match.kind === 'route' || match.kind === 'fallback') {
      await match.handler(req, res, url)
      return
    }
    if (match.kind === 'method-not-allowed') {
      res.writeHead(405, { allow: match.allow.join(', ') })
      res.end()
      return
    }
    sendError(res, 404, 'not found')
  } catch (error) {
    if (error instanceof SystemConfigError) {
      sendError(res, 409, error.message)
      return
    }
    if (error instanceof HttpError) {
      sendError(res, error.status, error.message)
      return
    }
    if (!res.headersSent && !res.destroyed) {
      sendError(res, 500, errorMessage(error))
    } else if (!res.destroyed) {
      writeSse(res, { type: 'error', message: errorMessage(error) })
      res.end()
    }
  }
}

/**
 * 每个 workspace 一个 Project Host。模型、密钥或 Project 授权变了就换一个：运行中的
 * Thread 用的是装配时的配置，换配置等于换一个作用域，而不是让半个 Project 用旧模型。
 */

/** The proxy the environment sets for the HTTP tools, without any credentials in it. */

/** Point the HTTP tools at the configured proxy and allowed hosts, keeping the host's fetch. */

/**
 * The agent browser as seen by the web UI: a live screencast plus the user's
 * own input, navigation and history commands. Opening the stream starts the
 * browser if the agent has not yet.
 */

function logHotPluginEvent(event: HotPluginEvent): void {
  // console rather than raw stderr: the TUI reroutes console output above its frame.
  if (event.type === 'loaded') {
    if (event.generation > 1) console.error(`[tnega] plugins reloaded (generation ${event.generation}, ${event.plugins} plugin(s))`)
  } else {
    console.error(`[tnega] plugin reload failed: ${errorMessage(event.error)}`)
  }
}


