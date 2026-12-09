// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { projectApi } from '../lib/project-api'
import type { ProjectRecord } from '../lib/project-types'
import { ProjectsPage } from './ProjectsPage'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const project = (id: string, updatedAt: number, extra: Partial<ProjectRecord> = {}): ProjectRecord =>
  ({ id, name: `Project ${id}`, coordinatorId: `c-${id}`, createdAt: updatedAt, updatedAt, ...extra })

it('lists every folder\'s projects newest first, says what needs you, and opens one in its folder', async () => {
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [project('other', 9, { goal: 'Ship the docs' })] })
  const onOpen = vi.fn()
  const onNewProject = vi.fn()
  const view = render(createElement(ProjectsPage, {
    workspaces: ['/a', '/b'],
    workspace: '/a',
    projects: [project('here', 5, { threads: { waiting: 1, failed: 0, working: 0 } }), project('old', 1, { archived: true })],
    onOpen,
    onNewProject,
  }))
  const list = view.getByRole('list', { name: 'Projects' })
  await waitFor(() => expect([...list.querySelectorAll('.projects-row-name')].map(node => node.textContent)).toEqual(['Project other', 'Project here']))
  expect(projectApi.list).toHaveBeenCalledWith('/b')
  expect(projectApi.list).not.toHaveBeenCalledWith('/a')
  // The goal is under the name; what needs you is a status word, with the whole name for screen readers.
  expect(view.getByText('Ship the docs')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Project here, 1 thread waiting on you' }))
  expect(onOpen).toHaveBeenCalledWith('/a', 'here')
  // Archived projects wait behind their own word; search narrows the list.
  fireEvent.click(view.getByRole('button', { name: '1 archived' }))
  expect(view.getByText('Project old')).toBeTruthy()
  fireEvent.change(view.getByRole('textbox', { name: 'Search projects' }), { target: { value: 'docs' } })
  expect([...list.querySelectorAll('.projects-row-name')].map(node => node.textContent)).toEqual(['Project other'])
  fireEvent.click(view.getByRole('button', { name: 'New project' }))
  expect(onNewProject).toHaveBeenCalled()
})
