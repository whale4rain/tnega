# Memory seam

Memory is a three-role capability seam:

| Role | Package | Responsibility |
| --- | --- | --- |
| Service Definition | `@tnega/memory` | `ctx.memory` contract: each scope's core, its topic files (list, read, write, edit, delete) and change history |
| Service Provider | `@tnega/memory-local` | Markdown files, write serialization, size limits and atomic replacement |
| Consumer | `@tnega/tool-memory` | The `memory` tool, the memory section of the prompt frame, and project-memory curation after compaction |
| Consumer | `@tnega/memory-dream` | Dreaming: background curation of project memory from sessions that changed and went quiet |

Each scope is a folder: a core file that is always loaded, and topic files the agent opens on demand.

| Scope (API / tool) | Core | Topic files |
| --- | --- | --- |
| `global` / `user` | `~/.tnega/MEMORY.md` (`TNEGA_HOME`) | `~/.tnega/memory/**.md` |
| `project` / `workspace` | `<workspace>/.tnega/MEMORY.md` | `<workspace>/.tnega/memory/**.md` |

Existing lowercase `memory.md` files are moved to the new names on first access. Each core is limited to 4,000 characters; topic files to 8,000 characters and 200 per scope. A topic file starts with frontmatter the provider owns (`description`, which says when to read the file, and `updated`). Paths are relative, end in `.md`, are at most three levels deep and have no hidden or `..` segments. Text that looks like a credential is refused. Every change is appended to `memory/.history.jsonl` with its author (`agent`, `user`, `compaction`, `dream`).

The memory section of the prompt frame holds each core in full and one index line per topic file (`path: description`, at most 80 per scope; past that the most recently updated, then a pointer to `memory list`). The frame is built at a session's first request and at compaction only, so a memory write never moves the cached prefix: the agent sees its own writes in the tool result, and other writers' changes at the next compaction or session.

Who writes: the main agent, through the `memory` tool (list, read, search, write, edit, delete); the user scope only during a run whose latest user message asks to remember something. Subagents can read memory but not write it. Compaction and dreaming rewrite the workspace core and are shown the topic index so they do not copy it. Memory reads need no approval; writes are the workspace-write tier.

## Dreaming

Compaction only curates memory for long sessions. Dreaming covers the rest: the web and desktop host mount `@tnega/memory-dream` on its root context, and every five minutes it looks at the System Config workspaces (plus the default workspace) for sessions that changed since their last dream and have been quiet for `memoryDream.idleMinutes` (10 by default). It reads only what users and the assistant said since the last dream (no tool calls or results, no messages from other agents), asks the model for the updated `MEMORY.md` in one request, and writes it through `ctx.memory`. Global memory is never written this way.

Sessions are read straight from the JSONL file, never opened as a log, because opening a log can repair it and a background reader must not write to a session another process is running. Progress per session (last event read, event count) is kept in `<tnega home>/workspaces/<key>/memory-dream.json`; a failed request leaves it unchanged so the same conversations are read next time. One dream runs at a time across all workspaces, a workspace is dreamed at most every 15 minutes, and after a failure it waits 30 minutes. `GET /api/memory/dream?workspace=` reports the last dream and `POST` runs one now. Settings > Model > Dreaming turns it off, picks the model route and sets the quiet time. The consumer does not import a memory provider: the host passes `openMemory`, which mounts `@tnega/memory-local` for one dream.
