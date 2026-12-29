// Browser end-to-end test for the continuous (MediaSource) player used on
// Chrome Android. Emulates a Pixel 7 so the app takes the stream path, then
// checks that a whole queue plays through ONE media pipeline: the element's
// `src` is set once and never reloaded across auto-advance, next/prev or a seek
// — that reload is what leaves Android 17 silent with the screen off.
//
// Seeds real MP3s (synthesized with ffmpeg) plus a trailing WAV that must fall
// back to a classic src swap.
//
// Prerequisites: emulator suite running + seeded login user. Run with:
//   npm run test:e2e:player-mse

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import admin from 'firebase-admin';
import { chromium, devices } from 'playwright';

process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
process.env.FIREBASE_STORAGE_EMULATOR_HOST ||= '127.0.0.1:9199';
const PROJECT = process.env.GCLOUD_PROJECT || 'demo-compilator';
const HOSTING = process.env.HOSTING_URL || 'http://localhost:5050';
const EMAIL = 'peltier.nicolas@gmail.com';
const PASSWORD = 'password';

const COMP = { id: 'ptestMseComp', title: 'PTEST Stream Mix' };
const MP3_SECONDS = 30;
const SONGS = [
  { title: 'PTEST Stream A', artist: 'Anouk', kind: 'mp3' },
  { title: 'PTEST Stream B', artist: 'Basile', kind: 'mp3' },
  { title: 'PTEST Stream C', artist: 'Celeste', kind: 'mp3' },
  { title: 'PTEST Stream D', artist: 'Dorian', kind: 'wav' },
];

const step = (l) => console.log(`\n→ ${l}`);
const ok = (m) => console.log(`  ✓ ${m}`);

admin.initializeApp({ projectId: PROJECT, storageBucket: `${PROJECT}.appspot.com` });
const db = admin.firestore();
const bucket = admin.storage().bucket();
const FV = admin.firestore.FieldValue;
const uploadedPaths = [];

// Constant-bitrate MP3 tone with an ID3v2 tag (ffmpeg writes one by default).
function sineMp3(freq) {
  return execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${MP3_SECONDS}`,
    '-ac', '1', '-ar', '44100', '-b:a', '64k', '-metadata', 'title=ptest', '-f', 'mp3', 'pipe:1',
  ], { maxBuffer: 10 * 1024 * 1024 });
}

function sineWav(freq, seconds = 2, sampleRate = 8000) {
  const n = Math.floor(seconds * sampleRate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.2 * 32767), 44 + i * 2);
  return buf;
}

async function writeSeed() {
  await db.collection('compilations').doc(COMP.id).set({
    title: COMP.title, author: 'ptest-author@example.com', season: 'ete', year: 2025, status: 'published',
    trackCount: SONGS.length, totalDuration: 3 * MP3_SECONDS + 2,
    createdAt: FV.serverTimestamp(), updatedAt: FV.serverTimestamp(),
  });
  let order = 1;
  for (const s of SONGS) {
    const mp3 = s.kind === 'mp3';
    const storagePath = `store/ptest/${COMP.id}-${order}.${s.kind}`;
    await bucket.file(storagePath).save(mp3 ? sineMp3(300 + order * 60) : sineWav(700), {
      metadata: { contentType: mp3 ? 'audio/mpeg' : 'audio/wav' }, resumable: false,
    });
    uploadedPaths.push(storagePath);
    await db.collection('compilations').doc(COMP.id).collection('songs').doc(`${COMP.id}_s${order}`).set({
      title: s.title, artist: s.artist, album: COMP.id, order, storagePath,
      duration: mp3 ? MP3_SECONDS : 2, addedAt: FV.serverTimestamp(),
    });
    order += 1;
  }
}

async function removeSeed() {
  const ref = db.collection('compilations').doc(COMP.id);
  const songs = await ref.collection('songs').get();
  await Promise.all(songs.docs.map((s) => s.ref.delete()));
  await ref.delete().catch(() => {});
  await Promise.all(uploadedPaths.map((p) => bucket.file(p).delete().catch(() => {})));
}

async function run() {
  step('seed a compilation: 3 MP3 tracks + 1 WAV');
  await removeSeed();
  await writeSeed();
  ok(`seeded ${COMP.title}`);

  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  await context.addInitScript(() => {
    // Small appends so a track takes many chunks (exercises frame splits).
    localStorage.setItem('compilator.mse.chunk', String(16 * 1024));
    // Track every media reload of the player's element.
    const orig = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...a) {
      if (!window.__el) {
        window.__el = this;
        window.__loads = 0;
        this.addEventListener('loadstart', () => { window.__loads += 1; });
      }
      return orig.apply(this, a);
    };
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  const title = () => page.$eval('#pb-title', (e) => e.textContent.trim());
  const waitTitle = (t, timeout = 20000) => page.waitForFunction((x) => document.querySelector('#pb-title')?.textContent.trim() === x, t, { timeout });
  const waitAdvancing = () => page.waitForFunction(() => {
    const el = window.__el;
    if (!el || el.paused) return false;
    const t = el.currentTime;
    return new Promise((r) => setTimeout(() => r(el.currentTime > t + 0.2), 400));
  }, null, { timeout: 20000 });
  const pipeline = () => page.evaluate(() => ({ src: window.__el.src, loads: window.__loads }));
  const journal = () => page.evaluate(() => JSON.parse(localStorage.getItem('compilator.diag.v1') || '[]').map((e) => e.ev));

  try {
    step('log in on a Pixel 7');
    await page.goto(`${HOSTING}/login.html`);
    await page.fill('#email', EMAIL);
    await page.fill('#password', PASSWORD);
    await page.click('button[type=submit]');
    await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
    ok('logged in');

    step('"Tout écouter" → the queue plays through a MediaSource');
    await page.goto(`${HOSTING}/c/${COMP.id}`);
    await page.click('#playAll');
    await waitTitle('PTEST Stream A');
    await waitAdvancing();
    let first = await pipeline();
    assert.ok(first.src.startsWith('blob:'), `MediaSource object URL, got ${first.src}`);
    ok(`playing A from ${first.src.slice(0, 30)}…`);

    step('seek near the end of A (expanded player scrubber) → still A, same pipeline');
    await page.click('.player-bar');
    await page.waitForSelector('.player-full:not([hidden])');
    const scrubTo = (v) => page.$eval('#pf-scrub', (el, x) => { el.value = String(x); el.dispatchEvent(new Event('input', { bubbles: true })); }, v);
    const curText = () => page.$eval('#pf-cur', (e) => e.textContent);
    await scrubTo(900);
    await page.waitForFunction(() => /^0:2[7-9]$/.test(document.querySelector('#pf-cur')?.textContent || ''), null, { timeout: 5000 });
    assert.equal(await title(), 'PTEST Stream A');
    assert.deepEqual(await pipeline(), first, 'same src, no loadstart across the seek');
    ok(`seeked to ${await curText()}`);

    step('A ends → B starts by itself, no media reload');
    await waitTitle('PTEST Stream B');
    await waitAdvancing();
    assert.match(await curText(), /^0:0[0-3]$/, 'B time restarts near 0:00');
    assert.deepEqual(await pipeline(), first, 'same src, no loadstart across the auto-advance');
    ok('auto-advance A → B on the same pipeline');

    step('next → C, prev → B, still the same pipeline');
    await page.click('#pf-next');
    await waitTitle('PTEST Stream C');
    await waitAdvancing();
    await page.click('#pf-prev');
    await waitTitle('PTEST Stream B');
    await waitAdvancing();
    assert.match(await curText(), /^0:0[0-3]$/, 'B restarts from the top');
    assert.deepEqual(await pipeline(), first, 'same src, no loadstart across next/prev');
    ok('next/prev on the same pipeline');

    step('reload mid-B → session restored onto a fresh stream, play resumes');
    await page.waitForFunction(() => /^0:0[2-9]$/.test(document.querySelector('#pf-cur')?.textContent || ''), null, { timeout: 15000 });
    await page.waitForTimeout(1600); // let the throttled persist() save the position
    await page.reload();
    await waitTitle('PTEST Stream B');
    await page.click('#pb-play');
    await waitAdvancing();
    await page.click('.player-bar');
    await page.waitForSelector('.player-full:not([hidden])');
    assert.match(await curText(), /^0:0[2-9]$|^0:1\d$/, 'resumed near the saved position');
    first = await pipeline();
    assert.ok(first.src.startsWith('blob:'), 'restored onto a MediaSource');
    ok(`resumed B at ${await curText()}`);

    step('B → C → the WAV track D falls back to a classic src swap, then the queue ends');
    await scrubTo(950);
    await waitTitle('PTEST Stream C');
    await waitAdvancing();
    await scrubTo(950);
    await waitTitle('PTEST Stream D');
    await waitAdvancing();
    const wav = await pipeline();
    assert.ok(wav.src !== first.src && wav.loads > first.loads, `D plays through a classic src swap, got ${JSON.stringify(wav)}`);
    await page.waitForTimeout(2500); // the journal reaches localStorage every 2s
    const evs = await journal();
    assert.ok(evs.includes('mse-advance') && evs.includes('mse-not-mp3'), `journal logs the stream advance and the fallback: ${[...new Set(evs)].join(',')}`);
    await page.waitForFunction(() => document.querySelector('.player-bar')?.hidden === true, null, { timeout: 15000 });
    ok('WAV fallback played, player stopped at the end of the queue');

    step('profile → "Lecture" set to Désactivé → after reload the classic player is used');
    await page.goto(`${HOSTING}/profile`);
    await page.waitForSelector('#msePref');
    assert.equal(await page.$eval('#msePref', (e) => e.value), 'auto');
    assert.match(await page.textContent('#mseStatus'), /lecteur continu/);
    await page.selectOption('#msePref', 'off');
    assert.match(await page.textContent('#mseStatus'), /Recharge/);
    assert.equal(await page.evaluate(() => localStorage.getItem('compilator.mse')), 'off');
    await page.goto(`${HOSTING}/c/${COMP.id}`);
    await page.click('#playAll');
    await waitTitle('PTEST Stream A');
    await waitAdvancing();
    const classic = await pipeline();
    await page.click('#pb-next');
    await waitTitle('PTEST Stream B');
    await waitAdvancing();
    assert.ok((await pipeline()).loads > classic.loads, 'track change reloads the media element (classic player)');
    ok('switch off → classic src swaps');

    assert.deepEqual(pageErrors, [], `no page errors: ${pageErrors.join(' | ')}`);
  } catch (err) {
    await page.waitForTimeout(2500).catch(() => {});
    const tail = await page.evaluate(() => JSON.parse(localStorage.getItem('compilator.diag.v1') || '[]')
      .filter((e) => e.ev !== 'tick' && e.ev !== 'a:progress').slice(-40)
      .map((e) => `${e.ev}${e.data ? JSON.stringify(e.data) : ''} @${e.a?.t}`)).catch(() => []);
    console.log(`journal tail:\n  ${tail.join('\n  ')}`);
    throw err;
  } finally {
    await browser.close();
    await removeSeed();
  }
}

run()
  .then(() => { console.log('\n✅ player-mse e2e passed'); process.exit(0); })
  .catch((err) => { console.error('\n❌ player-mse e2e FAILED\n', err); process.exit(1); });
