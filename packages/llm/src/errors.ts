export class OpenAICompatibleError extends Error {
  override name = 'OpenAICompatibleError'

  constructor(
    readonly status: number,
    message: string,
    readonly detail?: string,
    /**
     * The response had started streaming when it failed, so the adapter did
     * not retry it: whatever arrived is incomplete. A caller that can redo
     * the whole step (the request-retry plugin) may.
     */
    readonly partial = false,
  ) {
    super(message)
  }
}
