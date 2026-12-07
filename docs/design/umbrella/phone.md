# Phones and narrow windows

> Still current for the phone mechanics under Plain (`../plain.md`, "Phones"); words and icons follow Plain.

Below 860 px the layout changes; the components do not.

## Layout

- **Chat is the whole screen.** The conversation panel loses its side gaps and fills the width under a 52 header; its top corners stay rounded (26) against the ground, its bottom runs to the screen edge.
- **Sidebar** becomes a sheet from the left (86% wide, max 300), over a scrim, with `--shadow-lg`.
- **Workbench** becomes a sheet from the bottom: radius 28 on top (concentric with the phone's corners), a 40×5 grab handle, and the same tabs. It opens from the header's Workbench pill, and starts folded after a reload: a phone opens on the conversation.
- **Projects** open on the room. Their header trades the Workbench word for the word **Board** with what needs you (`Board · 2`); the Board, Library, Routines and threads are the Workbench sheet's tabs.
- The header keeps the sidebar button, the title, one **Session settings** button (agent, access and approvals as option lists in a sheet; in `--danger` while access is full), the Workbench pill as a round icon (its busiest mark on the icon's corner), and the round **…**. Background tasks appear only while there are some; the context ring and the folder chip give way.
- **Menus and choices** open as sheets from the bottom (see [controls.md](controls.md)), **dialogs** too (see [dialogs.md](dialogs.md)).
- **Notices**: the sentence keeps its row beside the disc and close; the action drops under it.
- **Files** in the Workbench stack the tree above the file, separated by a hairline rule when both are visible. When no file is open on a phone, the tree fills the card; picking a file collapses the tree so the file gets the card (tapping **Tree** brings it back). **Changes** stacks the file list over the diff with the same hairline rule and a **Files** toggle.
- **Settings**: a model row puts its name on its own line; the footer's note sits above its buttons.
- All of this lives in `styles/phone.css`, loaded last; the 860 is `SHEET_QUERY` in `components/Menu.tsx`.

## Targets

Every target is at least 44. Buttons become 44 tall (34 on desktop); work rows stay 60; menu items and sidebar rows become 44; round buttons in the header become 40 with their hit area; fields become 44 and their text 16 (iOS zooms into anything smaller). `apps/web/e2e/phone.mjs` checks the header, the composer bar, the sheets and the rows on a 390×844 touch screen in both themes, and the keyboard, Back, the swipes, the project room and a tapped reply. Turn actions are 40 on a phone, the sidebar's round buttons 40, a tab's close 32.

## Composer

The same two rows above the keyboard, with safe-area padding. Attach and send are 40; the model word shortens first. On an empty session, starter pills wrap cleanly onto rows instead of clipping sideways.

## Keyboard and the visible screen

The page is the part of the screen a person can see, not the window. iOS keeps the page's height when the keyboard opens and pans it up; Android web views differ. `lib/viewport.ts` reads the visual viewport into `--app-height` (the visible height), `--vv-top` (how far the browser panned) and `data-keyboard="open"`; `phone.css` sizes the body to the first and moves it by the second, so the composer sits right on the keys and the header stays on screen. The body is the containing block of every fixed layer, so sheets and dialogs fit the same part. With the keyboard up, the safe-area padding under the composer goes (the home indicator is under the keys), and an empty session hides its starters and recent list and shrinks its dock to the composer so the hero is not crushed into the header. Pinch zoom leaves everything where it is. The viewport meta asks Android for `interactive-widget=resizes-content`.

The page itself never scrolls, bounces or pulls to refresh (`overscroll-behavior: none`); only the panels inside it do. Taps show no grey flash and wait for no double-tap zoom.

## Back and swipe

Every sheet closes the way the phone closes things. While a dialog, a menu sheet, the sidebar or the Workbench is open, the system Back (Android's button, iOS's edge swipe in a web view) closes the one on top instead of leaving the app (`lib/back-layers.ts`; a sheet closed any other way leaves no extra Back step). The Workbench also closes with a drag down from its handle or tabs, the sidebar with a swipe to the left; let go past a third, or flick (`lib/swipe.ts`).

## Touch has no hover

Nothing waits for a pointer on a touch screen (`@media (hover: none)`): row menus in the sidebar (taking the place of the time), work row actions, memory actions, every Workbench tab's close and a picked image's remove show at once. A project message shows its Reply and reaction buttons once tapped (a message takes focus on tap), under the message rather than beside it, so they stay on the screen. Settings on a short phone (under 700 tall) drop the footer's note to give the rows room.

## What does not change

Pen marks keep their sizes. Tone tiers, radii of cards, the no-border rule and the elevation scale are the same. There is no separate phone design language.
