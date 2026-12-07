# Enclavis workflow

Every Enclavis prompt must first use `.agents/skills/om/SKILL.md`. Every approved non-trivial delivery must use `.agents/skills/autonomous-loop/SKILL.md` as the sole delivery supervisor, respecting its child-skill stage ownership and forbidding parallel delivery state machines.

## UI rules

Web UI spacing uses the tokens in `apps/web/src/styles/tokens.css`; see `docs/design/layout-system.md`.
Write no raw padding, margin, gap or offset lengths in CSS or inline styles.
Run `pnpm run guard` before you commit; `scripts/spacing-guard.mjs` fails on raw spacing.
