/* global process, console, fetch, localStorage, location */
/**
 * Desktop screenshots of the real App at the size of a typical desktop window (1724×978), in both
 * themes, against the fixtures in fixtures.mjs: the welcome screen, a session with the side panel
 * open and folded, and a project. Screenshots go to `.artifacts/desktop/` (or $SHOTS_DIR).
 */
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { installFixtures, workspace } from './fixtures.mjs'
import { openPanelTab } from './panel.mjs'

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const artifacts = process.env.SHOTS_DIR ?? resolve(web, 'e2e/.artifacts/desktop')
await mkdir(artifacts, { recursive: true })
const executablePath = process.env.TNEGA_E2E_BROWSER ?? '/opt/pw-browsers/chromium'
const port = await new Promise((done, reject) => {
  const server = createServer()
  server.on('error', reject)
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)) })
})
const origin = `http://127.0.0.1:${port}`
const vite = spawn(process.execPath, [resolve(web, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: web, stdio: 'ignore' })
const scale = Number(process.env.SHOTS_SCALE ?? 1)
const only = process.env.SHOTS_ONLY?.split(',')
let browser
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(origin)).ok) break } catch { /* starting */ } await delay(100) }
  browser = await chromium.launch({ executablePath, headless: true })
  for (const theme of ['light', 'dark']) {
    const shots = [
      ['welcome', '', async () => {}],
      ['session', '#session-fixture', async page => page.locator('.agent-body').first().waitFor()],
      ['project', '#p/project', async page => page.getByText('I’ll split the work', { exact: false }).first().waitFor()],
      ['files', '#session-fixture', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await openPanelTab(page, 'Files')
        await page.locator('.file-tree-row', { hasText: 'docs' }).click()
        await page.locator('.file-tree-row', { hasText: 'brief.md' }).click()
      }],
      ['work', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await openPanelTab(page, 'Overview')
        await page.locator('.overview-section').first().waitFor()
      }],
      ['panel', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await page.locator('.wb-launcher').waitFor()
      }],
      ['panel-tabs', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await openPanelTab(page, 'Changes')
        await openPanelTab(page, 'Files')
        await page.getByRole('button', { name: 'Open a tab' }).click()
        await page.getByRole('menuitem', { name: /^Side chat/ }).waitFor()
      }],
      ['model-menu', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        await page.getByRole('button', { name: /^Model:/ }).click()
        await page.getByRole('group', { name: 'Thinking' }).waitFor()
      }],
      ['permissions-menu', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        await page.getByRole('button', { name: /^Permissions:/ }).click()
        await page.getByRole('option', { name: 'Full access' }).waitFor()
      }],
      ['pull', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await openPanelTab(page, 'Pull request')
        await page.locator('.pull-merge, .pull-sheet').first().waitFor()
      }],
      ['review', '#session-review', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await openPanelTab(page, 'Pull request')
        await page.getByText('tnega suggests').first().waitFor()
        await page.getByRole('button', { name: 'Keep' }).first().click()
        await page.getByRole('button', { name: 'Comment on line 19' }).click()
        await page.getByRole('textbox', { name: 'Comment on line 19' }).fill('Only retry 429 and 5xx here; a 400 will never succeed.')
        await page.getByRole('button', { name: 'Add comment' }).click()
        await page.getByRole('radio', { name: 'Request changes' }).click()
      }],
      ['artifact', '#session-artifact', async page => {
        await page.locator('.agent-body').first().waitFor()
        await page.getByRole('button', { name: /^Open Which model should tnega default to\?, Page · v3/ }).click()
        await page.frameLocator('.art-frame').getByText('Cost per finished task').waitFor()
      }],
      ['artifact-comment', '#session-artifact', async page => {
        await page.locator('.agent-body').first().waitFor()
        await page.getByRole('button', { name: /^Open Which model should tnega default to\?, Page · v3/ }).click()
        await page.frameLocator('.art-frame').getByText('Cost per finished task').waitFor()
        await page.getByRole('button', { name: 'Comment' }).click()
        await page.frameLocator('.art-frame').locator('figure').click({ position: { x: 6, y: 6 } })
        await page.getByRole('textbox', { name: /^Comment 1 on the chart/ }).fill('Add how long each model took, next to the cost.')
      }],
      ['artifact-versions', '#session-artifact', async page => {
        await page.locator('.agent-body').first().waitFor()
        await page.getByRole('button', { name: /^Open Which model should tnega default to\?, Page · v3/ }).click()
        await page.frameLocator('.art-frame').getByText('Cost per finished task').waitFor()
        await page.getByRole('button', { name: 'Version 3 of 3' }).click()
        await page.getByRole('menuitem', { name: /Compare with previous/ }).waitFor()
      }],
      ['artifact-full', '#session-artifact', async page => {
        await page.locator('.agent-body').first().waitFor()
        await page.getByRole('button', { name: /^Open Which model should tnega default to\?, Page · v3/ }).click()
        await page.getByRole('button', { name: 'Open full' }).click()
        await page.getByRole('radio', { name: 'Changes from v2' }).click()
        await page.locator('.art-added').first().waitFor()
      }],
      ['artifacts-page', '#artifacts', async page => page.locator('.art-tile').first().waitFor()],
      ['home-pulls', '', async page => page.getByRole('region', { name: 'Pull requests' }).waitFor()],
      ['memory', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await openPanelTab(page, 'Memory')
        await page.getByText('Read when needed', { exact: false }).waitFor()
        await page.getByText('Dreaming').first().waitFor()
      }],
      ['memory-file', '#session-work', async page => {
        await page.locator('.agent-body').first().waitFor()
        if (!(await page.locator('.workbench:not(.is-closed)').count())) await page.getByRole('button', { name: 'Show side panel' }).click()
        await openPanelTab(page, 'Memory')
        await page.getByRole('button', { name: 'Open conventions.md, not checked' }).click()
        await page.getByText('Nobody has confirmed it.').waitFor()
      }],
      ['thread-panel', '#p/project', async page => {
        await page.getByText('I’ll split the work', { exact: false }).first().waitFor()
        await page.getByRole('button', { name: /^Open thread Content Writer/ }).first().click()
        await page.locator('.thread-panel[aria-label="Thread Content Writer"]').waitFor()
      }],
      ['thread-expanded', '#p/project', async page => {
        await page.getByText('I’ll split the work', { exact: false }).first().waitFor()
        await page.getByRole('button', { name: /^Open thread Content Writer/ }).first().click()
        await page.getByRole('button', { name: 'Expand', exact: true }).click()
        await page.getByRole('button', { name: 'Open in side panel', exact: true }).waitFor()
      }],
      ['sky', '#p/sky', async page => page.locator('.sky-scene').first().waitFor(), undefined, 'sky'],
      ['skies', '#skies', async page => page.locator('.skies-tile').nth(3).waitFor(), undefined, 'sky'],
      ['thread', '#p/project/writer', async page => page.getByText('Done. The headings are shorter.').first().waitFor()],
      ['projects', '', async page => page.getByRole('heading', { name: 'Projects' }).waitFor(), 'projects'],
      // Snow needs motion, and time to settle on the bubbles and the composer.
      ['snow', '#session-fixture', async page => {
        await page.locator('.agent-body').first().waitFor()
        await page.locator('canvas.snowfall').waitFor()
        await delay(Number(process.env.SHOTS_SNOW_MS ?? 45000))
      }, undefined, 'snow'],
      ['ask', '#session-fixture', async page => {
        const words = page.locator('.agent-body p').first()
        await words.waitFor()
        const box = await words.boundingBox()
        await page.mouse.move(box.x + 4, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(box.x + Math.min(box.width - 4, 260), box.y + box.height / 2, { steps: 8 })
        await page.mouse.up()
        await page.getByRole('button', { name: 'Ask tnega' }).click()
        await page.getByRole('textbox', { name: 'Ask about the selected words' }).fill('Why this order?')
        await page.getByRole('button', { name: 'Send options' }).click()
      }, undefined, 'ask'],
    ]
    for (const [name, hash, ready, mode, motion] of shots) {
      if (only && !only.includes(name)) continue
      const context = await browser.newContext({ viewport: { width: Number(process.env.SHOTS_WIDTH ?? 1724), height: Number(process.env.SHOTS_HEIGHT ?? 978) }, deviceScaleFactor: scale, reducedMotion: motion ? 'no-preference' : 'reduce' })
      await installFixtures(context, { skies: motion === 'sky' })
      await context.addInitScript(({ workspace, theme, origin, mode, motion }) => {
        if (location.origin !== origin) return
        localStorage.setItem('tnega.workspace', workspace)
        localStorage.setItem('tnega.theme', theme)
        if (mode) localStorage.setItem('tnega.mode', mode)
        localStorage.setItem('tnega.snow', motion === 'snow' || (motion === 'sky' && theme === 'dark') ? 'on' : 'off')
      }, { workspace, theme, origin, mode, motion })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(`${origin}/${hash}`)
      await ready(page).catch(error => console.log(`not ready ${name}: ${error.message}`))
      await delay(600)
      await page.screenshot({ path: resolve(artifacts, `${name}-${theme}.png`) })
      if (errors.length) console.log(`${name}-${theme} errors: ${errors.join(' | ')}`)
      console.log(`shot ${name}-${theme}`)
      await context.close()
    }
  }
} finally {
  await browser?.close()
  vite.kill()
}
