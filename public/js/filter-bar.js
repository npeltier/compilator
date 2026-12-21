// Sticky bar of collapsible panels: "Filtres" (always) and an optional
// "Favoris" panel next to it. At most one panel is open at a time; both start
// collapsed so only the toggles show until the user opens one.

import { icon } from './icons.js';

const caret = `<span class="filter-caret" aria-hidden="true">${icon('chevron-down')}</span>`;

export function filterBarHTML(innerHTML, { favoritesHTML = null } = {}) {
  return `
    <div class="filter-bar collapsed" id="filterBar">
      <div class="filter-toggles">
        <button type="button" class="filter-toggle" id="filterToggle" aria-expanded="false" aria-controls="filterBody">
          <span class="filter-toggle-label">${icon('sliders')} Filtres</span>
          ${caret}
        </button>
        ${favoritesHTML === null ? '' : `
        <button type="button" class="filter-toggle" id="favToggle" aria-expanded="false" aria-controls="favBody" hidden>
          <span class="filter-toggle-label">${icon('star')} Favoris <span class="filter-count" id="favCount"></span></span>
          ${caret}
        </button>`}
      </div>
      <div class="filter-body" id="filterBody" hidden>
        ${innerHTML}
      </div>
      ${favoritesHTML === null ? '' : `<div class="filter-body fav-body" id="favBody" hidden>${favoritesHTML}</div>`}
    </div>
  `;
}

export function wireFilterBar(el) {
  const bar = el.querySelector('#filterBar');
  if (!bar) return;
  const toggles = [...bar.querySelectorAll('.filter-toggle')];
  const panelOf = (t) => bar.querySelector(`#${t.getAttribute('aria-controls')}`);
  const setOpen = (target) => {
    for (const t of toggles) {
      const open = t === target;
      t.setAttribute('aria-expanded', String(open));
      panelOf(t).hidden = !open;
    }
    bar.classList.toggle('collapsed', !target);
  };
  for (const t of toggles) {
    t.addEventListener('click', () => setOpen(t.getAttribute('aria-expanded') === 'true' ? null : t));
  }
  // Closing a panel whose toggle disappears (e.g. last favourite removed).
  bar.addEventListener('filterbar:close', () => setOpen(null));
}
