// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it } from 'vitest'
import { ApprovalCard } from './Conversation'

afterEach(cleanup)

type Answer = [allow: boolean, once: boolean | undefined]

it('shows the whole shell command and the working directory before approval', () => {
  const command = `echo ${'x'.repeat(2500)}; Remove-Item important.txt`
  const view = render(createElement(ApprovalCard, {
    approval: { id: 'approval', tool: 'shell', input: JSON.stringify({ command, cwd: 'important-folder', timeoutMs: 90000 }) },
    onAnswer: () => {},
  }))
  const text = view.getByRole('alertdialog', { name: 'Permission request' }).textContent
  expect(text).toContain('Run this command?')
  expect(text).toContain(command)
  expect(text).toContain('important-folder')
  expect(text).toContain('90000')
})

it('says when a CodeMode script made the call', () => {
  const view = render(createElement(ApprovalCard, {
    approval: { id: 'approval', tool: 'shell', input: JSON.stringify({ command: 'npm test' }), via: 'run_code' },
    onAnswer: () => {},
  }))
  expect(view.getByRole('alertdialog').textContent).toContain('A CodeMode script made this call.')
})

it('offers the Session-long grant as its own answer, and Yes allows only this call', () => {
  const answers: Answer[] = []
  const approval = {
    id: 'approval',
    tool: 'computer_screenshot',
    input: JSON.stringify({ window_id: 7 }),
    grant: { scope: 'computer:app:notepad.exe', label: 'see and use notepad.exe' },
  }
  const view = render(createElement(ApprovalCard, { approval, onAnswer: (allow, once) => answers.push([allow, once]) }))
  expect(view.getByRole('alertdialog').textContent).toContain('Let tnega see and use notepad.exe?')
  fireEvent.click(view.getByRole('button', { name: 'Yes' }))
  fireEvent.click(view.getByRole('button', { name: 'Yes, and see and use notepad.exe from now on' }))
  expect(answers).toEqual([[true, true], [true, undefined]])
})

it('shows the risk the agent flagged, and the number keys answer', () => {
  const answers: Answer[] = []
  const view = render(createElement(ApprovalCard, {
    approval: {
      id: 'approval',
      tool: 'computer_click',
      input: JSON.stringify({ window_id: 7, element_token: 's1:4', risk: 'Empties the trash for good' }),
      reason: 'Empties the trash for good',
    },
    onAnswer: (allow, once) => answers.push([allow, once]),
  }))
  const text = view.getByRole('alertdialog').textContent
  expect(text).toContain('Flagged a risk')
  expect(text).toContain('The agent flagged a risk: Empties the trash for good')
  // No grant: two answers, numbered.
  expect(view.getAllByRole('button')).toHaveLength(2)
  fireEvent.keyDown(view.getByRole('button', { name: 'Yes' }), { key: '1' })
  expect(answers).toEqual([[true, false]])
})

it('takes focus on its first answer, moves with the arrows, and denies on Escape', () => {
  const answers: Answer[] = []
  const view = render(createElement(ApprovalCard, {
    approval: { id: 'approval', tool: 'shell', input: JSON.stringify({ command: 'npm test', cwd: 'scratch' }) },
    onAnswer: (allow, once) => answers.push([allow, once]),
  }))
  expect(view.getByText('in scratch')).toBeTruthy()
  const yes = view.getByRole('button', { name: 'Yes' })
  expect(document.activeElement).toBe(yes)
  fireEvent.keyDown(yes, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(view.getByRole('button', { name: 'No, tell tnega what to do instead' }))
  fireEvent.keyDown(yes, { key: 'Escape' })
  expect(answers).toEqual([[false, undefined]])
})

it('leaves focus where it is outside the chat, and ignores keys with a modifier', () => {
  const answers: Answer[] = []
  const terminal = document.createElement('textarea')
  document.body.append(terminal)
  terminal.focus()
  const view = render(createElement(ApprovalCard, {
    approval: { id: 'approval', tool: 'shell', input: JSON.stringify({ command: 'rm -rf build' }) },
    onAnswer: (allow, once) => answers.push([allow, once]),
  }))
  expect(document.activeElement).toBe(terminal)
  fireEvent.keyDown(view.getByRole('button', { name: 'Yes' }), { key: '1', ctrlKey: true })
  expect(answers).toEqual([])
  terminal.remove()
})
