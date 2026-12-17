import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    library: ArtifactLibrary
  }
}

/** Who made a version: tnega publishing it, or a person restoring an older one. */
export type VersionAuthor = 'agent' | 'user'

export interface LibraryVersion {
  /** 1, 2, 3… in the order they were made. */
  version: number
  /** sha256 of the bytes, lowercase hex. */
  hash: string
  size: number
  mediaType: string
  /** ISO time. */
  at: string
  by: VersionAuthor
  /** One line on what changed, as the version menu shows it. */
  note?: string
}

/** An artifact a task made: a page, doc, sheet, image… with every version it has had. */
export interface LibraryArtifact {
  id: string
  title: string
  /** The session that made it ("Made in"). */
  sessionId?: string
  createdAt: string
  updatedAt: string
  versions: LibraryVersion[]
}

export interface PublishRequest {
  title: string
  content: string | Uint8Array
  /** Defaults to text/plain for a string and application/octet-stream for bytes. */
  mediaType?: string
  /** Revise this artifact instead of making a new one. */
  artifactId?: string
  note?: string
  sessionId?: string
  by?: VersionAuthor
}

export type LibraryErrorCode = 'LIBRARY_INVALID' | 'LIBRARY_NOT_FOUND' | 'LIBRARY_FAILED'

export class LibraryError extends Error {
  override name = 'LibraryError'

  constructor(message: string, readonly code: LibraryErrorCode, options?: ErrorOptions) {
    super(message, options)
  }
}

export const MAX_LIBRARY_BYTES = 16 * 1024 * 1024
export const MAX_TITLE_CHARS = 200
export const MAX_NOTE_CHARS = 300

/** The latest version, which is what a card shows. */
export function latestVersion(artifact: LibraryArtifact): LibraryVersion {
  const last = artifact.versions.at(-1)
  if (!last) throw new LibraryError(`${artifact.id} has no versions`, 'LIBRARY_FAILED')
  return last
}

/** Checks a request and fills in its defaults; a Provider calls it before storing anything. */
export function normalizePublish(request: PublishRequest): Required<Pick<PublishRequest, 'title' | 'content' | 'mediaType' | 'by'>> & Pick<PublishRequest, 'artifactId' | 'note' | 'sessionId'> {
  const title = request.title.trim()
  if (!title) throw new LibraryError('title must not be empty', 'LIBRARY_INVALID')
  if (title.length > MAX_TITLE_CHARS) throw new LibraryError(`title must be at most ${MAX_TITLE_CHARS} characters`, 'LIBRARY_INVALID')
  const size = typeof request.content === 'string' ? new TextEncoder().encode(request.content).length : request.content.length
  if (size === 0) throw new LibraryError('content must not be empty', 'LIBRARY_INVALID')
  if (size > MAX_LIBRARY_BYTES) throw new LibraryError(`content is larger than ${MAX_LIBRARY_BYTES} bytes`, 'LIBRARY_INVALID')
  const note = request.note?.trim()
  return {
    title,
    content: request.content,
    mediaType: request.mediaType?.trim() || (typeof request.content === 'string' ? 'text/plain' : 'application/octet-stream'),
    by: request.by ?? 'agent',
    ...(request.artifactId ? { artifactId: request.artifactId } : {}),
    ...(note ? { note: note.slice(0, MAX_NOTE_CHARS) } : {}),
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
  }
}

/**
 * The artifacts of one workspace's tasks (docs/design/app.md, "Artifacts").
 * Every publish of an existing artifact is a new immutable version; nothing is
 * changed in place, and restoring an old version makes a new one from it.
 * Projects keep their own Library on the blackboard.
 */
export abstract class ArtifactLibrary extends Service {
  constructor(ctx: Context) {
    super(ctx, 'library')
  }

  abstract publish(request: PublishRequest): Promise<{ artifact: LibraryArtifact; version: LibraryVersion }>
  /** Newest change first. */
  abstract list(): Promise<LibraryArtifact[]>
  /** @throws LibraryError `LIBRARY_NOT_FOUND` */
  abstract read(id: string): Promise<LibraryArtifact>
  /** The bytes of a version, the latest when `version` is left out. */
  abstract content(id: string, version?: number): Promise<{ bytes: Uint8Array; version: LibraryVersion }>
  /** Make a new version with the bytes of an older one. */
  abstract restore(id: string, version: number): Promise<{ artifact: LibraryArtifact; version: LibraryVersion }>
}
