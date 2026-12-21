// Light / dark theme switch.
//
// Loaded as a classic script in <head> so `data-theme` lands on <html> before
// first paint — otherwise the dark default would flash for light-mode users.
// Resolution order: explicit choice (localStorage) → OS preference → dark.
// With no explicit choice stored, following the OS live keeps the two in sync.
//
// The toggle itself is any element carrying `data-theme-toggle`; clicks are
// handled by delegation, so a re-rendered nav keeps working. Views that paint
// colours in JS (the map choropleth) listen for the `theme-changed` event.
(function () {
  var KEY = 'compilator:theme';
  // Same drawings as js/icons.js (sun / moon); this classic script can't import it.
  var SVG = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">';
  var SUN = SVG + '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></svg>';
  var MOON = SVG + '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg>';
  var root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function stored() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : null;
    } catch (_) {
      return null; // private mode / storage disabled — fall back to the OS
    }
  }

  function current() { return root.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }

  // Keep every toggle's glyph showing the theme it switches *to*.
  function paintToggles(theme) {
    var toLight = theme === 'dark';
    var btns = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < btns.length; i++) {
      var btn = btns[i];
      var label = toLight ? 'Passer en thème clair' : 'Passer en thème sombre';
      btn.innerHTML = toLight ? SUN : MOON;
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-pressed', String(theme === 'light'));
    }
  }

  function apply(theme, persist) {
    root.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'light' ? '#faf6f0' : '#0f0d0b';
    if (persist) {
      try { localStorage.setItem(KEY, theme); } catch (_) { /* ignore */ }
    }
    paintToggles(theme);
    window.dispatchEvent(new CustomEvent('theme-changed', { detail: { theme: theme } }));
  }

  apply(stored() || (mq && mq.matches ? 'light' : 'dark'), false);

  if (mq && mq.addEventListener) {
    mq.addEventListener('change', function (e) {
      if (!stored()) apply(e.matches ? 'light' : 'dark', false);
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    paintToggles(current()); // the toggles didn't exist yet at head time
  });

  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-theme-toggle]') : null;
    if (!btn) return;
    e.preventDefault();
    apply(current() === 'light' ? 'dark' : 'light', true);
  });

  window.Theme = { current: current, set: function (t) { apply(t === 'light' ? 'light' : 'dark', true); } };
})();
