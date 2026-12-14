# Memory

Persistent memory as a folder per scope. `memory` is the Service Definition
(`ctx.memory`), `memory-local` the file Provider, `tool-memory` the frame
section and the model-visible `memory` tool, `memory-dream` the background
writer.

| Scope (API / tool) | Core (always in the frame) | Topic files (read on demand) |
| --- | --- | --- |
| `global` / `user` | `~/.tnega/MEMORY.md` (`TNEGA_HOME`) | `~/.tnega/memory/**.md` |
| `project` / `workspace` | `<workspace>/.tnega/MEMORY.md` | `<workspace>/.tnega/memory/**.md` |

- The frame carries each core in full and one index line per topic file
  (`path: description`, at most 80 per scope). It is built at a session's
  first request and at compaction only, so writes never move the cached prefix.
- Topic files start with frontmatter the provider owns (`description`,
  `updated`). Paths are relative, `.md`, at most three levels, no hidden or `..`
  segments. Every change is appended to `memory/.history.jsonl` with its author.
- Who writes: the main agent (user scope only after the person asks to be
  remembered), compaction and dreaming (the workspace core). Subagents read only.
