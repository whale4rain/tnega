import { Service, type Context } from '@tnega/core'
import type { ReplyPath, SignalInput, SourceRecord, TopicRef } from '@tnega/desk'

declare module '@tnega/core' {
  interface ServiceMap {
    sources: SourcesService
  }
}

/** A webhook as it arrived: headers in lower case, and the raw body the signature covers. */
export interface WebhookRequest {
  headers: Readonly<Record<string, string | undefined>>
  body: Uint8Array
}

export type WebhookResult =
  /** Signals to receive; an event the Source does not treat as one gives none. */
  | { kind: 'signals'; signals: SignalInput[] }
  /** The request is not this Source's: wrong signature, malformed body. Answered with `status`. */
  | { kind: 'reject'; status: number; reason: string }
  /**
   * The platform checks the hook URL before it sends events (Slack's and
   * Feishu's `url_verification`): answer it with this body and no Signals.
   */
  | { kind: 'answer'; status: number; contentType: 'application/json' | 'text/plain'; body: string }

export interface OutgoingMessage {
  text: string
  purpose: 'ack' | 'answer' | 'result' | 'ask'
}

export type SendResult =
  | { status: 'sent'; externalId?: string }
  /** The conversation can never receive it (deleted, locked): the message is dropped. */
  | { status: 'gone'; reason: string }

/**
 * One kind of Source (GitHub, Slack…). A kind is a reusable implementation;
 * a {@link SourceRecord} is one configuration of it. A kind translates its
 * platform's events into Signals and their Topics, drops its own bot's
 * messages, and writes replies back.
 */
export interface SourceKind {
  kind: string
  title: string
  /** Checks a configuration and returns it in its normal form; throws with a reason. */
  validate(config: unknown): Readonly<Record<string, unknown>>
  /** The name the Source is listed under, from its configuration: `owner/repo`. */
  name(config: Readonly<Record<string, unknown>>): string
  /** Whether this kind takes webhooks; a Source of it gets a hook URL and secret. */
  webhooks: boolean
  /**
   * Where a webhook Source's secret comes from: `generated` (the default) is
   * made by the Desk and shown once for the person to paste into the platform
   * (GitHub); `given` is the platform's own signing secret, which the person
   * pastes when adding the Source (Slack's signing secret, Feishu's Encrypt
   * Key). Either way it is stored as the Source's hook secret, never shown again.
   */
  hookSecret?: 'generated' | 'given'
  /** Configuration keys that are credentials (Feishu's Verification Token): kept, but never shown by the API. */
  privateConfig?: readonly string[]
  webhook?(source: SourceRecord, request: WebhookRequest): Promise<WebhookResult>
  /**
   * Reads a reference a Work's thread gives to follow a Topic (a link, `#12`)
   * into this Source's Topic; `undefined` when the reference is not this
   * Source's (another repository, another platform).
   */
  topicRef?(source: SourceRecord, ref: string): TopicRef | undefined
  /** Writes one message to a Topic's reply path. Throws on a passing failure; it is retried. */
  send(source: SourceRecord, path: ReplyPath, message: OutgoingMessage): Promise<SendResult>
}

/**
 * `ctx.sources`: the registry of Source kinds. Kinds register from their own
 * plugins; the Desk engine reaches them only through here, so it never
 * imports a kind.
 */
export class SourcesService extends Service {
  private readonly registered = new Map<string, SourceKind>()

  constructor(ctx: Context) {
    super(ctx, 'sources')
  }

  /** Adds a kind; a second kind with the same name is a composition error. */
  register(kind: SourceKind): () => void {
    if (this.registered.has(kind.kind)) throw new Error(`source kind ${kind.kind} is already registered`)
    this.registered.set(kind.kind, kind)
    return () => {
      if (this.registered.get(kind.kind) === kind) this.registered.delete(kind.kind)
    }
  }

  kind(name: string): SourceKind | undefined {
    return this.registered.get(name)
  }

  kinds(): SourceKind[] {
    return [...this.registered.values()]
  }
}

/** Mounts the registry: `await ctx.plugin(sources)`. */
export const sources = {
  name: 'desk-sources',
  apply(ctx: Context): void {
    // The service provides itself on `ctx`; kinds unregister with their own plugins.
    new SourcesService(ctx)
  },
}

export const name = '@tnega/desk-sources'
