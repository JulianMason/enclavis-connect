# Layout system

The web UI in `apps/web` takes every padding, margin, gap and offset from one token file:
`apps/web/src/styles/tokens.css`. Agents and people pick a token. They do not pick a number.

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
| `--h-control-sm` | 28px | Small button height |
| `--h-control` | 32px | Button and input height |
| `--h-row` | 44px | Minimum height of a row that opens something |

## Rules

1. A control never sits closer to its container edge than that container's padding role.
   The painted distance is never under 12px.
2. An action cluster lines up with the content edge above it, within 1px.
3. A list is a grid. Column edges line up within 1px from row to row.
4. Sibling spacing comes from `gap` on the parent. Do not put margins on children for it.
5. A negative margin is only for a child that bleeds to its container edge. Write it from the
   role it cancels: `margin: 0 calc(-1 * var(--pad-card))`.
6. To pull a line closer to the one before it, set the gap on the line before it:
   `.title:has(+ .note) { margin-bottom: var(--gap-inline); }`. Do not use a negative margin.
7. 1px is for borders and optical nudges only.
8. Combine tokens with `calc()` when a value is a sum, for example an offset that clears a
   control: `calc(var(--h-control-sm) + var(--space-4))`.

## Exceptions

Some values are geometry, not spacing: the travel of a switch thumb, a dot on a chart line, a
tree line, a screen reader only box. Keep the number and put a reason on the same line:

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
- In TSX it fails on an inline `style` that sets padding, margin or gap with a number.
- Each failure prints `file:line` and the declaration.
- It runs a self test with known bad and known good input before every check.

Run it alone or as part of the repo guard:

```sh
node scripts/spacing-guard.mjs
node scripts/spacing-guard.mjs --self-test
pnpm run guard
```
