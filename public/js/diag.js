// Playback diagnostics: a rolling journal of what the player and the page went
// through (audio element events, page lifecycle, network, track swaps), kept in
// localStorage so it survives the tab being frozen or discarded by the OS. A
// user who hits a glitch sends it from the profile menu ("Signaler un
// problème"); it lands in /diagReports for an admin to read.
//
// Built for the "Android, screen off, music stops a second into the next track"
// class of bug: the gaps between heartbeat entries tell a frozen page apart from
// a paused element.

import {
  addDoc,
  collection,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-firestore.js';
import { auth, db } from './firebase-init.js';

const KEY = 'compilator.diag.v1';
const MAX_ENTRIES = 800;
const FLUSH_MS = 2000;
const HEARTBEAT_MS = 30000;
// Screen off is where Android cuts happen: sample densely enough to pin them.
const HIDDEN_HEARTBEAT_MS = 2000;

let entries = load();
let flushTimer = null;
let audioEl = null;
let trackFn = () => null;

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch (_) {
    return [];
  }
}

function flush() {
  flushTimer = null;
  try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch (_) { /* quota — keep in memory */ }
}

// Writes are batched, except when the page is about to be hidden/frozen: then
// nothing scheduled is guaranteed to run, so persist right away.
function scheduleFlush(now) {
  if (now) { if (flushTimer) clearTimeout(flushTimer); flush(); return; }
  if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
}

function audioState() {
  const a = audioEl;
  if (!a) return null;
  const src = a.currentSrc || a.src || '';
  let buffered = null;
  try {
    for (let i = 0; i < a.buffered.length; i++) {
      if (a.buffered.start(i) <= a.currentTime && a.currentTime <= a.buffered.end(i)) {
        buffered = Math.round(a.buffered.end(i) - a.currentTime);
      }
    }
  } catch (_) { /* ignore */ }
  return {
    t: Math.round(a.currentTime * 10) / 10,
    d: Number.isFinite(a.duration) ? Math.round(a.duration) : null,
    paused: a.paused,
    rs: a.readyState,
    ns: a.networkState,
    src: !src ? 'none' : src.startsWith('blob:') ? 'blob' : 'net',
    buf: buffered,
    err: a.error ? a.error.code : undefined,
  };
}

/** Append one event to the journal. `data` is any small JSON-able detail. */
// Flood guard: a runaway loop (e.g. pause → auto-resume → pause…) must not
// evict the history that explains it. Past FLOOD_MAX events of one kind within
// FLOOD_WINDOW_MS, only count them; the count is logged as `suppressed`.
const FLOOD_WINDOW_MS = 10000;
const FLOOD_MAX = 20;
const flood = new Map(); // event → { start, n, dropped }

function flushSuppressed(event, f) {
  if (!f.dropped) return;
  push({ ts: Date.now(), ev: 'suppressed', vis: document.visibilityState, data: { ev: event, n: f.dropped } });
  f.dropped = 0;
}

function push(entry) {
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
}

export function diag(event, data) {
  const now = Date.now();
  let f = flood.get(event);
  if (!f || now - f.start > FLOOD_WINDOW_MS) {
    if (f) flushSuppressed(event, f);
    f = { start: now, n: 0, dropped: 0 };
    flood.set(event, f);
  }
  if (++f.n > FLOOD_MAX) { f.dropped += 1; return; }
  const conn = navigator.connection;
  const tr = trackFn();
  const entry = {
    ts: Date.now(),
    ev: event,
    vis: document.visibilityState,
    online: navigator.onLine,
    net: conn?.effectiveType,
    track: tr ? `${tr.artist || '?'} — ${tr.title || '?'}`.slice(0, 80) : undefined,
    a: audioState(),
  };
  if (data !== undefined) entry.data = data;
  push(entry);
  scheduleFlush(event === 'visibility' || event === 'pagehide' || event === 'freeze');
}

const AUDIO_EVENTS = [
  'loadstart', 'loadedmetadata', 'canplay', 'play', 'playing', 'pause',
  'waiting', 'stalled', 'suspend', 'ended', 'error', 'emptied', 'abort',
];

/**
 * Start journaling. `audio` is the player's element; `getTrack` returns the
 * current track ({title, artist}) or null. Idempotent per element.
 */
export function initDiag(audio, getTrack) {
  if (audioEl) return;
  audioEl = audio;
  trackFn = getTrack || trackFn;
  AUDIO_EVENTS.forEach((ev) => audio.addEventListener(ev, () => diag(`a:${ev}`)));
  document.addEventListener('visibilitychange', () => diag('visibility'));
  document.addEventListener('freeze', () => diag('freeze'));
  document.addEventListener('resume', () => diag('resume'));
  window.addEventListener('pagehide', (e) => diag('pagehide', { persisted: e.persisted }));
  window.addEventListener('pageshow', (e) => diag('pageshow', { persisted: e.persisted }));
  window.addEventListener('online', () => diag('online'));
  window.addEventListener('offline', () => diag('offline'));
  window.addEventListener('error', (e) => diag('js-error', { msg: String(e.message).slice(0, 200) }));
  window.addEventListener('unhandledrejection', (e) => {
    diag('js-rejection', { msg: String(e.reason?.message || e.reason).slice(0, 200) });
  });
  navigator.connection?.addEventListener?.('change', () => diag('net-change'));
  // Heartbeat while playing: a gap much longer than the interval means the
  // page's JS was frozen, not just the audio.
  let lastTick = 0;
  setInterval(() => {
    if (!audio.src || audio.paused) return;
    const every = document.hidden ? HIDDEN_HEARTBEAT_MS : HEARTBEAT_MS;
    if (Date.now() - lastTick < every - 100) return;
    lastTick = Date.now();
    diag('tick');
  }, HIDDEN_HEARTBEAT_MS);
  diag('boot', { ua: navigator.userAgent, wasDiscarded: document.wasDiscarded });
}

// The UA string is frozen ("Android 10; K"), so ask Chromium's client hints for
// the real model and OS version. Absent on Safari/Firefox → null.
async function deviceInfo() {
  try {
    const d = navigator.userAgentData;
    if (!d?.getHighEntropyValues) return null;
    const v = await d.getHighEntropyValues(['model', 'platformVersion', 'fullVersionList']);
    const browser = (v.fullVersionList || []).find((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand))
      || v.fullVersionList?.[0];
    return {
      platform: v.platform || null,
      platformVersion: v.platformVersion || null,
      model: v.model || null,
      mobile: !!v.mobile,
      browser: browser ? `${browser.brand} ${browser.version}` : null,
    };
  } catch (_) {
    return null;
  }
}

function buildInfo() {
  const meta = (n) => document.querySelector(`meta[name="${n}"]`)?.content;
  return { commit: meta('build-commit'), time: meta('build-time') };
}

/** Send the journal to /diagReports. Returns the new doc id. */
export async function sendDiagReport(note) {
  for (const [event, f] of flood) flushSuppressed(event, f);
  flush();
  const user = auth.currentUser;
  if (!user?.email) throw new Error('Non connecté.');
  const ref = await addDoc(collection(db, 'diagReports'), {
    uid: user.uid,
    email: user.email.toLowerCase(),
    note: String(note || '').slice(0, 2000),
    ua: navigator.userAgent,
    device: await deviceInfo(),
    build: buildInfo(),
    playerPref: localStorage.getItem('compilator.mse') || 'auto',
    standalone: window.matchMedia('(display-mode: standalone)').matches,
    createdAt: serverTimestamp(),
    // JSON round-trip drops `undefined` fields, which Firestore rejects.
    entries: JSON.parse(JSON.stringify(entries)),
  });
  diag('report-sent', { id: ref.id });
  return ref.id;
}

/** Open the "Signaler un problème" dialog. */
export function openDiagDialog() {
  let dlg = document.getElementById('diagDialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'diagDialog';
    dlg.className = 'diag-dialog';
    dlg.innerHTML = `
      <form method="dialog" class="diag-form">
        <h2 class="diag-title">Signaler un problème</h2>
        <p class="diag-help">Le journal de lecture des dernières heures sera envoyé à Nicolas,
          avec ce que tu décris ici (facultatif).</p>
        <textarea id="diagNote" rows="4" maxlength="2000"
          placeholder="Que s'est-il passé ? Vers quelle heure ?"></textarea>
        <p class="diag-status" id="diagStatus" role="status"></p>
        <div class="diag-actions">
          <button type="button" class="btn-ghost" id="diagCancel">Annuler</button>
          <button type="button" class="btn-accent" id="diagSend">Envoyer</button>
        </div>
      </form>`;
    document.body.appendChild(dlg);
    const status = dlg.querySelector('#diagStatus');
    const send = dlg.querySelector('#diagSend');
    dlg.querySelector('#diagCancel').addEventListener('click', () => dlg.close());
    send.addEventListener('click', async () => {
      send.disabled = true;
      status.textContent = 'Envoi…';
      try {
        await sendDiagReport(dlg.querySelector('#diagNote').value);
        status.textContent = 'Merci, rapport envoyé !';
        setTimeout(() => dlg.close(), 1200);
      } catch (err) {
        status.textContent = `Échec de l'envoi : ${err?.message || err}`;
      } finally {
        send.disabled = false;
      }
    });
  }
  dlg.querySelector('#diagNote').value = '';
  dlg.querySelector('#diagStatus').textContent = '';
  dlg.showModal();
}
