// Browser perception gate: the browser task suite with the real tnega browser
// tools on DeepSeek, in two shapes, one JSON line per run.
//
//   direct  the main model drives the browser tools itself
//   worker  the main model has one tool, browse, which hands the task to a
//           browser worker on deepseek-flash with BROWSER_WORKER_PROFILE
//
// See README.md beside this file for how to run it.
import fs from 'node:fs'
import { Context } from '@tnega/core'
import { tools } from '@tnega/tools'
import { browserPlaywright } from '@tnega/browser-playwright'
import { BROWSER_WORKER_PROFILE, toolBrowser } from '@tnega/tool-browser'
import { startShop, ORDERS } from './shop.mjs'

/** Off-peak USD per million tokens: cache hit, cache miss, output (api-docs.deepseek.com, 2026-12-14). */
const PRICES = {
  'deepseek-flash': [0.003, 0.15, 0.6],
  'deepseek-v4-pro': [0.022, 0.66, 1.98],
}
const WORKER_MODEL = 'deepseek-flash'
const MAIN_MODEL = process.env.MAIN_MODEL ?? 'deepseek-v4-pro'

const money = cents => `$${(cents / 100).toFixed(2)}`
const grace = ORDERS.find(order => order.customer === 'Grace Hopper')
const TASKS = [
  { id: 'shop-checkout', prompt: base => `On the shop at ${base}/ add 2 Blue Mug and 1 Desk Lamp to the cart, then check out as Ada Lovelace (ada@example.com) with Express shipping, accepting the terms. Report the order code.`,
    check: (a, s) => a.includes('ORD-4474-ADA') && s.lastOrder?.code === 'ORD-4474-ADA' },
  { id: 'shop-settings', prompt: base => `On ${base}/settings turn on "Weekly digest" (Notifications) and set the time zone to America/Halifax, change nothing else, and save. Report the confirmation message.`,
    check: (a, s) => s.lastSettings?.digest === true && s.lastSettings?.tz === 'America/Halifax' && s.lastSettings?.count === 2 },
  { id: 'shop-orders', prompt: base => `On ${base}/orders find the order placed by Grace Hopper (exact spelling) and report its order number and total.`,
    check: a => a.includes(String(grace.id)) && a.includes(money(grace.total)) },
  { id: 'wiki-cb', prompt: () => 'Start at https://en.wikipedia.org/wiki/Main_Page, search for the cumulonimbus cloud article with the site search, and report the cloud\'s abbreviation given in the article\'s infobox.', check: a => /\bCb\b/.test(a) },
  { id: 'py-join', prompt: () => 'Open https://docs.python.org/3/library/os.path.html and find what os.path.join does when one of the components is an absolute path. Quote the docs\' sentence.', check: a => /(thrown away|discard|reset|ignored)/i.test(a) },
  { id: 'mdn-details', prompt: () => 'Start at https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements, open the page for the <details> element from that list, and report which boolean attribute makes its contents visible.', check: a => /\bopen\b/.test(a) },
]

async function chat(model, messages, toolDefs) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.DEEPSEEK_API_KEY ?? 'proxy'}` },
        body: JSON.stringify({ model, messages, tools: toolDefs, temperature: 0 }),
      })
      const body = await response.json()
      if (body.choices) return body
    } catch {
      // Retried below.
    }
    await new Promise(resolve => setTimeout(resolve, 3000))
  }
  throw new Error('llm failed')
}

const ANSWER = { type: 'function', function: { name: 'answer', description: 'Give the final answer and stop.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } }

/** One tool loop until `answer`; usage is added to `bill[model]`. */
async function loop(model, system, prompt, toolDefs, call, bill, maxSteps = 30) {
  const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }]
  const usage = (bill[model] ??= { hit: 0, miss: 0, out: 0, steps: 0, toolChars: 0 })
  let answer = null
  for (let step = 0; step < maxSteps && answer === null; step++) {
    usage.steps++
    const body = await chat(model, messages, [...toolDefs, ANSWER])
    const message = body.choices[0].message
    usage.hit += body.usage.prompt_cache_hit_tokens ?? 0
    usage.miss += body.usage.prompt_cache_miss_tokens ?? 0
    usage.out += body.usage.completion_tokens
    // DeepSeek wants its reasoning back while a tool loop runs.
    messages.push({
      role: 'assistant',
      content: message.content ?? '',
      ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    })
    if (!message.tool_calls?.length) {
      messages.push({ role: 'user', content: 'Use the tools; call answer when done.' })
      continue
    }
    for (const toolCall of message.tool_calls) {
      let input = {}
      try { input = JSON.parse(toolCall.function.arguments || '{}') } catch { input = {} }
      let result
      if (toolCall.function.name === 'answer') {
        answer = String(input.text)
        result = 'ok'
      } else result = await call(toolCall.function.name, input)
      usage.toolChars += result.length
      messages.push({ role: 'tool', tool_call_id: toolCall.id, content: result })
    }
  }
  return answer
}

async function run(task, mode) {
  const shop = await startShop()
  const base = `http://127.0.0.1:${shop.address().port}`
  const ctx = new Context()
  await ctx.plugin(tools)
  const provider = await ctx.plugin(browserPlaywright, { launch: { headless: true } })
  await ctx.plugin(toolBrowser)
  const registry = ctx.get('tools')
  const browserDefs = registry.list()
    .filter(tool => tool.schema.name.startsWith('browser_') && tool.schema.name !== 'browser_take_screenshot')
    .map(tool => ({ type: 'function', function: tool.schema }))
  const browse = async (name, input) => {
    const result = await registry.execute(name, input, {})
    return result.ok ? String(result.output) : `Error: ${result.error?.message}`
  }
  const bill = {}
  const started = Date.now()
  let answer = null
  try {
    if (mode === 'direct') {
      answer = await loop(MAIN_MODEL, 'You operate a web browser through tools to do what the user asks. Be efficient. Call answer when done.', task.prompt(base), browserDefs, browse, bill)
    } else {
      const delegate = { type: 'function', function: { name: 'browse', description: `Hand a browsing task to a browser worker, which ${BROWSER_WORKER_PROFILE.description}. Give it the whole task; it returns what it found.`, parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] } } }
      const worker = async (_name, input) =>
        (await loop(WORKER_MODEL, BROWSER_WORKER_PROFILE.system, String(input.task ?? ''), browserDefs, browse, bill)) ?? 'The worker stopped without an answer.'
      answer = await loop(MAIN_MODEL, 'You help the user. You cannot see web pages yourself: hand browsing to the browse tool. Call answer when done.', task.prompt(base), [delegate], worker, bill)
    }
  } finally {
    await provider.dispose()
    shop.close()
  }
  const costUsd = Object.entries(bill).reduce((sum, [model, usage]) => {
    const [hit, miss, out] = PRICES[model]
    return sum + (usage.hit * hit + usage.miss * miss + usage.out * out) / 1e6
  }, 0)
  return {
    task: task.id,
    mode,
    mainModel: MAIN_MODEL,
    secs: Math.round((Date.now() - started) / 100) / 10,
    costUsd: Number(costUsd.toFixed(6)),
    main: bill[MAIN_MODEL],
    worker: bill[WORKER_MODEL],
    ok: Boolean(answer && task.check(answer, shop)),
    answer: answer?.slice(0, 120),
  }
}

const [mode, reps, out] = [process.argv[2], Number(process.argv[3] ?? 1), process.argv[4]]
if (mode !== 'direct' && mode !== 'worker') throw new Error('mode must be direct or worker')
const results = []
for (let rep = 0; rep < reps; rep++) {
  for (const task of TASKS.filter(item => !process.env.ONLY || item.id === process.env.ONLY)) {
    try {
      const result = await run(task, mode)
      console.log(JSON.stringify(result))
      results.push(result)
    } catch (error) {
      console.log(task.id, 'ERR', String(error).slice(0, 300))
    }
    if (out) fs.writeFileSync(out, JSON.stringify(results, null, 1))
  }
}
