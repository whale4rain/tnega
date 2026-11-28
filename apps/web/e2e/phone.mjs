/* global process, console, fetch, localStorage, window, document, getComputedStyle, location */
/**
 * Phone checks (docs/design/umbrella/phone.md): the real App at 390×844 with touch, in both themes,
 * against the fixtures in fixtures.mjs. It walks a session and a project and checks what a thumb
 * meets: nothing scrolls sideways, every control in the header and the composer is big enough to
 * hit, menus open as sheets inside the screen, dialogs are sheets from the bottom, the Workbench
 * slides up from the bottom, and the run settings fold into one button. Screenshots go to
 * `.artifacts/phone/`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { installFixtures, workspace } from './fixtures.mjs'

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const artifacts = resolve(web, 'e2e/.artifacts/phone')
await mkdir(artifacts, { recursive: true })
const executablePath = process.env.TNEGA_E2E_BROWSER ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync)
assert(executablePath && existsSync(executablePath), 'Set TNEGA_E2E_BROWSER to an installed Chrome or Edge executable.')
const port = await new Promise((resolvePort, reject) => {
  const server = createServer()
  server.on('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    server.close(() => resolvePort(address.port))
  })
})
const origin = `http://127.0.0.1:${port}`
const vite = spawn(process.execPath, [resolve(web, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: web, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
let serverOutput = ''
vite.stdout.on('data', value => { serverOutput += value })
vite.stderr.on('data', value => { serverOutput += value })

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: 'reduce' }
/** The smallest control a thumb should have to hit (phone.md asks 44; round buttons in the composer are 40). */
const MIN_TARGET = 40

let browser
let activePage
const results = []
async function check(name, action) {
  await action()
  results.push(name)
  console.log(`PASS ${name}`)
}
async function waitFor(condition, label) {
  for (let index = 0; index < 100; index++) {
    if (await condition()) return
    await delay(100)
  }
  throw new Error(`Timed out: ${label}`)
}
async function noOverflow(page) {
  const dimensions = await page.evaluate(() => ({ width: window.innerWidth, scroll: document.documentElement.scrollWidth }))
  assert(dimensions.scroll <= dimensions.width + 1, `Horizontal overflow: ${JSON.stringify(dimensions)}`)
}
/** Every visible button inside `selector` is at least `min` tall and wide; lists the ones that are not. */
async function targets(page, selector, min = MIN_TARGET) {
  const small = await page.evaluate(({ selector, min }) => [...document.querySelectorAll(`${selector} button`)]
    .filter(button => {
      const box = button.getBoundingClientRect()
      return box.width > 0 && box.height > 0 && getComputedStyle(button).visibility !== 'hidden'
    })
    .map(button => ({ name: button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '', box: button.getBoundingClientRect() }))
    .filter(({ box }) => box.height < min - 0.5 || box.width < min - 0.5)
    .map(({ name, box }) => `${name} ${Math.round(box.width)}×${Math.round(box.height)}`), { selector, min })
  assert.deepEqual(small, [], `Targets under ${min}px in ${selector}`)
}
/** The element is fully on screen, once it has finished sliding in. */
async function onScreen(locator, label) {
  let box = await locator.boundingBox()
  for (let tries = 0; tries < 40; tries++) {
    await delay(50)
    const next = await locator.boundingBox()
    if (box && next && Math.abs(next.y - box.y) < 0.5 && Math.abs(next.height - box.height) < 0.5) break
    box = next
  }
  assert(box, `${label} has no box`)
  const view = { width: 390, height: 844 }
  assert(box.x >= -0.5 && box.y >= -0.5 && box.x + box.width <= view.width + 0.5 && box.y + box.height <= view.height + 0.5, `${label} leaves the screen: ${JSON.stringify(box)}`)
  return box
}

async function open(context, theme, hash) {
  await context.addInitScript(({ workspace, theme, origin }) => {
    if (location.origin !== origin) return
    if (!localStorage.getItem('tnega.workspace')) localStorage.setItem('tnega.workspace', workspace)
    if (!localStorage.getItem('tnega.theme')) localStorage.setItem('tnega.theme', theme)
  }, { workspace, theme, origin })
  const page = await context.newPage()
  activePage = page
  page.setDefaultTimeout(10000)
  await page.goto(`${origin}/${hash}`)
  return page
}

try {
  await waitFor(async () => {
    if (vite.exitCode !== null) throw new Error(`Vite stopped: ${serverOutput}`)
    try { return (await fetch(origin)).ok } catch { return false }
  }, 'Vite startup')
  browser = await chromium.launch({ executablePath, headless: true })
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext(PHONE)
    const fixtures = await installFixtures(context)
    const errors = []
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)))
    const page = await open(context, theme, '#session-fixture')
    await page.locator('.agent-body').getByText('Done. See', { exact: false }).waitFor()

    await check(`${theme}: the session fills the screen and its header keeps three things and a menu`, async () => {
      await noOverflow(page)
      // The run settings fold into one button; the words stay off a phone's header.
      assert.equal(await page.getByRole('button', { name: /^Access:/ }).count(), 0)
      assert.equal(await page.getByRole('button', { name: /^Session settings:/ }).count(), 1)
      const title = page.locator('.conv-header .conv-title')
      const box = await title.boundingBox()
      assert(box && box.width > 120, `The title has room to read: ${JSON.stringify(box)}`)
      await targets(page, '.conv-header')
      await page.screenshot({ path: resolve(artifacts, `session-${theme}.png`) })
    })

    await check(`${theme}: the composer gives the text the whole width and each setting its own control`, async () => {
      const input = await page.getByRole('textbox', { name: 'Message' }).boundingBox()
      const box = await page.locator('.composer-box').boundingBox()
      assert(input && box && input.width > box.width * 0.8, `The text row is narrow: ${JSON.stringify({ input, box })}`)
      for (const name of [/^Mode:/, /^Model:/, 'Send']) assert(await page.locator('.composer-bar').getByRole('button', { name }).isVisible(), `${name} is in the bar`)
      await targets(page, '.composer-bar')
      await onScreen(page.locator('.composer-box'), 'Composer')
    })

    await check(`${theme}: a menu opens as a sheet from the bottom, inside the screen, with thumb-sized rows`, async () => {
      await page.getByRole('button', { name: /^Mode:/ }).tap()
      const sheet = page.getByRole('listbox', { name: 'Mode' })
      await sheet.waitFor()
      assert(await sheet.evaluate(element => element.classList.contains('is-sheet')))
      const box = await onScreen(sheet, 'Mode sheet')
      assert(box.y + box.height > 844 - 60, `The sheet sits on the bottom edge: ${JSON.stringify(box)}`)
      await targets(page, '.menu-popover.is-sheet', 44)
      await page.screenshot({ path: resolve(artifacts, `menu-sheet-${theme}.png`) })
      // A tap on the scrim closes it without choosing.
      await page.locator('.menu-sheet-scrim').tap({ position: { x: 195, y: 80 } })
      await waitFor(async () => (await page.getByRole('listbox', { name: 'Mode' }).count()) === 0, 'scrim closes the sheet')
    })

    await check(`${theme}: session settings open as a sheet of option lists`, async () => {
      await page.getByRole('button', { name: /^Session settings:/ }).tap()
      const dialog = page.getByRole('dialog', { name: 'Session settings' })
      await dialog.waitFor()
      const box = await onScreen(dialog, 'Session settings')
      assert(Math.round(box.width) === 390, `The sheet spans the screen: ${box.width}`)
      for (const group of ['Agent', 'Access', 'Approvals']) await dialog.getByRole('radiogroup', { name: group }).waitFor()
      await targets(page, '.session-settings-dialog .option-list', 44)
      await page.screenshot({ path: resolve(artifacts, `session-settings-${theme}.png`) })
      await dialog.getByRole('button', { name: 'Close' }).tap()
      await waitFor(async () => (await page.getByRole('dialog').count()) === 0, 'session settings close')
    })

    await check(`${theme}: the Workbench slides up from the bottom and stacks the tree over the file`, async () => {
      await page.getByRole('button', { name: /^Show workbench/ }).tap()
      const workbench = page.getByRole('complementary', { name: 'Workbench' })
      await waitFor(async () => {
        const box = await workbench.boundingBox()
        return Boolean(box && box.y + box.height <= 845 && box.y > 20)
      }, 'Workbench sheet in place')
      const box = await onScreen(workbench, 'Workbench')
      assert(Math.round(box.width) === 390 && box.y > 20, `A bottom sheet across the screen: ${JSON.stringify(box)}`)
      await noOverflow(page)
      await page.screenshot({ path: resolve(artifacts, `workbench-${theme}.png`) })
      await workbench.getByRole('button', { name: 'Close workbench' }).tap()
    })

    await check(`${theme}: the sidebar opens over a scrim and its rows are thumb-sized`, async () => {
      await page.getByRole('button', { name: 'Show sidebar' }).tap()
      const sidebar = page.getByRole('complementary', { name: 'Workspaces' })
      await waitFor(async () => ((await sidebar.boundingBox())?.x ?? -1) >= 0, 'sidebar in place')
      await onScreen(sidebar, 'Sidebar')
      const row = await page.locator('.session-item .session-button').first().boundingBox()
      assert(row && row.height >= 44 - 0.5, `Session row height ${row?.height}`)
      await page.screenshot({ path: resolve(artifacts, `sidebar-${theme}.png`) })
      await page.locator('.sidebar-scrim').tap({ position: { x: 370, y: 400 } })
    })

    await check(`${theme}: a project fits the screen`, async () => {
      await page.goto(`${origin}/#p/project`)
      await page.locator('.project-main').getByRole('heading', { name: 'Writing site', exact: true }).waitFor()
      await noOverflow(page)
      await targets(page, '.conv-header')
      await page.screenshot({ path: resolve(artifacts, `project-${theme}.png`) })
    })

    assert.deepEqual(errors, [], `${theme}: unhandled browser exceptions`)
    assert.deepEqual(fixtures.unexpected, [], `${theme}: unhandled API routes`)
    await context.close()
  }
  console.log(`\n${results.length} checks passed. Screenshots: ${artifacts}`)
} catch (error) {
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: resolve(artifacts, 'failure.png'), fullPage: true }).catch(() => {})
  }
  throw error
} finally {
  await browser?.close()
  vite.kill()
}
