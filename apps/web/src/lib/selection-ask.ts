import type { ComposerContext } from './browser-live'

/**
 * Ask about a selection (docs/design/app.md, "Ask about a selection"): select words in a reply, ask
 * a question about them, and either add both to the message being written or send them now.
 */

export type AskAction = 'add' | 'send'

export const ASK_DEFAULT_KEY = 'tnega.selectionAsk.default'
export const ASK_ACTIONS: readonly AskAction[] = ['add', 'send']

export const ASK_LABELS: Record<AskAction, string> = { add: 'Add to message', send: 'Send now' }

/** Enter does the default; Ctrl+Enter (⌘+Enter on a Mac) does the other one. */
export function actionForKey(defaultAction: AskAction, withModifier: boolean): AskAction {
  if (!withModifier) return defaultAction
  return defaultAction === 'add' ? 'send' : 'add'
}

/** The key that does an action, as the menu shows it. */
export function keyFor(action: AskAction, defaultAction: AskAction, mac: boolean): string {
  return action === defaultAction ? 'Enter' : mac ? '⌘+Enter' : 'Ctrl+Enter'
}

const LABEL_LENGTH = 36

/** The quoted words as a context chip: a short label, and the whole quote for the model. */
export function quoteContext(selected: string): ComposerContext {
  const words = selected.replace(/\s+/g, ' ').trim()
  const short = words.length > LABEL_LENGTH ? `${words.slice(0, LABEL_LENGTH - 1).trimEnd()}…` : words
  const quote = selected.trim().split(/\r?\n/).map(line => `> ${line}`).join('\n')
  return { label: `“${short}”`, text: `About this part of your reply:\n${quote}` }
}

/** Whether a selection is worth asking about: some words, not a stray click. */
export function askable(selected: string): boolean {
  return selected.trim().length >= 2
}

/** A send needs a question; adding to the message can carry the quote alone. */
export function canAsk(action: AskAction, question: string): boolean {
  return action === 'add' || question.trim().length > 0
}
