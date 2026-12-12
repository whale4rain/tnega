# @tnega/tool-recall

The model-visible `recall` tool: read back the original messages a compaction
took out of the context, from the current Session's append-only log.

A compaction summary ends with an index of the turns it replaced, each with
its `#first-last` log range (see `@tnega/compaction`). `recall({ ref: "#41-87" })`
returns those messages as the model first saw them (tool results through
`renderToolResult`), paged under a size cap. `recall({ query })` finds words in
messages that are no longer in the context. Read-only; it never leaves the
current Session.
