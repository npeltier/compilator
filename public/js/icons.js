// Interface icon set — inline SVG on a 24px grid, drawn with `currentColor` so
// icons follow the text colour and theme. Unicode glyphs (▶ ⏭ ⌄ ✕ …) were
// replaced by these because iOS swaps many of them for colour emoji and their
// size depends on the font, which made buttons uneven and tiny on phones.
//
// Style: 2px rounded outline. Transport symbols (play, pause, prev, next) and
// the grip dots are solid shapes, as is conventional for media controls.
// Expressive emoji (reactions, ❤️…) are content and stay as emoji.
//
// Usage: `${icon('play')}` inside a template, sized by CSS (`.ico`, 1.25em by
// default, or by the enclosing `.icon-btn` / `.play-btn`). Icons are
// decorative (aria-hidden): the button carrying one needs its own aria-label.
// See docs/design-system.md.

const OUTLINE = {
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-left': '<path d="m15 18-6-6 6-6"/>',
  'chevron-right': '<path d="m9 18 6-6-6-6"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  snowflake: '<path d="M12 2.5v19M3.8 7.25l16.4 9.5M20.2 7.25l-16.4 9.5M9.5 4 12 6.5 14.5 4M9.5 20l2.5-2.5 2.5 2.5"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  music: '<path d="M9 18V5.5l11-2V16"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  quote: '<path d="M10 7H6a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3v1a3 3 0 0 1-3 3M19 7h-4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3v1a3 3 0 0 1-3 3"/>',
  eraser: '<path d="m7 21-3.3-3.3a1.5 1.5 0 0 1 0-2.1L14.6 4.7a1.5 1.5 0 0 1 2.1 0l3.6 3.6a1.5 1.5 0 0 1 0 2.1L11 21zM21 21H7M9 10.3l5.7 5.7"/>',
  shuffle: '<path d="M3 7h3.5c1.6 0 3 .8 3.9 2.1l3.2 5.8c.9 1.3 2.3 2.1 3.9 2.1H21M3 17h3.5c1.6 0 3-.8 3.9-2.1M13.6 9.1c.9-1.3 2.3-2.1 3.9-2.1H21M18 4l3 3-3 3M18 14l3 3-3 3"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>',
  sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
};

const SOLID = {
  // Bounding box spans x 5.8–20.2: centred at 13, i.e. nudged right of the
  // geometric centre by the usual optical offset for a right-pointing triangle.
  play: '<path d="M5.8 4.6v14.8a1.2 1.2 0 0 0 1.8 1l12-7.4a1.2 1.2 0 0 0 0-2l-12-7.4a1.2 1.2 0 0 0-1.8 1z"/>',
  pause: '<rect x="5.5" y="4" width="4.5" height="16" rx="1.4"/><rect x="14" y="4" width="4.5" height="16" rx="1.4"/>',
  next: '<path d="M4 5.4v13.2a1.2 1.2 0 0 0 1.9 1l9.4-6.6a1.2 1.2 0 0 0 0-2L5.9 4.4A1.2 1.2 0 0 0 4 5.4z"/><rect x="17" y="4" width="3" height="16" rx="1.5"/>',
  prev: '<path d="M20 5.4v13.2a1.2 1.2 0 0 1-1.9 1l-9.4-6.6a1.2 1.2 0 0 1 0-2l9.4-6.6A1.2 1.2 0 0 1 20 5.4z"/><rect x="4" y="4" width="3" height="16" rx="1.5"/>',
  grip: '<circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/>',
};

export function icon(name, { className = '' } = {}) {
  const solid = SOLID[name];
  const body = solid ?? OUTLINE[name];
  if (!body) throw new Error(`Unknown icon: ${name}`);
  const cls = ['ico', solid ? 'ico--solid' : '', `ico-${name}`, className].filter(Boolean).join(' ');
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
}

export function seasonIcon(season) {
  return icon(season === 'noel' ? 'snowflake' : 'sun', { className: `season-ico season-ico--${season === 'noel' ? 'winter' : 'summer'}` });
}
