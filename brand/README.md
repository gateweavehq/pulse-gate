# PulseGate brand kit

The owner chose these marks on 16 December 2026, from three rounds of proposals:
- **Approval Ring** (round 3) is the primary mark.
- **Monolith P** (round 2, concept G) is the secondary letter mark.

The rest of the site keeps the old logo until the owner gives his visual OK in chat for a release that swaps it. Every agent works from this file.

## The idea

PulseGate stops an AI agent before a risky action and asks a live person to approve it. Use this sentence as the first line of any brief that touches the brand. The logo is the product's own gesture: the hold-to-approve ring with a heartbeat inside. People learn the mark by using it.

| State | What the mark does | File |
|---|---|---|
| At rest | One ring, one beat | `svg/ring-on-light.svg`, `svg/ring-on-dark.svg` |
| Waiting | The ring turns and the pulse travels | `svg/ring-state-waiting-animated.svg` |
| Holding | The ring fills clockwise from the top over 1.5 s | Live UI only (progress on `stroke-dashoffset`) |
| Approved | The ring closes and fills, and the pulse becomes a check | `svg/ring-state-approved.svg` |
| Rejected | The ring dims and the line goes flat | `svg/ring-state-rejected.svg` |

Only the product UI shows the states. Marketing uses the mark at rest, or the waiting animation as a hero.

## Files (`svg/`)

| File | Use |
|---|---|
| `ring-on-light.svg`, `ring-on-dark.svg` | Primary mark |
| `ring-mono-black.svg`, `ring-mono-white.svg` | One colour: print, stamps, embossing, partner pages |
| `ring-favicon.svg` | 16 to 32 px: solid Forest disc with a Cream pulse, slightly enlarged with a moderate stroke so the peaks stay sharp |
| `app-icon.svg` | 1024 px app and PWA icon: gradient tile, glass highlight, ring at about two thirds of the tile |
| `lockup-on-light.svg`, `lockup-on-dark.svg` | Ring plus wordmark, outlined, so no font is needed |
| `ring-adaptive.svg`, `lockup-adaptive.svg` | Web versions whose colours follow the reader's light or dark setting. The site serves them as `/logo-light.svg` (also the staging app mark) and `/logo-lockup.svg` |
| `monolith-p-on-light.svg`, `monolith-p-on-dark.svg`, `monolith-p-app-icon.svg` | Letter mark for tight square spots: avatars, social profile, passkey prompt, card art |

`kit.cjs` regenerates every file. Geometry lives in one place there. Edit it there, not by hand in the SVGs.

## Geometry

The ring mark is built on a 120 unit grid:
- the ring: centre 60,60, radius 46, stroke 12;
- the pulse: polyline `30,62 46,62 53,44 63,80 69,62 90,62`, stroke 9, round caps and joins;
- the check: `38,61 53,76 83,45`.

Strokes thicken as the size drops. Use 12/9 at 48 px and up, 14/12 at 32 px and 16/14 at 24 px. At 16 px, switch to `ring-favicon.svg`.

The approved check draws in over 0.5 s in the live UI only. The SVG files are static, except the waiting loop, which stops under `prefers-reduced-motion`.

**Clear space:** at least half the ring's diameter on every side. Minimum size is 16 px (favicon) and 24 px for the outline ring.

## Colour

| Token | Hex | Role |
|---|---|---|
| Forest | `#0f5a35` | Brand green, the ring on light |
| Emerald | `#1f8a55` | Gradient start only |
| Deep | `#062f1d` | Gradient end only |
| Mint | `#8ff0b8` | The ring and accents on dark, glow |
| Ink | `#0d1a13` | Text and the pulse on light |
| Cream | `#f6f3ea` | Light ground, the pulse on dark |
| Night | `#07100b` | Dark ground |

Red is reserved for "cannot be undone" in the product. It never appears in the logo.

## Type

- **Wordmark:** "Pulse" in Ink, "Gate" in Forest (on dark: Cream and Mint). Set in one word, with no space.
- **Typeface:** Geist 800 at -0.035 em, the owner's pick on 16 Dec 2026. The lockups carry it as outlines (geist npm 1.9.2, variable font instanced at weight 800, OFL-1.1), so pages do not need to load the font. Set "PulseGate by Gateweave" as two pieces: the lockup, then "by Gateweave" in the body font at a lighter weight.
- **Body text:** Inter.

## Motion

- The waiting loop: a 1.6 s ring turn and a 1.4 s pulse travel, both linear and infinite.
- Approve: a 0.5 s check draw, ease-out.
- Always honour `prefers-reduced-motion`: show the static state with no loop.
- Motion means something is happening. Never loop the mark as decoration next to a finished action.

## With Gateweave

- Write "PulseGate by Gateweave" in text.
- Never merge the two marks into one shape.
- When both logos appear, they sit apart with a divider. The PulseGate mark leads on PulseGate surfaces.

## Do not

- Do not use emoji or Unicode glyphs for the mark or for icons. Use inline SVG only.
- Do not use gradient washes on the mark itself. The gradient is for the app icon tile only.
- Do not rotate, outline, stretch or recolour the ring outside the table above.
- Do not put the pulse outside the ring.
- Do not use medical imagery (hearts, crosses, ECG grids). The live presence signal is not a medical measurement.
- Do not claim an endorsement by any vendor.
- Do not use em or en dashes in any user-facing copy.
