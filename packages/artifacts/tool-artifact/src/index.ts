import { extname } from 'node:path'
import type { Context } from '@tnega/core'
import type { WorkspaceFs } from '@tnega/fs'
import type { ArtifactLibrary } from '@tnega/library'
import { PathSandboxError, record, ToolInputError, type ToolDefinition } from '@tnega/tools'

export const PUBLISH_ARTIFACT_TOOL_NAME = 'publish_artifact'

export interface ToolArtifactConfig {
  /** Workspace root, for `path`. */
  cwd?: string
  /** The session publishing, shown as "Made in". */
  sessionId?: string
}

const MEDIA_TYPES: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html', '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ts': 'text/x-typescript', '.js': 'text/javascript', '.py': 'text/x-python',
}

export function mediaTypeOf(path: string): string {
  return MEDIA_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

function text(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ToolInputError(`${key} must be a string`)
  return value.trim() ? value : undefined
}

/**
 * Model-facing `publish_artifact` for a task: save a page, doc, sheet, image…
 * as an artifact the person sees as a card in the chat and opens in the side
 * panel. Revising one (`artifact_id`) makes a new version; old ones stay.
 */
export function createPublishArtifactTool(library: ArtifactLibrary, fs: WorkspaceFs, sessionId?: string): ToolDefinition {
  return {
    schema: {
      name: PUBLISH_ARTIFACT_TOOL_NAME,
      description: 'Publish a deliverable as an artifact the user opens beside the chat: a report page (HTML), a doc (Markdown), a sheet (CSV), an image, a PDF or Office file. Give content, or a workspace path. To change one you published, pass its artifact_id: that saves a new version (the user can see every version and what changed), so always say what changed in note. When the user sends you comments on an artifact, address them and publish the next version.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'What it is, as the card shows it.' },
          content: { type: 'string', description: 'The content itself, for text artifacts.' },
          path: { type: 'string', description: 'A workspace file to publish instead of content.' },
          media_type: { type: 'string', description: 'text/html, text/markdown, text/csv… Defaults to text/plain for content, or from the file extension for path.' },
          artifact_id: { type: 'string', description: 'The id of your artifact to revise; omit for a new one.' },
          note: { type: 'string', description: 'One line on what changed in this version.' },
        },
        required: ['title'],
      },
    },
    async execute(input) {
      const args = record(input)
      const title = text(args, 'title')
      if (!title) throw new ToolInputError('title must name the artifact')
      const path = text(args, 'path')
      const content = text(args, 'content')
      if (path && content) throw new ToolInputError('give content or path, not both')
      let bytes: string | Uint8Array
      let mediaType = text(args, 'media_type')?.trim()
      if (path) {
        try {
          bytes = await fs.readFile(path)
        } catch (error) {
          if (error instanceof PathSandboxError) throw new ToolInputError(`${path} is outside the workspace`)
          throw new ToolInputError(`${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
        }
        mediaType ??= mediaTypeOf(path)
      } else if (content) {
        bytes = content
      } else {
        throw new ToolInputError('give content or a workspace path')
      }
      const artifactId = text(args, 'artifact_id')?.trim()
      const note = text(args, 'note')
      const { artifact, version } = await library.publish({
        title: title.trim(), content: bytes,
        ...(mediaType ? { mediaType } : {}),
        ...(artifactId ? { artifactId } : {}),
        ...(note ? { note } : {}),
        ...(sessionId ? { sessionId } : {}),
      })
      return { artifact_id: artifact.id, title: artifact.title, version: version.version, media_type: version.mediaType, size: version.size }
    },
  }
}

export const toolArtifact = {
  name: 'tool-artifact',
  inject: ['tools', 'fs', 'library'],
  apply(ctx: Context, config: ToolArtifactConfig = {}): void {
    ctx.tools.register(createPublishArtifactTool(ctx.library, ctx.fs.workspace(config.cwd ?? process.cwd()), config.sessionId))
  },
}
