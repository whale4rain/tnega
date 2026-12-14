import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

import type { ModelAttachment, ModelMessage } from '@tnega/session'

import {
  anthropicMessagesAdapter,
  createLlmAdapter,
  modelCapabilities,
  openaiCompatAdapter,
  prepareImages,
  supportsVision,
} from '../src/index.js'

type FetchMock = Mock<(...args: [unknown, RequestInit]) => Promise<Response>>

const PNG: ModelAttachment = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }
const JPEG: ModelAttachment = { type: 'image', mediaType: 'image/jpeg', data: '/9j/4AAQ' }

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function requestBody(fetchMock: FetchMock): { messages: Array<Record<string, unknown>> } {
  return JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)) as { messages: Array<Record<string, unknown>> }
}

const conversation: ModelMessage[] = [
  { role: 'user', content: 'what is on screen?', attachments: [PNG] },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'call_1', name: 'browser_screenshot', arguments: {} }],
  },
  { role: 'tool', content: 'captured 1280x800', name: 'browser_screenshot', tool_call_id: 'call_1', attachments: [JPEG] },
]

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('image capability', () => {
  it('assumes images work unless the model is known to be text-only, and honours an override', () => {
    expect(supportsVision('claude-sonnet-4-6')).toBe(true)
    expect(supportsVision('deepseek-flash')).toBe(true)
    expect(supportsVision('some-new-model')).toBe(true)
    expect(supportsVision('deepseek-reasoner')).toBe(false)
    expect(supportsVision('gpt-3.5-turbo')).toBe(false)
    expect(modelCapabilities('deepseek-flash', 'openai', undefined, false).vision).toBe(false)
  })

  it('offers DeepSeek V4 effort levels on its OpenAI-style route', () => {
    expect(modelCapabilities('deepseek-v4-flash').reasoningEfforts).toEqual(['low', 'high'])
    expect(modelCapabilities('deepseek-flash', 'openai').reasoningEfforts).toEqual(['low', 'high'])
    expect(modelCapabilities('deepseek-chat', 'openai').reasoningEfforts).toEqual([])
    expect(modelCapabilities('deepseek-v4-pro', 'openai', []).reasoningEfforts).toEqual([])
  })
})

describe('prepareImages', () => {
  it('keeps the newest images within budget and notes the dropped ones', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'first', attachments: [PNG, PNG] },
      { role: 'user', content: 'second', attachments: [JPEG] },
    ]
    const prepared = prepareImages(messages, { vision: true, maxImages: 2 })
    expect(prepared[1]!.attachments).toEqual([JPEG])
    expect(prepared[0]!.attachments).toEqual([PNG])
    expect(prepared[0]!.content).toBe('first\n[1 image omitted: older images are dropped to bound context]')
    // The caller's messages, which mirror the Session, are not mutated.
    expect(messages[0]!.attachments).toHaveLength(2)
  })

  it('keeps fewer tool images when asked, without dropping the images a person sent', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'look at these', attachments: [JPEG, JPEG] },
      { role: 'tool', content: 'shot 1', tool_call_id: 'a', attachments: [PNG] },
      { role: 'tool', content: 'shot 2', tool_call_id: 'b', attachments: [PNG] },
      { role: 'tool', content: 'shot 3', tool_call_id: 'c', attachments: [PNG] },
    ]
    const prepared = prepareImages(messages, { vision: true, maxImages: 8, maxToolImages: 2 })
    expect(prepared[0]!.attachments).toEqual([JPEG, JPEG])
    expect(prepared[1]!.attachments).toBeUndefined()
    expect(prepared[1]!.content).toBe('shot 1\n[1 image omitted: older tool images are dropped to bound context]')
    expect(prepared[2]!.attachments).toEqual([PNG])
    expect(prepared[3]!.attachments).toEqual([PNG])
  })

  it('replaces every image with a note for a text-only model', () => {
    const prepared = prepareImages([{ role: 'user', content: '', attachments: [PNG] }], { vision: false })
    expect(prepared[0]).toEqual({ role: 'user', content: '[1 image omitted: this model does not accept images]' })
  })
})

describe('openaiCompatAdapter images', () => {
  it('sends user images as content parts and tool images as a following user message', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      choices: [{ message: { content: 'a login form' }, finish_reason: 'stop' }],
    })) as FetchMock
    vi.stubGlobal('fetch', fetchMock)

    await openaiCompatAdapter({ apiKey: 'k', model: 'gpt-4o', filesApi: 'off' }).complete(conversation, [], {})

    const { messages } = requestBody(fetchMock)
    expect(messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'what is on screen?' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.data}` } },
      ],
    })
    expect(messages[2]).toMatchObject({ role: 'tool', content: 'captured 1280x800', tool_call_id: 'call_1' })
    expect(messages[3]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Images returned by the tool calls above:' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG.data}` } },
      ],
    })
  })

  it('sends plain text to a model configured as text-only', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    })) as FetchMock
    vi.stubGlobal('fetch', fetchMock)

    await openaiCompatAdapter({ apiKey: 'k', model: 'deepseek-flash', vision: false, filesApi: 'off' }).complete(conversation, [], {})

    const { messages } = requestBody(fetchMock)
    expect(messages).toHaveLength(3)
    expect(messages[0]!.content).toBe('what is on screen?\n[1 image omitted: this model does not accept images]')
    expect(messages[2]!.content).toBe('captured 1280x800\n[1 image omitted: this model does not accept images]')
  })
})

describe('anthropicMessagesAdapter images', () => {
  it('sends base64 image blocks in user turns and inside tool results', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      id: 'msg_1',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
    })) as FetchMock
    vi.stubGlobal('fetch', fetchMock)

    await anthropicMessagesAdapter({ apiKey: 'k', model: 'claude-sonnet-4-6', filesApi: 'off' }).complete(conversation, [], {})

    const { messages } = requestBody(fetchMock)
    expect(messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.data } },
        { type: 'text', text: 'what is on screen?' },
      ],
    })
    expect(messages[2]).toEqual({
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'call_1',
        content: [
          { type: 'text', text: 'captured 1280x800' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG.data } },
        ],
      }],
    })
  })
})

describe('image fallback', () => {
  it('retries once without images when the provider rejects them, then stays text-only', async () => {
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = []
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { messages: Array<Record<string, unknown>> }
      bodies.push(body)
      if (JSON.stringify(body).includes('image_url')) {
        return new Response(JSON.stringify({ error: { message: 'This model does not support image input' } }), { status: 400 })
      }
      return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    }) as FetchMock
    vi.stubGlobal('fetch', fetchMock)
    const adapter = createLlmAdapter({ apiKey: 'k', model: 'new-model', protocol: 'openai', maxRetries: 0, filesApi: 'off' })

    expect((await adapter.complete(conversation, [], {})).content).toBe('ok')
    expect(bodies).toHaveLength(2)
    expect(String(bodies[1]!.messages[0]!.content)).toContain('image omitted')

    await adapter.complete(conversation, [], {})
    expect(bodies).toHaveLength(3)
  })

  it('leaves other failures alone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })))
    const adapter = createLlmAdapter({ apiKey: 'k', model: 'new-model', protocol: 'openai', maxRetries: 0, filesApi: 'off' })
    await expect(adapter.complete(conversation, [], {})).rejects.toThrow()
  })

  it('does not take vision away because one image was refused', async () => {
    // The provider's own wording for an upload it cannot decode; the model
    // itself reads images fine, so this must surface instead of going text-only.
    const detail = '.messages[0].image[0]: You have uploaded an unsupported image. Please make sure your image is valid and has one of the following formats: webp, png, jpeg, and gif.'
    const bodies: string[] = []
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      bodies.push(String(init.body))
      return new Response(JSON.stringify({ error: { message: detail } }), { status: 400 })
    }) as FetchMock
    vi.stubGlobal('fetch', fetchMock)
    const adapter = createLlmAdapter({ apiKey: 'k', model: 'new-model', protocol: 'openai', maxRetries: 0, filesApi: 'off' })

    // The provider's wording travels in the error's detail, not its message.
    await expect(adapter.complete(conversation, [], {})).rejects.toMatchObject({
      status: 400,
      detail: expect.stringContaining('unsupported image') as unknown as string,
    })
    // One attempt, still carrying the image: no silent downgrade.
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toContain('image_url')
  })

  it('treats an oversized or unowned image as a problem with that image', async () => {
    for (const detail of [
      'image dimensions exceed the maximum allowed size for this model',
      '.messages: the following file_ids do not exist or are not created under your account: file-api-1234',
    ]) {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { message: detail } }), { status: 400 })) as FetchMock
      vi.stubGlobal('fetch', fetchMock)
      const adapter = createLlmAdapter({ apiKey: 'k', model: 'new-model', protocol: 'openai', maxRetries: 0, filesApi: 'off' })
      await expect(adapter.complete(conversation, [], {})).rejects.toThrow()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  })

  it('tries again with a different image once the route refused the last one', async () => {
    const bodies: string[] = []
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = String(init.body)
      bodies.push(body)
      if (body.includes('image_url')) {
        return new Response(JSON.stringify({ error: { message: 'This model does not support image input' } }), { status: 400 })
      }
      return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    }) as FetchMock
    vi.stubGlobal('fetch', fetchMock)
    const adapter = createLlmAdapter({ apiKey: 'k', model: 'new-model', protocol: 'openai', maxRetries: 0, filesApi: 'off' })

    // Refused, then answered without images.
    expect((await adapter.complete(conversation, [], {})).content).toBe('ok')
    expect(bodies).toHaveLength(2)

    // The same images do not pay for that lesson twice.
    await adapter.complete(conversation, [], {})
    expect(bodies).toHaveLength(3)

    // A different image gets its own attempt, which is what lets a route that
    // merely refused one upload recover.
    await adapter.complete([{ role: 'user', content: 'another', attachments: [JPEG] }], [], {})
    expect(bodies).toHaveLength(5)
    expect(bodies[4]).not.toContain('image_url')
  })
})

describe('an image without bytes', () => {
  // A Session opened on its bare file keeps only the blob hash of each image.
  const stored: ModelAttachment = { type: 'image', mediaType: 'image/png', data: '', blob: 'a'.repeat(64) }
  const messages: ModelMessage[] = [{ role: 'user', content: 'look', attachments: [stored] }]

  it('fails the request instead of sending an empty image', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({}))
    vi.stubGlobal('fetch', fetchMock)
    await expect(anthropicMessagesAdapter({ apiKey: 'k', model: 'claude-sonnet-4-6', filesApi: 'off' }).complete(messages, [], {}))
      .rejects.toThrow('has no bytes')
    await expect(openaiCompatAdapter({ apiKey: 'k', model: 'gpt-4o', filesApi: 'off' }).complete(messages, [], {}))
      .rejects.toThrow('has no bytes')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
