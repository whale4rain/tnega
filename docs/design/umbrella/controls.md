# Controls

Every control has one shape and no outline. Pills for things you press, sunken fields for things you type into, white for the one thing chosen.

**One control, one purpose** (2026-11-28). A button does one thing and a choice sets one setting. Two settings never share a word ("Read only · Auto review" was split into Access and Approvals; the model word no longer holds the effort and the mode). When there is no room for each word, fold them into one plainly named button ("Session settings") that opens all of them at once as option lists, not into a menu of menus.

## Buttons

| Kind | Fill | Text | Use |
| --- | --- | --- | --- |
| Primary | `--accent` (ink) | `--text-inverse` | The expected answer. One per card, dialog or area |
| Secondary | `--surface-sunken` | `--text` | The alternative |
| Plain | none | `--text` | A way out (Cancel, Skip, Deny) |
| Danger | `--danger` | white | Only inside a delete confirmation |

- Shape: pill. Height 34 (`.button`), 30 small, 40 large; 44 on touch. Padding 0 18. Text 14/600.
- Icon-only buttons are round (34, 30 small) and always have an `aria-label`.
- Hover: one tone darker. Pressed: `--surface-active` and `scale(0.98)`. Disabled: 40% opacity, no hover.
- Focus: the ink ring (2 px, offset 2).

## Fields

- Text inputs, selects and text areas: `--surface-sunken`, radius 14, height 36, padding 0 14, 14.5 text, **no border**.
- Label above (13/600), help below (12.5 `--text-3`). An error replaces the help with what to do, in `--danger`; the field itself gets no red border.
- Selects and one-line pickers are pills with a chevron.
- Search fields are white pills with a magnifier when they sit on the ground or a sunken tier, sunken pills when they sit on a card.
- Focus: the ink ring.

## Choices

- **Switch** for settings that act at once: 40×24 track, ink when on, `--border` grey when off; a white 18 knob.
- **Checkbox**: a sunken rounded square (20, radius 6); checked draws the `done` tick inside. No browser blue.
- **Segmented** (one of two to four): a sunken pill track (padding 3) with a white thumb; `role="radio"` with `aria-checked`.
- **Option list** (one of many, `OptionList` in `Composer.tsx`): a 13/600 `--text-3` heading, then rows (icon, 600 label, `--text-3` description) with a `done` tick on the chosen one; the chosen row is sunken. `role="radiogroup"` / `role="radio"`. Used where a popover would stack on a sheet.

## Chips and counts

- A chip is a sunken pill, 12.5–13.5 text, padding 3 10. Chips are labels or filters, never status.
- Counts sit next to their label in `--text-3`, never inside a coloured bubble. The Workbench pill shows its count the same way, after a middle dot.

## Menus and popovers

- White (`--surface-raised`), radius 16, `--shadow-md` (its hairline ring is part of the shadow), 6 inset.
- Items 34 tall, radius 10, 14.5 text, an optional 15 lucide icon. The current item gets the `done` tick. Hover is `--surface-hover`.
- Destructive items sit last after one separator, in `--danger`.
- Keyboard: arrows and Home / End move, a letter jumps to the next item starting with it, Enter picks, Esc closes and returns focus to the trigger, Tab closes and returns focus to the trigger.
- **Placement**: a popover opens on its asked side and flips to the other when that side has no room; it slides along its trigger to stay 8 inside the window.
- **On a phone** (≤ 860, `SHEET_QUERY`): every menu and choice opens as a sheet from the bottom over the scrim, 8 from the edges and the safe area, radius 28, a 40×5 grab handle, rows 44. A menu of actions shows its name on top; a list of choices already starts with its heading. A tap on the scrim closes it.

## Tooltips

An ink pill (`--accent` fill, `--text-inverse`, 12, padding 6 10, radius 10). Shown after 500 ms of a resting mouse, or at once when a control gets focus from Tab or the arrows; gone on press, scroll or Esc. Shortcuts appear after a middle dot: "Open the Workbench · Ctrl J".

- One `TooltipHost` (in `main.tsx`) serves the whole app. It reads each control's plain `title`, so call sites keep writing `title`; while the tip shows, the title is set aside so the browser's own tooltip does not appear too, and a control whose only name was its title keeps it as an `aria-label` meanwhile.
- Only controls (buttons, links, tabs, options) get it. A long title on text (a path, a full message) stays the browser's.
- Touch shows none: a tap is a press.

## Icons

lucide only, stroke 1.8, sizes 14/15/16/18. Icons are never status; status is a pen mark.
