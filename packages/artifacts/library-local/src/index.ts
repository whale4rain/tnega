import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@tnega/core'
import {
  ArtifactLibrary,
  LibraryError,
  latestVersion,
  normalizePublish,
  type LibraryArtifact,
  type LibraryVersion,
  type PublishRequest,
  type VersionAuthor,
} from '@tnega/library'

export interface LocalLibraryConfig {
  /** The folder for one workspace's artifacts: `index.json` and `content/<hash>`. */
  root: string
}

const HASH = /^[0-9a-f]{64}$/u

/** Writes to one root wait for each other, whichever instance makes them (the agent's or the routes'). */
const queues = new Map<string, Promise<unknown>>()

function serial<T>(root: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(root) ?? Promise.resolve()
  const next = previous.then(run, run)
  const settled = next.catch(() => undefined)
  queues.set(root, settled)
  void settled.then(() => { if (queues.get(root) === settled) queues.delete(root) })
  return next
}

function isVersion(value: unknown): value is LibraryVersion {
  if (!value || typeof value !== 'object') return false
  const by: unknown = Reflect.get(value, 'by')
  return typeof Reflect.get(value, 'version') === 'number' && typeof Reflect.get(value, 'hash') === 'string'
    && typeof Reflect.get(value, 'size') === 'number' && typeof Reflect.get(value, 'mediaType') === 'string'
    && typeof Reflect.get(value, 'at') === 'string' && (by === 'agent' || by === 'user')
}

function artifactOf(value: unknown): LibraryArtifact | undefined {
  if (!value || typeof value !== 'object') return undefined
  const id: unknown = Reflect.get(value, 'id')
  const title: unknown = Reflect.get(value, 'title')
  const createdAt: unknown = Reflect.get(value, 'createdAt')
  const updatedAt: unknown = Reflect.get(value, 'updatedAt')
  const versions: unknown = Reflect.get(value, 'versions')
  const sessionId: unknown = Reflect.get(value, 'sessionId')
  if (typeof id !== 'string' || typeof title !== 'string' || typeof createdAt !== 'string' || typeof updatedAt !== 'string' || !Array.isArray(versions)) return undefined
  const kept = versions.filter(isVersion)
  if (!kept.length) return undefined
  return { id, title, createdAt, updatedAt, versions: kept, ...(typeof sessionId === 'string' ? { sessionId } : {}) }
}

/**
 * Artifacts on this machine's disk, under the workspace's state folder in the
 * tnega home (never inside the workspace itself). Content is stored once per
 * hash; the index is rewritten atomically.
 */
export class LocalArtifactLibrary extends ArtifactLibrary {
  private readonly root: string

  constructor(ctx: Context, config: LocalLibraryConfig) {
    super(ctx)
    if (!config?.root) throw new LibraryError('library-local needs a root folder', 'LIBRARY_INVALID')
    this.root = resolve(config.root)
  }

  private async load(): Promise<LibraryArtifact[]> {
    let text: string
    try {
      text = await readFile(join(this.root, 'index.json'), 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
      throw new LibraryError('the artifact index cannot be read', 'LIBRARY_FAILED', { cause: error })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new LibraryError('the artifact index is not valid JSON', 'LIBRARY_FAILED', { cause: error })
    }
    const list: unknown = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'artifacts') : undefined
    return Array.isArray(list) ? list.flatMap(each => artifactOf(each) ?? []) : []
  }

  private async save(artifacts: LibraryArtifact[]): Promise<void> {
    await mkdir(this.root, { recursive: true })
    const target = join(this.root, 'index.json')
    const temporary = `${target}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify({ version: 1, artifacts }, null, 2))
    await rename(temporary, target)
  }

  private async store(bytes: Uint8Array): Promise<string> {
    const hash = createHash('sha256').update(bytes).digest('hex')
    const folder = join(this.root, 'content')
    await mkdir(folder, { recursive: true })
    const target = join(folder, hash)
    const temporary = `${target}.${randomUUID()}.tmp`
    await writeFile(temporary, bytes)
    await rename(temporary, target)
    return hash
  }

  private find(artifacts: LibraryArtifact[], id: string): LibraryArtifact {
    const found = artifacts.find(each => each.id === id)
    if (!found) throw new LibraryError(`artifact ${id} was not found`, 'LIBRARY_NOT_FOUND')
    return found
  }

  private async add(artifacts: LibraryArtifact[], request: ReturnType<typeof normalizePublish>, bytes: Uint8Array): Promise<{ artifact: LibraryArtifact; version: LibraryVersion }> {
    const hash = await this.store(bytes)
    const at = new Date().toISOString()
    const make = (number: number, by: VersionAuthor): LibraryVersion => ({
      version: number, hash, size: bytes.length, mediaType: request.mediaType, at, by, ...(request.note ? { note: request.note } : {}),
    })
    if (request.artifactId) {
      const existing = this.find(artifacts, request.artifactId)
      const last = latestVersion(existing)
      // The same bytes again is not a new version.
      if (last.hash === hash && existing.title === request.title) return { artifact: existing, version: last }
      const version = make(last.version + 1, request.by)
      const artifact: LibraryArtifact = { ...existing, title: request.title, updatedAt: at, versions: [...existing.versions, version] }
      await this.save(artifacts.map(each => each.id === artifact.id ? artifact : each))
      return { artifact, version }
    }
    const version = make(1, request.by)
    const artifact: LibraryArtifact = { id: randomUUID(), title: request.title, createdAt: at, updatedAt: at, versions: [version], ...(request.sessionId ? { sessionId: request.sessionId } : {}) }
    await this.save([...artifacts, artifact])
    return { artifact, version }
  }

  async publish(request: PublishRequest): Promise<{ artifact: LibraryArtifact; version: LibraryVersion }> {
    const normalized = normalizePublish(request)
    const bytes = typeof normalized.content === 'string' ? new TextEncoder().encode(normalized.content) : normalized.content
    return await serial(this.root, async () => this.add(await this.load(), normalized, bytes))
  }

  async list(): Promise<LibraryArtifact[]> {
    return (await this.load()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async read(id: string): Promise<LibraryArtifact> {
    return this.find(await this.load(), id)
  }

  async content(id: string, version?: number): Promise<{ bytes: Uint8Array; version: LibraryVersion }> {
    const artifact = await this.read(id)
    const chosen = version === undefined ? latestVersion(artifact) : artifact.versions.find(each => each.version === version)
    if (!chosen) throw new LibraryError(`${artifact.title} has no version ${version}`, 'LIBRARY_NOT_FOUND')
    if (!HASH.test(chosen.hash)) throw new LibraryError('the artifact index names a bad hash', 'LIBRARY_FAILED')
    try {
      return { bytes: new Uint8Array(await readFile(join(this.root, 'content', chosen.hash))), version: chosen }
    } catch (error) {
      throw new LibraryError(`the content of ${artifact.title} v${chosen.version} is missing`, 'LIBRARY_FAILED', { cause: error })
    }
  }

  async restore(id: string, version: number): Promise<{ artifact: LibraryArtifact; version: LibraryVersion }> {
    const { bytes, version: old } = await this.content(id, version)
    return serial(this.root, async () => {
      const artifacts = await this.load()
      const artifact = this.find(artifacts, id)
      const last = latestVersion(artifact)
      if (last.hash === old.hash) return { artifact, version: last }
      return this.add(artifacts, normalizePublish({ title: artifact.title, content: bytes, mediaType: old.mediaType, artifactId: id, note: `Restored v${version}`, by: 'user' }), bytes)
    })
  }
}

/** Provides `ctx.library` from a folder on this machine. */
export const libraryLocal = {
  name: 'library-local',
  apply(ctx: Context, config: LocalLibraryConfig): void {
    new LocalArtifactLibrary(ctx, config)
  },
}
