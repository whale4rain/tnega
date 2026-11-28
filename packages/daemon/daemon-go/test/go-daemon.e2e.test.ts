/**
 * The Go daemon (`tnega-daemon`) against the runtime side of the protocol:
 * what the TypeScript daemon's own tests check, through `--stdio`. Host
 * layer: it builds the binary with the Go toolchain.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { RpcErrorCode, decodeBytes, encodeBytes, isSupportedVersion } from '@tnega/daemon-protocol'
import { fsRemote } from '@tnega/fs-remote'
import { remoteExecutionProvider, remotePipes } from '@tnega/process-remote'
import type { TerminalEvent } from '@tnega/terminal'
import { terminalRemote } from '@tnega/terminal-remote'
import { canRunGoDaemon, goDaemonBinary, startGoDaemon, type GoDaemon } from './go-daemon.js'

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  // Windows can keep a just-killed process's cwd busy for a moment.
  for (const dir of dirs.splice(0)) {
    for (let attempt = 0; ; attempt++) {
      try { await rm(dir, { recursive: true, force: true }); break } catch (error) {
        if (attempt >= 5) throw error
        await new Promise(done => setTimeout(done, 50 * (attempt + 1)))
      }
    }
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-daemon-go-'))
  dirs.push(dir)
  return dir
}

async function open(workspaces: string[], options: Parameters<typeof startGoDaemon>[1] = {}): Promise<GoDaemon & { id: string }> {
  const daemon = await startGoDaemon(workspaces, options)
  cleanups.push(() => daemon.close())
  return { ...daemon, id: daemon.link.workspaces[0]!.id }
}

const posix = process.platform !== 'win32'

describe.skipIf(!canRunGoDaemon)('handshake', () => {
  it('announces the workspaces with the same ids as the TypeScript daemon, and what it serves', async () => {
    const dir = await tempDir()
    const { link } = await open([dir], { pipes: true })
    expect(isSupportedVersion(link.protocolVersion)).toBe(true)
    expect(link.workspaces).toEqual([{ id: `ws_${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 16)}`, path: resolve(dir) }])
    expect(link.deviceId).toBe(`dev_${createHash('sha256').update(hostname()).digest('hex').slice(0, 12)}`)
    expect(link.capabilities).toMatchObject({ fs: true, process: true, http: true, platform: process.platform })
    expect(link.capabilities.shell).toMatch(/^Commands run in /)
    expect(link.capabilities.services).toEqual(posix ? ['terminals', 'pipes'] : ['pipes'])
  })

  it('stops when the runtime refuses the handshake', async () => {
    const dir = await tempDir()
    let child: GoDaemon['child'] | undefined
    const refused = startGoDaemon([dir], {
      admit: () => { throw new Error('unknown device') },
      onSpawn: spawned => { child = spawned },
    })
    await expect(refused).rejects.toThrow(/unknown device/)
    if (!child) throw new Error('expected the daemon to start')
    const exited = child
    const code = exited.exitCode ?? await new Promise<number | null>(done => exited.once('close', done))
    expect(code).toBe(1)
  })

  it('takes the flags of tnega daemon and refuses the ones it does not have yet', () => {
    const missing = spawnSync(goDaemonBinary(), ['--workspace', '.'], { encoding: 'utf8' })
    expect(missing.status).toBe(2)
    expect(missing.stderr).toContain('needs --server')
    const plain = spawnSync(goDaemonBinary(), ['--server', 'ws://example.com/daemon', '--token', 't'], { encoding: 'utf8' })
    expect(plain.stderr).toContain('refusing ws://example.com')
    const browser = spawnSync(goDaemonBinary(), ['--server', 'wss://example.com/daemon', '--browser'], { encoding: 'utf8' })
    expect(browser.stderr).toContain('--browser is not in the Go daemon yet')
  })
})

describe.skipIf(!canRunGoDaemon)('files', () => {
  it('refuses a workspace it did not announce', async () => {
    const dir = await tempDir()
    const { link } = await open([dir])
    await expect(link.call('fs/stat', { workspaceId: 'ws_other', path: 'a' })).rejects.toMatchObject({ rpcCode: RpcErrorCode.WORKSPACE_DENIED, code: 'WORKSPACE_DENIED' })
  })

  it('writes, reads, lists, renames and removes, with the platform error codes', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    await link.call('fs/write', { workspaceId: id, path: 'a/b.txt', data: encodeBytes(Buffer.from('hello 记')) })
    expect(await readFile(join(dir, 'a', 'b.txt'), 'utf8')).toBe('hello 记')
    expect(decodeBytes(await link.call('fs/read', { workspaceId: id, path: 'a/b.txt', start: 6, end: 9 })).toString('utf8')).toBe('记')
    expect(await link.call('fs/stat', { workspaceId: id, path: 'a/b.txt' })).toMatchObject({ kind: 'file', size: 9 })
    expect(await link.call('fs/stat', { workspaceId: id, path: 'nothing' })).toBeNull()
    expect(await link.call('fs/list', { workspaceId: id, path: 'a' })).toEqual([{ name: 'b.txt', kind: 'file' }])
    await link.call('fs/write', { workspaceId: id, path: 'a/b.txt', data: encodeBytes(Buffer.from('!')), mode: 'append' })
    expect(await readFile(join(dir, 'a', 'b.txt'), 'utf8')).toBe('hello 记!')
    await expect(link.call('fs/write', { workspaceId: id, path: 'a/b.txt', data: encodeBytes(Buffer.from('x')), mode: 'create' }))
      .rejects.toMatchObject({ name: 'FsError', code: 'FS_EXISTS' })
    await expect(link.call('fs/read', { workspaceId: id, path: 'missing.txt' })).rejects.toMatchObject({ code: 'ENOENT' })
    await link.call('fs/rename', { workspaceId: id, from: 'a/b.txt', to: 'c.txt' })
    await expect(link.call('fs/remove', { workspaceId: id, path: 'a' })).rejects.toMatchObject({ code: 'ERR_FS_EISDIR' })
    await link.call('fs/remove', { workspaceId: id, path: 'a', recursive: true })
    await link.call('fs/remove', { workspaceId: id, path: 'never-there' })
    expect(await link.call('fs/list', { workspaceId: id, path: '.' })).toEqual([{ name: 'c.txt', kind: 'file' }])
  })

  it.skipIf(!posix)('keeps a replaced file\'s permission bits', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    await writeFile(join(dir, 'run.sh'), 'old', { mode: 0o755 })
    await link.call('fs/write', { workspaceId: id, path: 'run.sh', data: encodeBytes(Buffer.from('new')) })
    expect(await link.call('fs/stat', { workspaceId: id, path: 'run.sh' })).toMatchObject({ mode: 0o755 })
  })

  it('fences paths: .., absolute names and symlinks out of the workspace', async () => {
    const dir = await tempDir()
    const outside = await tempDir()
    const { link, id } = await open([dir])
    await expect(link.call('fs/read', { workspaceId: id, path: '../x' })).rejects.toMatchObject({ name: 'PathSandboxError', code: 'FS_PATH_ESCAPES_WORKSPACE' })
    await expect(link.call('fs/write', { workspaceId: id, path: join(outside, 'x'), data: '' })).rejects.toMatchObject({ code: 'FS_PATH_ESCAPES_WORKSPACE' })
    await expect(link.call('fs/stat', { workspaceId: id, path: '  ' })).rejects.toMatchObject({ code: 'FS_PATH_INVALID' })
    if (posix) {
      await symlink(outside, join(dir, 'link'))
      await expect(link.call('fs/write', { workspaceId: id, path: 'link/x', data: '' })).rejects.toMatchObject({ code: 'FS_PATH_ESCAPES_WORKSPACE' })
      await mkdir(join(dir, 'real'))
      await symlink(join(dir, 'real'), join(dir, 'inner'))
      expect(await link.call('fs/resolve', { workspaceId: id, path: 'inner/new.txt' })).toBe(join(await link.call('fs/realRoot', { workspaceId: id }), 'real', 'new.txt'))
    }
  })

  it('serves ctx.fs through fs-remote', async () => {
    const dir = await tempDir()
    const { link } = await open([dir])
    const ctx = new Context()
    await ctx.plugin(fsRemote, { link })
    const fs = ctx.get('fs').workspace(dir)
    await fs.writeFile('n.txt', 'remote')
    expect(Buffer.from(await fs.readFile('n.txt')).toString('utf8')).toBe('remote')
    await ctx.fiber.dispose()
  })
})

describe.skipIf(!canRunGoDaemon)('commands', () => {
  it('runs a shell command in the workspace, streaming its output, with the bypass sandbox', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    const execution = remoteExecutionProvider(link, { workspaceId: id, sandbox: () => ({ mode: 'bypass' }) })
    const chunks: string[] = []
    const result = await execution.runShell({
      command: 'echo out-$TNEGA_X && echo err 1>&2 && exit 3',
      cwd: dir,
      env: { TNEGA_X: '42' },
      onOutput: chunk => { chunks.push(Buffer.from(chunk).toString('utf8')) },
    })
    expect(result).toMatchObject({ exitCode: 3, stdout: 'out-42\n', stderr: 'err\n' })
    expect(chunks.join('')).toContain('out-42')
  })

  it('caps stdout, times out and cancels', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    const execution = remoteExecutionProvider(link, { workspaceId: id, sandbox: () => ({ mode: 'bypass' }) })
    const capped = await execution.runProcess({ argv: [process.execPath, '-e', 'process.stdout.write("x".repeat(5000))'], cwd: dir, maxBuffer: 100 })
    expect(capped.stdout).toHaveLength(100)
    expect(capped.stdoutTruncated).toBe(true)
    await expect(execution.runShell({ command: 'sleep 5', cwd: dir, timeoutMs: 200 })).rejects.toThrow(/shell command timed out after 200ms/)
    const controller = new AbortController()
    const running = execution.runShell({ command: 'sleep 5', cwd: dir, signal: controller.signal })
    setTimeout(() => controller.abort(), 200)
    await expect(running).rejects.toThrow(/cancelled/)
  })

  it('refuses a cwd outside the workspace and a missing program like Node does', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    await expect(link.call('process/shell', { workspaceId: id, cwd: '/', command: 'true', sandbox: { mode: 'bypass' } }))
      .rejects.toMatchObject({ code: 'FS_PATH_ESCAPES_WORKSPACE' })
    const missing = await link.call('process/run', { workspaceId: id, cwd: dir, argv: ['tnega-no-such-program'], sandbox: { mode: 'bypass' } })
    expect(missing).toMatchObject({ exitCode: 1, stderr: 'spawn tnega-no-such-program ENOENT' })
  })

  it('answers a retried call with the first answer instead of running it twice', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    const params = { workspaceId: id, cwd: dir, command: 'echo x >> count.txt', sandbox: { mode: 'bypass' as const }, callId: 'call-1' }
    await link.call('process/shell', params)
    await link.call('process/shell', params)
    expect(await readFile(join(dir, 'count.txt'), 'utf8')).toBe('x\n')
  })

  it('confines a command to the sandbox, or refuses it when this host has none (fails closed)', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    const call = link.call('process/shell', { workspaceId: id, cwd: dir, command: 'echo hi > inside.txt && echo ok', sandbox: { mode: 'read-only' } })
    const outcome = await call.then(result => ({ result }), (error: unknown) => ({ error }))
    if ('error' in outcome) {
      expect(outcome.error).toMatchObject({ name: 'SandboxUnavailableError', code: 'SANDBOX_UNAVAILABLE' })
    } else {
      // Read-only: the write fails, so nothing is written.
      expect(outcome.result.exitCode).not.toBe(0)
      await expect(readFile(join(dir, 'inside.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    }
    // A call that names no sandbox runs read-only, never looser.
    const unnamed = await link.call('process/shell', { workspaceId: id, cwd: dir, command: 'echo hi > unnamed.txt' }).catch((error: unknown) => error)
    if (!(unnamed instanceof Error)) await expect(readFile(join(dir, 'unnamed.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(link.call('process/shell', { workspaceId: id, cwd: dir, command: 'true', sandbox: { mode: 'wide-open' as 'bypass' } }))
      .rejects.toMatchObject({ rpcCode: RpcErrorCode.INVALID_PARAMS })
  })

  it('runs a background process: tail, exit, kill', async () => {
    const dir = await tempDir()
    const { link, id } = await open([dir])
    const execution = remoteExecutionProvider(link, { workspaceId: id, sandbox: () => ({ mode: 'bypass' }) })
    const quick = await execution.startShell!({ command: 'echo started; exit 4', cwd: dir })
    expect(await quick.exited).toBe(4)
    expect(quick.output()).toContain('started')
    const slow = await execution.startProcess!({ argv: [process.execPath, '-e', 'console.log("up"); setInterval(() => {}, 1000)'], cwd: dir })
    await expect.poll(() => slow.output(), { timeout: 5_000 }).toContain('up')
    await slow.kill()
    expect(await slow.exited).toBeNull()
  })
})

describe.skipIf(!canRunGoDaemon)('http', () => {
  it('refuses private destinations unless the call allows them', async () => {
    const dir = await tempDir()
    const { link } = await open([dir])
    const server = createServer((_request, response) => { response.writeHead(200, { 'x-test': 'yes' }); response.end('served') })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    cleanups.push(() => new Promise<void>(done => server.close(() => done())))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    await expect(link.call('http/fetch', { url: `http://127.0.0.1:${port}/` })).rejects.toThrow(/must be public/)
    await expect(link.call('http/fetch', { url: 'http://localhost/' })).rejects.toThrow(/local name/)
    await expect(link.call('http/fetch', { url: 'file:///etc/passwd' })).rejects.toThrow(/unsupported protocol/)
    const fetched = await link.call('http/fetch', { url: `http://127.0.0.1:${port}/`, allowPrivate: true, maxBytes: 3 })
    expect(fetched).toMatchObject({ status: 200, ok: true, body: 'ser', truncated: true })
    expect(fetched.headers['x-test']).toBe('yes')
  })
})

describe.skipIf(!canRunGoDaemon || !posix)('terminals', () => {
  it('opens a terminal in the workspace, runs a command and replays it on attach', async () => {
    const dir = await tempDir()
    const { link } = await open([dir], { env: { SHELL: '/bin/sh' } })
    const ctx = new Context()
    await ctx.plugin(terminalRemote, { link })
    cleanups.push(() => ctx.fiber.dispose())
    const terminals = ctx.get('terminals')
    const info = await terminals.create(dir, { cols: 80, rows: 24 })
    expect(info).toMatchObject({ workspace: resolve(dir), cols: 80, rows: 24, title: 'sh' })
    let output = ''
    const detach = await terminals.attach(info.id, (event: TerminalEvent) => { if (event.type === 'data') output += event.data })
    await terminals.write(info.id, 'echo term-$((40+2))\n')
    await expect.poll(() => output, { timeout: 5_000 }).toContain('term-42')
    detach()
    let replay = ''
    const again = await terminals.attach(info.id, (event: TerminalEvent) => { if (event.type === 'data') replay += event.data })
    await expect.poll(() => replay).toContain('term-42')
    again()
    expect((await terminals.list(dir)).map(item => item.id)).toEqual([info.id])
    await expect(terminals.create(join(dir, '..'))).rejects.toThrow(/not inside a workspace/)
    await terminals.close(info.id)
    expect(await terminals.list()).toEqual([])
  })
})

/** Echoes each stdin line back upper-cased, says hello on stderr, exits on "bye". */
const ECHO = `
process.stderr.write('hello\\n')
let buffered = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffered += chunk
  let index
  while ((index = buffered.indexOf('\\n')) >= 0) {
    const line = buffered.slice(0, index)
    buffered = buffered.slice(index + 1)
    if (line === 'bye') process.exit(7)
    process.stdout.write(line.toUpperCase() + '\\n')
  }
})
`

describe.skipIf(!canRunGoDaemon)('pipes', () => {
  it('serves none unless asked', async () => {
    const dir = await tempDir()
    const { link } = await open([dir])
    expect(remotePipes(link)).toBeUndefined()
  })

  it('runs a process over stdin and stdout, in order, and reports its exit', async () => {
    const dir = await tempDir()
    const { link } = await open([dir], { pipes: true })
    const launch = remotePipes(link)
    if (!launch) throw new Error('expected pipes')
    let stdout = ''
    let stderr = ''
    let exit: string | undefined
    const piped = await launch({ argv: [process.execPath, '-e', ECHO], cwd: dir }, {
      onStdout: data => { stdout += data },
      onStderr: data => { stderr += data },
      onExit: reason => { exit = reason },
    })
    await piped.write('one\n')
    await piped.write('two\n')
    await expect.poll(() => stdout).toBe('ONE\nTWO\n')
    await expect.poll(() => stderr).toBe('hello\n')
    await piped.write('bye\n')
    await expect.poll(() => exit).toBe('exited with 7')
    await expect(launch({ argv: ['tnega-no-such-program'], cwd: dir }, { onStdout: () => undefined })).rejects.toThrow(/could not start tnega-no-such-program/)
    await expect(launch({ argv: [process.execPath, '-e', ''], cwd: await tempDir() }, { onStdout: () => undefined })).rejects.toThrow(/not inside a workspace/)
  })

  it('kills the process when the runtime closes it, without calling it an exit', async () => {
    const dir = await tempDir()
    const { link } = await open([dir], { pipes: true })
    const launch = remotePipes(link)
    if (!launch) throw new Error('expected pipes')
    let stdout = ''
    let exited = false
    const piped = await launch({ argv: [process.execPath, '-e', `${ECHO}\nprocess.stdout.write(String(process.pid) + '\\n')`], cwd: dir }, {
      onStdout: data => { stdout += data },
      onExit: () => { exited = true },
    })
    await expect.poll(() => stdout).toMatch(/^\d+\n$/)
    const pid = Number(stdout.trim())
    await piped.close()
    await expect.poll(() => {
      try { process.kill(pid, 0); return true } catch { return false }
    }).toBe(false)
    expect(exited).toBe(false)
  })
})

describe.skipIf(!canRunGoDaemon)('shutdown', () => {
  it('kills the background processes it started when it stops', async () => {
    const dir = await tempDir()
    const daemon = await startGoDaemon([dir])
    const { link } = daemon
    const execution = remoteExecutionProvider(link, { workspaceId: link.workspaces[0]!.id, sandbox: () => ({ mode: 'bypass' }) })
    const slow = await execution.startProcess!({ argv: [process.execPath, '-e', 'console.log(process.pid); setInterval(() => {}, 1000)'], cwd: dir })
    await expect.poll(() => slow.output(), { timeout: 5_000 }).toMatch(/\d+/)
    const pid = Number(slow.output().trim())
    await daemon.close()
    await expect.poll(() => {
      try { process.kill(pid, 0); return true } catch { return false }
    }, { timeout: 5_000 }).toBe(false)
  })
})
