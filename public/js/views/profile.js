// Profile view: edit displayName + avatar + password, browse own ❤️ likes.

import { icon } from '../icons.js';
import { logout } from '../auth-guard.js';
import { auth, db, storage } from '../firebase-init.js';
import {
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
} from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-auth.js';
import {
  doc,
  getDoc,
  setDoc,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-firestore.js';
import {
  ref as storageRef,
  uploadBytes,
} from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-storage.js';
import { coverUrl } from '../image-url.js';
import { MSE_PREF_KEY, MSE_PREF, MSE_SUPPORTED, MSE_ENABLED } from '../mse.js';
import {
  myEmojiSongIds,
  getMyEmojis,
  onChange as onReactionChange,
  toggleEmoji,
} from '../reactions.js';
import {
  likedCompilationIds,
  toggleCompLike,
  onChange as onCompLikeChange,
} from '../liked-compilations.js';
import {
  displayNameFor,
  authorSlug,
  firstPlaceCountries,
  getCompilation,
  isCompVisible,
  trackFromSongId,
  updateUserLocal,
} from '../catalog.js';
import { playQueue } from '../player.js';
import { avatarHTML, avatarUrl, invalidateAvatar, paintAvatars } from '../avatar.js';
import { loadCountryOptions, countryName } from '../countries.js';
import { countryShapeHTML } from '../country-shape.js';


function escape(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// A toggleable filter chip (optionally with an author avatar), mirroring the
// home view's author chips.
function mkAuthorChip(label, active, onClick, avatarEmail = null) {
  const a = document.createElement('a');
  a.className = 'chip' + (active ? ' active' : '');
  a.href = '#';
  a.setAttribute('role', 'button');
  a.setAttribute('aria-pressed', String(active));
  a.innerHTML = avatarEmail
    ? `${avatarHTML(avatarEmail, { size: 'xs' })}<span>${escape(label)}</span>`
    : escape(label);
  a.addEventListener('click', (e) => { e.preventDefault(); onClick(); });
  return a;
}

// Center-crop to square then scale to `size` × `size` JPEG; keeps avatars under
// ~30-40 KB which is sane for friends-and-family scale.
async function resizeToJpegBlob(file, size = 256, quality = 0.85) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const minDim = Math.min(img.width, img.height);
    const sx = (img.width - minDim) / 2;
    const sy = (img.height - minDim) / 2;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    canvas.getContext('2d').drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
    return new Promise((res, rej) => {
      canvas.toBlob((blob) => blob ? res(blob) : rej(new Error('toBlob failed')), 'image/jpeg', quality);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function mount(el) {
  const user = auth.currentUser;
  el.innerHTML = `
    <div class="shell-narrow">
      <p class="eyebrow">Profil</p>
      <h1>Qui tu es.</h1>
      <div id="firstCountriesWrap">
        <p style="color:var(--ink-faint);font-size:12px;margin:0 0 8px;">Tu es 1er en nombre de morceaux dans :</p>
        <div class="chip-row" id="firstCountries"></div>
      </div>

      <div id="error" class="error" hidden></div>
      <div id="ok" class="notice" hidden>Enregistré.</div>

      <div class="avatar-row" style="display:flex;align-items:center;gap:20px;margin-bottom:24px;">
        <div class="avatar avatar-lg placeholder" id="avatarPreview"></div>
        <div>
          <button type="button" class="btn-ghost" id="avatarPick">Changer l'avatar</button>
          <input type="file" id="avatarInput" accept="image/*" hidden>
          <p style="color:var(--ink-faint);font-size:12px;margin:8px 0 0;">Recadré et redimensionné en 256×256 avant envoi.</p>
          <div id="avatarStatus" style="font-size:12px;color:var(--ink-dim);margin-top:4px;"></div>
        </div>
      </div>
      <a href="#" id="logout">Déconnexion</a>
      <form id="form">
        <label for="email">Adresse e-mail</label>
        <input id="email" disabled>

        <label for="displayName" style="margin-top:24px;">Nom d'affichage</label>
        <input id="displayName" placeholder="Nicolas P." required>
        <p style="color:var(--ink-faint);font-size:12px;margin-top:6px;">
          Affiché comme auteur des compilations que tu envoies. Utilise la même forme que sur l'ancien site
          (ex. <i>Nicolas P.</i>, <i>François D.</i>, <i>Céline</i>) pour que les anciennes et nouvelles compilations se regroupent.
        </p>

        <button type="submit" class="btn-accent" style="margin-top:24px;">Enregistrer</button>
      </form>

      <section class="section" style="margin-top:64px;">
        <h3>Mes compilations aimées <span id="likedCompsCount" class="eyebrow" style="float:right"></span></h3>
        <div class="chip-row" id="likedCompsAuthors"></div>
        <div id="likedComps"></div>
        <div id="likedCompsEmpty" class="notice" hidden>Aucune compilation aimée pour l'instant. Mets un ❤️ depuis n'importe quelle compilation.</div>
      </section>

      <section class="section" style="margin-top:64px;">
        <h3>Mes réactions <span id="likesCount" class="eyebrow" style="float:right"></span></h3>
        <ul id="likes" class="likes-list scroll"></ul>
        <div id="likesEmpty" class="notice" hidden>Aucune réaction pour l'instant. Réagis à un morceau depuis n'importe quelle compilation.</div>
      </section>

      <section class="section" style="margin-top:64px;">
        <h3>Lecture</h3>
        <p style="color:var(--ink-faint);font-size:12px;margin:-4px 0 16px;">
          Le lecteur continu enchaîne les morceaux sans recharger le son (utile quand l'écran est éteint
          sur Android). Réglage propre à cet appareil, appliqué au prochain chargement de la page.
        </p>
        <label for="msePref">Lecteur continu</label>
        <select id="msePref">
          <option value="auto">Automatique (Chrome Android)</option>
          <option value="on">Toujours activé</option>
          <option value="off">Désactivé</option>
        </select>
        <p id="mseStatus" style="color:var(--ink-faint);font-size:12px;margin:8px 0 0;"></p>
      </section>

      <section class="section" style="margin-top:64px;">
        <h3>Discogs</h3>
        <p style="color:var(--ink-faint);font-size:12px;margin:-4px 0 16px;">
          Ton jeton Discogs personnel sert à enrichir les morceaux que tu envoies (bio de l'artiste,
          année et label du premier disque). Génères-en un sur
          <a href="https://www.discogs.com/settings/developers" target="_blank" rel="noopener">discogs.com/settings/developers</a>.
        </p>
        <div id="discogsError" class="error" hidden></div>
        <div id="discogsOk" class="notice" hidden>Jeton Discogs enregistré.</div>
        <form id="discogsForm">
          <label for="discogsToken">Jeton personnel</label>
          <input id="discogsToken" type="password" autocomplete="off">
          <button type="submit" class="btn-accent" style="margin-top:16px;">Enregistrer le jeton</button>
        </form>
      </section>

      <section class="section" style="margin-top:64px;">
        <h3>Mot de passe</h3>
        <p style="color:var(--ink-faint);font-size:12px;margin:-4px 0 16px;">
          Change le mot de passe qu'on t'a envoyé par mail.
        </p>
        <div id="pwdError" class="error" hidden></div>
        <div id="pwdOk" class="notice" hidden>Mot de passe mis à jour.</div>
        <form id="pwdForm">
          <label for="pwdCurrent">Mot de passe actuel</label>
          <input id="pwdCurrent" type="password" autocomplete="current-password" required>

          <label for="pwdNew" style="margin-top:16px;">Nouveau mot de passe</label>
          <input id="pwdNew" type="password" autocomplete="new-password" minlength="6" required>

          <label for="pwdConfirm" style="margin-top:16px;">Confirmer</label>
          <input id="pwdConfirm" type="password" autocomplete="new-password" minlength="6" required>

          <button type="submit" class="btn-accent" style="margin-top:24px;">Mettre à jour</button>
        </form>
      </section>
    </div>
  `;

  el.querySelector('#logout').addEventListener('click', (e) => { e.preventDefault(); logout(); });

  // ---- Lecture (continuous MSE player) ----
  const msePref = el.querySelector('#msePref');
  const mseStatus = el.querySelector('#mseStatus');
  msePref.value = localStorage.getItem(MSE_PREF_KEY) || 'auto';
  const paintMseStatus = () => {
    const pending = msePref.value !== MSE_PREF;
    mseStatus.textContent = !MSE_SUPPORTED
      ? 'Non pris en charge par ce navigateur : lecteur classique.'
      : pending
        ? 'Recharge la page pour appliquer.'
        : `Actuellement : ${MSE_ENABLED ? 'lecteur continu' : 'lecteur classique'}.`;
  };
  paintMseStatus();
  msePref.addEventListener('change', () => {
    if (msePref.value === 'auto') localStorage.removeItem(MSE_PREF_KEY);
    else localStorage.setItem(MSE_PREF_KEY, msePref.value);
    paintMseStatus();
  });

  const emailKey = user.email.toLowerCase();
  const userDocRef = doc(db, 'users', emailKey);
  const userDocSnap = await getDoc(userDocRef);
  const data = userDocSnap.exists() ? userDocSnap.data() : {};
  el.querySelector('#email').value = user.email;
  el.querySelector('#displayName').value = data.displayName || user.email.split('@')[0];

  renderFirstCountries().catch((err) => console.warn('firstCountries render failed', err));
  async function renderFirstCountries() {
    const wrap = el.querySelector('#firstCountries');
    const firsts = firstPlaceCountries(emailKey);
    if (!firsts.length) { el.querySelector('#firstCountriesWrap').remove(); return; }
    const options = await loadCountryOptions();
    const chips = await Promise.all(firsts.map(async ({ code, count }) => {
      const name = countryName(options, code) || code;
      const shape = await countryShapeHTML(code);
      return `<a href="/map?country=${escape(code)}" class="chip country-chip" title="1er · ${count} morceau${count > 1 ? 'x' : ''} · voir sur la carte">${shape}<span>${escape(name)}</span></a>`;
    }));
    wrap.innerHTML = chips.join('');
  }

  // ---- Avatar ----
  const avatarPreview = el.querySelector('#avatarPreview');
  const avatarInput = el.querySelector('#avatarInput');
  const avatarStatus = el.querySelector('#avatarStatus');
  async function paintAvatarPreview(path) {
    if (!path) {
      avatarPreview.classList.add('placeholder');
      avatarPreview.style.backgroundImage = '';
      avatarPreview.textContent = (el.querySelector('#displayName').value || '?')[0].toUpperCase();
      return;
    }
    avatarPreview.classList.remove('placeholder');
    avatarPreview.textContent = '';
    const url = await avatarUrl(path);
    if (url) avatarPreview.style.backgroundImage = `url(${url})`;
  }
  paintAvatarPreview(data.avatarPath || null);

  el.querySelector('#avatarPick').addEventListener('click', () => avatarInput.click());
  avatarInput.addEventListener('change', async () => {
    const file = avatarInput.files?.[0];
    avatarInput.value = '';
    if (!file) return;
    avatarStatus.textContent = 'Traitement…';
    try {
      const blob = await resizeToJpegBlob(file);
      avatarStatus.textContent = 'Envoi…';
      const path = `avatars/${emailKey}.jpg`;
      invalidateAvatar(path);
      // Long cache lifetime is safe: a re-upload rotates the download token, so
      // getDownloadURL yields a fresh URL that bypasses the cached bytes.
      await uploadBytes(storageRef(storage, path), blob, {
        contentType: 'image/jpeg',
        cacheControl: 'public, max-age=31536000',
      });
      await setDoc(userDocRef, { avatarPath: path, updatedAt: serverTimestamp() }, { merge: true });
      updateUserLocal(emailKey, { avatarPath: path });
      window.dispatchEvent(new CustomEvent('profile-updated'));
      avatarStatus.textContent = 'Avatar mis à jour.';
      // Force a fresh fetch since the URL token changed.
      const url = await avatarUrl(path);
      if (url) {
        // Cache-bust by appending a hash to the URL — needed because uploadBytes
        // doesn't always rotate the download token in the emulator.
        avatarPreview.style.backgroundImage = `url(${url}#${Date.now()})`;
        avatarPreview.classList.remove('placeholder');
        avatarPreview.textContent = '';
      }
    } catch (err) {
      console.error('avatar upload', err);
      avatarStatus.textContent = `Échec : ${err.message || err}`;
    }
  });

  el.querySelector('#form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = el.querySelector('#error');
    const okEl = el.querySelector('#ok');
    errEl.hidden = true; okEl.hidden = true;
    const displayName = el.querySelector('#displayName').value.trim();
    if (!displayName) return;
    try {
      await setDoc(userDocRef, { displayName, updatedAt: serverTimestamp() }, { merge: true });
      updateUserLocal(emailKey, { displayName });
      window.dispatchEvent(new CustomEvent('profile-updated'));
      okEl.hidden = false;
    } catch (err) {
      errEl.textContent = err.message; errEl.hidden = false;
    }
  });

  // ---- Discogs token (stored in the owner-only /users/{email}/private/discogs) ----
  const discogsDocRef = doc(db, 'users', emailKey, 'private', 'discogs');
  const discogsInput = el.querySelector('#discogsToken');
  getDoc(discogsDocRef).then((snap) => {
    if (snap.exists() && snap.data().token) discogsInput.placeholder = '•••••••• (enregistré)';
    else discogsInput.placeholder = 'Colle ton jeton ici';
  }).catch(() => { discogsInput.placeholder = 'Colle ton jeton ici'; });

  el.querySelector('#discogsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = el.querySelector('#discogsError');
    const okEl = el.querySelector('#discogsOk');
    errEl.hidden = true; okEl.hidden = true;
    const token = discogsInput.value.trim();
    if (!token) { errEl.textContent = 'Colle un jeton à enregistrer.'; errEl.hidden = false; return; }
    try {
      await setDoc(discogsDocRef, { token, updatedAt: serverTimestamp() }, { merge: true });
      discogsInput.value = '';
      discogsInput.placeholder = '•••••••• (enregistré)';
      okEl.hidden = false;
    } catch (err) {
      errEl.textContent = err.message; errEl.hidden = false;
    }
  });

  const likesEl = el.querySelector('#likes');
  const emptyEl = el.querySelector('#likesEmpty');
  const countEl = el.querySelector('#likesCount');

  function renderLikes() {
    likesEl.innerHTML = '';
    // Every song the user has reacted to, with any emoji (not just ❤️).
    const ids = myEmojiSongIds().filter((id) => trackFromSongId(id));
    countEl.textContent = ids.length ? `${ids.length} morceau${ids.length > 1 ? 'x' : ''}` : '';
    emptyEl.hidden = ids.length > 0;
    ids.forEach((songId, i) => {
      const t = trackFromSongId(songId);
      const emojis = [...getMyEmojis(songId)];
      const li = document.createElement('li');
      li.innerHTML = `
        <button class="play-btn play-btn--sm lk-play" title="Jouer à partir d'ici" aria-label="Jouer à partir d'ici">${icon('play')}</button>
        <div class="lk-meta">
          <div class="title">${escape(t.title)}</div>
          <div class="artist">${escape(t.artist)} ${t.compilationId ? `· <a href="/c/${t.compilationId}">${escape(t.compilationTitle)}</a>` : ''}</div>
        </div>
        <div class="lk-emojis">
          ${emojis.map((e) => `<button class="lk-emo" data-emoji="${escape(e)}" title="Retirer ${escape(e)}" aria-label="Retirer ${escape(e)}">${e}</button>`).join('')}
        </div>
      `;
      li.querySelector('.lk-play').addEventListener('click', () => {
        const queue = ids.map((sid) => trackFromSongId(sid)).filter(Boolean);
        playQueue(queue, { startIndex: i, sourceLabel: 'Mes réactions' });
      });
      li.querySelectorAll('.lk-emo').forEach((b) => {
        b.addEventListener('click', () => toggleEmoji(songId, b.dataset.emoji));
      });
      likesEl.appendChild(li);
    });
  }
  renderLikes();
  const unsub = onReactionChange(renderLikes);

  // ---- Liked compilations ----
  const likedCompsEl = el.querySelector('#likedComps');
  const likedCompsAuthorsEl = el.querySelector('#likedCompsAuthors');
  const likedCompsEmptyEl = el.querySelector('#likedCompsEmpty');
  const likedCompsCountEl = el.querySelector('#likedCompsCount');
  // Author filter for the liked-compilations grid (empty = no constraint).
  const selectedLikedAuthors = new Set();

  function renderLikedComps() {
    // Drop ids whose compilation is no longer in the catalog (deleted).
    const all = likedCompilationIds().map(getCompilation).filter(isCompVisible)
      .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
    likedCompsCountEl.textContent = all.length ? `${all.length} compilation${all.length > 1 ? 's' : ''}` : '';
    likedCompsEmptyEl.hidden = all.length > 0;

    // Distinct authors among liked comps; prune selections that no longer apply.
    const authors = [...new Set(all.map((c) => c.author).filter(Boolean))]
      .sort((a, b) => displayNameFor(a).localeCompare(displayNameFor(b), 'fr'));
    for (const a of [...selectedLikedAuthors]) if (!authors.includes(a)) selectedLikedAuthors.delete(a);

    // Per-author filter chips — only worth showing when likes span >1 author.
    likedCompsAuthorsEl.innerHTML = '';
    if (authors.length > 1) {
      likedCompsAuthorsEl.appendChild(mkAuthorChip('Tout', selectedLikedAuthors.size === 0, () => {
        selectedLikedAuthors.clear();
        renderLikedComps();
      }));
      authors.forEach((email) => likedCompsAuthorsEl.appendChild(mkAuthorChip(
        displayNameFor(email),
        selectedLikedAuthors.has(email),
        () => {
          selectedLikedAuthors.has(email) ? selectedLikedAuthors.delete(email) : selectedLikedAuthors.add(email);
          renderLikedComps();
        },
        email,
      )));
    }

    const comps = selectedLikedAuthors.size
      ? all.filter((c) => selectedLikedAuthors.has(c.author))
      : all;

    likedCompsEl.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'cover-grid';
    comps.forEach((c) => {
      const card = document.createElement('div');
      card.className = 'cover-card';
      const firstChar = (c.title || '?')[0].toUpperCase();
      card.innerHTML = `
        <a class="cover-card-art" href="/c/${c.id}">
          <div class="art ${c.coverPath ? '' : 'placeholder'}">${c.coverPath ? '' : firstChar}</div>
          <div class="title">${escape(c.title)}</div>
        </a>
        <a class="cover-card-author" href="/author/${authorSlug(c.author)}" title="Voir le profil de ${escape(displayNameFor(c.author))}">
          ${avatarHTML(c.author, { size: 'xs' })}
          <span class="author">${escape(displayNameFor(c.author))}</span>
        </a>
        <button class="lk-unlike" title="Retirer le ❤️" aria-label="Retirer">❤️</button>
      `;
      card.querySelector('.lk-unlike').addEventListener('click', () => toggleCompLike(c.id));
      grid.appendChild(card);
      if (c.coverPath) {
        coverUrl(c.coverPath).then((url) => { if (url) card.querySelector('.art').style.backgroundImage = `url(${url})`; });
      }
    });
    likedCompsEl.appendChild(grid);
    paintAvatars(likedCompsEl);
    paintAvatars(likedCompsAuthorsEl);
  }
  renderLikedComps();
  const unsubCompLike = onCompLikeChange(renderLikedComps);

  // ---- Password change ----
  el.querySelector('#pwdForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = el.querySelector('#pwdError');
    const okEl = el.querySelector('#pwdOk');
    errEl.hidden = true; okEl.hidden = true;
    const curEl = el.querySelector('#pwdCurrent');
    const newEl = el.querySelector('#pwdNew');
    const confEl = el.querySelector('#pwdConfirm');
    const current = curEl.value;
    const next = newEl.value;
    const confirm = confEl.value;
    if (next.length < 6) {
      errEl.textContent = 'Mot de passe trop court (6 caractères minimum).';
      errEl.hidden = false;
      return;
    }
    if (next !== confirm) {
      errEl.textContent = 'Les deux nouveaux mots de passe ne correspondent pas.';
      errEl.hidden = false;
      return;
    }
    try {
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, current));
      await updatePassword(user, next);
      curEl.value = ''; newEl.value = ''; confEl.value = '';
      okEl.hidden = false;
    } catch (err) {
      const code = err.code || '';
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        errEl.textContent = 'Mot de passe actuel incorrect.';
      } else if (code === 'auth/weak-password') {
        errEl.textContent = 'Mot de passe trop court (6 caractères minimum).';
      } else if (code === 'auth/requires-recent-login') {
        errEl.textContent = 'Connecte-toi à nouveau puis réessaie.';
      } else {
        errEl.textContent = err.message || String(err);
      }
      errEl.hidden = false;
    }
  });

  return () => { unsub(); unsubCompLike(); };
}
