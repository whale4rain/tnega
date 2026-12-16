<p align="center">
  <img src="docs/assets/tnega-icon.png" alt="Tnega: a geometric cloud cut once across" width="112" />
</p>

<h1 align="center">Tnega</h1>

<p align="center">
  <b>A workspace where agents write code, edit documents, operate apps and run whole projects alongside you — locally, on a remote machine or in isolated boxes.</b><br />
  Desktop app, Web UI, terminal client, remote daemon, multi-user server and a TypeScript agent harness. “Tnega” is “agent” backwards.
</p>

<p align="center">
  <a href="https://github.com/whale4rain/tnega/releases/latest">Download</a> ·
  <a href="#install">Install</a> ·
  <a href="docs/guide/README.md">Guide</a> ·
  <a href="docs/guide/server.md">Server &amp; Daemon</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/zh-CN.md">中文</a>
</p>

![A coding session beside the Workbench, with the edited file open in Files](docs/assets/workbench.png)

## Why Tnega

- **Everything in one window.** The conversation sits beside a side panel with
  Overview (including context usage), your files, Git changes, terminals,
  Memory, GitHub pull requests, temporary side chat and a browser the agent can
  drive, so you review its work where it happens.
- **Projects that work like a team.** Give a project a goal and talk to it like
  a group chat. A coordinator routes work into Threads — each in its own Git
  worktree or isolated box — with decision cards for what only you can decide,
  an away digest on return, and batched thread reports. Scheduled **Routines**
  keep recurring work moving even when no window is open.
- **Bring your own model.** Any OpenAI-compatible (Chat Completions or
  Responses) or Anthropic Messages route, such as DeepSeek, OpenAI, Anthropic or
  a local server, chosen per session with its thinking level and Files API image
  deduplication.
- **Safe by default.** Shell writes run in a local sandbox on Linux, macOS and
  Windows (failing closed when no sandbox is available), with optional per-host
  command network rules and a host-side secret store whose values are injected
  into commands and masked in output so the model never sees them. Approvals can
  ask you, or let a reviewer model decide and escalate when unsure.
- **Local-first, ready for remote machines and servers.** By default, Sessions
  are plain JSONL event logs under `~/.tnega` and nothing leaves your machine
  except the model requests and network tools you configure. When you need more,
  pair another computer with `tnega daemon` or run `tnega server` with Postgres
  storage, accounts, and per-person gVisor or E2B microVM boxes.

## What you can do

**Code, Docs and Chat.** Switch work kinds in one sidebar with **Home** (lists
across every project and folder) and `⌘K` search. Choose **Model**, **Thinking**
level and plain-word **Permissions** (`Read only`, `Ask before running`, `Full
access`) per session, with deferred large tool families (`tool_search`), paged
`read_file` and atomic `edit_file`, parallel read-only tool calls, workspace
search, `@` file mentions, slash commands, skills, MCP servers, and DeepSeek
`web_search` / `web_fetch`.

**Review GitHub pull requests.** Paste a PR link or open one from **Home** to
inspect checks, diffs and comments in the **Pull request** tab, or start a
**Review** run where Tnega drafts inline review notes (`draft_review`) you can
edit and submit back to GitHub.

**Ask `/btw` without derailing the run.** Use `/btw` (in Web, Desktop and TUI)
or **Temporary chat** in the session menu to ask a quick side question about the
open session without saving to the log or interrupting a running agent.

**Work with documents and rich replies.** Create and edit DOCX, XLSX and PPTX
with themes, tables and native charts; generated files open as zoomable
previews. Agents can also attach workspace files directly (`send_file`) and
render small interactive interfaces (`show_ui`) for choices, forms, tables and
cards.

**Run projects and routines.** Collapsible **Projects** in the sidebar list
main Chat and Threads on a rail, while **Home** highlights what needs you,
what is running and what finished today. Reply to any Thread directly, answer
decision cards when only you can decide, schedule recurring **Routines**, and
bound unattended server runs with turn and token limits.

**Review, browse and use desktop apps.** Syntax-highlighted Files with safe
saves, unified or side-by-side Changes diffs, persistent terminals, an embedded
agent browser with page-change `find` / `read` tools, `browser_steps` sequences,
tabs, console/network inspection and element picking, plus opt-in **Computer
use** (via `cua-driver`) with accessibility-tree element targeting, cropped
change screenshots with set-of-marks, per-app `look` / `click` / `full` tiers
and risk-flagged approvals.

**Keep long tasks moving with Memory and `recall`.** Topic-file **Memory**
folders across User, Workspace and Project scopes (backed by Postgres for server
accounts) let background writers organize knowledge, browsable and undoable in
the **Memory** tab. Background compaction at 60% context indexes compacted turns
for `recall`, streams background jobs with stop controls, lets agents ask
questions (including masked secret inputs), and resumes sessions and Threads
from durable logs after any restart.

![A project conversation beside its side panel, with a pull request card and Threads](docs/assets/projects.png)

Tnega uses the **Paper** design language ([`docs/design/app.md`](docs/design/app.md)):
a warm frame holding white rounded work surfaces without hairline borders, one
unified sidebar with **Home** and `⌘K` search, and quiet **Signals** (a rust
dot only when something needs you, a pulsing grey dot while working, and relative
time otherwise). Light, dark and system themes come in seven palettes:
**Paper** (default), Umbrella, Carbon, Sky, Sand, Forest and Graphite. Density,
text size and reading width are adjustable, and `tnega tui` keeps a compact
weather strip in its status line.

## Install

### Desktop

Download the installer for your system from
[Releases](https://github.com/whale4rain/tnega/releases/latest):

| System | File |
| --- | --- |
| Windows | `Tnega-Setup-<version>.exe` |
| macOS, Apple silicon | `Tnega-<version>-arm64.dmg` |
| Linux | `Tnega-<version>-x86_64.AppImage` or `Tnega-<version>-amd64.deb` |

Open it, then add your model and API key in **Settings**. Windows and Linux
update themselves (choose **Stable** or **Preview** under **Settings → About &
updates**). The macOS app is ad-hoc signed without an Apple Developer ID: on
first open, allow it under **System Settings → Privacy & Security → Open
Anyway**, and later updates show **Download** instead of replacing the app in
place.

### npm (Web UI, terminal, daemon and server)

Requires **Node.js 22.19 or later**.

```bash
npm install -g tnega
tnega web          # open http://127.0.0.1:3080 and set your model in Settings
```

To install the latest preview build, use `npm install -g tnega@preview`.

## The terminal client

Run `tnega` in the folder you want the agent to work on. It opens the terminal
client, which shares sessions with the Web and desktop apps.

![The terminal client after a finished run](docs/assets/tui.png)

```bash
tnega                  # start a session here (same as tnega tui)
tnega tui --continue   # reopen the latest session in this folder
tnega --help           # every command and option
```

Replies stream in with folded tool steps, `/` and `@file` completion, `/btw`
side questions above the composer, tool approvals, diffs and the model picker.
Press `?` on an empty prompt to see every key. While the agent works, Enter
queues your next message for after the run, Tab steers the agent with it right
away, and Esc stops it. A small weather strip in the status line shows what it
is doing. Projects open in the Web app with `/web`. The
[TUI README](packages/tui/README.md) lists all keys and commands.

To run a single task without any interface:

```bash
export TNEGA_API_KEY=your-api-key
tnega run "Reply with: hello"
tnega run --allow-shell "list the files here"   # shell tools are opt-in
```

On PowerShell, set the key with `$env:TNEGA_API_KEY = 'your-api-key'`. The
[CLI guide](packages/cli/README.md) covers model routes, environment variables
and flags.

## Server, remote daemon and isolated boxes

When you want to run Tnega for a team or keep agent execution isolated from your
laptop:

```bash
tnega server init      # configure Postgres, master key and first owner account
tnega server start     # start the multi-user server with account login & Settings → Server
tnega server deploy    # deploy helper for Linux hosts
tnega daemon           # pair and serve another machine's folders, terminals & browser over WebSocket
tnega boxd             # single root helper for gVisor boxes on Linux hosts (no KVM needed)
```

Each signed-in person's workspace — and each server Project thread — can run in
its own isolated box (gVisor via `tnega boxd` or Firecracker microVMs via E2B),
configured from `.tnega/environment.toml` and routed through a per-box egress
proxy that enforces host allowlists and injects API keys without exposing secret
values inside the box. See the [Server & daemon guide](docs/guide/server.md).

## Learn more

- [Using Tnega](docs/guide/README.md): sessions, models, permissions, sandbox,
  secrets, command network rules, computer use and desktop updates.
- [Server & daemon](docs/guide/server.md): Postgres sessions, accounts, device
  pairing, `tnega daemon`, `tnega boxd` and gVisor / E2B boxes.
- [Projects](docs/project/README.md): coordinator, Threads, Routines, Memory and
  the Library.
- [App design](docs/design/app.md) &
  [Design guide](docs/design/tnega-design.md): interface rules, Paper frame and
  tokens, palettes and the TUI weather strip.
- [Architecture decisions](docs/adr/): capability seams, sandboxing, secrets,
  computer use, microVM boxes, approval and the browser.

## Build on the harness

The npm package is also a TypeScript library. Tnega's core is a composable
Agent Harness: scoped plugins connect the model, tools and durable Sessions,
and disposing a plugin reverses everything it registered. Capabilities such as
files (`ctx.fs`), processes (`ctx.process`), session storage
(`ctx.sessionStore`), blobs (`ctx.blobs`), search, sandbox, secrets, browser,
computer use, machines (`ctx.machines`) and control effects (`ctx.effects`) are
seams — a service definition with swappable local or remote providers and
consumers (see [ADR 0006](docs/adr/0006-capability-seams.md)).

Start with [core](packages/core/README.md), [agent](packages/agent/README.md),
[CLI and runtime](packages/cli/README.md) and the [domain vocabulary](CONTEXT.md).

## Develop

```bash
pnpm install
pnpm tnega web --port 3080        # runtime and Web server
pnpm --filter @tnega/web dev      # Web UI with hot reload
pnpm tnega tui                    # terminal client from source
```

Run the checks your change needs: `pnpm test` (code layer), `pnpm test:all`
(code + host E2E/smoke layer), `pnpm typecheck`, `pnpm lint` and `pnpm build`.
Contributor rules are in [AGENTS.md](AGENTS.md), and desktop work lives in
[apps/desktop](apps/desktop/README.md). Feature PRs leave `CHANGELOG.md` alone;
the release-prep commit writes it. Releases are cut by tagging and running the
Release workflow, see [docs/publish](docs/publish/README.md).

## License

[MIT](LICENSE)
