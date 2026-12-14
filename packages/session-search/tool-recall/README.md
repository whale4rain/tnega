# @tnega/tool-recall

The model-visible `recall` tool: read back the original messages a compaction
took out of the context, from the current Session's append-only log.

A compaction summary ends with an index of the turns it replaced, each with
its `#first-last` log range (see `@tnega/compaction`). `recall({ ref: "#41-87" })`
returns those messages as the model first saw them (tool results through
`renderToolResult`), paged under a size cap. `recall({ query })` finds words in
messages that are no longer in the context. Read-only; it never leaves the
current Session.

It is for what the agent did or saw and can no longer find: command output,
errors, the user's earlier messages, its own replies and changes. To see a
file or page as it is now, the agent reads it again with the usual tools;
both the tool description and the index hint say so.
