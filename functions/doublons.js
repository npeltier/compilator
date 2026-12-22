export function normalizeArtist(artist) {
  return (artist || '').toLowerCase().trim();
}

/**
 * The set of artist keys a credit stands for: "A, B" and "A & B" are joint
 * credits of two distinct artists, so each name counts on its own. The full
 * credit is kept too, so a band like "Earth, Wind & Fire" still matches itself.
 */
export function artistKeys(artist) {
  const full = normalizeArtist(artist);
  if (!full) return new Set();
  const keys = new Set([full]);
  for (const part of full.split(/\s*[,&]\s*/)) {
    if (part) keys.add(part);
  }
  return keys;
}

function sharesArtist(keys, artist) {
  if (!keys.size) return false;
  for (const k of artistKeys(artist)) {
    if (keys.has(k)) return true;
  }
  return false;
}

/**
 * Pure in-memory computation of doublons for one song against the full set.
 * sameArtist excludes songs already in sameTrack; joint credits ("A, B",
 * "A & B") match any song sharing one of their artists.
 */
export function computeDoublonsForSong(allSongs, target) {
  const targetArtists = artistKeys(target.artist);
  const sameTrack = [];
  const sameTrackKeys = new Set();

  for (const s of allSongs) {
    if (s.id === target.id && s.compilationId === target.compilationId) continue;
    if (s.hash && s.hash === target.hash) {
      sameTrack.push({ compilationId: s.compilationId, songId: s.id });
      sameTrackKeys.add(`${s.compilationId}/${s.id}`);
    }
  }

  const sameArtist = [];
  if (targetArtists.size) {
    for (const s of allSongs) {
      if (s.id === target.id && s.compilationId === target.compilationId) continue;
      if (sameTrackKeys.has(`${s.compilationId}/${s.id}`)) continue;
      if (sharesArtist(targetArtists, s.artist)) {
        sameArtist.push({ compilationId: s.compilationId, songId: s.id });
      }
    }
  }

  return { sameTrack, sameArtist };
}

// One snapshot of every song document in the database, flattened to the fields
// the doublon computation needs plus a ref to write back to.
async function loadAllSongs(db) {
  const snap = await db.collectionGroup('songs').get();
  const allSongs = [];
  snap.forEach((d) => {
    const parentComp = d.ref.parent.parent;
    if (!parentComp) return;
    allSongs.push({
      id: d.id,
      compilationId: parentComp.id,
      hash: d.data().hash,
      artist: d.data().artist,
      // Needed to find the songs that currently *point at* a seed — see the
      // reverse-reference sweep in recomputeDoublonsForSeeds.
      doublons: d.data().doublons || null,
      ref: d.ref,
    });
  });
  return allSongs;
}

/**
 * Recompute doublons for every song reachable from `seeds` and bulk-write them.
 *
 * A seed is `{ compilationId, songId, hashes, artist }`. `hashes` is a list so a
 * song whose binary was just replaced can pass both its old and its new hash:
 * the songs that pointed at the old one need their `sameTrack` refreshed too,
 * and they are no longer reachable from the new hash alone.
 *
 * Reachability from the seed's *current* values isn't enough on its own: when a
 * wrong artist is corrected, the songs that were listed as its `sameArtist`
 * doublons no longer match anything about the seed, so they'd keep a stale chip
 * pointing at it forever. Hence the reverse sweep over stored `doublons` below.
 *
 * Everything is derived from a single snapshot, so a caller adding several songs
 * at once must seed them together (or recompute the whole compilation) rather
 * than firing one call per song: concurrent calls each read a snapshot that may
 * not yet contain the others' songs, and the last write wins.
 *
 * @returns {Promise<number>} how many song docs were rewritten
 */
export async function recomputeDoublonsForSeeds(db, seeds) {
  const allSongs = await loadAllSongs(db);

  // Song keys needing recomputation: the seeds themselves + anything sharing a
  // hash or artist with one of them (their chips have to gain the new entry).
  const seedKeys = new Set(seeds.map((seed) => `${seed.compilationId}/${seed.songId}`));
  const affected = new Set(seedKeys);
  for (const seed of seeds) {
    const hashes = new Set((seed.hashes || []).filter(Boolean));
    const seedArtists = artistKeys(seed.artist);
    for (const s of allSongs) {
      if ((s.hash && hashes.has(s.hash)) || sharesArtist(seedArtists, s.artist)) {
        affected.add(`${s.compilationId}/${s.id}`);
      }
    }
  }

  // Reverse sweep: whatever a seed used to be matched by still carries a chip
  // pointing at it. Those songs are only reachable through their own stored
  // doublons, so recompute them too and the obsolete entries drop out.
  for (const s of allSongs) {
    const key = `${s.compilationId}/${s.id}`;
    if (affected.has(key)) continue;
    const refs = [...(s.doublons?.sameTrack || []), ...(s.doublons?.sameArtist || [])];
    if (refs.some((r) => seedKeys.has(`${r.compilationId}/${r.songId}`))) {
      affected.add(key);
    }
  }

  const writer = db.bulkWriter();
  let updated = 0;
  for (const s of allSongs) {
    if (!affected.has(`${s.compilationId}/${s.id}`)) continue;
    const { sameTrack, sameArtist } = computeDoublonsForSong(allSongs, s);
    writer.set(s.ref, { doublons: { sameTrack, sameArtist } }, { merge: true });
    updated += 1;
  }
  await writer.close();
  return updated;
}

/**
 * After a new song is added, recompute doublons for that song and all songs
 * that share its hash or artist, then bulk-write the results.
 */
export async function findAndUpdateDoublons(db, compilationId, songId, hash, artist) {
  return recomputeDoublonsForSeeds(db, [{ compilationId, songId, hashes: [hash], artist }]);
}

/**
 * After a song's binary is swapped, refresh its doublons plus those of the songs
 * attached to either the old or the new hash.
 */
export async function updateDoublonsAfterReplace(db, compilationId, songId, { oldHash, newHash, artist }) {
  return recomputeDoublonsForSeeds(db, [
    { compilationId, songId, hashes: [oldHash, newHash], artist },
  ]);
}

/**
 * Recompute doublons for every song of one compilation (and every song elsewhere
 * that shares a hash or artist with them) in a single pass.
 *
 * This is what converges a compilation after a *batch* of uploads: the per-song
 * recompute each upload runs races with its siblings, so an album whose tracks
 * are doublons of one another can end up with partial chips. One call here from
 * a snapshot that contains all of them fixes the lot.
 */
export async function recomputeDoublonsForCompilation(db, compilationId) {
  const songsSnap = await db.collection('compilations').doc(compilationId).collection('songs').get();
  const seeds = songsSnap.docs.map((d) => ({
    compilationId,
    songId: d.id,
    hashes: [d.data().hash],
    artist: d.data().artist,
  }));
  if (!seeds.length) return 0;
  return recomputeDoublonsForSeeds(db, seeds);
}

/**
 * Rebuild doublons for every song in the database. Used by the one-shot script.
 */
export async function rebuildAllDoublons(db) {
  const allSongs = await loadAllSongs(db);

  const writer = db.bulkWriter();
  for (const s of allSongs) {
    const { sameTrack, sameArtist } = computeDoublonsForSong(allSongs, s);
    writer.set(s.ref, { doublons: { sameTrack, sameArtist } }, { merge: true });
  }
  await writer.close();
  return allSongs.length;
}
