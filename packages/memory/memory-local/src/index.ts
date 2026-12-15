import { createHash, randomUUID } from 'node:crypto'
import { appendFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { Context } from '@tnega/core'
import { resolveTnegaHome } from '@tnega/home'
import {
  formatMemoryFile,
  MAX_GLOBAL_MEMORY_CHARS,
  MAX_MEMORY_FILE_CHARS,
  MAX_MEMORY_FILES,
  MAX_PROJECT_MEMORY_CHARS,
  MEMORY_CORE,
  MemoryError,
  MemoryService,
  normalizeMemoryDescription,
  normalizeMemoryPath,
  parseMemoryFile,
  MAX_MEMORY_CANDIDATES,
  type MemoryCandidate,
  type MemoryFileInfo,
  type MemoryFolder,
  type MemoryHistoryEntry,
  type MemoryScope,
  type MemoryWriteOptions,
  looksLikeSecret,
  memoryBodyOf,
  rejectMemorySecrets,
} from '@tnega/memory'

export interface LocalMemoryConfig {
  cwd?: string
  /** Defaults to MEMORY.md in the Tnega home (`TNEGA_HOME`). Useful for isolated installations and tests. */
  globalFile?: string
  /** Today's date for the `updated` stamp; a test seam. */
  today?: () => string
  /** The `shared` scope (a Project's memory), served from elsewhere. */
  shared?: MemoryFolder
  /**
   * The user scope kept elsewhere, such as a server account's rows; its
   * `MEMORY.md` is the core. Without it the user scope is `globalFile`.
   */
  user?: MemoryFolder
}

const HISTORY = '.history.jsonl'
const CANDIDATES = '.candidates.jsonl'
const HISTORY_READ_LIMIT = 1_000
/** Past this size the log is trimmed to its newest entries. */
const HISTORY_TRIM_BYTES = 1_000_000
const HISTORY_KEEP_ENTRIES = 600
/** Contents kept per file after a trim; older changes stay listed but cannot be restored. */
const HISTORY_VERSIONS_PER_FILE = 20
/** Text that is almost certainly a credential; memory must never hold one. */
function hash(text: string | undefined): string | null {
  return text === undefined ? null : createHash('sha256').update(text).digest('hex').slice(0, 12)
}

function localDate(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

const rejectSecrets = rejectMemorySecrets

function isHistoryEntry(value: unknown): value is MemoryHistoryEntry {
  return typeof value === 'object' && value !== null
    && typeof Reflect.get(value, 'at') === 'string'
    && typeof Reflect.get(value, 'by') === 'string'
    && typeof Reflect.get(value, 'op') === 'string'
    && typeof Reflect.get(value, 'path') === 'string'
}

const writes = new Map<string, Promise<void>>()

async function exclusive<T>(path: string, run: () => Promise<T>): Promise<T> {
  const previous = writes.get(path) ?? Promise.resolve()
  let release: () => void = () => {}
  const current = new Promise<void>(resolve => { release = resolve })
  writes.set(path, current)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (writes.get(path) === current) writes.delete(path)
  }
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw new MemoryError(`could not read memory file ${path}`, 'MEMORY_FAILED', { cause: error })
  }
}

async function migrateLegacyFile(path: string): Promise<void> {
  if (path !== join(dirname(path), 'MEMORY.md')) return
  const directory = dirname(path)
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new MemoryError(`could not inspect memory directory ${directory}`, 'MEMORY_FAILED', { cause: error })
  }
  if (names.includes('MEMORY.md') || !names.includes('memory.md')) return
  const legacy = join(directory, 'memory.md')
  // Renaming a link would carry it past the fence on the new name.
  try {
    if ((await lstat(legacy)).isSymbolicLink()) throw new MemoryError(`memory paths may not go through a link: ${legacy}`, 'MEMORY_INVALID')
  } catch (error) {
    if (error instanceof MemoryError) throw error
    throw new MemoryError(`could not inspect memory file ${legacy}`, 'MEMORY_FAILED', { cause: error })
  }
  const temp = join(directory, `.memory-${randomUUID()}.tmp`)
  try {
    await rename(legacy, temp)
    try {
      await rename(temp, path)
    } catch (error) {
      await rename(temp, legacy).catch(() => {})
      throw error
    }
  } catch (error) {
    throw new MemoryError(`could not migrate memory file ${legacy}`, 'MEMORY_FAILED', { cause: error })
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw new MemoryError(`could not write memory file ${path}`, 'MEMORY_FAILED', { cause: error })
  }
}

/** The time of the newest change in a history file, read from its tail. */
async function lastHistoryTime(file: string): Promise<string> {
  let handle
  try {
    handle = await open(file, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw new MemoryError(`could not read memory history ${file}`, 'MEMORY_FAILED', { cause: error })
  }
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, 64 * 1024)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    const lines = buffer.toString('utf8').split('\n').filter(line => line.trim())
    for (const line of lines.reverse()) {
      const match = /"at":"([^"]+)"/.exec(line)
      if (match?.[1]) return match[1]
    }
    return ''
  } finally {
    await handle.close()
  }
}

/**
 * ISO time, later than the history's newest change, so `at` names one change
 * even when two providers (one per HTTP request) write in one millisecond.
 */
function stamp(last: string): string {
  const at = new Date().toISOString()
  return at > last ? at : new Date(Date.parse(last) + 1).toISOString()
}

export class LocalMemoryService extends MemoryService {
  private readonly globalFile: string
  private readonly projectFile: string
  private readonly projectRoot: string
  private readonly today: () => string
  private readonly shared: MemoryFolder | undefined
  private readonly user: MemoryFolder | undefined

  constructor(ctx: Context, config: LocalMemoryConfig = {}) {
    super(ctx)
    this.shared = config.shared
    this.user = config.user
    this.globalFile = resolve(config.globalFile ?? join(resolveTnegaHome(), 'MEMORY.md'))
    this.projectRoot = resolve(config.cwd ?? process.cwd())
    this.projectFile = join(this.projectRoot, '.tnega', 'MEMORY.md')
    this.today = config.today ?? localDate
  }

  override hasScope(scope: MemoryScope): boolean {
    return scope === 'global' || scope === 'project' || (scope === 'shared' && this.shared !== undefined)
  }

  /** The folder that serves a scope kept elsewhere: a Project's records, or a server account's user memory. */
  private external(scope: MemoryScope): MemoryFolder | undefined {
    if (scope === 'shared') {
      if (!this.shared) throw new MemoryError('there is no Project memory here', 'MEMORY_INVALID')
      return this.shared
    }
    return scope === 'global' ? this.user : undefined
  }

  /**
   * Refuse a memory path that goes through a link. The provider runs in the
   * host process, outside any sandbox: a link planted in a workspace's
   * `.tnega` must not let memory read, write or delete files elsewhere.
   * Checked below the workspace (or the folder of the user's core); parts
   * that do not exist yet end the check.
   */
  private async fence(path: string): Promise<void> {
    const target = resolve(path)
    const roots = [this.projectRoot, dirname(this.globalFile)]
      .filter(root => target.startsWith(root + sep))
      .sort((a, b) => b.length - a.length)
    const root = roots[0]
    if (!root) throw new MemoryError(`memory path is outside its folders: ${path}`, 'MEMORY_INVALID')
    let current = root
    for (const part of target.slice(root.length + 1).split(sep)) {
      current = join(current, part)
      let info
      try {
        info = await lstat(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw new MemoryError(`could not inspect memory path ${current}`, 'MEMORY_FAILED', { cause: error })
      }
      if (info.isSymbolicLink()) throw new MemoryError(`memory paths may not go through a link: ${current}`, 'MEMORY_INVALID')
    }
  }

  private coreFile(scope: MemoryScope): string {
    if (scope === 'global') return this.globalFile
    if (scope === 'project') return this.projectFile
    throw new MemoryError(`invalid memory scope: ${String(scope)}`, 'MEMORY_INVALID')
  }

  /** Topic files live in a `memory/` folder beside the core file. */
  private folder(scope: MemoryScope): string {
    return join(dirname(this.coreFile(scope)), 'memory')
  }

  private topicFile(scope: MemoryScope, path: string): string {
    const folder = this.folder(scope)
    const full = resolve(folder, ...path.split('/'))
    if (!full.startsWith(folder + sep)) throw new MemoryError(`memory path leaves its folder: ${path}`, 'MEMORY_INVALID')
    return full
  }

  /**
   * Append a change. `previous` is the whole file before it (`null`: it did
   * not exist), kept so the change can be undone; past the size limit the
   * log keeps its newest entries and only the newest few contents per file.
   */
  private async record(scope: MemoryScope, entry: Omit<MemoryHistoryEntry, 'at' | 'restorable'>, previous: string | null): Promise<void> {
    const folder = this.folder(scope)
    const file = join(folder, HISTORY)
    await this.fence(file)
    await mkdir(folder, { recursive: true })
    await exclusive(file, async () => {
      const at = stamp(await lastHistoryTime(file))
      await appendFile(file, `${JSON.stringify({ at, ...entry, previous })}\n`, 'utf8')
      const size = (await stat(file)).size
      if (size > HISTORY_TRIM_BYTES) await this.trimHistory(file)
    })
  }

  private async trimHistory(file: string): Promise<void> {
    const lines = (await readFile(file, 'utf8')).split('\n').filter(line => line.trim()).slice(-HISTORY_KEEP_ENTRIES)
    const kept = new Map<string, number>()
    const out: string[] = []
    // Old contents go once a file has its newest few kept, or once they would
    // fill half the limit, so the trimmed log stays well under it and is not
    // rewritten again on every change.
    let bytes = 0
    for (const line of lines.reverse()) {
      let value: unknown
      try { value = JSON.parse(line) } catch { continue }
      if (typeof value !== 'object' || value === null) continue
      const path = String(Reflect.get(value, 'path'))
      const count = kept.get(path) ?? 0
      if ('previous' in value) {
        const previous: unknown = Reflect.get(value, 'previous')
        const size = typeof previous === 'string' ? previous.length : 0
        if (count >= HISTORY_VERSIONS_PER_FILE || bytes + size > HISTORY_TRIM_BYTES / 2) Reflect.deleteProperty(value, 'previous')
        else {
          kept.set(path, count + 1)
          bytes += size
        }
      }
      out.push(JSON.stringify(value))
    }
    await writeAtomic(file, `${out.reverse().join('\n')}\n`)
  }

  private async historyLines(scope: MemoryScope): Promise<Array<{ entry: MemoryHistoryEntry; previous: string | null | undefined }>> {
    const text = await this.readOptional(join(this.folder(scope), HISTORY))
    if (!text) return []
    const lines: Array<{ entry: MemoryHistoryEntry; previous: string | null | undefined }> = []
    for (const line of text.split('\n').slice(-HISTORY_READ_LIMIT)) {
      if (!line.trim()) continue
      try {
        const value: unknown = JSON.parse(line)
        if (!isHistoryEntry(value)) continue
        const raw: unknown = Reflect.get(value, 'previous')
        const previous = raw === null ? null : typeof raw === 'string' ? raw : undefined
        lines.push({
          entry: {
            at: value.at, by: value.by, op: value.op, path: value.path,
            before: typeof value.before === 'string' ? value.before : null,
            after: typeof value.after === 'string' ? value.after : null,
            restorable: previous !== undefined,
          },
          previous,
        })
      } catch { /* a torn last line */ }
    }
    return lines.reverse()
  }

  private async readOptional(path: string): Promise<string | undefined> {
    await this.fence(path)
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'EISDIR') return undefined
      throw new MemoryError(`could not read memory file ${path}`, 'MEMORY_FAILED', { cause: error })
    }
  }

  private async walk(directory: string, prefix: string, depth: number): Promise<string[]> {
    await this.fence(directory)
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new MemoryError(`could not list memory folder ${directory}`, 'MEMORY_FAILED', { cause: error })
    }
    const paths: string[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory() && depth < 3) paths.push(...await this.walk(join(directory, entry.name), path, depth + 1))
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) paths.push(path)
    }
    return paths
  }

  override async list(scope: MemoryScope): Promise<MemoryFileInfo[]> {
    const external = this.external(scope)
    if (external) return external.list()
    const folder = this.folder(scope)
    const paths = (await this.walk(folder, '', 1)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const files: MemoryFileInfo[] = []
    for (const path of paths) {
      const text = await this.readOptional(join(folder, ...path.split('/')))
      if (text === undefined) continue
      const topic = parseMemoryFile(text)
      files.push({
        path,
        description: topic.description.replace(/\s+/g, ' ').trim(),
        size: text.length,
        ...(topic.updated ? { updated: topic.updated } : {}),
        ...(topic.unverified ? { unverified: true } : {}),
      })
    }
    return files
  }

  override async readFile(scope: MemoryScope, path: string): Promise<string | undefined> {
    const external = this.external(scope)
    if (external) return external.readFile(path)
    const normalized = normalizeMemoryPath(path)
    if (normalized === MEMORY_CORE) return this.read(scope)
    return this.readOptional(this.topicFile(scope, normalized))
  }

  /** Change a core under its lock: `change` gets the text as it is now. */
  private async writeCore(scope: MemoryScope, change: (current: string) => string, options: MemoryWriteOptions, op: 'write' | 'edit' | 'restore'): Promise<void> {
    const limit = scope === 'global' ? MAX_GLOBAL_MEMORY_CHARS : MAX_PROJECT_MEMORY_CHARS
    const file = this.coreFile(scope)
    await exclusive(file, async () => {
      await this.fence(file)
      await migrateLegacyFile(file)
      await this.fence(file)
      const before = await readText(file)
      const content = change(before)
      rejectSecrets(content)
      const next = content.trim()
      if (next.length > limit) {
        throw new MemoryError(`${MEMORY_CORE} is limited to ${limit} characters; move detail into topic files`, 'MEMORY_FULL')
      }
      const after = next ? `${next}\n` : ''
      if (before === after) return
      await writeAtomic(file, after)
      await this.record(scope, { by: options.author, op, path: MEMORY_CORE, before: before ? hash(before) : null, after: hash(after) }, before)
    })
  }

  /** The stored text of a topic file, checked. */
  private topicText(topic: { description?: string; body: string }, unverified: boolean): string {
    if (typeof topic.body !== 'string') throw new MemoryError('memory content must be a string', 'MEMORY_INVALID')
    const description = normalizeMemoryDescription(topic.description)
    const body = memoryBodyOf(topic.body)
    if (!body.trim()) throw new MemoryError('memory content is empty; delete the file instead', 'MEMORY_INVALID')
    rejectSecrets(`${description}\n${body}`)
    const text = formatMemoryFile({ description, body, updated: this.today(), ...(unverified ? { unverified: true } : {}) })
    if (text.length > MAX_MEMORY_FILE_CHARS) {
      throw new MemoryError(`a memory file is limited to ${MAX_MEMORY_FILE_CHARS} characters; split it`, 'MEMORY_FULL')
    }
    return text
  }

  /** Store a topic file's text; the caller holds the file's lock. */
  private async putTopic(scope: MemoryScope, normalized: string, file: string, before: string | undefined, text: string, author: string): Promise<void> {
    if (before === undefined && (await this.list(scope)).length >= MAX_MEMORY_FILES) {
      throw new MemoryError(`a memory folder holds at most ${MAX_MEMORY_FILES} files; merge or delete some`, 'MEMORY_FULL')
    }
    if (before === text) return
    await writeAtomic(file, text)
    await this.record(scope, { by: author, op: before === undefined ? 'create' : 'write', path: normalized, before: hash(before), after: hash(text) }, before ?? null)
  }

  override async writeFile(scope: MemoryScope, path: string, topic: { description?: string; body: string }, options: MemoryWriteOptions): Promise<void> {
    const external = this.external(scope)
    if (external) return external.writeFile(path, topic, options)
    const normalized = normalizeMemoryPath(path)
    if (typeof topic.body !== 'string') throw new MemoryError('memory content must be a string', 'MEMORY_INVALID')
    if (normalized === MEMORY_CORE) return this.writeCore(scope, () => topic.body, options, 'write')
    const text = this.topicText(topic, options.unverified === true)
    const file = this.topicFile(scope, normalized)
    await exclusive(file, async () => {
      await this.putTopic(scope, normalized, file, await this.readOptional(file), text, options.author)
    })
  }

  override async editFile(scope: MemoryScope, path: string, oldText: string, newText: string, options: MemoryWriteOptions): Promise<void> {
    const external = this.external(scope)
    if (external) return external.editFile(path, oldText, newText, options)
    const normalized = normalizeMemoryPath(path)
    if (typeof oldText !== 'string' || !oldText) throw new MemoryError('the text to replace is empty', 'MEMORY_INVALID')
    if (typeof newText !== 'string') throw new MemoryError('the replacement must be a string', 'MEMORY_INVALID')
    const replaceOnce = (text: string): string => {
      const count = text.split(oldText).length - 1
      if (count !== 1) throw new MemoryError(`the text to replace occurs ${count} times in ${normalized}; it must occur once`, 'MEMORY_INVALID')
      return text.replace(oldText, () => newText)
    }
    if (normalized === MEMORY_CORE) return this.writeCore(scope, replaceOnce, options, 'edit')
    const file = this.topicFile(scope, normalized)
    // Read, replace and write under one lock, so a change in between is not lost.
    await exclusive(file, async () => {
      const current = await this.readOptional(file)
      if (current === undefined) throw new MemoryError(`${normalized} does not exist`, 'MEMORY_NOT_FOUND')
      const topic = parseMemoryFile(current)
      const unverified = options.unverified ?? topic.unverified === true
      const text = this.topicText({ description: topic.description, body: replaceOnce(topic.body) }, unverified)
      await this.putTopic(scope, normalized, file, current, text, options.author)
    })
  }

  override async deleteFile(scope: MemoryScope, path: string, options: MemoryWriteOptions): Promise<void> {
    const external = this.external(scope)
    if (external) return external.deleteFile(path, options)
    const normalized = normalizeMemoryPath(path)
    if (normalized === MEMORY_CORE) throw new MemoryError(`${MEMORY_CORE} cannot be deleted; write it empty instead`, 'MEMORY_INVALID')
    const file = this.topicFile(scope, normalized)
    await exclusive(file, async () => {
      const before = await this.readOptional(file)
      if (before === undefined) throw new MemoryError(`${normalized} does not exist`, 'MEMORY_NOT_FOUND')
      try {
        await rm(file)
      } catch (error) {
        throw new MemoryError(`could not delete memory file ${normalized}`, 'MEMORY_FAILED', { cause: error })
      }
      await this.record(scope, { by: options.author, op: 'delete', path: normalized, before: hash(before), after: null }, before)
    })
  }

  override async history(scope: MemoryScope, limit = 50, path?: string): Promise<MemoryHistoryEntry[]> {
    const external = this.external(scope)
    if (external) return external.history(limit, path)
    const normalized = path === undefined ? undefined : normalizeMemoryPath(path)
    return (await this.historyLines(scope))
      .filter(line => normalized === undefined || line.entry.path === normalized)
      .slice(0, Math.max(0, limit))
      .map(line => line.entry)
  }

  override async previousVersion(scope: MemoryScope, path: string, at: string): Promise<string | null | undefined> {
    const external = this.external(scope)
    if (external) return external.previousVersion(path, at)
    const normalized = normalizeMemoryPath(path)
    return (await this.historyLines(scope)).find(line => line.entry.path === normalized && line.entry.at === at)?.previous
  }

  override async restore(scope: MemoryScope, path: string, at: string, options: MemoryWriteOptions): Promise<void> {
    const external = this.external(scope)
    if (external) return external.restore(path, at, options)
    const normalized = normalizeMemoryPath(path)
    const previous = await this.previousVersion(scope, normalized, at)
    if (previous === undefined) throw new MemoryError(`no restorable change of ${normalized} at ${at}`, 'MEMORY_NOT_FOUND')
    if (normalized === MEMORY_CORE) {
      await this.writeCore(scope, () => previous ?? '', options, 'restore')
      return
    }
    const file = this.topicFile(scope, normalized)
    await exclusive(file, async () => {
      const current = await this.readOptional(file)
      if (previous === null) {
        if (current === undefined) return
        await rm(file, { force: true })
      } else {
        if (current === previous) return
        if (current === undefined && (await this.list(scope)).length >= MAX_MEMORY_FILES) {
          throw new MemoryError(`a memory folder holds at most ${MAX_MEMORY_FILES} files; merge or delete some`, 'MEMORY_FULL')
        }
        await writeAtomic(file, previous)
      }
      await this.record(scope, { by: options.author, op: 'restore', path: normalized, before: hash(current), after: previous === null ? null : hash(previous) }, current ?? null)
    })
  }

  private async readCandidates(scope: MemoryScope): Promise<MemoryCandidate[]> {
    const text = await this.readOptional(join(this.folder(scope), CANDIDATES))
    if (!text) return []
    const candidates: MemoryCandidate[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const value: unknown = JSON.parse(line)
        if (typeof value === 'object' && value !== null
          && typeof Reflect.get(value, 'id') === 'string' && typeof Reflect.get(value, 'at') === 'string'
          && typeof Reflect.get(value, 'from') === 'string' && typeof Reflect.get(value, 'text') === 'string') {
          candidates.push({ id: String(Reflect.get(value, 'id')), at: String(Reflect.get(value, 'at')), from: String(Reflect.get(value, 'from')), text: String(Reflect.get(value, 'text')) })
        }
      } catch { /* a torn line */ }
    }
    return candidates
  }

  private async writeCandidates(scope: MemoryScope, candidates: readonly MemoryCandidate[]): Promise<void> {
    const file = join(this.folder(scope), CANDIDATES)
    await this.fence(file)
    if (!candidates.length) {
      await rm(file, { force: true })
      return
    }
    await writeAtomic(file, `${candidates.map(candidate => JSON.stringify(candidate)).join('\n')}\n`)
  }

  override addCandidates(scope: MemoryScope, from: string, texts: readonly string[]): Promise<void> {
    if (scope === 'shared') return Promise.reject(new MemoryError('candidates are queued in the workspace scope', 'MEMORY_INVALID'))
    const fresh = [...new Set(texts.map(text => text.replace(/\s+/g, ' ').trim()))].filter(text => text && text.length <= 1_000 && !looksLikeSecret(text))
    if (!fresh.length) return Promise.resolve()
    const file = join(this.folder(scope), CANDIDATES)
    return exclusive(file, async () => {
      const current = await this.readCandidates(scope)
      const known = new Set(current.map(candidate => candidate.text))
      const at = new Date().toISOString()
      const next = [...current, ...fresh.filter(text => !known.has(text)).map(text => ({ id: randomUUID(), at, from, text }))]
      await this.writeCandidates(scope, next.slice(-MAX_MEMORY_CANDIDATES))
    })
  }

  override candidates(scope: MemoryScope): Promise<MemoryCandidate[]> {
    if (scope === 'shared') return Promise.resolve([])
    return this.readCandidates(scope)
  }

  override clearCandidates(scope: MemoryScope, ids: readonly string[]): Promise<void> {
    if (scope === 'shared') return Promise.resolve()
    if (!ids.length) return Promise.resolve()
    const drop = new Set(ids)
    const file = join(this.folder(scope), CANDIDATES)
    return exclusive(file, async () => {
      await this.writeCandidates(scope, (await this.readCandidates(scope)).filter(candidate => !drop.has(candidate.id)))
    })
  }

  override read(scope: MemoryScope): Promise<string> {
    // A Project's shared memory has topic files only.
    if (scope === 'shared') return Promise.resolve('')
    if (scope !== 'global' && scope !== 'project') {
      throw new MemoryError(`invalid memory scope: ${String(scope)}`, 'MEMORY_INVALID')
    }
    if (scope === 'global' && this.user) return this.user.readFile(MEMORY_CORE).then(text => text ?? '')
    const path = scope === 'global' ? this.globalFile : this.projectFile
    return exclusive(path, async () => {
      await this.fence(path)
      await migrateLegacyFile(path)
      await this.fence(path)
      return readText(path)
    })
  }

  override rememberGlobal(content: string): Promise<string> {
    const entry = content.trim()
    if (!entry || /[\r\n]/.test(entry)) {
      throw new MemoryError('global memory must be one non-empty line', 'MEMORY_INVALID')
    }
    rejectSecrets(entry)
    const line = `- ${entry.replace(/^-\s*/, '')}`
    const user = this.user
    if (user) {
      // One change at a time from this process; the folder's own store keeps its writes whole.
      return exclusive(`memory-user:${this.globalFile}`, async () => {
        const current = ((await user.readFile(MEMORY_CORE)) ?? '').trim()
        if (current.split('\n').some(existing => existing.trim() === line)) return current
        const next = current ? `${current}\n${line}\n` : `# User preferences\n\n${line}\n`
        await user.writeFile(MEMORY_CORE, { body: next }, { author: 'agent' })
        return next
      })
    }
    return exclusive(this.globalFile, async () => {
      await this.fence(this.globalFile)
      await migrateLegacyFile(this.globalFile)
      await this.fence(this.globalFile)
      const current = (await readText(this.globalFile)).trim()
      if (current.split('\n').some(existing => existing.trim() === line)) return current
      const next = current ? `${current}\n${line}\n` : `# User preferences\n\n${line}\n`
      if (next.length > MAX_GLOBAL_MEMORY_CHARS) {
        throw new MemoryError(`global memory is full; edit ${this.globalFile} before adding more`, 'MEMORY_FULL')
      }
      await writeAtomic(this.globalFile, next)
      await this.record('global', { by: 'agent', op: 'edit', path: MEMORY_CORE, before: current ? hash(`${current}\n`) : null, after: hash(next) }, current ? `${current}\n` : '')
      return next
    })
  }

  override writeProject(content: string, options: MemoryWriteOptions = { author: 'compaction' }): Promise<void> {
    rejectSecrets(content)
    const next = content.trim()
    if (next.length > MAX_PROJECT_MEMORY_CHARS) {
      throw new MemoryError('project memory exceeds its 4000 character limit', 'MEMORY_FULL')
    }
    return exclusive(this.projectFile, async () => {
      await this.fence(this.projectFile)
      await migrateLegacyFile(this.projectFile)
      await this.fence(this.projectFile)
      const before = await readText(this.projectFile)
      if (before.trim() === next) return
      const after = next ? `${next}\n` : ''
      await writeAtomic(this.projectFile, after)
      await this.record('project', { by: options.author, op: 'write', path: MEMORY_CORE, before: before ? hash(before) : null, after: hash(after) }, before)
    })
  }
}

export const memoryLocal = {
  name: 'memory-local',
  apply(ctx: Context, config: LocalMemoryConfig = {}): void {
    new LocalMemoryService(ctx, config)
  },
}
