---
name: office-visual-verification
description: Verify Excel, Word, and PowerPoint outputs with a skill-led visual rubric and deterministic probes for screenshots, rendered pages, semantic structure, formulas, charts, layout, and repair evidence.
---

# Office Visual Verification

Use this skill when an Office artifact must be visually and semantically proven before
being shown to a client or used as product proof. The skill owns judgment and repair
strategy. Deterministic probes only collect facts.

## Parameters

- `ARTIFACT_TYPE`: `excel`, `word`, or `powerpoint`
- `HOST_MODE`: `live-office`, `rendered-file`, or `browser-preview`
- `TASK_INTENT`: what the user asked the artifact to accomplish
- `EXPECTED_OUTPUTS`: sheets, pages, slides, charts, checks, or sections expected
- `RISK_LEVEL`: `internal`, `normal`, `client`, or `release`
- `ARTIFACT_LOCATORS`: workbook id, file paths, browser routes, screenshots, or traces
- `AVAILABLE_PROBES`: deterministic readback, screenshot, render, inspect, or compare tools

## Core Rule

Do not turn visual verification into a hardcoded artifact template. The model decides what
good output means for the task. Probes measure facts: visible screenshots, workbook
structure, rendered pages, formula results, chart ranges, clipping, overflow, contrast,
and readbacks.

## Verification Tiers

- `L0 semantic`: internal structure and calculation checks only.
- `L1 visible`: semantic checks plus at least one screenshot or render.
- `L2 client`: semantic checks, targeted screenshots/renders, visual rubric, repair loop.
- `L3 regression`: reference comparison for stable UI/components/templates only.

Use `L2 client` for client-facing Office work unless the user asks for a lighter pass.
Use `L3 regression` only when there is a stable expected visual reference.

## Procedure

1. Scope the artifact.
   - Identify the user's intended outcome, not just the file type.
   - List the surfaces that must be inspected: sheets, slides, pages, taskpane, charts,
     dashboards, tables, or checks.
2. Choose the smallest sufficient verification tier.
   - Do not run every possible probe for every artifact.
   - For large artifacts, inspect all critical surfaces and sample low-risk repeated pages
     or sheets with a stated rationale.
3. Gather semantic readback.
   - Excel: sheets, used ranges, formula count, formula errors, chart count, top rows,
     column widths, likely clipped text, hidden rows/columns, audit/check status cells,
     chart source helper ranges.
   - Word: page count, headings, tables, images, comments, track-change state, section
     breaks, headers/footers.
   - PowerPoint: slide count, titles, chart/image/shapes counts, speaker notes if relevant,
     off-slide objects, text box overflow where available.
4. Gather visual evidence.
   - Live Office: use browser screenshot evidence of the actual host.
   - Rendered file: render targeted sheets/pages/slides to images.
   - Browser preview: capture the exact route and viewport users will see.
5. Apply the rubric.
   - Is the first viewport useful and intentional?
   - Are titles, headers, and sections readable?
   - Are columns wide enough for visible labels, status cells, and chart/table headers?
   - Are key numbers, labels, charts, and status cells visible?
   - Are colors legible and purposeful?
   - Are charts connected to real populated source ranges?
   - Are important tables clipped, hidden, overlapped, or awkwardly wrapped?
   - Are there blank default sheets, duplicate stale outputs, or hidden top rows?
6. Repair through the original editing path.
   - Use the same live workbook/document/presentation tools that created the artifact.
   - Do not patch the proof artifact separately.
   - If a probe exposes a concrete defect, repair only the smallest affected surface.
7. Re-probe after repair.
   - A repaired issue is closed only after new semantic or visual evidence proves it.
8. Finish with a proof package.
   - Include verdict, artifact type, checked surfaces, screenshots/renders, semantic
     checks, repairs, residual risk, and evidence locators.

## Excel Rubric

For generated or materially edited workbooks:

- Every generated sheet has a meaningful row 1 title or primary header.
- Rows 1-10 stay visible unless the user explicitly asked to hide them.
- Row 2 is useful context, metadata, or intentionally part of a title block; it should not
  look like accidental whitespace above content.
- Row 3 is a readable header row when data begins on row 4.
- Visible labels, section titles, status cells, and chart/table headers must not be clipped
  by narrow columns. Autofit or widen/wrap columns before final verification.
- Formulas are formulas, not pasted calculated values, when logic should remain editable.
- Input cells are visually distinct from calculated cells.
- Internal links and cross-sheet references are easy to audit.
- Charts use bounded helper/source ranges with labels and values that were read back.
- Complex analytical workbooks include live checks or audit status cells.
- The active sheet at finish is the best user-facing result, not a stale or hidden sheet.

## Word Rubric

- Pages render without clipped body text, table overflow, or hidden images.
- Heading hierarchy matches the document purpose.
- Tables fit within page margins or use intentional landscape/orientation choices.
- Headers, footers, page numbers, and citations are visible where expected.
- Comments, tracked changes, or redlines are preserved or resolved according to the task.

## PowerPoint Rubric

- Every required slide has a title or clear visual purpose.
- Text boxes do not overflow or sit off canvas.
- Charts and images are visible, non-placeholder, and legible at normal slideshow size.
- Slide layouts are consistent enough to feel like one deck, while still fitting content.
- Speaker notes, citations, and appendix slides are present when requested.

## Fail-Closed Conditions

Do not claim visual verification passed when:

- no screenshot/render exists for a client-facing output;
- no semantic readback exists for the changed artifact;
- a chart has no verified source data;
- rows or key content are hidden by layout defects;
- important labels, headers, or status cells are visibly clipped or likely clipped by narrow
  columns;
- a formula/check sheet visibly contains unresolved errors;
- the proof uses a different artifact than the user will open.

## Output Contract

Return or record:

- `verdict`: `pass`, `fail`, or `blocked`
- `artifact_type`
- `tier`
- `checked_surfaces`
- `semantic_checks`
- `visual_evidence`
- `repairs`
- `residual_risk`
- `evidence_locators`
