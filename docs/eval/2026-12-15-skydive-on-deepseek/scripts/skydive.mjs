// Skydive's speed ideas on DeepSeek: one tool loop over tnega's real browser
// tools, streamed, with each step's timing, in these shapes:
//
//   ARM=poll   today's tools: an action returns what changed at once; to wait
//              the model calls browser_wait_for or looks again
//   ARM=event  the same tools plus browser_watch: wait for the page to change
//              on its own and get only the change (event-driven observation)
//   SPEAK=wait|early  the request arrives as speech at 2.5 words a second;
//              wait starts work when the user stops talking, early lets the
//              model look (navigate, find, read) while the user still talks
//
//   MODEL=deepseek-flash|deepseek-v4-pro   EFFORT=low|high|max (default low)
//   THINK=off turns reasoning off
//   TASKS=async|web|all   ONLY=<task id>
//
//   node skydive.b.mjs <label> <reps> <out.json>
import fs from 'node:fs'
import { Context } from '@tnega/core'
import { tools } from '@tnega/tools'
import { browserPlaywright } from '@tnega/browser-playwright'
import { toolBrowser } from '@tnega/tool-browser'
import { startAsyncApp, ASYNC_TASKS } from './asyncapp.mjs'

/** Off-peak USD per million tokens: cache hit, cache miss, output (api-docs.deepseek.com, 2026-12-14). */
const PRICES = { 'deepseek-flash': [0.003, 0.15, 0.6], 'deepseek-v4-pro': [0.022, 0.66, 1.98] }
const MODEL = process.env.MODEL ?? 'deepseek-flash'
const THINK = process.env.THINK !== 'off'
const EFFORT = process.env.EFFORT ?? 'low'
const ARM = process.env.ARM ?? 'poll'
const SPEAK = process.env.SPEAK
const WORDS_PER_SECOND = 2.5

const WEB_TASKS = [
  { id: 'wiki-cb', prompt: () => 'Start at https://en.wikipedia.org/wiki/Main_Page, search for the cumulonimbus cloud article with the site search, and report the cloud\'s abbreviation given in the article\'s infobox.', check: a => /\bCb\b/.test(a) },
  { id: 'py-join', prompt: () => 'Open https://docs.python.org/3/library/os.path.html and find what os.path.join does when one of the components is an absolute path. Quote the docs\' sentence.', check: a => /(thrown away|discard|reset|ignored)/i.test(a) },
  { id: 'mdn-details', prompt: () => 'Start at https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements, open the page for the <details> element from that list, and report which boolean attribute makes its contents visible.', check: a => /\bopen\b/.test(a) },
]
const TASKS = { async: ASYNC_TASKS, web: WEB_TASKS, all: [...ASYNC_TASKS, ...WEB_TASKS] }[process.env.TASKS ?? 'async']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** One streamed call; returns the message, usage and when each part arrived (ms from the call). */
async function chat(messages, toolDefs) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const t0 = Date.now()
    try {
      const response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer proxy' },
        body: JSON.stringify({ model: MODEL, messages, tools: toolDefs, temperature: 0, stream: true, stream_options: { include_usage: true }, ...(THINK ? { reasoning_effort: EFFORT } : { thinking: { type: 'disabled' } }) }),
      })
      if (!response.ok) throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`)
      const msg = { content: '', reasoning: '', calls: [] }
      const time = { first: null, answerStart: null, ready: [], end: null }
      let usage = null, buffer = ''
      const decoder = new TextDecoder()
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true })
        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1)
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (data === '[DONE]') continue
          const event = JSON.parse(data)
          if (event.usage) usage = event.usage
          const delta = event.choices?.[0]?.delta
          if (!delta) continue
          const now = Date.now() - t0
          if (time.first === null && (delta.reasoning_content || delta.content || delta.tool_calls)) time.first = now
          if (delta.reasoning_content) msg.reasoning += delta.reasoning_content
          if (delta.content) { msg.content += delta.content; time.answerStart ??= now }
          for (const part of delta.tool_calls ?? []) {
            time.answerStart ??= now
            const call = (msg.calls[part.index] ??= { id: '', name: '', args: '' })
            if (part.id) call.id = part.id
            if (part.function?.name) call.name += part.function.name
            if (part.function?.arguments) call.args += part.function.arguments
            // The moment a call's arguments are whole JSON is when a streaming
            // harness could start running it.
            if (time.ready[part.index] === undefined && call.args) { try { JSON.parse(call.args); time.ready[part.index] = now } catch {} }
          }
        }
      }
      time.end = Date.now() - t0
      if (!usage) throw new Error('no usage')
      return { msg, usage, time }
    } catch (error) {
      if (attempt === 4) throw error
    }
    await sleep(3000)
  }
}

const ANSWER = { name: 'answer', description: 'Give the final answer and stop.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }
const WATCH = {
  name: 'browser_watch',
  description: 'Wait for the page to change on its own, such as a job finishing, a reply arriving or results loading, and return only what changed. It returns as soon as something changes (a number ticking, like a progress percent, does not count) and holds still for a moment, or when text appears if you give text. Use it instead of waiting a fixed time or looking again and again.',
  parameters: { type: 'object', properties: { text: { type: 'string', description: 'Return when this text is on the page' }, timeout: { type: 'number', description: 'Most seconds to wait (default 30, at most 60)' } } },
}
const WAIT_FOR_USER = { name: 'wait_for_user', description: 'Do nothing until you hear more of the request.', parameters: { type: 'object', properties: {} } }
const LOOK_TOOLS = new Set(['browser_navigate', 'browser_snapshot', 'browser_find', 'browser_read', 'wait_for_user'])

/** The page's visible words as one string, for change detection. */
function flatText(nodes) {
  const out = []
  const walk = list => { for (const n of list) { if (typeof n === 'string') { out.push(n); continue } out.push(n.name ?? '', n.text ?? '', n.value ?? ''); walk(n.children) } }
  walk(nodes)
  return out.join('\u0001')
}

async function watch(browser, registry, input) {
  const t0 = Date.now()
  const limit = Math.min(60, Math.max(1, Number(input.timeout) || 30)) * 1000
  const shape = s => s.replace(/\d+/g, '#')
  const start = shape(flatText((await browser.tree()).nodes))
  let last = start, quietSince = null, changed = false
  while (Date.now() - t0 < limit) {
    await sleep(250)
    const raw = flatText((await browser.tree()).nodes)
    if (input.text && raw.toLowerCase().includes(String(input.text).toLowerCase())) { changed = true; break }
    const now = shape(raw)
    if (!input.text && now !== start) {
      if (now !== last) { last = now; quietSince = Date.now() } else if (Date.now() - quietSince >= 800) { changed = true; break }
    }
  }
  const view = await registry.execute('browser_wait_for', { time: 0 }, {})
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  return `${changed ? `Changed after ${secs} s.` : `No change in ${secs} s.`}\n${view.ok ? view.output : view.error?.message}`
}

async function run(task) {
  const app = await startAsyncApp()
  const ctx = new Context()
  await ctx.plugin(tools)
  const provider = await ctx.plugin(browserPlaywright, { launch: { headless: true } })
  await ctx.plugin(toolBrowser)
  const registry = ctx.get('tools'); const browser = ctx.get('browser')
  const fns = registry.list().filter(t => t.schema.name.startsWith('browser_') && t.schema.name !== 'browser_take_screenshot').map(t => t.schema)
  if (ARM === 'event') fns.push(WATCH)
  fns.push(ANSWER)
  const full = fns.map(f => ({ type: 'function', function: f }))
  const request = task.prompt(app.base, app.state)
  const system = 'You operate a web browser through tools to do what the user asks. Be efficient. Call answer when done.'
    + (SPEAK === 'early' ? ' The user speaks the request; you hear it a few words at a time. While they are still speaking you may only look (navigate, snapshot, find, read) at what is certainly needed, or call wait_for_user; act on the page only after they finish.' : '')
  const messages = [{ role: 'system', content: system }]
  const u = { hit: 0, miss: 0, out: 0, reasoningChars: 0, toolChars: 0, toolMs: 0, modelMs: 0, streamTail: 0, early: 0, blocked: 0 }
  const steps = []
  let answer = null
  const t0 = Date.now()
  const speechMs = SPEAK ? (request.split(/\s+/).length / WORDS_PER_SECOND) * 1000 : 0
  const heard = () => { const words = request.split(/\s+/); return words.slice(0, Math.floor(((Date.now() - t0) / 1000) * WORDS_PER_SECOND)).join(' ') }

  const step = async (defs, allowed) => {
    const { msg, usage, time } = await chat(messages, defs)
    u.hit += usage.prompt_cache_hit_tokens ?? 0; u.miss += usage.prompt_cache_miss_tokens ?? 0; u.out += usage.completion_tokens
    u.reasoningChars += msg.reasoning.length; u.modelMs += time.end
    const firstReady = time.ready.find(x => x !== undefined)
    if (firstReady !== undefined) u.streamTail += time.end - firstReady
    const calls = msg.calls.filter(c => c.name)
    messages.push({ role: 'assistant', content: msg.content, ...(msg.reasoning ? { reasoning_content: msg.reasoning } : {}), ...(calls.length ? { tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args } })) } : {}) })
    const row = { at: Date.now() - t0 - time.end, first: time.first, answerStart: time.answerStart, end: time.end, ready: time.ready, calls: calls.map(c => c.name), tools: [] }
    steps.push(row)
    for (const c of calls) {
      let a = {}; try { a = JSON.parse(c.args || '{}') } catch {}
      const s = Date.now(); let res
      if (c.name === 'answer') { answer = String(a.text); res = 'ok' }
      else if (allowed && !allowed.has(c.name)) { u.blocked++; res = 'The user is still speaking. Only look for now; act after they finish.' }
      else if (c.name === 'wait_for_user') res = 'ok'
      else if (c.name === 'browser_watch') res = await watch(browser, registry, a)
      else { const r = await registry.execute(c.name, a, {}); res = r.ok ? String(r.output) : `Error: ${r.error?.message}` }
      row.tools.push(Date.now() - s)
      u.toolMs += Date.now() - s; u.toolChars += res.length
      messages.push({ role: 'tool', tool_call_id: c.id, content: res })
    }
    return calls
  }

  try {
    if (SPEAK === 'early') {
      // Look while the user talks: one model step per new chunk of words.
      let sent = ''
      const lookDefs = [...fns.filter(f => LOOK_TOOLS.has(f.name)), WAIT_FOR_USER].map(f => ({ type: 'function', function: f }))
      while (Date.now() - t0 < speechMs) {
        const now = heard()
        if (now.split(/\s+/).length - sent.split(/\s+/).length < 4 || now === sent) { await sleep(200); continue }
        sent = now
        messages.push({ role: 'user', content: `[still speaking] ${now} …` })
        u.early++
        let calls = await step(lookDefs, LOOK_TOOLS)
        // Keep looking within this chunk until it waits, as long as speech goes on.
        while (calls.length && !calls.every(c => c.name === 'wait_for_user') && Date.now() - t0 < speechMs) { u.early++; calls = await step(lookDefs, LOOK_TOOLS) }
        // A tool call left unanswered is not possible here: step answers every call.
      }
      messages.push({ role: 'user', content: `[finished speaking] ${request}` })
    } else {
      if (SPEAK === 'wait') await sleep(speechMs)
      messages.push({ role: 'user', content: request })
    }
    const startWork = Date.now() - t0
    let count = 0
    while (count++ < 30 && answer === null) {
      const calls = await step(full)
      if (!calls.length) messages.push({ role: 'user', content: 'Use the tools; call answer when done.' })
    }
    const price = PRICES[MODEL]
    const cost = (u.hit * price[0] + u.miss * price[1] + u.out * price[2]) / 1e6
    const doneAt = Date.now() - t0
    return {
      task: task.id, label: process.argv[2], model: MODEL, think: THINK, effort: EFFORT, arm: ARM, speak: SPEAK ?? null,
      steps: steps.length, secs: +(doneAt / 1000).toFixed(1), afterSpeech: +((doneAt - speechMs) / 1000).toFixed(1), speechSecs: +(speechMs / 1000).toFixed(1), startWork,
      ...u, costUsd: +cost.toFixed(6), ok: !!(answer && task.check(answer, app.state)), answer: answer?.slice(0, 120), timeline: steps,
    }
  } finally { await provider.dispose(); app.server.close() }
}

const [, , label, reps = '1', out] = process.argv
const results = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : []
for (let r = 0; r < Number(reps); r++) for (const task of TASKS.filter(t => !process.env.ONLY || t.id === process.env.ONLY)) {
  try { const x = await run(task); const { timeline, ...brief } = x; console.log(JSON.stringify(brief)); results.push(x) } catch (e) { console.log(task.id, 'ERR', String(e?.stack ?? e).slice(0, 400)) }
  fs.writeFileSync(out, JSON.stringify(results, null, 1))
}
