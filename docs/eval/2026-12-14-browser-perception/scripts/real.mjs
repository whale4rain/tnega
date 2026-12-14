import fs from 'node:fs'
import { Context } from '@tnega/core'
import { tools } from '@tnega/tools'
import { browserPlaywright } from '@tnega/browser-playwright'
import { toolBrowser } from '@tnega/tool-browser'
import { startShop, ORDERS } from './shop.mjs'

const money = c => `$${(c / 100).toFixed(2)}`
const grace = ORDERS.find(o => o.customer === 'Grace Hopper')
const TASKS = [
  { id: 'shop-checkout', prompt: base => `On the shop at ${base}/ add 2 Blue Mug and 1 Desk Lamp to the cart, then check out as Ada Lovelace (ada@example.com) with Express shipping, accepting the terms. Report the order code.`,
    check: (a, s) => a.includes('ORD-4474-ADA') && s.lastOrder?.code === 'ORD-4474-ADA' },
  { id: 'shop-settings', prompt: base => `On ${base}/settings turn on "Weekly digest" (Notifications) and set the time zone to America/Halifax, change nothing else, and save. Report the confirmation message.`,
    check: (a, s) => s.lastSettings?.digest === true && s.lastSettings?.tz === 'America/Halifax' && s.lastSettings?.count === 2 },
  { id: 'shop-orders', prompt: base => `On ${base}/orders find the order placed by Grace Hopper (exact spelling) and report its order number and total.`,
    check: a => a.includes(String(grace.id)) && a.includes(money(grace.total)) },
  { id: 'wiki-cb', prompt: () => 'Start at https://en.wikipedia.org/wiki/Main_Page, search for the cumulonimbus cloud article with the site search, and report the cloud\'s abbreviation given in the article\'s infobox.', check: a => /\bCb\b/.test(a) },
  { id: 'py-join', prompt: () => 'Open https://docs.python.org/3/library/os.path.html and find what os.path.join does when one of the components is an absolute path. Quote the docs\' sentence.', check: a => /(thrown away|discard|reset)/i.test(a) },
  { id: 'mdn-details', prompt: () => 'Start at https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements, open the page for the <details> element from that list, and report which boolean attribute makes its contents visible.', check: a => /\bopen\b/.test(a) },
]

async function llm(messages, toolDefs) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer x' }, body: JSON.stringify({ model: 'deepseek-chat', messages, tools: toolDefs, temperature: 0 }) })
      const j = await r.json(); if (j.choices) return j
    } catch {}
    await new Promise(r => setTimeout(r, 3000))
  }
  throw new Error('llm failed')
}

async function run(task, label) {
  const shop = await startShop(); const base = `http://127.0.0.1:${shop.address().port}`
  const ctx = new Context()
  await ctx.plugin(tools)
  const provider = await ctx.plugin(browserPlaywright, { launch: { headless: true } })
  await ctx.plugin(toolBrowser)
  const registry = ctx.get('tools')
  const defs = registry.list().filter(t => t.schema.name.startsWith('browser_') && t.schema.name !== 'browser_take_screenshot').map(t => ({ type: 'function', function: t.schema }))
  defs.push({ type: 'function', function: { name: 'answer', description: 'Give the final answer and stop.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } })
  const messages = [{ role: 'system', content: 'You operate a web browser through tools to do what the user asks. Be efficient. Call answer when done.' }, { role: 'user', content: task.prompt(base) }]
  const u = { hit: 0, miss: 0, out: 0, toolChars: 0, toolMs: 0 }; const t0 = Date.now(); let steps = 0, answer = null
  try {
    while (steps < 30 && answer === null) {
      steps++
      const j = await llm(messages, defs); const m = j.choices[0].message
      u.hit += j.usage.prompt_cache_hit_tokens ?? 0; u.miss += j.usage.prompt_cache_miss_tokens ?? 0; u.out += j.usage.completion_tokens
      messages.push({ role: 'assistant', content: m.content ?? '', ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}) })
      if (!m.tool_calls?.length) { messages.push({ role: 'user', content: 'Use the tools; call answer when done.' }); continue }
      for (const c of m.tool_calls) {
        let a = {}; try { a = JSON.parse(c.function.arguments || '{}') } catch {}
        let res
        const s = Date.now()
        if (c.function.name === 'answer') { answer = String(a.text); res = 'ok' }
        else { const r = await registry.execute(c.function.name, a, {}); res = r.ok ? String(r.output) : `Error: ${r.error?.message}` }
        u.toolMs += Date.now() - s
        u.toolChars += res.length
        messages.push({ role: 'tool', tool_call_id: c.id, content: res })
      }
    }
  } finally { await provider.dispose(); shop.close() }
  const cost = (u.hit * 0.003 + u.miss * 0.15 + u.out * 0.6) / 1e6
  return { task: task.id, version: label, steps, secs: Math.round((Date.now() - t0) / 100) / 10, ...u, costUsd: +cost.toFixed(6), ok: !!(answer && task.check(answer, shop)), answer: answer?.slice(0, 100) }
}

const [label, reps, out] = [process.argv[2], Number(process.argv[3] ?? 1), process.argv[4]]
const results = []
for (let r = 0; r < reps; r++) for (const task of TASKS.filter(t => !process.env.ONLY || t.id === process.env.ONLY)) {
  try { const x = await run(task, label); console.log(JSON.stringify(x)); results.push(x) } catch (e) { console.log(task.id, 'ERR', String(e).slice(0, 300)) }
  fs.writeFileSync(out, JSON.stringify(results, null, 1))
}
