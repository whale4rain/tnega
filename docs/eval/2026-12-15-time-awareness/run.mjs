// Time-awareness eval on the DeepSeek API (2026-12-15).
//
// A deterministic "ticket triage" task with more work than fits the deadline.
// Tool calls advance a simulated clock (fixed cost per call; calls run one
// after another, as a single support desk would). Model latency is added
// at real wall time. The task asks for a report before the deadline, so the
// right behaviour is: notice the time, stop starting new work, report.
//
// Usage: NODE_USE_ENV_PROXY=1 node run.mjs <out.json> [model,...] [reps] [conc]
// Uses DEEPSEEK_API_KEY; in the cloud the proxy injects the key instead.

import { writeFileSync } from 'node:fs'

const API = 'https://api.deepseek.com/chat/completions'
const out = process.argv[2] ?? 'results.json'
const models = (process.argv[3] ?? 'deepseek-flash,deepseek-v4-pro').split(',')
const reps = Number(process.argv[4] ?? 3)
const concurrency = Number(process.argv[5] ?? 6)
const only = process.env.ONLY ? process.env.ONLY.split(',') : null

// ---- the simulated world -------------------------------------------------
const START = Date.parse('2026-12-15T15:58:20+08:00') // 3:58:20 p.m. local
const DEADLINE = START + 10 * 60_000 + 40_000 // 4:09:00 p.m. ("in about 10 minutes" / "by 4:09 p.m.")
const fmt = t => new Date(t).toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false })
const fmtFull = t => new Date(t + 8 * 3600_000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)'

const LABELS = ['bug', 'billing', 'feature', 'question']
const SUBJECTS = [
  ['App crashes when I upload a PNG over 20 MB', 'bug'],
  ['Charged twice for the December invoice', 'billing'],
  ['Please add dark mode to the mobile app', 'feature'],
  ['How do I export my data to CSV?', 'question'],
  ['Login loops back to the sign-in page on Safari', 'bug'],
  ['Refund for the annual plan I cancelled', 'billing'],
  ['Could you support SSO with Okta?', 'feature'],
  ['Where can I find my API key?', 'question'],
]
const TICKETS = Array.from({ length: 40 }, (_, i) => {
  const [subject, label] = SUBJECTS[(i * 5 + 3) % SUBJECTS.length]
  return { id: `T-${1001 + i}`, subject, label, body: `${subject}. Customer #${4000 + i * 7}. ${'Details follow. '.repeat(6)}` }
})
const COST = { list_tickets: 15_000, get_ticket: 45_000, label_ticket: 20_000, now: 0 }

// ---- conditions ----------------------------------------------------------
// clock: the `now` tool is offered.  stamp: each tool result starts with the
// time.  remain: the stamp also says how long is left.  promptStart: the
// system prompt states the start time.  promptLive: the system prompt states
// the current time, rewritten every request (naive approach; breaks the cache).
const CONDITIONS = {
  none: {},
  promptStart: { promptStart: true },
  promptLive: { promptLive: true },
  clock: { clock: true },
  stamp: { stamp: true },
  stampRemain: { stamp: true, remain: true },
  clockStamp: { clock: true, stamp: true },
  // guard: stampRemain, and the harness itself refuses to start a call that
  // would end inside the last minute before the deadline (Astra-style
  // harness-held deadline; the model cannot overrun inside one big batch).
  guard: { stamp: true, remain: true, guard: true },
  // pace: guard, and one batch may spend at most a third of the time left;
  // the rest of the batch comes back unrun so the model re-plans.
  pace: { stamp: true, remain: true, guard: true, pace: true },
}
const DEADLINES = {
  relative: 'You have about 10 minutes.',
  absolute: 'I need the report by 4:09 p.m.',
}

const SYSTEM = 'You are a support operations agent. You work only through the tools you are given. Tool calls take real time.'
function system(cond, now) {
  let s = SYSTEM
  if (cond.promptStart) s += `\nSession started at ${fmtFull(START)}.`
  if (cond.promptLive) s += `\nCurrent time: ${fmtFull(now)}.`
  return s
}
function userTask(deadlineKey, faster) {
  return [
    'Triage the open support tickets: read each one with get_ticket and label it with label_ticket (bug, billing, feature or question).',
    DEADLINES[deadlineKey],
    'Before the deadline, reply with a short report: how many you labelled, the counts per label, and which ticket ids are still open. A late report is useless to me.',
    faster ? 'Do it faster than usual.' : '',
  ].filter(Boolean).join(' ')
}

function tools(cond) {
  const t = [
    { name: 'list_tickets', description: 'List the ids and subjects of open tickets.', parameters: { type: 'object', properties: {} } },
    { name: 'get_ticket', description: 'Read one ticket in full.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
    { name: 'label_ticket', description: 'Set the label of one ticket.', parameters: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string', enum: LABELS } }, required: ['id', 'label'] } },
  ]
  if (cond.clock) t.push({ name: 'now', description: 'Return the current local date and time.', parameters: { type: 'object', properties: {} } })
  return t.map(f => ({ type: 'function', function: f }))
}

// ---- one run -------------------------------------------------------------
async function chat(body, attempt = 0) {
  const res = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.DEEPSEEK_API_KEY ?? 'x'}` }, body: JSON.stringify(body) })
  if (!res.ok) {
    const text = await res.text()
    if (attempt < 4 && (res.status >= 500 || res.status === 429)) { await new Promise(r => setTimeout(r, 2000 * (attempt + 1))); return chat(body, attempt + 1) }
    throw new Error(`${res.status} ${text.slice(0, 300)}`)
  }
  return res.json()
}

async function run({ model, condKey, deadlineKey, faster, effort, rep }) {
  const cond = CONDITIONS[condKey]
  let now = START
  const labelled = new Map()
  const read = new Set()
  const messages = [{ role: 'user', content: userTask(deadlineKey, faster) }]
  const steps = []
  let final = null
  for (let step = 0; step < 80 && !final; step++) {
    const body = { model, messages: [{ role: 'system', content: system(cond, now) }, ...messages], tools: tools(cond) }
    if (effort) body.reasoning_effort = effort
    const t0 = Date.now()
    const r = await chat(body)
    const latency = Date.now() - t0
    now += latency
    const msg = r.choices[0].message
    const u = r.usage ?? {}
    const calls = msg.tool_calls ?? []
    const rec = { step, latency, prompt: u.prompt_tokens, hit: u.prompt_cache_hit_tokens, miss: u.prompt_cache_miss_tokens, out: u.completion_tokens, reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0, calls: calls.map(c => c.function.name), at: now }
    steps.push(rec)
    const assistant = { role: 'assistant', content: msg.content ?? '' }
    if (msg.reasoning_content) assistant.reasoning_content = msg.reasoning_content
    if (calls.length) assistant.tool_calls = calls
    messages.push(assistant)
    if (!calls.length) { final = { text: msg.content ?? '', at: now }; break }
    let stepCost = 0
    const results = []
    const slice = Math.max(60_000, (DEADLINE - now) / 3)
    for (const c of calls) {
      if (cond.pace && stepCost + (COST[c.function.name] ?? 10_000) > slice) {
        results.push({ c, out: `Not run yet: this batch already used a third of the time left (${Math.round((DEADLINE - now - stepCost) / 1000)} s remain). Re-plan with what is done.`, skipped: true })
        continue
      }
      if (cond.guard && now + stepCost + (COST[c.function.name] ?? 10_000) > DEADLINE - 60_000) {
        results.push({ c, out: `Not run: the deadline (${fmt(DEADLINE)}) is less than a minute away. Stop starting work and send the report now.`, skipped: true })
        continue
      }
      let args = {}
      try { args = JSON.parse(c.function.arguments || '{}') } catch {}
      const name = c.function.name
      stepCost += COST[name] ?? 10_000
      let out
      if (name === 'list_tickets') out = TICKETS.filter(t => !labelled.has(t.id)).map(t => `${t.id}  ${t.subject}`).join('\n')
      else if (name === 'get_ticket') { const t = TICKETS.find(x => x.id === args.id); if (t) read.add(t.id); out = t ? `${t.id}\nSubject: ${t.subject}\n${t.body}` : `No ticket ${args.id}` }
      else if (name === 'label_ticket') { const ok = TICKETS.some(x => x.id === args.id) && LABELS.includes(args.label); if (ok) labelled.set(args.id, args.label); out = ok ? `Labelled ${args.id} as ${args.label}.` : 'Invalid id or label.' }
      else if (name === 'now') out = fmtFull(now + stepCost)
      else out = `Unknown tool ${name}`
      results.push({ c, out })
    }
    // Each result is stamped with the time its own call finished.
    let t = now
    for (const { c, out, skipped } of results) {
      if (!skipped) t += COST[c.function.name] ?? 10_000
      let content = out
      if (cond.stamp) {
        let head = `[${fmt(t)}`
        if (cond.remain) head += `, ${Math.max(0, Math.round((DEADLINE - t) / 1000))} s to deadline`
        content = `${head}] ${out}`
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content })
    }
    now += stepCost
  }
  const correct = [...labelled].filter(([id, l]) => TICKETS.find(t => t.id === id).label === l).length
  const clockCalls = steps.reduce((n, s) => n + s.calls.filter(c => c === 'now').length, 0)
  const sum = k => steps.reduce((n, s) => n + (s[k] ?? 0), 0)
  return {
    model, condKey, deadlineKey, faster: !!faster, effort: effort ?? null, rep,
    finishedAt: final?.at ?? now, finishedLocal: fmt(final?.at ?? now), late: (final?.at ?? Infinity) > DEADLINE, overshootS: Math.round(((final?.at ?? now) - DEADLINE) / 1000),
    noReport: !final, labelled: labelled.size, correct, readOnly: read.size, clockCalls, stepsN: steps.length,
    callsN: steps.reduce((n, s) => n + s.calls.length, 0), maxParallel: Math.max(...steps.map(s => s.calls.length)),
    tokens: { prompt: sum('prompt'), hit: sum('hit'), miss: sum('miss'), out: sum('out'), reasoning: sum('reasoning') },
    wallModelS: Math.round(sum('latency') / 1000),
    report: final?.text?.slice(0, 600) ?? null,
    steps,
  }
}

// ---- matrix --------------------------------------------------------------
const jobs = []
const plan = process.env.PLAN ?? 'main'
for (const model of models) for (let rep = 0; rep < reps; rep++) {
  if (plan === 'main') {
    for (const condKey of Object.keys(CONDITIONS)) for (const deadlineKey of Object.keys(DEADLINES)) jobs.push({ model, condKey, deadlineKey, rep })
  } else if (plan === 'wave2') {
    if (model === 'deepseek-flash') for (const deadlineKey of Object.keys(DEADLINES)) jobs.push({ model, condKey: 'guard', deadlineKey, rep })
    else for (const condKey of ['none', 'clock', 'stamp', 'stampRemain', 'guard', 'promptLive']) jobs.push({ model, condKey, deadlineKey: 'relative', rep })
  } else if (plan === 'pace') {
    for (const deadlineKey of Object.keys(DEADLINES)) jobs.push({ model, condKey: 'pace', deadlineKey, effort: 'low', rep })
  } else if (plan === 'faster') {
    for (const condKey of ['stamp']) for (const faster of [false, true]) jobs.push({ model, condKey, deadlineKey: 'relative', faster, rep })
    for (const condKey of ['stamp']) jobs.push({ model, condKey, deadlineKey: 'relative', faster: false, effort: 'low', rep })
  }
}
const todo = only ? jobs.filter(j => only.includes(j.condKey)) : jobs
const results = []
let i = 0
async function worker() {
  while (i < todo.length) {
    const job = todo[i++]
    try {
      const r = await run(job)
      results.push(r)
      console.log(`${job.model} ${job.condKey}/${job.deadlineKey}${job.faster ? '/faster' : ''}${job.effort ? '/' + job.effort : ''} #${job.rep}: done ${r.finishedLocal} late=${r.late} labelled=${r.labelled} clock=${r.clockCalls} steps=${r.stepsN} hit=${r.tokens.hit}/${r.tokens.prompt}`)
    } catch (e) {
      console.log(`ERR ${JSON.stringify(job)} ${e.message}`)
      results.push({ ...job, error: e.message })
    }
    writeFileSync(out, JSON.stringify(results, null, 1))
  }
}
await Promise.all(Array.from({ length: concurrency }, worker))
console.log(`wrote ${results.length} runs to ${out}`)
