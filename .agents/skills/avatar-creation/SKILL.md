---
name: avatar-creation
description: Create production-grade assistant avatars and animated persona assets from a text description or reference image. Use when Codex/Hermes needs to generate, refine, package, or verify AI assistant/persona avatars, including transparent cutouts, multi-expression sprite sheets, idle/thinking/focused/speaking states, rounded bust masks, chat UI integration, and Playwright visual proof.
---

# Avatar Creation

Use this skill to create polished assistant/persona avatars that can be reused across chat,
agent, meeting, or product surfaces. The target quality is a premium animated companion:
consistent identity, expressive state changes, transparent cutouts, rounded portrait framing,
and verified UI behavior.

Do not settle for a static headshot with CSS pulsing. The avatar must have distinct states and
must feel alive through pose/expression changes.

## Inputs

Collect or infer:

- `PERSONA_NAME`: display name, e.g. Kai.
- `ROLE`: assistant type, e.g. personal assistant, analyst, security copilot.
- `STYLE`: visual style, e.g. premium 3D companion, anime/Pixar hybrid, enterprise editorial.
- `IDENTITY`: age range, gender presentation, ethnicity/skin tone, hair, eyes, clothing.
- `MOOD`: friendly, calm, focused, energetic, serious, etc.
- `SURFACE`: header avatar, chat message avatar, full-screen companion, meeting avatar.
- `STATES`: default to `idle`, `thinking`, `focused`, `speaking`.
- `OUTPUT_DIR`: where final assets should live.
- `REFERENCE_IMAGE`: optional source image(s), brand art, or existing avatar.

If unspecified for Enclavis chat, default to:

- `STYLE`: premium semi-realistic 3D animated character, clearly not a real human photo.
- `STATES`: idle, thinking, focused, speaking.
- `FRAMING`: head-and-shoulders bust, transparent background, rounded lower bust edge.
- `OUTPUT_DIR`: `frontend/web/public/ai-avatars/`.

## Non-Negotiable Quality Bar

The avatar must satisfy all of these:

1. **Consistent identity** across all states: same face, hair, clothing, lighting, scale.
2. **Distinct state acting**:
   - `idle`: relaxed neutral/friendly presence.
   - `thinking`: visible cognitive acting, e.g. eyes up, hand-to-chin, raised brow.
   - `focused`: attentive working state, mouth neutral or slightly parted.
   - `speaking`: natural open-mouth expression, engaged eyes.
3. **Transparent cutout**: no checkerboard matte, no white/gray boxes, no background halo.
4. **Rounded portrait finish**: no flat rectangular lower crop; bust fades or curves naturally.
5. **No fake animation**: no orbit ring, no image pulsing, no bouncing status dot as the main motion.
6. **User-level activity copy**: use “Kai is thinking” or “Kai is working”; never expose provider,
   model routing, stream, internal transport, or debug terms.
7. **Browser proof**: verify the real UI state in Playwright or browser automation, including an
   in-flight screenshot and a motion/frame-difference assertion when practical.

## Generation Strategy

Prefer one sprite sheet over separate independent generations. A sprite sheet makes identity,
lighting, clothing, and scale more consistent.

### Prompt Template

Use this structure for the image generation prompt:

```text
Create a polished [STYLE] assistant character sprite sheet for a [SURFACE].
Persona name: [PERSONA_NAME].
Identity: [IDENTITY].
Role: [ROLE].
Wardrobe: [WARDROBE].
Mood: [MOOD].

Transparent background. Four equal square frames in a horizontal row with consistent character
identity, same lighting, same camera, same clothing, and full head-and-shoulders bust visible in
every frame:
1. idle: [IDLE_ACTING]
2. thinking: [THINKING_ACTING]
3. focused: [FOCUSED_ACTING]
4. speaking: [SPEAKING_ACTING]

No text, no borders, no props unless explicitly requested, no background, no hard crop at the
bottom, clean transparent cutout, high-end production quality.
```

For Enclavis/Kai, the proven prompt shape is:

```text
Create a polished 3D stylized male personal assistant character sprite sheet for a chat UI,
named Kai. Style: premium AI companion avatar, semi-realistic 3D animated character like a
high-end Pixar/anime hybrid, clearly not a real human photo, friendly young adult white male,
dark wavy brown hair, expressive warm brown eyes, refined dark teal knit sweater. Transparent
background. Four equal square frames in a horizontal row with consistent character identity and
full head-and-shoulders bust visible in every frame: 1 idle gentle smile facing forward, 2
thinking with eyes looking slightly up and one eyebrow raised, hand to chin, 3 working/focused
with attentive forward gaze and subtle mouth parted as if responding, 4 speaking with friendly
open mouth and engaged expression. No text, no borders, no props, no background, clean
transparent cutout, consistent lighting and scale across frames.
```

Read `references/prompt-patterns.md` when the user needs a different style, ethnicity, wardrobe,
surface, or state set.

## Asset Pipeline

Use deterministic processing after generation. Do not ask the model to solve matte cleanup,
cropping, or animation packaging by prose.

1. Generate or locate the sprite sheet.
2. Inspect the generated file with an image viewer.
3. If it has a checkerboard “transparent” background, treat it as a matte and remove it.
4. Slice into named state frames.
5. Normalize every frame into the same square canvas.
6. Apply a rounded/feathered bust mask so the lower edge is never a flat square.
7. Save:
   - `avatar.png` or `<name>-avatar.png`: static idle fallback.
   - `<name>-avatar-idle.png`
   - `<name>-avatar-thinking.png`
   - `<name>-avatar-focused.png`
   - `<name>-avatar-speaking.png`
   - optional `<name>-avatar-active.webp` for non-DOM consumers.
8. For web chat, prefer DOM-layered PNG state images with opacity transitions over animated WebP.
   DOM layers are easier to test, easier to tune, and avoid browser/WebP timing ambiguity.

Use `scripts/process_avatar_sheet.py` for steps 3-7.

Example:

```bash
python3 .agents/skills/avatar-creation/scripts/process_avatar_sheet.py \
  --input /path/to/generated_sprite_sheet.png \
  --output-dir frontend/web/public/ai-avatars \
  --prefix kai-avatar \
  --states idle,thinking,focused,speaking \
  --frames 4 \
  --rounded-bust
```

## Web UI Integration Pattern

For React chat UIs, use layered images, not pulse effects:

```tsx
const states = [
  ["idle", "/ai-avatars/kai-avatar-idle.png"],
  ["thinking", "/ai-avatars/kai-avatar-thinking.png"],
  ["focused", "/ai-avatars/kai-avatar-focused.png"],
  ["speaking", "/ai-avatars/kai-avatar-speaking.png"],
];

<span className={cn("kai-character", active && "kai-character-active")}>
  {states.map(([state, src]) => (
    <img
      key={state}
      alt=""
      className={cn("kai-character-image", `kai-character-image-${state}`)}
      src={src}
      draggable={false}
      decoding="async"
    />
  ))}
</span>
```

CSS pattern:

```css
.kai-character {
  position: relative;
  display: inline-flex;
  overflow: visible;
}

.kai-character-image {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  object-position: 50% 100%;
  opacity: 0;
  transition: opacity 180ms ease;
}

.kai-character-image-idle { opacity: 1; }
.kai-character-active .kai-character-image-idle { opacity: 0; }
.kai-character-active .kai-character-image-thinking { animation: pose-thinking 4.2s infinite; }
.kai-character-active .kai-character-image-focused { animation: pose-focused 4.2s infinite; }
.kai-character-active .kai-character-image-speaking { animation: pose-speaking 4.2s infinite; }
```

Do not include a message-row green status dot or orbiting ring unless explicitly requested.
If presence status is needed, put it in the main/header avatar only.

## Verification

Run the smallest checks that prove the work:

1. Inspect final assets:
   - transparent edges are actually alpha 0
   - bottom edge is rounded/feathered
   - all states use the same identity and scale
2. Run UI type/lint/unit checks for touched files.
3. Run a browser check against the real surface:
   - submit a prompt
   - capture the active in-flight state
   - confirm the activity label is user-facing
   - confirm no per-message status dot/orbit ring if not wanted
   - confirm frame change over time if animation is expected
4. Save screenshots into the active trace/artifacts directory for review.

Frame-difference checks must sample during the active window. If the request resolves too quickly,
delay the test route in e2e only; do not slow production code.

## When To Use Video/GIF

Use video/GIF only when the user explicitly needs fluid face/body motion that cannot be expressed
with pose crossfades.

Prefer DOM pose crossfades for chat because they are:

- smaller and easier to ship
- easier to tune per state
- easier to test deterministically
- less likely to degrade on low-power devices

Use video for:

- full-screen companion experiences
- meeting avatars
- mouth/eye movement that must look continuous
- long-form idle loops

If creating video, still start from the same state sheet and preserve the static fallbacks.

## Failure Modes

Fix these before presenting the avatar:

- Realistic human photo instead of stylized character.
- Four frames that look like four different people.
- Hard checkerboard background baked into the PNG.
- Flat square bottom crop.
- Head too tiny in chat.
- Motion comes from pulsing/scaling the whole picture instead of state acting.
- Thinking UI says internal things like “opening stream” or provider/model names.
- Green status dot duplicated beside every message.
- No Playwright/browser screenshot of the actual in-flight state.
