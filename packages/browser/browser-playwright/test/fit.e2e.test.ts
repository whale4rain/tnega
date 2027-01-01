import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cdpPageSource, launchPageSource, PlaywrightBrowserHost } from '../src/index.js'

const WIDE = 'data:text/html,<body style="margin:0"><div style="width:1500px;height:2000px">wide</div></body>'
const width = (host: PlaywrightBrowserHost) => host.evaluate('innerWidth')

/**
 * After `browser_resize` the page keeps the agent's size until the user fits
 * it back. In the desktop app's native view a size wider than the panel cut
 * the page off at the panel's edge, with no way to scroll to the rest.
 */
describe('fitting the page back after the agent resized it', () => {
  it('a launched browser returns to the panel size, and panel resizes wait for the fit', async ({ skip }) => {
    const host = new PlaywrightBrowserHost(launchPageSource({ headless: true, viewport: { width: 900, height: 700 } }))
    try {
      try {
        await host.page()
      } catch {
        skip()
      }
      await host.run({ op: 'navigate', url: WIDE })
      await host.setViewport(1000, 700)
      await host.run({ op: 'resize', width: 375, height: 700 })
      expect(host.tabs()[0]?.size).toEqual({ width: 375, height: 700 })
      expect(await width(host)).toBe(375)

      // The panel changing size does not undo the agent's size on its own.
      await host.setViewport(1100, 700)
      expect(await width(host)).toBe(375)

      await host.fitPage()
      expect(host.tabs()[0]?.size).toBeUndefined()
      expect(await width(host)).toBe(1100)
    } finally {
      await host.close()
    }
  }, 60_000)

  describe('a view that sizes itself (the desktop app)', () => {
    let chromium: ChildProcess | undefined
    let profile = ''
    let endpoint = ''

    beforeAll(async () => {
      const { chromium: type } = await import('playwright-core')
      const executable = (() => {
        try {
          return type.executablePath()
        } catch {
          return ''
        }
      })()
      if (!executable) return
      profile = mkdtempSync(join(tmpdir(), 'tnega-fit-'))
      chromium = spawn(executable, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=600,500', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
      endpoint = await new Promise<string>(resolve => {
        let log = ''
        const timer = setTimeout(() => resolve(''), 15_000)
        chromium?.stderr?.on('data', (chunk: Buffer) => {
          log += chunk.toString()
          const match = /DevTools listening on ws:\/\/([^/]+)\//u.exec(log)
          if (match) {
            clearTimeout(timer)
            resolve(`http://${match[1]}`)
          }
        })
        chromium?.once('exit', () => resolve(''))
      })
    }, 30_000)

    afterAll(async () => {
      chromium?.kill()
      // Windows can keep the profile locked for a moment after the process dies.
      if (profile) {
        await new Promise(resolve => setTimeout(resolve, 200))
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      }
    })

    it('clears the override, so the page is as wide as its view again', async ({ skip }) => {
      if (!endpoint) skip()
      const targets = await (await fetch(`${endpoint}/json/list`)).json() as Array<{ id: string; type: string }>
      const page = targets.find(target => target.type === 'page')
      if (!page) skip()
      const host = new PlaywrightBrowserHost(cdpPageSource({ endpoint: async () => endpoint, targetId: async () => page!.id }))
      try {
        await host.run({ op: 'navigate', url: WIDE })
        const own = await width(host)
        expect(own).toBeLessThan(1280)

        // The panel never drives a view that sizes itself.
        await host.setViewport(1400, 900)
        expect(await width(host)).toBe(own)

        await host.run({ op: 'resize', width: 1280, height: 800 })
        expect(await width(host)).toBe(1280)
        await host.fitPage()
        expect(await width(host)).toBe(own)
        expect(host.tabs()[0]?.size).toBeUndefined()
      } finally {
        await host.close()
      }
    }, 60_000)
  })
})
