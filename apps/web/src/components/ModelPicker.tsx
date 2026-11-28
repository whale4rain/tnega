import { Cpu, Gauge } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ConfigSnapshot, ModelOption, SessionEffort } from '../lib/types'
import { Choice, SectionChoice, choiceSection, type ChoiceOption, type ChoiceSection } from './Menu'
import { ModelManager } from './ModelManager'

export function modelOptions(models: ModelOption[], defaultModelId: string | undefined): Array<ChoiceOption<string>> {
  return [
    { value: '', label: 'Default model', description: defaultModelId ? `Currently ${defaultModelId}` : 'Use the configured default', icon: <Cpu size={14} /> },
    ...models.map(model => ({ value: model.id, label: model.name || model.id,
      description: `${model.protocol}${model.contextWindow ? ` · ${Math.round(model.contextWindow / 1000)}k context` : ''}${model.apiKeySet ? '' : ' · no API key'}`, icon: <Cpu size={14} /> })),
  ]
}

const EFFORT_OPTIONS: Record<SessionEffort, ChoiceOption<SessionEffort>> = {
  default: { value: 'default', label: 'Default effort', short: 'Effort', description: 'Whatever the model does by default' },
  low: { value: 'low', label: 'Low effort', description: 'Answer quickly with little reasoning' },
  medium: { value: 'medium', label: 'Medium effort', description: 'Balance speed and depth' },
  high: { value: 'high', label: 'High effort', description: 'Think longest before answering' },
}

/** The effort levels the chosen model offers, `default` first; empty when it has none. */
export function effortLevels(models: ModelOption[], model: string | undefined, defaultModelId: string | undefined): SessionEffort[] {
  const active = models.find(option => option.id === (model || defaultModelId))
  return active?.reasoningEfforts.length ? ['default', ...active.reasoningEfforts] : []
}

/**
 * Shared Session / Project model menu: the models, grouped by source, and one way to add
 * another. It picks a model and nothing else (controls.md, "one control, one purpose"): the
 * reasoning effort is its own word (`EffortChoice`) and the mode another (`Composer`).
 */
export function ModelPicker({ model, onChange, models, defaultModelId, config, onConfigChanged, disabled = false, label = 'Model', side = 'top', align = 'start', plain = false }: {
  model?: string | undefined
  onChange: (patch: { model?: string | undefined }) => void
  models: ModelOption[]
  defaultModelId?: string | undefined
  config?: ConfigSnapshot | undefined
  onConfigChanged?: ((config: ConfigSnapshot) => void) | undefined
  disabled?: boolean
  label?: string
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  /** The composer's model word: no icon, no chip. */
  plain?: boolean
}) {
  const [adding, setAdding] = useState(false)
  const [local, setLocal] = useState<ConfigSnapshot>()
  useEffect(() => { setLocal(undefined) }, [config, models])
  const available = local?.models ?? models
  const options = modelOptions(available, local?.effective.modelId ?? defaultModelId)
  const current = options.find(option => option.value === (model ?? '')) ?? options[0]
  const select = (value: string) => onChange({ model: value || undefined })
  const sections: ChoiceSection[] = [
    choiceSection('default', 'Model', options.slice(0, 1), model ?? '', select),
    ...(['provider', 'third-party'] as const).flatMap(source => {
      const choices = options.slice(1).filter(option => (available.find(entry => entry.id === option.value)?.source ?? 'third-party') === source)
      return choices.length ? [choiceSection(source, source === 'provider' ? 'Model providers' : 'Third-party', choices, model ?? '', select)] : []
    }),
  ]
  return <>
    <SectionChoice label={label} summary={current?.label ?? 'Default model'} icon={<Cpu size={14} />} sections={sections} disabled={disabled} side={side} align={align} plain={plain} action={{ label: 'Add model…', onSelect: () => setAdding(true) }} />
    {adding && <ModelManager config={local ?? config} onClose={() => setAdding(false)} onChanged={next => { setLocal(next); onConfigChanged?.(next) }} onAdded={id => onChange({ model: id })} />}
  </>
}

/**
 * How long the model thinks, as its own word beside the model ("High effort ⌄"). Only shown
 * when the chosen model has effort levels; at the default it reads just "Effort".
 */
export function EffortChoice({ model, value, onChange, models, defaultModelId, disabled = false, side = 'top', align = 'end' }: {
  model?: string | undefined
  value: SessionEffort
  onChange: (effort: SessionEffort) => void
  models: ModelOption[]
  defaultModelId?: string | undefined
  disabled?: boolean
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
}) {
  const levels = effortLevels(models, model, defaultModelId)
  if (!levels.length) return null
  const options = levels.map(level => EFFORT_OPTIONS[level])
  const current = levels.includes(value) ? value : 'default'
  return <Choice label="Reasoning effort" value={current} options={options} onChange={onChange} disabled={disabled} side={side} align={align} plain icon={<Gauge size={14} />} />
}
