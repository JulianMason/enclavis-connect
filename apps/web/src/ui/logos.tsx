import type { ReactNode } from "react";

/* ==================== the logo as its owner drew it ====================
   Everywhere else in Connect a logo is a mask painted in the current ink, so
   a list of thirty reads as one list rather than thirty brands shouting. On
   the face of a circle there are three, they are the whole content, and the
   point of them is to be recognised at a glance. Recognition is what colour
   is for, so here the real file is used.

   Some of these brands have no colour. OpenAI, Anthropic and GitHub draw
   themselves in black, and their own dark version is white, so both are kept
   and the theme picks one in CSS rather than in React. That way Auto follows
   the system without a re-render. Where a brand has one file, it is used in
   both themes. */

interface Real { light: string; dark?: string }

const REAL: Record<string, Real> = {
  "OpenAI": { light: "openai.svg", dark: "openai_dark.svg" },
  "Anthropic": { light: "anthropic_black.svg", dark: "anthropic_white.svg" },
  "OpenRouter": { light: "openrouter_light.svg", dark: "openrouter_dark.svg" },
  "GitHub": { light: "github_light.svg", dark: "github_dark.svg" },
  "Claude Code": { light: "claude-ai-icon.svg" },
  /* A plan sign in names its provider after the plan, not the company. */
  "Claude": { light: "claude-ai-icon.svg" },
  "OpenAI Codex": { light: "openai.svg", dark: "openai_dark.svg" },
  "Google Drive": { light: "drive.svg" },
};

export const hasReal = (name: string): boolean => name in REAL;

export const realLogo = (name: string): ReactNode => {
  const real = REAL[name];
  if (!real) return null;
  const src = (file: string) => `./vendor/logos-colour/${file}`;
  if (!real.dark) return <img className="real" src={src(real.light)} alt="" />;
  return (
    <>
      <img className="real day" src={src(real.light)} alt="" />
      <img className="real night" src={src(real.dark)} alt="" />
    </>
  );
};
