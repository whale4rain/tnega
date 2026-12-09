import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { leaseKeys, type NodeInfo } from '@tnega/leases'
import { ownerKey, placeKey, servingNodes } from '../src/index.js'

const node = (id: string, extra: Partial<NodeInfo> = {}): NodeInfo => ({ id, internalUrl: `https://${id}:8766`, role: 'agent', draining: false, ...extra })

it('keys a workspace request by the person\'s box for that workspace', () => {
  const folder = resolve('/srv/members/mia/app')
  const key = ownerKey(new URL(`http://x/api/sessions/s1/runs?workspace=${encodeURIComponent(folder)}`), 'acc-1')
  // The box pool's key for the person's own box in that folder: a run and its box meet on one node.
  expect(key).toBe(leaseKeys.box('acc-1', folder))
  expect(ownerKey(new URL(`http://x/api/files?workspace=${encodeURIComponent(folder)}`), 'acc-1')).toBe(key)
  // Another spelling of the same folder is the same key, so it reaches the same node.
  expect(ownerKey(new URL(`http://x/api/files?workspace=${encodeURIComponent(`${folder}/`)}`), 'acc-1')).toBe(key)
  expect(ownerKey(new URL(`http://x/api/files?workspace=${encodeURIComponent(`${folder}/../app`)}`), 'acc-1')).toBe(key)
})

it('needs no owner without a workspace, a signed-in person, or outside the API', () => {
  expect(ownerKey(new URL('http://x/api/config'), 'acc-1')).toBeUndefined()
  expect(ownerKey(new URL('http://x/api/sessions?workspace=/w'), undefined)).toBeUndefined()
  expect(ownerKey(new URL('http://x/index.html?workspace=/w'), 'acc-1')).toBeUndefined()
})

it('places a key on the same serving node every time, and moves only that key when its node goes', () => {
  const nodes = [node('a'), node('b'), node('c')]
  const keys = Array.from({ length: 60 }, (_, i) => `box:acc/w${i}/`)
  const before = keys.map(key => placeKey(key, nodes)?.id)
  expect(keys.map(key => placeKey(key, [...nodes].reverse())?.id)).toEqual(before)
  expect(new Set(before)).toEqual(new Set(['a', 'b', 'c']))
  const after = keys.map(key => placeKey(key, nodes.filter(entry => entry.id !== 'b'))?.id)
  keys.forEach((_, i) => {
    if (before[i] !== 'b') expect(after[i]).toBe(before[i])
    else expect(after[i]).not.toBe('b')
  })
})

it('never places work on a gateway, a draining node or one with no private door', () => {
  const nodes = [node('g', { role: 'gateway' }), node('d', { draining: true }), node('x', { internalUrl: '' })]
  expect(servingNodes(nodes)).toEqual([])
  expect(placeKey('k', nodes)).toBeUndefined()
  expect(placeKey('k', [...nodes, node('all', { role: 'all' })])?.id).toBe('all')
})
