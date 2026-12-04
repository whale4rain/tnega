import { expect, it, vi } from 'vitest'
import { createClient } from '../src/api.js'
import { isRemoteWorkspace, parseWorkspace, remoteWorkspace, routeRequest, routingFetch } from '../src/remote.js'

it('names a workspace on a linked server and reads it back', () => {
  const key = remoteWorkspace('srv-1', '/home/ada/app')
  expect(key).toBe('@srv-1:/home/ada/app')
  expect(parseWorkspace(key)).toEqual({ server: 'srv-1', path: '/home/ada/app' })
  expect(parseWorkspace('/home/me/code')).toEqual({ path: '/home/me/code' })
  expect(parseWorkspace('C:\\Users\\me')).toEqual({ path: 'C:\\Users\\me' })
  expect(parseWorkspace(remoteWorkspace('s', 'C:\\work'))).toEqual({ server: 's', path: 'C:\\work' })
  expect(isRemoteWorkspace(key)).toBe(true)
  expect(isRemoteWorkspace('/home/me')).toBe(false)
})

it('routes only requests whose workspace is on a server', () => {
  expect(routeRequest('/api/sessions?workspace=%2Fhome%2Fme')).toBe('/api/sessions?workspace=%2Fhome%2Fme')
  expect(routeRequest('/api/config')).toBe('/api/config')
  expect(routeRequest(`/api/sessions/abc/runs?workspace=${encodeURIComponent('@srv:/home/ada')}&x=1`))
    .toBe('/api/remote/srv/api/sessions/abc/runs?workspace=%2Fhome%2Fada&x=1')
  expect(routeRequest('https://elsewhere/api/sessions?workspace=%40srv%3A%2Fx')).toBe('https://elsewhere/api/sessions?workspace=%40srv%3A%2Fx')
})

it('sends a client call for a server workspace through the host', async () => {
  const seen: string[] = []
  const base = vi.fn(async (input: string | URL | Request) => {
    seen.push(String(input))
    return new Response(JSON.stringify({ sessions: [] }), { headers: { 'content-type': 'application/json' } })
  })
  const { api } = createClient({ fetch: routingFetch(base) })
  await api.sessions(remoteWorkspace('srv', '/home/ada'))
  await api.sessions('/home/me')
  expect(seen).toEqual(['/api/remote/srv/api/sessions?workspace=%2Fhome%2Fada', '/api/sessions?workspace=%2Fhome%2Fme'])
})
