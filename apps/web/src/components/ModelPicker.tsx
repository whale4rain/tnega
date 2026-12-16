import { useEffect, useState } from 'react'
import type { ConfigSnapshot, ModelOption, SessionEffort } from '../lib/types'
import { SectionChoice, choiceSection, type ChoiceOption, type ChoiceSection } from './Menu'
import { ModelManager } from './ModelManager'

export function modelOptions(models: ModelOption[], defaultModelId: string | undefined): Array<ChoiceOption<string>> {
  return [
    { value: '', label: 'Default model', description: defaultModelId
      ? `Currently ${models.find(model => model.id === defaultModelId)?.name || defaultModelId}` : 'Use the configured default' },
    // One grey line each (app.md, "Composer"): what sets the model apart, or what it is missing.
    ...models.map(model => ({ value: model.id, label: model.name || model.id,
      description: !model.apiKeySet ? 'No API key' : model.contextWindow ? `${Math.round(model.contextWindow / 1000)}k context` : model.protocol })),
  ]
}

/** Thinking, inside the model menu: the words are bare, "Auto" is the model's own default. */
const THINKING_WORD: Record<SessionEffort, string> = { default: 'Auto', low: 'Low', medium: 'Medium', high: 'High' }

/** The effort levels the chosen model offers, `default` first; empty when it has none. */
export function effortLevels(models: ModelOption[], model: string | undefined, defaultModelId: string | undefined): SessionEffort[] {
  const active = models.find(option => option.id === (model || defaultModelId))
  return active?.reasoningEfforts.length ? ['default', ...active.reasoningEfforts] : []
}

/**
 * Shared Session / Project model menu: the models and one way to manage them. In the composer it
 * also holds Thinking (app.md, "Composer"): the trigger reads "DeepSeek V4 · High".
 */
export function ModelPicker({ model, onChange, models, defaultModelId, config, onConfigChanged, canManage = true, disabled = false, label = 'Model', side = 'top', align = 'start', plain = false, thinking }: {
  model?: string | undefined
  onChange: (patch: { model?: string | undefined }) => void
  models: ModelOption[]
  defaultModelId?: string | undefined
  config?: ConfigSnapshot | undefined
  onConfigChanged?: ((config: ConfigSnapshot) => void) | undefined
  canManage?: boolean
  disabled?: boolean
  label?: string
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  /** The composer's model word: no icon, no chip. */
  plain?: boolean
  /** How long the model thinks, shown inside the menu when the model offers levels. */
  thinking?: { value: SessionEffort; onChange: (effort: SessionEffort) => void } | undefined
}) {
  const [adding, setAdding] = useState(false)
  const [local, setLocal] = useState<ConfigSnapshot>()
  useEffect(() => { setLocal(undefined) }, [config, models])
  const available = local?.models ?? models
  const options = modelOptions(available, local?.effective.modelId ?? defaultModelId)
  const current = options.find(option => option.value === (model ?? '')) ?? options[0]
  const select = (value: string) => onChange({ model: value || undefined })
  const levels = thinking ? effortLevels(available, model, local?.effective.modelId ?? defaultModelId) : []
  const effort = thinking && levels.includes(thinking.value) ? thinking.value : 'default'
  const thinkingSection: ChoiceSection | undefined = thinking && levels.length
    ? { ...choiceSection('thinking', 'Thinking', levels.map(level => ({ value: level, label: THINKING_WORD[level] })), effort, thinking.onChange), layout: 'segments' }
    : undefined
  const sections: ChoiceSection[] = thinking
    // The composer's menu: one plain list, then Thinking as a row of words.
    ? [choiceSection('models', '', options, model ?? '', select), ...(thinkingSection ? [thinkingSection] : [])]
    : [
        choiceSection('default', 'Model', options.slice(0, 1), model ?? '', select),
        ...(['provider', 'third-party'] as const).flatMap(source => {
          const choices = options.slice(1).filter(option => (available.find(entry => entry.id === option.value)?.source ?? 'third-party') === source)
          return choices.length ? [choiceSection(source, source === 'provider' ? 'Model providers' : 'Third-party', choices, model ?? '', select)] : []
        }),
      ]
  const name = model ? current?.label ?? model : available.find(entry => entry.id === (local?.effective.modelId ?? defaultModelId))?.name || (local?.effective.modelId ?? defaultModelId) || 'Default model'
  const summary = thinking ? (levels.length && effort !== 'default' ? `${name} · ${THINKING_WORD[effort]}` : name) : current?.label ?? 'Default model'
  return <>
    <SectionChoice label={label} summary={summary} sections={sections} disabled={disabled} side={side} align={align} plain={plain} {...(canManage ? { action: { label: thinking ? 'Manage models…' : 'Add model…', onSelect: () => setAdding(true) } } : {})} />
    {canManage && adding && <ModelManager config={local ?? config} onClose={() => setAdding(false)} onChanged={next => { setLocal(next); onConfigChanged?.(next) }} onAdded={id => onChange({ model: id })} />}
  </>
}
