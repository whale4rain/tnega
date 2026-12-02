import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TLSSocket, type ConnectionOptions, type PeerCertificate, type TlsOptions } from 'node:tls'
import type { Socket } from 'node:net'
import { createRootCertificate, issueNodeCertificate, type KeyPairPem } from './x509.js'

export { createRootCertificate, issueHostCertificate, issueNodeCertificate, type KeyPairPem } from './x509.js'

/**
 * `@tnega/mtls`: the server's private network (v2 gateway design §2.1, §2.9).
 * Gateways and agent nodes speak HTTPS to each other with certificates from
 * one private CA; each certificate names its holder's role in its
 * organizational unit. A peer is trusted for what its role allows, never for
 * a header it sends: an agent node reads the signed-in person from
 * `x-tnega-principal` only on a connection whose certificate says `gateway`.
 */

/** Roles a node certificate can name. */
export type NodeCertRole = 'gateway' | 'agent'

/** One process's view of the private network: the CA it trusts and its own certificate. */
export interface NodeTls {
  ca: string
  cert: string
  key: string
}

/** Options for a door that only processes with a certificate from the CA may reach. */
export function serverTlsOptions(tls: NodeTls): TlsOptions {
  return { ca: tls.ca, cert: tls.cert, key: tls.key, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }
}

/**
 * Options for dialling a peer: our certificate, the CA, and a check that the
 * peer's certificate names `role` (instead of a host name, so a node can move).
 */
export function clientTlsOptions(tls: NodeTls, role: NodeCertRole): ConnectionOptions {
  return {
    ca: tls.ca,
    cert: tls.cert,
    key: tls.key,
    minVersion: 'TLSv1.3',
    checkServerIdentity: (_host: string, cert: PeerCertificate) => certRole(cert) === role
      ? undefined
      : new Error(`the peer's certificate is not a ${role}'s`),
  }
}

function certRole(cert: PeerCertificate): NodeCertRole | undefined {
  const unit: unknown = Reflect.get(cert.subject, 'OU')
  const value = Array.isArray(unit) ? unit[0] : unit
  return value === 'gateway' || value === 'agent' ? value : undefined
}

/** The role of the peer on this connection: only for a verified certificate from the CA. */
export function peerRole(socket: Socket): NodeCertRole | undefined {
  if (!(socket instanceof TLSSocket) || !socket.authorized) return undefined
  return certRole(socket.getPeerCertificate())
}

const FILES = {
  ca: 'ca.pem',
  caKey: 'ca-key.pem',
  cert: (role: NodeCertRole) => `${role}.pem`,
  key: (role: NodeCertRole) => `${role}-key.pem`,
}

async function exists(file: string): Promise<boolean> {
  return readFile(file).then(() => true, () => false)
}

async function ownerOnly(file: string, text: string): Promise<void> {
  await writeFile(file, text, { encoding: 'utf8', mode: 0o600 })
  await chmod(file, 0o600)
}

/**
 * Make the private CA and one certificate per role in `dir`, keeping what is
 * there (`tnega server init`). The CA key stays in `dir` to issue more later;
 * copy only a role's files to the machines that run it.
 */
export async function ensureNodeTls(dir: string, roles: readonly NodeCertRole[] = ['gateway', 'agent']): Promise<{ created: string[] }> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const created: string[] = []
  let root: KeyPairPem
  if (await exists(join(dir, FILES.ca)) && await exists(join(dir, FILES.caKey))) {
    root = { certificatePem: await readFile(join(dir, FILES.ca), 'utf8'), keyPem: await readFile(join(dir, FILES.caKey), 'utf8') }
  } else {
    root = createRootCertificate('tnega private network')
    await ownerOnly(join(dir, FILES.caKey), root.keyPem)
    await writeFile(join(dir, FILES.ca), root.certificatePem, 'utf8')
    created.push(FILES.ca)
  }
  for (const role of roles) {
    if (await exists(join(dir, FILES.cert(role))) && await exists(join(dir, FILES.key(role)))) continue
    const pair = issueNodeCertificate(root, role)
    await ownerOnly(join(dir, FILES.key(role)), pair.keyPem)
    await writeFile(join(dir, FILES.cert(role)), pair.certificatePem, 'utf8')
    created.push(FILES.cert(role))
  }
  return { created }
}

/** A role's certificate and the CA from `dir`, as {@link ensureNodeTls} wrote them. */
export async function readNodeTls(dir: string, role: NodeCertRole): Promise<NodeTls> {
  const read = (name: string): Promise<string> => readFile(join(dir, name), 'utf8').catch(() => {
    throw new Error(`no ${join(dir, name)}: run tnega server init to make the private network's certificates`)
  })
  return { ca: await read(FILES.ca), cert: await read(FILES.cert(role)), key: await read(FILES.key(role)) }
}

/** A CA and a certificate per role, in memory (tests, and `--role all` never needs them). */
export function memoryNodeTls(): Record<NodeCertRole, NodeTls> & { root: KeyPairPem } {
  const root = createRootCertificate('tnega private network')
  const issue = (role: NodeCertRole): NodeTls => {
    const pair = issueNodeCertificate(root, role)
    return { ca: root.certificatePem, cert: pair.certificatePem, key: pair.keyPem }
  }
  return { root, gateway: issue('gateway'), agent: issue('agent') }
}

export const name = '@tnega/mtls'
