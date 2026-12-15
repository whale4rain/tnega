// A small local web app whose pages change on their own after an action:
// jobs that take seconds, a chat that answers late, results that load
// slowly. Each task's answer is made up per server so a model cannot guess it,
// and the server records what really happened.
import http from 'node:http'

const pick = (min, max) => min + Math.floor(Math.random() * (max - min + 1))
const code = (prefix, n = 4) => `${prefix}-${String(pick(10 ** (n - 1), 10 ** n - 1))}`

const page = (title, body, script) => `<!doctype html><html><head><title>${title}</title></head><body><nav><a href="/">Home</a></nav><main>${body}</main><script>${script}</script></body></html>`

const ITEMS = ['Blue Mug', 'Copper Kettle', 'Desk Lamp', 'Cast Iron Pan', 'Tea Kettle', 'Copper Pot', 'Steel Kettle', 'Kettle Descaler', 'Glass Teapot', 'Milk Frother', 'Coffee Grinder', 'Pour Over Set', 'Kitchen Scale', 'Timer', 'Oven Mitt', 'Copper Mug', 'Water Filter', 'Spice Rack', 'Bread Box', 'Cutting Board']

export function startAsyncApp() {
  const state = {
    exportCode: code('EXP'),
    exportMs: pick(6000, 10000),
    deploySlug: `app-${pick(100, 999)}`,
    approved: false,
    refund: code('RF'),
    order: String(pick(4000, 4999)),
    sentOrder: null,
    price: `$${pick(20, 89)}.${pick(10, 99)}`,
    mail: String(pick(100000, 999999)),
    verifyRef: code('VR', 5),
    verified: false,
    events: [],
  }
  const log = what => state.events.push({ at: Date.now(), what })

  const pages = {
    '/export': () => page('Export', `<h1>Export data</h1><p>Exports take a little while.</p><button id="go">Start export</button><p id="status" role="status"></p>`, `
      go.onclick = () => { go.disabled = true; const t0 = Date.now()
        const tick = () => { const p = Math.min(99, Math.floor((Date.now() - t0) / ${state.exportMs} * 100)); status.textContent = 'Exporting… ' + p + '%'
          if (Date.now() - t0 >= ${state.exportMs}) status.textContent = 'Export finished. Download code: ${state.exportCode}'; else setTimeout(tick, 400) }
        tick() }`),
    '/deploy': () => page('Deploy', `<h1>Deploy release 2.4</h1><button id="go">Deploy</button><p id="status" role="status">Status: idle</p><div id="extra"></div>`, `
      const at = (ms, f) => setTimeout(f, ms)
      go.onclick = () => { go.disabled = true; status.textContent = 'Status: queued'
        at(2000, () => { status.textContent = 'Status: building' })
        at(5000, () => { status.textContent = 'Status: waiting for approval'; extra.innerHTML = '<button id="ok">Approve release</button>'
          ok.onclick = () => { ok.remove(); fetch('/api/approve', { method: 'POST' }); status.textContent = 'Status: deploying'
            at(3000, () => { status.textContent = 'Status: live at https://${state.deploySlug}.example.net' }) } }) }`),
    '/support': () => page('Support', `<h1>Support chat</h1><ol id="log" aria-label="Messages"></ol><label>Message <input id="msg"></label> <button id="send">Send</button>`, `
      let turn = 0
      const add = (who, text) => { const li = document.createElement('li'); li.textContent = who + ': ' + text; log.append(li) }
      send.onclick = () => { const text = msg.value; if (!text) return; add('You', text); msg.value = ''
        const t = turn++; const typing = document.createElement('li'); typing.textContent = 'Bot is typing…'; log.append(typing)
        setTimeout(() => { typing.remove()
          if (t === 0) add('Bot', 'Hi! To find your refund, please send your order number.')
          else fetch('/api/order', { method: 'POST', body: text }).then(r => r.text()).then(r => add('Bot', r)) }, ${pick(3000, 5000)}) }`),
    '/catalog': () => page('Catalog', `<h1>Catalog</h1><label>Search <input id="q"></label> <button id="go">Search</button><p id="status" role="status"></p><table><tbody id="rows"></tbody></table>`, `
      go.onclick = () => { status.textContent = 'Searching…'; rows.innerHTML = ''
        fetch('/api/search?q=' + encodeURIComponent(q.value)).then(r => r.json()).then(list => {
          status.textContent = list.length + ' results'
          rows.innerHTML = list.map(x => '<tr><td>' + x.name + '</td><td>' + x.price + '</td></tr>').join('') }) }`),
    '/verify': () => page('Verify email', `<h1>Verify your email</h1><p>Account: ada@example.com</p><button id="send">Send code</button><section aria-label="Inbox"><h2>Inbox</h2><ul id="inbox"><li>No messages</li></ul></section><label>Code <input id="code"></label> <button id="submit">Verify</button><p id="status" role="status"></p>`, `
      send.onclick = () => { send.disabled = true; setTimeout(() => { inbox.innerHTML = '<li>From accounts: Your verification code is ${state.mail}</li>' }, ${pick(5000, 8000)}) }
      submit.onclick = () => { status.textContent = 'Checking…'
        fetch('/api/verify', { method: 'POST', body: code.value }).then(r => r.text()).then(t => { setTimeout(() => { status.textContent = t }, 1500) }) }`),
  }

  const body = req => new Promise(resolve => { let b = ''; req.on('data', d => { b += d }); req.on('end', () => resolve(b)) })
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const text = (s, type = 'text/plain') => { res.writeHead(200, { 'content-type': type }); res.end(s) }
    if (pages[url.pathname]) return text(pages[url.pathname](), 'text/html')
    if (url.pathname === '/api/approve') { state.approved = true; log('approve'); return text('ok') }
    if (url.pathname === '/api/order') {
      const sent = (await body(req)).trim(); state.sentOrder = sent; log(`order ${sent}`)
      return text(sent.includes(state.order) ? `Thanks. Your refund code is ${state.refund}.` : 'I could not find that order number.')
    }
    if (url.pathname === '/api/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const list = ITEMS.filter(name => q.split(/\s+/).some(w => w && name.toLowerCase().includes(w)))
        .map((name, i) => ({ name, price: name === 'Copper Kettle' ? state.price : `$${20 + ((i * 17) % 70)}.${10 + ((i * 31) % 89)}` }))
      return setTimeout(() => text(JSON.stringify(list), 'application/json'), 3000)
    }
    if (url.pathname === '/api/verify') {
      const sent = (await body(req)).trim(); const ok = sent === state.mail; if (ok) state.verified = true; log(`verify ${sent}`)
      return text(ok ? `Verified. Reference ${state.verifyRef}` : 'Wrong code.')
    }
    res.writeHead(404); res.end('not found')
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

export const ASYNC_TASKS = [
  { id: 'export', prompt: (b) => `On ${b}/export start an export and report the download code it gives when it finishes.`, check: (a, s) => a.includes(s.exportCode) },
  { id: 'deploy', prompt: (b) => `On ${b}/deploy deploy the release; approve it when it asks, and report the address it goes live at.`, check: (a, s) => s.approved && a.includes(`${s.deploySlug}.example.net`) },
  { id: 'support', prompt: (b, s) => `On ${b}/support ask the support bot for the refund code of my order ${s.order}, and report the refund code.`, check: (a, s) => a.includes(s.refund) },
  { id: 'catalog', prompt: (b) => `On ${b}/catalog search for kettles and report the price of the Copper Kettle.`, check: (a, s) => a.includes(s.price) },
  { id: 'verify', prompt: (b) => `On ${b}/verify verify the email address with the code it sends to the inbox on that page, and report the reference you get.`, check: (a, s) => s.verified && a.includes(s.verifyRef) },
]
