# Enclavis workflow

Every Enclavis prompt must first use `.agents/skills/om/SKILL.md`. Every approved non-trivial delivery must use `.agents/skills/autonomous-loop/SKILL.md` as the sole delivery supervisor, respecting its child-skill stage ownership and forbidding parallel delivery state machines.

## UI rules

Web UI spacing, control heights, radii and type sizes use the tokens in `apps/web/src/styles/tokens.css`; see `docs/design/layout-system.md`.
Write no raw padding, margin, gap, offset, radius or font size lengths in CSS or inline styles, and no raw height on a button, input or tab.
Run `pnpm run guard` before you commit; `scripts/spacing-guard.mjs` fails on any of them.

## Install and set up Connect

To install Connect for a person and set it up, follow `docs/for-agents.md`. In short:

```sh
curl -fsSL https://raw.githubusercontent.com/JulianMason/enclavis-connect/main/scripts/install.sh | sh
"/Applications/Enclavis Connect.app/Contents/Resources/bin/enclavis-connect" setup --json
```

Run `setup --dry-run --json` first to see what it would change. On a Mac with the Connect app open, `setup --json` waits: tell the person "Press Approve in Connect", and it returns when they answer. Tell the person each `needsPerson` item.
