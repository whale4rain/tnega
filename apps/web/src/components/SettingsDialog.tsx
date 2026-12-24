import { Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, type ConfigPatch } from '../lib/api'
import { errorText, lazyWithPrefetch, scheduleIdle, useStoredState, type ThemePreference } from '../lib/hooks'
import { DISPLAY_DEFAULTS, PALETTES, type DisplayChange, type DisplayPreferences } from '../lib/display'
import { formatComputerApps, isFsGuardMode, parseComputerApps, type ApprovalMode, type ComputerApprovalMode, type ApprovalReviewerSettings, type CommandNetworkMode, type ConfigSnapshot, type Effort, type FsGuardMode, type InsightsSession, type Protocol, type SandboxNetworkSupport } from '../lib/types'
import { Dialog } from './Dialog'
import { WorkspacePrompt } from './WorkspacePrompt'
import { SecretsSettings } from './SecretsSettings'
import { AccountSettings } from './AccountSettings'
import { ChoiceField } from './ChoiceField'
import { SettingsCard, Switch } from './SettingsCard'
import { confirmDialog } from '../lib/dialogs'
import { runsServer, useAccount } from '../lib/account'
import type { AuthSession } from '../lib/types'
import { UpdateSettings } from './UpdateButton'
import type { DesktopUpdates } from '../lib/desktop-updates'
import { ServersSettings } from './ServersSettings'

const ModelRoutesLoader = lazyWithPrefetch(() => import('./ModelRoutes').then(mod => mod.ModelRoutes))
const ContextInsightsLoader = lazyWithPrefetch(() => import('./context/ContextInsights').then(mod => mod.ContextInsights))
const ServerAdminLoader = lazyWithPrefetch(() => import('./ServerAdmin').then(mod => mod.ServerAdmin))
const MemorySettingsLoader = lazyWithPrefetch(() => import('./memory/MemoryView').then(mod => mod.MemorySettings))

const ModelRoutes = ModelRoutesLoader.Component
const ContextInsights = ContextInsightsLoader.Component
const ServerAdmin = ServerAdminLoader.Component
const MemorySettings = MemorySettingsLoader.Component

const PREFETCH_SECTION: Partial<Record<SectionId, () => Promise<unknown>>> = {
  model: ModelRoutesLoader.prefetch,
  usage: ContextInsightsLoader.prefetch,
  memory: MemorySettingsLoader.prefetch,
  server: ServerAdminLoader.prefetch,
}

const MODELS_LOADING = <div className="panel-loading" data-label="Loading models…" aria-busy="true" />
const CONTEXT_LOADING = <div className="panel-loading" data-label="Loading context…" aria-busy="true" />
const MEMORY_LOADING = <div className="panel-loading" data-label="Loading memory…" aria-busy="true" />
const SERVER_LOADING = <div className="panel-loading" data-label="Loading server…" aria-busy="true" />

/**
 * Settings are grouped into sections listed in the left rail. A new option
 * belongs in the section it configures; a new area of settings is one more
 * entry in `SECTIONS` plus its panel below. Form fields are saved together
 * with "Save changes"; appearance and updates apply immediately.
 */
type SectionId = 'servers' | 'account' | 'server' | 'model' | 'usage' | 'instructions' | 'memory' | 'secrets' | 'approvals' | 'tools' | 'appearance' | 'about'

const SECTIONS: ReadonlyArray<{ id: SectionId; label: string; description: string }> = [
  // On a server, who you are comes first; the server's own page right after it.
  { id: 'account', label: 'Account', description: 'Who is signed in to this server, and your password.' },
  { id: 'server', label: 'Server', description: 'Look after this server: the people who can sign in, their devices, and the boxes their agents work in.' },
  { id: 'model', label: 'Models', description: 'Chat models that run sessions, projects and threads. Register several, choose the default, and switch per session from the composer. Approval reviewers such as TypeSafe Jev are not chat models; set them under Approvals.' },
  { id: 'usage', label: 'Context insights', description: 'How the sessions in this workspace spend their context: tokens, cost, time and what each prompt held. Set prices on each model under Models to see cost.' },
  { id: 'instructions', label: 'Instructions', description: 'Your instructions for every session in the open workspace.' },
  { id: 'memory', label: 'Memory', description: 'What tnega remembers. The agent reads MEMORY.md every time and the other files only when their line matches the task.' },
  { id: 'secrets', label: 'Secrets', description: 'Keys you gave the agent for the open session, or saved for this workspace. Names only; remove one to stop commands getting it.' },
  { id: 'approvals', label: 'Approvals', description: 'Who reviews actions that need permission.' },
  { id: 'tools', label: 'Tools & shell', description: 'How the agent runs commands and calls its tools.' },
  // This computer only: servers whose sessions list next to this computer's.
  { id: 'servers', label: 'Servers', description: 'Tnega servers whose sessions show next to this computer\'s.' },
  { id: 'appearance', label: 'Appearance', description: 'Colours and how much information fits on screen, on this device. Changes apply right away.' },
  { id: 'about', label: 'About & updates', description: 'Version, updates and where settings are stored.' },
]

const SECTION_IDS = SECTIONS.map(section => section.id)

/** Server settings only owners and admins change; a member sees the rest. */
const HOST_SECTIONS: ReadonlySet<SectionId> = new Set(['model', 'approvals', 'tools'])

/**
 * The sections this person sees: Servers only on this computer, Account only on a server,
 * Server and host settings only for those who run it.
 */
function visibleSections(session: AuthSession | undefined) {
  return SECTIONS.filter(entry => {
    if (entry.id === 'servers') return session === undefined
    if (entry.id === 'account') return session !== undefined
    if (entry.id === 'server') return session !== undefined && runsServer(session)
    return runsServer(session) || !HOST_SECTIONS.has(entry.id)
  })
}

export type { SectionId as SettingsSection }

export function SettingsDialog({
  config,
  workspace,
  sessionId,
  updates,
  theme,
  onThemeChange,
  display = DISPLAY_DEFAULTS,
  onDisplayChange,
  onClose,
  onSaved,
  onOpenSession,
  initialSection,
  onServersChanged,
  serverName,
}: {
  config: ConfigSnapshot | undefined
  /** The open workspace, for the Context insights section. */
  workspace?: string | undefined
  /** The open session, for the Secrets section. */
  sessionId?: string | undefined
  updates?: DesktopUpdates | undefined
  theme?: ThemePreference
  onThemeChange?: (theme: ThemePreference) => void
  display?: DisplayPreferences
  onDisplayChange?: DisplayChange
  onClose: () => void
  onSaved: (config: ConfigSnapshot) => void
  /** Opens a session or Project thread picked on the Context insights page. */
  onOpenSession?: (session: InsightsSession) => void
  /** Open on this section instead of the last one shown. */
  initialSection?: SectionId
  /** A server was linked, signed in or out, or removed in Settings → Servers. */
  onServersChanged?: () => void
  /** The open workspace is on this linked server: host settings here are this computer's, not its. */
  serverName?: string
}) {
  const stored = config?.config
  const session = useAccount()
  const sections = visibleSections(session)
  const [storedSection, setSection] = useStoredState<SectionId>('tnega.settingsSection', 'account', SECTION_IDS)
  const [opening] = useState(initialSection)
  useEffect(() => { if (opening) setSection(opening) }, [opening, setSection])
  // A section this person cannot see (a member, a local host) falls back to the first they can.
  const section = sections.some(entry => entry.id === storedSection) ? storedSection : sections[0]!.id
  const hostSettings = runsServer(session)
  const canManageServer = session !== undefined && runsServer(session)
  // Warm lightweight section chunks once Settings opens on idle so tab switches
  // render synchronously instead of hitting Suspense's ~300ms fallback throttle.
  useEffect(() => scheduleIdle(() => {
    void ContextInsightsLoader.prefetch()
    void MemorySettingsLoader.prefetch()
    if (hostSettings) void ModelRoutesLoader.prefetch()
    if (canManageServer) void ServerAdminLoader.prefetch()
  }, 800, 120), [hostSettings, canManageServer])
  const [codeMode, setCodeMode] = useState(stored?.codeMode ?? false)
  // Follows the stored value until the person picks one, so a late config is not overwritten.
  const [computerUsePicked, setComputerUse] = useState<boolean | undefined>(undefined)
  const computerUse = computerUsePicked ?? stored?.computerUse ?? false
  const [computerApprovalPicked, setComputerApproval] = useState<ComputerApprovalMode | undefined>(undefined)
  const computerApproval = computerApprovalPicked ?? stored?.computerApproval ?? 'auto'
  const [computerAppsPicked, setComputerApps] = useState<string | undefined>(undefined)
  const computerApps = computerAppsPicked ?? formatComputerApps(stored?.computerApps)
  const [fsGuard, setFsGuard] = useState<FsGuardMode>(stored?.fsGuard ?? 'warn')
  const [memoryEnabled, setMemoryEnabled] = useState(stored?.projectMemory?.enabled ?? true)
  const [memoryModel, setMemoryModel] = useState(stored?.projectMemory?.coldModelId ?? '')
  const [memoryCalls, setMemoryCalls] = useState(stored?.projectMemory?.maxCallsPerDay ?? 4)
  const [memoryInput, setMemoryInput] = useState(stored?.projectMemory?.maxInputTokens ?? 16384)
  const [memoryOutput, setMemoryOutput] = useState(stored?.projectMemory?.maxOutputTokens ?? 512)
  const [memoryDaily, setMemoryDaily] = useState(stored?.projectMemory?.maxTokensPerDay ?? 65536)
  const [memoryInterval, setMemoryInterval] = useState(stored?.projectMemory?.minIntervalSeconds ?? 300)
  const [dreamEnabled, setDreamEnabled] = useState(stored?.memoryDream?.enabled ?? true)
  const [dreamModel, setDreamModel] = useState(stored?.memoryDream?.modelId ?? '')
  const [dreamIdle, setDreamIdle] = useState(stored?.memoryDream?.idleMinutes ?? 10)
  const [shell, setShell] = useState(stored?.shell ?? '')
  const [protocol, setProtocol] = useState<'' | Protocol>(stored?.protocol ?? '')
  const [baseUrl, setBaseUrl] = useState(stored?.baseUrl ?? '')
  const [model, setModel] = useState(stored?.model ?? '')
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [effort, setEffort] = useState<'' | Effort>(stored?.reasoningEffort ?? '')
  const [temperature, setTemperature] = useState(stored?.temperature !== undefined ? String(stored.temperature) : '')
  const [reviewProvider, setReviewProvider] = useState<ApprovalReviewerSettings['provider']>(stored?.approvalReview?.provider ?? 'conversation')
  const [reviewDefault, setReviewDefault] = useState<ApprovalMode>(stored?.approvalReview?.defaultMode ?? 'manual')
  const [reviewModelId, setReviewModelId] = useState(stored?.approvalReview?.modelId ?? '')
  const [reviewModel, setReviewModel] = useState(stored?.approvalReview?.model ?? '')
  const [reviewBaseUrl, setReviewBaseUrl] = useState(stored?.approvalReview?.baseUrl ?? '')
  const [reviewKey, setReviewKey] = useState('')
  const [reviewKeyEnv, setReviewKeyEnv] = useState(stored?.approvalReview?.apiKeyEnv ?? '')
  const [proxy, setProxy] = useState(config?.network?.proxy ?? '')
  const [allowedHosts, setAllowedHosts] = useState((config?.network?.allowedHosts ?? []).join('\n'))
  // Which Command network fields the person changed. Untouched fields follow the stored
  // config, also when it arrives after the dialog opened.
  const [networkTouched, setNetworkTouched] = useState<ReadonlySet<'mode' | 'allowed' | 'denied'>>(() => new Set())
  const [commandNetwork, setCommandNetworkState] = useState<CommandNetworkMode>(config?.sandbox?.network.mode ?? 'open')
  const [commandAllowed, setCommandAllowedState] = useState((config?.sandbox?.network.allowedDomains ?? []).join('\n'))
  const [commandDenied, setCommandDeniedState] = useState((config?.sandbox?.network.deniedDomains ?? []).join('\n'))
  const touch = <T,>(field: 'mode' | 'allowed' | 'denied', set: (value: T) => void) => (value: T) => {
    setNetworkTouched(touched => touched.has(field) ? touched : new Set([...touched, field]))
    setDirty(true)
    set(value)
  }
  const setCommandNetwork = touch('mode', setCommandNetworkState)
  const setCommandAllowed = touch('allowed', setCommandAllowedState)
  const setCommandDenied = touch('denied', setCommandDeniedState)
  const storedNetwork = config?.sandbox?.network
  useEffect(() => {
    if (storedNetwork === undefined) return
    if (!networkTouched.has('mode')) setCommandNetworkState(storedNetwork.mode)
    if (!networkTouched.has('allowed')) setCommandAllowedState((storedNetwork.allowedDomains ?? []).join('\n'))
    if (!networkTouched.has('denied')) setCommandDeniedState((storedNetwork.deniedDomains ?? []).join('\n'))
    // Only a new stored value re-hydrates; touching a field must not reset the others.
  }, [storedNetwork])
  const networkSupport = useNetworkSupport(section === 'tools' && commandNetwork !== 'open')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  // Something in Models, Approvals or Tools was edited and is not saved yet. Appearance and
  // the parts that save on their own (model routes, secrets, account) are not counted.
  const [dirty, setDirty] = useState(false)
  const markHostChange = (event: FormEvent<HTMLDivElement>) => {
    if (section !== 'model' && section !== 'approvals' && section !== 'tools') return
    if (event.target instanceof Element && event.target.closest('.model-route-form, .model-browser, .chatgpt-sign-in')) return
    setDirty(true)
  }

  const fail = (message: string, where: SectionId) => {
    setError(message)
    setSection(where)
    setSaving(false)
  }

  const save = async () => {
    setSaving(true)
    setError(undefined)
    const patch: ConfigPatch = { codeMode, shell, protocol, baseUrl: baseUrl.trim(), model: model.trim(), reasoningEffort: effort }
    // Sent only when changed, so a dialog opened before the config arrived
    // cannot write the default over a stored `off` or `enforce`.
    if (fsGuard !== (stored?.fsGuard ?? 'warn')) patch.fsGuard = fsGuard
    if (computerUsePicked !== undefined && computerUsePicked !== (stored?.computerUse ?? false)) patch.computerUse = computerUsePicked
    if (computerApprovalPicked !== undefined && computerApprovalPicked !== (stored?.computerApproval ?? 'auto')) patch.computerApproval = computerApprovalPicked
    if (computerAppsPicked !== undefined) {
      const parsed = parseComputerApps(computerAppsPicked)
      if ('bad' in parsed) return fail(`"${parsed.bad}" is not an app limit; write one per line, such as Notepad: look`, 'tools')
      if (formatComputerApps(parsed.apps) !== formatComputerApps(stored?.computerApps)) patch.computerApps = parsed.apps
    }
    patch.projectMemory = { enabled: memoryEnabled, coldModelId: memoryModel, maxCallsPerDay: memoryCalls, maxInputTokens: memoryInput, maxOutputTokens: memoryOutput, maxTokensPerDay: memoryDaily, minIntervalSeconds: memoryInterval }
    if (!Number.isSafeInteger(dreamIdle) || dreamIdle < 1 || dreamIdle > 1440) return fail('Quiet minutes must be a whole number from 1 to 1440', 'model')
    patch.memoryDream = { enabled: dreamEnabled, modelId: dreamModel, idleMinutes: dreamIdle }
    patch.approvalReview = {
      provider: reviewProvider, defaultMode: reviewDefault,
      modelId: reviewModelId.trim(), model: reviewModel.trim(), baseUrl: reviewBaseUrl.trim(), apiKeyEnv: reviewKeyEnv.trim(),
      ...(reviewKey.trim() ? { apiKey: reviewKey.trim() } : {}),
    }
    if (apiKey.trim()) patch.apiKey = apiKey.trim()
    if (temperature.trim()) {
      const value = Number(temperature)
      if (!Number.isFinite(value)) return fail('Temperature must be a number', 'model')
      patch.temperature = value
    }
    if (reviewProvider === 'model' && !reviewModelId) return fail('Select a configured model route for automatic review', 'approvals')
    const hosts = allowedHosts.split(/[\s,]+/).map(host => host.trim().toLowerCase()).filter(Boolean)
    const badHost = hosts.find(host => !/^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host))
    if (badHost) return fail(`"${badHost}" is not a host name; use names like example.com or *.example.com`, 'tools')
    if (proxy.trim() && !/^https?:\/\/[^\s/]+/i.test(proxy.trim())) return fail('The proxy is a URL such as http://127.0.0.1:7890', 'tools')
    if (config?.network) patch.network = { allowedHosts: hosts, proxy: proxy.trim() }
    // Sent only after the person edits it: a dialog opened before the config arrived
    // must not save its "open" default over a stored "off" or allowlist.
    if (config?.sandbox && networkTouched.size > 0) {
      // The host checks every rule and names the one it cannot read.
      patch.sandbox = { network: { mode: commandNetwork, allowedDomains: domainLines(commandAllowed), deniedDomains: domainLines(commandDenied) } }
    }
    try {
      onSaved(await api.saveConfig(patch))
      setDirty(false)
      onClose()
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setSaving(false)
    }
  }

  const effective = config?.effective
  const current = sections.find(entry => entry.id === section) ?? sections[0]!
  const panel = (id: SectionId, children: ReactNode) => (
    <section
      key={id}
      id={`settings-panel-${id}`}
      role="tabpanel"
      aria-labelledby={`settings-tab-${id}`}
      className="settings-panel"
      hidden={section !== id}
    >
      {serverName && HOST_SECTIONS.has(id) && (
        <div className="notice" role="note">These are this computer's settings. Sessions on {serverName} use {serverName}'s own.</div>
      )}
      {children}
    </section>
  )
  const routeOptions = stored?.models?.map(route => <option key={route.id} value={route.id}>{route.name || route.id}</option>)

  // Leaving with unsaved changes asks once; a second Escape while it asks does nothing.
  const asking = useRef(false)
  const close = async () => {
    if (!dirty || !hostSettings) return onClose()
    if (asking.current) return
    asking.current = true
    const discard = await confirmDialog({ title: 'Discard your changes?', message: 'The settings you changed here are not saved yet.', confirmLabel: 'Discard', danger: true })
    asking.current = false
    if (discard) onClose()
  }

  return (
    <Dialog title="Settings" width={880} header={false} className="settings-dialog" onClose={() => void close()}>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings">
          <h2 className="settings-nav-title">Settings</h2>
          <div className="settings-nav-list" role="tablist" aria-orientation="vertical" aria-label="Settings sections">
            {sections.map(entry => {
              const prefetch = PREFETCH_SECTION[entry.id]
              return (
                <button
                  key={entry.id}
                  id={`settings-tab-${entry.id}`}
                  type="button"
                  role="tab"
                  aria-selected={section === entry.id}
                  aria-controls={`settings-panel-${entry.id}`}
                  className={`settings-nav-item${section === entry.id ? ' active' : ''}`}
                  onPointerEnter={prefetch ? () => { void prefetch() } : undefined}
                  onFocus={prefetch ? () => { void prefetch() } : undefined}
                  onClick={() => setSection(entry.id)}
                >
                  {entry.label}
                </button>
              )
            })}
          </div>
        </nav>
        <div className="settings-side">
          <header className="settings-content-header">
            <h3>{current.label}</h3>
            <p>{current.description}</p>
          </header>
          <div className="settings-content" onChangeCapture={markHostChange}>
            {config?.problem && (
              <div className="notice notice-error" role="alert">
                The config file could not be read, so nothing will be saved over it: {config.problem}
              </div>
            )}

            {hostSettings && panel('model', <>
              <SettingsCard title="Chat models" description="The model sessions start with is marked Default; switch per session from the composer.">
                {config && (
                  <Suspense fallback={MODELS_LOADING}>
                    <ModelRoutes
                      config={config}
                      defaultId={model.trim() || effective?.modelId || ''}
                      onDefault={setModel}
                      onChanged={onSaved}
                    />
                  </Suspense>
                )}
                {!stored?.models?.length && effective && (
                  <div className="effective-card">
                    <div className="effective-row"><span>Active model</span><strong>{effective.modelId || effective.model || '—'}</strong></div>
                    <div className="effective-row"><span>Endpoint</span><strong className="mono">{effective.baseUrl || 'provider default'}</strong></div>
                    <div className="effective-row">
                      <span>API key</span>
                      <strong className={config.apiKeySet ? undefined : 'danger'}>{config.apiKeySet ? (config.env.apiKeySet && !config.config.apiKeySet ? 'From environment' : 'Configured') : 'Missing'}</strong>
                    </div>
                  </div>
                )}
              </SettingsCard>
              {!stored?.models?.length && (
                <SettingsCard title="Connection" description="Without registered models, sessions use this one endpoint.">
                  <div className="form-grid">
                    <label className="field">
                      <span className="field-label">Protocol</span>
                      <select value={protocol} onChange={event => setProtocol(event.target.value as '' | Protocol)}>
                        <option value="">Detect automatically</option>
                        <option value="anthropic">Anthropic Messages</option>
                        <option value="openai">OpenAI compatible</option>
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">Model</span>
                      <input value={model} onChange={event => setModel(event.target.value)} placeholder={effective?.model || 'e.g. claude-sonnet-5-5'} spellCheck={false} />
                    </label>
                    <label className="field span-2">
                      <span className="field-label">Base URL</span>
                      <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder={effective?.baseUrl || 'https://api.anthropic.com'} spellCheck={false} />
                    </label>
                    <label className="field span-2">
                      <span className="field-label">API key</span>
                      <span className="input-with-icon">
                        <input
                          type={showKey ? 'text' : 'password'}
                          value={apiKey}
                          onChange={event => setApiKey(event.target.value)}
                          placeholder={stored?.apiKeySet ? 'Saved — leave empty to keep it' : 'Paste your key'}
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <button type="button" className="text-button tiny" onClick={() => setShowKey(v => !v)} aria-label={showKey ? 'Hide key' : 'Show key'}>
                          {showKey ? 'Hide' : 'Show'}
                        </button>
                      </span>
                    </label>
                  </div>
                </SettingsCard>
              )}
              <SettingsCard title="Reasoning and temperature" description="Applies to every model unless a session picks its own effort.">
                <div className="form-grid">
                  <label className="field">
                    <span className="field-label">Reasoning effort (all models)</span>
                    <select value={effort} onChange={event => setEffort(event.target.value as '' | Effort)}>
                      <option value="">Model default</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">Temperature (all models)</span>
                    <input value={temperature} onChange={event => setTemperature(event.target.value)} placeholder="Model default" inputMode="decimal" />
                  </label>
                </div>
              </SettingsCard>
              <SettingsCard
                title="Project memory"
                description="After completed work, a separate request with the original context updates the project's memory."
                control={<Switch label="Automatic project memory" checked={memoryEnabled} onChange={setMemoryEnabled} />}
              >
                <div className="form-grid">
                  <label className="field span-2"><span className="field-label">Delayed memory model</span>
                    <select value={memoryModel} onChange={event => setMemoryModel(event.target.value)}>
                      <option value="">Skip delayed extraction</option>
                      {routeOptions}
                    </select>
                  </label>
                  <label className="field"><span className="field-label">Memory calls per day</span><input type="number" min={0} max={100} value={memoryCalls} onChange={event => setMemoryCalls(Number(event.target.value))} /></label>
                  <label className="field"><span className="field-label">Memory tokens per day</span><input type="number" min={0} max={1000000} value={memoryDaily} onChange={event => setMemoryDaily(Number(event.target.value))} /></label>
                  <label className="field"><span className="field-label">Memory input reservation per call</span><input type="number" min={1024} max={131072} value={memoryInput} onChange={event => setMemoryInput(Number(event.target.value))} /></label>
                  <label className="field"><span className="field-label">Memory output tokens per call</span><input type="number" min={128} max={4096} value={memoryOutput} onChange={event => setMemoryOutput(Number(event.target.value))} /></label>
                  <label className="field"><span className="field-label">Memory interval in seconds</span><input type="number" min={0} max={86400} value={memoryInterval} onChange={event => setMemoryInterval(Number(event.target.value))} /></label>
                </div>
                <p className="field-help">Cache reuse is possible, never guaranteed. Delayed extraction uses only the selected route; choose an economical model. All projects share the daily limits and run one memory request at a time. Uncached input and maximum output are reserved even for failures. These token reservations are not a currency budget.</p>
              </SettingsCard>
              <SettingsCard
                title="Dreaming"
                description="When a session has been quiet for a while, tnega reads what was said since its last dream and updates the workspace's project memory."
                control={<Switch label="Dream from recent sessions" checked={dreamEnabled} onChange={setDreamEnabled} />}
              >
                <div className="form-grid">
                  <label className="field"><span className="field-label">Dreaming model</span>
                    <select value={dreamModel} onChange={event => setDreamModel(event.target.value)}>
                      <option value="">Default model</option>
                      {routeOptions}
                    </select>
                  </label>
                  <label className="field"><span className="field-label">Quiet minutes before dreaming</span><input type="number" min={1} max={1440} value={dreamIdle} onChange={event => setDreamIdle(Number(event.target.value))} /></label>
                </div>
                <p className="field-help">One request at a time, in the background. Tool output is not read, and global memory is never changed this way.</p>
              </SettingsCard>
            </>)}

            {panel('usage', section === 'usage' ? <Suspense fallback={CONTEXT_LOADING}><ContextInsights workspace={workspace} onOpenSession={onOpenSession} /></Suspense> : null)}
            {panel('instructions', section === 'instructions' ? <SettingsCard title="Workspace instructions" description="Every session in the open workspace reads these first."><WorkspacePrompt key={workspace} workspace={workspace} /></SettingsCard> : null)}
            {panel('memory', section === 'memory' ? (workspace ? <Suspense fallback={MEMORY_LOADING}><MemorySettings key={workspace} workspace={workspace} /></Suspense> : <p className="mem-empty">Open a folder to see what tnega remembers there.</p>) : null)}
            {panel('secrets', section === 'secrets' ? <SecretsSettings workspace={workspace} sessionId={sessionId} /> : null)}
            {panel('servers', section === 'servers' ? <ServersSettings {...(onServersChanged ? { onChanged: onServersChanged } : {})} /> : null)}
            {session && panel('account', section === 'account' ? <AccountSettings session={session} onSignedOut={() => location.assign('/')} /> : null)}
            {session && runsServer(session) && panel('server', section === 'server' ? <Suspense fallback={SERVER_LOADING}><ServerAdmin me={session.account} /></Suspense> : null)}

            {hostSettings && panel('approvals', <>
              <SettingsCard title="Approval reviewer" labelFor="settings-review-provider" description="Who looks at an action that needs permission before it runs.">
                <select id="settings-review-provider" value={reviewProvider} onChange={event => {
                  const value = event.target.value
                  if (value === 'conversation' || value === 'model' || value === 'jev' || value === 'openai') {
                    setReviewProvider(value)
                    setReviewModel('')
                    setReviewBaseUrl('')
                    setReviewKey('')
                    setReviewKeyEnv('')
                  }
                }}>
                  <option value="conversation">Conversation model</option>
                  <option value="model">Configured model route</option>
                  <option value="jev">TypeSafe Jev</option>
                  <option value="openai">OpenAI Responses</option>
                </select>
                {reviewProvider === 'model' && <label className="field">
                  <span className="field-label">Reviewer model route</span>
                  <select value={reviewModelId} onChange={event => setReviewModelId(event.target.value)}>
                    <option value="">Choose a route</option>
                    {config?.models.map(route => <option key={route.id} value={route.id}>{route.name}</option>)}
                  </select>
                </label>}
                {(reviewProvider === 'jev' || reviewProvider === 'openai') && <div className="form-grid">
                  <label className="field"><span className="field-label">Reviewer model</span><input value={reviewModel} onChange={event => setReviewModel(event.target.value)} placeholder={reviewProvider === 'jev' ? 'jev-latest' : 'gpt-6.1-sol'} spellCheck={false} /></label>
                  <label className="field"><span className="field-label">API key environment variable</span><input value={reviewKeyEnv} onChange={event => setReviewKeyEnv(event.target.value)} placeholder={reviewProvider === 'jev' ? 'TYPESAFE_API_KEY' : 'OPENAI_API_KEY'} spellCheck={false} /></label>
                  <label className="field span-2"><span className="field-label">Reviewer endpoint</span><input value={reviewBaseUrl} onChange={event => setReviewBaseUrl(event.target.value)} placeholder={reviewProvider === 'jev' ? 'https://api.typesafe.ai/v1' : 'https://api.openai.com/v1'} spellCheck={false} /></label>
                  <label className="field span-2"><span className="field-label">Reviewer API key</span><input type="password" value={reviewKey} onChange={event => setReviewKey(event.target.value)} placeholder={stored?.approvalReview?.apiKeySet ? 'Saved — leave empty to keep it' : 'Separate credential or environment variable'} autoComplete="off" /></label>
                </div>}
              </SettingsCard>
              <SettingsCard title="Default approvals" labelFor="settings-review-default" description="Auto review keeps your selected permissions; uncertain or unavailable reviews come back to you.">
                <select id="settings-review-default" value={reviewDefault} onChange={event => { if (event.target.value === 'manual' || event.target.value === 'auto') setReviewDefault(event.target.value) }}>
                  <option value="manual">Ask me</option>
                  <option value="auto">Auto review</option>
                </select>
                <p className="field-help">Applies to Project threads by default; sessions can choose their own approval mode.</p>
              </SettingsCard>
            </>)}

            {hostSettings && panel('tools', <>
              <SettingsCard title="Shell" labelFor="settings-shell" description="Used by the shell and background-process tools. The agent is told which syntax to write.">
                <select id="settings-shell" aria-label="Shell" value={shell} onChange={event => setShell(event.target.value)}>
                  <option value="">Automatic{config?.shell?.active && !stored?.shell ? ` · ${config.shell.active}` : ''}</option>
                  {config?.shell?.available.map(option => <option key={option.path} value={option.path}>{option.label} · {option.path}</option>)}
                  {shell && !config?.shell?.available.some(option => option.path === shell) && <option value={shell}>{shell}</option>}
                </select>
                <p className="field-help">Git Bash cannot run inside the Windows sandbox; choose it only with full access.</p>
              </SettingsCard>
              <SettingsCard title="CodeMode" labelFor="settings-codemode" description="When enabled, the model sees only run_code and calls existing tools from code. When disabled, it uses native tools directly. Takes effect on the next run.">
                <select id="settings-codemode" aria-label="CodeMode" value={codeMode ? 'enabled' : 'disabled'} onChange={event => setCodeMode(event.target.value === 'enabled')}>
                  <option value="disabled">Off · native tools</option>
                  <option value="enabled">On · run_code only</option>
                </select>
              </SettingsCard>
              <SettingsCard title="Computer use" labelFor="settings-computer-use" description="Experimental. Uses cua-driver, which must be installed; screenshots of the windows it works in go to the model. Takes effect from the next run.">
                <select id="settings-computer-use" aria-label="Computer use" value={computerUse ? 'enabled' : 'disabled'} onChange={event => setComputerUse(event.target.value === 'enabled')}>
                  <option value="disabled">Off</option>
                  <option value="enabled">On · the agent can see and use your apps</option>
                </select>
                {computerUse && <>
                  <label className="field">
                    <span className="field-label">Computer use approvals</span>
                    <select aria-label="Computer use approvals" value={computerApproval} onChange={event => setComputerApproval(event.target.value === 'per-app' ? 'per-app' : 'auto')}>
                      <option value="auto">Don't ask · only steps the agent flags as risky</option>
                      <option value="per-app">Ask once per app in each session</option>
                    </select>
                    <span className="field-help">Either way, the agent asks you first before a step it judges could do damage or touch your security, such as deleting, sending, paying or changing a password.</span>
                  </label>
                  <label className="field">
                    <span className="field-label">App limits</span>
                    <textarea aria-label="App limits" rows={3} value={computerApps} onChange={event => setComputerApps(event.target.value)} spellCheck={false} placeholder="Notepad: look&#10;Chrome: click" />
                    <span className="field-help">One app per line. look: screenshots and reading only. click: click, scroll and menus, no typing. full: everything. Apps not listed are full.</span>
                  </label>
                </>}
              </SettingsCard>
              <SettingsCard title="File write guard" labelFor="settings-fs-guard" description="Experimental. Compares existing files against the version read in this session before overwriting: warn writes with a notice, enforce rejects and asks to re-read.">
                <select id="settings-fs-guard" aria-label="File write guard" value={fsGuard} onChange={event => { const next = event.target.value; if (isFsGuardMode(next)) setFsGuard(next) }}>
                  <option value="off">off · do not track read versions</option>
                  <option value="warn">warn · overwrite changed files with a notice</option>
                  <option value="enforce">enforce · reject unread or changed files</option>
                </select>
                <p className="field-help">New files are unaffected, and exact edits (edit_file) always verify matches. Defaults to warn.</p>
              </SettingsCard>
              {config?.network && (
                <SettingsCard title="Agent web requests" description="The proxy and trusted hosts for the agent's own web tools, skill installs and the commands Command network lets out.">
                  <label className="field">
                    <span className="field-label">Network proxy</span>
                    <input aria-label="Network proxy" value={proxy} onChange={event => setProxy(event.target.value)} spellCheck={false}
                      placeholder={config.network.environmentProxy ? `From the environment · ${config.network.environmentProxy}` : 'None · direct, or the system proxy in the desktop app'} />
                    <span className="field-help">Such as http://127.0.0.1:7890. Leave empty to use HTTPS_PROXY from the environment.</span>
                  </label>
                  <label className="field">
                    <span className="field-label">Allowed hosts</span>
                    <textarea aria-label="Allowed hosts" rows={3} value={allowedHosts} onChange={event => setAllowedHosts(event.target.value)} spellCheck={false} placeholder="docs.example.com&#10;*.example.org" />
                    <span className="field-help">Requests to private or reserved addresses are blocked. Hosts listed here are trusted whatever their DNS answers, which a proxy in fake-IP mode (198.18.x.x) needs. Trusted already: {config.network.defaultAllowedHosts.join(', ')}.</span>
                  </label>
                </SettingsCard>
              )}
              {config?.sandbox && (
                <SettingsCard title="Command network" description={COMMAND_NETWORK_HINTS[commandNetwork]}>
                  <ChoiceField
                    id="command-network"
                    label="Command network"
                    hideLabel
                    value={commandNetwork}
                    onChange={setCommandNetwork}
                    options={[['open', 'Open'], ['allowlist', 'Listed domains only'], ['off', 'Off']]}
                  />
                  {commandNetwork === 'allowlist' && <>
                    <div className="form-grid">
                      <label className="field">
                        <span className="field-label">Allowed domains</span>
                        <textarea aria-label="Allowed domains for commands" rows={4} value={commandAllowed} onChange={event => setCommandAllowed(event.target.value)} spellCheck={false} placeholder="github.com&#10;*.github.com&#10;registry.npmjs.org:443" />
                      </label>
                      <label className="field">
                        <span className="field-label">Blocked domains</span>
                        <textarea aria-label="Blocked domains for commands" rows={4} value={commandDenied} onChange={event => setCommandDenied(event.target.value)} spellCheck={false} placeholder="gist.github.com" />
                      </label>
                    </div>
                    <p className="field-help">One per line. *.example.com matches subdomains only, so list example.com too if you need it. Add :443 to allow one port. Blocked wins over allowed. Allowed traffic leaves through the network proxy above.</p>
                  </>}
                  {commandNetwork !== 'open' && networkSupport && (networkSupport.filtering
                    ? <p className="field-help">Enforced on this machine by {runnerName(networkSupport.runner)}.</p>
                    : <div className="notice notice-warn" role="status">This machine cannot enforce it{networkSupport.detail ? `: ${networkSupport.detail}` : ''}. Commands will refuse to run until that is fixed.</div>)}
                </SettingsCard>
              )}
            </>)}

            {panel('appearance', <>
              <SettingsCard title="Mode" description="Light, dark, or whatever this device is set to.">
                <ChoiceField
                  id="theme"
                  label="Mode"
                  hideLabel
                  value={theme}
                  disabled={!onThemeChange}
                  onChange={value => onThemeChange?.(value)}
                  options={[['light', 'Light'], ['dark', 'Dark'], ['system', 'System']]}
                />
              </SettingsCard>
              <SettingsCard title={<span id="settings-palette-label">Colour palette</span>} description="Every palette has a light and a dark version and keeps text readable on every surface.">
                <div className="palette-grid" role="radiogroup" aria-labelledby="settings-palette-label">
                  {PALETTES.map(palette => (
                    <button
                      key={palette.id}
                      type="button"
                      role="radio"
                      aria-checked={display.palette === palette.id}
                      className={`palette-card${display.palette === palette.id ? ' active' : ''}`}
                      disabled={!onDisplayChange}
                      onClick={() => onDisplayChange?.('palette', palette.id)}
                    >
                      <span className="palette-swatch" aria-hidden>
                        {(['light', 'dark'] as const).map(mode => (
                          <span key={mode} className="palette-swatch-half" data-palette={palette.id} data-theme={mode}>
                            <span className="palette-swatch-card">
                              <span className="palette-swatch-line strong" />
                              <span className="palette-swatch-line" />
                            </span>
                          </span>
                        ))}
                      </span>
                      <span className="palette-name">{palette.label}</span>
                      <span className="palette-description">{palette.description}</span>
                    </button>
                  ))}
                </div>
              </SettingsCard>
              <SettingsCard title="Density" description="Compact fits more rows and controls on screen; comfortable gives them more room.">
                <ChoiceField id="density" label="Density" hideLabel value={display.density} disabled={!onDisplayChange} onChange={value => onDisplayChange?.('density', value)} options={[['compact', 'Compact'], ['comfortable', 'Comfortable']]} />
              </SettingsCard>
              <SettingsCard title="Text size" description="Scales every size in the type ramp together.">
                <ChoiceField id="text-size" label="Text size" hideLabel value={display.textSize} disabled={!onDisplayChange} onChange={value => onDisplayChange?.('textSize', value)} options={[['small', 'Small'], ['default', 'Default'], ['large', 'Large']]} />
                <p className="settings-preview">The quick brown fox reads the whole diff before it jumps.</p>
              </SettingsCard>
              <SettingsCard title="Conversation width" description="Wider columns show more of long tables, diffs and tool output without scrolling.">
                <ChoiceField id="reading-width" label="Conversation width" hideLabel value={display.readingWidth} disabled={!onDisplayChange} onChange={value => onDisplayChange?.('readingWidth', value)} options={[['narrow', 'Narrow'], ['standard', 'Standard'], ['wide', 'Wide'], ['full', 'Full width']]} />
              </SettingsCard>
              <SettingsCard title="Glass" description="Blurs what is behind a surface: on menus and dialogs only, everywhere, or a solid app.">
                <ChoiceField id="glass" label="Glass" hideLabel value={display.glass} disabled={!onDisplayChange} onChange={value => onDisplayChange?.('glass', value)} options={[['floating', 'Floating only'], ['full', 'Everywhere'], ['off', 'Off']]} />
              </SettingsCard>
              <SettingsCard title="Snow" description="Light snow falls over the chat and settles on it. In season means mid-December to early January. It stays off when your system asks for reduced motion.">
                <ChoiceField id="snow" label="Snow" hideLabel value={display.snow} disabled={!onDisplayChange} onChange={value => onDisplayChange?.('snow', value)} options={[['season', 'In season'], ['on', 'Always'], ['off', 'Off']]} />
              </SettingsCard>
            </>)}

            {panel('about', <>
              <SettingsCard title="Updates" description={updates ? 'This app checks for new versions and installs them when you say so.' : 'This is the Web interface. The desktop app updates itself.'}>
                {updates
                  ? <UpdateSettings updates={updates} />
                  : <p className="field-help">Update the CLI with <code>npm install -g tnega</code>.</p>}
              </SettingsCard>
              <SettingsCard title="Config file" description="Where these settings are stored on the host.">
                <code className="settings-path" title={stored?.path}>{stored?.path ?? '~/.tnega/config.json'}</code>
              </SettingsCard>
            </>)}
          </div>
          {hostSettings && (
            <footer className={`settings-footer${dirty || error ? ' is-dirty' : ''}`}>
              {error
                ? <span className="form-error" role="alert">{error}</span>
                : <span className="settings-footer-note">{dirty ? 'You have unsaved changes.' : 'Models, approvals and tools save together.'}</span>}
              <button type="button" className="button ghost" onClick={() => void close()}>Cancel</button>
              <button type="button" className={`button ${dirty ? 'primary' : 'secondary'}`} onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
            </footer>
          )}
        </div>
      </div>
    </Dialog>
  )
}

const COMMAND_NETWORK_HINTS: Record<CommandNetworkMode, string> = {
  open: 'Commands the agent runs (shell, scripts, package installs) can reach any address.',
  allowlist: 'Commands can reach only the domains listed below, through a filtering proxy. Anything else is refused and the command is told which host was blocked.',
  off: 'Commands get no network at all. Local files and the workspace still work.',
}

const RUNNER_NAMES: Record<string, string> = {
  bwrap: 'bubblewrap',
  seatbelt: 'macOS Seatbelt',
  'windows-mxc': 'Windows MXC',
}

function runnerName(runner: string | undefined): string {
  return runner ? RUNNER_NAMES[runner] ?? runner : 'the sandbox'
}

function domainLines(text: string): string[] {
  return text.split(/[\s,]+/).map(entry => entry.trim()).filter(Boolean)
}

/** Asks once, and only when needed, whether this machine can filter command network: the check starts processes. */
function useNetworkSupport(wanted: boolean): SandboxNetworkSupport | undefined {
  const [support, setSupport] = useState<SandboxNetworkSupport>()
  useEffect(() => {
    if (!wanted || support) return
    const controller = new AbortController()
    api.sandboxNetwork(controller.signal).then(setSupport, () => undefined)
    return () => controller.abort()
  }, [wanted, support])
  return support
}

