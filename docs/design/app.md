# tnega app design (2026-12)

The design of the tnega app from December 2026. The source of truth is the design canvas
"tnega ideal interface" (28 boards, 1440 × 900); this file holds the rules that code follows.
It replaces Plain (`plain.md`) piece by piece: where they disagree, this file wins. Plain and its
leftovers are deleted in the last step of the rebuild.

Calm, like Claude's own app. No blue. Few icons. Words before icons. Rust only when something
needs you.

## Type and sizes

- Fonts: Geist (UI), Noto Sans SC (Chinese), JetBrains Mono (code), a serif only for the Home greeting.
- 13 px UI (`--text-sm`), 14 px chat, 12 px meta (`--text-xs`).
- Title bar 40 px (`--titlebar-h`, the desktop `TITLE_BAR_HEIGHT`), sidebar 248 px
  (`--sidebar-width`), rows 30 px (`--side-row-h`), 44 px on a phone.

## Colour

The default palette is **Paper**: a warm frame (`--bg`), white work surfaces (`--surface`), ink for
the one thing to press (`--accent`), three greys for text (`--text`, `--text-2`, `--text-3`), and
`--attention` (rust) as the only colour that asks for the person: a needs-you dot, the Home count,
the "Needs you" label. Never use rust for anything else, and never a filled pill for status.
Colours come only from `tokens.css`, light and dark together.

## Frame

- Surfaces, back to front: **frame** (sidebar and title bar, no border), **work surface** (chat,
  side panel: white, 12 px corners, a hairline), **inline card** (changes, needs-you, inside a
  surface), **floating** (menus and the search window only, one at a time).
- The frame is one 40 px row across the window: the sidebar's own buttons over the sidebar, the
  crumb and its `…` over the chat, the side panel's tabs over the panel. Below it, the chat and the
  side panel are work surfaces 8 px (`--frame-gap`) apart and 8 px from the window's edges.
- Inside a work surface `--bg` is the surface's white, so pieces that paint the page paint the surface.

## Surfaces

No hairline outlines on components (Ocean Rain, 12-15: one-line edges look cheap). The work
surfaces sit white on the warm frame with no border. Inline cards are filled tiles and buttons are
filled. The composer and menus are raised shells on a soft layered shadow. In dark, lift comes
from a lighter surface plus shadow. Dividers between list rows and the step rail stay.

## Layers

Every part has four layers. The first two show without doing anything; the third on hover or
focus; the fourth only when opened.

1. **Glance**: a name and one signal.
2. **Summary**: one grey line.
3. **Actions**: on hover or focus (on a touch screen, always).
4. **Detail**: when opened.

A part never shows more than one signal and one grey line until asked.

## Signals

Status is a signal, not a word (`Signal.tsx`, `lib/work-items.ts`):

- rust dot: needs you;
- pulsing grey dot: working (still under `prefers-reduced-motion`);
- otherwise the time since it last changed, in `--text-3` ("now", "5m", "3h", "Tue", "Oct 3").

The word ("Needs you", "Working", "Done") is for screen readers and tooltips only. A folded group
keeps one signal: a rust dot if anything in it needs you, else a grey dot and how many work.

## Sidebar

One sidebar for everything; there is no separate project page and no folder tree.

1. The title bar row: hide sidebar, search.
2. The kind of work: Code / Docs / Chat, three words in a sunken track (`role="radio"`). It picks
   what a new task is and which loose tasks are listed. Opening a task switches to its kind.
3. New task: the one boxed button.
4. Home, with how many things need you, in rust.
5. **Projects**: each project is a group you can fold (several open at once). Open, it shows
   "Chat" (the project's main chat) and then its threads on a rail. A project opens on its own
   while a thread needs you or it is on screen; folding is remembered. Archived projects wait
   behind "N archived".
6. The loose tasks of the chosen kind from every folder, newest first, under "Tasks", "Docs" or
   "Chats".
7. Settings at the foot.

Rows are one line: a title and one signal. A row that needs you is bold and shows a second grey
line (what it asks). Only actions (`…`) appear on hover or focus.

## Home

A new task's page: the greeting ("Good afternoon", serif), the composer, the folder the task will
run in (a word with a menu: every folder, Open a folder…, Remove from the list), then three lists
across every project and kind: **Needs you** (rust label), **Running**, **Done today**. Each row:
signal, title, one grey line, time.

## Search

⌘K / Ctrl+K, or the search button in the title bar, opens one floating window: tasks and threads by
title from every folder and project, then what was said in them ("In chats"), then "New task about
…". Arrow keys move, Enter opens, Escape closes.

## Still to come

The chat's layered turns and approvals above the composer, the side panel (Overview, Changes,
Files, Terminal, Browser, the context meter), the composer's Model and Permissions menus, and the
memory screens follow in their own changes, each adding its section here.
