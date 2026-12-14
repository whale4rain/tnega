# Plain

Plain is tnega's design language from 2026-12-04. It replaces Umbrella (`docs/design/umbrella/`, kept as history). The model is the calm, text-led look of agent managers such as Google Antigravity: a quiet list of work, status written as a word, and controls that say what they do. We take the idea, not the branding: no Google colours, marks, names or layouts are copied.

From 2026-12-08 the **frame** (how the window is divided and what sits where) follows the layout of Claude's desktop app: a flush left sidebar, a calm centred chat column with the composer at the bottom, and a right side panel. That is the section "The frame" below; where it differs from older rules in this file or in `tnega-design.md` (floating panels, the header's run settings, the start row), it wins. Again we take the structure, not the brand: no Claude colours, marks or names.

`docs/design/tnega-design.md` stays the rulebook for tokens, palettes, display preferences, contrast and the pre-PR checklist. Where it or the Umbrella folder still speaks of pen marks, hand-drawn status or icon-only controls, this file wins.

## The idea in five sentences

1. **Words before pictures.** A control is named by its word. An icon is used only where it is clearer than any word, from the short list below.
2. **Status is a word.** "Your turn", "Working", "Queued", "Failed", "Done". It sits at the end of the row in small type. When nothing is happening there is no status at all, not an empty circle.
3. **Type carries the hierarchy.** Size, weight and the three greys (`--text`, `--text-2`, `--text-3`) do the work that icons, badges and drawings used to do. Something that needs you is in full ink and weight 600; everything else steps back.
4. **Fewer shapes.** Text buttons are flat until hovered. One filled button per view (Send, Save, Start). Menus are lists of words.
5. **Same calm surface.** Colours, palettes, radii, spacing, the floating panels and the elevation steps stay as they are in `tokens.css`. Plain changes what is drawn on them, not the paint.

## The frame

The window is three columns that touch: **sidebar | chat | side panel**. There are no floating panels, no gaps between them and no rounded outer corners. A 1px `--border` hairline is the only thing between two columns. The sidebar sits on `--bg-sidebar`, the chat and the side panel on `--bg`; nothing else in the frame has its own fill, so cards, bubbles and the composer are the only shapes on the page.

Each column starts with a 48px top row, level across the window:

| Column | Top row |
| --- | --- |
| Sidebar | The tnega mark and name, and **Hide** at the end |
| Chat | **Sidebar** (only while it is folded), the title, then `…` right after the title for the session's own menu; at the end the tools (**Tasks**, the context meter) and **Workbench**, which shows or folds the side panel |
| Side panel | Its tabs as words, and at the end the X that folds it |

There is no line under a top row. The title is the page's only heading; the folder is in its tooltip, not under it.

### Sidebar

From the top:

1. **Brand row.**
2. **Navigation**: three rows, each a 16px lucide icon and a word, 34px tall, flush with the rows below: **New session** (`SquarePen`), **Search** (`Search`, with the shortcut in mono `--text-3` at the end; hidden on phones), **Projects** (`FolderKanban`; it opens the Projects page, where New project lives). These are the only icons in the sidebar, and the only place where an icon stands in front of a word (see the allowed list).
3. **Your turn**, when anything waits on you. Not foldable.
4. **Pinned**: the projects, foldable.
5. **Folders**: one foldable section per folder, **closed by default**, named by the folder (and the server it is on). Its header's `…` holds New session here, New project here, Select sessions and Remove from list. Temporary chat is in the header of a new session and in the session's and the project's `…` menus. The last row of the section list is **Open a folder…**.
6. **Recents**: every session from every folder, newest first, one row each: the title and, at the end, the status word. Twelve rows, then "Show more". The open session is always shown.
7. **Footer**: **Settings**, the update button when there is one, and Light / Dark.

A section label is `--text-sm` 600 `--text-3` with a chevron after it (down when open, right when closed), as in "Pinned ⌄". A row is 34px, radius `--radius-md`, flat until hovered; the open row has `--surface-active`. Search turns the Search row into a field in place; Escape or emptying it goes back.

### Chat column

- The column is `--reading-width` wide (780px by default) and centred in the space left over by the two side columns.
- Your messages are bubbles at the right (`--surface-sunken`, `--radius-lg`); the agent's replies are plain text across the column, **with no avatar or mark** (Ocean Rain, 12-08: "remove the cloud"). That a run is going shows in the status word and the composer's Stop button. Tool steps stay the quiet sentences described in "Steps in a turn".
- A day starts with a centred quiet date between two hairlines ("Today", "Yesterday", "Sunday, 6 Dec").
- The new-session page follows Claude's: no title row; the brand cloud and one line of greeting in the serif (`--font-serif`, Fraunces 400, one tone) right above the composer; the session's settings under it; then **Recent sessions** as three cards (title, then a status word or when). No starter chips.

### Composer

- One box: the text, then a bar inside it with **+** (attach), the mode word, the model word and the round Send.
- **Under the box**, outside it, a quiet row of the session's settings as word menus: Agent, Access, Approvals. They used to be in the header; they belong beside the text they shape, the way Claude's app shows the model under its composer. On a phone the three fold into one **Session** button in the same row.

### Side panel

The Workbench is the side panel. It is the third column, flush, with its tabs in its top row. Tabs are words (Plain); the selected tab has `--surface-active` behind it. A project's first tab is **Threads** (it was "Board"): the list of threads, and a thread opens inside the panel with **‹ Back**, its title and `…`, and its own composer ("Message Research…") at the bottom.

## Icons: the allowed list

Use a lucide icon only for these, at 14–16 px, `stroke-width` 1.75, colour `currentColor`:

| Icon | Where | Why it beats a word |
| --- | --- | --- |
| Arrow up | The send button | Universal, and the button is round and small |
| Square | The stop button | Universal media control |
| X | Closing a dialog, a tab, a chip, clearing a field | Universal, and the word "Close" crowds a tab |
| Chevron (right / down) | Opening and folding a group, a step, a tree row; the caret after a choice word | It is the disclosure itself, not a name |
| More (…) | The overflow menu on a row, shown on hover | Rows have no room for a word |
| Plus | The attach button in the composer only | Familiar in every chat app |
| Check | Inside a checkbox and beside the chosen menu item | It is the state, not a label |
| Back, forward, reload, + | The Workbench browser's own toolbar (and its new-tab button) | It is a browser; these are the browser's controls |
| Chevron left / right | Paging slides in a preview; chevron left before **Threads** to go back from a thread in the side panel | Same as the disclosure: it is the motion itself |
| Square pen, search, folder board | The sidebar's navigation rows only (New session, Search, Projects), before the word | Claude's frame: a short, fixed list read by shape at a glance; the word stays |

Everything else is a word. In particular there are **no icons**:

- in menu items (the item's word is the whole item),
- in buttons that already have a word ("New session", not pencil + "New session"),
- in tabs (Workbench tools are "Files", "Changes", "Terminal", "Browser", "Threads", "Library", "Routines"),
- in Settings navigation,
- for file types (show the extension in mono: `PDF`, `XLSX`, `MD`),
- for status (see below),
- for empty states, notices or welcome starters.

Brand marks (the tnega cloud, the agent avatar) are identity, not icons, and stay. Diff colours and syntax highlighting stay.

### Text buttons that replace icon buttons

| Was | Now |
| --- | --- |
| Gear in the sidebar footer | **Settings** |
| Sun / moon segmented pill | **Light** / **Dark** words in the same segmented pill |
| Fold sidebar panel icon | **Hide** in the sidebar, and **Sidebar** in the header when folded (named "Show sidebar" for screen readers) |
| Pencil + New session | **New session** |
| + next to New session | **More** (a menu: New project, Temporary chat, Open a folder…) |
| Magnifier + Search | **Search** as the field's placeholder |
| Header icon buttons (tasks, session settings, Workbench panel) | Words: **Tasks**, **Session**, **Workbench** |
| Copy / edit / retry / fork turn actions as icons | **Copy**, **Edit**, **Retry**, **Fork from here** as small text buttons |
| Workbench tab icons | The tool's name |

A word button that is the only thing naming its action needs no `aria-label`. A button whose visible name is built from several pieces (a word plus a count, two words in separate spans) gets one `aria-label` with the whole name, because tests find buttons by role and name and composed names have failed on Windows.

## Status words

One word (or two) for each state, the same everywhere a session, project or thread is listed: the sidebar, the Threads tab, thread cards, the welcome list, the Workbench tab that needs you. A thread mentioned inside a message is a plain link; its state is in the link's tooltip, so prose is not broken up by status words.

| State | Word | Style |
| --- | --- | --- |
| Waiting on your approval or answer | Your turn | `--status-you` (the palette's warm signal colour, `--warn`), weight 600; the row's title is 600 too. The only coloured status besides Failed (Ocean Rain, 12-08) |
| Running | Working | `--text-2`, with an animated ellipsis (static under reduced motion) |
| Queued, scheduled, waiting on another agent | Queued | `--text-3` |
| Finished and not yet opened | Done | `--text-3` |
| Failed | Failed | `--danger`, weight 500 |
| Never run, or read | *(nothing)* | — |

Rules:

- A row button whose name is its title plus a status word gets an `aria-label` that joins them with a comma ("Writing site, Your turn").
- The word sits at the end of the row, in `--text-sm`, after the title, before the time. A row never shows both a status word and a time: the word wins; the time is in the tooltip.
- There is no dot, ring, tick or loop in front of a title. The title starts the row.
- Each word has one meaning. A new state is mapped to one of these words, never given a new word or a colour.
- The component is `StatusWord` (`apps/web/src/components/StatusWord.tsx`). It renders nothing for idle.

## What asks for you in a project

A project interrupts the user for one thing: a decision only they can make. Everything else waits to be looked at.

- **Decision card.** The coordinator asks with `ask_user`: one question, two to four options, one marked "Recommended" in `--text-3` after its label. Each option is a row button with its label (600) and what happens if picked (`--text-sm`, `--text-2`). The card sits above the composer like a permission request, under the words "Your turn". Picking an option sends it as the user's own message. Component: `DecisionCard` (`apps/web/src/components/project/DecisionCard.tsx`).
- **Chimes and badges** come only from an open decision card or a permission request, once per card. A thread finishing, failing or waiting on the coordinator does not chime.
- **"Your turn" on a project** (sidebar, project list) means an open decision card. A thread waiting on the coordinator is not the user's turn.
- **While you were away.** Results stay in their threads. After the project has been out of sight for a minute or more, one notice above the composer lists the threads that finished (Done) or failed (Failed) meanwhile and are still unread, each a link to its thread, with "Mark read". It uses `.notice`; it is never repeated for the same absence.

## Type

Unchanged fonts: Geist for UI, Noto Sans SC for Chinese, JetBrains Mono for code, paths, shortcuts and file extensions. The type ramp and weights in `tnega-design.md` stay. What changes is how much they are asked to do:

- **Labels are sentence case words**, never all caps, never paired with an icon.
- **Meta is mono when it is machine text** (paths, shortcuts, ids, extensions), Geist otherwise.
- **Group labels** (Your turn, Pinned, a folder's name) are `--text-sm`, 600, `--text-3`. The rows under them carry the ink.

## Rows

A list row is: title, then (at the end) the status word or the time, then on hover the `…` menu. Nothing in front of the title. Height and spacing follow the density tokens.

## Menus

A menu is a list of words in `--text-md`. The chosen item has a check at the end. A destructive item is `--danger`. Shortcuts sit at the right in mono `--text-3`. Section labels are `--text-sm` 600 `--text-3`. No leading icons, so every item's text starts on the same line.

## Tabs

Workbench and Settings tabs are words. A count sits after the word in `--text-3` ("Threads 2"); the tab's accessible name stays the bare word ("Threads") so it is the same whether or not there is a count, and the count is in the tooltip. A tab that needs you is named "Threads, your turn". A closable document tab ends with an X on hover and when selected.

## Steps in a turn

A tool step reads as a sentence: "Read 2 files, ran a command · 0.9s ›". No tick or tool icon before it; a failed step says "failed" in `--danger` inside the sentence.

## Phones

Plain changes words, not the phone mechanics: below 860 px the layout follows `docs/design/umbrella/phone.md` (sheets, 44 targets, keyboard, Back and swipe, no hover-only controls), which stays current for those rules. A project's header on a phone shows the word "Threads" (with what needs you, "Threads · 2") in place of "Workbench", because a project opens on its room and the Workbench sheet would cover it.

## Checklist before a PR

- Every new icon is on the allowed list above; otherwise use a word.
- No status mark: use `StatusWord`.
- Every button has a visible word or, for the allowed icons, an `aria-label`.
- Composed names have an `aria-label`.
- Light and dark, every palette, still pass `contrast.test.ts`.
