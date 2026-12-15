import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    subagents: SubagentService
  }
}

export type SubagentMode = 'spawn' | 'fork'
export type SubagentStatus = 'running' | 'idle' | 'ready' | 'failed'
export type SubagentAudience = 'agent' | 'user'

export interface SubagentStartRequest {
  parentId: string
  task: string
  label?: string
  mode?: SubagentMode
  audience?: SubagentAudience
  /** A job controller can deliver completion instead of the default parent report. */
  reportCompletion?: boolean
  /** A named kind of child from {@link SubagentService.profiles}: its own instructions, tools and model. */
  profile?: string
}

/** A kind of child the Provider can start, as the parent sees it. */
export interface SubagentProfileInfo {
  name: string
  /** When to pick it, for the parent's tool description. */
  description: string
}

export interface SubagentEntry {
  id: string
  parentId: string
  label: string
  mode: SubagentMode
  audience: SubagentAudience
  /** The profile it was started with, if any. */
  profile?: string
  status: SubagentStatus
  createdAt: number
  updatedAt: number
  depth: number
  lastOutput?: string
  resultChars?: number
  resultTruncated?: boolean
}

/** Character coordinates count Unicode code points, so pages never split surrogates. */
export interface SubagentResultRange {
  offset?: number
  limit?: number
}

export interface SubagentResultPage {
  output: string
  totalChars: number
  nextOffset: number | null
  status: SubagentStatus
}

export type SubagentScope = 'children' | 'descendants'

export class SubagentError extends Error {
  override name = 'SubagentError'
}

/** Delegation, adjacency checks, and durable child discovery. */
export abstract class SubagentService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'subagents')
  }

  abstract start(request: SubagentStartRequest): Promise<SubagentEntry>
  /** Kinds of child this Provider can start besides the general one; none by default. */
  profiles(): readonly SubagentProfileInfo[] {
    return []
  }
  abstract send(senderId: string, recipientId: string, message: string): Promise<void>
  abstract list(parentId: string, scope?: SubagentScope): Promise<SubagentEntry[]>
  abstract readResult(parentId: string, id: string, range?: SubagentResultRange): Promise<SubagentResultPage>
  /**
   * Settles once no subagent of this scope is running (at once when none
   * is). A host that lends the scope something only while work runs (a box
   * lease) holds it until then, since children outlive their parent's turn.
   */
  abstract settled(): Promise<void>
}
