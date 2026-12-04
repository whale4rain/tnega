import { describe, expect, it } from 'vitest'
import { deskSourcesFrom } from '../src/desk.js'

describe('TNEGA_DESK_SOURCES', () => {
  it('turns on the listed kinds, once each, and leaves GitHub implied', () => {
    expect(deskSourcesFrom(undefined)).toEqual([])
    expect(deskSourcesFrom(' Slack, feishu ,slack,github ')).toEqual(['slack', 'feishu'])
    expect(deskSourcesFrom('lark')).toEqual(['lark'])
  })

  it('refuses an unknown kind, and Feishu with Lark', () => {
    expect(() => deskSourcesFrom('slack,teams')).toThrow(/teams is not a Source kind/)
    expect(() => deskSourcesFrom('feishu,lark')).toThrow(/feishu or lark/)
  })
})
