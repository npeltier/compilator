import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentWritten, onDocumentCreated } from 'firebase-functions/v2/firestore';
import admin from 'firebase-admin';

import { isAdminEmail, requireAllowlistedCaller } from './auth.js';
import {
  deleteCompilationFully,
  processSongFromStaging,
  recomputeDurationsFromStore,
  recomputeLoudnessFromStore,
  replaceSongFromStaging,
  uploadCoverFromStaging,
} from './processing.js';
import { recomputeDoublonsForCompilation } from './doublons.js';
import { enrichSong, isEnrichable, resolveToken } from './discogs.js';
import { resolveArtistGeo, geoSongFields, withoutManualFields } from './geo.js';
import { FieldValue } from 'firebase-admin/firestore';

if (admin.apps.length === 0) {
  admin.initializeApp();
}

async function loadCompilationOrThrow(compilationId) {
  const snap = await admin.firestore().collection('compilations').doc(compilationId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Compilation not found.');
  return snap.data();
}

async function requireAuthorOrAdmin(comp, email) {
  if (comp.author !== email && !(await isAdminEmail(email))) {
    throw new HttpsError('permission-denied', 'You are not the author of this compilation.');
  }
}

/**
 * processSong({ tempPath, compilationId, order })
 *
 * The client uploads an MP3 directly to /uploads/{uid}/<uuid>.mp3 via the Firebase
 * Storage JS SDK (bypassing Function HTTP body limits), then calls this to dedupe
 * the binary and create the song row in the compilation.
 */
export const processSong = onCall({ memory: '512MiB', timeoutSeconds: 120 }, async (req) => {
  const { uid, email } = await requireAllowlistedCaller(req.auth);
  const { tempPath, compilationId, order } = req.data || {};
  if (!tempPath || !compilationId || order == null) {
    throw new HttpsError('invalid-argument', 'tempPath, compilationId, and order are required.');
  }
  if (!tempPath.startsWith(`uploads/${uid}/`)) {
    throw new HttpsError('permission-denied', 'tempPath must be in your /uploads/<uid>/ folder.');
  }
  const comp = await loadCompilationOrThrow(compilationId);
  await requireAuthorOrAdmin(comp, email);
  try {
    return await processSongFromStaging({ tempPath, compilationId, order });
  } catch (err) {
    console.error('processSong error', err);
    throw new HttpsError('internal', err.message || 'Failed to process song.');
  }
});

/**
 * uploadCover({ tempPath, compilationId, ext })
 *
 * Move a staged cover image (uploaded to /uploads/{uid}/cover-...) into /covers/{compId}.{ext}.
 */
export const uploadCover = onCall({ memory: '256MiB', timeoutSeconds: 60 }, async (req) => {
  const { uid, email } = await requireAllowlistedCaller(req.auth);
  const { tempPath, compilationId, ext } = req.data || {};
  if (!tempPath || !compilationId || !ext) {
    throw new HttpsError('invalid-argument', 'tempPath, compilationId, ext are required.');
  }
  if (!tempPath.startsWith(`uploads/${uid}/`)) {
    throw new HttpsError('permission-denied', 'tempPath must be in your /uploads/<uid>/ folder.');
  }
  const comp = await loadCompilationOrThrow(compilationId);
  await requireAuthorOrAdmin(comp, email);
  try {
    return await uploadCoverFromStaging({ tempPath, compilationId, ext });
  } catch (err) {
    console.error('uploadCover error', err);
    throw new HttpsError('internal', err.message || 'Failed to upload cover.');
  }
});

/**
 * replaceSong({ tempPath, compilationId, songId })
 *
 * Swap a song's audio binary in place. Used by the compilation edit mode's 🔄
 * button. The compilation's author OR an admin may call this; the new file
 * goes through the same dedup pipeline as processSong. Title/artist on the
 * song doc are preserved; only hash/storagePath/duration update.
 */
export const replaceSong = onCall({ memory: '512MiB', timeoutSeconds: 120 }, async (req) => {
  const { uid, email } = await requireAllowlistedCaller(req.auth);
  const { tempPath, compilationId, songId } = req.data || {};
  if (!tempPath || !compilationId || !songId) {
    throw new HttpsError('invalid-argument', 'tempPath, compilationId, and songId are required.');
  }
  if (!tempPath.startsWith(`uploads/${uid}/`)) {
    throw new HttpsError('permission-denied', 'tempPath must be in your /uploads/<uid>/ folder.');
  }
  const comp = await loadCompilationOrThrow(compilationId);
  await requireAuthorOrAdmin(comp, email);
  try {
    return await replaceSongFromStaging({ tempPath, compilationId, songId, callerEmail: email });
  } catch (err) {
    console.error('replaceSong error', err);
    throw new HttpsError('internal', err.message || 'Failed to replace song.');
  }
});

/**
 * recomputeDurations({ compilationId, force? })
 *
 * Re-probe the stored binaries to fix song durations an older parser got wrong,
 * and refresh the compilation's totalDuration. Cheap after the first pass — each
 * song is only re-downloaded until its `durationVerified` flag is set. Called by
 * the edit view on save; author or admin only.
 */
export const recomputeDurations = onCall({ memory: '1GiB', timeoutSeconds: 300 }, async (req) => {
  const { email } = await requireAllowlistedCaller(req.auth);
  const { compilationId, force } = req.data || {};
  if (!compilationId) {
    throw new HttpsError('invalid-argument', 'compilationId is required.');
  }
  const comp = await loadCompilationOrThrow(compilationId);
  await requireAuthorOrAdmin(comp, email);
  try {
    return await recomputeDurationsFromStore({ compilationId, force: !!force });
  } catch (err) {
    console.error('recomputeDurations error', err);
    throw new HttpsError('internal', err.message || 'Failed to recompute durations.');
  }
});

/**
 * recomputeLoudness({ compilationId, force? })
 *
 * Measure integrated loudness (LUFS) for a compilation's songs so the client can
 * normalize playback gain across tracks. Cheap after the first pass — each song
 * is only re-downloaded until its `loudnessV` matches. Author or admin only.
 */
export const recomputeLoudness = onCall({ memory: '1GiB', timeoutSeconds: 300 }, async (req) => {
  const { email } = await requireAllowlistedCaller(req.auth);
  const { compilationId, force } = req.data || {};
  if (!compilationId) {
    throw new HttpsError('invalid-argument', 'compilationId is required.');
  }
  const comp = await loadCompilationOrThrow(compilationId);
  await requireAuthorOrAdmin(comp, email);
  try {
    return await recomputeLoudnessFromStore({ compilationId, force: !!force });
  } catch (err) {
    console.error('recomputeLoudness error', err);
    throw new HttpsError('internal', err.message || 'Failed to recompute loudness.');
  }
});

/**
 * recomputeDoublons({ compilationId })
 *
 * Recompute the duplicate chips for every song of a compilation in one pass.
 *
 * processSong already does this per song, but an album is uploaded with several
 * songs in flight at once and each of those recomputes reads its own snapshot of
 * the song collection — one that may not yet contain its siblings — so tracks
 * that are doublons of each other can end up with partial chips. The upload and
 * edit views call this once after their batch settles to converge the result.
 * Author or admin only.
 */
export const recomputeDoublons = onCall({ memory: '512MiB', timeoutSeconds: 300 }, async (req) => {
  const { email } = await requireAllowlistedCaller(req.auth);
  const { compilationId } = req.data || {};
  if (!compilationId) {
    throw new HttpsError('invalid-argument', 'compilationId is required.');
  }
  const comp = await loadCompilationOrThrow(compilationId);
  await requireAuthorOrAdmin(comp, email);
  try {
    const updated = await recomputeDoublonsForCompilation(admin.firestore(), compilationId);
    return { updated };
  } catch (err) {
    console.error('recomputeDoublons error', err);
    throw new HttpsError('internal', err.message || 'Failed to recompute doublons.');
  }
});

/**
 * deleteCompilation({ compilationId })
 *
 * Atomically delete a compilation, its songs subcollection, its cover, and
 * any /store/ binaries that no other compilation references afterwards.
 */
export const deleteCompilation = onCall({ memory: '512MiB', timeoutSeconds: 300 }, async (req) => {
  const { email } = await requireAllowlistedCaller(req.auth);
  const { compilationId } = req.data || {};
  if (!compilationId) {
    throw new HttpsError('invalid-argument', 'compilationId is required.');
  }
  const comp = await loadCompilationOrThrow(compilationId);
  await requireAuthorOrAdmin(comp, email);
  try {
    return await deleteCompilationFully({ compilationId, callerEmail: email });
  } catch (err) {
    console.error('deleteCompilation error', err);
    throw new HttpsError('internal', err.message || 'Failed to delete compilation.');
  }
});

/**
 * Core "add someone to the allowlist" logic, shared by upsertUser (admin adds a
 * member by hand) and approveAccessRequest (admin approves a pending request).
 *
 * Writes /allowlist/{key}, optionally seeds /users/{key} with a displayName, and
 * — if the email has no Firebase Auth account yet — creates one with a random
 * temporary password so the person can sign in via the password-reset flow.
 * Returns whether a new Auth account was created.
 */
async function addToAllowlist({ key, displayName, addedBy }) {
  const db = admin.firestore();
  await db.collection('allowlist').doc(key).set({
    email: key,
    addedBy,
    addedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  if (displayName) {
    await db.collection('users').doc(key).set({
      displayName,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  }

  const auth = admin.auth();
  let authCreated = false;
  try {
    await auth.getUserByEmail(key);
  } catch (err) {
    if (err.code !== 'auth/user-not-found') throw err;
    const tempPassword = `tmp-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    await auth.createUser({
      email: key,
      password: tempPassword,
      emailVerified: false,
      ...(displayName ? { displayName } : {}),
    });
    authCreated = true;
  }
  return authCreated;
}

/**
 * upsertUser({ email, displayName? })
 *
 * Admin-only. Creates /allowlist/{email}, optionally seeds /users/{email}
 * with a displayName, and — if the email has no Firebase Auth account yet —
 * creates one with a random temporary password and sends a password-reset
 * email so the new member can set their own password.
 *
 * Returns { email, displayName, authCreated, resetLink? }. `resetLink` is only
 * populated when running against the Auth emulator (no real email is sent in
 * the emulator), so dev/test callers can surface it instead.
 */
export const upsertUser = onCall({ memory: '256MiB', timeoutSeconds: 30 }, async (req) => {
  const { email: callerEmail } = await requireAllowlistedCaller(req.auth);
  if (!(await isAdminEmail(callerEmail))) {
    throw new HttpsError('permission-denied', 'Admin only.');
  }
  const { email, displayName } = req.data || {};
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    throw new HttpsError('invalid-argument', 'A valid email is required.');
  }
  const key = email.toLowerCase().trim();
  const trimmed = (displayName || '').trim();

  const authCreated = await addToAllowlist({ key, displayName: trimmed, addedBy: callerEmail });

  return { email: key, displayName: trimmed || null, authCreated };
});

/**
 * requestAccess()
 *
 * Called by the login flow when a signed-in user turns out NOT to be on the
 * allowlist (self sign-up or first-time sign-in with an unknown email). Records
 * the attempt in /accessRequests/{email} so an admin can approve or deny it from
 * the Membres screen. Requires authentication but deliberately NOT allowlist
 * membership — that's the whole point. No-op (but not an error) if the caller is
 * actually already allowlisted.
 */
export const requestAccess = onCall({ memory: '256MiB', timeoutSeconds: 30 }, async (req) => {
  const auth = req.auth;
  if (!auth || !auth.uid) {
    throw new HttpsError('unauthenticated', 'Sign in required.');
  }
  const email = (auth.token?.email || '').toLowerCase().trim();
  if (!email) {
    throw new HttpsError('permission-denied', 'Email missing from token.');
  }
  const db = admin.firestore();
  const allow = await db.collection('allowlist').doc(email).get();
  if (allow.exists) {
    return { email, alreadyAllowlisted: true };
  }
  await db.collection('accessRequests').doc(email).set({
    email,
    displayName: auth.token?.name || null,
    requestedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { email, recorded: true };
});

/**
 * approveAccessRequest({ email, displayName? })
 *
 * Admin-only. Approves a pending /accessRequests entry: adds the email to the
 * allowlist (creating an Auth account if somehow missing) and removes the
 * request. The person already has an Auth account from their sign-up, so this
 * lets them straight in on their next visit.
 */
export const approveAccessRequest = onCall({ memory: '256MiB', timeoutSeconds: 30 }, async (req) => {
  const { email: callerEmail } = await requireAllowlistedCaller(req.auth);
  if (!(await isAdminEmail(callerEmail))) {
    throw new HttpsError('permission-denied', 'Admin only.');
  }
  const { email, displayName } = req.data || {};
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    throw new HttpsError('invalid-argument', 'A valid email is required.');
  }
  const key = email.toLowerCase().trim();
  const trimmed = (displayName || '').trim();

  const authCreated = await addToAllowlist({ key, displayName: trimmed, addedBy: callerEmail });
  await admin.firestore().collection('accessRequests').doc(key).delete();

  return { email: key, displayName: trimmed || null, authCreated };
});

/**
 * denyAccessRequest({ email })
 *
 * Admin-only. Denies a pending /accessRequests entry: removes the request, the
 * (self-created) Firebase Auth account, and any /users profile doc. The email is
 * NOT added to the allowlist, so the person stays locked out.
 */
export const denyAccessRequest = onCall({ memory: '256MiB', timeoutSeconds: 30 }, async (req) => {
  const { email: callerEmail } = await requireAllowlistedCaller(req.auth);
  if (!(await isAdminEmail(callerEmail))) {
    throw new HttpsError('permission-denied', 'Admin only.');
  }
  const { email } = req.data || {};
  if (!email) throw new HttpsError('invalid-argument', 'email is required.');
  const key = email.toLowerCase().trim();
  const db = admin.firestore();
  await db.collection('accessRequests').doc(key).delete();
  await db.collection('users').doc(key).delete().catch(() => {});
  try {
    const u = await admin.auth().getUserByEmail(key);
    await admin.auth().deleteUser(u.uid);
  } catch (err) {
    if (err.code !== 'auth/user-not-found') console.warn('deleteUser failed', err);
  }
  return { email: key };
});

/**
 * removeUser({ email })
 *
 * Admin-only. Removes /allowlist/{email}, /users/{email}, and the Firebase
 * Auth account if it exists.
 */
export const removeUser = onCall({ memory: '256MiB', timeoutSeconds: 30 }, async (req) => {
  const { email: callerEmail } = await requireAllowlistedCaller(req.auth);
  if (!(await isAdminEmail(callerEmail))) {
    throw new HttpsError('permission-denied', 'Admin only.');
  }
  const { email } = req.data || {};
  if (!email) throw new HttpsError('invalid-argument', 'email is required.');
  const key = email.toLowerCase().trim();
  if (key === callerEmail) {
    throw new HttpsError('failed-precondition', "You can't remove yourself.");
  }
  const db = admin.firestore();
  await db.collection('allowlist').doc(key).delete();
  await db.collection('users').doc(key).delete().catch(() => {});
  try {
    const u = await admin.auth().getUserByEmail(key);
    await admin.auth().deleteUser(u.uid);
  } catch (err) {
    if (err.code !== 'auth/user-not-found') console.warn('deleteUser failed', err);
  }
  return { email: key };
});

// ---------------------------------------------------------------------------
// Catalog version sentinel
//
// The client caches the catalog (compilations + users on boot, songs lazily)
// in Firestore's local persistence and only re-reads from the server when a
// revision counter changes. These triggers bump those counters on ANY write to
// the relevant collections — covering both the callables above and the direct
// client-side writes in upload.js / compilation.js / profile.js / migrate.js.
//
//   - coreRev:  compilations + users  (the boot payload)
//   - songsRev: songs                 (the lazy collectionGroup payload)
//
// `/meta/catalog` lives outside the watched collections, so bumping it never
// re-triggers these functions.
const SENTINEL = () => admin.firestore().doc('meta/catalog');

async function bumpRev(field) {
  await SENTINEL().set({
    [field]: FieldValue.increment(1),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

export const onCompilationWrite = onDocumentWritten('compilations/{compId}', () => bumpRev('coreRev'));
export const onUserWrite = onDocumentWritten('users/{email}', () => bumpRev('coreRev'));
export const onSongWrite = onDocumentWritten('compilations/{compId}/songs/{songId}', () => bumpRev('songsRev'));

// ---------------------------------------------------------------------------
// Discogs enrichment
//
// When a song row is first created, look it up on Discogs and merge in the
// original-release year, label, a short artist bio and a (best-effort) country,
// plus a link to the release page. Runs in the background so uploads stay fast.
//
// `maxInstances: 1` serializes all enrichment into a single worker — a simple,
// robust global rate-limiter for this low-volume app, so we never blow past the
// per-token Discogs limit (the module also backs off on 429). We listen on
// CREATE (not write), so the enrichment's own merge-update doesn't re-trigger us;
// that update still fires onSongWrite above, bumping songsRev so clients refresh.
const DISCOGS_TOKEN = (email) => resolveToken(admin.firestore(), email);

export const enrichSongOnCreate = onDocumentCreated(
  { document: 'compilations/{compId}/songs/{songId}', maxInstances: 1, memory: '256MiB', timeoutSeconds: 120 },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const song = snap.data();
    const db = admin.firestore();

    if (!isEnrichable(song.title, song.artist)) {
      await snap.ref.set({ enrichStatus: 'skipped', enrichedAt: FieldValue.serverTimestamp() }, { merge: true });
      return;
    }

    // Discogs enrichment (year/label/bio/link) needs a token; leave enrichStatus
    // 'error' for the backfill to retry if none is available. Geo resolution
    // below is independent of Discogs (MusicBrainz needs no token), so we always
    // attempt it — with the Discogs bio-parsed location as a fallback.
    const comp = await db.collection('compilations').doc(event.params.compId).get().catch(() => null);
    const token = comp?.exists ? await DISCOGS_TOKEN(comp.data().author) : null;

    let discogsFields = {};
    let enrichStatus = 'error';
    if (token) {
      try {
        discogsFields = await enrichSong(song, token);
        enrichStatus = discogsFields.enrichStatus || 'done';
      } catch (err) {
        console.error('enrichSongOnCreate discogs error', err);
      }
    }

    let geo = null;
    try {
      geo = await resolveArtistGeo(db, song.artist, {
        discogsArtistId: discogsFields.discogs?.artistId || null,
        discogsFallback: discogsFields,
      });
    } catch (err) {
      console.error('enrichSongOnCreate geo error', err);
    }

    // The author may have typed a year/country while we were looking it up (the
    // upload form writes right after the song is created): re-read inside a
    // transaction and leave any hand-set field alone.
    await db.runTransaction(async (tx) => {
      const current = await tx.get(snap.ref);
      if (!current.exists) return; // deleted meanwhile
      tx.set(
        snap.ref,
        {
          ...withoutManualFields({ ...discogsFields, ...geoSongFields(geo) }, current.data()),
          enrichStatus,
          enrichedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });
  },
);

/**
 * suggestTrackMeta({ artist, title }) → { year, ...geoSongFields }
 *
 * The same lookup as enrichSongOnCreate (Discogs release year + artist origin via
 * MusicBrainz, cached per artist), run on demand so the upload form and the
 * compilation editor can pre-fill a blank year/country as a proposal the author
 * then accepts or corrects. Read-only: nothing is written to the song.
 */
export const suggestTrackMeta = onCall({ memory: '256MiB', timeoutSeconds: 60, maxInstances: 2 }, async (req) => {
  const { email } = await requireAllowlistedCaller(req.auth);
  const { artist, title } = req.data || {};
  if (typeof artist !== 'string' || typeof title !== 'string' || !isEnrichable(title, artist)) {
    return { year: null, ...geoSongFields(null) };
  }
  const db = admin.firestore();

  let discogsFields = {};
  try {
    const token = await DISCOGS_TOKEN(email);
    if (token) discogsFields = await enrichSong({ artist, title }, token);
  } catch (err) {
    console.warn('suggestTrackMeta discogs error', err.message);
  }

  let geo = null;
  try {
    geo = await resolveArtistGeo(db, artist, {
      discogsArtistId: discogsFields.discogs?.artistId || null,
      discogsFallback: discogsFields,
    });
  } catch (err) {
    console.warn('suggestTrackMeta geo error', err.message);
  }

  return { year: discogsFields.year || null, ...geoSongFields(geo) };
});

// Staging cleanup of /uploads/** is handled by a Cloud Storage lifecycle rule
// configured outside of code (auto-delete after 1 day) — no scheduled function,
// no Cloud Scheduler permissions, no per-execution cost. The rule MUST be scoped
// to the `uploads/` prefix (see storage.lifecycle.json): an unscoped Delete rule
// would also reap store/, covers/ and avatars/, 404-ing songs/covers/avatars over
// time. Apply with:
//   gcloud storage buckets update gs://compilator-83816.appspot.com \
//     --lifecycle-file=storage.lifecycle.json
