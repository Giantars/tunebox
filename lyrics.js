'use strict';
/* Lyrics from LRCLIB (free, no key). Found lyrics are kept in their own database,
   so they work offline and never touch the music library's storage. */
const LYRICS_API = 'https://lrclib.net/api';
const LYRICS_RETRY_MS = 7 * 864e5;   // look again for songs that had no lyrics
const LYRICS_LEAD = 0.15;            // highlight a line just before it is sung
const LYRICS_HOLD_MS = 4000;         // leave the list alone after the listener scrolls it

const LyricsDB = (() => {
  let opening = null;
  function open() {
    if (!opening) {
      opening = new Promise((res, rej) => {
        const r = indexedDB.open('tunebox-lyrics', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('lyrics');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      opening.catch(() => { opening = null; });
    }
    return opening;
  }
  async function run(mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('lyrics', mode), req = fn(t.objectStore('lyrics'));
      t.oncomplete = () => res(req.result);
      t.onerror = t.onabort = () => rej(t.error);
    });
  }
  return {
    get: id => run('readonly', s => s.get(id)),
    put: (id, record) => run('readwrite', s => s.put(record, id)),
    del: id => run('readwrite', s => s.delete(id)),
  };
})();

/* ---------------- Reading LRC ---------------- */
function parseLRC(text) {
  const lines = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{2}(?:[.:]\d{1,3})?)\]/g)];
    if (!stamps.length) continue;
    const words = raw.replace(/\[[^\]]*\]/g, '').replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').replace(/\s+/g, ' ').trim();
    for (const s of stamps) lines.push({ t: +s[1] * 60 + parseFloat(s[2].replace(':', '.')), x: words });
  }
  lines.sort((a, b) => a.t - b.t);
  // An empty line marks an instrumental break. Show it only when it lasts long enough to notice.
  const kept = lines.filter((line, i) => line.x || (lines[i + 1] && lines[i + 1].t - line.t >= 4));
  if (kept.length && kept[0].x && kept[0].t >= 6) kept.unshift({ t: 0, x: '' });
  return kept.some(line => line.x) ? kept : [];
}

/* ---------------- Finding the right song ---------------- */
function lyricsQuery(track) {
  const c = canon(track);
  const title = titleWithoutFeatured(cleanLookupTitle(c.title));
  const artist = realArtistName(c.artist || '') ? c.artist : '';
  const seconds = curTrack()?.id === c.id ? dur() : c.duration || 0;
  return { title, artist, lead: trackArtistNames(c)[0] || artist, album: c.album || '', seconds, key: norm(title) + '|' + norm(artist) };
}
const LYRICS_VARIANTS = ['remix', 'live', 'acoustic', 'instrumental', 'karaoke', 'sped up', 'slowed'];
function sameRecording(result, q) {
  const variants = value => LYRICS_VARIANTS.filter(v => new RegExp('\\b' + v + '\\b', 'i').test(value)).join();
  return !!norm(q.title) && norm(cleanLookupTitle(result.trackName)) === norm(q.title)
    && artistCreditMatches(q.lead, result.artistName)
    && variants(result.trackName) === variants(q.title);
}
// Timed lyrics from a different edit drift, so they are only used when the length agrees.
function lyricsRecord(result, q) {
  if (result.instrumental) return { state: 'instrumental' };
  const gap = q.seconds && result.duration ? Math.abs(result.duration - q.seconds) : Infinity;
  const lines = gap <= 3 ? parseLRC(result.syncedLyrics) : [];
  if (lines.length) return { state: 'synced', lines };
  const text = (result.plainLyrics || parseLRC(result.syncedLyrics).map(l => l.x).join('\n')).trim();
  return text ? { state: 'plain', text } : null;
}
async function fetchLyrics(q) {
  if (!q.title || !q.artist) return { state: 'none' };
  const params = { track_name: q.title, artist_name: q.artist };
  if (q.seconds) params.duration = Math.round(q.seconds);
  if (q.album) params.album_name = q.album;
  let exact = null;
  try { exact = lyricsRecord(await fetchJSON(`${LYRICS_API}/get?${new URLSearchParams(params)}`), q); }
  catch (e) { if (e.message !== 'HTTP 404') throw e; }
  if (exact && exact.state !== 'plain') return exact;
  const results = await fetchJSON(`${LYRICS_API}/search?${new URLSearchParams({ track_name: q.title, artist_name: q.lead })}`);
  const rank = { synced: 0, plain: 1, instrumental: 2 };
  const found = (Array.isArray(results) ? results : []).filter(r => sameRecording(r, q))
    .sort((a, b) => Math.abs(a.duration - q.seconds) - Math.abs(b.duration - q.seconds))
    .map(r => lyricsRecord(r, q)).filter(Boolean).sort((a, b) => rank[a.state] - rank[b.state])[0];
  return (found?.state === 'synced' ? found : exact || found) || { state: 'none' };
}
const lyricsLoading = new Map();
async function loadLyrics(track, force = false) {
  const q = lyricsQuery(track);
  let saved = null;
  try { saved = await LyricsDB.get(track.id); } catch (e) { console.warn('lyrics storage', e); }
  // Corrected song details make an older answer unreliable.
  const current = saved && saved.key === q.key;
  if (current && !force && (saved.state !== 'none' || Date.now() - saved.at < LYRICS_RETRY_MS)) return saved;
  const fallback = state => (current && saved.state !== 'none' ? saved : { state });
  if (!settings.lyrics) return fallback('off');
  if (!navigator.onLine) return fallback('offline');
  if (lyricsLoading.has(track.id)) return lyricsLoading.get(track.id);
  const task = (async () => {
    try {
      const record = { ...await fetchLyrics(q), key: q.key, at: Date.now(), shift: current ? saved.shift || 0 : 0 };
      try { await LyricsDB.put(track.id, record); } catch (e) { console.warn('lyrics storage', e); }
      return record;
    } catch (e) { console.warn('lyrics', e); return fallback('error'); }
    finally { lyricsLoading.delete(track.id); }
  })();
  lyricsLoading.set(track.id, task);
  return task;
}

/* ---------------- Panel ---------------- */
let lyricsView = { id: null, record: null, index: -1 };
let lyricsTimer = null, lyricsHold = 0, lyricsScrollFrame = 0;
const lyricsVisible = () => S.showLyrics && $('#np').classList.contains('open') && !document.hidden;

function lyricsMessage(record) {
  if (!record) return ['Finding lyrics…', '', ''];
  return {
    none: ['No lyrics for this one', 'LRCLIB does not have this song yet.', 'Look again'],
    instrumental: ['Instrumental', 'Nothing to sing along to. Enjoy it.', ''],
    offline: ["You're offline", 'Lyrics you have opened before still work without a connection.', ''],
    error: ["Couldn't load lyrics", 'The lyrics service did not answer.', 'Try again'],
    off: ['Lyrics are off', 'Turn on Find lyrics online in Settings.', ''],
  }[record.state];
}
function lyricsHTML(record) {
  if (record?.state === 'synced') {
    const shift = record.shift || 0;
    return `<div class="lyrics-lines">${record.lines.map((l, i) => `<button class="lyric${l.x ? '' : ' lyric-break'}" data-act="lyric" data-i="${i}"${l.x ? '' : ' aria-label="Instrumental break"'}>${l.x ? esc(l.x) : '<i></i><i></i><i></i>'}</button>`).join('')}</div>
      <footer class="lyrics-foot"><span>Lyrics from LRCLIB</span><span class="lyrics-shift"><button data-act="lyrics-shift" data-by="-0.5" aria-label="Show lyrics earlier">−</button><output aria-label="Lyrics timing">${shift ? (shift > 0 ? '+' : '−') + Math.abs(shift).toFixed(1) + ' s' : 'In time'}</output><button data-act="lyrics-shift" data-by="0.5" aria-label="Show lyrics later">+</button></span></footer>`;
  }
  if (record?.state === 'plain') return `<div class="lyrics-plain">${esc(record.text)}</div><footer class="lyrics-foot"><span>Lyrics from LRCLIB. No timing for this version.</span></footer>`;
  const [title, detail, retry] = lyricsMessage(record);
  return `<div class="lyrics-message" role="status"><b>${title}</b>${detail ? `<p>${detail}</p>` : ''}${retry ? `<button class="pill" data-act="lyrics-retry">${retry}</button>` : ''}</div>`;
}
function paintLyrics() {
  const panel = $('#npLyrics');
  cancelLyricsScroll();
  panel.innerHTML = lyricsHTML(lyricsView.record);
  panel.scrollTop = 0;
  lyricsView.index = -1; lyricsHold = 0;
  tickLyrics(true);
}
function openLyrics(track, force = false) {
  const view = lyricsView = { id: track.id, record: null, index: -1 };
  // A saved copy arrives within a frame or two; avoid flashing the loading text.
  const slow = setTimeout(() => { if (lyricsView === view && !view.record) paintLyrics(); }, 120);
  $('#npLyrics').innerHTML = '';
  loadLyrics(track, force).then(record => {
    clearTimeout(slow);
    if (lyricsView !== view) return;
    view.record = record; paintLyrics();
  });
}
function renderLyrics() {
  const t = curTrack(), button = $('#btnLyrics');
  button.classList.toggle('on', S.showLyrics);
  button.setAttribute('aria-expanded', String(S.showLyrics));
  $('#np').classList.toggle('lyrics-open', S.showLyrics);
  $('#npLyrics').classList.toggle('hidden', !S.showLyrics);
  if (!t || !lyricsVisible()) { clearTimeout(lyricsTimer); cancelLyricsScroll(); syncWakeLock(); return; }
  if (lyricsView.id !== t.id) openLyrics(t);
  else tickLyrics(true);
  syncWakeLock();
}
// Runs on playback progress, plus one timer aimed at the next line. No animation loop.
function tickLyrics(jump = false) {
  clearTimeout(lyricsTimer);
  const record = lyricsView.record;
  if (record?.state !== 'synced' || !lyricsVisible() || lyricsView.id !== curTrack()?.id) return;
  const loaded = hasRealSrc() || (curIsYT() && ytLoaded());
  const now = (loaded ? engTime() : S.restorePos) - (record.shift || 0) + LYRICS_LEAD, lines = record.lines;
  let index = lyricsView.index;
  if (index >= lines.length || (index >= 0 && lines[index].t > now)) index = -1;
  while (index + 1 < lines.length && lines[index + 1].t <= now) index++;
  if (index !== lyricsView.index || jump) {
    const buttons = $('#npLyrics .lyrics-lines')?.children;
    if (!buttons) return;
    buttons[lyricsView.index]?.classList.remove('now');
    buttons[lyricsView.index]?.removeAttribute('aria-current');
    lyricsView.index = index;
    buttons[index]?.classList.add('now');
    buttons[index]?.setAttribute('aria-current', 'true');
    if (performance.now() > lyricsHold) scrollLyrics(buttons[Math.max(0, index)], jump);
  }
  const next = lines[index + 1];
  if (next && engPlaying() && next.t - now < 1) lyricsTimer = setTimeout(tickLyrics, Math.max(15, (next.t - now) * 1000));
}
function cancelLyricsScroll() {
  cancelAnimationFrame(lyricsScrollFrame); lyricsScrollFrame = 0;
  delete $('#npLyrics').dataset.autoScroll;
}
function scrollLyrics(line, jump) {
  const panel = $('#npLyrics');
  cancelLyricsScroll();
  const from = panel.scrollTop, limit = panel.scrollHeight - panel.clientHeight;
  const to = Math.max(0, Math.min(limit, line.offsetTop + line.offsetHeight / 2 - panel.clientHeight * .4));
  if (jump || matchMedia('(prefers-reduced-motion:reduce)').matches) { panel.scrollTop = to; return; }
  // Marked so a tap during this movement still counts as a tap (interactions.js).
  panel.dataset.autoScroll = '1';
  let start = 0;
  const step = time => {
    start ||= time;
    const p = Math.min(1, (time - start) / 420);
    panel.scrollTop = from + (to - from) * (1 - Math.pow(1 - p, 3));
    if (p < 1) lyricsScrollFrame = requestAnimationFrame(step);
    else cancelLyricsScroll();
  };
  lyricsScrollFrame = requestAnimationFrame(step);
}
function holdLyrics() { cancelLyricsScroll(); lyricsHold = performance.now() + LYRICS_HOLD_MS; }
for (const type of ['touchstart', 'touchmove', 'wheel', 'pointerdown']) document.querySelector('#npLyrics').addEventListener(type, holdLyrics, { passive: true });

function seekToLyric(index) {
  const record = lyricsView.record, line = record?.lines?.[index];
  if (!line) return;
  const at = Math.max(0, line.t + (record.shift || 0));
  if (hasRealSrc() || (curIsYT() && ytLoaded())) { engSeek(at); if (!engPlaying()) togglePlay(); }
  else playIndex(S.qi, { seek: at });
  lyricsHold = 0;
}
async function shiftLyrics(by) {
  const { id, record } = lyricsView;
  if (record?.state !== 'synced') return;
  record.shift = Math.max(-10, Math.min(10, Math.round(((record.shift || 0) + by) * 10) / 10));
  const shift = record.shift;
  $('#npLyrics .lyrics-shift output').textContent = shift ? (shift > 0 ? '+' : '−') + Math.abs(shift).toFixed(1) + ' s' : 'In time';
  tickLyrics();
  try { await LyricsDB.put(id, record); } catch (e) { console.warn('lyrics storage', e); }
}
function togglePlayerPanel(name) {
  S.showLyrics = name === 'lyrics' && !S.showLyrics;
  S.showQueue = name === 'queue' && !S.showQueue;
  renderQueue(); renderLyrics();
}
// After 30 seconds of a song, keep its lyrics for offline use.
let lyricsKeptFor = null;
function keepLyricsAhead(position) {
  const current = curTrack();
  if (!current || lyricsKeptFor === current.id || position < 30) return;
  lyricsKeptFor = current.id;
  const track = canon(current);
  if (settings.lyrics && settings.autoSave && navigator.onLine && ownMusic(track)) loadLyrics(track);
}

/* Keep the screen on only while lyrics are open and moving. */
let wakeLock = null, wakeLockPending = false;
async function syncWakeLock() {
  if (!navigator.wakeLock) return;
  const want = () => lyricsVisible() && engPlaying() && lyricsView.record?.state === 'synced';
  if (!want()) { const held = wakeLock; wakeLock = null; held?.release().catch(() => {}); return; }
  if (wakeLock || wakeLockPending) return;
  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!want()) { lock.release().catch(() => {}); return; }
    wakeLock = lock;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
  } catch { /* Low Power Mode can refuse this. */ }
  finally { wakeLockPending = false; }
}
document.addEventListener('visibilitychange', renderLyrics);
