import { AudioLines } from 'lucide-react'
import { memo, useCallback, useState, type ReactNode } from 'react'
import type { CommandSpec } from '../lib/completion'
import { useHost } from '../lib/host'
import type { AgentType, ApprovalMode, ConfigSnapshot, ImageAttachment, ModelOption, Permission, SessionEffort } from '../lib/types'
import { SectionChoice, choiceSection, type ChoiceOption } from './Menu'
import { PromptBox, type ArgumentSuggestion } from './PromptBox'
import { ModelPicker } from './ModelPicker'
import { VoiceInput } from './VoiceInput'
import { VoiceMode } from './VoiceMode'
export { modelOptions } from './ModelPicker'

export { PromptBox }

export interface RunSettings {
  agentType: AgentType
  permission: Permission
  approvalMode?: ApprovalMode
  model?: string | undefined
  reasoningEffort: SessionEffort
}

/**
 * What tnega may do, as one ladder of four bare words (app.md, "Composer"). Each word is a pair of
 * the session's sandbox permission and who answers its permission requests.
 */
export type Access = 'ask' | 'folder' | 'review' | 'full'

export const ACCESS_OPTIONS: ReadonlyArray<ChoiceOption<Access>> = [
  { value: 'ask', label: 'Ask first' },
  { value: 'folder', label: 'Edit in folder' },
  { value: 'review', label: 'Auto review' },
  { value: 'full', label: 'Full access', tone: 'danger' },
]

export function accessOf(settings: Pick<RunSettings, 'permission' | 'approvalMode'>): Access {
  if (settings.permission === 'bypass') return 'full'
  if (settings.permission === 'read-only') return 'ask'
  return settings.approvalMode === 'auto' ? 'review' : 'folder'
}

export function accessPatch(access: Access): Pick<RunSettings, 'permission' | 'approvalMode'> {
  switch (access) {
    case 'ask': return { permission: 'read-only', approvalMode: 'manual' }
    case 'folder': return { permission: 'workspace-write', approvalMode: 'manual' }
    case 'review': return { permission: 'workspace-write', approvalMode: 'auto' }
    case 'full': return { permission: 'bypass', approvalMode: 'manual' }
  }
}

/** The permissions menu at the right of the composer, before Send. */
export function AccessChoice({ settings, onChange, disabled = false, onOpenSettings }: {
  settings: Pick<RunSettings, 'permission' | 'approvalMode'>
  onChange: (patch: Pick<RunSettings, 'permission' | 'approvalMode'>) => void
  disabled?: boolean
  /** "Hosts and secrets…": the network and secret settings behind these words. */
  onOpenSettings?: (() => void) | undefined
}) {
  const value = accessOf(settings)
  const current = ACCESS_OPTIONS.find(option => option.value === value)
  return (
    <SectionChoice
      label="Permissions"
      summary={current?.label ?? ''}
      sections={[choiceSection('access', '', ACCESS_OPTIONS, value, access => onChange(accessPatch(access)))]}
      disabled={disabled}
      side="top"
      align="end"
      plain
      {...(onOpenSettings ? { action: { label: 'Hosts and secrets…', onSelect: onOpenSettings } } : {})}
    />
  )
}

/**
 * Session composer: the prompt box plus the per-session run settings.
 * Memoized: the conversation re-renders on every streamed frame, and the box
 * you type in should not re-render with it.
 */
export const Composer = memo(function Composer({
  settings,
  onSettingsChange,
  models,
  defaultModelId,
  config,
  onConfigChanged,
  canManageModels = true,
  commands,
  completeArgument,
  searchFiles,
  attachFile,
  running,
  allowWhileRunning,
  locked,
  modelLocked = locked,
  accessLocked = modelLocked,
  onOpenSettings,
  disabledReason,
  onSubmit,
  onSteerSubmit,
  onStop,
  placeholder,
  status,
  autoFocusKey,
  resetKey,
  workspace,
  sessionId,
}: {
  settings: RunSettings
  onSettingsChange: (patch: Partial<RunSettings>) => void
  models: ModelOption[]
  defaultModelId?: string | undefined
  config?: ConfigSnapshot | undefined
  onConfigChanged?: ((config: ConfigSnapshot) => void) | undefined
  canManageModels?: boolean
  commands: readonly CommandSpec[]
  completeArgument?: (command: string, query: string) => Promise<ArgumentSuggestion[]>
  searchFiles?: (query: string) => Promise<string[]>
  /** Save a dropped document into the workspace; see `PromptBox`. */
  attachFile?: ((file: File) => Promise<string>) | undefined
  running: boolean
  allowWhileRunning?: boolean
  /** Nothing changes while the session is being set up. */
  locked: boolean
  /**
   * The model and thinking can change mid-run: a change applies from the running turn's next
   * step. Defaults to `locked`.
   */
  modelLocked?: boolean
  /** Permissions apply from the next step too. Defaults to `modelLocked`. */
  accessLocked?: boolean
  onOpenSettings?: (() => void) | undefined
  disabledReason?: ReactNode
  onSubmit: (text: string, images: ImageAttachment[]) => Promise<boolean> | boolean
  /** While running, Ctrl/Cmd+Enter steers the agent with the message now. */
  onSteerSubmit?: ((text: string, images: ImageAttachment[]) => Promise<boolean> | boolean) | undefined
  onStop: () => void
  placeholder: string
  /** A run this view does not stream (running in the background), shown inside the box. */
  status?: string | undefined
  autoFocusKey?: string | undefined
  /** Clears an unsent draft when the conversation changes. */
  resetKey?: string | undefined
  /** The workspace whose host recognises dictation; without it there is no microphone. */
  workspace?: string | undefined
  /** The session voice mode talks about and hands work to; a new one starts with the first hand-off. */
  sessionId?: string | undefined
}) {
  const host = useHost()
  const dictation = Boolean(workspace) && host.features.speech === true
  const canTalk = dictation && host.features.voice === true
  const [talking, setTalking] = useState(false)
  const endTalk = useCallback(() => setTalking(false), [])
  const handOff = useCallback((task: string) => { void onSubmit(task, []) }, [onSubmit])
  const active = models.find(model => model.id === (settings.model || defaultModelId))
  return (
    <>
    {talking && workspace && <VoiceMode workspace={workspace} session={sessionId} running={running} onHandOff={handOff} onEnd={endTalk} />}
    <PromptBox
      acceptImages
      imageNotice={active && !active.vision
        ? `${active.name || active.id} can't see images; they will be described as omitted.`
        : undefined}
      commands={commands}
      completeArgument={completeArgument}
      searchFiles={searchFiles}
      attachFile={attachFile}
      running={running}
      allowWhileRunning={allowWhileRunning}
      disabledReason={disabledReason}
      onSubmit={onSubmit}
      onSteerSubmit={onSteerSubmit}
      onStop={onStop}
      placeholder={placeholder}
      status={status}
      autoFocusKey={autoFocusKey}
      resetKey={resetKey}
      {...(dictation && workspace ? { voice: (insert: (text: string) => void) => (
        <>
          <VoiceInput workspace={workspace} onText={insert} disabled={locked && !running} />
          {canTalk && !talking && (
            <button type="button" className="composer-attach voice-button" aria-label="Voice mode" title="Voice mode: talk with tnega" onClick={event => { event.stopPropagation(); setTalking(true) }}>
              <AudioLines size={17} strokeWidth={2} />
            </button>
          )}
        </>
      ) } : {})}
      stacked
      leading={
        <ModelPicker
          plain
          model={settings.model}
          onChange={onSettingsChange}
          models={models}
          defaultModelId={defaultModelId}
          config={config}
          onConfigChanged={onConfigChanged}
          canManage={canManageModels}
          disabled={modelLocked}
          thinking={{ value: settings.reasoningEffort, onChange: reasoningEffort => onSettingsChange({ reasoningEffort }) }}
        />
      }
      toolbar={<AccessChoice settings={settings} onChange={onSettingsChange} disabled={accessLocked} onOpenSettings={onOpenSettings} />}
    />
    </>
  )
})
