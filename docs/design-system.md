# Design system

Compilator is a music app: the UI should feel like a player (Apple Music / Spotify
conventions), be comfortable on a phone, and look identical on every platform.
Everything lives in `public/css/app.css` (tokens + components) and
`public/js/icons.js` (icons).

## Rules

1. **Icons are SVG, never typographic glyphs.** Characters like ▶ ⏸ ⏭ ☀ ❄ ↗ are
   rendered as colour emoji by iOS and their size depends on the font. Use
   `icon(name)` from `icons.js` instead.
2. **Emoji are content, not UI.** Reactions (❤️ 😂 🔥…) and the few remaining
   decorative emoji (🗑 🖼 🔊 📺…) are deliberate; don't use emoji for new controls.
3. **44px touch target.** Every tappable control is at least `--tap` (44px) on
   touch screens. Small visual sizes are fine: `.icon-btn` / `.play-btn` extend
   their hit area with an invisible `::after` on `(pointer: coarse)`.
4. **The accent play button marks where music starts.** `.play-btn` (filled
   accent disc) is reserved for play/pause; secondary transport controls
   (prev/next) are plain `.icon-btn`.
5. **Use tokens, not magic numbers** for radii, spacing, font sizes, control
   sizes and motion.

## Tokens (`:root`)

| Group | Tokens |
|---|---|
| Radius | `--radius-sm` 6 · `--radius` 8 · `--radius-lg` 12 · `--radius-pill` |
| Spacing | `--space-1..6` = 4 · 8 · 12 · 16 · 24 · 32 |
| Type | `--fs-xs` 11 · `--fs-sm` 13 · `--fs-md` 15 · `--fs-lg` 18 · `--fs-xl` 22 |
| Controls | `--tap` 44 · `--ctl-sm` 32 · `--ctl` 40 · `--ctl-lg` 48 · `--ctl-xl` 56 |
| Play button | `--play-sm` 36 · `--play` 44 · `--play-lg` 72 |
| Motion | `--dur-fast` 120ms · `--dur` 200ms · `--ease` |
| Tints | `--hover-tint` · `--press-tint` · `--accent-tint` (theme-aware via `color-mix`) |

Colours (`--bg*`, `--ink*`, `--line`, `--accent*`, `--summer`, `--winter`) are
defined per theme (dark default, `html.light`).

## Icons — `public/js/icons.js`

```js
import { icon, seasonIcon } from './icons.js';
icon('chevron-down');                 // <svg class="ico ico-chevron-down" …>
icon('play', { className: 'foo' });
seasonIcon(comp.season);              // snowflake for 'noel', sun otherwise
```

- **Outline** (stroke, `currentColor`): `chevron-down` `chevron-left`
  `chevron-right` `close` `check` `search` `sun` `moon` `snowflake` `external`
  `music` `quote` `eraser` `shuffle` `star` `sliders`.
- **Solid** (`.ico--solid`): transport `play` `pause` `next` `prev`, and `grip`.
  Transport icons are solid on purpose — media-control convention.
- Icons are `1em` by default and inherit `color`; size them with `font-size`
  or width/height on the parent component.
- `theme.js` is a classic script (no modules) and inlines its own sun/moon SVG.
- For CSS-only decorations (`::before`), use the mask variables
  (`--mask-chevron-down`, `--mask-check`, `--mask-sun`, `--mask-snowflake`) with
  `background: currentColor; mask: var(--mask-…)`.

## Components

### `.btn` · `.btn-ghost` · `.btn-accent`
Text buttons, `inline-flex` with an icon gap, `min-height: var(--ctl)`.

### `.icon-btn`
Round icon-only button, transparent until hovered.

- Sizes: default `--ctl` (40), `--sm` (32), `--lg` (48), `--xl` (56).
- Variants: `--strong` (full ink), `--soft` (tinted disc, e.g. the full-screen
  minimise button), `--danger` (accent on hover).
- State: `aria-pressed="true"` or `.active` shows the accent colour.
- Always give it an `aria-label` (and `title` on desktop).

```html
<button class="icon-btn icon-btn--soft" aria-label="Réduire">${icon('chevron-down')}</button>
```

### `.play-btn`
Filled accent disc for play/pause. Sizes: `--sm` (36, list rows), default (44,
player bar), `--lg` (72, full-screen player). The play triangle is optically
nudged right. Player state is exposed as `data-state="playing|paused"` on
`#pb-play` / `#pf-play` (used by e2e tests).

```html
<button class="play-btn play-btn--sm" aria-label="Lecture">${icon('play')}</button>
```

### Filter bar (`filter-bar.js`)
Sticky row of pill toggles (`.filter-toggle`) above the home/author/map grids:
**Filtres** (`sliders`) and, on home, **Favoris** (`star`) holding the personal
playlists (liked compilations, saved filters). One panel open at a time; the
Favoris toggle shows a count and hides when empty.

### Search
Hidden behind the magnifier (`#searchToggle`) in the top bar; opens as an
overlay over the nav (full width on phones). `/` opens it, Escape or a click
outside closes it.

### Notes
- `.icon-btn` / `.play-btn` / `.btn*` are `inline-flex`, which would override the
  `hidden` attribute — a `[hidden] { display: none }` guard handles that.
- The full-screen player uses `max(var(--space-4), env(safe-area-inset-*))` so it
  is ready for `viewport-fit=cover`, which is not enabled yet.
