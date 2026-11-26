// Automatic year / artist-country proposals for tracks the author hasn't filled
// in. Wraps the suggestTrackMeta callable (Discogs + MusicBrainz, the same
// lookup as the server-side enrichment). Calls are serialized — the lookup is
// rate-limited upstream — and memoized per artist+title for the session.

import { functions } from './firebase-init.js';
import { httpsCallable } from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-functions.js';

const suggestFn = httpsCallable(functions, 'suggestTrackMeta');
const memo = new Map();
let chain = Promise.resolve();

/** Resolves to { year, artistCountry, artistCountryCode, ... } or null. */
export function suggestTrackMeta(artist, title) {
  const a = String(artist || '').trim();
  const t = String(title || '').trim();
  if (!a || !t) return Promise.resolve(null);
  const key = `${a.toLowerCase()}\u0000${t.toLowerCase()}`;
  if (!memo.has(key)) {
    const p = chain.then(() => suggestFn({ artist: a, title: t })).then((r) => r.data || null, () => null);
    chain = p;
    memo.set(key, p);
  }
  return memo.get(key);
}
