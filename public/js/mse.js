// Continuous playback through ONE media pipeline (Media Source Extensions).
//
// Why: on Chrome Android, every `audio.src` change tears down the element's
// media pipeline and opens a new audio output. On recent Android (seen on a
// Galaxy S25 / Android 17) an output opened while the screen is off stays
// silent, while the element happily reports "playing". So instead of swapping
// `src` per track, the element is attached once to a MediaSource and the MP3
// bytes of consecutive tracks are appended back to back into one SourceBuffer
// (`sequence` mode: each append continues where the previous one ended). Track
// changes become positions on a single timeline — the output is never reopened.
//
// The timeline is a list of segments, one per queued track:
//   base  = timeline time of the track's t=0 (approximate after a mid-track start)
//   start = timeline time where its appended data begins
//   end   = timeline time where its data ends (null while still being appended)
// Only ~AHEAD_SEC ahead / ~BEHIND_SEC behind the playhead is kept buffered, so
// long tracks fit Chrome's SourceBuffer quota.

const UA = navigator.userAgent;
export const MSE_PREF_KEY = 'compilator.mse';
// 'auto' (Chrome Android only) | 'on' (any browser that supports it) | 'off'.
// Read once at load: a change applies on the next page load.
export const MSE_PREF = ['on', 'off'].includes(localStorage.getItem(MSE_PREF_KEY))
  ? localStorage.getItem(MSE_PREF_KEY) : 'auto';
export const MSE_SUPPORTED = !!window.MediaSource && MediaSource.isTypeSupported('audio/mpeg');
export const MSE_AUTO = /Android/i.test(UA) && /Chrome\/\d/.test(UA);
export const MSE_ENABLED = MSE_SUPPORTED
  && (MSE_PREF === 'on' || (MSE_PREF === 'auto' && MSE_AUTO));

const AHEAD_SEC = 60;
const BEHIND_SEC = 20;
const CHUNK = Number(localStorage.getItem('compilator.mse.chunk')) || 256 * 1024;

export class NotMp3Error extends Error {
  constructor() { super('not an MP3 stream'); this.name = 'NotMp3Error'; }
}

// Where the audio frames start (after an ID3v2 tag), and check it is MPEG audio.
async function probe(src) {
  if (src.dataStart != null) return;
  const head = new Uint8Array(await src.read(0, 10));
  let dataStart = 0;
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) { // "ID3"
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    dataStart = 10 + size + ((head[5] & 0x10) ? 10 : 0);
  }
  const sync = dataStart ? new Uint8Array(await src.read(dataStart, dataStart + 2)) : head;
  if (sync[0] !== 0xff || (sync[1] & 0xe0) !== 0xe0) throw new NotMp3Error();
  src.dataStart = dataStart;
}

/**
 * hooks:
 *   open(idx)       → Promise<{ size, read(a, b) → Promise<ArrayBuffer> } | null> (null: no such track)
 *   durationOf(idx) → seconds from metadata (0 if unknown)
 *   onAdvance(idx)  → the playhead crossed into another track's segment
 *   log(ev, data)   → diagnostics
 */
export function createStream(audio, hooks) {
  let ms = null;
  let sb = null;
  let msUrl = null;
  let segs = [];
  let current = -1;    // queue index of the segment under the playhead
  let gen = 0;         // bumped by start()/detach(): stale async work bails out
  let horizon = 0;     // furthest timeline time ever appended (new starts go past it)
  let closed = false;  // endOfStream() called: the queue is fully appended
  let pumping = false;
  let starting = 0;    // start() in flight: it owns the feed, tick/pump/jumpTo stand by
  let opChain = Promise.resolve();

  const attached = () => !!ms && audio.src === msUrl && ms.readyState !== 'closed';
  const bufferedEnd = () => {
    const b = sb?.buffered;
    return b?.length ? b.end(b.length - 1) : 0;
  };
  const waitIdle = () => (sb.updating
    ? new Promise((r) => sb.addEventListener('updateend', r, { once: true }))
    : Promise.resolve());

  // SourceBuffer operations are async and must not overlap: chain them.
  function op(fn) {
    const run = opChain.then(async () => {
      await waitIdle();
      await new Promise((resolve, reject) => {
        const done = () => { off(); resolve(); };
        const fail = () => { off(); reject(new Error('SourceBuffer error')); };
        const off = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', fail); };
        sb.addEventListener('updateend', done);
        sb.addEventListener('error', fail);
        try { fn(); } catch (err) { off(); reject(err); }
      });
    });
    opChain = run.catch(() => {});
    return run;
  }

  async function attach() {
    if (attached()) return;
    if (msUrl) URL.revokeObjectURL(msUrl);
    ms = new MediaSource();
    msUrl = URL.createObjectURL(ms);
    segs = []; current = -1; horizon = 0; closed = false; opChain = Promise.resolve();
    const open = new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
    audio.src = msUrl;
    await open;
    sb = ms.addSourceBuffer('audio/mpeg');
    if (sb.mode !== 'sequence') sb.mode = 'sequence';
    hooks.log?.('mse-attach');
  }

  function detach() {
    gen += 1;
    if (msUrl) URL.revokeObjectURL(msUrl);
    ms = null; sb = null; msUrl = null; segs = []; current = -1;
  }

  const segAt = (t) => {
    let s = null;
    for (const x of segs) if (x.start <= t + 0.05) s = x;
    return s;
  };

  // Append the next chunk of the segment being fed; queue the following track
  // once it's fully in. Returns false when there's nothing left to append.
  async function feedOnce(g) {
    const seg = segs[segs.length - 1];
    if (!seg || seg.end != null) return false;
    const a = seg.pos;
    const b = Math.min(seg.src.size, a + CHUNK);
    const data = await seg.src.read(a, b);
    if (g !== gen) return false;
    try {
      await op(() => sb.appendBuffer(data));
    } catch (err) {
      if (err?.name !== 'QuotaExceededError') throw err;
      await evict(true);
      if (g !== gen) return false;
      await op(() => sb.appendBuffer(data));
    }
    if (g !== gen) return false;
    seg.pos = b;
    horizon = Math.max(horizon, bufferedEnd());
    if (b < seg.src.size) return true;

    seg.end = bufferedEnd();
    let src = null;
    try {
      src = await hooks.open(seg.idx + 1);
      if (src) await probe(src);
    } catch (err) {
      hooks.log?.('mse-next-fail', { idx: seg.idx + 1, msg: String(err?.message || err).slice(0, 120) });
      src = null; // the element ends here; the player's `ended` path takes over
    }
    if (g !== gen) return false;
    if (src) {
      segs.push({ idx: seg.idx + 1, base: seg.end, start: seg.end, end: null, src, pos: 0 });
      return true;
    }
    await opChain; // let the last append settle
    await waitIdle();
    if (g !== gen) return false;
    if (ms.readyState === 'open') ms.endOfStream();
    closed = true;
    return false;
  }

  // Drop what's well behind the playhead (or everything before it, under quota
  // pressure). Never once the stream is closed: remove() would reopen it and
  // the element would no longer fire `ended`.
  async function evict(force = false) {
    if (closed) return;
    const b = sb.buffered;
    if (!b.length) return;
    const cut = audio.currentTime - (force ? 1 : BEHIND_SEC);
    if (b.start(0) < cut - (force ? 0 : 10)) await op(() => sb.remove(0, cut));
  }

  async function pump() {
    if (pumping || starting || !attached()) return;
    pumping = true;
    const g = gen;
    try {
      while (g === gen && attached()) {
        await evict();
        if (bufferedEnd() - audio.currentTime > AHEAD_SEC) break;
        if (!(await feedOnce(g))) break;
      }
    } catch (err) {
      hooks.log?.('mse-pump-fail', { name: err?.name, msg: String(err?.message || err).slice(0, 120) });
    } finally {
      pumping = false;
    }
  }

  // Called on every timeupdate: follow the playhead across segments, keep feeding.
  function tick() {
    if (starting || !attached()) return;
    const s = segAt(audio.currentTime);
    if (s && s.idx !== current) {
      current = s.idx;
      segs = segs.filter((x) => x === s || x.start > s.start);
      hooks.onAdvance(s.idx);
    }
    pump();
  }

  /** Play queue[idx] from `offset` seconds on the same pipeline. Resolves
   *  true once its first data is in and the playhead is on it. */
  async function start(idx, offset = 0) {
    const g = ++gen;
    starting += 1;
    let ok = false;
    try {
      ok = await startFeed(g, idx, offset);
      return ok;
    } finally {
      starting -= 1;
      if (ok && g === gen) pump();
    }
  }

  async function startFeed(g, idx, offset) {
    await attach();
    const src = await hooks.open(idx);
    if (!src) throw new Error('track unavailable');
    await probe(src);
    if (g !== gen) return false;
    await opChain;
    if (g !== gen) return false;
    await waitIdle();
    if (ms.readyState === 'open') sb.abort(); // drop any half-parsed frame from the old feed
    if (sb.buffered.length) await op(() => sb.remove(0, Infinity));
    if (g !== gen) return false;
    closed = false;
    const t0 = Math.ceil(Math.max(horizon, audio.currentTime || 0)) + 1;
    sb.timestampOffset = t0;
    const dur = hooks.durationOf(idx);
    const usable = src.size - src.dataStart;
    const pos = offset > 0 && dur > 0
      ? Math.min(src.size - 1, src.dataStart + Math.floor((usable * offset) / dur))
      : 0;
    segs = [{ idx, base: t0 - offset, start: t0, end: null, src, pos }];
    hooks.log?.('mse-start', { idx, offset: Math.round(offset), t0 });
    current = idx;
    await feedOnce(g);
    if (g !== gen) return false;
    audio.currentTime = t0;
    return true;
  }

  /** Jump to an already-buffered track (typically the next one). */
  function jumpTo(idx) {
    if (starting || !attached()) return false;
    const s = segs.find((x) => x.idx === idx);
    if (!s) return false;
    const b = sb.buffered;
    let buffered = false;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= s.start + 0.05 && s.start < b.end(i)) buffered = true;
    if (!buffered) return false;
    hooks.log?.('mse-jump', { idx, at: Math.round(s.start) });
    current = idx;
    segs = segs.filter((x) => x.start >= s.start);
    audio.currentTime = s.start;
    pump();
    return true;
  }

  const currentSeg = () => segs.find((x) => x.idx === current) || null;

  return {
    get active() { return attached() && current >= 0; },
    /** The element is (or was until an error) playing from our MediaSource. */
    owns: () => !!msUrl && audio.src === msUrl,
    start,
    jumpTo,
    tick,
    detach,
    /** The queue was replaced: forget its segments (the pipeline stays). */
    reset() { gen += 1; segs = []; current = -1; },
    /** Time within the current track. */
    time() {
      const s = currentSeg();
      return s ? Math.max(0, audio.currentTime - s.base) : 0;
    },
    duration() {
      const s = currentSeg();
      if (!s) return 0;
      return hooks.durationOf(s.idx) || (s.end != null ? s.end - s.base : 0);
    },
    /** Seek within the current track; refeeds from an estimated byte offset if
     *  the target isn't buffered. */
    seek(t) {
      const s = currentSeg();
      if (!s) return;
      const target = s.base + Math.max(0, t);
      hooks.log?.('mse-seek', { idx: s.idx, t: Math.round(t), target: Math.round(target) });
      const b = sb.buffered;
      for (let i = 0; i < b.length; i++) {
        if (target >= b.start(i) && target < b.end(i) && target >= s.start && (s.end == null || target < s.end)) {
          audio.currentTime = target;
          return;
        }
      }
      start(s.idx, t).catch((err) => hooks.log?.('mse-seek-fail', { msg: String(err?.message || err).slice(0, 120) }));
    },
  };
}
