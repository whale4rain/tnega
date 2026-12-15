import { describe, expect, it } from 'vitest'

import type { EffectiveLlmConfig } from '@tnega/config'

import { browserWorkerRoute } from '../src/support.js'

const PRO: EffectiveLlmConfig = {
  apiKeySet: true,
  modelId: 'deepseek-v4-pro',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-v4-pro',
  vision: false,
  contextWindow: 2_000_000,
}

describe('browser worker route', () => {
  it('runs on Flash with Flash\'s own window and vision on DeepSeek\'s OpenAI route', () => {
    const route = browserWorkerRoute(PRO)
    expect(route.model).toBe('deepseek-v4-flash')
    expect(route.contextWindow).toBe(1_000_000)
    expect(route.vision).toBe(true)
    expect(route.baseUrl).toBe(PRO.baseUrl)
  })

  it('keeps the run\'s own route elsewhere, and on DeepSeek\'s Anthropic route', () => {
    expect(browserWorkerRoute({ ...PRO, baseUrl: 'https://api.example.com' })).toEqual({ ...PRO, baseUrl: 'https://api.example.com' })
    expect(browserWorkerRoute({ ...PRO, baseUrl: 'https://api.deepseek.com/anthropic', protocol: 'anthropic' }).model).toBe('deepseek-v4-pro')
  })
})
