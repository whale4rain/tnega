/**
 * The live events of the runs in flight on this host, for more than the
 * client that started them (v2 gateway design §2.5). A run publishes every
 * frame it writes to its own stream; a client whose stream was cut (its
 * gateway went away) attaches again and gets the rest of the run from here.
 */
export type RunFrame = object

interface Feed {
  listeners: Set<(frame: RunFrame) => void>
  ended: Set<() => void>
}

export class RunFeeds {
  private readonly feeds = new Map<string, Feed>()

  /** A run started under `key`: publish its frames with the returned function. */
  open(key: string): { publish(frame: RunFrame): void; close(): void } {
    const feed: Feed = { listeners: new Set(), ended: new Set() }
    this.feeds.set(key, feed)
    return {
      publish: frame => {
        for (const listener of [...feed.listeners]) {
          try {
            listener(frame)
          } catch {
            // One watcher's broken socket must not stop the run or the others.
          }
        }
      },
      close: () => {
        if (this.feeds.get(key) === feed) this.feeds.delete(key)
        for (const end of [...feed.ended]) end()
        feed.listeners.clear()
        feed.ended.clear()
      },
    }
  }

  /**
   * Follow the run under `key` from now on. Undefined when no run is in
   * flight here. `ended` runs once, when the run closes.
   */
  watch(key: string, listener: (frame: RunFrame) => void, ended: () => void): (() => void) | undefined {
    const feed = this.feeds.get(key)
    if (!feed) return undefined
    feed.listeners.add(listener)
    feed.ended.add(ended)
    return () => {
      feed.listeners.delete(listener)
      feed.ended.delete(ended)
    }
  }
}
