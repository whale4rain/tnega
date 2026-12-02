import { createServer, request } from 'node:https'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { clientTlsOptions, createRootCertificate, ensureNodeTls, issueNodeCertificate, memoryNodeTls, peerRole, readNodeTls, serverTlsOptions, type NodeTls } from '../src/index.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** An agent door that answers with the caller's role. */
async function door(tls: NodeTls): Promise<number> {
  const server = createServer(serverTlsOptions(tls), (req, res) => { res.end(peerRole(req.socket) ?? 'none') })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => new Promise(done => { server.close(() => done()) }))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return address.port
}

function get(port: number, options: object): Promise<string> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/', ...options }, res => {
      let body = ''
      res.on('data', chunk => { body += String(chunk) })
      res.on('end', () => done(body))
    })
    req.on('error', fail)
    req.end()
  })
}

it('lets a peer with a certificate from the CA in, and tells its role', async () => {
  const tls = memoryNodeTls()
  const port = await door(tls.agent)
  expect(await get(port, clientTlsOptions(tls.gateway, 'agent'))).toBe('gateway')
  expect(await get(port, clientTlsOptions(tls.agent, 'agent'))).toBe('agent')
})

it('refuses a caller with no certificate, or one from another CA', async () => {
  const tls = memoryNodeTls()
  const port = await door(tls.agent)
  await expect(get(port, { ca: tls.agent.ca })).rejects.toThrow()
  const other = createRootCertificate('elsewhere')
  const stranger = issueNodeCertificate(other, 'gateway')
  await expect(get(port, { ca: tls.agent.ca, cert: stranger.certificatePem, key: stranger.keyPem })).rejects.toThrow()
})

it('checks that the door it dials is an agent node, not any holder of a certificate', async () => {
  const tls = memoryNodeTls()
  const port = await door(tls.gateway)
  await expect(get(port, clientTlsOptions(tls.gateway, 'agent'))).rejects.toThrow(/not a agent/u)
})

it('writes the CA and each role\'s certificate once, keys owner-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-mtls-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  expect((await ensureNodeTls(dir)).created).toEqual(['ca.pem', 'gateway.pem', 'agent.pem'])
  const first = await readNodeTls(dir, 'agent')
  expect((await ensureNodeTls(dir)).created).toEqual([])
  expect(await readNodeTls(dir, 'agent')).toEqual(first)
  if (process.platform !== 'win32') expect((await stat(join(dir, 'ca-key.pem'))).mode & 0o777).toBe(0o600)
  await expect(readNodeTls(join(dir, 'missing'), 'gateway')).rejects.toThrow(/tnega server init/u)
})
