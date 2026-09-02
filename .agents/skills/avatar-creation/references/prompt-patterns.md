# Avatar Prompt Patterns

## Description

Use this reference from `$avatar-creation` when adapting avatar generation prompts for a
different persona, visual style, surface, or expression/state set. It is not a standalone
workflow; load it only after the avatar creation skill has triggered.

Use these patterns when adapting the avatar skill to a new persona or surface.

## Style Dials

### Premium 3D Companion

Use when the avatar should look like a polished product character, not a flat cartoon.

```text
premium semi-realistic 3D animated character, high-end Pixar/anime hybrid,
soft cinematic lighting, smooth contours, expressive large natural eyes,
clearly not a real human photo, transparent background
```

### Enterprise Assistant

Use for work-focused SaaS.

```text
calm professional assistant character, refined wardrobe, restrained expression,
clean silhouette, no playful props, no fantasy elements, high legibility at small UI sizes
```

### Friendly Consumer Companion

Use for lighter consumer products.

```text
warm approachable companion, expressive eyes, relaxed posture, gentle smile,
friendly animated-film style, vivid but not childish
```

## State Acting Library

Use specific physical acting. Avoid vague words like “dynamic” or “alive” by themselves.

### Idle

- gentle smile facing forward
- relaxed shoulders
- eyes on user
- calm neutral mouth

### Thinking

- hand to chin
- eyes looking slightly up or to the side
- one eyebrow raised
- mouth closed or slight thoughtful smirk
- head tilted a few degrees

### Focused / Working

- attentive forward gaze
- subtle mouth parted
- brows slightly concentrated
- head level
- no broad smile

### Speaking

- friendly open mouth
- engaged eyes
- slight smile in cheeks
- head turned only slightly, not a different camera angle

### Searching / Reading

- eyes angled downward
- brows focused
- lips neutral
- optional subtle glasses reflection only if glasses are part of the identity

### Celebrating / Complete

- warmer smile
- relaxed eyes
- no exaggerated victory pose unless product tone allows it

## Identity Constraints

Always include:

- age range
- gender presentation only if relevant
- skin tone/ethnicity only if relevant or requested
- hair color/style
- eye color/style
- wardrobe
- facial hair if any
- “consistent character identity across all frames”
- “same lighting, scale, camera, and clothing”

## Negative Constraints

Include these unless the user requests otherwise:

```text
No text, no borders, no props, no background, no logo, no watermark,
no photorealistic real-person headshot, no hard crop at the bottom,
no different identity between frames
```

## Surface Constraints

### Tiny Chat Avatar

```text
high legibility at 48-72 px, clear face silhouette, full head and upper shoulders,
simple clothing, no tiny details that disappear at small size
```

### Header Avatar

```text
clean centered bust, readable face, enough empty alpha around hair,
works inside a 48 px circular or soft-rounded presence mark
```

### Full Companion Panel

```text
larger upper-body portrait, hands visible where useful, richer expression,
still transparent background for flexible UI placement
```

## Example Full Prompt

```text
Create a polished 3D stylized female research assistant character sprite sheet for a professional
analytics chat UI. Style: premium semi-realistic 3D animated character, high-end Pixar/anime
hybrid, clearly not a real human photo. Identity: Black woman in her early 30s, warm brown skin,
short natural curls, expressive dark eyes, tailored navy blazer over a soft ivory top. Mood:
calm, sharp, trustworthy.

Transparent background. Four equal square frames in a horizontal row with consistent character
identity, same lighting, same camera, same clothing, and full head-and-shoulders bust visible in
every frame:
1. idle: relaxed gentle smile facing forward
2. thinking: eyes slightly up and to the side, one eyebrow raised, hand to chin
3. focused: attentive forward gaze, brows lightly concentrated, mouth slightly parted
4. speaking: friendly open mouth and engaged expression

No text, no borders, no props, no logo, no watermark, no background, no hard crop at the bottom,
clean transparent cutout, high-end production quality.
```
