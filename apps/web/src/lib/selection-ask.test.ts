import { describe, expect, it } from 'vitest'
import { actionForKey, askable, canAsk, keyFor, quoteContext } from './selection-ask'

describe('asking about a selection', () => {
  it('makes a short chip label and quotes every line for the model', () => {
    const context = quoteContext('Release a tnega preview: the new interface,\nArtifacts, voice and more that landed after v0.5.8')
    expect(context.label).toBe('“Release a tnega preview: the new in…”')
    expect(context.text).toBe('About this part of your reply:\n> Release a tnega preview: the new interface,\n> Artifacts, voice and more that landed after v0.5.8')
  })

  it('sends with Enter by default and does the other action with Ctrl+Enter', () => {
    expect(actionForKey('add', false)).toBe('add')
    expect(actionForKey('add', true)).toBe('send')
    expect(actionForKey('send', false)).toBe('send')
    expect(actionForKey('send', true)).toBe('add')
    expect(keyFor('send', 'add', false)).toBe('Ctrl+Enter')
    expect(keyFor('send', 'add', true)).toBe('⌘+Enter')
    expect(keyFor('add', 'add', false)).toBe('Enter')
  })

  it('needs a question to send, but can add the quote alone', () => {
    expect(canAsk('add', '')).toBe(true)
    expect(canAsk('send', '  ')).toBe(false)
    expect(canAsk('send', 'why?')).toBe(true)
    expect(askable(' a ')).toBe(false)
    expect(askable('ok')).toBe(true)
  })
})
