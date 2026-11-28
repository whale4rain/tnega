import { Briefcase, Code2, MessageSquare, ShieldAlert, ShieldCheck, ShieldHalf, SlidersHorizontal, Sparkles, Target, ListChecks, Zap } from 'lucide-react'
import { memo, useState, type ReactNode } from 'react'
import type { CommandSpec } from '../lib/completion'
import type { AgentType, ApprovalMode, ConfigSnapshot, ImageAttachment, ModelOption, Permission, SessionEffort, SessionMode } from '../lib/types'
import { Choice, type ChoiceOption } from './Menu'
import { Dialog } from './Dialog'
import { PenMark } from './PenMark'
import { PromptBox, type ArgumentSuggestion } from './PromptBox'
import { EffortChoice, ModelPicker } from './ModelPicker'
export { modelOptions } from './ModelPicker'

export { PromptBox }

export interface RunSettings {
  agentType: AgentType
  mode: SessionMode
  permission: Permission
  approvalMode?: ApprovalMode
  model?: string | undefined
  reasoningEffort: SessionEffort
}

export const AGENT_OPTIONS: ReadonlyArray<ChoiceOption<AgentType>> = [
  { value: 'coding', label: 'Coding', description: 'Workspace-aware engineer with skills, plans and slash commands', icon: <Code2 size={14} /> },
  { value: 'work', label: 'Work', description: 'Turns your files into spreadsheets, documents and slide decks', icon: <Briefcase size={14} /> },
  { value: 'general', label: 'General', description: 'A plain assistant with the standard tool set', icon: <MessageSquare size={14} /> },
]

export const MODE_OPTIONS: ReadonlyArray<ChoiceOption<SessionMode>> = [
  { value: 'auto', label: 'Auto', description: 'Work on the request directly', icon: <Zap size={14} /> },
  { value: 'plan', label: 'Plan', description: 'Draft a step-by-step plan first', icon: <ListChecks size={14} /> },
  { value: 'goal', label: 'Goal', description: 'Keep going across rounds until the goal is met', icon: <Target size={14} /> },
]

export const PERMISSION_OPTIONS: ReadonlyArray<ChoiceOption<Permission>> = [
  { value: 'read-only', label: 'Read only', description: 'Ask before any write, shell or private network access', icon: <ShieldCheck size={14} /> },
  { value: 'workspace-write', label: 'Workspace write', description: 'Edit files inside this workspace without asking', icon: <ShieldHalf size={14} /> },
  { value: 'bypass', label: 'Full access', description: 'No sandbox; can touch files outside the workspace', icon: <ShieldAlert size={14} />, tone: 'danger' },
]

export const APPROVAL_OPTIONS: ReadonlyArray<ChoiceOption<ApprovalMode>> = [
  { value: 'manual', label: 'Ask me', description: 'Review permission requests yourself', icon: <ShieldCheck size={14} /> },
  { value: 'auto', label: 'Auto review', description: 'Let the reviewer approve permitted actions; ask when uncertain', icon: <Sparkles size={14} /> },
]

const APPROVAL_SHORT: Record<ApprovalMode, string> = { manual: 'Asks you', auto: 'Auto review' }

export const EFFORT_LABEL: Record<SessionEffort, string> = { default: 'Default effort', low: 'Low effort', medium: 'Medium effort', high: 'High effort' }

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
  commands,
  completeArgument,
  searchFiles,
  attachFile,
  running,
  allowWhileRunning,
  locked,
  modelLocked = locked,
  disabledReason,
  onSubmit,
  onSteerSubmit,
  onStop,
  placeholder,
  autoFocusKey,
  resetKey,
}: {
  settings: RunSettings
  onSettingsChange: (patch: Partial<RunSettings>) => void
  models: ModelOption[]
  defaultModelId?: string | undefined
  config?: ConfigSnapshot | undefined
  onConfigChanged?: ((config: ConfigSnapshot) => void) | undefined
  commands: readonly CommandSpec[]
  completeArgument?: (command: string, query: string) => Promise<ArgumentSuggestion[]>
  searchFiles?: (query: string) => Promise<string[]>
  /** Save a dropped document into the workspace; see `PromptBox`. */
  attachFile?: ((file: File) => Promise<string>) | undefined
  running: boolean
  allowWhileRunning?: boolean
  /** The mode can't change while a run is active. */
  locked: boolean
  /**
   * The model and effort can: a change applies from the running turn's next
   * step. Defaults to `locked`.
   */
  modelLocked?: boolean
  disabledReason?: ReactNode
  onSubmit: (text: string, images: ImageAttachment[]) => Promise<boolean> | boolean
  /** While running, Ctrl/Cmd+Enter steers the agent with the message now. */
  onSteerSubmit?: ((text: string, images: ImageAttachment[]) => Promise<boolean> | boolean) | undefined
  onStop: () => void
  placeholder: string
  autoFocusKey?: string | undefined
  /** Clears an unsent draft when the conversation changes. */
  resetKey?: string | undefined
}) {
  const active = models.find(model => model.id === (settings.model || defaultModelId))
  return (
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
      autoFocusKey={autoFocusKey}
      resetKey={resetKey}
      stacked
      leading={
        <Choice
          label="Mode"
          value={settings.mode}
          options={MODE_OPTIONS}
          onChange={mode => onSettingsChange({ mode })}
          // The mode can't change mid-run; it stays in view so you can see which one runs.
          disabled={locked}
          plain
        />
      }
      toolbar={
        <>
          <ModelPicker
            plain
            align="end"
            model={settings.model}
            onChange={onSettingsChange}
            models={models}
            defaultModelId={defaultModelId}
            config={config}
            onConfigChanged={onConfigChanged}
            disabled={modelLocked}
          />
          <EffortChoice
            model={settings.model}
            value={settings.reasoningEffort}
            onChange={reasoningEffort => onSettingsChange({ reasoningEffort })}
            models={models}
            defaultModelId={defaultModelId}
            disabled={modelLocked}
          />
        </>
      }
    />
  )
})

/**
 * Session-level settings that rarely change during a conversation: who the agent is and
 * what it may do. They live in the conversation header, out of the composer's way.
 */
export function SessionControls({
  settings,
  onSettingsChange,
  locked,
  accessLocked = locked,
  sheet = false,
}: {
  settings: RunSettings
  onSettingsChange: (patch: Partial<RunSettings>) => void
  /** The agent can't change while a run is active. */
  locked: boolean
  /** Permissions and approvals can: they apply from the running turn's next step. Defaults to `locked`. */
  accessLocked?: boolean
  /** Narrow windows: one "Session settings" button that opens the three as a sheet. */
  sheet?: boolean
}) {
  const approval = settings.approvalMode ?? 'manual'
  const [open, setOpen] = useState(false)
  if (sheet) {
    const permission = PERMISSION_OPTIONS.find(option => option.value === settings.permission)
    return (
      <>
        <button
          type="button"
          className={`icon-button header-settings${permission?.tone === 'danger' ? ' danger' : ''}`}
          aria-label={`Session settings: ${AGENT_OPTIONS.find(option => option.value === settings.agentType)?.label ?? ''}, ${permission?.label ?? ''}`}
          title="Agent, access and approvals"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          <SlidersHorizontal size={16} />
        </button>
        {open && (
          <Dialog title="Session settings" description="Who the agent is and what it may do here." onClose={() => setOpen(false)} className="session-settings-dialog" width={440}>
            <OptionList label="Agent" value={settings.agentType} options={AGENT_OPTIONS} disabled={locked} onChange={agentType => onSettingsChange({ agentType })} />
            <OptionList label="Access" value={settings.permission} options={PERMISSION_OPTIONS} disabled={accessLocked} onChange={permission => onSettingsChange({ permission })} />
            <OptionList label="Approvals" value={approval} options={APPROVAL_OPTIONS} disabled={accessLocked} onChange={approvalMode => onSettingsChange({ approvalMode })} />
          </Dialog>
        )}
      </>
    )
  }
  return (
    <div className="session-controls">
      <Choice
        label="Agent"
        value={settings.agentType}
        options={AGENT_OPTIONS}
        onChange={agentType => onSettingsChange({ agentType })}
        disabled={locked}
        side="bottom"
        align="end"
        plain
      />
      <Choice
        label="Access"
        value={settings.permission}
        options={PERMISSION_OPTIONS}
        onChange={permission => onSettingsChange({ permission })}
        disabled={accessLocked}
        side="bottom"
        align="end"
        plain
      />
      <Choice
        label="Approvals"
        value={approval}
        options={APPROVAL_OPTIONS.map(option => ({ ...option, short: APPROVAL_SHORT[option.value] }))}
        onChange={approvalMode => onSettingsChange({ approvalMode })}
        disabled={accessLocked}
        side="bottom"
        align="end"
        plain
      />
    </div>
  )
}

/**
 * One setting as a list of choices you can see all at once (controls.md, "Option list"): a
 * heading, then one row per option with the hand tick on the chosen one. Used where a popover
 * would stack on a sheet.
 */
export function OptionList<T extends string>({ label, value, options, onChange, disabled = false }: {
  label: string
  value: T
  options: ReadonlyArray<ChoiceOption<T>>
  onChange: (value: T) => void
  disabled?: boolean
}) {
  return (
    <section className="option-list" role="radiogroup" aria-label={label} aria-disabled={disabled || undefined}>
      <h3 className="option-list-label">{label}</h3>
      {options.map(option => {
        const chosen = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={chosen}
            disabled={disabled}
            className={`option-row${option.tone === 'danger' ? ' danger' : ''}`}
            onClick={() => { if (!chosen) onChange(option.value) }}
          >
            {option.icon && <span className="option-row-icon" aria-hidden>{option.icon}</span>}
            <span className="option-row-text">
              <span className="option-row-label">{option.label}</span>
              {option.description && <span className="option-row-desc">{option.description}</span>}
            </span>
            <span className="option-row-check" aria-hidden>{chosen && <PenMark kind="done" size={16} />}</span>
          </button>
        )
      })}
    </section>
  )
}
