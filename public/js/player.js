// Persistent in-app audio player.
//
// One <audio> element, one bar, lives in the shell document for the entire
// session. Survives in-app SPA navigation as long as the parent page isn't
// reloaded. On cold reload it restores from sessionStorage (audio re-buffers).
//
// Public API:
//   initPlayer()                                 — render the bar; restore session
//   playQueue(tracks, { startIndex, shuffle, sourceLabel })
//   playAt(idx)
//   stop()
//   getCurrentTrack()

import { storage } from './firebase-init.js';
import {
  ref as storageRef,
  getDownloadURL,
  getMetadata,
} from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-storage.js';
import { ensureCommunityReactionsLoaded } from './community-reactions.js';
import { createReactionControl } from './reaction-control.js';
import { coverUrl } from './image-url.js';
import { icon } from './icons.js';
import { navigate } from './router.js';
import { ensureSongsLoaded, getSong, getCompilation } from './catalog.js';
import { sanitizeRichText } from './rich-text.js';
import { artistDetailHTML, paintDoublonCovers, escape as escapeHTML } from './track-meta.js';
import { diag, initDiag } from './diag.js';
import {
  initCast, isCasting, requestCastSession, castTrack, castPlayPause, castSeek,
} from './cast.js';
import { MSE_ENABLED, createStream } from './mse.js';

const SESSION_KEY = 'compilator.player.v1';
const VOLUME_KEY = 'compilator.volume.v1'; // persists across sessions (localStorage)

const audio = new Audio();
audio.preload = 'metadata';

// Volume state: the user's chosen level/mute. The actual element volume folds a
// per-track loudness-normalization gain on top of this (see applyVolume). On iOS
// Safari `audio.volume` is a hardware-owned no-op, so the slider does nothing
// there — an accepted limitation of not using Web Audio. Persisted across sessions.
let volLevel = 1;
let volMuted = false;
try {
  const v = JSON.parse(localStorage.getItem(VOLUME_KEY) || 'null');
  if (v && typeof v.volume === 'number') { volLevel = v.volume; volMuted = !!v.muted; }
} catch (_) { /* ignore corrupt value */ }
audio.volume = volLevel;
audio.muted = volMuted;

let queue = [];
let cursor = -1;
let sourceLabel = '';
let userPaused = false;   // the user's intent: true only after an explicit pause
let switching = false;    // true mid-track-swap, so auto-resume doesn't fight playAt()
let skippedInARow = 0; // consecutive unavailable tracks — guards an all-missing queue
let bar;
const audioUrlCache = new Map(); // storagePath → resolved download URL (per-session)

// Resolve a song's download URL, caching forever. Firebase download URLs embed
// a stable token, so the same path always returns the same URL within a session.
async function resolveAudioUrl(storagePath) {
  if (!storagePath) return null;
  if (audioUrlCache.has(storagePath)) return audioUrlCache.get(storagePath);
  const url = await getDownloadURL(storageRef(storage, storagePath));
  audioUrlCache.set(storagePath, url);
  return url;
}

// Pre-buffer the next few tracks' actual *bytes* (not just their URLs) into
// in-memory blobs. This is the promise of "never off network": by the time the
// current song ends, the next one is already fully downloaded, so auto-advance
// plays through a dead zone (subway, elevator, tunnel) with zero fetch.
// Critical on mobile too: when the screen locks and the page backgrounds,
// network fetches are throttled/deferred — a pre-fetched blob sidesteps that.
const PREFETCH_LOOKAHEAD = 3;
const audioBlobCache = new Map(); // storagePath → object URL backed by in-memory bytes
const blobBytes = new Map();      // storagePath → the Blob itself (fed to the MSE stream)
const blobInFlight = new Map();   // storagePath → Promise (dedupe concurrent fetches)

async function prefetchBlob(storagePath) {
  if (!storagePath) return null;
  if (audioBlobCache.has(storagePath)) return audioBlobCache.get(storagePath);
  if (blobInFlight.has(storagePath)) return blobInFlight.get(storagePath);
  const p = (async () => {
    const url = await resolveAudioUrl(storagePath);
    if (!url) return null;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`fetch ${resp.status}`);
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    audioBlobCache.set(storagePath, objUrl);
    blobBytes.set(storagePath, blob);
    diag('prefetch-ok', { path: storagePath.slice(-16), mb: Math.round(blob.size / 1e5) / 10 });
    return objUrl;
  })()
    .catch((err) => {
      console.warn('prefetch blob failed', storagePath, err?.message || err);
      diag('prefetch-fail', { path: storagePath.slice(-16), msg: String(err?.message || err).slice(0, 120) });
      return null;
    })
    .finally(() => blobInFlight.delete(storagePath));
  blobInFlight.set(storagePath, p);
  return p;
}

// Release blobs outside the current look-ahead window so memory stays bounded
// to ~(LOOKAHEAD+1) songs. Never touches the currently-playing track (i === 0).
function evictFarBlobs() {
  const keep = new Set();
  for (let i = 0; i <= PREFETCH_LOOKAHEAD; i++) {
    const t = queue[cursor + i];
    if (t?.storagePath) keep.add(t.storagePath);
  }
  for (const [path, objUrl] of audioBlobCache) {
    if (!keep.has(path)) { URL.revokeObjectURL(objUrl); audioBlobCache.delete(path); blobBytes.delete(path); }
  }
}

function releaseAllBlobs() {
  for (const objUrl of audioBlobCache.values()) URL.revokeObjectURL(objUrl);
  audioBlobCache.clear();
  blobBytes.clear();
}

function prefetchAhead() {
  for (let i = 1; i <= PREFETCH_LOOKAHEAD; i++) {
    const t = queue[cursor + i];
    if (t?.storagePath) prefetchBlob(t.storagePath);
  }
  evictFarBlobs();
}

// ---- continuous stream (Chrome Android) ----
// Chrome Android plays the whole queue through one MediaSource-backed pipeline
// instead of an `audio.src` swap per track (see mse.js for why). Everything
// that reads/writes playback position goes through curTime/curDuration/seekTo,
// which speak track-relative time in both modes.
let mseBroken = false; // a decode/stream error: classic src swaps for the rest of the session
const mseOn = () => MSE_ENABLED && !mseBroken;

// Read a track's bytes in ranges: from the prefetched blob when we have it,
// otherwise straight from Storage with Range requests.
async function openSource(t) {
  const path = t?.storagePath;
  if (!path) return null;
  const blob = blobBytes.get(path);
  if (blob) return { size: blob.size, read: (a, b) => blob.slice(a, b).arrayBuffer() };
  const [url, meta] = await Promise.all([resolveAudioUrl(path), getMetadata(storageRef(storage, path))]);
  let whole = null;
  return {
    size: meta.size,
    async read(a, b) {
      const cached = whole || blobBytes.get(path);
      if (cached) return cached.slice(a, b).arrayBuffer();
      const r = await fetch(url, { headers: { Range: `bytes=${a}-${b - 1}` } });
      if (r.status === 206) return r.arrayBuffer();
      if (!r.ok) throw new Error(`fetch ${r.status}`);
      whole = await r.blob(); // Range ignored: keep the full body and slice it
      return whole.slice(a, b).arrayBuffer();
    },
  };
}

const stream = createStream(audio, {
  open: (idx) => openSource(queue[idx]),
  durationOf: (idx) => queue[idx]?.duration || 0,
  onAdvance: (idx) => onStreamAdvance(idx),
  log: diag,
});

// The playhead crossed into the next track on the shared timeline: same as a
// track change, minus any touch to the media element.
function onStreamAdvance(idx) {
  if (idx === cursor || !queue[idx]) return;
  diag('mse-advance', { idx });
  cursor = idx;
  showTrack(queue[idx]);
  applyTrackGain(queue[idx]);
  updateMediaSession();
  persist();
  prefetchAhead();
}

const curTime = () => (stream.active ? stream.time() : audio.currentTime || 0);
const curDuration = () => (stream.active ? stream.duration() : audio.duration || 0);
function seekTo(t) {
  if (stream.active) stream.seek(t);
  else audio.currentTime = t;
}

// ---- loudness normalization (via the element's own volume) ----
// Even out the level between songs without Web Audio: fold a per-track gain,
// derived from the MusicBrainz-era `loudnessLufs` measured at upload, into
// `audio.volume`. Deliberately NOT a Web Audio graph — routing the element
// through an AudioContext silences cross-origin audio (no CORS) on Firefox and
// can suspend lock-screen playback on iOS. `audio.volume` is capped at 1, so we
// can only bring loud tracks DOWN toward the target (no boosting quiet ones).
const TARGET_LUFS = -14;   // reference level each track is nudged toward
const MAX_ATTEN_DB = 18;   // don't attenuate a very loud track into inaudibility
let trackGain = 1;         // current track's normalization multiplier (0..1)

function lufsToGain(lufs) {
  if (lufs == null || !isFinite(lufs)) return 1;
  // Attenuate-only: element volume can't exceed 1, so clamp the gain to ≤ 1.
  const db = Math.max(-MAX_ATTEN_DB, Math.min(0, TARGET_LUFS - lufs));
  return Math.pow(10, db / 20);
}

// Set the current track's normalization gain from its stored loudness (songs
// without a measurement play at unity — no normalization, never silent).
function applyTrackGain(track) {
  trackGain = lufsToGain(getSong(track?.songId)?.loudnessLufs);
  applyVolume();
}

// ---- Chromecast integration ----
// While a receiver is connected, transport targets the remote device and the
// local element stays paused; the remote's time + end-of-track are mirrored
// back into the bar/fullscreen UI.
let lastRemoteTime = 0;
let lastRemoteDuration = 0;

// Single play/pause entry point so the bar, the overlay, the spacebar and the
// OS media keys all share one path (and the cast branch lives in one place).
function togglePlayPause() {
  if (isCasting()) { castPlayPause(); return; }
  diag('user-toggle', { wasPaused: audio.paused });
  if (audio.paused) { userPaused = false; audio.play().catch(() => {}); }
  else { userPaused = true; audio.pause(); }
}

function updateCastButton(state) {
  const btn = fsEl?.querySelector('#pf-cast');
  if (!btn) return;
  btn.hidden = !state || state === 'unavailable';
  btn.classList.toggle('active', state === 'connected');
}

// Load whatever the player is on onto the receiver, preserving position. The
// receiver fetches the audio itself, so it needs the public download URL.
async function castCurrent(position = 0) {
  const t = queue[cursor];
  if (!t) return;
  let url;
  try { url = await resolveAudioUrl(t.storagePath); } catch (_) { return; }
  if (!url) return;
  const cover = t.coverPath ? await coverUrl(t.coverPath) : null;
  await castTrack({
    url, title: t.title, artist: t.artist,
    album: t.compilationTitle || sourceLabel, coverUrl: cover, currentTime: position,
  });
  setPlayIcon(true);
}

function onCastConnect() {
  const pos = curTime();
  audio.pause(); // silence local; the receiver takes over
  updateCastButton('connected');
  if (cursor >= 0) castCurrent(pos);
}

async function onCastDisconnect() {
  updateCastButton('available');
  const t = queue[cursor];
  if (!t) return;
  // Resume locally where the receiver left off.
  if (mseOn()) {
    try {
      // false: a newer start (the user picked another track) took over.
      if (!(await stream.start(cursor, lastRemoteTime || 0))) return;
      applyTrackGain(t);
      if (!userPaused) audio.play().catch(() => {});
      return;
    } catch (_) { /* classic below */ }
  }
  let url;
  try { url = audioBlobCache.get(t.storagePath) || await resolveAudioUrl(t.storagePath); } catch (_) { return; }
  if (!url) return;
  audio.src = url;
  applyTrackGain(t);
  try { audio.currentTime = lastRemoteTime || 0; } catch (_) { /* ignore */ }
  if (!userPaused) audio.play().catch(() => {});
}

function onCastTime(cur, dur) {
  if (!isCasting()) return;
  lastRemoteTime = cur || 0;
  lastRemoteDuration = dur || 0;
  const d = dur || 0;
  const pos = d ? Math.round((cur / d) * 1000) : 0;
  syncFullscreenTime(pos, cur, d);
}

function fmt(s) {
  if (!isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${r.toString().padStart(2, '0')}`;
}

function shuffleArr(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function initPlayer() {
  if (bar) return;
  initDiag(audio, () => queue[cursor] || null);
  bar = document.createElement('div');
  bar.className = 'player-bar';
  bar.hidden = true;
  // Minimal bar: cover, title, author·compilation, reactions, play/pause and
  // next. Previous, seek, volume, cast and stop live in the expanded view. The
  // whole floating bar is the opener — click it outside transport to expand.
  bar.innerHTML = `
    <div class="pb-left">
      <div class="pb-cover" id="pb-cover"></div>
      <div class="now">
        <div class="t" id="pb-title">—</div>
        <div class="a" id="pb-artist"></div>
      </div>
    </div>
    <div class="pb-right">
      <div class="rx-host" id="pb-react"></div>
      <button class="play-btn pb-play" id="pb-play" data-state="paused" title="Lecture" aria-label="Lecture">${icon('play')}</button>
      <button class="icon-btn icon-btn--strong pb-next" id="pb-next" title="Suivant" aria-label="Suivant">${icon('next')}</button>
    </div>
  `;
  bar.setAttribute('role', 'button');
  bar.setAttribute('tabindex', '0');
  bar.setAttribute('aria-label', 'Développer le lecteur');
  bar.title = 'Développer';
  document.body.appendChild(bar);
  buildFullscreen();

  // Click anywhere on the bar to expand; transport buttons opt out.
  bar.addEventListener('click', openFullscreen);
  bar.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); openFullscreen(); } });
  bar.querySelector('#pb-play').addEventListener('click', (e) => { e.stopPropagation(); togglePlayPause(); });
  bar.querySelector('#pb-next').addEventListener('click', (e) => { e.stopPropagation(); playAt(cursor + 1); });
  audio.addEventListener('timeupdate', () => {
    stream.tick(); // no-op unless streaming: follows the playhead across tracks
    const cur = curTime();
    const d = curDuration();
    const pos = d ? Math.round((cur / d) * 1000) : 0;
    syncFullscreenTime(pos, cur, d);
    updatePositionState();
    persistThrottled();
  });
  audio.addEventListener('play', () => { userPaused = false; setPlayIcon(true); setPlaybackState('playing'); persist(); });
  audio.addEventListener('pause', () => {
    // A track reaching its end fires `pause` right before `ended`. When the
    // queue moves on, that's not a pause: telling the OS "paused" between
    // tracks lets Android drop the page's media priority with the screen off.
    if (audio.ended && cursor + 1 < queue.length) return;
    setPlayIcon(false);
    setPlaybackState('paused');
    persist();
    // A pause we didn't ask for (incoming call, another app grabbing audio
    // focus, notification ducking) — try to pick playback back up.
    resumeIfInterrupted();
  });
  audio.addEventListener('volumechange', syncVolumeUI);
  // Recover from transient buffer stalls (common on mobile radios) without
  // waiting for the user — the queue prefetch usually has data ready.
  audio.addEventListener('stalled', () => { if (!userPaused && !switching) audio.play().catch(() => {}); });
  // Resume once the interruption clears: the app regains focus / visibility
  // when the user returns from a call, or the OS sends a media-key `play`.
  // Coming back to the page earns a fresh auto-resume budget.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { resumeTimes = []; resumeIfInterrupted(); } });
  window.addEventListener('focus', resumeIfInterrupted);
  audio.addEventListener('ended', () => playAt(cursor + 1));
  // Belt and braces for the stream: keep it fed even if timeupdate goes quiet.
  setInterval(() => stream.tick(), 2000);
  // A stream the decoder chokes on: fall back to classic src swaps for good.
  audio.addEventListener('error', () => {
    if (!stream.owns()) return;
    diag('mse-error', { code: audio.error?.code, msg: String(audio.error?.message || '').slice(0, 120) });
    mseBroken = true;
    stream.detach();
    if (cursor >= 0 && !userPaused) playAt(cursor);
  });

  document.addEventListener('keydown', (e) => {
    if (e.code === 'Escape' && fsOpen) { closeFullscreen(); return; }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlayPause();
    }
  });

  initCast({
    onState: updateCastButton,
    onConnect: onCastConnect,
    onDisconnect: onCastDisconnect,
    onTime: onCastTime,
    onPlayPause: (playing) => setPlayIcon(playing),
    onEnded: () => playAt(cursor + 1),
  });
  setupMediaSession();
  syncVolumeUI();
  restoreSession();
}

// ---- volume ----
// `volLevel`/`volMuted` are the source of truth (the UI mirrors them). The
// element's actual volume is the user's level scaled by the current track's
// normalization gain, so loud songs sit at the same level as quiet ones.
function applyVolume() {
  audio.muted = volMuted;
  audio.volume = Math.max(0, Math.min(1, volLevel * trackGain));
}
function volGlyph() {
  if (volMuted || volLevel === 0) return '🔇';
  if (volLevel < 0.34) return '🔈';
  if (volLevel < 0.67) return '🔉';
  return '🔊';
}
function syncVolumeUI() {
  // Volume UI lives only in the expanded view now.
  const el = document.getElementById('pf-vol');
  if (el && document.activeElement !== el) el.value = Math.round(volLevel * 100);
  const mute = document.getElementById('pf-mute');
  if (mute) mute.textContent = volGlyph();
}
function setVolume(pct) {
  volLevel = Math.max(0, Math.min(1, pct / 100));
  if (volLevel > 0 && volMuted) volMuted = false; // dragging up un-mutes
  applyVolume();
  saveVolume();
  syncVolumeUI();
}
function toggleMute() {
  volMuted = !volMuted;
  applyVolume();
  saveVolume();
  syncVolumeUI();
}
function saveVolume() {
  try { localStorage.setItem(VOLUME_KEY, JSON.stringify({ volume: volLevel, muted: volMuted })); } catch (_) { /* ignore */ }
}

// ---- interruption recovery ----
// Resume playback after a pause we didn't initiate (phone call, audio-focus
// steal, radio hiccup). Event-driven only — called from discrete signals
// (the `pause`/`stalled` events, regained focus/visibility, the OS play key),
// never polled — so a genuinely-unresumable state simply waits for the next
// signal instead of spinning. Guarded against the mid-swap `pause()` in playAt.
// If the browser/OS keeps pausing us, stop fighting after a few tries: an
// unbounded pause → play → pause loop drains the battery and achieves nothing.
const RESUME_MAX = 3;
const RESUME_WINDOW_MS = 30000;
let resumeTimes = [];

function resumeIfInterrupted() {
  if (userPaused || switching || cursor < 0 || !audio.src || audio.ended || !audio.paused) return;
  const now = Date.now();
  resumeTimes = resumeTimes.filter((t) => now - t < RESUME_WINDOW_MS);
  if (resumeTimes.length >= RESUME_MAX) {
    diag('auto-resume-giveup', { tries: resumeTimes.length });
    return;
  }
  resumeTimes.push(now);
  diag('auto-resume');
  audio.play().catch((err) => diag('auto-resume-fail', { name: err?.name }));
}

// The bar shows one reaction control, rebuilt when the current track changes.
let rxControl = null;
let rxSongId = null;

function renderReactionControl() {
  const host = bar.querySelector('#pb-react');
  if (!host) return;
  const t = queue[cursor];
  if (!t?.songId) {
    if (rxControl) { rxControl.unsub(); rxControl = null; rxSongId = null; }
    host.innerHTML = '';
    return;
  }
  if (rxControl && rxSongId === t.songId) { rxControl.refresh(); return; }
  if (rxControl) rxControl.unsub();
  host.innerHTML = '';
  rxControl = createReactionControl(t.songId, { compact: true });
  rxSongId = t.songId;
  host.appendChild(rxControl.el);
  ensureCommunityReactionsLoaded().then(() => { if (rxSongId === t.songId) rxControl?.refresh(); });
}

async function applyCover(track) {
  const cover = bar.querySelector('#pb-cover');
  cover.style.backgroundImage = '';
  cover.textContent = '';
  if (!track?.coverPath) {
    cover.classList.add('placeholder');
    cover.textContent = (track?.compilationTitle || track?.title || '?')[0]?.toUpperCase() || '?';
    return;
  }
  cover.classList.remove('placeholder');
  const url = await coverUrl(track.coverPath);
  // Only apply if we're still on the same track.
  if (url && queue[cursor]?.coverPath === track.coverPath) {
    cover.style.backgroundImage = `url(${url})`;
  }
}

// ---- full-screen overlay ----
// An immersive view over the current track, sharing the same `audio`/`queue`
// state as the bar. Screen 1: cover, title, artist, reactions, transport.
// Screen 2: artist detail (origin, Discogs page, bio) + track detail (compilation,
// year, label, track no., length, release link) + duplicate compilations.
// Both screens exist at every width — arrows on desktop, swipe + dots on phones.
let fsEl = null;
let fsOpen = false;
let fsScreen = 0; // 0 = cover, 1 = details
let pfRxControl = null;
let pfRxSongId = null;
let pfMetaSongId = null; // guards async screen-2 render against track changes
let touchStartX = null;

// Update the play/pause button on both the bar and the overlay. `data-state`
// carries the state for styling and tests; the icon and label show the action
// a tap would take (pause while playing).
function setPlayIcon(playing) {
  const state = playing ? 'playing' : 'paused';
  const label = playing ? 'Pause' : 'Lecture';
  for (const btn of [bar?.querySelector('#pb-play'), fsEl?.querySelector('#pf-play')]) {
    if (!btn || btn.dataset.state === state) continue;
    btn.dataset.state = state;
    btn.innerHTML = icon(playing ? 'pause' : 'play');
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

function syncFullscreenTime(pos, cur, dur) {
  if (!fsOpen) return;
  const scrub = fsEl.querySelector('#pf-scrub');
  if (scrub && document.activeElement !== scrub) scrub.value = pos;
  fsEl.querySelector('#pf-cur').textContent = fmt(cur);
  fsEl.querySelector('#pf-tot').textContent = fmt(dur);
}

function buildFullscreen() {
  if (fsEl) return;
  fsEl = document.createElement('div');
  fsEl.className = 'player-full';
  fsEl.hidden = true;
  fsEl.innerHTML = `
    <button class="icon-btn icon-btn--soft pf-min" id="pf-min" title="Réduire" aria-label="Réduire">${icon('chevron-down')}</button>
    <button class="icon-btn icon-btn--lg pf-arrow pf-arrow-prev" id="pf-prev-screen" aria-label="Écran précédent">${icon('chevron-left')}</button>
    <button class="icon-btn icon-btn--lg pf-arrow pf-arrow-next" id="pf-next-screen" aria-label="Écran suivant">${icon('chevron-right')}</button>
    <div class="pf-viewport">
      <div class="pf-track" id="pf-strack">
        <section class="pf-screen pf-screen-1">
          <div class="pf-cover" id="pf-cover"></div>
          <div class="pf-now">
            <div class="pf-title" id="pf-title">—</div>
            <div class="pf-artist" id="pf-artist"></div>
            <div class="pf-source" id="pf-source" hidden></div>
          </div>
          <div class="pf-react rx-host" id="pf-react"></div>
          <div class="pf-controls">
            <button class="icon-btn icon-btn--xl icon-btn--strong" id="pf-prev" title="Précédent" aria-label="Précédent">${icon('prev')}</button>
            <button class="play-btn play-btn--lg" id="pf-play" data-state="paused" title="Lecture" aria-label="Lecture">${icon('play')}</button>
            <button class="icon-btn icon-btn--xl icon-btn--strong" id="pf-next" title="Suivant" aria-label="Suivant">${icon('next')}</button>
          </div>
          <div class="pf-scrubrow">
            <span class="time" id="pf-cur">0:00</span>
            <div class="scrub"><input type="range" id="pf-scrub" min="0" max="1000" value="0" step="1"></div>
            <span class="time" id="pf-tot">0:00</span>
          </div>
          <div class="pf-volrow">
            <button class="icon-btn" id="pf-mute" title="Couper le son" aria-label="Couper le son">🔊</button>
            <input type="range" id="pf-vol" class="vol" min="0" max="100" value="100" step="1" aria-label="Volume">
          </div>
          <div class="pf-actions">
            <button class="icon-btn" id="pf-cast" title="Diffuser (Chromecast)" aria-label="Diffuser" hidden>📺</button>
            <button class="btn-ghost" id="pf-stop">Arrêter</button>
          </div>
        </section>
        <section class="pf-screen pf-screen-2">
          <div class="pf-meta" id="pf-meta"></div>
        </section>
        <section class="pf-screen pf-screen-3">
          <div class="pf-desc" id="pf-desc"></div>
        </section>
      </div>
    </div>
    <div class="pf-dots">
      <button class="pf-dot" data-screen="0" aria-label="Écran 1"></button>
      <button class="pf-dot" data-screen="1" aria-label="Écran 2"></button>
      <button class="pf-dot" data-screen="2" aria-label="Description de la compilation" hidden></button>
    </div>
  `;
  document.body.appendChild(fsEl);

  fsEl.querySelector('#pf-min').addEventListener('click', closeFullscreen);
  fsEl.querySelector('#pf-prev-screen').addEventListener('click', () => goScreen(fsScreen - 1));
  fsEl.querySelector('#pf-next-screen').addEventListener('click', () => goScreen(fsScreen + 1));
  fsEl.querySelectorAll('.pf-dot').forEach((d) => d.addEventListener('click', () => goScreen(Number(d.dataset.screen))));

  fsEl.querySelector('#pf-play').addEventListener('click', togglePlayPause);
  fsEl.querySelector('#pf-prev').addEventListener('click', () => playAt(cursor - 1));
  fsEl.querySelector('#pf-next').addEventListener('click', () => playAt(cursor + 1));
  const pfScrub = fsEl.querySelector('#pf-scrub');
  pfScrub.addEventListener('input', () => {
    if (isCasting()) { if (lastRemoteDuration) castSeek((pfScrub.value / 1000) * lastRemoteDuration); return; }
    const d = curDuration();
    if (d) seekTo((pfScrub.value / 1000) * d);
  });
  fsEl.querySelector('#pf-vol').addEventListener('input', (e) => setVolume(Number(e.target.value)));
  fsEl.querySelector('#pf-mute').addEventListener('click', toggleMute);
  fsEl.querySelector('#pf-cast').addEventListener('click', () => requestCastSession().catch(() => {}));
  fsEl.querySelector('#pf-stop').addEventListener('click', () => { closeFullscreen(); stop(); });
  // Cover tap → jump to the compilation (and close), mirroring the bar cover.
  fsEl.querySelector('#pf-cover').addEventListener('click', () => {
    const t = queue[cursor];
    if (t?.compilationId) { closeFullscreen(); navigate(`/c/${t.compilationId}`); }
  });

  // Horizontal swipe between screens.
  const vp = fsEl.querySelector('.pf-viewport');
  vp.addEventListener('touchstart', (e) => { touchStartX = e.touches[0].clientX; }, { passive: true });
  vp.addEventListener('touchend', (e) => {
    if (touchStartX == null) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    touchStartX = null;
    if (Math.abs(dx) < 50) return;
    goScreen(fsScreen + (dx < 0 ? 1 : -1));
  }, { passive: true });

  // Re-clamp if the viewport crosses the desktop breakpoint while open
  // (e.g. left on screen 2 on a phone, then the window is widened).
  window.addEventListener('resize', () => { if (fsOpen) goScreen(fsScreen); });
}

// Cover/transport + detail screens everywhere. On phones, a third screen shows
// the compilation description (on desktop it sits at the bottom of /c/:id).
const mobileMq = window.matchMedia('(max-width: 720px)');
let pfHasDesc = false;
function maxScreen() {
  return pfHasDesc && mobileMq.matches ? 2 : 1;
}

function goScreen(i) {
  const max = maxScreen();
  fsScreen = Math.max(0, Math.min(max, i));
  fsEl.querySelector('#pf-strack').style.transform = `translateX(-${(fsScreen * 100) / 3}%)`;
  fsEl.querySelector('#pf-prev-screen').hidden = fsScreen === 0;
  fsEl.querySelector('#pf-next-screen').hidden = fsScreen === max;
  fsEl.querySelectorAll('.pf-dot').forEach((d, idx) => {
    d.classList.toggle('active', idx === fsScreen);
    d.hidden = idx > max;
  });
}

function openFullscreen() {
  if (cursor < 0) return;
  fsEl.hidden = false;
  fsOpen = true;
  document.body.classList.add('pf-open');
  goScreen(0);
  updateFullscreen();
  syncFullscreenTime(
    audio.duration ? Math.round((audio.currentTime / audio.duration) * 1000) : 0,
    audio.currentTime || 0,
    audio.duration || 0,
  );
  setPlayIcon(!audio.paused);
  syncVolumeUI();
}

function closeFullscreen() {
  if (!fsOpen) return;
  fsOpen = false;
  if (fsEl) fsEl.hidden = true;
  document.body.classList.remove('pf-open');
  if (pfRxControl) { pfRxControl.unsub(); pfRxControl = null; pfRxSongId = null; }
}

// Repaint the overlay for the current track. No-op while closed.
async function updateFullscreen() {
  if (!fsOpen || !fsEl) return;
  const t = queue[cursor];
  if (!t) { closeFullscreen(); return; }

  fsEl.querySelector('#pf-title').textContent = t.title || 'Sans titre';
  fsEl.querySelector('#pf-artist').textContent = t.artist || '';
  // Where this queue came from (a filter selection, a country, shuffle, …).
  const srcEl = fsEl.querySelector('#pf-source');
  srcEl.textContent = sourceLabel || '';
  srcEl.hidden = !sourceLabel;

  // Cover (guarded against a track change mid-resolve).
  const cover = fsEl.querySelector('#pf-cover');
  cover.style.backgroundImage = '';
  cover.textContent = '';
  if (!t.coverPath) {
    cover.classList.add('placeholder');
    cover.textContent = (t.compilationTitle || t.title || '?')[0]?.toUpperCase() || '?';
  } else {
    cover.classList.remove('placeholder');
    const url = await coverUrl(t.coverPath);
    if (url && queue[cursor]?.coverPath === t.coverPath) cover.style.backgroundImage = `url(${url})`;
  }

  // Reaction control (own instance, full size), rebuilt only when song changes.
  const host = fsEl.querySelector('#pf-react');
  if (!(pfRxControl && pfRxSongId === t.songId)) {
    if (pfRxControl) pfRxControl.unsub();
    host.innerHTML = '';
    pfRxControl = createReactionControl(t.songId, { compact: false });
    pfRxSongId = t.songId;
    host.appendChild(pfRxControl.el);
    ensureCommunityReactionsLoaded().then(() => { if (pfRxSongId === t.songId) pfRxControl?.refresh(); });
  } else {
    pfRxControl.refresh();
  }

  // Screen 3 (phones): the compilation description.
  const descHTML = sanitizeRichText(getCompilation(t.compilationId)?.description);
  pfHasDesc = !!descHTML;
  fsEl.querySelector('#pf-desc').innerHTML = descHTML
    ? `<h2 class="pf-desc-title">${escapeHTML(t.compilationTitle || getCompilation(t.compilationId)?.title || '')}</h2><div class="comp-description rich">${descHTML}</div>`
    : '';
  goScreen(fsScreen);

  // Screen 2: the full artist/track detail panel — looked up from the catalog by
  // songId (the queue track may lack enrichment when built outside compilation view).
  const meta = fsEl.querySelector('#pf-meta');
  pfMetaSongId = t.songId;
  meta.innerHTML = '<div class="pf-meta-empty">…</div>';
  await ensureSongsLoaded();
  if (pfMetaSongId !== t.songId || !fsOpen) return;
  const detail = artistDetailHTML(getSong(t.songId), { compilationId: t.compilationId });
  meta.innerHTML = detail || '<div class="pf-meta-empty">Aucune information supplémentaire pour ce morceau.</div>';
  paintDoublonCovers(meta);
}

export function playQueue(tracks, opts = {}) {
  const { startIndex = 0, shuffle = false, sourceLabel: label = '' } = opts;
  if (!tracks?.length) return;
  queue = shuffle ? shuffleArr(tracks) : tracks.slice();
  sourceLabel = label;
  cursor = -1;
  stream.reset(); // its segments index the old queue
  playAt(Math.min(Math.max(0, startIndex), queue.length - 1));
}

// Paint the bar, overlay, list highlight and reactions for the current track.
function showTrack(t) {
  bar.hidden = false;
  document.body.classList.add('has-player');
  bar.querySelector('#pb-title').textContent = t.title || 'Sans titre';
  bar.querySelector('#pb-artist').textContent = [t.artist, t.compilationTitle].filter(Boolean).join(' · ');
  applyCover(t);
  renderReactionControl();
  updateFullscreen();
  queue.forEach((q, i) => q.li?.classList.toggle('playing', i === cursor));
}

// The binary is missing/unreadable — skip to the next track rather than leaving
// the player stuck. If the WHOLE queue is unavailable, stop trying but keep the
// bar on this track (don't tear the player down).
function skipUnavailable(idx, t, err) {
  console.warn('Morceau indisponible, passage au suivant :', t.title, err?.code || err);
  diag('track-unavailable', { code: err?.code || String(err).slice(0, 120) });
  skippedInARow += 1;
  if (skippedInARow >= queue.length) { skippedInARow = 0; switching = false; return undefined; }
  // Wrap with modulo so skipping never runs off the end into stop().
  return playAt((idx + 1) % queue.length);
}

async function playLocal() {
  try {
    await audio.play();
  } catch (err) {
    // Expected, non-fatal: NotAllowedError (autoplay blocked, stay paused) and
    // AbortError (this play() was superseded by a quick pause()/next track).
    if (err?.name !== 'NotAllowedError' && err?.name !== 'AbortError') console.error('playback failed', err);
    diag('play-rejected', { name: err?.name, msg: String(err?.message || '').slice(0, 120) });
  } finally {
    switching = false;
  }
}

export async function playAt(idx) {
  diag('playAt', { idx, of: queue.length, cached: audioBlobCache.has(queue[idx]?.storagePath) });
  if (idx < 0 || idx >= queue.length) { stop(); return; }
  switching = true; // suppress auto-resume while we swap the outgoing track out
  cursor = idx;
  const t = queue[cursor];
  const casting = isCasting();
  const streaming = !casting && mseOn();
  // Stop the outgoing track now. Otherwise it keeps playing audibly while we
  // resolve the next track's URL — and if that resolve/fetch fails, the player
  // would appear to "switch" in the UI while still playing the old audio.
  // (The stream drops the old audio itself and must keep its pipeline running.)
  if (!streaming && !audio.ended) audio.pause();
  showTrack(t);

  if (streaming) {
    let res;
    try { res = stream.jumpTo(idx) || await stream.start(idx, 0); } catch (err) { res = err; }
    if (res === false) return; // superseded by a newer playAt
    if (res === true) {
      skippedInARow = 0;
      applyTrackGain(t);
      await playLocal();
      updateMediaSession();
      persist();
      prefetchAhead();
      return;
    }
    if (res?.name !== 'NotMp3Error') return skipUnavailable(idx, t, res);
    diag('mse-not-mp3'); // this one goes through a classic src swap
  }

  let url;
  try {
    // Casting: the receiver fetches the audio itself, so it needs the public
    // download URL (a blob: URL is local-only). Otherwise prefer the pre-buffered
    // blob (instant start, works with no network) and fall back to streaming.
    url = casting
      ? await resolveAudioUrl(t.storagePath)
      : (audioBlobCache.get(t.storagePath) || await resolveAudioUrl(t.storagePath));
  } catch (err) {
    return skipUnavailable(idx, t, err);
  }
  skippedInARow = 0;

  if (casting) {
    // Hand off to the receiver; keep the local element silent.
    const cover = t.coverPath ? await coverUrl(t.coverPath) : null;
    await castTrack({
      url, title: t.title, artist: t.artist,
      album: t.compilationTitle || sourceLabel, coverUrl: cover, currentTime: 0,
    });
    setPlayIcon(true);
    setPlaybackState('playing');
    switching = false;
  } else {
    audio.src = url;
    applyTrackGain(t); // even out this track's level against the rest
    await playLocal();
  }
  updateMediaSession();
  persist();
  prefetchAhead();
}

export function stop() {
  diag('stop');
  switching = false;
  userPaused = false;
  audio.pause();
  stream.detach();
  audio.removeAttribute('src');
  releaseAllBlobs();
  closeFullscreen();
  if (bar) bar.hidden = true;
  document.body.classList.remove('has-player');
  queue.forEach((q) => q.li?.classList.remove('playing'));
  cursor = -1;
  sessionStorage.removeItem(SESSION_KEY);
}

export function getCurrentTrack() {
  return queue[cursor] || null;
}

// ---- sessionStorage persistence ----
let persistTimer = null;
function persistThrottled() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => { persistTimer = null; persist(); }, 1500);
}
function persist() {
  if (cursor < 0 || !queue[cursor]) return;
  // eslint-disable-next-line no-unused-vars
  const strip = ({ li, ...rest }) => rest;
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({
    track: strip(queue[cursor]),
    queue: queue.map(strip),
    cursor,
    sourceLabel,
    position: curTime(),
    paused: audio.paused,
  }));
}
async function restoreSession() {
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch (_) { saved = null; }
  if (!saved?.track?.storagePath) return;
  queue = saved.queue?.length ? saved.queue : [saved.track];
  cursor = saved.cursor ?? 0;
  sourceLabel = saved.sourceLabel || '';
  bar.hidden = false;
  document.body.classList.add('has-player');
  bar.querySelector('#pb-title').textContent = saved.track.title || 'Sans titre';
  bar.querySelector('#pb-artist').textContent = [saved.track.artist, saved.track.compilationTitle].filter(Boolean).join(' · ');
  applyCover(saved.track);
  renderReactionControl();
  updateFullscreen();
  try {
    let streamed = false;
    if (mseOn()) {
      try {
        // false: the user already started something else — leave it alone.
        if (!(await stream.start(cursor, saved.position || 0))) return;
        streamed = true;
      } catch (_) { /* classic below */ }
    }
    if (!streamed) {
      audio.src = await resolveAudioUrl(saved.track.storagePath);
      audio.currentTime = saved.position || 0;
    }
    applyTrackGain(saved.track);
    // Restore paused regardless of how the session was left: browsers block
    // autoplay without a user gesture, so attempting play() here just logs an
    // autoplay-policy warning and stays paused anyway. Let the user resume.
    userPaused = true;
    setPlayIcon(false);
    updateMediaSession();
  } catch (err) {
    /* ignore — session is best-effort */
  }
}

// ---- MediaSession (OS-level media keys) ----
function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const set = (action, handler) => {
    // Not every browser supports every action; unsupported ones throw.
    try { navigator.mediaSession.setActionHandler(action, handler); } catch (_) { /* unsupported */ }
  };
  // `play` doubles as the resume signal after a call: clearing userPaused lets
  // the auto-resume paths take over again.
  set('play', () => { diag('ms:play'); userPaused = false; audio.play().catch(() => {}); });
  set('pause', () => { diag('ms:pause'); userPaused = true; audio.pause(); });
  set('previoustrack', () => { diag('ms:prev'); playAt(cursor - 1); });
  set('nexttrack', () => { diag('ms:next'); playAt(cursor + 1); });
  set('stop', () => { diag('ms:stop'); stop(); });
  set('seekto', (d) => { if (d.seekTime != null && isFinite(d.seekTime)) seekTo(d.seekTime); });
}
function setPlaybackState(state) {
  if (!('mediaSession' in navigator)) return;
  try { navigator.mediaSession.playbackState = state; } catch (_) { /* ignore */ }
}
// Keep the OS lock-screen scrubber in sync (and the session marked "live" so
// it survives an interruption and can be resumed from the lock screen).
function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const d = curDuration();
  if (!isFinite(d) || d <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: d,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(curTime(), d),
    });
  } catch (_) { /* ignore out-of-range during seeks */ }
}
async function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const t = queue[cursor];
  if (!t) return;
  const meta = {
    title: t.title || 'Sans titre',
    artist: t.artist || '',
    album: t.compilationTitle || '',
  };
  if (t.coverPath) {
    const url = await coverUrl(t.coverPath);
    if (url) meta.artwork = [{ src: url, sizes: '512x512', type: 'image/jpeg' }];
  }
  navigator.mediaSession.metadata = new window.MediaMetadata(meta);
}
