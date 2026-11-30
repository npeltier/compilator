// Download a whole compilation as a zip of re-tagged MP3s, built in the browser.
//
// Stored MP3s are content-addressed and shared across compilations, so their
// tags can't carry one compilation's album/track number — we rewrite the ID3v2
// tag of each file on the fly (title, artist, album, album artist, n/N, year,
// cover, compilation flag), then zip them (no recompression) with the cover and
// an .m3u playlist.

import JSZip from 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm';
import { ID3Writer } from 'https://cdn.jsdelivr.net/npm/browser-id3-writer@6.4.0/+esm';
import { getDownloadURL, ref as storageRef } from 'https://www.gstatic.com/firebasejs/10.13.2/firebase-storage.js';
import { storage } from './firebase-init.js';
import { coverUrl } from './image-url.js';

const CONCURRENCY = 3;

// Strip characters that are invalid in file names on Windows/macOS/Linux.
export function safeFileName(s, max = 120) {
  const clean = String(s || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  return (clean.slice(0, max).trim()) || 'Sans titre';
}

export function trackFileName(n, total, artist, title) {
  const pad = String(n).padStart(Math.max(2, String(total).length), '0');
  return `${pad} - ${safeFileName([artist, title].filter(Boolean).join(' - '))}.mp3`;
}

export function seasonLabel(season) {
  return season === 'noel' ? 'Noël' : 'Été';
}

function coverExt(path, mime) {
  if (/png/i.test(mime || '')) return 'png';
  if (/webp/i.test(mime || '')) return 'webp';
  const m = /\.([a-z0-9]+)$/i.exec(path || '');
  return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

async function fetchBuffer(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return { buf: await resp.arrayBuffer(), type: resp.headers.get('content-type') || '' };
}

function tagMp3(buf, { title, artist, album, albumArtist, n, total, year, cover }) {
  const w = new ID3Writer(buf);
  w.setFrame('TIT2', title || 'Sans titre')
    .setFrame('TALB', album)
    .setFrame('TRCK', `${n}/${total}`)
    .setFrame('TCMP', '1');
  if (artist) w.setFrame('TPE1', [artist]);
  if (albumArtist) w.setFrame('TPE2', albumArtist);
  if (year) w.setFrame('TYER', Number(year));
  if (cover) {
    try {
      w.setFrame('APIC', { type: 3, data: cover, description: 'Cover' });
    } catch {
      // Unsupported image format for APIC: keep the tags, skip the embedded art.
    }
  }
  w.addTag();
  return w.arrayBuffer;
}

/**
 * Build and save the zip. `songs` must already be in compilation order.
 * `onProgress(done, total)` is called as tracks are fetched.
 */
export async function downloadCompilation({ comp, title, albumArtist, songs }, onProgress = () => {}) {
  const total = songs.length;
  const album = title || comp.title || 'Compilation';
  const year = comp.year || null;
  const zipName = `${safeFileName(`${album} (${seasonLabel(comp.season)}${year ? ` ${year}` : ''})`)}.zip`;

  const zip = new JSZip();
  let cover = null;
  if (comp.coverPath) {
    try {
      const url = await coverUrl(comp.coverPath);
      if (url) {
        const { buf, type } = await fetchBuffer(url);
        cover = buf;
        zip.file(`cover.${coverExt(comp.coverPath, type)}`, buf);
      }
    } catch (e) {
      console.warn('cover download failed (continuing without it):', e);
    }
  }

  const names = songs.map((s, i) => trackFileName(i + 1, total, s.artist, s.title));
  let done = 0;
  onProgress(0, total);
  let next = 0;
  async function worker() {
    while (next < total) {
      const i = next++;
      const s = songs[i];
      const url = await getDownloadURL(storageRef(storage, s.storagePath));
      const { buf } = await fetchBuffer(url);
      zip.file(names[i], tagMp3(buf, {
        title: s.title, artist: s.artist, album, albumArtist, n: i + 1, total, year, cover,
      }));
      done += 1;
      onProgress(done, total);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));

  const m3u = ['#EXTM3U', ...songs.flatMap((s, i) => [
    `#EXTINF:${Math.round(s.duration || 0) || -1},${[s.artist, s.title].filter(Boolean).join(' - ')}`,
    names[i],
  ])].join('\n');
  zip.file(`${safeFileName(album)}.m3u`, `${m3u}\n`);

  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = zipName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return zipName;
}
