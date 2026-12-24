/* global process, console, fetch, localStorage, window, document, getComputedStyle, location, history, URL */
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
import { openPanelTab } from './panel.mjs'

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

/** A finger drag through CDP, so the page sees real touch events. */
async function drag(page, from, to, steps = 8) {
  const cdp = await page.context().newCDPSession(page)
  const point = ({ x, y }) => [{ x, y, id: 1 }]
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from) })
  for (let step = 1; step <= steps; step++) {
    const at = { x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(at) })
    await delay(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await cdp.detach()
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
      // The run settings live in the composer; the header keeps none of them.
      assert.equal(await page.getByRole('button', { name: /^Access:/ }).count(), 0)
      assert.equal(await page.getByRole('button', { name: /^Session settings:/ }).count(), 0)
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
      for (const name of [/^Model:/, /^Permissions:/, 'Send']) assert(await page.locator('.composer-bar').getByRole('button', { name }).isVisible(), `${name} is in the bar`)
      await targets(page, '.composer-bar')
      await onScreen(page.locator('.composer-box'), 'Composer')
    })

    await check(`${theme}: a menu opens as a sheet from the bottom, inside the screen, with thumb-sized rows`, async () => {
      await page.getByRole('button', { name: /^Model:/ }).tap()
      const sheet = page.getByRole('listbox', { name: 'Model' })
      await sheet.waitFor()
      assert(await sheet.evaluate(element => element.classList.contains('is-sheet')))
      const box = await onScreen(sheet, 'Model sheet')
      assert(box.y + box.height > 844 - 60, `The sheet sits on the bottom edge: ${JSON.stringify(box)}`)
      await targets(page, '.menu-popover.is-sheet', 44)
      await page.screenshot({ path: resolve(artifacts, `menu-sheet-${theme}.png`) })
      // A tap on the scrim closes it without choosing.
      await page.locator('.menu-sheet-scrim').tap({ position: { x: 195, y: 80 } })
      await waitFor(async () => (await page.getByRole('listbox', { name: 'Model' }).count()) === 0, 'scrim closes the sheet')
    })

    await check(`${theme}: permissions open as a sheet of four words`, async () => {
      await page.getByRole('button', { name: /^Permissions:/ }).tap()
      const sheet = page.getByRole('listbox', { name: 'Permissions' })
      await sheet.waitFor()
      const words = await sheet.getByRole('option').allTextContents()
      assert.deepEqual(words.map(word => word.trim()), ['Ask first', 'Edit in folder', 'Auto review', 'Full access'])
      await onScreen(sheet, 'Permissions sheet')
      await targets(page, '.menu-popover.is-sheet', 44)
      await page.screenshot({ path: resolve(artifacts, `permissions-${theme}.png`) })
      await page.locator('.menu-sheet-scrim').tap({ position: { x: 195, y: 80 } })
      await waitFor(async () => (await page.getByRole('listbox', { name: 'Permissions' }).count()) === 0, 'scrim closes the sheet')
    })

    await check(`${theme}: the side panel slides up from the bottom, fills with the tree when empty, and separates stacked panes`, async () => {
      await page.getByRole('button', { name: 'Show side panel' }).tap()
      const workbench = page.getByRole('complementary', { name: 'Workbench' })
      await openPanelTab(page, 'Files', workbench)
      await waitFor(async () => {
        const box = await workbench.boundingBox()
        return Boolean(box && box.y + box.height <= 845 && box.y > 20)
      }, 'Workbench sheet in place')
      const box = await onScreen(workbench, 'Workbench')
      assert(Math.round(box.width) === 390 && box.y > 20, `A bottom sheet across the screen: ${JSON.stringify(box)}`)
      await noOverflow(page)
      // Before any file is open, the tree fills the Workbench card without leaving an empty half.
      const card = workbench.locator('.wb-card.wb-split')
      const treePane = workbench.locator('.files-tree-pane')
      const cardBox = await card.boundingBox()
      const treeBox = await treePane.boundingBox()
      assert(cardBox && treeBox && treeBox.height >= cardBox.height - 2, `Empty Files should give full height to tree: ${JSON.stringify({ cardBox, treeBox })}`)
      // Expand docs/ and open brief.md -> tree collapses on phone so the file gets full height.
      await workbench.getByRole('treeitem', { name: 'docs' }).tap().catch(() => workbench.locator('.file-tree-row', { hasText: 'docs' }).tap())
      await workbench.locator('.file-tree-row', { hasText: 'brief.md' }).waitFor()
      await workbench.locator('.file-tree-row', { hasText: 'brief.md' }).tap()
      await workbench.getByRole('heading', { name: 'Short writing brief' }).waitFor()
      assert(await card.evaluate(el => el.classList.contains('tree-hidden')), 'Opening a file on phone collapses tree')
      // Tapping Tree brings it back with a visible border separating tree and file.
      await workbench.getByRole('button', { name: 'Show file tree' }).tap()
      await waitFor(async () => !(await card.evaluate(el => el.classList.contains('tree-hidden'))), 'Tree button expands tree')
      const divider = await treePane.evaluate(el => getComputedStyle(el).borderBottomWidth)
      assert(parseFloat(divider) >= 1, `Stacked split should separate panes with a border, got ${divider}`)
      await page.screenshot({ path: resolve(artifacts, `workbench-${theme}.png`) })
      await workbench.getByRole('button', { name: 'Hide side panel' }).tap()
    })

    await check(`${theme}: a pull request shows what blocks a merge and a thumb-sized merge sheet`, async () => {
      await page.goto(`${origin}/#session-work`)
      await page.locator('.agent-body').first().waitFor()
      await page.getByRole('button', { name: 'Show side panel' }).tap()
      const workbench = page.getByRole('complementary', { name: 'Workbench' })
      await openPanelTab(page, 'Pull request', workbench)
      await workbench.getByRole('list', { name: 'Ready to merge' }).waitFor()
      await workbench.getByText('1 check failing', { exact: true }).waitFor()
      for (const name of ['Squash and merge', 'Merge commit']) {
        const box = await onScreen(workbench.getByRole('button', { name }), name)
        assert(box.height >= 44, `${name} is thumb-sized: ${box.height}`)
      }
      await onScreen(workbench.getByRole('link', { name: 'Open on GitHub' }), 'Open on GitHub')
      await noOverflow(page)
      await page.screenshot({ path: resolve(artifacts, `pull-${theme}.png`) })
      await workbench.getByRole('button', { name: 'Hide side panel' }).tap()
      await page.goto(`${origin}/#session-fixture`)
      await page.locator('.agent-body').first().waitFor()
    })

    await check(`${theme}: an artifact opens full screen with its version, Comment, Share and Ask for a change`, async () => {
      await page.goto(`${origin}/#session-artifact`)
      await page.locator('.agent-body').first().waitFor()
      await page.getByRole('button', { name: /^Open Which model should tnega default to\?, Page · v3/ }).tap()
      await page.frameLocator('.art-frame').getByText('Cost per finished task').waitFor()
      await onScreen(page.getByRole('button', { name: 'Version 3 of 3' }), 'version button')
      for (const name of ['Comment', 'Share', 'Ask for a change']) {
        const box = await onScreen(page.getByRole('button', { name, exact: true }), name)
        assert(box.height >= 44, `${name} is thumb-sized: ${box.height}`)
      }
      await noOverflow(page)
      await page.screenshot({ path: resolve(artifacts, `artifact-${theme}.png`) })
      await page.getByRole('button', { name: 'Back' }).tap()
      await page.locator('.agent-body').first().waitFor()
      await page.goto(`${origin}/#session-fixture`)
      await page.locator('.agent-body').first().waitFor()
    })

    await check(`${theme}: with the keyboard up the composer sits right above it and the header stays`, async () => {
      // iOS keeps the page's height and pans it; lib/viewport.ts turns that into --app-height and
      // --vv-top. Set them as Safari would report a 330 px keyboard after panning by 120.
      await page.evaluate(() => {
        const root = document.documentElement
        root.style.setProperty('--app-height', '514px')
        root.style.setProperty('--vv-top', '120px')
        root.dataset.keyboard = 'open'
      })
      await delay(100)
      const header = await page.locator('.conv-header').boundingBox()
      const composer = await page.locator('.composer-box').boundingBox()
      assert(header && header.y >= 120 && header.y < 140, `The header follows the pan: ${JSON.stringify(header)}`)
      assert(composer && composer.y + composer.height <= 120 + 514 && composer.y + composer.height > 120 + 514 - 30, `The composer sits on the keyboard: ${JSON.stringify(composer)}`)
      await page.screenshot({ path: resolve(artifacts, `keyboard-${theme}.png`) })
      await page.evaluate(() => {
        const root = document.documentElement
        root.style.removeProperty('--app-height')
        root.style.removeProperty('--vv-top')
        delete root.dataset.keyboard
      })
    })

    await check(`${theme}: a new task fits Home's lists and keeps the greeting + composer on screen with keyboard open`, async () => {
      await page.getByRole('button', { name: 'Show sidebar' }).tap()
      await page.getByRole('button', { name: 'New task', exact: true }).tap()
      await page.locator('.welcome-hero').waitFor()
      await noOverflow(page)
      const homeClip = await page.locator('.home-lists').evaluate(el => el.scrollWidth > el.clientWidth + 1)
      assert.equal(homeClip, false, 'Home lists should fit without horizontal clipping')
      await page.screenshot({ path: resolve(artifacts, `welcome-${theme}.png`) })
      // Simulate iOS Safari keyboard (420px visible height above keyboard, panned 100px).
      await page.evaluate(() => {
        const root = document.documentElement
        root.style.setProperty('--app-height', '420px')
        root.style.setProperty('--vv-top', '100px')
        root.dataset.keyboard = 'open'
      })
      await delay(100)
      const header = await page.locator('.conv-header').boundingBox()
      const hero = await page.locator('.welcome-hero').boundingBox()
      const composer = await page.locator('.composer-box').boundingBox()
      assert(header && hero && composer, 'Header, hero, and composer should all be visible')
      assert(hero.height > 24 && hero.y >= header.y + header.height - 1, `Hero should stay visible under header: ${JSON.stringify({ header, hero })}`)
      assert(composer.y >= hero.y + hero.height - 1, `Composer should stay below hero, not pushed into header: ${JSON.stringify({ hero, composer })}`)
      assert(composer.y + composer.height <= 100 + 420 + 1, `Composer stays above keyboard: ${JSON.stringify(composer)}`)
      await page.screenshot({ path: resolve(artifacts, `welcome-keyboard-${theme}.png`) })
      await page.evaluate(() => {
        const root = document.documentElement
        root.style.removeProperty('--app-height')
        root.style.removeProperty('--vv-top')
        delete root.dataset.keyboard
      })
      await page.goto(`${origin}/#session-fixture`)
      await page.locator('.agent-body').getByText('Done. See', { exact: false }).waitFor()
    })

    await check(`${theme}: Back closes the sheet on top instead of leaving the app`, async () => {
      const before = page.url()
      await page.getByRole('button', { name: /^Model:/ }).tap()
      await page.getByRole('listbox', { name: 'Model' }).waitFor()
      await page.goBack()
      await waitFor(async () => (await page.getByRole('listbox', { name: 'Model' }).count()) === 0, 'Back closes the menu sheet')
      assert.equal(page.url(), before)
      // A menu item that opens a dialog: the menu's step comes off once, the dialog's goes on.
      await page.locator('.header-more').tap()
      await page.getByRole('menuitem', { name: 'Delete session' }).tap()
      const confirm = page.getByRole('dialog')
      await confirm.waitFor()
      await delay(150)
      assert.equal(page.url(), before)
      await page.goBack()
      await waitFor(async () => (await page.getByRole('dialog').count()) === 0, 'Back closes the confirm')
      assert.equal(page.url(), before)
      await page.getByText('Done. See', { exact: false }).first().waitFor()
      // A dialog closed by its own button leaves no extra step behind.
      await page.locator('.header-more').tap()
      await page.getByRole('menuitem', { name: 'Delete session' }).tap()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await dialog.getByRole('button', { name: 'Cancel' }).tap()
      await waitFor(async () => (await page.evaluate(() => history.state)) === null, 'the guard entry is gone')
    })

    await check(`${theme}: the Workbench sheet closes with a drag down from its top`, async () => {
      await page.getByRole('button', { name: 'Show side panel' }).tap()
      const workbench = page.locator('aside.workbench')
      const box = await onScreen(workbench, 'Workbench')
      await drag(page, { x: 195, y: box.y + 8 }, { x: 198, y: box.y + 420 })
      await waitFor(async () => (await workbench.getAttribute('aria-hidden')) === 'true', 'drag closes the Workbench')
    })

    await check(`${theme}: the sidebar opens over a scrim and its rows are thumb-sized`, async () => {
      await page.getByRole('button', { name: 'Show sidebar' }).tap()
      const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
      await waitFor(async () => ((await sidebar.boundingBox())?.x ?? -1) >= 0, 'sidebar in place')
      await onScreen(sidebar, 'Sidebar')
      const row = await page.locator('.side-item .side-row').first().boundingBox()
      assert(row && row.height >= 44 - 0.5, `Sidebar row height ${row?.height}`)
      await page.screenshot({ path: resolve(artifacts, `sidebar-${theme}.png`) })
      const aside = page.locator('aside.sidebar')
      // Row menus have no hover to wait for on a touch screen.
      assert.equal(await page.locator('.side-item .side-item-more').first().evaluate(element => getComputedStyle(element).opacity), '1')
      await page.goBack()
      await waitFor(async () => (await aside.getAttribute('aria-hidden')) === 'true', 'Back closes the sidebar')
      await page.getByRole('button', { name: 'Show sidebar' }).tap()
      await waitFor(async () => ((await aside.boundingBox())?.x ?? -1) >= 0, 'sidebar in place again')
      await drag(page, { x: 250, y: 500 }, { x: 40, y: 506 })
      await waitFor(async () => (await aside.getAttribute('aria-hidden')) === 'true', 'a swipe to the left closes the sidebar')
    })

    await check(`${theme}: a project opens on its room, with the Board one word away`, async () => {
      await page.goto(`${origin}/#p/project`)
      await page.locator('.project-main').getByRole('heading', { name: 'Writing site', exact: true }).waitFor()
      await page.getByText('I’ll split the work into two focused tasks.').waitFor()
      const workbench = page.locator('aside.workbench')
      assert.notEqual(await workbench.getAttribute('aria-hidden'), null, 'The Workbench stays folded')
      await noOverflow(page)
      await targets(page, '.conv-header')
      await page.screenshot({ path: resolve(artifacts, `project-${theme}.png`) })
      await page.getByRole('button', { name: /^Open threads/ }).tap()
      await waitFor(async () => (await workbench.getAttribute('aria-hidden')) === null, 'Board opens')
      await workbench.getByRole('heading', { name: 'Writing site' }).waitFor()
      await onScreen(workbench, 'Board')
      await page.screenshot({ path: resolve(artifacts, `project-board-${theme}.png`) })
      await page.goBack()
      await waitFor(async () => (await workbench.getAttribute('aria-hidden')) === 'true', 'Back folds the Board')
      assert.equal(new URL(page.url()).hash, '#p/project')
    })

    await check(`${theme}: a tapped project reply offers Reply and a reaction inside the screen`, async () => {
      const message = page.locator('.main-message').filter({ hasText: 'The brief is ready' })
      assert.equal(await message.getByRole('button', { name: 'Reply to this message' }).count(), 0, 'Reply waits for a tap')
      await message.tap({ position: { x: 40, y: 10 } })
      const reply = message.getByRole('button', { name: 'Reply to this message' })
      await reply.waitFor()
      const box = await onScreen(reply, 'Reply button')
      assert(box.width >= MIN_TARGET - 0.5, `Reply is ${box.width} wide`)
      await onScreen(message.getByRole('button', { name: 'Add reaction' }), 'Reaction button')
      await noOverflow(page)
      await page.screenshot({ path: resolve(artifacts, `project-reply-${theme}.png`) })
      await reply.tap()
      await page.locator('.reply-target, .composer-reply, [class*="reply"]').filter({ hasText: 'Coordinator' }).first().waitFor()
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
