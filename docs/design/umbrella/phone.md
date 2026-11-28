# Phones and narrow windows

Below 860 px the layout changes; the components do not.

## Layout

- **Chat is the whole screen.** The conversation panel loses its side gaps and fills the width under a 52 header; its top corners stay rounded (26) against the ground, its bottom runs to the screen edge.
- **Sidebar** becomes a sheet from the left (86% wide, max 300), over a scrim, with `--shadow-lg`.
- **Workbench** becomes a sheet from the bottom: radius 28 on top (concentric with the phone's corners), a 40×5 grab handle, and the same tabs. It opens from the header's Workbench pill.
- The header keeps the sidebar button, the title, one **Session settings** button (agent, access and approvals as option lists in a sheet; in `--danger` while access is full), the Workbench pill as a round icon (its busiest mark on the icon's corner), and the round **…**. Background tasks appear only while there are some; the context ring and the folder chip give way.
- **Menus and choices** open as sheets from the bottom (see [controls.md](controls.md)), **dialogs** too (see [dialogs.md](dialogs.md)).
- **Notices**: the sentence keeps its row beside the disc and close; the action drops under it.
- **Files** in the Workbench stack the tree above the file.
- **Settings**: a model row puts its name on its own line; the footer's note sits above its buttons.
- All of this lives in `styles/phone.css`, loaded last; the 860 is `SHEET_QUERY` in `components/Menu.tsx`.

## Targets

Every target is at least 44. Buttons become 44 tall (34 on desktop); work rows stay 60; menu items and sidebar rows become 44; round buttons in the header become 40 with their hit area; fields become 44 and their text 16 (iOS zooms into anything smaller). `apps/web/e2e/phone.mjs` checks the header, the composer bar, the sheets and the rows on a 390×844 touch screen in both themes.

## Composer

The same two rows above the keyboard, with safe-area padding. Attach and send are 40; the model word shortens first.

## What does not change

Pen marks keep their sizes. Tone tiers, radii of cards, the no-border rule and the elevation scale are the same. There is no separate phone design language.
