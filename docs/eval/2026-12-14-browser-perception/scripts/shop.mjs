import http from 'node:http'

const names = ['Blue Mug', 'Red Mug', 'Desk Lamp', 'Notebook', 'Pen Set', 'Coffee Beans', 'Tea Kettle', 'Phone Stand', 'Laptop Sleeve', 'Water Bottle', 'Plant Pot', 'Wall Clock', 'Headphones', 'Mouse Pad', 'Keyboard', 'Backpack', 'Umbrella', 'Scarf', 'Candle', 'Picture Frame']
export const PRODUCTS = Array.from({ length: 60 }, (_, i) => ({
  id: i + 1,
  name: i < 20 ? names[i] : `${names[i % 20]} ${['Mini', 'Pro', 'XL'][Math.floor(i / 20) - 1]}`,
  price: 500 + ((i * 737) % 4500),
}))
const CUSTOMERS = ['Alan Turing', 'Ada Lovelace', 'Grace Hooper', 'Linus Torvalds', 'Margaret Hamilton', 'Ken Thompson', 'Barbara Liskov', 'Donald Knuth', 'Edsger Dijkstra', 'Frances Allen']
export const ORDERS = Array.from({ length: 200 }, (_, i) => ({ id: 1000 + i, customer: i === 137 ? 'Grace Hopper' : CUSTOMERS[(i * 7) % 10], total: ((i * 3313) % 90000) + 1000 }))

const money = c => `$${(c / 100).toFixed(2)}`
const page = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body><nav><a href="/">Shop</a> | <a href="/cart">Cart</a> | <a href="/orders">Orders</a> | <a href="/settings">Settings</a></nav>${body}</body></html>`
const readForm = req => new Promise(resolve => { let b = ''; req.on('data', d => { b += d }); req.on('end', () => resolve(new URLSearchParams(b))) })

export function startShop() {
  let cart = {}
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const send = (html, code = 200) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(html) }
    const go = to => { res.writeHead(303, { location: to }); res.end() }
    if (url.pathname === '/' && req.method === 'GET') {
      const rows = PRODUCTS.map(p => `<tr><td>${p.name}</td><td>${money(p.price)}</td><td><form method="post" action="/add"><input type="hidden" name="id" value="${p.id}"><label>Qty for ${p.name} <input name="qty" type="number" value="1" min="1"></label> <button>Add ${p.name} to cart</button></form></td></tr>`).join('')
      return send(page('Shop', `<h1>Products</h1><p>Free shipping on standard orders.</p><table><thead><tr><th>Product</th><th>Price</th><th></th></tr></thead><tbody>${rows}</tbody></table>`))
    }
    if (url.pathname === '/add' && req.method === 'POST') {
      const f = await readForm(req); const id = Number(f.get('id'))
      cart[id] = (cart[id] ?? 0) + Math.max(1, Number(f.get('qty')) || 1)
      return go('/cart')
    }
    if (url.pathname === '/remove' && req.method === 'POST') {
      const f = await readForm(req); const id = Number(f.get('id'))
      const next = {}; for (const [k, v] of Object.entries(cart)) if (Number(k) !== id) next[k] = v
      cart = next
      return go('/cart')
    }
    if (url.pathname === '/cart') {
      const items = Object.entries(cart).map(([id, q]) => ({ p: PRODUCTS[Number(id) - 1], q }))
      const sub = items.reduce((s, x) => s + x.p.price * x.q, 0)
      const rows = items.map(x => `<li>${x.q} × ${x.p.name} — ${money(x.p.price * x.q)} <form method="post" action="/remove" style="display:inline"><input type="hidden" name="id" value="${x.p.id}"><button>Remove ${x.p.name}</button></form></li>`).join('')
      const checkout = items.length ? `<h2>Checkout</h2><form method="post" action="/checkout"><p><label>Full name <input name="name"></label></p><p><label>Email <input name="email" type="email"></label></p><p><label>Shipping <select name="ship"><option value="standard">Standard (free)</option><option value="express">Express ($15.00)</option><option value="overnight">Overnight ($40.00)</option></select></label></p><p><label><input type="checkbox" name="terms"> I accept the terms</label></p><button>Place order</button></form>` : ''
      return send(page('Cart', `<h1>Cart</h1><ul>${rows || '<li>Your cart is empty.</li>'}</ul><p>Subtotal: ${money(sub)}</p>${checkout}`))
    }
    if (url.pathname === '/checkout' && req.method === 'POST') {
      const f = await readForm(req)
      const errors = []
      if (!f.get('name')) errors.push('Full name is required.')
      if (!/@/.test(f.get('email') ?? '')) errors.push('A valid email is required.')
      if (!f.get('terms')) errors.push('You must accept the terms.')
      if (errors.length) return send(page('Checkout error', `<h1>Could not place order</h1><ul>${errors.map(e => `<li role="alert">${e}</li>`).join('')}</ul><a href="/cart">Back to cart</a>`))
      const ship = { standard: 0, express: 1500, overnight: 4000 }[f.get('ship')] ?? 0
      const total = Object.entries(cart).reduce((s, [id, q]) => s + PRODUCTS[Number(id) - 1].price * q, 0) + ship
      const code = `ORD-${total}-${(f.get('name') ?? '').split(' ')[0].toUpperCase()}`
      server.lastOrder = { code, cart: { ...cart }, ship: f.get('ship') }
      cart = {}
      return send(page('Order placed', `<h1>Thank you!</h1><p>Your order code is <strong>${code}</strong>. Total charged: ${money(total)}.</p>`))
    }
    if (url.pathname === '/orders') {
      const rows = ORDERS.map(o => `<tr><td>#${o.id}</td><td>${o.customer}</td><td>${money(o.total)}</td></tr>`).join('')
      return send(page('Orders', `<h1>Orders</h1><table><thead><tr><th>Order</th><th>Customer</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table>`))
    }
    if (url.pathname === '/settings' && req.method === 'POST') {
      const f = await readForm(req)
      server.lastSettings = { digest: f.has('Weekly digest'), tz: f.get('tz'), count: [...f.keys()].length }
      return send(page('Saved', `<h1>Settings saved</h1><p role="status">Saved ${[...f.keys()].length} values.</p>`))
    }
    if (url.pathname === '/settings') {
      const sections = ['Profile', 'Security', 'Billing', 'Notifications', 'Privacy', 'Language and region', 'Accessibility', 'Integrations']
      const body = sections.map(s => `<section><h2>${s}</h2>${Array.from({ length: 25 }, (_, i) => {
        const label = s === 'Notifications' && i === 17 ? 'Weekly digest' : `${s} option ${i + 1}`
        return `<p><label><input type="checkbox" name="${label}"> ${label}</label></p>`
      }).join('')}${s === 'Language and region' ? '<p><label>Time zone <select name="tz"><option>UTC</option><option>America/New_York</option><option>America/Halifax</option><option>Europe/London</option><option>Asia/Shanghai</option></select></label></p>' : ''}</section>`).join('')
      return send(page('Settings', `<h1>Settings</h1><form method="post" action="/settings">${body}<button>Save settings</button></form>`))
    }
    send('not found', 404)
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)))
}
