# Layout system

The web UI in `apps/web` takes every padding, margin, gap, offset, radius, font size and control
height from one token file: `apps/web/src/styles/tokens.css`. Agents and people pick a token. They
do not pick a number.

## Scale

| Token | Value |
|---|---|
| `--space-0` | 0 |
| `--space-2` | 2px |
| `--space-4` | 4px |
| `--space-8` | 8px |
| `--space-12` | 12px |
| `--space-16` | 16px |
| `--space-24` | 24px |
| `--space-32` | 32px |
| `--space-48` | 48px |

No other spacing value exists. `--space-2` is for optical nudges only.

## Roles

Use a role when one fits. Use the scale when no role fits.

| Role | Value | Use |
|---|---|---|
| `--gutter-page` | 24 | Page content to the window or pane edge |
| `--pad-card` | 16 | Inside a card, list card, panel or menu; side padding of a row |
| `--pad-sheet` | 24 | Inside a sheet or dialog |
| `--gap-section` | 32 | Between page sections |
| `--gap-block` | 16 | Heading to its content; between cards in a stack |
| `--gap-stack` | 12 | Between items in a form or vertical group |
| `--gap-inline` | 8 | Between sibling controls; icon to label |
| `--gap-tight` | 4 | Inside a chip; label to its meta |
| `--pad-control-x` | 12 | Side padding of buttons, tabs and inputs |
| `--h-row` | 44px | Minimum height of a row that opens something |

## Control heights

| Token | Value | Use |
|---|---|---|
| `--h-control-sm` | 28px | Chips, row actions, tabs |
| `--h-control` | 32px | Buttons, inputs, selects |
| `--h-control-lg` | 40px | The lead action of a sheet or dialog, and the pills in its action row |

No other control height exists. An input and the buttons beside it share one height. An icon
only button is at least 28 by 28. One action row uses one height and one shape.

## Radii

| Token | Value | Use |
|---|---|---|
| `--radius-sm` | 8px | Controls inside rows, menu items, keys |
| `--radius-md` | 12px | Cards, lists, inputs, menus, toasts |
| `--radius-lg` | 16px | Sheets, dialogs, large cards |
| `--radius-full` | 999px | Pills, switches, round buttons, bars |

`50%` is for circles. An inner radius is never larger than its outer one. A row inside a list
card takes `calc(var(--radius-md) - 1px)` so its corner sits inside the 1px border.

## Type

| Token | Value | Use |
|---|---|---|
| `--text-meta` | 11px | Group labels, counts, small print |
| `--text-label` | 12px | Helper lines, chips, small buttons |
| `--text-body` | 13px | Rows, inputs, buttons, body text |
| `--text-title` | 15px | Page titles, card titles |
| `--text-lead` | 19px | The lead line of a sheet |
| `--text-display` | 26px | Big numbers, screen titles |

Family, weights, colours and letter spacing are not tokens. One style per heading level:

- Page title: `--text-title`, weight 600.
- Section heading: `--text-meta`, weight 500, upper case, third ink, the `.a-head` style.
- Group label: `--text-body`, weight 600, second ink.

A heading is a plain name of one to three words. A heading never repeats the one above it.

## Rules

1. A control never sits closer to its container edge than that container's padding role.
   The painted distance is never under 12px.
2. An action cluster lines up with the content edge above it, within 1px.
3. A list is a grid. Column edges line up within 1px from row to row.
4. Sibling spacing comes from `gap` on the parent. Do not put margins on children for it.
   The one exception is `--act-gap` in an `.act-col` row (see Button widths).
5. A negative margin is only for a child that bleeds to its container edge. Write it from the
   role it cancels: `margin: 0 calc(-1 * var(--pad-card))`.
6. To pull a line closer to the one before it, set the gap on the line before it:
   `.title:has(+ .note) { margin-bottom: var(--gap-inline); }`. Do not use a negative margin.
7. 1px is for borders and optical nudges only.
8. Combine tokens with `calc()` when a value is a sum, for example an offset that clears a
   control: `calc(var(--h-control-sm) + var(--space-4))`.

## Button widths

Buttons that belong together paint one width. The widest label sets it, and no label is cut.

1. **Column.** Buttons stacked in one column paint the same width, and their edges line up
   within 1px.
2. **Action row.** Buttons side by side in one row paint the same width. The filled and outlined
   looks stay as they are.
3. **Page.** One kind of button keeps one width down a page or sheet.

A button never sets its own width. The layout gives it one:

- `.act-row` holds the buttons of one action row. It is a grid of equal columns, only as wide
  as its content, so every column takes the widest button. Buttons stretch to their column.
  `.note-acts`, `.set-up-acts` and `.note-fix` follow the same rule. A row of four or more
  buttons runs in lines of three, so a sheet never overflows.
- `.act-col` lines up the buttons of many rows. Put it on the list, and on each container
  between that list and its rows. It makes one grid with the tracks `mark`, `lead`, `ctl` and
  `act`, and each nested `.act-col` takes those tracks as a subgrid. A column whose rows end
  in a switch adds an `end` track past `act` for it. A row with an `.act-row`
  child becomes a subgrid row too. Its children read in this order: an optional mark (an icon
  or a bullet), the lead text, an optional control (an input or a state), the `.act-row`, and
  then anything that runs on its own line under the row. A control needs a mark before it.
  The `act` track is as wide as the widest `.act-row`, so a button in any row of the column
  has the width of the widest one. A row with one button puts it at the end of the track.
  A form line under the row (`.changed`) that ends in an `.act-row` joins the tracks too: its
  fields fill `lead` and `ctl`, and with two fields the first takes a line of its own.
  An input just before the `.act-row` ends at the `act` track, so every field in the column
  ends on one edge.
- A page list of rows that open something (`.rows` with `li.go` or `li.kin`) joins an
  `.act-col` the same way. The row face spans every track, a `.state` sits in `ctl`, the `.get`
  deed sits in `act` and a `.switch` sits in `end`.
- In a sheet, field actions and footer actions are two kinds. Footer actions share one
  `.note-acts` row. Field actions share one track in `.field-acts`: "Get a key" beside its key
  and "More options" under the fields both sit at the end of the fields.
- `--act-gap` sets the space between the tracks of an `.act-col` row. It is `--gap-stack` by
  default. A tight line, such as a copy field, sets it to `--space-8`. This is the one exception
  to rule 4: an `.act-col` has no column gap, so an empty track adds no space, and each item
  before the `.act-row` carries `--act-gap` as its end margin.

A new screen uses these classes and adds no width of its own:

```tsx
<div className="act-row">
  <button type="button" className="cta">Approve</button>
  <button type="button" className="pill">Deny</button>
</div>

<ul className="list act-col">
  <li>{icon}<span>Lead text</span><span className="act-row"><button className="btn">Open</button></span></li>
</ul>
```

Icon only round buttons, inline text links, menus and toasts with one action are outside these
rules.

## Exceptions

Some values are geometry, not layout: the travel of a switch thumb, a dot on a chart line, a
tree line, a screen reader only box, a drawn tick or swatch, the brand lockup. Keep the number and put a reason on the same line:

```css
.knob { left: 2px; } /* layout-ok: thumb travel inside the switch track */
```

The reason names what the number draws. "Looks better" is not a reason. A reviewer checks
every new `layout-ok` line. The guard prints the count, so a rise is visible.

## The guard

`scripts/spacing-guard.mjs` reads every CSS file in `apps/web/src/styles` except `tokens.css`
and every `.tsx` file in `apps/web/src`.

- In CSS it fails on a raw `px`, `rem` or `em` length in `padding*`, `margin*`, `gap`,
  `row-gap`, `column-gap`, `inset*`, `top`, `right`, `bottom` or `left`. Zero is allowed.
- It fails on a raw length in `border-radius` and its corner forms, except `- 1px` inside a
  `calc()`, and in `font-size` or the `font` shorthand.
- It fails on a raw `height` or `min-height` when the rule styles a button, input, select,
  textarea or tab, or one of the button classes (`.btn`, `.pill`, `.chip`, `.cta`, `.add`, `.get`,
  `.dot`, `.step`, `.tab`, `.sel`, `.seg`).
- It fails on a raw length in `width`, `min-width`, `inline-size` or `min-inline-size` when the
  rule styles a button or one of the button classes (`.btn`, `.pill`, `.chip`, `.cta`, `.add`,
  `.get`, `.a-more`, `.see-all`, `.field-act`, `.danger`). Line the buttons up with `.act-row` or
  `.act-col` instead.
- In TSX it fails on an inline `style` that sets padding, margin or gap with a number.
- Each failure prints `file:line` and the declaration.
- It runs a self test with known bad and known good input, one bad case per rule, before every
  check.

Run it alone or as part of the repo guard:

```sh
node scripts/spacing-guard.mjs
node scripts/spacing-guard.mjs --self-test
pnpm run guard
```
