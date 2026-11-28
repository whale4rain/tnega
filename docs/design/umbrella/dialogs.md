# Dialogs and Settings

## Dialog

- A white sheet (`--surface-raised`), radius 28, `--shadow-lg`. The scrim is `--scrim`.
- Title in 20–26/700 display, top left. Close is a round button top right.
- Body text 14–15. Buttons bottom right: plain *Cancel*, then the ink answer.
- Width: 440 for a confirmation, 560 for a form, 760–880 for Settings.
- Opens with a 200 ms fade and a 0.98 → 1 scale; reduced motion just shows it.

## Confirmation

`confirmDialog` only (never `window.confirm`). Title says the act ("Delete this project?"), one sentence says what is lost, then *Cancel* (plain) and the act (danger fill for deletes, ink for everything else).

## Settings

A dialog with two columns.

- **Left nav** (200): "Settings" in 20/700, then pills 34 tall, one per section; the open one is sunken and 600. Each pill may have its 15 lucide icon.
- **Right side**: the panel tone (`--bg`). Each section is a set of **white cards** (radius 16, padding 16), one per decision: a 15/700 title, one sentence in 13 `--text-2`, then the control.
  - A single on/off decision puts the switch on the card's right, on the title row.
  - A list (models, secrets, routes) is sunken rows (48, radius 14) inside the card, with the default marked in words ("Default"), not a coloured badge.
  - A group of numbers is a two-column grid of fields inside one card.
- **Save** lives in a footer at the foot of the right side, shown only where there are settings that save together (Models, Approvals, Tools). Until something changed it is quiet: a `--text-3` note, *Cancel* (plain) and *Save changes* (sunken). Once something changed the note says "You have unsaved changes." in ink and *Save changes* turns ink. Leaving with unsaved changes asks once (`confirmDialog`, *Discard*). Appearance applies at once and never counts as a change.

This replaces the old long page of label + bordered field pairs: a section now reads as a few decisions.

## Connection section (desktop app only)

Where the app works: **This computer** or a tnega server. One card holds the choice as sunken rows (48, radius 14) in a `radiogroup`: each row is a `role="radio"` button with its lucide icon (`Laptop` for this computer, `Cloud` for a server), the name in 600, the address in 13 `--text-3`, and "Connected" in words on the chosen row, which also gets the inset ink ring. A server row has a plain *Forget* beside it (asks once with `confirmDialog`). A second card adds a server: Address, then an optional Name, and one ink *Add and connect*. Choosing a row reloads the window on that host; this computer's tnega keeps running underneath, so nothing is lost by switching. A server page never gets this computer's folder dialog, files or browser view.

## Opening a workspace on a server

The same *Open a workspace* dialog, titled *Open a folder on the server*. No *Browse…* (no dialog can open on the person's screen for a folder on the server): above the path field, a folder browser instead. Its bar has an *Up one folder* icon button, the path in mono 13 `--text-2`, and a plain *New folder*. Below, the folders as rows (36) in one sunken well (radius 14, at most 260 tall, scrolls). Clicking a folder steps into it and puts its path in the field; *Open* opens the folder shown. A member never goes above their own folder. What the host offers comes from `GET /api/info`: a tool the host does not offer this person (the terminal for a member, or anywhere the work runs in a box) has no Workbench tab, rather than a tab that fails.

## Appearance section

- Theme: segmented Light · Dark · System.
- Palette: cards in a grid, each showing its ground, panel and ink; the chosen one gets the inset ink ring. Umbrella is first and default.
- Density, text size and reading width: segmented controls with a live preview line under them.

## Keyboard and stacking (2026-11-28)

- Tab and Shift+Tab go round the dialog's own controls; they never reach the page behind it. The page behind does not scroll while a dialog is open.
- Dialogs stack: only the top one answers Esc and keeps Tab. A dialog opened inside another in the same moment keeps the focus it took.
- On a phone a dialog is a sheet from the bottom: full width, radius 28 on top, the safe area below, footer buttons sharing the width.
