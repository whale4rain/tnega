# Memory seam

Memory is a three-role capability seam:

| Role | Package | Responsibility |
| --- | --- | --- |
| Service Definition | `@tnega/memory` | `ctx.memory` contract: each scope's core, its topic files (list, read, write, edit, delete) and change history |
| Service Provider | `@tnega/memory-local` | Markdown files, write serialization, size limits and atomic replacement |
| Consumer | `@tnega/tool-memory` | The `memory` tool, the memory section of the prompt frame, and project-memory curation after compaction |
| Consumer | `@tnega/memory-dream` | Dreaming: background curation of project memory from sessions that changed and went quiet |
| Consumer | `@tnega/memory-routes` | `/api/memory/*`: list, read, write and delete files, history, old versions, restore and candidates |
| Folder | `@tnega/memory-blackboard` | A Project's blackboard `memory` records as a `MemoryFolder` (the `shared` scope) |
| Folder | `@tnega/memory-pg` | One owner's memory folder in Postgres (a server member's user scope) |

Each scope is a folder: a core file that is always loaded, and topic files the agent opens on demand.

| Scope (API / tool) | Core | Topic files |
| --- | --- | --- |
| `global` / `user` | `~/.tnega/MEMORY.md` (`TNEGA_HOME`) | `~/.tnega/memory/**.md` |
| `project` / `workspace` | `<workspace>/.tnega/MEMORY.md` | `<workspace>/.tnega/memory/**.md` |
| `shared` / `project` | none | a Project's blackboard `memory` records, one file each (Project threads only) |

A `MemoryFolder` is a scope kept somewhere else than the provider's own files; the composition hands it to `memory-local`:

- `shared`: in a Project, each thread's memory has a third scope over the blackboard's `memory` records (`<id>.md`, `:` in an id shown as `+`). A record without a description shows its first line; records from the automatic extractor are `(unverified)`. Every write is a new record version with the version it read, so a concurrent change fails instead of overwriting; the record versions are the history, and restore commits an older version again. Threads use the `memory` tool for it; `write_memory` stays the coordinator's.
- `user` on a server: with accounts and state on Postgres, a member's user scope is their own rows (`memory_file`, `memory_change`, owner `member:<login>`), never the server's tnega home. Old contents are kept for the newest 20 changes of each file and 600 changes per owner. The server owner's own folders keep the home file.

Existing lowercase `memory.md` files are moved to the new names on first access. Each core is limited to 4,000 characters; topic files to 8,000 characters and 200 per scope. A topic file starts with frontmatter the provider owns (`description`, which says when to read the file, and `updated`). Paths are relative, end in `.md`, are at most three levels deep and have no hidden or `..` segments. Text that looks like a credential is refused. Every change is appended to `memory/.history.jsonl` with its author (`agent`, `user`, `compaction`, `dream`) and the file's previous text, so `restore` can put a file back as it was before any change (once the history passes 1 MB, old text is kept only for the newest 20 changes of each file).

The memory section of the prompt frame holds each core in full and one index line per topic file (`path: description`, at most 80 per scope; past that the most recently updated, then a pointer to `memory list`). The frame is built at a session's first request and at compaction only, so a memory write never moves the cached prefix: the agent sees its own writes in the tool result, and other writers' changes at the next compaction or session.

Who writes: the main agent, through the `memory` tool (list, read, search, write, edit, delete); the user scope only during a run whose latest user message asks to remember something. Memory reads need no approval; writes are the workspace-write tier.

Subagents can read memory but not write it. A subagent that ends its answer with `Memory candidates:` and bullets has them queued in `memory/.candidates.jsonl` (workspace scope, at most 50); the dreamer weighs them and clears the queue.

Compaction (before the frame is rebuilt) and dreaming are background writers of the workspace scope. Both see the folder (`memorySnapshot`: the core, then topic bodies up to 12,000 characters, then index lines only) and answer with file operations (`{"ops": [...]}`: write, edit with an optional wider description, delete; at most 12), which `applyMemoryOps` applies one by one: a refused operation is reported and the rest still apply. When facts conflict, the shared rules say: replace the old fact rather than keep both, merge files that contradict each other, a fact a person states beats an older one and any unverified file, and a fact inferred from the work never replaces one a person stated. The snapshot shows each file's description, `updated` and `unverified` as attributes and its body as text, so edits quote the body only. An operation whose fact no person stated marks the file `unverified: true`; the index shows `(unverified)` and an edit keeps the mark unless its writer says otherwise.

## Dreaming

Compaction only curates memory for long sessions. Dreaming covers the rest: the web and desktop host mount `@tnega/memory-dream` on its root context, and every five minutes it looks at the System Config workspaces (plus the default workspace) for sessions that changed since their last dream and have been quiet for `memoryDream.idleMinutes` (10 by default). It reads only what users and the assistant said since the last dream (no tool calls or results, no messages from other agents), together with any queued subagent candidates, asks the model for file operations in one request, and applies them through `ctx.memory`. A workspace with only queued candidates is dreamed too. Global memory is never written this way.

Sessions are read straight from the JSONL file, never opened as a log, because opening a log can repair it and a background reader must not write to a session another process is running. Progress per session (last event read, event count) is kept in `<tnega home>/workspaces/<key>/memory-dream.json`; a failed request leaves it unchanged so the same conversations are read next time. One dream runs at a time across all workspaces, a workspace is dreamed at most every 15 minutes, and after a failure it waits 30 minutes. `GET /api/memory/dream?workspace=` reports the last dream and `POST` runs one now. Settings > Model > Dreaming turns it off, picks the model route and sets the quiet time. The consumer does not import a memory provider: the host passes `openMemory`, which mounts `@tnega/memory-local` for one dream.
