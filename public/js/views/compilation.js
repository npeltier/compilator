// Compilation view: cover hero, ordered song list with an emoji reaction
// control per row (community aggregate strip + a "+" picker).
// Authors and admins also get an inline "✏ Modifier" mode that exposes
// drag-to-reorder, title/artist editing, audio re-upload, and song deletion,
// plus a "🗑 Supprimer la compilation" button.

import { icon, seasonIcon } from '../icons.js';
import { auth, db } from '../firebase-init.js';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  increment,
  orderBy,
  query,
  serverTimestamp,
  writeBatch,
} from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-firestore.js';
import { coverUrl, invalidateCover } from '../image-url.js';
import { doublonChipsHTML, enrichFactsHTML, paintDoublonCovers, escape, yearCountryHTML } from '../track-meta.js';
import { suggestTrackMeta } from '../track-suggest.js';
import { playQueue } from '../player.js';
import { ensureCommunityReactionsLoaded } from '../community-reactions.js';
import { createReactionControl } from '../reaction-control.js';
import {
  isCompLiked,
  toggleCompLike,
  onChange as onCompLikeChange,
} from '../liked-compilations.js';
import {
  allAuthorOptions,
  authorSlug,
  displayNameFor,
  getCompilation,
  isCompVisible,
  removeCompilationLocal,
  updateSongLocal,
  upsertCompilationLocal,
} from '../catalog.js';
import { isAdminSync } from '../auth-guard.js';
import { loadCountryOptions, countryOptionsHTML, countryName } from '../countries.js';
import {
  deleteCompilation,
  replaceSongBinary,
  runWithConcurrency,
  uploadCover,
  uploadSong,
  recomputeDurations,
  recomputeDoublons,
} from '../upload-pipeline.js';
import { navigate } from '../router.js';
import { createRichTextEditor, richTextToPlain, sanitizeRichText, DESCRIPTION_MAX } from '../rich-text.js';
import { avatarHTML, paintAvatars } from '../avatar.js';

function fmt(s) {
  return isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '';
}

export async function mount(el, { params }) {
  const id = params.id;
  el.innerHTML = `<div class="shell" id="main"></div>`;
  const main = el.querySelector('#main');

  if (!id) {
    main.innerHTML = '<div class="notice">Aucun identifiant de compilation.</div>';
    return;
  }
  const comp = getCompilation(id);
  if (!comp) {
    main.innerHTML = '<div class="notice">Compilation introuvable.</div>';
    return;
  }

  const user = auth.currentUser;
  const emailKey = user.email.toLowerCase();
  const canEdit = comp.author === emailKey || isAdminSync(user.email);

  // Unpublished compilations are private to their author — admins included.
  if (!isCompVisible(comp)) {
    main.innerHTML = '<div class="notice">Compilation introuvable.</div>';
    return;
  }

  const songsSnap = await getDocs(query(collection(db, 'compilations', id, 'songs'), orderBy('order', 'asc')));
  let songs = songsSnap.docs.map((d) => {
    const s = d.data();
    return {
      songId: d.id,
      order: s.order,
      title: s.title || 'Sans titre',
      artist: s.artist || '',
      duration: s.duration || 0,
      storagePath: s.storagePath,
      compilationId: comp.id,
      compilationTitle: comp.title,
      coverPath: comp.coverPath || null,
      doublons: s.doublons || null,
      // Discogs enrichment (see functions/discogs.js). Any may be absent.
      year: s.year || null,
      label: s.label || null,
      artistBio: s.artistBio || null,
      artistCountry: s.artistCountry || null,
      artistCountryCode: s.artistCountryCode || null,
      artistRegion: s.artistRegion || null,
      artistTown: s.artistTown || null,
      discogsUrl: s.discogs?.releaseUrl || null,
      yearManual: !!s.yearManual,
      geoManual: !!s.geoManual,
    };
  });

  // Mutable copy of comp.title that survives edit-mode round trips.
  let liveCompTitle = comp.title;

  let mode = 'view';
  let editState = null;
  // Country picker options for edit mode; loaded lazily, then a re-render fills
  // the selects. Empty until resolved (rows fall back to the current value).
  let editCountries = [];
  const countriesReady = loadCountryOptions().then((o) => { editCountries = o; }).catch(() => {});
  let rxControls = [];
  // Set while the description overlay is open, so a re-render or an unmount can
  // tear down its document-level Escape listener and the body scroll lock.
  let closeDescription = null;

  function recomputeTotal() {
    return songs.reduce((a, t) => a + (t.duration || 0), 0);
  }

  async function paintHeroCover() {
    const art = main.querySelector('#hero-art');
    if (!art) return;
    if (comp.coverPath) {
      const url = await coverUrl(comp.coverPath);
      if (url) art.style.backgroundImage = `url(${url})`;
    } else {
      art.textContent = (liveCompTitle || '?')[0].toUpperCase();
    }
  }

  // The blurb under the hero is the description flattened to two clamped lines;
  // clicking it (or its "Lire la description" tail) opens the full rich version
  // in a modal. Closing is: the × button, the backdrop, Escape, or following a
  // link out of the description.
  function wireDescriptionOverlay() {
    const btn = main.querySelector('#compDesc');
    const overlay = main.querySelector('#descOverlay');
    if (!btn || !overlay) return;
    const closeBtn = overlay.querySelector('#descClose');

    const onKey = (e) => { if (e.key === 'Escape') close(); };
    function open() {
      overlay.hidden = false;
      document.body.classList.add('desc-open');
      document.addEventListener('keydown', onKey);
      closeDescription = close;
      closeBtn.focus();
    }
    function close() {
      overlay.hidden = true;
      document.body.classList.remove('desc-open');
      document.removeEventListener('keydown', onKey);
      closeDescription = null;
      btn.focus();
    }

    btn.addEventListener('click', open);
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('.desc-sheet-body').addEventListener('click', (e) => {
      if (e.target.closest('a')) close();
    });
  }

  function renderView() {
    mode = 'view';
    editState = null;
    rxControls.forEach((c) => c.unsub());
    rxControls = [];
    if (closeDescription) closeDescription();
    const totalDur = recomputeTotal();
    const descriptionHTML = sanitizeRichText(comp.description);
    const descriptionText = richTextToPlain(descriptionHTML);
    main.innerHTML = `
      <div class="detail-hero">
        <button class="comp-download icon" id="downloadComp" type="button" title="Télécharger la compilation (zip)" aria-label="Télécharger la compilation">
          <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" shape-rendering="crispEdges" fill="currentColor"><path d="M7 1h2v8h2v-1h1v1h-1v1h-1v1H9v1H7v-1H6v-1H5V9H4V8h1v1h2zM2 12h2v1h8v-1h2v3H2z"/></svg>
          <span class="dl-progress" id="downloadProgress"></span>
        </button>
        <div class="art ${comp.coverPath ? '' : 'placeholder'}" id="hero-art"></div>
        <div class="meta">
          <p class="eyebrow">${seasonIcon(comp.season)}${comp.season === 'noel' ? 'Noël' : 'Été'} ${comp.year || ''}${comp.status === 'draft' ? ' · brouillon' : ''}</p>
          <h1>${escape(liveCompTitle)}</h1>
          <div class="by">par <a class="by-link" href="/author/${authorSlug(comp.author)}">${avatarHTML(comp.author, { size: 'sm' })}<span>${escape(displayNameFor(comp.author))}</span></a></div>
          <div class="stats">${songs.length} morceau${songs.length > 1 ? 'x' : ''} · ${fmt(totalDur)}</div>
          ${comp.status === 'draft' && canEdit ? '<div class="notice" style="margin:12px 0;">Brouillon non publié — visible seulement par toi. <a href="/upload">Continuer / publier</a></div>' : ''}
          <div class="actions">
            <button class="btn-accent" id="playAll">${icon('play')} Tout écouter</button>
            <button class="btn-ghost" id="likeComp" title="J'aime cette compilation" aria-label="J'aime cette compilation">🤍 J'aime</button>
            ${canEdit ? '<button class="btn-ghost" id="editBtn">✏ Modifier</button>' : ''}
          </div>
        </div>
      </div>
      ${descriptionHTML ? `
        <button type="button" class="comp-blurb" id="compDesc" aria-haspopup="dialog">
          <span class="blurb-text">${escape(descriptionText)}</span>
          <span class="blurb-more">Lire la description</span>
        </button>` : ''}
      <ol class="tracklist" id="tracks"></ol>
      ${descriptionHTML ? `
        <div class="desc-overlay" id="descOverlay" hidden>
          <div class="desc-sheet" role="dialog" aria-modal="true" aria-labelledby="descSheetTitle">
            <div class="desc-sheet-head">
              <h2 id="descSheetTitle">${escape(liveCompTitle)}</h2>
              <button type="button" class="icon-btn desc-close" id="descClose" aria-label="Fermer" title="Fermer">${icon('close')}</button>
            </div>
            <div class="desc-sheet-body rich">${descriptionHTML}</div>
          </div>
        </div>` : ''}
    `;
    wireDescriptionOverlay();
    paintHeroCover();
    paintAvatars(main);

    const tracksEl = main.querySelector('#tracks');
    songs.forEach((t, i) => {
      const li = document.createElement('li');
      li.dataset.songId = t.songId;
      li.innerHTML = `
        <span class="num">${i + 1}</span>
        <div class="tk-meta">
          <div class="tk-text">
            <div class="title">${escape(t.title)}</div>
            <div class="artist">${escape(t.artist)}</div>
            ${enrichFactsHTML(t, { yearCountry: false })}
          </div>
          ${doublonChipsHTML(t.doublons, id)}
        </div>
        ${yearCountryHTML(t)}
        <span class="dur">${fmt(t.duration)}</span>
      `;
      li.addEventListener('click', (e) => {
        if (e.target.closest('.rx')) return;
        if (e.target.closest('.tk-doublons')) return;
        if (e.target.closest('.tk-info') || e.target.closest('.tk-bio')) return;
        playQueue(songs, { startIndex: i, sourceLabel: liveCompTitle });
      });
      // Bio toggle reveals/hides the artist bio inline.
      const bioToggle = li.querySelector('.tk-bio-toggle');
      if (bioToggle) {
        bioToggle.addEventListener('click', (e) => {
          e.stopPropagation();
          const bio = li.querySelector('.tk-bio');
          const show = bio.hidden;
          bio.hidden = !show;
          bioToggle.setAttribute('aria-expanded', String(show));
        });
      }
      const rx = createReactionControl(t.songId, { compact: false });
      li.querySelector('.tk-text').appendChild(rx.el);
      t.rxControl = rx;
      rxControls.push(rx);
      tracksEl.appendChild(li);
      t.li = li;
    });

    paintDoublonCovers(main);

    // Community emoji aggregate loads lazily; refresh the strips once it's in.
    ensureCommunityReactionsLoaded().then(() => rxControls.forEach((c) => c.refresh()));

    main.querySelector('#playAll').addEventListener('click', () => {
      playQueue(songs, { startIndex: 0, sourceLabel: liveCompTitle });
    });
    main.querySelector('#likeComp').addEventListener('click', () => toggleCompLike(id));
    const dlBtn = main.querySelector('#downloadComp');
    dlBtn.addEventListener('click', async () => {
      if (dlBtn.disabled) return;
      dlBtn.disabled = true;
      const prog = main.querySelector('#downloadProgress');
      try {
        const { downloadCompilation } = await import('../download.js');
        await downloadCompilation(
          { comp, title: liveCompTitle, albumArtist: displayNameFor(comp.author), songs },
          (done, total) => { prog.textContent = done < total ? `${done}/${total}` : 'zip…'; },
        );
        prog.textContent = '';
      } catch (e) {
        console.error('download failed', e);
        prog.textContent = 'échec';
      } finally {
        dlBtn.disabled = false;
      }
    });
    renderCompLike();
    main.querySelector('#editBtn')?.addEventListener('click', () => renderEdit());
  }

  function renderCompLike() {
    const btn = main.querySelector('#likeComp');
    if (!btn) return;
    const liked = isCompLiked(id);
    btn.innerHTML = liked ? '❤️ Aimée' : '🤍 J\'aime';
    btn.classList.toggle('active', liked);
  }

  function renderEdit() {
    mode = 'edit';
    if (closeDescription) closeDescription();
    const isAdmin = isAdminSync(user.email);
    // Snapshot current state — Cancel restores it.
    editState = {
      title: liveCompTitle,
      descriptionEditor: null,
      author: comp.author || '',
      rows: songs.map((t) => ({
        songId: t.songId,
        order: t.order,
        title: t.title,
        artist: t.artist,
        duration: t.duration,
        year: t.year || '',
        artistCountry: t.artistCountry || '',
        artistCountryCode: t.artistCountryCode || '',
        artistRegion: t.artistRegion || '',
        // A value the author set (or cleared) by hand is never re-proposed.
        yearTouched: !!t.yearManual,
        geoTouched: !!t.geoManual,
        deleted: false,
      })),
    };
    const thisEdit = editState;

    // Admin-only author dropdown. Options union /users (signed-in) and
    // /allowlist (allowlisted but not yet signed in). Current author is
    // pre-selected by email; if it doesn't match anyone we show a
    // "(hors liste)" placeholder so the current value is still visible.
    const authorList = allAuthorOptions();
    const currentInList = editState.author && authorList.some((u) => u.email === editState.author);
    const authorBlock = isAdmin
      ? `
        <label for="edAuthor" style="margin-top:8px;">Auteur</label>
        <select id="edAuthor">
          ${!currentInList && editState.author ? `<option value="${escape(editState.author)}" selected>${escape(editState.author)} (hors liste)</option>` : ''}
          ${authorList.map((u) => `<option value="${escape(u.email)}" ${u.email === editState.author ? 'selected' : ''}>${escape(u.displayName)}${u.linked ? '' : ' (en attente)'}</option>`).join('')}
        </select>
      `
      : `<div class="by" style="margin-top:8px;">par ${escape(displayNameFor(comp.author))}</div>`;

    main.innerHTML = `
      <div class="detail-hero edit-mode">
        <div class="art ${comp.coverPath ? '' : 'placeholder'}" id="hero-art"></div>
        <div class="meta">
          <p class="eyebrow">${seasonIcon(comp.season)}${comp.season === 'noel' ? 'Noël' : 'Été'} ${comp.year || ''}</p>
          <label for="edTitle" style="margin-top:8px;">Titre de la compilation</label>
          <input id="edTitle" value="${escape(editState.title)}">
          ${authorBlock}
          <div class="stats" id="edStats"></div>
          <div class="actions" style="margin-top:8px;">
            <button class="btn-ghost" id="changeCoverBtn">🖼 Changer la pochette</button>
          </div>
          <div class="actions edit-actions">
            <button class="btn-ghost" id="cancelEdit">Annuler</button>
            <button class="btn-accent" id="saveEdit">Enregistrer</button>
          </div>
          <div class="actions" style="margin-top:24px;">
            <button class="btn-ghost danger" id="deleteCompBtn">🗑 Supprimer la compilation</button>
          </div>
        </div>
      </div>
      <div id="edError" class="error" hidden></div>
      <section class="comp-description-edit">
        <label>Description</label>
        <div id="edDescription"></div>
      </section>
      <div class="actions" style="margin:8px 0;">
        <button class="btn-ghost" id="addTrackBtn">➕ Ajouter un morceau</button>
      </div>
      <ol class="tracklist edit" id="edTracks"></ol>
    `;
    paintHeroCover();

    if (isAdmin) {
      main.querySelector('#edAuthor').addEventListener('change', (e) => {
        editState.author = e.target.value.toLowerCase();
      });
    }

    main.querySelector('#edTitle').addEventListener('input', (e) => {
      editState.title = e.target.value;
    });

    editState.descriptionEditor = createRichTextEditor(comp.description || '', {
      placeholder: 'Raconte ta compil : le fil rouge, les anecdotes, les dédicaces…',
    });
    main.querySelector('#edDescription').appendChild(editState.descriptionEditor.el);

    const list = main.querySelector('#edTracks');
    renderEditRows(list);
    // Once the country list resolves, re-render so the selects are populated.
    countriesReady.then(() => { if (editState === thisEdit) renderEditRows(list); });
    thisEdit.rows.forEach((r) => proposeMeta(r, thisEdit));

    main.querySelector('#cancelEdit').addEventListener('click', () => renderView());
    main.querySelector('#saveEdit').addEventListener('click', () => saveEdit());
    main.querySelector('#deleteCompBtn').addEventListener('click', () => deleteCurrentCompilation());
    main.querySelector('#changeCoverBtn').addEventListener('click', () => triggerCoverChange());
    main.querySelector('#addTrackBtn').addEventListener('click', () => triggerAddTracks());
  }

  // Number of uploads still in flight. While > 0 we disable Save/Cancel so the
  // user can't tear down editState out from under a running upload task.
  let addUploads = 0;
  function setAddBusy(delta) {
    addUploads += delta;
    const busy = addUploads > 0;
    const addBtn = main.querySelector('#addTrackBtn');
    const saveBtn = main.querySelector('#saveEdit');
    const cancelBtn = main.querySelector('#cancelEdit');
    if (addBtn) { addBtn.disabled = busy; addBtn.textContent = busy ? 'Ajout en cours…' : '➕ Ajouter un morceau'; }
    if (saveBtn) saveBtn.disabled = busy;
    if (cancelBtn) cancelBtn.disabled = busy;
  }

  // Open a file picker and append the chosen audio files as new tracks. Each
  // file goes through the same uploadSong → processSong pipeline as the initial
  // upload; the created song doc is appended at the end of the tracklist. Adds
  // are persisted immediately (like the 🔄 replace button), then finalized on
  // Save alongside any reordering/renaming.
  function triggerAddTracks() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/mpeg,audio/mp4,audio/flac,audio/aiff,audio/wav,audio/ogg,.mp3,.m4a,.flac,.aiff,.aif,.wav,.ogg';
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      const files = [...(input.files || [])];
      input.remove();
      if (files.length) addTrackFiles(files);
    });
    input.click();
  }

  async function addTrackFiles(files) {
    const list = main.querySelector('#edTracks');
    // Insert a pending placeholder row per file so the user sees progress.
    const pending = files.map((file) => {
      const row = {
        songId: null,
        order: 0,
        title: file.name.replace(/\.[^.]+$/, ''),
        artist: '',
        duration: 0,
        deleted: false,
        uploading: true,
        progress: 0,
      };
      editState.rows.push(row);
      return { file, row };
    });
    renderEditRows(list);
    setAddBusy(+1);

    const tasks = pending.map(({ file, row }) => async () => {
      // Append at the end of the currently-live rows.
      const order = editState.rows.filter((r) => !r.deleted).indexOf(row);
      try {
        const result = await uploadSong({
          file,
          compilationId: id,
          order,
          onProgress: (p) => { row.progress = p; updateRowProgress(row); },
        });
        row.songId = result.songId;
        row.title = result.title || row.title;
        row.artist = result.artist || '';
        row.duration = result.duration || 0;
        row.order = order;
        row.uploading = false;

        // Pull the full song doc so the new track is immediately playable
        // (needs storagePath) after Save without reloading the page.
        const snap = await getDoc(doc(db, 'compilations', id, 'songs', result.songId));
        const s = snap.exists() ? snap.data() : {};
        songs.push({
          songId: result.songId,
          order,
          title: row.title || 'Sans titre',
          artist: row.artist,
          duration: row.duration,
          storagePath: s.storagePath,
          compilationId: comp.id,
          compilationTitle: comp.title,
          coverPath: comp.coverPath || null,
          doublons: s.doublons || null,
          year: s.year || null,
          label: s.label || null,
          artistBio: s.artistBio || null,
          artistCountry: s.artistCountry || null,
          artistCountryCode: s.artistCountryCode || null,
          artistRegion: s.artistRegion || null,
          artistTown: s.artistTown || null,
          discogsUrl: s.discogs?.releaseUrl || null,
        });
        row.year = s.year || '';
        row.artistCountry = s.artistCountry || '';
        row.artistCountryCode = s.artistCountryCode || '';
        row.artistRegion = s.artistRegion || '';
        proposeMeta(row, editState);
      } catch (err) {
        const idx = editState.rows.indexOf(row);
        if (idx >= 0) editState.rows.splice(idx, 1);
        showEditError(`Échec de l'ajout de « ${file.name} » : ${err.message || err}`);
      }
    });

    await runWithConcurrency(tasks, 3);

    // The uploads above ran three at a time, and processSong's per-song doublon
    // recompute reads a snapshot that may not contain the concurrent siblings —
    // converge them in one server pass, then pull the settled chips back in.
    const added = songs.filter((s) => pending.some((p) => p.row.songId === s.songId));
    if (added.length) {
      try {
        await recomputeDoublons(id);
        await Promise.all(added.map(async (s) => {
          const snap = await getDoc(doc(db, 'compilations', id, 'songs', s.songId));
          if (snap.exists()) s.doublons = snap.data().doublons || null;
        }));
      } catch (e) {
        console.warn('recomputeDoublons failed (non-fatal):', e);
      }
    }

    // processSong already bumped the compilation's counters server-side; mirror
    // that into the shared in-memory catalog object so listings stay in sync.
    comp.trackCount = songs.length;
    comp.totalDuration = recomputeTotal();

    setAddBusy(-1);
    renderEditRows(list);
    updateStats();
  }

  function updateRowProgress(row) {
    const fill = row._li?.querySelector('.ed-progress span');
    if (fill) fill.style.width = `${Math.round((row.progress || 0) * 100)}%`;
  }

  function triggerCoverChange() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      const btn = main.querySelector('#changeCoverBtn');
      const original = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Envoi…';
      try {
        const result = await uploadCover({ file, compilationId: id });
        comp.coverPath = result.coverPath;
        // The cover changed: drop the cached URL so every other view re-resolves
        // the fresh (rotated-token) one. Repaint the hero now, cache-busting the
        // bytes since the path may stay identical when overwriting the same ext.
        invalidateCover(comp.coverPath);
        const art = main.querySelector('#hero-art');
        if (art) {
          art.classList.remove('placeholder');
          art.textContent = '';
          const url = await coverUrl(comp.coverPath);
          if (url) art.style.backgroundImage = `url(${url}#${Date.now()})`;
        }
      } catch (err) {
        showEditError(`Échec du changement de pochette : ${err.message || err}`);
      } finally {
        btn.disabled = false;
        btn.textContent = original;
      }
    });
    input.click();
  }

  // Fill a row's blank year / country with an automatic lookup, as a proposal
  // (styled `.auto`) the author can keep or overwrite. Never touches a value
  // the author typed. On Save an untouched proposal is written like the
  // server-side enrichment would; anything the author edits is stamped manual.
  async function proposeMeta(r, state) {
    if (r.deleted || !r.songId) return;
    if ((r.year || r.yearTouched) && (r.artistCountryCode || r.geoTouched)) return;
    const sug = await suggestTrackMeta(r.artist, r.title);
    if (!sug || editState !== state) return;
    if (!r.year && !r.yearTouched && sug.year) {
      r.year = String(sug.year);
      r.yearAuto = true;
    }
    if (!r.artistCountryCode && !r.geoTouched && sug.artistCountryCode) {
      r.artistCountryCode = sug.artistCountryCode;
      r.artistCountry = sug.artistCountry || '';
      r.artistRegion = sug.artistRegion || '';
      r.geoSuggestion = sug;
      r.geoAuto = true;
    }
    paintRowMeta(r);
  }

  // Push a row's year/country/region into its existing inputs (no re-render, so
  // focus and in-progress typing elsewhere are preserved).
  function paintRowMeta(r) {
    const li = r._li;
    if (!li || !li.isConnected) return;
    const yearEl = li.querySelector('.ed-year');
    const countryEl = li.querySelector('.ed-country');
    const regionEl = li.querySelector('.ed-region');
    if (yearEl && document.activeElement !== yearEl) yearEl.value = r.year || '';
    if (countryEl) {
      if (![...countryEl.options].some((o) => o.value === r.artistCountryCode)) {
        countryEl.add(new Option(r.artistCountry || r.artistCountryCode, r.artistCountryCode));
      }
      countryEl.value = r.artistCountryCode || '';
    }
    if (regionEl && document.activeElement !== regionEl) regionEl.value = r.artistRegion || '';
    yearEl?.classList.toggle('auto', !!r.yearAuto);
    countryEl?.classList.toggle('auto', !!r.geoAuto);
    regionEl?.classList.toggle('auto', !!r.geoAuto && !!r.artistRegion);
  }

  function renderEditRows(list) {
    list.innerHTML = '';
    editState.rows.forEach((r, i) => {
      const li = document.createElement('li');
      li.draggable = !r.uploading;
      li.dataset.idx = i;
      li.className = [r.deleted ? 'deleted' : '', r.uploading ? 'uploading' : ''].filter(Boolean).join(' ');
      // Country select — the current code stays selectable even before the
      // full option list has loaded (fallback single option).
      const countryOpts = editCountries.length
        ? countryOptionsHTML(editCountries, r.artistCountryCode)
        : `<option value="${escape(r.artistCountryCode)}" selected>${escape(r.artistCountry || '— pays —')}</option>`;
      li.innerHTML = `
        <span class="grip" title="Glisser pour réordonner">${icon('grip')}</span>
        <div class="ed-fields">
          <input class="ed-title" placeholder="Titre" value="${escape(r.title)}" ${r.uploading ? 'disabled' : ''}>
          <input class="ed-artist" placeholder="Artiste" value="${escape(r.artist)}" ${r.uploading ? 'disabled' : ''}>
          ${r.uploading ? '' : `
          <div class="ed-meta">
            <input class="ed-year" placeholder="Année" inputmode="numeric" value="${escape(r.year)}" title="Année de sortie (proposition automatique en italique)">
            <select class="ed-country">${countryOpts}</select>
            <input class="ed-region" placeholder="Région" value="${escape(r.artistRegion)}">
          </div>`}
        </div>
        <div class="ed-actions">
          ${r.uploading ? '' : `
          <button class="ed-replace" title="Remplacer l'audio" aria-label="Remplacer l'audio">🔄</button>
          <button class="ed-delete" title="Supprimer" aria-label="Supprimer">🗑</button>
          ${r.deleted ? '<a href="#" class="ed-undo">annuler</a>' : ''}`}
        </div>
        <span class="dur">${r.uploading ? '…' : fmt(r.duration)}</span>
        <div class="ed-progress" ${r.uploading ? '' : 'hidden'}><span style="width:${Math.round((r.progress || 0) * 100)}%"></span></div>
      `;
      r._li = li;

      // Pending upload rows have no editable controls until they land.
      if (r.uploading) { list.appendChild(li); return; }

      li.querySelector('.ed-title').addEventListener('input', (e) => { r.title = e.target.value; });
      li.querySelector('.ed-artist').addEventListener('input', (e) => { r.artist = e.target.value; });
      li.querySelector('.ed-year').addEventListener('input', (e) => {
        r.year = e.target.value;
        r.yearTouched = true;
        r.yearAuto = false;
        e.target.classList.remove('auto');
      });
      const markGeoTouched = () => {
        r.geoTouched = true;
        r.geoAuto = false;
        li.querySelectorAll('.ed-country, .ed-region').forEach((x) => x.classList.remove('auto'));
      };
      li.querySelector('.ed-region').addEventListener('input', (e) => { r.artistRegion = e.target.value; markGeoTouched(); });
      li.querySelector('.ed-country').addEventListener('change', (e) => {
        r.artistCountryCode = e.target.value;
        r.artistCountry = e.target.value ? (countryName(editCountries, e.target.value) || '') : '';
        markGeoTouched();
      });
      li.querySelector('.ed-delete').addEventListener('click', () => {
        r.deleted = true;
        renderEditRows(list);
        updateStats();
      });
      li.querySelector('.ed-undo')?.addEventListener('click', (e) => {
        e.preventDefault();
        r.deleted = false;
        renderEditRows(list);
        updateStats();
      });
      li.querySelector('.ed-replace').addEventListener('click', () => triggerReplace(r, li));

      // Drag-and-drop reorder
      li.addEventListener('dragstart', (e) => { li.classList.add('dragging'); e.dataTransfer.setData('text/plain', i); });
      li.addEventListener('dragend', () => li.classList.remove('dragging'));
      li.addEventListener('dragover', (e) => e.preventDefault());
      li.addEventListener('drop', (e) => {
        e.preventDefault();
        const from = +e.dataTransfer.getData('text/plain');
        const to = +li.dataset.idx;
        if (from === to) return;
        const moved = editState.rows.splice(from, 1)[0];
        editState.rows.splice(to, 0, moved);
        renderEditRows(list);
      });
      list.appendChild(li);
      paintRowMeta(r);
    });
    updateStats();
  }

  function updateStats() {
    const statsEl = main.querySelector('#edStats');
    if (!statsEl) return;
    const live = editState.rows.filter((r) => !r.deleted);
    const total = live.reduce((a, r) => a + (r.duration || 0), 0);
    statsEl.textContent = `${live.length} morceau${live.length > 1 ? 'x' : ''} · ${fmt(total)}`;
  }

  function triggerReplace(row, li) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/mpeg,audio/mp4,audio/flac,audio/aiff,audio/wav,audio/ogg,.mp3,.m4a,.flac,.aiff,.aif,.wav,.ogg';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      const progressBar = li.querySelector('.ed-progress');
      const progressFill = progressBar.querySelector('span');
      progressBar.hidden = false;
      try {
        const result = await replaceSongBinary({
          file,
          compilationId: id,
          songId: row.songId,
          onProgress: (p) => { progressFill.style.width = `${(p * 100).toFixed(0)}%`; },
        });
        row.duration = result.duration || 0;
        const liveT = songs.find((t) => t.songId === row.songId);
        if (liveT) liveT.duration = result.duration || 0;
        progressBar.hidden = true;
        li.querySelector('.dur').textContent = fmt(row.duration);
        updateStats();
      } catch (err) {
        progressBar.hidden = true;
        showEditError(`Échec du remplacement : ${err.message || err}`);
      }
    });
    input.click();
  }

  function showEditError(msg) {
    const errEl = main.querySelector('#edError');
    if (!errEl) return;
    errEl.textContent = msg;
    errEl.hidden = false;
  }

  async function deleteCurrentCompilation() {
    if (!confirm(`Supprimer définitivement « ${liveCompTitle} » et tous ses morceaux ?`)) return;
    const btn = main.querySelector('#deleteCompBtn');
    btn.disabled = true;
    btn.textContent = 'Suppression…';
    try {
      await deleteCompilation(id);
      removeCompilationLocal(id);
      navigate('/');
    } catch (err) {
      console.error('deleteCompilation', err);
      showEditError(`Échec de la suppression : ${err.message || err}`);
      btn.disabled = false;
      btn.textContent = '🗑 Supprimer la compilation';
    }
  }

  async function saveEdit() {
    const saveBtn = main.querySelector('#saveEdit');
    const cancelBtn = main.querySelector('#cancelEdit');
    saveBtn.disabled = true; cancelBtn.disabled = true;
    saveBtn.textContent = 'Enregistrement…';
    try {
      const batch = writeBatch(db);
      const compRef = doc(db, 'compilations', id);
      const trimmedTitle = (editState.title || '').trim();

      // Compilation title diff
      if (trimmedTitle && trimmedTitle !== comp.title) {
        batch.update(compRef, { title: trimmedTitle, updatedAt: serverTimestamp() });
      }

      const description = editState.descriptionEditor.getHTML();
      if (description.length > DESCRIPTION_MAX) {
        throw new Error(`description trop longue (${description.length} / ${DESCRIPTION_MAX} caractères)`);
      }
      if (description !== (comp.description || '')) {
        batch.update(compRef, { description, updatedAt: serverTimestamp() });
      }

      // Author reassignment (admin only — the dropdown isn't rendered for
      // non-admins so editState.author stays at its initial value).
      if (editState.author && editState.author !== comp.author) {
        batch.update(compRef, {
          author: editState.author,
          updatedAt: serverTimestamp(),
        });
      }

      // Compute new order for the surviving rows. (A row always has a songId
      // here — added tracks are persisted before Save, and Save is disabled
      // while any upload is still in flight — but guard defensively.)
      const surviving = editState.rows.filter((r) => !r.deleted && r.songId);
      let deletedDurationTotal = 0;
      let deletedCount = 0;

      // The field-level diffs we're about to commit, kept per song so the local
      // re-render below applies exactly what was written (a cleared region has
      // to read as cleared, not fall back to the pre-edit value).
      const patches = new Map();
      let artistChanged = false;

      surviving.forEach((r, i) => {
        const original = songs.find((t) => t.songId === r.songId);
        const songRef = doc(db, 'compilations', id, 'songs', r.songId);
        const update = {};
        if (original.order !== i) update.order = i;
        if ((r.title || '') !== (original.title || '')) update.title = r.title || null;
        if ((r.artist || '') !== (original.artist || '')) {
          update.artist = r.artist || null;
          artistChanged = true;
        }

        // Year + geo, editable by the author/admin. A change stamps `geoManual`
        // so the geo backfill/enrichment never overwrites the correction.
        // An untouched automatic proposal is written as the enrichment would
        // have; only a value the author typed is stamped manual.
        const yr = /^\d{4}$/.test(String(r.year).trim()) ? Number(r.year) : null;
        if (yr !== (original.year || null)) {
          update.year = yr;
          if (!r.yearAuto) update.yearManual = true;
        }
        const geoAccepted = r.geoAuto && r.geoSuggestion;
        if (geoAccepted && (r.artistCountryCode || '') !== (original.artistCountryCode || '')) {
          for (const k of ['artistCountry', 'artistCountryCode', 'artistRegion', 'artistRegionCode',
            'artistTown', 'geoSource', 'geoAlternatives', 'geoV']) {
            update[k] = r.geoSuggestion[k] ?? null;
          }
        } else if (!geoAccepted) {
          if ((r.artistCountryCode || '') !== (original.artistCountryCode || '')) {
            update.artistCountryCode = r.artistCountryCode || null;
            update.artistCountry = r.artistCountry || null;
          }
          if ((r.artistRegion || '') !== (original.artistRegion || '')) {
            update.artistRegion = r.artistRegion || null;
            // The paired code the lookup stored alongside the region — left
            // behind, it contradicts the region just cleared or rewritten.
            update.artistRegionCode = null;
          }
        }
        if (!geoAccepted && ('artistCountryCode' in update || 'artistCountry' in update || 'artistRegion' in update)) {
          update.geoManual = true;
          // Human answer — drop any provisional marker so the song stops being
          // flagged in /validate and re-resolved by the backfill.
          update.geoSource = 'manual';
          update.geoAlternatives = null;
        }
        if (Object.keys(update).length > 0) {
          patches.set(r.songId, update);
          batch.update(songRef, { ...update, updatedAt: serverTimestamp() });
        }
      });

      editState.rows
        .filter((r) => r.deleted)
        .forEach((r) => {
          batch.delete(doc(db, 'compilations', id, 'songs', r.songId));
          deletedDurationTotal += r.duration || 0;
          deletedCount += 1;
        });

      if (deletedCount > 0) {
        batch.update(compRef, {
          trackCount: increment(-deletedCount),
          totalDuration: increment(-deletedDurationTotal),
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();

      // Repair any stored durations an older transcode got wrong (the server
      // re-muxes the binaries and returns corrected per-song durations). Use
      // those when re-rendering. Non-fatal: a failure just leaves the originals.
      let fixedDurations = null;
      try {
        const res = await recomputeDurations(id);
        fixedDurations = res?.durations || null;
      } catch (e) {
        console.warn('recomputeDurations failed (non-fatal):', e);
      }

      // A renamed artist invalidates the duplicate chips on both sides — this
      // song's sameArtist list, and the lists of the songs that matched the name
      // it used to carry. Converge them server-side, then pull the chips back in
      // for the rows we're about to re-render. Non-fatal.
      let fixedDoublons = null;
      if (artistChanged) {
        try {
          await recomputeDoublons(id);
          fixedDoublons = new Map();
          await Promise.all(surviving.map(async (r) => {
            const snap = await getDoc(doc(db, 'compilations', id, 'songs', r.songId));
            if (snap.exists()) fixedDoublons.set(r.songId, snap.data().doublons || null);
          }));
        } catch (e) {
          console.warn('recomputeDoublons failed (non-fatal):', e);
        }
      }

      // Apply changes locally so we can stay on the page without a reload.
      if (trimmedTitle && trimmedTitle !== comp.title) {
        comp.title = trimmedTitle;
        liveCompTitle = trimmedTitle;
      }
      if (editState.author && editState.author !== comp.author) {
        comp.author = editState.author;
      }
      comp.description = description;
      upsertCompilationLocal(id, { description });
      songs = surviving.map((r, i) => {
        const original = songs.find((t) => t.songId === r.songId);
        const patch = patches.get(r.songId);
        // Mirror the write into the shared catalog too, so the player detail,
        // the map and /validate stop showing the pre-edit values in this session.
        if (patch) updateSongLocal(r.songId, patch);
        return {
          ...original,
          ...patch,
          order: i,
          title: r.title || 'Sans titre',
          artist: r.artist || '',
          duration: fixedDurations?.[r.songId] ?? r.duration,
          doublons: fixedDoublons?.has(r.songId) ? fixedDoublons.get(r.songId) : original.doublons,
        };
      });

      renderView();
    } catch (err) {
      console.error('saveEdit', err);
      showEditError(`Échec de l'enregistrement : ${err.message || err}`);
      saveBtn.disabled = false; cancelBtn.disabled = false;
      saveBtn.textContent = 'Enregistrer';
    }
  }

  renderView();
  const unsubCompLike = onCompLikeChange((compId) => { if (compId === id) renderCompLike(); });
  return () => {
    rxControls.forEach((c) => c.unsub());
    unsubCompLike();
    if (closeDescription) closeDescription();
  };
}
