import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    memory: MemoryService
  }
}

export type MemoryScope = 'global' | 'project'

export const MAX_GLOBAL_MEMORY_CHARS = 4_000
export const MAX_PROJECT_MEMORY_CHARS = 4_000
/** One topic file, frontmatter included. */
export const MAX_MEMORY_FILE_CHARS = 8_000
/** Topic files per scope; the core file does not count. */
export const MAX_MEMORY_FILES = 200
/** The core file of a scope: always loaded in full. Every other path is a topic file. */
export const MEMORY_CORE = 'MEMORY.md'

export type MemoryErrorCode = 'MEMORY_INVALID' | 'MEMORY_FULL' | 'MEMORY_FAILED' | 'MEMORY_NOT_FOUND'

export class MemoryError extends Error {
  override name = 'MemoryError'

  constructor(message: string, readonly code: MemoryErrorCode, options?: ErrorOptions) {
    super(message, options)
  }
}

/** Who made a change; kept in the scope's history, never trusted as authority. */
export type MemoryAuthor = 'user' | 'agent' | 'compaction' | 'dream' | (string & {})

export interface MemoryFileInfo {
  /** Relative, `/`-separated path inside the scope's folder, ending in `.md`. */
  path: string
  /** The frontmatter `description`: one line saying when to read the file. */
  description: string
  /** The frontmatter `updated` date (YYYY-MM-DD), stamped by the provider. */
  updated?: string
  size: number
}

export interface MemoryHistoryEntry {
  /** ISO time of the change. */
  at: string
  by: MemoryAuthor
  op: 'create' | 'write' | 'edit' | 'delete'
  path: string
  /** Short content hashes, `null` where the file did not exist. */
  before: string | null
  after: string | null
}

export interface MemoryWriteOptions {
  author: MemoryAuthor
}

export interface MemoryTopic {
  description: string
  body: string
  updated?: string
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/

/** Split a topic file into its frontmatter fields and body. Unknown fields are ignored. */
export function parseMemoryFile(text: string): MemoryTopic {
  const match = FRONTMATTER.exec(text)
  if (!match) return { description: '', body: text }
  const fields = new Map<string, string>()
  for (const line of match[1]!.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon > 0) fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
  }
  const updated = fields.get('updated')
  return { description: fields.get('description') ?? '', body: text.slice(match[0].length), ...(updated ? { updated } : {}) }
}

/** The text a provider stores for a topic file: frontmatter it owns, then the body. */
export function formatMemoryFile(topic: MemoryTopic): string {
  const lines = ['---', `description: ${topic.description}`]
  if (topic.updated) lines.push(`updated: ${topic.updated}`)
  lines.push('---')
  return `${lines.join('\n')}\n${topic.body.replace(/^\n+/, '').replace(/\s+$/, '')}\n`
}

/**
 * Check and normalise a path inside a memory folder. Rejects anything that
 * could leave the folder or hide from the index: absolute paths, `..`, hidden
 * segments, backslashes and non-Markdown files. At most three levels deep.
 */
export function normalizeMemoryPath(path: string): string {
  if (typeof path !== 'string') throw new MemoryError('memory path must be a string', 'MEMORY_INVALID')
  const trimmed = path.trim().replace(/^\/+/, '').replace(/^memory\//, '')
  if (!trimmed) throw new MemoryError('memory path is empty', 'MEMORY_INVALID')
  if (trimmed.includes('\\') || trimmed.includes('\0')) throw new MemoryError(`invalid memory path: ${path}`, 'MEMORY_INVALID')
  const segments = trimmed.split('/')
  if (segments.length > 3) throw new MemoryError(`memory paths are at most three levels deep: ${path}`, 'MEMORY_INVALID')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) {
      throw new MemoryError(`invalid memory path: ${path}`, 'MEMORY_INVALID')
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(segment)) throw new MemoryError(`invalid memory path: ${path}`, 'MEMORY_INVALID')
  }
  if (!trimmed.toLowerCase().endsWith('.md')) throw new MemoryError(`memory files end in .md: ${path}`, 'MEMORY_INVALID')
  return segments.join('/')
}

/** A one-line description: required for every topic file, since the index is built from it. */
export function normalizeMemoryDescription(description: unknown): string {
  const text = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : ''
  if (!text) throw new MemoryError('a memory file needs a one-line description of when to read it', 'MEMORY_INVALID')
  if (text.length > 200) throw new MemoryError('memory descriptions are at most 200 characters', 'MEMORY_INVALID')
  return text
}

/**
 * Persistent memory. Each scope is a folder: a core file (`MEMORY.md`, always
 * loaded) and topic files the agent reads on demand. The provider owns paths,
 * size limits, atomic writes, frontmatter stamps and the change history.
 */
export abstract class MemoryService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'memory')
  }

  /** The core file of a scope. */
  abstract read(scope: MemoryScope): Promise<string>

  /** Called only in response to an explicit user request to remember something. */
  abstract rememberGlobal(content: string): Promise<string>

  /** Replace the curated project core after a successful compaction or dream (author defaults to `compaction`). */
  abstract writeProject(content: string, options?: MemoryWriteOptions): Promise<void>

  /** Topic files of a scope, sorted by path. The core file is not listed. */
  abstract list(scope: MemoryScope): Promise<MemoryFileInfo[]>

  /** A file's stored text (frontmatter included), or `undefined` when it does not exist. `MEMORY.md` reads the core. */
  abstract readFile(scope: MemoryScope, path: string): Promise<string | undefined>

  /** Create or replace a topic file, or the core when `path` is `MEMORY.md` (`description` is then ignored). */
  abstract writeFile(scope: MemoryScope, path: string, topic: { description?: string; body: string }, options: MemoryWriteOptions): Promise<void>

  /** Replace exactly one occurrence of `oldText` in a file's body (or the core). */
  abstract editFile(scope: MemoryScope, path: string, oldText: string, newText: string, options: MemoryWriteOptions): Promise<void>

  /** Delete a topic file. The core cannot be deleted, only emptied. */
  abstract deleteFile(scope: MemoryScope, path: string, options: MemoryWriteOptions): Promise<void>

  /** Most recent changes first. */
  abstract history(scope: MemoryScope, limit?: number): Promise<MemoryHistoryEntry[]>
}

export default MemoryService
