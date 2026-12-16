import { createHash } from 'node:crypto'
import { BlackboardError, type BlackboardService, type FactRecord } from '@tnega/blackboard'
import {
  formatMemoryFile,
  MAX_MEMORY_FILE_CHARS,
  MAX_MEMORY_FILES,
  MEMORY_CORE,
  MemoryError,
  memoryBodyOf,
  normalizeMemoryDescription,
  normalizeMemoryPath,
  rejectMemorySecrets,
  type MemoryFileInfo,
  type MemoryFolder,
  type MemoryHistoryEntry,
  type MemoryWriteOptions,
} from '@tnega/memory'

/** Blackboard ids allow `:`, file paths do not; `+` stands in for it. */
const FACT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/

/** The record id behind a path: `auto-memory+3f2a.md` is `auto-memory:3f2a`. */
export function memoryFactId(path: string): string {
  const normalized = normalizeMemoryPath(path)
  if (normalized === MEMORY_CORE) throw new MemoryError(`project memory has no ${MEMORY_CORE}; use a topic file`, 'MEMORY_INVALID')
  const id = normalized.slice(0, -'.md'.length).replaceAll('+', ':')
  if (!FACT_ID.test(id)) {
    throw new MemoryError(`project memory paths are one level deep and use only letters, digits, ".", "_", "-": ${path}`, 'MEMORY_INVALID')
  }
  return id
}

/** The path a record is shown at. */
export function memoryFactPath(id: string): string {
  return `${id.replaceAll(':', '+')}.md`
}

interface MemoryData {
  text: string
  description: string
  unverified: boolean
  rest: Record<string, unknown>
}

function dataOf(record: FactRecord): MemoryData {
  const raw = record.data
  const rest: Record<string, unknown> = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) rest[key] = value
  }
  const text = typeof rest.text === 'string' ? rest.text : ''
  const stated = typeof rest.description === 'string' ? rest.description.replace(/\s+/g, ' ').trim() : ''
  // Records written by `write_memory` or the automatic extractor have no
  // description: their first line stands in for one.
  const firstLine = text.split('\n').find(line => line.trim())?.trim() ?? ''
  const description = stated || (firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine)
  const unverified = typeof rest.unverified === 'boolean'
    ? rest.unverified
    : rest.origin === 'automatic' || rest.status === 'candidate'
  delete rest.text
  delete rest.description
  delete rest.unverified
  return { text, description, unverified, rest }
}

function day(time: number): string {
  return new Date(time).toISOString().slice(0, 10)
}

function fileText(record: FactRecord): string {
  const data = dataOf(record)
  return formatMemoryFile({ description: data.description, body: data.text, updated: day(record.updatedAt), ...(data.unverified ? { unverified: true } : {}) })
}

function hash(text: string | null): string | null {
  return text === null ? null : createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/**
 * Each version of a record with the time that names its change: its update
 * time, moved a millisecond past the version before when two land in the
 * same millisecond, so `at` always picks one version.
 */
function timeline(versions: readonly FactRecord[]): Array<{ record: FactRecord; at: string }> {
  let last = -Infinity
  return [...versions].sort((a, b) => a.version - b.version).map(record => {
    last = Math.max(record.updatedAt, last + 1)
    return { record, at: new Date(last).toISOString() }
  })
}

function conflict(error: unknown, path: string): never {
  if (error instanceof BlackboardError && (error.code === 'BLACKBOARD_CONFLICT' || error.code === 'BLACKBOARD_VERSION_REQUIRED')) {
    throw new MemoryError(`${path} changed while you were writing; read it again and retry`, 'MEMORY_INVALID')
  }
  if (error instanceof BlackboardError && error.code === 'BLACKBOARD_INVALID') {
    throw new MemoryError(error.message, 'MEMORY_INVALID')
  }
  throw error
}

/**
 * A Project's shared memory: the blackboard's `memory` records, shown as one
 * topic file each. Every write is a new record version, so the blackboard's
 * own history is the change history and restore commits an older version
 * again. Fields other than the text, description and unverified mark (tags,
 * origin, ...) are kept on every write.
 */
export function blackboardMemoryFolder(board: BlackboardService): MemoryFolder {
  const current = async (path: string): Promise<{ id: string; record: FactRecord | undefined }> => {
    const id = memoryFactId(path)
    return { id, record: await board.read('memory', id) }
  }

  const commit = async (path: string, id: string, previous: FactRecord | undefined, data: Record<string, unknown> | undefined, author: string): Promise<void> => {
    try {
      await board.commit({
        kind: 'memory',
        id,
        data: data ?? previous?.data ?? {},
        author,
        source: { agentId: author },
        expectedVersion: previous ? previous.version : null,
        ...(data === undefined ? { deleted: true } : {}),
      })
    } catch (error) {
      conflict(error, path)
    }
  }

  const live = (record: FactRecord | undefined): FactRecord | undefined => (record && !record.deleted ? record : undefined)

  /** Each version of a record as a change, newest first. */
  const changes = (versions: readonly FactRecord[]): Array<{ entry: MemoryHistoryEntry; previous: string | null }> => {
    const out: Array<{ entry: MemoryHistoryEntry; previous: string | null }> = []
    const ordered = timeline(versions)
    for (let index = 0; index < ordered.length; index++) {
      const step = ordered[index]
      if (!step) continue
      const record = step.record
      const prior = index > 0 ? ordered[index - 1]?.record : undefined
      const before = prior && !prior.deleted ? fileText(prior) : null
      const after = record.deleted ? null : fileText(record)
      const op: MemoryHistoryEntry['op'] = record.deleted ? 'delete' : before === null ? 'create' : 'write'
      out.push({
        entry: { at: step.at, by: record.author, op, path: memoryFactPath(record.id), before: hash(before), after: hash(after), restorable: true },
        previous: before,
      })
    }
    return out.reverse()
  }

  /** Write a file's new text as a new version of `record`, the version this change read. */
  const put = async (path: string, id: string, record: FactRecord | undefined, topic: { description?: string; body: string }, unverified: boolean, author: string): Promise<void> => {
    if (typeof topic.body !== 'string') throw new MemoryError('memory content must be a string', 'MEMORY_INVALID')
    const description = normalizeMemoryDescription(topic.description)
    const body = memoryBodyOf(topic.body).replace(/^\n+/, '').replace(/\s+$/, '')
    if (!body.trim()) throw new MemoryError('memory content is empty; delete the file instead', 'MEMORY_INVALID')
    rejectMemorySecrets(`${description}\n${body}`)
    if (formatMemoryFile({ description, body, updated: day(Date.now()), ...(unverified ? { unverified } : {}) }).length > MAX_MEMORY_FILE_CHARS) {
      throw new MemoryError(`a memory file is limited to ${MAX_MEMORY_FILE_CHARS} characters; split it`, 'MEMORY_FULL')
    }
    const existing = live(record)
    if (!existing && (await board.list('memory')).length >= MAX_MEMORY_FILES) {
      throw new MemoryError(`a memory folder holds at most ${MAX_MEMORY_FILES} files; merge or delete some`, 'MEMORY_FULL')
    }
    const rest = existing ? dataOf(existing).rest : {}
    if (!unverified) {
      // A stated fact is no longer an automatic candidate.
      delete rest.status
      delete rest.authority
    }
    const before = existing ? dataOf(existing) : undefined
    if (before && before.text === body && before.description === description && before.unverified === unverified) return
    await commit(path, id, record, { ...rest, text: body, description, unverified }, author)
  }

  const folder: MemoryFolder = {
    async list(): Promise<MemoryFileInfo[]> {
      const records = await board.list('memory')
      return records
        .filter(record => FACT_ID.test(record.id))
        .map(record => {
          const data = dataOf(record)
          return {
            path: memoryFactPath(record.id),
            description: data.description,
            updated: day(record.updatedAt),
            ...(data.unverified ? { unverified: true } : {}),
            size: fileText(record).length,
          }
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    },

    async readFile(path: string): Promise<string | undefined> {
      const record = live((await current(path)).record)
      return record ? fileText(record) : undefined
    },

    async writeFile(path: string, topic: { description?: string; body: string }, options: MemoryWriteOptions): Promise<void> {
      const { id, record } = await current(path)
      await put(path, id, record, topic, options.unverified === true, options.author)
    },

    async editFile(path: string, oldText: string, newText: string, options: MemoryWriteOptions): Promise<void> {
      if (typeof oldText !== 'string' || !oldText) throw new MemoryError('the text to replace is empty', 'MEMORY_INVALID')
      if (typeof newText !== 'string') throw new MemoryError('the replacement must be a string', 'MEMORY_INVALID')
      const { id, record } = await current(path)
      const existing = live(record)
      if (!existing) throw new MemoryError(`${normalizeMemoryPath(path)} does not exist`, 'MEMORY_NOT_FOUND')
      const data = dataOf(existing)
      const count = data.text.split(oldText).length - 1
      if (count !== 1) throw new MemoryError(`the text to replace occurs ${count} times in ${normalizeMemoryPath(path)}; it must occur once`, 'MEMORY_INVALID')
      const body = data.text.replace(oldText, () => newText)
      // Committed against the version read here: a change in between fails.
      await put(path, id, existing, { description: data.description, body }, options.unverified ?? data.unverified, options.author)
    },

    async deleteFile(path: string, options: MemoryWriteOptions): Promise<void> {
      const { id, record } = await current(path)
      if (!live(record)) throw new MemoryError(`${normalizeMemoryPath(path)} does not exist`, 'MEMORY_NOT_FOUND')
      await commit(path, id, record, undefined, options.author)
    },

    async history(limit = 50, path?: string): Promise<MemoryHistoryEntry[]> {
      const ids = path === undefined
        ? (await board.list('memory', { includeDeleted: true })).map(record => record.id).filter(id => FACT_ID.test(id))
        : [memoryFactId(path)]
      const all: MemoryHistoryEntry[] = []
      for (const id of ids) {
        for (const change of changes(await board.history('memory', id))) all.push(change.entry)
      }
      return all.sort((a, b) => b.at.localeCompare(a.at)).slice(0, Math.max(0, limit))
    },

    async previousVersion(path: string, at: string): Promise<string | null | undefined> {
      const id = memoryFactId(path)
      return changes(await board.history('memory', id)).find(change => change.entry.at === at)?.previous
    },

    async restore(path: string, at: string, options: MemoryWriteOptions): Promise<void> {
      const id = memoryFactId(path)
      const ordered = timeline(await board.history('memory', id))
      const index = ordered.findIndex(step => step.at === at)
      if (index < 0) throw new MemoryError(`no restorable change of ${normalizeMemoryPath(path)} at ${at}`, 'MEMORY_NOT_FOUND')
      const prior = index > 0 ? ordered[index - 1]?.record : undefined
      const latest = ordered[ordered.length - 1]?.record
      if (!prior || prior.deleted) {
        if (latest && !latest.deleted) await commit(path, id, latest, undefined, options.author)
        return
      }
      if (latest && !latest.deleted && fileText(latest) === fileText(prior)) return
      const priorData = prior.data && typeof prior.data === 'object' ? prior.data : {}
      await commit(path, id, latest, { ...priorData }, options.author)
    },
  }
  return folder
}
