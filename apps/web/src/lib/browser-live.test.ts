import { describe, expect, it } from 'vitest'
import { drawnRect, keyInput, nearestZoom, parseLiveFrame, pointAt, stepZoom, wheelDelta, zoomKey } from './browser-live'

const key = (key: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) =>
  keyInput({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods })

describe('browser live view', () => {
  it('types characters and presses named keys and shortcuts', () => {
    expect(key('a')).toEqual({ kind: 'text', text: 'a' })
    expect(key('A', { shiftKey: true })).toEqual({ kind: 'text', text: 'A' })
    expect(key('Enter')).toEqual({ kind: 'key', key: 'Enter' })
    expect(key('a', { ctrlKey: true })).toEqual({ kind: 'key', key: 'Control+a' })
    expect(key('ArrowLeft', { shiftKey: true })).toEqual({ kind: 'key', key: 'Shift+ArrowLeft' })
    expect(key('Shift')).toBeUndefined()
  })

  it('maps pointer positions to fractions of the frame', () => {
    expect(pointAt({ clientX: 150, clientY: 75 }, { left: 100, top: 50, width: 200, height: 100 })).toEqual({ x: 0.25, y: 0.25 })
    expect(pointAt({ clientX: 0, clientY: 999 }, { left: 100, top: 50, width: 200, height: 100 })).toEqual({ x: 0, y: 1 })
  })

  it('parses frame and state events and ignores the rest', () => {
    expect(parseLiveFrame('event: frame\ndata: {"type":"frame","data":"abc","width":1280,"height":800}')).toEqual({ type: 'frame', data: 'abc', width: 1280, height: 800 })
    expect(parseLiveFrame('data: {"type":"state","url":"http://localhost:5173/","title":"App"}')).toEqual({ type: 'state', url: 'http://localhost:5173/', title: 'App' })
    expect(parseLiveFrame('data: {"type":"other"}')).toBeUndefined()
    expect(parseLiveFrame('data: not json')).toBeUndefined()
  })
})

describe('picked elements', () => {
  const element = { url: 'http://localhost:5173/', tag: 'button', selector: '#add', text: 'Add item', html: '<button id="add">Add item</button>' }

  it('labels, describes and parses back what the user picked', async () => {
    const { describePicked, pickedLabel, splitPickedContext, parsePickResult } = await import('./browser-live')
    expect(pickedLabel(element)).toBe('<button> Add item')
    const block = describePicked(element)
    expect(block.split('\n')[0]).toBe('[Selected element on http://localhost:5173/]')
    const { contexts, rest } = splitPickedContext(`${block}\n\nMake it blue`)
    expect(contexts).toEqual([{ label: '<button> Add item', text: block }])
    expect(rest).toBe('Make it blue')
    expect(splitPickedContext('just text')).toEqual({ contexts: [], rest: 'just text' })
    expect(parsePickResult({ element, image: { data: 'abc' } })).toEqual({ element, image: { mediaType: 'image/jpeg', data: 'abc' } })
    expect(parsePickResult({ cancelled: true })).toBeUndefined()
  })
})

describe('zoom, sideways scrolling and fixed sizes in the web view', () => {
  it('steps zoom like a browser and snaps a pinch to the nearest step', () => {
    expect(stepZoom(1, 'in')).toBe(1.1)
    expect(stepZoom(1, 'out')).toBe(0.9)
    expect(stepZoom(1.2, 'in')).toBe(1.25)
    expect(stepZoom(3, 'in')).toBe(3)
    expect(stepZoom(0.25, 'out')).toBe(0.25)
    expect(stepZoom(1.75, 'reset')).toBe(1)
    expect(nearestZoom(1.6)).toBe(1.5)
  })

  it('reads Ctrl or Cmd with + − 0 as zoom, and nothing else', () => {
    const mods = { ctrlKey: true, metaKey: false, altKey: false }
    expect(zoomKey({ key: '=', ...mods })).toBe('in')
    expect(zoomKey({ key: '-', ...mods })).toBe('out')
    expect(zoomKey({ key: '0', ...mods, ctrlKey: false, metaKey: true })).toBe('reset')
    expect(zoomKey({ key: '=', ...mods, ctrlKey: false })).toBeUndefined()
    expect(zoomKey({ key: 'a', ...mods })).toBeUndefined()
  })

  it('scrolls sideways with Shift and the mouse wheel, and counts lines as pixels', () => {
    expect(wheelDelta({ deltaX: 0, deltaY: 100, deltaMode: 0, shiftKey: true })).toEqual({ deltaX: 100, deltaY: 0 })
    expect(wheelDelta({ deltaX: 30, deltaY: 0, deltaMode: 0, shiftKey: false })).toEqual({ deltaX: 30, deltaY: 0 })
    expect(wheelDelta({ deltaX: 0, deltaY: 3, deltaMode: 1, shiftKey: false })).toEqual({ deltaX: 0, deltaY: 120 })
  })

  it('maps clicks onto the picture where it is drawn, not the whole element', () => {
    // A 375 × 812 page shown in an 800 × 600 card: drawn 277 px wide at the left.
    const drawn = drawnRect({ left: 0, top: 0, width: 800, height: 600 }, { width: 375, height: 812 })
    expect(drawn.height).toBe(600)
    expect(Math.round(drawn.width)).toBe(277)
    expect(pointAt({ clientX: drawn.width / 2, clientY: 300 }, drawn)).toEqual({ x: 0.5, y: 0.5 })
  })

  it('keeps the size the agent set on a tab', () => {
    const event = parseLiveFrame(`data: ${JSON.stringify({ type: 'tabs', tabs: [{ id: 't1', url: 'a', title: '', active: true, size: { width: 375, height: 812 } }, { id: 't2', url: 'b', title: '', active: false }] })}`)
    expect(event).toEqual({ type: 'tabs', tabs: [
      { id: 't1', url: 'a', title: '', active: true, size: { width: 375, height: 812 } },
      { id: 't2', url: 'b', title: '', active: false },
    ] })
  })
})
