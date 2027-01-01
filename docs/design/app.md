# tnega app design (2026-12)

The design of the tnega app from December 2026. The source of truth is the design canvas
"tnega ideal interface" (28 boards, 1440 × 900); this file holds the rules that code follows.
It replaced Plain, which was deleted with its leftovers (status words, weather around avatars,
the session settings sheet) when the rebuild finished.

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

## Mark

The mark is the **soft cloud** (2026-12-24, canvas board 33, option B): one uncut cumulus shaded
top to bottom, ink on light and paper on dark (`--brand-cloud-top` / `-bottom` / `-lip`), with a
faint lip at its base. The app icon is the ink cloud on a paper tile, the cloud at 74% of the tile;
the tab icon is the bare cloud, ink on light and paper on dark. The main agent's avatar is the same
cloud. The old cut cloud is retired. Details and the files to sync: `tnega-design.md` §2.

## Frame

- Surfaces, back to front: **frame** (sidebar and title bar, no border), **work surface** (chat,
  side panel: white, 12 px corners, a hairline), **inline card** (changes, needs-you, inside a
  surface), **floating** (menus and the search window only, one at a time).
- The frame is one 40 px row across the window: the sidebar's own buttons over the sidebar, the
  crumb, its `…` menu and the workspace folder name (a quiet tag when a session is open) over the
  chat, the side panel's tabs over the panel. Below it, the chat and the side panel are work
  surfaces 8 px (`--frame-gap`) apart and 8 px from the window's edges.
- Inside a work surface `--bg` is the surface's white, so pieces that paint the page paint the surface.

## Surfaces

No hairline outlines on components (Ocean Rain, 12-15: one-line edges look cheap). The work
surfaces sit white on the warm frame with no border. Inline cards are filled tiles and buttons are
filled. The composer and menus are raised shells on a soft layered shadow. In dark, lift comes
from a lighter surface plus shadow. Dividers between list rows and the step rail stay.

Two dashed edges are the only outlines (Ocean Rain, 2027-01-01): the composer while a file is
dropped on it, and a steered message the agent has not read yet. A steer is your bubble with a small
grey word above it: "Steering · the agent reads it at its next step" over a dashed, unfilled bubble,
then "Steered in" over the normal filled bubble once the agent's next step begins. A steer shows no
notice. A run this view does not stream (running in the background) is the composer's own state, a
grey line with a working bead inside the box, never a notice in the transcript.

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

- rust bead: needs you (a failure too);
- ink bead: working. A tiny bead rolls in from the top right and merges, and the bead wobbles
  (2.2 s loop, each row at its own phase; still under `prefers-reduced-motion`);
- otherwise the time since it last changed, in `--text-3` ("now", "5m", "3h", "Tue", "Oct 3").

The mark is a **water bead** like rain on glass (Ocean Rain, 12-24; board 37 InkBead): a smooth,
slightly uneven oval with a radial gradient (light centre, colour, darker rim), a white light catch
at the top left, a faint glint at the bottom right, a soft offset shadow and two or three tiny beads
beside it. It is `Bead` in `Signal.tsx`; 12 px in rows, 11 px in the title bar (`--bead-size`).
Tones are only the `--bead-*` tokens: Paper uses the drawn tones; other palettes derive them from
`--attention` and `--text`. In the dark, the working bead is pale (light ink on a dark page) and the
shadow is black. Never draw a flat round dot for status.

The word ("Needs you", "Working", "Done") is for screen readers and tooltips only. A folded group
keeps one signal: a rust bead if anything in it needs you, else an ink bead and how many work.

## Sidebar

One sidebar for everything; there is no separate project page and no folder tree.

1. The title bar row: hide sidebar, search. Hide sidebar is the lucide panel-left icon; with the
   sidebar closed the page header shows the same icon, at the same spot, to bring it back
   (`ShowSidebarButton`). Folding and unfolding is one control that stays an icon.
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

## Chat

Boards Thread, LiveTool, LiveStream, Run and Failures. Styles in `styles/chat.css`.

- **A finished turn** shows its answer, the files it changed and anything that went wrong. Its
  steps fold to one grey line above the answer: "Worked for 4m · read 12 files, ran 3 commands,
  1 helper ›" (layer 2). The time runs from the turn's first event to its end.
- **The live turn** keeps its narration in view and stands the steps it is taking now open
  under one ink line, "Working · 1m 12s ⌄" (layer 3). Its chevron folds them; the choice is kept
  for later turns. Steps that came before newer narration fold to one grey line again. When folded
  while a step runs, the `Working` line keeps the current step inline ("Working · 12s · Reading a.ts").
- **Living waits** keep long pauses calm and grounded without breaking Paper restraint:
  - A miniature kinetic soft cloud (`16 px`, uncut cumulus shaded ink with a base lip — never rust
    or blue) accompanies the live waiting line and the active `Working` head. Clicking the waiting
    cloud gives a gentle tactile puff and advances the quiet phrase without stealing focus from the
    composer.
  - Phase-aware, grounded phrases fade in quietly after `3 s` (so quick replies show only
    `"Thinking"` or `"Working"`), followed by a tabular elapsed counter (`· 7s`) after `7 s`.
  - The active step rail carries a subtle traveling ink-flow sheen, streaming reasoning shows a
    live tabular elapsed clock (`Thinking · 6s`), and long-running tools (`≥ 5 s`) add a quiet
    `· still running` hint in muted ink.
  - Contextual Paper loading states show a miniature breathing soft cloud and a short label
    (`"Opening terminal…"`, `"Preparing diff…"`, and similar).
  - All motion stops cleanly under `prefers-reduced-motion`.
- **A step** is one 28 px row on a hairline rail: its mark (grey check when done, dark pulsing
  dot while it runs, cross when it failed), its words (a command in mono, with no verb), a grey
  "· detail", and its time at the right edge. A failed command shows the last two lines it
  printed under it. Opening a row shows its whole input and output on a sunken card (layer 4).
- **A helper** the agent started is a step row too: its name, what it does in grey, and Open.
- **Changed files** are one filled tile (no outline): "Edited 3 files" over their names in grey, the line counts at
  the right; it opens the change.
- **An approval** is part of the composer, never in the panel: a tinted band on top of the same
  raised shell, with the chosen answer as a lifted white row. It holds a rust bead and
  the question ("Run this command?"), why in grey at the right, the command in a sunken mono
  box, then numbered answers. 1 Yes (this call only), 2 Yes, and … from now on (only when the
  call offers a scope for the session), 3 No, tell tnega what to do instead (hands the composer
  back). The number keys and arrows answer; Escape says no.
- **The title bar** says what the task is doing as a small dot and a grey word ("Working",
  "Needs you"), with Stop beside it while it runs.

## Side panel

- **Laid out like Claude's side panel** (Ocean Rain, 12-24). The row on top holds the open tabs,
  then `+` right after them, then the panel toggle at the far end. Every tool tab opens on demand
  and closes with its ✕ (a closed Terminal ends its shell); a project's own tabs stay. The open
  tool tabs, in the order they were opened, survive a reload.
- **With no tab open, the panel lists what it can open**: a short list in the middle, one row per
  tool (Overview, Changes, Pull request while there is one, Files, Terminal, Browser, Memory, Side
  chat), a lucide icon and the word on the left and the shortcut in grey on the right. This list is
  the one place panel tools carry icons. `+` opens the same list as a menu.
- **Shortcuts** open a tab, or hide the panel when that tab is already in front: Ctrl+Shift+D
  Changes, Ctrl+Shift+F Files, Ctrl+` Terminal, Ctrl+; Side chat (⌘ on a Mac except Terminal,
  which stays Ctrl+` to avoid macOS window switching). Ctrl+J shows or hides the panel.
- **Tabs are underlined words** the height of the title bar. No counts. A tab that needs you gets
  the rust bead after its word, nothing else. Tabs never look like buttons.
- **Overview is first in the list** and reads top to bottom: Plan ("N of M", the current step in bold),
  Made (files changed with +/−, which opens Changes; outputs open a preview), Helpers (one line,
  a signal bead), Running in background, Problems (last five). Empty sections are left out.
- **The context meter** is pinned at the bottom of Overview: "Context · N% of 128k", one bar
  coloured by kind (System, Tool output, Files and memory, Chat, from `--meter-*`), and a
  "Compacts here" mark. Clicking it opens the full context view, which has no tab of its own
  and a "Back to Overview" word.
- The chat title bar no longer carries a meter or a work pill; a closed panel leaves one
  panel icon there, the same icon the open panel's toggle shows.
- **Its left edge drags** from 320px up to whatever leaves the conversation 400px beside it (never
  less than half the window), so a page or a diff can take most of a wide window (Ocean Rain, 2027-01-01).
- **The Browser tab zooms like a browser**: Ctrl/⌘ with + − 0, Ctrl+wheel, a pinch, and the
  "− 100% +" words in its toolbar (the percentage resets). A finger drags the page in any
  direction. When the agent set the page to a fixed size (`browser_resize`), a notice above the
  page says so and offers "Fit to panel".

## Project

- A project's side panel opens on its **Sky** (below), then its board (Overview), with Library
  and Routines beside the work tabs. Project settings live in the project's ··· menu.
- **A decision or permission request waiting on you is part of the project composer**: a tinted
  band on top of the same raised shell, as in a session's approval; its answers are filled tiles.
- **A thread opens in the side panel** as a tab beside Overview (Ocean Rain, 12-16), so the
  project chat stays in view: its status, Messages, Stop or Resolve, and **Expand** on the
  toolbar, its own composer docked below.
- **A thread shows only what it says on purpose** (Ocean Rain, 12-16): its short
  `send_project_message` bubbles, its answers to you in it, and its outputs. No execution
  details; its final report goes to its parent.
- **Expand moves it to the chat column.** The title is a crumb (project / thread; the project
  word goes back). On top sits a filled "From the project chat" card: the brief, the thread's
  status, Messages, Stop or Resolve, "Open in side panel" and "Back to project chat". The
  composer below messages the thread. On a phone there is no panel beside the chat, so a thread
  opens in the column directly.

## Sky

A project is a sky (Ocean Rain, 12-24; boards 29 to 32). After the first build Ocean Rain asked
for it simple, "like the original but with clouds": the Sky is a list of text lines like the
Overview, each led by a small cloud whose weather is the thread's state. It is the first tab of
a project's side panel (`components/project/Sky.tsx`, `lib/sky.ts`).

- **Head**: the project's name, "N needs you · N working" (or "all clear") and "All skies".
- **The coordinator's line comes first**, led by the ink cloud (the mark, `--brand-cloud-*`):
  Routing N tasks, Watching N tasks or All clear.
- **Then one line per thread the coordinator started**: cloud, name with its time on the right,
  one grey line. Helpers (deeper threads) are puffs beside their thread's cloud, never lines.
- **Weather, one meaning each**: a cloud that floats with no rain = thinking; light rain =
  working; faster rain and helper puffs = working with helpers; a puff rising = starting a
  helper; a warm rust cloud with a soft glow = needs you, the only colour (the grey line turns
  rust); a green arc, then pale = just finished (ten minutes); dark with a small bolt = failed;
  faint = queued; pale = idle. A dot dropping into a cloud is a message from the coordinator; one
  rising out of it is a report back.
- **Only a line that needs you has buttons at rest**: the open decision's answers under it.
- **Earlier today**: finished, failed and idle threads from today, then routines due in the next
  day (queued, with their time as the grey line).
- **Made today** at the foot: filled tiles for today's pull requests and artifacts.
- **All skies** (`#skies`, `SkiesPage.tsx`) fills the main area with a grid of filled tiles, one
  per open project: its name (opens the project), its summary, and the same lines. An open side
  panel hides while viewing `#skies` so all skies get the full canvas.
- **Night** (dark theme): faint stars twinkle behind the lines, and in snow season snow falls
  calmly behind them. Snow never means a state. Done and idle clouds stay dimmer than working
  clouds at night too.
- Colours are the `--sky-*` tokens, all derived from the palette so every palette and both themes
  follow. Every loop is a CSS keyframe; `prefers-reduced-motion` stops each one.
- The sidebar keeps its small status points; clouds appear only in the Sky and All skies.

## Ask about a selection

Select words in an answer or in your own message and an ink word button, "Ask tnega", appears at
them (`SelectionAsk.tsx`). It opens a small raised box: the question, a send menu (chevron) and the
send circle. The words stay marked while you type.

- **Add to message** puts the quote in the composer as a context chip and the question as text,
  to send with whatever else you write.
- **Send now** does the same and sends at once (it needs a question).
- **Default** picks which of the two Enter and the send circle do; Ctrl+Enter (⌘+Enter) does the
  other. The choice is kept on this device.

Escape closes the menu, then the box. Nothing else in the chat moves.

## Snow

Light snow falls over the chat's work surface and settles on the top edges of the filled things in
it: your bubbles, code blocks, cards and the composer (`Snowfall.tsx`, `lib/snow.ts`). The drifts
stay thin (at most 7 px, thinner over rounded corners) and melt slowly, and they move with what
they sit on. Flakes are `--snow-flake`, settled snow `--snow` with a `--snow-shade` top — crisp
paper on light and subtle, muted cool mist in dark mode so text and code stay calm. One canvas
that never takes a click; it stops while the window is hidden.

Settings, Appearance, Snow: In season (default, 15 December to 6 January), Always, Off. Never under
`prefers-reduced-motion`.

## Composer

- **One shell, two rows.** The text gets the whole top row. The bar below holds `+` and the
  model on the left, and permissions and Send on the right. Send becomes Stop while tnega works.
- **Model** reads "DeepSeek V4 · High": the model, and the Thinking level when it is not Auto. Its
  menu is one plain list (a grey line each: context size, or "No API key"), then **Thinking** as one
  row of words (Auto, then the levels the model offers), then "Manage models…".
- **Permissions** are four bare words, no descriptions: Ask first (read only, you answer),
  Edit in folder (writes in the folder, you answer), Auto review (writes in the folder, the
  reviewer answers), Full access (no sandbox). Then "Hosts and secrets…" opens Settings.
- **Dictation** is a microphone before Send, shown when the host offers speech. Click to record;
  while it records, a level meter, the time, Cancel and Done take its place (Escape cancels).
  Done puts the words into the draft at the caret; nothing is sent by itself and the audio is not
  kept. A refusal (no key, no microphone) is one grey line beside the microphone.
- **Voice mode** is the waveform button beside the microphone. It opens a quiet sunken band on top
  of the same composer shell (like an approval, but never rust): the live level or the speaking
  bars at the left, what you said in grey, what tnega says in ink, then Mute and End. A working ink
  bead replaces the bars while tnega thinks or its agent works. Escape ends it. Real work the talker
  hands off appears in the chat as your own message.
- **There is no Mode.** Auto / Plan / Goal and their backend are gone; the kind of work
  (Code / Docs / Chat) is chosen in the sidebar. Model, Thinking and permissions can change while a
  turn runs and apply from its next step.

## Memory

- **A side-panel tab, Memory**, beside the work tabs. A switch picks the scope: Workspace (this
  folder, or the project's) or You (every folder). A Project scope joins when the backend has it.
- **Always loaded** first: MEMORY.md as a filled tile with its first lines and "N / 3,000"
  characters (rust only when over). Then **Read when needed · N**: one row per file, its path in
  mono, its "Read when…" line in grey, the date at the right, an `unverified` tag when no person
  stated it. Five rows, then "Show all". Then **Recent changes**: who (You, Agent, Compaction,
  Dreaming, or a thread's name), what, when, and Undo on hover.
- **A file opens in place**, under a crumb back to the list: description, scope, last change,
  History, Edit. A file nobody confirmed ends in a tinted band, "Nobody has confirmed it.", with
  Undo and Keep (Keep, like "Mark as checked", vouches for it).
- **Settings, Memory** lists every file of a scope, makes a new one, and shows the whole history.
  Undo puts a file back as it was before that change; later changes stay.

## GitHub

A pull request lives in the task that opened it (boards 21-24). The seam is `packages/github/`
(`ctx.pulls`, the GitHub provider and `/api/pulls` routes); every call uses the person's own key
(a saved `GITHUB_TOKEN`; on their own machine also `GITHUB_TOKEN` / `GH_TOKEN` or `gh auth token`).

- **Pull request tab** in the side panel, after Changes, only while the task has a pull request
  (the last GitHub pull request link in its tool output or replies). Header: title, `#N on GitHub`,
  state word, `head → base` in mono, files and +/-. **Checks**: one row each (check or x mark, name,
  time); a failing row has Log and "Ask tnega to fix". **Review**: open comments as filled tiles
  with "Ask tnega to address", Reply and Resolve; resolved ones are one grey line.
- **Merge box** pinned at the panel foot, a filled tile: rust bead + "Not ready to merge" + grey
  reasons, or "Ready to merge". Squash and merge (disabled until ready), "Merge when ready" (turns
  on GitHub's auto-merge and asks tnega to fix checks and comments), Close PR.
- **Chat card**: one per task, under the transcript: `PR #N · title`, a grey line (checks, open
  comments), a rust bead when it needs you. It opens the tab.
- **Home**: "Pull requests · N" above the work lists, with Needs you / Mine / To review / All as a
  radio group; each row has a rust bead when it needs you and at most one action (Ask tnega to fix,
  Review, Merge, or a grey "Merge when ready" while it waits). Hidden without a key.
- **Review mode**: someone else's open pull request opens as a review. Files on the left with a
  viewed mark each and "tnega's read" under them; the diff on the right with tnega's draft notes
  ("tnega suggests · draft, not posted", Keep / Edit / Drop) and the person's own pending comments
  (press a line number to add one). A raised bar at the foot: the verdict as a radio group
  (Comment / Approve / Request changes) and Submit review, which posts the kept notes and the
  person's comments as their review. tnega drafts with the `draft_review` tool
  (`packages/github/tool-pull-review`), whose call is the only record: nothing is posted. Choices
  are kept per pull request on the device until submitted.
- **Phone**: one's own pull request shows a short checklist (checks, approval, conflicts), "What
  changed" (the description's first paragraph) and a raised sheet with Squash and merge, Merge
  commit and Open on GitHub, each at least 44px tall.
- "Ask tnega to …" puts the request in the composer for the person to send; tnega never merges,
  closes, replies or posts a review by itself.

## Artifacts

Every task can make artifacts with versions (boards 25-28), not only Projects. The seam is
`packages/artifacts/` (`ctx.library`, the local provider under the folder's state directory, the
`publish_artifact` tool and `/api/artifacts` routes). Kinds: Page, Doc, Slides, Sheet, PDF, Image,
Data, Code (`artifactKind()`).

- **Chat card**: one filled card per artifact in a turn: a small drawn tile of its kind (shapes,
  not icons), the title, a grey "Page · v3 · updated now" and Open. It opens the artifact's tab.
- **Artifact tab** in the side panel, named after the artifact, right after Changes. Toolbar: the
  version button "v3 of 3" (a menu with each version, when, and its one-line note, then Compare
  with previous and Restore), the kind and who updated it in grey, Comment, Export (Download, Copy,
  Open in browser) and Open full.
- **Pages run in a sandboxed frame** (scripts, no same-origin); "Open in browser" uses the host's
  route, which sends a `sandbox` content policy, never a blob URL in the app's origin.
- **Comment on a part**: Comment turns clicks into numbered markers; each has a raised note ("You
  on the chart") with Send to tnega and Delete. Send puts the comment in the composer as a context
  chip ("On “title” (v3), the chart: …"), the request for the next version.
- **Changes from vN** marks the words a version added with a green tint (`--success-soft`); it
  reads a page as its words.
- **Open full** fills the main area (the side panel folds away), with "Back to chat": a radio of
  Page / Changes from vN / Source, Comment and Export; a right rail with Versions (pick one to see
  it, Restore), a note on versions and Made in (the task); a composer at the foot, "Ask for a
  change to this page", which goes back to the task with the request and the artifact as a
  context chip.
- **Artifacts** row in the sidebar under Home opens `#artifacts`: a grid of filled tiles (drawn kind
  tile, title, "Kind · task · when") across every folder, newest first, with the kind as a radio
  group (All / Pages / Docs / Slides / Sheets / Images) and a folder menu when there are several.
- **Phone**: an artifact card opens the full-screen viewer: back, title and the version button in
  the header; Comment / Share (the export menu) / Ask for a change at the foot, each 44px tall.
- Not yet: the rust dot for a draft tnega asks you to check, "Used by", and project artifacts in
  the grid (they stay on the project's Library tab).

## Still to come

Nothing from the 12-14 and 12-15 boards.
