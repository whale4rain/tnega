# Plain

Plain is tnega's design language from 2026-12-04. It replaces Umbrella (`docs/design/umbrella/`, kept as history). The model is the calm, text-led look of agent managers such as Google Antigravity: a quiet list of work, status written as a word, and controls that say what they do. We take the idea, not the branding: no Google colours, marks, names or layouts are copied.

`docs/design/tnega-design.md` stays the rulebook for tokens, palettes, display preferences, contrast and the pre-PR checklist. Where it or the Umbrella folder still speaks of pen marks, hand-drawn status or icon-only controls, this file wins.

## The idea in five sentences

1. **Words before pictures.** A control is named by its word. An icon is used only where it is clearer than any word, from the short list below.
2. **Status is a word.** "Your turn", "Working", "Queued", "Failed", "Done". It sits at the end of the row in small type. When nothing is happening there is no status at all, not an empty circle.
3. **Type carries the hierarchy.** Size, weight and the three greys (`--text`, `--text-2`, `--text-3`) do the work that icons, badges and drawings used to do. Something that needs you is in full ink and weight 600; everything else steps back.
4. **Fewer shapes.** Text buttons are flat until hovered. One filled button per view (Send, Save, Start). Menus are lists of words.
5. **Same calm surface.** Colours, palettes, radii, spacing, the floating panels and the elevation steps stay as they are in `tokens.css`. Plain changes what is drawn on them, not the paint.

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
| Chevron left / right | Paging slides in a preview | Same as the disclosure: it is the motion itself |

Everything else is a word. In particular there are **no icons**:

- in menu items (the item's word is the whole item),
- in buttons that already have a word ("New session", not pencil + "New session"),
- in tabs (Workbench tools are "Files", "Changes", "Terminal", "Browser", "Board", "Library", "Routines"),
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

One word (or two) for each state, the same everywhere a session, project or thread is listed: the sidebar, the Board, thread cards, the welcome list, the Workbench tab that needs you. A thread mentioned inside a message is a plain link; its state is in the link's tooltip, so prose is not broken up by status words.

| State | Word | Style |
| --- | --- | --- |
| Waiting on your approval or answer | Your turn | `--text`, weight 600; the row's title is 600 too |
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

Workbench and Settings tabs are words. A count sits after the word in `--text-3` ("Board 2"); the tab's accessible name stays the bare word ("Board") so it is the same whether or not there is a count, and the count is in the tooltip. A tab that needs you is named "Board, your turn". A closable document tab ends with an X on hover and when selected.

## Steps in a turn

A tool step reads as a sentence: "Read 2 files, ran a command · 0.9s ›". No tick or tool icon before it; a failed step says "failed" in `--danger` inside the sentence.

## Phones

Plain changes words, not the phone mechanics: below 860 px the layout follows `docs/design/umbrella/phone.md` (sheets, 44 targets, keyboard, Back and swipe, no hover-only controls), which stays current for those rules. A project's header on a phone shows the word "Board" (with what needs you, "Board · 2") in place of "Workbench", because a project opens on its room and the Workbench sheet would cover it.

## Checklist before a PR

- Every new icon is on the allowed list above; otherwise use a word.
- No status mark: use `StatusWord`.
- Every button has a visible word or, for the allowed icons, an `aria-label`.
- Composed names have an `aria-label`.
- Light and dark, every palette, still pass `contrast.test.ts`.
