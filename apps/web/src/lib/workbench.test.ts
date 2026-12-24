import { describe, expect, it } from 'vitest'
import { BOARD_KEY, closeDoc, closeTool, enterProject, INITIAL_WORKBENCH, LAUNCHER, openDoc, openSideChat, openTool, SIDE_CHAT_KEY, persisted, restore, select, toggle } from './workbench'

describe('workbench state', () => {
  it('opens tools, focusing a path for files and changes', () => {
    const first = openTool(INITIAL_WORKBENCH, 'changes', 'src/a.ts')
    expect(first).toMatchObject({ open: true, active: 'changes', focus: { tool: 'changes', path: 'src/a.ts', nonce: 1 } })
    const again = openTool(first, 'changes', 'src/a.ts')
    expect(again.focus?.nonce).toBe(2)
    expect(openTool(again, 'terminal').focus).toEqual(again.focus)
    expect(toggle(again).open).toBe(false)
    expect(toggle(toggle(again))).toMatchObject({ open: true, active: 'changes' })
  })

  it('opens each document once and closes back to a neighbour', () => {
    let state = openDoc(INITIAL_WORKBENCH, { kind: 'preview', path: 'report.docx' })
    state = openDoc(state, { kind: 'subagent', id: 'a1', label: 'Research' })
    state = openDoc(state, { kind: 'preview', path: 'report.docx' })
    expect(state.docs.map(doc => doc.key)).toEqual(['preview:report.docx', 'subagent:a1'])
    expect(state.active).toBe('preview:report.docx')

    state = select(state, 'subagent:a1')
    state = closeDoc(state, 'subagent:a1')
    expect(state.active).toBe('preview:report.docx')
    state = closeDoc(state, 'preview:report.docx', 'browser')
    expect(state).toMatchObject({ active: 'browser', docs: [] })
    expect(select(state, 'subagent:gone')).toBe(state)
  })

  it('starts with no tab, opens tool tabs in order and closes them back to a neighbour or the launcher', () => {
    expect(INITIAL_WORKBENCH).toMatchObject({ active: LAUNCHER, tools: [] })
    let state = openTool(INITIAL_WORKBENCH, 'changes')
    state = openTool(state, 'files')
    state = select(state, 'changes')
    expect(state).toMatchObject({ active: 'changes', tools: ['changes', 'files'] })
    // Context is Overview's report, never a tab of its own.
    expect(select(state, 'context').tools).toEqual(['changes', 'files'])
    state = closeTool(state, 'changes')
    expect(state).toMatchObject({ active: 'files', tools: ['files'] })
    // Closing a tab behind the shown one keeps the shown one.
    const behind = closeTool(openTool(state, 'memory'), 'files')
    expect(behind).toMatchObject({ active: 'memory', tools: ['memory'] })
    expect(closeTool(behind, 'memory')).toMatchObject({ active: LAUNCHER, tools: [] })
    // With no tool left, a document is next; in a project the board is.
    const withDoc = openTool(openDoc(INITIAL_WORKBENCH, { kind: 'preview', path: 'a.pdf' }), 'files')
    expect(closeTool(withDoc, 'files').active).toBe('preview:a.pdf')
    expect(closeTool(withDoc, 'files', BOARD_KEY).active).toBe(BOARD_KEY)
    // Closing Overview while its Context report shows closes the report too.
    expect(closeTool(select(openTool(INITIAL_WORKBENCH, 'overview'), 'context'), 'overview').active).toBe(LAUNCHER)
    expect(closeTool(state, 'browser')).toBe(state)
  })

  it('remembers the open flag and the tool tabs across reloads, not documents', () => {
    const state = openDoc(openTool(INITIAL_WORKBENCH, 'terminal'), { kind: 'preview', path: 'a.pdf' })
    expect(persisted(state)).toEqual({ open: true, active: 'terminal', tools: ['terminal'] })
    expect(persisted(select(openTool(state, 'overview'), 'context'))).toEqual({ open: true, active: 'overview', tools: ['terminal', 'overview'] })
    expect(restore({ open: true, active: 'terminal', tools: ['files', 'terminal'] })).toEqual({ open: true, active: 'terminal', tools: ['files', 'terminal'], docs: [] })
    // An unknown or closed tool falls back to the last tab; Context and repeats are dropped.
    expect(restore({ open: true, active: 'memory', tools: ['files', 'context', 'files', 'nope'] })).toEqual({ open: true, active: 'files', tools: ['files'], docs: [] })
    // Saved before tabs could close: no tabs, so the launcher.
    expect(restore({ open: true, active: 'terminal' })).toEqual({ open: true, active: LAUNCHER, tools: [], docs: [] })
    expect(restore({ open: 'yes', active: 'nope' })).toEqual(INITIAL_WORKBENCH)
    expect(restore(null)).toEqual(INITIAL_WORKBENCH)
  })
})

describe('workbench in a project', () => {
  it('opens one exchange tab for either direction and removes it when leaving a project', () => {
    const first = openDoc(INITIAL_WORKBENCH, { kind: 'exchange', firstId: 'c', secondId: 'a', label: 'C ↔ A' })
    const again = openDoc(first, { kind: 'exchange', firstId: 'a', secondId: 'c', label: 'A ↔ C' })
    expect(again.docs).toHaveLength(1)
    expect(again.active).toBe(first.active)
    expect(closeDoc(again, again.active, BOARD_KEY).active).toBe(BOARD_KEY)
    expect(enterProject(again, undefined, 'p')).toMatchObject({ docs: [], active: LAUNCHER })
    expect(enterProject(openTool(again, 'files'), undefined, 'p')).toMatchObject({ docs: [], active: 'files' })
  })
  it('shows the Board when entering a project and drops another project\'s threads', () => {
    let state = openDoc(INITIAL_WORKBENCH, { kind: 'preview', path: 'a.docx' })
    state = enterProject(state, 'p1', undefined)
    expect(state).toMatchObject({ open: true, active: BOARD_KEY })
    state = openDoc(state, { kind: 'thread', id: 't1', label: 'Compare' })
    expect(state.active).toBe('thread:t1')
    // Re-entering the same project keeps the open thread.
    expect(enterProject(state, 'p1', 'p1')).toBe(state)
    const other = enterProject(state, 'p2', 'p1')
    expect(other.docs.map(doc => doc.key)).toEqual(['preview:a.docx'])
    expect(other.active).toBe(BOARD_KEY)
  })
  it('on a phone picks the Board but leaves the sheet folded, so the room shows first', () => {
    const state = enterProject(INITIAL_WORKBENCH, 'p1', undefined, true)
    expect(state).toMatchObject({ open: false, active: BOARD_KEY })
    // The header's Workbench button then opens straight onto the Board.
    expect(toggle(state)).toMatchObject({ open: true, active: BOARD_KEY })
  })

  it('leaves project tabs behind when going back to sessions', () => {
    let state = enterProject(INITIAL_WORKBENCH, 'p1', undefined)
    state = openDoc(state, { kind: 'settings', label: 'Settings' })
    state = enterProject(state, undefined, 'p1')
    expect(state.docs).toEqual([])
    expect(state.active).toBe(LAUNCHER)
  })

  it('selects project tabs, keeps thread labels current and closes threads back to the Board', () => {
    let state = enterProject(INITIAL_WORKBENCH, 'p1', undefined)
    state = select(state, 'project:routines')
    expect(state.active).toBe('project:routines')
    state = openDoc(state, { kind: 'thread', id: 't1', label: 'Draft' })
    state = openDoc(state, { kind: 'thread', id: 't1', label: 'Draft notes' })
    expect(state.docs.map(doc => doc.kind === 'thread' && doc.label)).toEqual(['Draft notes'])
    state = closeDoc(state, 'thread:t1', BOARD_KEY)
    expect(state.active).toBe(BOARD_KEY)
  })
})

describe('temporary chat tab', () => {
  it('opens once, asks each /btw question once, and survives entering a project', () => {
    const opened = openSideChat(INITIAL_WORKBENCH)
    expect(opened).toMatchObject({ open: true, active: SIDE_CHAT_KEY })
    expect(opened.docs).toEqual([{ key: SIDE_CHAT_KEY, kind: 'sidechat', label: 'Temporary chat' }])

    const first = openSideChat(opened, { question: 'what is it doing?', session: { id: 's1', title: 'Fix parser' } })
    expect(first.docs).toHaveLength(1)
    expect(first.docs[0]).toMatchObject({ ask: { question: 'what is it doing?', session: { id: 's1' }, nonce: 1 } })
    // Showing the chat again does not ask again.
    expect(openSideChat(openTool(first, 'files')).docs[0]).toMatchObject({ ask: { nonce: 1 } })
    // The same question twice is asked twice.
    expect(openSideChat(first, { question: 'what is it doing?' }).docs[0]).toMatchObject({ ask: { nonce: 2 } })

    const inProject = enterProject(first, 'p1', undefined)
    expect(inProject.docs.map(doc => doc.key)).toEqual([SIDE_CHAT_KEY])
    expect(closeDoc(first, SIDE_CHAT_KEY).docs).toEqual([])
  })
})

it('opens an artifact once, as its own tab', () => {
  const opened = openDoc(openDoc(INITIAL_WORKBENCH, { kind: 'library', id: 'a1', label: 'Cost report' }), { kind: 'library', id: 'a1', label: 'Cost report v2' })
  expect(opened.docs.filter(doc => doc.kind === 'library')).toEqual([{ kind: 'library', id: 'a1', label: 'Cost report v2', key: 'library:a1' }])
  expect(opened.active).toBe('library:a1')
})
