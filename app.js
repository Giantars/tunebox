'use strict';
/* Tunebox — personal music player PWA.
   Sources: YouTube (official player), Google Drive and your own files.
   Own music is auto-saved to IndexedDB; YouTube uses its online video player. */

const MAX_SAVE_BYTES = 80 * 1024 * 1024;
// Public browser OAuth client; no client secret belongs in this app.
const GOOGLE_CLIENT_ID = '333776787164-f32a3sslenqrhrj9fiirscaab02db2ol.apps.googleusercontent.com';

const $ = (s, r = document) => r.querySelector(s);
let pageScroll = document.querySelector('#pageScroll');
function scrollPageTo(left, top) {
  const options = typeof left === 'object' ? { behavior: 'instant', ...left } : { left, top, behavior: 'instant' };
  pageScroll.scrollTo(options);
}
function stopPageMotion() {
  scrollPageTo(0, pageScroll.scrollTop);
}
function resetPageScroll() {
  // A new page gets a new scroll surface. Native deceleration on the previous
  // surface cannot carry over and move the next page after its first frame.
  const next = pageScroll.cloneNode(false);
  next.classList.add('entering'); // A short fade shows that the page changed.
  next.appendChild(document.querySelector('#view'));
  pageScroll.replaceWith(next);
  pageScroll = next;
}
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = s => {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const m = Math.floor(s / 60), x = String(s % 60).padStart(2, '0');
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const fmtBytes = b => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' KB';
const hue = id => { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const shuffleArr = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const store = {
  get(k, d) { try { const v = localStorage.getItem('tb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tb.' + k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};

/* ---------------- IndexedDB ---------------- */
const DB = (() => {
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('tunebox', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('tracks', { keyPath: 'id' });
        d.createObjectStore('blobs');
        d.createObjectStore('playlists', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(name, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(name, mode);
      const req = fn(t.objectStore(name));
      let out;
      if (req) req.onsuccess = () => { out = req.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('transaction aborted'));
    });
  }
  return {
    get: (n, k) => tx(n, 'readonly', s => s.get(k)),
    put: (n, v, k) => tx(n, 'readwrite', s => (k === undefined ? s.put(v) : s.put(v, k))),
    del: (n, k) => tx(n, 'readwrite', s => s.delete(k)),
    all: n => tx(n, 'readonly', s => s.getAll()),
    keys: n => tx(n, 'readonly', s => s.getAllKeys()),
    putMany: (n, arr) => tx(n, 'readwrite', s => { arr.forEach(v => s.put(v)); return null; }),
  };
})();

/* ---------------- State ---------------- */
const S = {
  tracks: new Map(),        // id -> canonical track object (persisted)
  cached: new Set(),        // ids with audio stored on the phone
  downloading: new Set(),
  playlists: [],
  queue: [], orig: null, qi: -1,
  pn: 0,                    // how many "Play next" songs are lined up after the current one
  shuffle: store.get('shuffle', false),
  repeat: store.get('repeat', 'off'),   // off | all | one
  tab: 'home', sub: null,
  source: ['youtube', 'mine'].includes(store.get('source', 'mine')) ? store.get('source', 'mine') : 'mine',
  q: '', results: [], searching: false, searchErr: '',
  lists: {},
  showQueue: false, showLyrics: false, libraryTrail: [],
  restorePos: 0,
};
// Replace separately pasted client IDs without removing music or library data.
// A token issued to a different client must not survive the configuration change.
if (store.get('gClientId', '') !== GOOGLE_CLIENT_ID) {
  store.set('gClientId', GOOGLE_CLIENT_ID);
  store.set('gdTok', null);
  store.set('gdState', '');
}
const APPEARANCES = ['dark', 'forest', 'meteor', 'zoro', 'sophie'];
const WALLPAPERS = { zoro: 'assets/zoro-official.webp', sophie: 'assets/sophie-stars.webp' };
const settings = {
  autoplay: store.get('autoplay', true),
  autoSave: store.get('autoSave', true),
  ytKey: store.get('ytKey', ''),
  gClientId: GOOGLE_CLIENT_ID,
  gFolder: store.get('gFolder', 'Tunebox'),
  lookup: store.get('lookup', true),
  lyrics: store.get('lyrics', true),
  appearance: APPEARANCES.includes(store.get('appearance', 'meteor')) ? store.get('appearance', 'meteor') : 'meteor',
  skyMotion: store.get('skyMotion', true),
  wallpaperBrightness: Math.max(35, Math.min(120, Number(store.get('wallpaperBrightness', 100)) || 100)),
};

function applyAppearance(theme = settings.appearance, brightness = settings.wallpaperBrightness, motion = settings.skyMotion) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty('--wallpaper-brightness', brightness / 100);
  document.documentElement.dataset.skyMotion = motion ? 'on' : 'off';
  $('meta[name="theme-color"]').content = { forest: '#f1f3ef', meteor: '#101522', zoro: '#18131b', sophie: '#171827' }[theme] || '#101012';
  const wallpaper = $('#animeWallpaper'), src = WALLPAPERS[theme];
  if (src) { if (wallpaper.getAttribute('src') !== src) wallpaper.src = src; }
  else wallpaper.removeAttribute('src');
}
applyAppearance();

const audio = $('#audio');
const artUrls = new Map();   // id -> object URL for stored artwork
const decodedArtSources = new Set();

function canon(t) { return S.tracks.get(t.id) || t; }
function curTrack() { return S.queue[S.qi] || null; }
async function saveTrack(t) {
  S.tracks.set(t.id, t);
  try { await DB.put('tracks', t); } catch (e) { console.warn('saveTrack', e); }
}

/* ---------------- Sources ---------------- */
function streamUrl(t) { return t.audio || ''; }
async function fetchJSON(url, ms = 15000) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) {
      let msg = 'HTTP ' + r.status;
      try {
        const j = await r.json();
        const reason = j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason;
        if (reason === 'quotaExceeded') msg = 'Daily YouTube search limit reached. It resets tomorrow; saved songs still play.';
        else if (reason === 'keyInvalid' || /API key not valid/i.test(j.error && j.error.message)) msg = 'YouTube key is not valid. Check it in Settings.';
        else if (j.error && j.error.message) msg = j.error.message.replace(/<[^>]+>/g, '');
      } catch { /* non-JSON error body */ }
      throw new Error(msg);
    }
    return await r.json();
  } catch (e) {
    throw e.name === 'AbortError' ? new Error('timed out') : e;
  } finally { clearTimeout(tm); }
}
/* YouTube: official Data API for search + official IFrame player for playback (video stays visible). */
const YTAPI = 'https://www.googleapis.com/youtube/v3';
function decodeEntities(s) { const d = document.createElement('textarea'); d.innerHTML = s || ''; return d.value; }
function isoDur(s) {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(s || '');
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}
function fromYouTube(v) {
  const sn = v.snippet || {};
  let title = decodeEntities(sn.title);
  let artist = decodeEntities(sn.channelTitle).replace(/\s*-\s*Topic$/i, '').replace(/\s*VEVO$/i, '').trim();
  title = title.replace(/\s*[([](official|lyric|lyrics|audio|video|music video|visuali[sz]er|clip officiel|videoclip|4k|hd)[^)\]]*[)\]]/gi, '').trim();
  const parts = title.split(/\s[-–—|]\s/);
  if (parts.length >= 2) { artist = parts[0].trim(); title = parts.slice(1).join(' - ').trim(); }
  const th = sn.thumbnails || {};
  return {
    id: 'yt:' + v.id, source: 'youtube', rid: v.id, title: title || 'Untitled', artist: artist || 'YouTube', album: '',
    duration: isoDur(v.contentDetails && v.contentDetails.duration),
    art: (th.high || th.medium || th.default || {}).url || '',
  };
}
function ytCacheGet(k) {
  const c = store.get('ytc', {});
  const e = c[k];
  return e && e.exp > Date.now() ? e.v : null;
}
function ytCacheSet(k, v, ms) {
  const c = store.get('ytc', {});
  c[k] = { v, exp: Date.now() + ms };
  const keys = Object.keys(c);
  if (keys.length > 60) keys.sort((a, b) => c[a].exp - c[b].exp).slice(0, keys.length - 60).forEach(x => delete c[x]);
  store.set('ytc', c);
}
async function searchYouTube(q) {
  const key = encodeURIComponent(settings.ytKey);
  const ck = (q || '#top').toLowerCase();
  const hit = ytCacheGet(ck);
  if (hit) return hit;
  let items;
  if (q) {
    // search = 100 quota units; results are cached for 7 days so repeat searches are free
    const s = await fetchJSON(`${YTAPI}/search?part=snippet&type=video&videoEmbeddable=true&videoSyndicated=true&videoCategoryId=10&maxResults=25&q=${encodeURIComponent(q)}&key=${key}`);
    const ids = (s.items || []).map(i => i.id && i.id.videoId).filter(Boolean);
    if (!ids.length) return [];
    const v = await fetchJSON(`${YTAPI}/videos?part=snippet,contentDetails,status&id=${ids.join(',')}&key=${key}`);
    const byId = new Map((v.items || []).map(x => [x.id, x]));
    items = ids.map(id => byId.get(id)).filter(Boolean);
  } else {
    const region = ((navigator.language || 'en-US').split('-')[1] || 'US').toUpperCase();
    const v = await fetchJSON(`${YTAPI}/videos?part=snippet,contentDetails,status&chart=mostPopular&videoCategoryId=10&maxResults=30&regionCode=${region}&key=${key}`);
    items = v.items || [];
  }
  const out = items.filter(x => !x.status || x.status.embeddable !== false).map(fromYouTube);
  ytCacheSet(ck, out, q ? 7 * 864e5 : 6 * 36e5);
  return out;
}

let yt = null, ytApiP = null, ytState = -1, ytTimer = null;
function ytApi() {
  if (ytApiP) return ytApiP;
  ytApiP = new Promise((res, rej) => {
    if (window.YT && window.YT.Player) return res();
    window.onYouTubeIframeAPIReady = () => res();
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { ytApiP = null; rej(new Error('YouTube player failed to load')); };
    document.head.appendChild(s);
  });
  return ytApiP;
}
async function ytLoad(t, tok, seek) {
  try { await ytApi(); } catch (e) { toast(e.message); return; }
  if (tok !== playToken) return;
  const start = Math.floor(seek || 0);
  if (!yt) {
    yt = new YT.Player('ytPlayer', {
      width: '100%', height: '100%', videoId: t.rid,
      playerVars: { playsinline: 1, autoplay: 1, rel: 0, start },
      events: {
        onReady: e => { if (curIsYT()) e.target.playVideo(); },
        onStateChange: onYtState,
        onError: onYtError,
      },
    });
  } else {
    yt.loadVideoById({ videoId: t.rid, startSeconds: start });
  }
}
function onYtState(e) {
  ytState = e.data;
  clearInterval(ytTimer);
  if (e.data === 1) { forgetPastSleepTimer(); ytTimer = setInterval(updateProgress, 500); setStatus(''); }
  if (e.data === 3) setStatus('Loading…');
  if (e.data === 0 && curIsYT() && !sleepAfterSong()) next(true);
  renderPlayState();
}
function onYtError(e) {
  if (!curIsYT()) return;
  const blocked = e.data === 101 || e.data === 150 || e.data === 153;
  const ipHost = /^\d+\.\d+\.\d+\.\d+$/.test(location.hostname);
  if (blocked && ipHost) {
    // YouTube refuses label videos on bare-IP pages; skipping would just burn through the whole queue.
    ytStop();
    toast('YouTube blocks videos on IP addresses. Open Tunebox from its web address instead.');
    return;
  }
  toast(blocked ? `This video can't play outside YouTube (code ${e.data}). Skipped.` : `YouTube error ${e.data}. Skipped.`);
  next(true);
}
function ytStop() { if (yt && yt.pauseVideo) { try { yt.pauseVideo(); } catch { /* ignore */ } } clearInterval(ytTimer); }

/* engine helpers: route controls to <audio> or the YouTube player */
function curIsYT() { const t = curTrack(); return !!t && t.source === 'youtube'; }
function ytLoaded() { return !!(yt && yt.getVideoData && yt.getVideoData() && yt.getVideoData().video_id === (curTrack() || {}).rid); }
function engPlaying() { return curIsYT() ? ytState === 1 || ytState === 3 : hasRealSrc() && !audio.paused; }
function engPause() { if (curIsYT()) ytStop(); else audio.pause(); }
function engTime() { return curIsYT() ? (yt && yt.getCurrentTime ? yt.getCurrentTime() || 0 : 0) : audio.currentTime; }
function engSeek(s) { if (curIsYT()) { if (yt && yt.seekTo) yt.seekTo(s, true); } else audio.currentTime = s; }

/* ---------------- Offline cache ---------------- */
const dlQueue = [];
let dlBusy = false;
function cacheTrack(t, front = false) {
  if (!t || t.source === 'local' || t.source === 'youtube' || S.cached.has(t.id) || S.downloading.has(t.id) || !navigator.onLine) return;
  S.downloading.add(t.id);
  front ? dlQueue.unshift(t) : dlQueue.push(t);
  refreshRows();
  pumpDl();
}
async function pumpDl() {
  if (dlBusy) return;
  dlBusy = true;
  while (dlQueue.length) {
    const t = dlQueue.shift();
    try { await doCache(t); notePlaylistDownload(t.id, null); }
    catch (e) {
      console.warn('save failed', t.title, e);
      notePlaylistDownload(t.id, e);
      if (e && e.name === 'QuotaExceededError') toast('Phone storage full — remove some downloads');
      if (e && (e.message === 'DRIVE_AUTH' || e.name === 'QuotaExceededError')) dlQueue.splice(0).forEach(x => { S.downloading.delete(x.id); notePlaylistDownload(x.id, e); });
    }
    S.downloading.delete(t.id);
    refreshPlaylistDownloads();
    refreshRows();
    renderPlayer();
  }
  dlBusy = false;
}
function fetchAudio(t, signal) {
  if (t.source === 'drive') return gdFetch(`${GDAPI}/files/${encodeURIComponent(t.rid)}?alt=media`, { signal });
  const url = streamUrl(t);
  if (!url) return Promise.reject(new Error('This song is not available from the current music sources.'));
  return fetch(url, { signal });
}
// Download a song. Returns its Blob; stores it on the phone when doStore. Parallel calls share one download.
const inflight = new Map();
function doCache(t, { store: doStore = true } = {}) {
  if (inflight.has(t.id)) return inflight.get(t.id).then(async blob => {
    // A manual download can join a playback-only fetch. Keep that download
    // request even when the original fetch was started with auto-save off.
    if (doStore && !S.cached.has(t.id)) {
      const buf = await blob.arrayBuffer(), c = canon(t);
      await DB.put('blobs', { buf, type: blob.type, size: buf.byteLength }, t.id);
      Object.assign(c, { saved: Date.now(), size: buf.byteLength });
      S.cached.add(t.id); await saveTrack(c); notePlaylistDownload(t.id, null);
      if (c.art && !c.hasArt) queueArtworkSave(c);
      requestPersist();
    }
    return blob;
  });
  const p = (async () => {
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), 180000);
    let buf, type;
    try {
      const r = await fetchAudio(t, ac.signal);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const len = +r.headers.get('content-length') || 0;
      if (len > MAX_SAVE_BYTES) throw new Error('too big');
      type = r.headers.get('content-type') || 'audio/mpeg';
      if (!type.startsWith('audio/')) type = guessType(t.title + '.' + (t.ext || 'mp3'));
      buf = await r.arrayBuffer();
    } finally { clearTimeout(tm); }
    if (buf.byteLength < 20000) throw new Error('response too small');
    if (buf.byteLength > MAX_SAVE_BYTES) throw new Error('too big');
    const blob = new Blob([buf], { type });
    const c = canon(t);
    if (c.source === 'drive' && !c.tagged) await applyTags(c, blob);
    if (doStore) {
      await DB.put('blobs', { buf, type, size: buf.byteLength }, t.id);
      Object.assign(c, { saved: Date.now(), size: buf.byteLength });
      S.cached.add(t.id);
      if (c.art && !c.hasArt) queueArtworkSave(c);
      notePlaylistDownload(t.id, null);
      requestPersist();
    }
    await saveTrack(c);
    return blob;
  })();
  inflight.set(t.id, p);
  p.then(() => inflight.delete(t.id), () => inflight.delete(t.id));
  return p;
}
const artworkJobs = [];
const artworkPending = new Set(), artworkDownloads = new Map(), artworkMemory = new Map();
let artworkWorkers = 0, artworkMemoryBytes = 0;
function prioritizeArtworkJobs() {
  const playing = curTrack()?.id;
  const priority = job => job.id === playing ? 2 : visibleCoverIds.has(job.id) ? 1 : 0;
  artworkJobs.sort((a, b) => priority(b) - priority(a));
}
function queueArtworkSave(c) {
  if (!c?.art || c.hasArt || c.artFailed || !S.cached.has(c.id)) return;
  const key = c.id + '|' + c.art;
  if (artworkPending.has(key)) return;
  artworkPending.add(key); artworkJobs.push({ id: c.id, url: c.art, key });
  prioritizeArtworkJobs(); pumpArtworkSaves();
}
function pumpArtworkSaves() {
  if (!navigator.onLine) return;
  while (artworkWorkers < 2 && artworkJobs.length) {
    const job = artworkJobs.shift(), c = S.tracks.get(job.id);
      if (!c || c.art !== job.url || c.hasArt || !S.cached.has(c.id)) { artworkPending.delete(job.key); continue; }
    artworkWorkers++;
    (async () => {
      try {
        const saved = await storeArtFromUrl(c);
        if (saved && S.tracks.has(c.id) && c.art === job.url) { await saveTrack(c); refreshLookupTrack(c); }
      } finally {
        artworkWorkers--; artworkPending.delete(job.key);
        updateLookupStatus(); pumpArtworkSaves();
      }
    })().catch(e => console.warn('artwork cache', e));
  }
}
async function artworkBytes(url) {
  if (artworkMemory.has(url)) {
    const data = artworkMemory.get(url); artworkMemory.delete(url); artworkMemory.set(url, data); return data;
  }
  if (artworkDownloads.has(url)) return artworkDownloads.get(url);
  const request = (async () => {
    const ac = new AbortController(), timeout = setTimeout(() => ac.abort(), 7000);
    try {
      const response = await fetch(url, { signal: ac.signal });
      if (!response.ok) throw new Error('Artwork unavailable');
      const data = { buf: await response.arrayBuffer(), type: response.headers.get('content-type') || 'image/jpeg' };
      if (data.buf.byteLength <= 4 * 1024 * 1024) {
        artworkMemory.set(url, data); artworkMemoryBytes += data.buf.byteLength;
        while (artworkMemoryBytes > 4 * 1024 * 1024 || artworkMemory.size > 16) {
          const oldest = artworkMemory.keys().next().value;
          artworkMemoryBytes -= artworkMemory.get(oldest).buf.byteLength; artworkMemory.delete(oldest);
        }
      }
      return data;
    } finally { clearTimeout(timeout); }
  })();
  artworkDownloads.set(url, request);
  request.then(() => artworkDownloads.delete(url), () => artworkDownloads.delete(url));
  return request;
}
async function storeArtFromUrl(c) {
  const url = c.art;
  try {
    const data = await artworkBytes(url);
    if (!S.tracks.has(c.id) || c.art !== url || !S.cached.has(c.id)) return false;
    await DB.put('blobs', data, c.id + '#art');
    if (!S.tracks.has(c.id) || c.art !== url) return false;
    c.hasArt = true;
    return true;
  } catch { return false; } // The remote cover still displays when offline saving fails.
}
// Read ID3 title/artist/album/cover from a downloaded Drive song.
async function applyTags(c, blob) {
  c.tagged = 1;
  const tags = await readTags(blob);
  const exactCatalog = c.metadataSource === 'drive-catalog';
  if (tags.title && !exactCatalog) { c.title = tags.title; c.named = 'tags'; }
  if (tags.artist && !exactCatalog) { c.artist = tags.artist; c.artistCredits = tags.artistCredits || null; }
  if (tags.album && !exactCatalog) c.album = tags.album;
  for (const key of ['albumArtist', 'trackNumber', 'discNumber']) if (tags[key] && (!exactCatalog || !c[key])) c[key] = tags[key];
  if (tags.pic && (!c.hasArt || !tags.coverKey || c.coverKey !== tags.coverKey)) {
    try {
      const d = tags.pic.data;
      await DB.put('blobs', { buf: d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength), type: tags.pic.mime }, c.id + '#art');
      c.hasArt = true;
      c.coverKey = tags.coverKey || '';
      // Keep an existing online cover as a fallback while the embedded one decodes.
      loadArt(c.id, true);
    } catch { /* ignore */ }
  }
  if (tags.title || tags.pic) { refreshLookupTrack(c); refreshRows(); }
  if (!c.hasArt && !c.art) enqueueLookup(c, true);
}
async function getBlob(id) {
  const r = await DB.get('blobs', id);
  return r ? new Blob([r.buf], { type: r.type }) : null;
}
async function removeDownload(t) {
  pauseLibraryDownload();
  if (preparedAudio.has(t.id)) { URL.revokeObjectURL(preparedAudio.get(t.id)); preparedAudio.delete(t.id); }
  for (const p of S.playlists) if (p.ids.includes(t.id) && playlistDownloadJobs.has(p.id)) pausePlaylistDownload(p.id);
  await DB.del('blobs', t.id);
  await DB.del('blobs', t.id + '#art');
  S.cached.delete(t.id);
  if (artUrls.has(t.id)) { URL.revokeObjectURL(artUrls.get(t.id)); artUrls.delete(t.id); }
  const c = canon(t);
  c.saved = 0; c.size = 0; c.hasArt = false;
  await saveTrack(c);
  refreshPlaylistDownloads();
}
let persistAsked = false;
function requestPersist() {
  if (persistAsked) return;
  persistAsked = true;
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch { /* not supported */ }
}

/* ---------------- Google Drive (your own MP3s in the cloud) ---------------- */
const GDAPI = 'https://www.googleapis.com/drive/v3';
const GD_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|ogg|opus|mp4)$/i;
function gdRedirectUri() { return location.origin + location.pathname.replace(/index\.html$/, ''); }
function gdToken() { const x = store.get('gdTok', null); return x && x.exp > Date.now() + 60000 ? x.t : null; }
function gdConnect(silent = false) {
  if (!settings.gClientId) { toast('Add your Google client ID in Settings first'); return; }
  saveQueue();
  const state = uid();
  store.set('gdState', state);
  store.set('gdReturnTab', S.tab);
  const p = new URLSearchParams({
    client_id: settings.gClientId, redirect_uri: gdRedirectUri(), response_type: 'token',
    scope: GD_SCOPE, include_granted_scopes: 'true', state,
  });
  if (silent) p.set('prompt', 'none');
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + p;
}
// Google sends us back to the app with #access_token=… (or #error=…).
function gdHandleRedirect() {
  if (!location.hash || !/(access_token|error)=/.test(location.hash)) return false;
  const h = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  if (h.get('state') !== store.get('gdState', '')) return false;
  store.set('gdState', '');
  S.tab = store.get('gdReturnTab', 'library') || 'library';
  if (h.get('access_token')) {
    store.set('gdTok', { t: h.get('access_token'), exp: Date.now() + (+h.get('expires_in') || 3600) * 1000 });
    store.set('gdEver', true);
    return true;
  }
  const err = h.get('error');
  if (err && !/interaction_required|login_required|consent_required/.test(err)) toast('Google sign-in failed: ' + err);
  return false;
}
async function gdFetch(url, opts = {}) {
  const tok = gdToken();
  if (!tok) throw new Error('DRIVE_AUTH');
  const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + tok } });
  if (r.status === 401) { store.set('gdTok', null); throw new Error('DRIVE_AUTH'); }
  return r;
}
async function gdJSON(url) {
  const r = await gdFetch(url);
  if (!r.ok) {
    let m = 'HTTP ' + r.status;
    try { const j = await r.json(); if (j.error && j.error.message) m = j.error.message; } catch { /* ignore */ }
    throw new Error(m);
  }
  return r.json();
}
function driveAuthSheet() {
  sheet('<div class="t">Google Drive sign-in expired</div>', [
    { label: 'Reconnect Google Drive', fn: () => gdConnect() },
  ]);
}
// Names from the file path: "Artist - Title.mp3", "01 Title.mp3"; folders = artist / album.
function nameFromFile(fname, path) {
  let base = fname.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  base = base.replace(/^\d{1,3}\s*[-.)]?\s+/, '');
  let title = base, artist = '', album = '';
  const parts = base.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) { artist = parts[0].trim(); title = parts.slice(1).join(' - ').trim(); }
  if (!artist && path.length) artist = path[0];
  if (path.length >= 2) album = path[path.length - 1];
  return { title: title || fname, artist: artist || 'Unknown artist', album };
}
let syncing = false;
async function driveSync() {
  if (syncing) return;
  if (!navigator.onLine) { toast("You're offline"); return; }
  if (!gdToken()) { gdConnect(); return; }
  syncing = true;
  toast('Syncing Google Drive…');
  try {
    const folder = settings.gFolder || 'Tunebox';
    const qn = folder.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const root = await gdJSON(`${GDAPI}/files?q=${encodeURIComponent(`name='${qn}' and mimeType='application/vnd.google-apps.folder' and trashed=false`)}&fields=files(id,name)&pageSize=10`);
    if (!root.files || !root.files.length) { toast(`No folder called "${folder}" in your Google Drive`); return; }
    const todo = root.files.map(f => ({ id: f.id, path: [] }));
    const found = [], catalogs = [];
    while (todo.length) {
      const dir = todo.shift();
      let pt = '';
      do {
        const q = encodeURIComponent(`'${dir.id}' in parents and trashed=false`);
        const j = await gdJSON(`${GDAPI}/files?q=${q}&fields=nextPageToken,files(id,name,mimeType,size)&pageSize=1000${pt ? '&pageToken=' + pt : ''}`);
        for (const f of j.files || []) {
          if (f.mimeType === 'application/vnd.google-apps.folder') todo.push({ id: f.id, path: [...dir.path, f.name] });
          else if (f.name === DRIVE_CATALOG_NAME) catalogs.push(f.id);
          else if ((f.mimeType || '').startsWith('audio/') || AUDIO_EXT.test(f.name)) found.push({ ...f, path: dir.path });
        }
        pt = j.nextPageToken || '';
      } while (pt);
    }
    const seen = new Set(), fresh = [];
    for (const f of found) {
      const id = 'gd:' + f.id;
      seen.add(id);
      if (S.tracks.has(id)) continue;
      const n = nameFromFile(f.name, f.path);
      fresh.push({ id, source: 'drive', rid: f.id, ...n, duration: 0, size: +f.size || 0, ext: (f.name.split('.').pop() || 'mp3').toLowerCase(), fname: f.name, added: Date.now() });
    }
    if (fresh.length) { await DB.putMany('tracks', fresh); fresh.forEach(t => S.tracks.set(t.id, t)); }
    await refreshDriveCatalog(catalogs, true);
    queueRemainingCoverLookups();
    // A renamed or emptied Drive folder looks the same as deleting its songs. Removing
    // them also erases downloads, likes and playlist places, so check before a big loss.
    const known = [...S.tracks.values()].filter(t => t.source === 'drive');
    const gone = known.filter(t => !seen.has(t.id));
    let removed = 0;
    if (gone.length <= 10 || gone.length < known.length * .25
        || await askConfirm(`Remove ${gone.length} songs?`, `${gone.length} of your ${known.length} Drive songs are no longer in the “${folder}” folder. Removing them here also deletes their downloads, likes and playlist entries.`, 'Remove songs')) {
      for (const t of gone) { await deleteLocal(t); removed++; }
    }
    store.set('gdLastSync', Date.now());
    resumeLibraryDownload();
    toast(`Google Drive: ${found.length} songs${fresh.length ? ` (${fresh.length} new)` : ''}${removed ? `, ${removed} removed` : ''}`);
    render({ background: true });
  } catch (e) {
    if (e.message === 'DRIVE_AUTH') gdConnect();
    else toast('Drive sync failed: ' + e.message);
  } finally { syncing = false; }
}

/* ---------------- Covers + names from the iTunes catalog (free, no key) ---------------- */
const LOOKUP_VERSION = 4;
const lookupQ = [];
const catalogMatches = new Map();
const visibleCoverIds = new Set();
let coverObserver = null;
const observedCovers = new Map();
let lookupBusy = false, lookupActive = null, lookupNextRequest = 0, lookupError = false, brainzNextRequest = 0, lookupScheduled = false;
let lookupRetryTimer = null;
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\b(feat|ft|featuring)\b.*$/, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const ownMusic = t => t && (t.source === 'drive' || t.source === 'local');
const hasCover = t => !!(t.hasArt || (t.art && !t.artFailed));
function cleanLookupTitle(value) {
  return String(value || '').replace(/\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i, '').replace(/_/g, ' ')
    .replace(/^\d{1,3}\s*[-.)]?\s+/, '')
    .replace(/\s*[([][^)\]]*(?:official|lyrics?|music video|visuali[sz]er|audio|\bHD\b|4K)[^)\]]*[)\]]/gi, '')
    .replace(/\s*\[[A-Za-z0-9_-]{11}\]\s*$/, '')
    .replace(/\s*[-|]\s*(?:official\s*)?(?:music\s*)?(?:video|audio|lyrics?)\s*$/i, '').trim();
}
function lookupStatusText() {
  const tracks = visibleLibraryTracks().filter(ownMusic);
  if (!tracks.length) return 'Add songs to find their covers and names.';
  if (!settings.lookup) return 'Automatic cover lookup is off.';
  const covered = tracks.filter(hasCover).length;
  if (!navigator.onLine) return `${covered} of ${tracks.length} songs have covers. Connect to the internet to continue.`;
  if (lookupError) return `${covered} of ${tracks.length} songs have covers. Lookup paused after a connection error. It will retry automatically.`;
  if (lookupBusy || lookupQ.length) return `Finding covers: ${lookupQ.length + (lookupActive ? 1 : 0)} remaining. Keep Tunebox open while it checks.`;
  const unmatched = tracks.filter(t => t.lookupStatus === 'unmatched' && !hasCover(t)).length;
  const errors = tracks.filter(t => t.lookupStatus === 'error' && !hasCover(t)).length;
  return `${covered} of ${tracks.length} songs have covers.${unmatched ? ` ${unmatched} could not be matched.` : ''}${errors ? ' Some lookups failed and will retry automatically.' : ''}`;
}
function scheduleLookupRetry() {
  if (lookupRetryTimer || !settings.lookup) return;
  const times = [...S.tracks.values()].filter(t => ownMusic(t) && t.lookupStatus === 'error' && t.lookupRetryAt > Date.now()).map(t => t.lookupRetryAt);
  if (!times.length) return;
  lookupRetryTimer = setTimeout(() => {
    lookupRetryTimer = null;
    if (document.hidden || !navigator.onLine || !settings.lookup) return;
    [...S.tracks.values()].filter(t => t.lookupStatus === 'error').forEach(t => enqueueLookup(t));
    pumpLookup();
    scheduleLookupRetry();
  }, Math.max(50, times.reduce((a, b) => Math.min(a, b), Infinity) - Date.now() + 25));
}
function updateLookupStatus() {
  $$('[data-lookup-status]').forEach(el => { el.textContent = lookupStatusText(); });
  $$('[data-act="retry-lookup"]').forEach(el => { el.disabled = !settings.lookup; });
}
function enqueueLookup(t, front = false, force = false) {
  if (!settings.lookup || !ownMusic(t) || (t.hasArt && t.named === 'tags')) return;
  if (lookupActive && lookupActive.id === t.id) return;
  if (!force && t.lookupStatus === 'matched' && hasCover(t)) return;
  if (!force && t.lookupVersion === LOOKUP_VERSION && Date.now() < (t.lookupRetryAt || 0)) return;
  const queued = lookupQ.findIndex(x => x.id === t.id);
  if (queued >= 0) { if (front && queued > 0) lookupQ.unshift(lookupQ.splice(queued, 1)[0]); return; }
  front ? lookupQ.unshift(t) : lookupQ.push(t);
  // Collect a synchronous import/sync batch before choosing its first request.
  if (!lookupBusy && !lookupScheduled) {
    lookupScheduled = true;
    queueMicrotask(() => { lookupScheduled = false; pumpLookup(); });
  }
}
async function catalogSearch(term, country, limit = 50) {
  const wait = Math.max(0, lookupNextRequest - Date.now());
  lookupNextRequest = Math.max(Date.now(), lookupNextRequest) + 3200;
  if (wait) await new Promise(r => setTimeout(r, wait));
  if (!settings.lookup || !navigator.onLine) throw new Error('LOOKUP_PAUSED');
  const j = await fetchJSON(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=${limit}&country=${country}`);
  if (!Array.isArray(j.results)) throw new Error('Invalid catalog response');
  rememberCatalogMatches(j.results);
  return j.results;
}
async function pumpLookup() {
  if (lookupBusy || !settings.lookup || !navigator.onLine) return;
  lookupBusy = true; lookupError = false;
  try {
    while (lookupQ.length && navigator.onLine && settings.lookup) {
      const t = canon(lookupQ.shift());
      if (!S.tracks.has(t.id)) continue;
      lookupActive = t; updateLookupStatus();
      try { await lookupOne(t); }
      catch (e) {
        if (e.message === 'LOOKUP_PAUSED') { lookupQ.unshift(t); break; }
        lookupError = true;
        if (S.tracks.has(t.id)) {
          t.lookupStatus = 'error'; t.lookupVersion = LOOKUP_VERSION; t.lookupRetryAt = Date.now() + 60000;
          await saveTrack(t);
        }
        console.warn('lookup', e);
        break; // Keep the remaining queue; don't fail the whole library in a burst.
      } finally { lookupActive = null; }
    }
  } finally { lookupBusy = false; updateLookupStatus(); scheduleLookupRetry(); }
}
function refreshLookupTrack(c) {
  $$(`[data-tid="${CSS.escape(c.id)}"]`).forEach(el => {
    const item = el.closest('.row, .card[data-act="play"], .recent-tile');
    const src = artSrc(c);
    if (src) swapArt(el, src);
    if (!item) return;
    const title = $('.t', item), artist = $('.a .x', item) || $('.a', item);
    if (title) title.textContent = c.title;
    if (artist) artist.textContent = c.artist + (item.classList.contains('row') && c.duration ? ' \u00b7 ' + fmt(c.duration) : '');
  });
  const cur = curTrack();
  if (cur && cur.id === c.id) { renderPlayer(); updateMediaSession(c); }
}
function artistParts(value) {
  return String(value || '').split(/\s*(?:,|&|\bfeaturing\b|\bfeat\.?\s|\bft\.?\s|\s+x\s+)\s*/i).map(norm).filter(Boolean);
}
function artistCreditMatches(hint, credits) {
  const wanted = norm(hint);
  return artistParts(credits).some(name => name === wanted || name.startsWith(wanted + ' ') || wanted.startsWith(name + ' '));
}
function featuredArtists(value) {
  const names = [];
  for (const m of String(value || '').matchAll(/\b(?:featuring|feat|ft)\.?\s+([^)\]\r\n]+)/gi)) {
    for (const name of cleanLookupTitle(m[1]).split(/\s*(?:,|&|\s+and\s+)\s*/i)) {
      if (name && !names.some(n => norm(n) === norm(name))) names.push(name.trim());
    }
  }
  return names;
}
function titleWithoutFeatured(value) {
  return value.replace(/\s*[(\[]?\b(?:featuring|feat|ft)\.?\s+.*$/i, '').trim() || value;
}
async function lookupMusicBrainz(title, artist, featured) {
  const hints = [...new Set([artist, ...featured].filter(Boolean))];
  if (!hints.length) return null; // A title alone is too ambiguous for this fallback.
  const wait = Math.max(0, brainzNextRequest - Date.now());
  brainzNextRequest = Math.max(Date.now(), brainzNextRequest) + 1100;
  if (wait) await new Promise(r => setTimeout(r, wait));
  if (!settings.lookup || !navigator.onLine) throw new Error('LOOKUP_PAUSED');
  // Quote user-supplied values as literal Lucene phrases, not query syntax.
  const phrase = text => '"' + text.replace(/[\\"]/g, '\\$&') + '"';
  const query = `recording:${phrase(title)} AND artist:${phrase(hints[0])}`;
  const j = await fetchJSON(`https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=8`);
  if (!Array.isArray(j.recordings)) throw new Error('Invalid MusicBrainz response');
  const candidates = j.recordings.filter(r => {
    const credits = (r['artist-credit'] || []).map(a => a.name || a.artist?.name || '').join(' & ');
    const description = r.title + ' ' + (r.disambiguation || '');
    return +r.score >= 95 && norm(cleanLookupTitle(r.title)) === norm(title)
      && hints.every(hint => artistCreditMatches(hint, credits))
      && !/\b(karaoke|tribute|sped up|slowed|instrumental|cover)\b/i.test(description)
      && ['remix', 'live', 'acoustic'].every(v => new RegExp('\\b' + v + '\\b', 'i').test(title) === new RegExp('\\b' + v + '\\b', 'i').test(description));
  }).sort((a, b) => +b.score - +a.score);
  if (!candidates.length) return null;
  const top = candidates.filter(r => +r.score === +candidates[0].score);
  const creditKey = r => (r['artist-credit'] || []).map(a => norm(a.name || a.artist?.name)).join('|');
  if (new Set(top.map(creditKey)).size > 1) return null;
  const recording = top[0];
  const releases = (recording.releases || []).filter(r => !r.status || r.status === 'Official');
  const options = [], seen = new Set();
  for (const release of releases) {
    const group = release['release-group'];
    const id = group?.id || release.id, kind = group?.id ? 'release-group' : 'release';
    if (/^[0-9a-f-]{36}$/i.test(id || '') && !seen.has(id)) { options.push({ id, kind, release }); seen.add(id); }
  }
  let cover = '', album = releases[0]?.title || '';
  for (const option of options.slice(0, 2)) {
    if (!settings.lookup || !navigator.onLine) throw new Error('LOOKUP_PAUSED');
    try {
      const art = await fetchJSON(`https://coverartarchive.org/${option.kind}/${option.id}`, 8000);
      const front = (art.images || []).find(image => image.front && image.approved !== false);
      const url = front?.thumbnails?.['500'] || front?.thumbnails?.['250'] || front?.image || '';
      if (/^https?:\/\//.test(url)) { cover = url.replace(/^http:/, 'https:'); album = option.release.title; break; }
    } catch (e) { console.warn('cover archive', e); } // Metadata is useful even without an archived cover.
  }
  return {
    trackName: recording.title,
    artistCredits: (recording['artist-credit'] || []).map(a => ({ name: a.artist?.name || a.name, id: a.artist?.id })).filter(a => a.name),
    artistName: (recording['artist-credit'] || []).map(a => a.name || a.artist?.name).filter(Boolean).join(' & '),
    collectionName: album, trackTimeMillis: recording.length || 0, artworkUrl500: cover,
    catalogSource: 'musicbrainz', sourceUrl: `https://musicbrainz.org/recording/${recording.id}`,
  };
}
function rememberCatalogMatches(results) {
  for (const r of results) {
    if (!r.trackName || !r.artistName || !(r.artworkUrl100 || r.artworkUrl500)) continue;
    const key = norm(cleanLookupTitle(r.trackName));
    const existing = catalogMatches.get(key) || [];
    const identity = r.artistName + '|' + r.trackName + '|' + (r.artworkUrl500 || r.artworkUrl100);
    if (!existing.some(item => item.artistName + '|' + item.trackName + '|' + (item.artworkUrl500 || item.artworkUrl100) === identity)) {
      existing.push(r); catalogMatches.set(key, existing.slice(-12));
    }
    if (catalogMatches.size > 2000) catalogMatches.delete(catalogMatches.keys().next().value);
  }
}
function lookupContext(c) {
  const fromFile = nameFromFile(c.fname || '', []);
  const featured = featuredArtists((c.title || '') + '\n' + (c.fname || ''));
  const title = titleWithoutFeatured(cleanLookupTitle(c.title || fromFile.title));
  const artist = /^(unknown artist|music|songs|downloads|tunebox|mp3|audio|playlist)$/i.test(c.artist || '')
    ? (fromFile.artist === 'Unknown artist' ? '' : fromFile.artist) : c.artist;
  const folderHintOnly = !c.named && fromFile.artist === 'Unknown artist' && featured.length;
  const primaryArtist = folderHintOnly ? '' : String(artist || '').replace(/_/g, ' ').split(/\s*(?:,|&|\bfeat\.?\s|\bft\.?\s|\s+x\s+)\s*/i)[0];
  const region = (navigator.language || '').split('-')[1] || 'US';
  return { originalTitle: c.title, title, primaryArtist, featured, nt: norm(title), na: norm(primaryArtist), country: /^[a-z]{2}$/i.test(region) ? region.toUpperCase() : 'US' };
}
function chooseCatalogMatch(results, context) {
  const { originalTitle, title, primaryArtist, featured, nt, na } = context;
  const FAKE = /\b(karaoke|type beat|sped up|slowed|reverb|nightcore|instrumental|cover|tribute|originally performed|8d)\b/i;
  let bestScore = 0, contenders = [];
  for (const r of results) {
    if (!r.trackName || !r.artistName) continue;
    if (!FAKE.test(originalTitle) && (FAKE.test(r.trackName) || FAKE.test(r.collectionName || ''))) continue;
    if (['remix', 'live', 'acoustic'].some(v => new RegExp('\\b' + v + '\\b', 'i').test(title) !== new RegExp('\\b' + v + '\\b', 'i').test(r.trackName))) continue;
    const rt = norm(cleanLookupTitle(r.trackName));
    let score = rt === nt && nt ? 3 : nt.length > 3 && rt.length > 3 && (rt.startsWith(nt + ' ') || nt.startsWith(rt + ' ')) ? 2 : 0;
    if (!score) continue;
    if (na) { if (!artistCreditMatches(primaryArtist, r.artistName)) continue; score += 2; }
    else if (score < 3) continue;
    if (featured.length && !featured.every(name => artistCreditMatches(name, r.artistName + ' & ' + featuredArtists(r.trackName).join(' & ')))) continue;
    if (score > bestScore) { bestScore = score; contenders = [r]; }
    else if (score === bestScore) contenders.push(r);
  }
  if (contenders.length && (na || new Set(contenders.map(r => norm(r.artistName))).size === 1)) return contenders.find(r => r.artworkUrl500 || r.artworkUrl100) || contenders[0];
  return null;
}
function prioritizeVisibleCovers() {
  for (const id of visibleCoverIds) enqueueLookup(S.tracks.get(id));
  const playing = curTrack()?.id;
  lookupQ.sort((a, b) => (b.id === playing ? 2 : visibleCoverIds.has(b.id) ? 1 : 0) - (a.id === playing ? 2 : visibleCoverIds.has(a.id) ? 1 : 0));
  prioritizeArtworkJobs(); pumpArtworkSaves(); pumpLookup();
}
function observeVisibleCovers() {
  if (!('IntersectionObserver' in window)) return;
  if (coverObserver?.root !== pageScroll) {
    coverObserver?.disconnect();
    coverObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const id = entry.target.querySelector('[data-tid]')?.dataset.tid;
      if (entry.isIntersecting && id) observedCovers.set(entry.target, id);
      else observedCovers.delete(entry.target);
    }
    visibleCoverIds.clear(); observedCovers.forEach(id => visibleCoverIds.add(id));
    prioritizeVisibleCovers();
    }, { root: pageScroll, rootMargin: '160px 0px' });
  }
  coverObserver.disconnect(); observedCovers.clear(); visibleCoverIds.clear();
  $$('#view .row, #view .card, #view .recent-tile, #view .artist-card, #view .album-detail, #view .collection-heading, #view .continue-card').forEach(el => coverObserver.observe(el));
}
async function lookupOne(c) {
  if (!S.tracks.has(c.id)) return;
  const context = lookupContext(c);
  const { title, primaryArtist, featured, country, nt } = context;
  // Reusing a partial catalog sample is safe only with an artist hint. A common
  // title alone must still be searched in full to check for ambiguous artists.
  const cached = (catalogMatches.get(nt) || []).filter(r => !c.artFailed || (r.artworkUrl500 || r.artworkUrl100 || '').replace(/\/\d+x\d+bb\./, '/600x600bb.') !== c.art);
  let best = (primaryArtist || featured.length) ? chooseCatalogMatch(cached, context) : null;
  let fallbackFailed = false, brainzTried = false, metadataOnly = null;
  async function brainz() {
    brainzTried = true;
    try { return await lookupMusicBrainz(title, primaryArtist, featured); }
    catch (e) { if (e.message === 'LOOKUP_PAUSED') throw e; fallbackFailed = true; console.warn('metadata fallback', e); return null; }
  }
  // Featured-only filenames have a precise MusicBrainz credit hint. Avoid making
  // them wait through unrelated iTunes searches before using that provider.
  if (!best && !primaryArtist && featured.length) {
    const result = await brainz();
    if (result?.artworkUrl500) best = result; else metadataOnly = result;
  }
  if (!best) {
    const hint = primaryArtist || featured.join(' ');
    const sameArtistQueued = primaryArtist && lookupQ.some(t => lookupContext(t).na === context.na);
    const terms = [...new Set([sameArtistQueued ? primaryArtist : '', hint ? hint + ' ' + title : title, title])].filter(Boolean);
    const searches = terms.map(term => ({ term, country, limit: sameArtistQueued && term === primaryArtist ? 200 : 50 }));
    if (country !== 'US' && searches.length) searches.push({ ...searches[0], country: 'US' });
    for (const search of searches) {
      const results = await catalogSearch(search.term, search.country, search.limit);
      if (!S.tracks.has(c.id) || !settings.lookup) return;
      best = chooseCatalogMatch(results, context);
      if (best) break;
    }
  }
  if (!S.tracks.has(c.id) || !settings.lookup) return;
  if (!best) best = brainzTried ? metadataOnly : await brainz();
  if (!S.tracks.has(c.id) || !settings.lookup) return;
  if (best) rememberCatalogMatches([best]);
  if (c.metadataSource === 'drive-catalog' && hasCover(c)) return;
  c.looked = 1; c.lookupVersion = LOOKUP_VERSION;
  c.lookupStatus = best ? 'matched' : fallbackFailed ? 'error' : 'unmatched';
  c.lookupRetryAt = best ? 0 : Date.now() + (fallbackFailed ? 60000 : 86400000);
  if (best) {
    const artwork = best.artworkUrl500 || best.artworkUrl100;
    if (!c.hasArt && artwork) {
      c.art = artwork.replace(/\/\d+x\d+bb\./, '/600x600bb.');
      c.artFailed = false;
    }
    if (c.named !== 'tags') { c.title = best.trackName; c.artist = best.artistName; c.artistCredits = best.artistCredits || null; c.named = 'catalog'; }
    c.metadataSource = best.catalogSource || 'itunes';
    c.metadataUrl = best.sourceUrl || best.trackViewUrl || '';
    if ((!c.album || c.named !== 'tags') && best.collectionName) c.album = best.collectionName.replace(/\s+-\s+(Single|EP)$/i, '');
    if (best.collectionId && collectionKey(c.album) === collectionKey((best.collectionName || '').replace(/\s+-\s+(Single|EP)$/i, ''))) c.catalogAlbumId = 'itunes:' + best.collectionId;
    for (const key of ['trackNumber', 'discNumber']) if (!c[key] && best[key]) c[key] = best[key];
    if (!c.albumArtist && best.collectionArtistName) c.albumArtist = best.collectionArtistName;
    if (!c.duration && best.trackTimeMillis) c.duration = best.trackTimeMillis / 1000;
    refreshLookupTrack(c); // Show the cover immediately; storing its offline copy is optional.
    if (c.art && !c.hasArt) queueArtworkSave(c);
  }
  if (!S.tracks.has(c.id)) return;
  await saveTrack(c);
  if (best) refreshLookupTrack(c);
  updateLookupStatus();
  if (c.lookupStatus === 'error') scheduleLookupRetry();
}

/* ---------------- Artwork ---------------- */
function artSrc(t) {
  if (artUrls.has(t.id)) return artUrls.get(t.id);
  if (t.hasArt) requestArt(t.id);
  return navigator.onLine ? t.art || '' : '';
}
// Stored covers are full size. Page rows load theirs when they come near the screen,
// so opening a long list does not decode every cover in the library.
const ART_KEEP = 160;
const wantedArt = new Set();
let artObserver = null, artFlushScheduled = false;
function requestArt(id) {
  wantedArt.add(id);
  if (artFlushScheduled) return;
  artFlushScheduled = true;
  queueMicrotask(flushWantedArt); // Runs after the current render has inserted its rows.
}
function flushWantedArt() {
  artFlushScheduled = false;
  if (!('IntersectionObserver' in window)) { wantedArt.forEach(id => loadArt(id)); wantedArt.clear(); return; }
  if (artObserver?.root !== pageScroll) {
    artObserver?.disconnect();
    artObserver = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) {
        artObserver.unobserve(entry.target);
        loadArt(entry.target.dataset.tid);
      }
    }, { root: pageScroll, rootMargin: '500px 300px' });
  }
  const current = curTrack()?.id;
  if (wantedArt.has(current)) loadArt(current);
  $$('[data-tid]').forEach(el => {
    if (!wantedArt.has(el.dataset.tid)) return;
    if (pageScroll.contains(el)) artObserver.observe(el); else loadArt(el.dataset.tid);
  });
  wantedArt.clear();
}
// Give back covers of rows far from the screen; they load again on the way back.
function trimArt() {
  if (artUrls.size <= ART_KEEP + 40) return;
  const inUse = new Set(), far = new Map(), height = innerHeight;
  const retained = retainedSearchView?.fragment.querySelectorAll('img') || [];
  for (const img of [...document.images, ...retained]) {
    if (!img.src.startsWith('blob:')) continue;
    if (img.dataset.tid && pageScroll.contains(img)) {
      const box = (img.closest('.row') || img).getBoundingClientRect();
      if (box.bottom < -height || box.top > height * 2) {
        if (!far.has(img.src)) far.set(img.src, []);
        far.get(img.src).push(img); continue;
      }
    }
    inUse.add(img.src);
  }
  for (const [id, url] of artUrls) {
    if (artUrls.size <= ART_KEEP) break;
    if (inUse.has(url) || id === curTrack()?.id) continue;
    artUrls.delete(id); decodedArtSources.delete(url);
    for (const img of far.get(url) || []) img.replaceWith(phEl(img, S.tracks.get(id) || { id, title: '?' }));
    URL.revokeObjectURL(url);
    if (far.has(url)) requestArt(id);
  }
}
const artLoading = new Map(), artVersions = new Map();
function loadArt(id, force = false) {
  if (!force && artLoading.has(id)) return artLoading.get(id);
  if (!force && artUrls.has(id)) return Promise.resolve(artUrls.get(id));
  const version = (artVersions.get(id) || 0) + 1;
  artVersions.set(id, version);
  const task = (async () => {
    let url = '';
    try {
      const blob = await getBlob(id + '#art');
      if (!blob) return null;
      url = URL.createObjectURL(blob);
      const image = new Image(); image.src = url;
      await image.decode(); // Keep the current cover visible until its replacement is ready.
      if (artVersions.get(id) !== version || !S.tracks.get(id)?.hasArt) { URL.revokeObjectURL(url); return null; }
      const previous = artUrls.get(id);
      decodedArtSources.add(url);
      artUrls.set(id, url);
      $$(`[data-tid="${CSS.escape(id)}"]`).forEach(el => swapArt(el, url));
      const current = curTrack();
      if (force || artTints.get(id) === NEUTRAL_TINT) forgetTint(id);
      if (current?.id === id) { updatePlayerBackdrop(current, url); updateMediaSession(current); }
      if ($(`[data-tint="${CSS.escape(id)}"]`)) paintTints();
      if (previous && previous !== url) URL.revokeObjectURL(previous);
      trimArt();
      return url;
    } catch { if (url) URL.revokeObjectURL(url); return null; }
  })();
  artLoading.set(id, task);
  task.finally(() => { if (artLoading.get(id) === task) artLoading.delete(id); });
  return task;
}
function swapArt(el, url) {
  if (el.tagName === 'IMG') {
    if (el.getAttribute('src') === url) return;
    delete el.dataset.fb; el.src = url; return;
  }
  const img = document.createElement('img');
  img.className = el.className.replace(/\bph\b/, '').trim();
  img.dataset.tid = el.dataset.tid;
  img.alt = '';
  img.draggable = false;
  img.loading = 'eager';
  img.decoding = 'async';
  img.src = url;
  el.replaceWith(img);
}
function art(t, cls) {
  const src = artSrc(t);
  if (src) { const ready = decodedArtSources.has(src); return `<img class="${cls}" src="${esc(src)}" data-tid="${esc(t.id)}" alt="" draggable="false" loading="${ready ? 'eager' : 'lazy'}" decoding="${ready ? 'sync' : 'async'}">`; }
  return `<div class="${cls} ph" data-tid="${esc(t.id)}" style="--h:${hue(t.id)}">${esc((t.title || '?').trim().charAt(0).toUpperCase() || '♪')}</div>`;
}
// Remote artwork failed (offline etc.) -> try the stored copy, else a placeholder.
document.addEventListener('error', e => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.tid || img.dataset.fb) return;
  img.dataset.fb = '1';
  const id = img.dataset.tid;
  const t = S.tracks.get(id);
  if (t && t.art && !t.hasArt) {
    t.artFailed = true;
    saveTrack(t);
    updateLookupStatus();
  }
  if (t && t.hasArt) {
    const failed = img.getAttribute('src');
    loadArt(id, artUrls.get(id) === img.src).then(url => {
      if (!img.isConnected || img.getAttribute('src') !== failed) return;
      if (url && url !== failed) swapArt(img, url);
      else img.replaceWith(phEl(img, t));
    });
  } else img.replaceWith(phEl(img, t || { id, title: '?' }));
}, true);
document.addEventListener('load', e => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.tid) return;
  decodedArtSources.add(img.getAttribute('src'));
  const t = S.tracks.get(img.dataset.tid);
  if (t && t.artFailed) { t.artFailed = false; saveTrack(t); updateLookupStatus(); }
}, true);
function phEl(img, t) {
  const d = document.createElement('div');
  d.className = img.className + ' ph';
  d.dataset.tid = t.id;
  d.style.setProperty('--h', hue(t.id));
  d.textContent = (t.title || '?').charAt(0).toUpperCase();
  return d;
}

/* ---------------- Playback ---------------- */
let unlocked = false, SILENT = null;
function silentWav() {
  const n = 800, b = new Uint8Array(44 + n * 2), v = new DataView(b.buffer);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
// iOS only lets an <audio> element play after a direct tap. Prime it synchronously on the first tap
// so later async plays (after reading IndexedDB) are allowed.
function unlock() {
  if (unlocked) return;
  unlocked = true;
  if (!audio.src || audio.src === location.href) {
    SILENT = silentWav();
    audio.src = SILENT;
    const p = audio.play();
    if (p) p.catch(() => {});
  }
}
const isSilent = () => SILENT && audio.src === SILENT;
// true when the <audio> element holds the current (non-YouTube) song
const hasRealSrc = () => !curIsYT() && !!audio.src && audio.src !== location.href && !isSilent();

let playToken = 0, curObjUrl = null, retries = 0;
function playList(arr, i, options = {}) {
  if (!arr || !arr.length) return;
  let q = arr.map(canon);
  const selected = q[i];
  if (!canBrowseTrack(selected)) { toast('This song is not downloaded for offline listening'); return; }
  i = q.slice(0, i).filter(canBrowseTrack).length;
  q = q.filter(canBrowseTrack);
  S.orig = null;
  if (S.shuffle) {
    const first = q[i];
    S.orig = q.slice();
    q = [first, ...shuffleArr(q.filter((_, k) => k !== i))];
    i = 0;
  }
  S.queue = q;
  S.activeMix = HOME_MIXES[options.mix] ? options.mix : null;
  S.qi = -1;
  S.pn = 0;
  playIndex(i);
}
async function playIndex(i, opts = {}) {
  const dir = opts.dir || 1, tries = opts.tries || 0;
  if (!S.queue.length) return;
  i = ((i % S.queue.length) + S.queue.length) % S.queue.length;
  const t = S.queue[i];
  const tok = ++playToken;
  const isCached = S.cached.has(t.id);
  // YouTube can't play with the screen locked / app in background: skip those songs then.
  // Drive songs need a sign-in; while locked we can't show the sign-in page, so skip to a saved song.
  if (!isCached && (t.source === 'local' || !navigator.onLine || (t.source === 'youtube' && document.hidden)
      || (t.source === 'drive' && !gdToken() && document.hidden))) {
    if (tries + 1 < S.queue.length) return playIndex(i + dir, { dir, tries: tries + 1 });
    toast(navigator.onLine ? 'Nothing playable in this list' : 'Offline — none of these songs are saved yet');
    return;
  }
  S.pn = (i === S.qi + 1 && S.pn > 0) ? S.pn - 1 : 0;
  S.qi = i;
  retries = 0;
  if (t.source === 'youtube') {
    audio.pause();
    ytLoad(t, tok, opts.seek);
    openNP();
    afterStart(t, i, true);
    return;
  }
  ytStop();
  const prepared = takePreparedAudio(t);
  let blob = null;
  if (!prepared && isCached) { try { blob = await getBlob(t.id); } catch (e) { console.warn(e); } }
  if (!prepared && !blob && t.source === 'drive') {
    // Drive needs a sign-in header, so the song is downloaded first, then played (and kept if auto-save is on).
    if (curObjUrl) { audio.pause(); }
    renderPlayer();
    setStatus('Loading from Drive…');
    S.downloading.add(t.id); refreshRows();
    try { blob = await doCache(t, { store: settings.autoSave }); }
    catch (e) {
      if (tok !== playToken) return;
      setStatus('');
      // sign-in expired: try a quick automatic re-sign-in first; the app reopens on the same song
      if (e.message === 'DRIVE_AUTH') { if (store.get('gdEver', false)) gdConnect(true); else driveAuthSheet(); }
      else toast("Couldn't load from Drive: " + e.message);
      return;
    } finally { S.downloading.delete(t.id); refreshRows(); }
    if (tok !== playToken) return;
    setStatus('');
  }
  if (tok !== playToken) return;
  if (curObjUrl) { URL.revokeObjectURL(curObjUrl); curObjUrl = null; }
  if (prepared || blob) { curObjUrl = prepared || URL.createObjectURL(blob); audio.src = curObjUrl; }
  else if (t.source !== 'local' && t.source !== 'drive' && navigator.onLine) { S.cached.delete(t.id); audio.src = streamUrl(t); }
  else { toast("Can't play " + t.title); return; }
  if (opts.seek) audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = opts.seek; } catch { /* ignore */ } }, { once: true });
  if (opts.autoplay !== false) { const p = audio.play(); if (p) p.catch(e => { if (e.name !== 'AbortError') console.warn('play', e); }); }
  afterStart(t, i, !!(prepared || blob));
}
function afterStart(t, i, noSave) {
  S.restorePos = 0;
  t.lastPlayed = Date.now();
  startListening(t);
  saveTrack(t);
  updateMediaSession(t);
  fillAutoplay();
  saveQueue();
  renderPlayer();
  refreshRows();
  if (settings.autoSave && !noSave) cacheTrack(t, true);
  schedulePreparation();
}
function togglePlay() {
  if (curIsYT()) {
    if (!ytLoaded()) { if (S.qi >= 0) playIndex(S.qi, { seek: S.restorePos }); return; }
    if (engPlaying()) ytStop(); else { openNP(); yt.playVideo(); }
    return;
  }
  if (!hasRealSrc()) { if (S.qi >= 0) playIndex(S.qi, { seek: S.restorePos }); return; }
  if (audio.paused) { const p = audio.play(); if (p) p.catch(() => {}); } else audio.pause();
}
function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === 'one') {
    if (curIsYT()) { if (yt) { yt.seekTo(0, true); yt.playVideo(); } }
    else { audio.currentTime = 0; audio.play().catch(() => {}); }
    startListening(curTrack());
    return;
  }
  fillAutoplay();
  let i = S.qi + 1;
  if (i >= S.queue.length) {
    if (auto && S.repeat !== 'all') { engPause(); if (!curIsYT()) audio.currentTime = 0; renderPlayer(); return; }
    i = 0;
  }
  playIndex(i);
}
function prev() {
  if (!S.queue.length) return;
  if (engTime() > 3) { engSeek(0); return; }
  playIndex(Math.max(0, S.qi - 1), { dir: -1 });
}
function toggleShuffle() {
  S.shuffle = !S.shuffle;
  store.set('shuffle', S.shuffle);
  S.pn = 0;
  const cur = curTrack();
  if (cur) {
    if (S.shuffle) {
      S.orig = S.queue.slice();
      S.queue = [cur, ...shuffleArr(S.queue.filter((_, k) => k !== S.qi))];
      S.qi = 0;
    } else if (S.orig) {
      S.queue = S.orig;
      S.orig = null;
      S.qi = Math.max(0, S.queue.findIndex(t => t.id === cur.id));
    }
    saveQueue();
  }
  toast(S.shuffle ? 'Shuffle on' : 'Shuffle off');
  renderPlayer();
}
function cycleRepeat() {
  S.repeat = S.repeat === 'off' ? 'all' : S.repeat === 'all' ? 'one' : 'off';
  store.set('repeat', S.repeat);
  toast({ off: 'Repeat off', all: 'Repeat all', one: 'Repeat this song' }[S.repeat]);
  renderPlayer();
}
// "Play next" songs line up in the order you add them (first added plays first).
function playNext(t, { startIfEmpty = true } = {}) {
  t = canon(t);
  if (!canBrowseTrack(t)) { toast('This song is not downloaded for offline listening'); return; }
  if (!S.queue.length) {
    if (startIfEmpty) return playList([t], 0);
    addToQueue(t, { startIfEmpty: false }); toast('Up next'); return;
  }
  S.queue.splice(S.qi + 1 + S.pn, 0, t);
  S.pn++;
  if (S.orig) S.orig.push(t);
  saveQueue(); renderQueue(); refreshRows();
  toast(S.pn === 1 ? 'Playing next' : `Playing next · ${S.pn} lined up`);
  if (settings.autoSave && S.pn === 1) cacheTrack(t);
}
function addToQueue(t, { startIfEmpty = true } = {}) {
  t = canon(t);
  if (!canBrowseTrack(t)) { toast('This song is not downloaded for offline listening'); return; }
  if (!S.queue.length) {
    if (startIfEmpty) return playList([t], 0);
    S.queue = [t]; S.qi = 0; S.pn = 0; S.orig = null; S.activeMix = null; S.restorePos = 0;
    saveQueue(); renderPlayer(); refreshRows(); toast('Added to queue'); return;
  }
  S.queue.push(t);
  if (S.orig) S.orig.push(t);
  saveQueue(); renderQueue(); refreshRows(); toast('Added to queue');
}
function saveQueue() {
  schedulePreparation();
  const slim = t => ({ id: t.id, source: t.source, rid: t.rid, title: t.title, artist: t.artist, album: t.album, duration: t.duration, art: t.art, audio: t.audio });
  store.set('queue', { mix: S.activeMix || null, q: S.queue.map(slim), qi: S.qi, pn: S.pn, pos: hasRealSrc() || (curIsYT() && ytLoaded()) ? engTime() : S.restorePos || 0 });
}
function restoreQueue() {
  const s = store.get('queue', null);
  if (!s || !s.q || !s.q.length) return;
  S.queue = s.q.map(t => S.tracks.get(t.id) || t);
  S.qi = Math.max(0, Math.min(Number(s.qi) || 0, S.queue.length - 1));
  S.pn = Math.max(0, Math.min(Number(s.pn) || 0, S.queue.length - S.qi - 1));
  S.restorePos = s.pos || 0;
  S.activeMix = HOME_MIXES[s.mix] ? s.mix : null;
}

/* stall / error recovery: the fix for "song stops" and "stuck repeating sound" */
let waitTimer = null;
function recover(why) {
  const t = curTrack();
  clearTimeout(waitTimer);
  if (!t || !hasRealSrc()) return;
  if (audio.src.startsWith('blob:')) {
    if (why === 'error') { toast("Can't play this file — skipped"); next(true); }
    return;
  }
  if (!navigator.onLine) { setStatus('Offline — waiting'); return; }
  if (retries < 2) {
    retries++;
    const pos = audio.currentTime;
    const u = streamUrl(t);
    setStatus('Reconnecting…');
    audio.src = u + (u.includes('?') ? '&' : '?') + 'r=' + Date.now();
    audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = pos; } catch { /* ignore */ } }, { once: true });
    audio.play().catch(() => {});
  } else { toast('Stream failed — skipped'); next(true); }
}
function setStatus(s) { $('#npStatus').textContent = s; }

audio.addEventListener('waiting', () => {
  if (!hasRealSrc()) return;
  setStatus('Loading…');
  clearTimeout(waitTimer);
  waitTimer = setTimeout(() => recover('stall'), 12000);
});
audio.addEventListener('playing', () => { clearTimeout(waitTimer); setStatus(''); renderPlayState(); });
audio.addEventListener('pause', () => { renderPlayState(); saveQueue(); });
audio.addEventListener('error', () => { if (hasRealSrc()) recover('error'); });
audio.addEventListener('ended', () => { if (hasRealSrc() && audio.ended && !sleepAfterSong()) next(true); });
audio.addEventListener('play', forgetPastSleepTimer);
audio.addEventListener('seeked', () => tickLyrics());
audio.addEventListener('loadedmetadata', () => {
  const t = curTrack();
  if (t && isFinite(audio.duration) && audio.duration > 0 && Math.abs((t.duration || 0) - audio.duration) > 2) {
    t.duration = audio.duration;
    if (S.tracks.has(t.id)) saveTrack(t);
  }
});
let lastPosSave = 0, lastMsPos = 0, seeking = false;
audio.addEventListener('timeupdate', () => { if (hasRealSrc()) updateProgress(); });
function updateProgress() {
  const d = dur(), c = engTime();
  const p = d ? Math.min(100, (c / d) * 100) : 0;
  $('#miniBar').style.width = p + '%';
  if (!seeking) {
    const sk = $('#seek');
    sk.value = d ? Math.round((c / d) * 1000) : 0;
    sk.style.setProperty('--p', p + '%');
    $('#tCur').textContent = fmt(c);
    $('#tDur').textContent = '-' + fmt(Math.max(0, d - c));
  }
  noteListening(c, d); tickLyrics(); tickSleepTimer();
  const now = Date.now();
  if (now - lastPosSave > 5000) { lastPosSave = now; saveQueue(); }
  if (now - lastMsPos > 1000) { lastMsPos = now; setPositionState(); }
}
function dur() {
  const t = curTrack();
  if (curIsYT()) { const d = yt && yt.getDuration ? yt.getDuration() : 0; return d > 0 ? d : (t && t.duration) || 0; }
  return isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (t && t.duration) || 0;
}
function refreshNetworkLibrary() {
  const input = $('#q'), focused = input === document.activeElement;
  const selection = focused ? [input.selectionStart, input.selectionEnd] : null;
  const position = pageScroll.scrollTop, compact = document.body.classList.contains('dock-compact');
  ++sTok; clearTimeout(sTimer); S.searching = false;
  cancelQueueGesture();
  if (!canBrowseTrack(curTrack()) && !engPlaying() && $('#np').classList.contains('open')) closeNP();
  render();
  if (S.tab === 'search') doSearch();
  renderPlayer();
  if (compact) setDockCompact(true, 'network');
  scrollPageTo(0, position);
  if (focused && $('#q')) { $('#q').focus({ preventScroll: true }); $('#q').setSelectionRange(...selection); }
}
window.addEventListener('online', () => {
  resumePlaylistDownloads();
  document.body.classList.remove('offline');
  if (hasRealSrc() && !audio.src.startsWith('blob:') && audio.paused === false && audio.readyState < 3) recover('stall');
  refreshDriveCatalog().finally(queueRemainingCoverLookups);
  [...S.tracks.values()].forEach(t => queueArtworkSave(t));
  pumpLookup(); pumpArtworkSaves();
  refreshNetworkLibrary();
});
window.addEventListener('offline', () => { document.body.classList.add('offline'); refreshNetworkLibrary(); schedulePreparation(); });

document.addEventListener('visibilitychange', () => {
  document.documentElement.classList.toggle('sky-paused', document.hidden);
  prepareUpcoming();
  if (document.hidden) return;
  resumePlaylistDownloads();
  refreshDriveCatalog().finally(queueRemainingCoverLookups);
  [...S.tracks.values()].forEach(t => queueArtworkSave(t));
  prioritizeVisibleCovers(); pumpArtworkSaves();
});

/* lock screen + control center */
function updateMediaSession(t) {
  if (!('mediaSession' in navigator) || !t) return;
  const a = artUrls.get(t.id) || (navigator.onLine ? t.art : '');
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: t.artist, album: t.album || '',
      artwork: a ? [{ src: a, sizes: '480x480', type: 'image/jpeg' }] : [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
  } catch { /* ignore */ }
  if (!a && t.hasArt) loadArt(t.id);
}
function setPositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const d = dur();
  if (!d) return;
  try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(engTime(), d), playbackRate: 1 }); } catch { /* ignore */ }
}
// iOS shows +/-10 s buttons unless the seek actions are explicitly cleared; it can also drop
// handlers when the audio source changes, so they are re-registered on every 'playing'.
function setupMediaActions() {
  if (!('mediaSession' in navigator)) return;
  const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch { /* unsupported */ } };
  h('seekbackward', null);
  h('seekforward', null);
  h('play', () => togglePlay());
  h('pause', () => engPause());
  h('nexttrack', () => next());
  h('previoustrack', () => prev());
  h('seekto', d => { if (d.seekTime != null) engSeek(d.seekTime); setPositionState(); });
}
setupMediaActions();
audio.addEventListener('playing', setupMediaActions);

/* ---------------- Local files ---------------- */
function syncsafe(b, o) { return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f); }
function be32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function decodeText(enc, data, separator = '') {
  const lbl = ['iso-8859-1', 'utf-16', 'utf-16be', 'utf-8'][enc] || 'utf-8';
  try { return new TextDecoder(lbl).decode(data).replace(/\0+/g, separator).trim(); } catch { return ''; }
}
function findTerm(b, start, enc) {
  if (enc === 1 || enc === 2) { for (let i = start; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return [i, i + 2]; }
  else { for (let i = start; i < b.length; i++) if (b[i] === 0) return [i, i + 1]; }
  return [b.length, b.length];
}
function parsePic(b, v22) {
  const enc = b[0];
  let p = 1, mime;
  if (v22) { const f = String.fromCharCode(b[1], b[2], b[3]).toLowerCase(); mime = f === 'png' ? 'image/png' : 'image/jpeg'; p = 4; }
  else { const [e, n] = findTerm(b, 1, 0); mime = decodeText(0, b.subarray(1, e)) || 'image/jpeg'; p = n; }
  p += 1; // picture type
  const [, after] = findTerm(b, p, enc);
  const data = b.slice(after);
  if (!mime.includes('/')) mime = 'image/' + (mime.toLowerCase() === 'png' ? 'png' : 'jpeg');
  return data.length > 100 ? { mime, data } : null;
}
async function readTags(file) {
  const out = {};
  try {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return out; // "ID3"
    const ver = head[3], flags = head[5], size = syncsafe(head, 6);
    const b = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
    const unsync = !!(flags & 0x80);
    let p = 0;
    if (ver >= 3 && (flags & 0x40)) p = ver === 4 ? syncsafe(b, 0) : be32(b, 0) + 4;
    const v22 = ver === 2, hl = v22 ? 6 : 10, il = v22 ? 3 : 4;
    const map = v22 ? { TT2: 'title', TP1: 'artist', TP2: 'albumArtist', TAL: 'album', TRK: 'trackNumber', TPA: 'discNumber' } : { TIT2: 'title', TPE1: 'artist', TPE2: 'albumArtist', TALB: 'album', TRCK: 'trackNumber', TPOS: 'discNumber' };
    while (p + hl <= b.length) {
      const id = String.fromCharCode(...b.subarray(p, p + il));
      if (!/^[A-Z0-9]+$/.test(id)) break;
      const fs = v22 ? (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5] : ver === 4 ? syncsafe(b, p + 4) : be32(b, p + 4);
      if (fs <= 0 || p + hl + fs > b.length) break;
      const data = b.subarray(p + hl, p + hl + fs);
      if (map[id]) {
        const artistFrame = map[id] === 'artist';
        const text = decodeText(data[0], data.subarray(1), artistFrame ? '\u0000' : '').replace(/\u0000+$/g, '');
        out[map[id]] = artistFrame ? text.replace(/\u0000/g, ' / ') : text;
        if (artistFrame && text.includes('\u0000')) out.artistCredits = text.split('\u0000').map(name => name.trim()).filter(Boolean);
      }
      else if ((id === 'APIC' || id === 'PIC') && !out.pic && !unsync) out.pic = parsePic(data, v22);
      p += hl + fs;
    }
  } catch (e) { console.warn('tags', e); }
  if (out.pic) { try { out.coverKey = await coverFingerprint(out.pic.data); } catch { /* Group by album metadata if hashing is unavailable. */ } }
  return out;
}
function guessType(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg' }[ext] || 'audio/mpeg';
}
function probeDuration(file) {
  return new Promise(res => {
    const a = new Audio(), u = URL.createObjectURL(file);
    const done = d => { URL.revokeObjectURL(u); res(isFinite(d) ? d : 0); };
    const tm = setTimeout(() => done(0), 6000);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { clearTimeout(tm); done(a.duration); };
    a.onerror = () => { clearTimeout(tm); done(0); };
    a.src = u;
  });
}
async function importFiles(files) {
  files = [...files];
  if (!files.length) return;
  toast(`Adding ${files.length} song${files.length === 1 ? '' : 's'}…`);
  const existing = new Set([...S.tracks.values()].filter(t => t.source === 'local').map(t => t.fname + '|' + t.size));
  let n = 0, skipped = 0;
  for (const f of files) {
    if (existing.has(f.name + '|' + f.size)) { skipped++; continue; }
    try {
      const tags = await readTags(f);
      const id = 'lo:' + uid();
      const buf = await f.arrayBuffer();
      await DB.put('blobs', { buf, type: f.type || guessType(f.name), size: buf.byteLength }, id);
      let hasArt = false;
      if (tags.pic) {
        try { await DB.put('blobs', { buf: tags.pic.data.buffer.slice(tags.pic.data.byteOffset, tags.pic.data.byteOffset + tags.pic.data.byteLength), type: tags.pic.mime }, id + '#art'); hasArt = true; } catch { /* ignore */ }
      }
      const fromName = nameFromFile(f.name, []);
      const t = {
        id, source: 'local', title: tags.title || fromName.title, artist: tags.artist || fromName.artist,
        album: tags.album || '', albumArtist: tags.albumArtist || '', artistCredits: tags.artistCredits || null, coverKey: hasArt ? tags.coverKey || '' : '', trackNumber: tags.trackNumber || '', discNumber: tags.discNumber || '', named: tags.title ? 'tags' : '',
        duration: await probeDuration(f), hasArt, added: Date.now(), saved: Date.now(), size: buf.byteLength, fname: f.name,
      };
      await saveTrack(t);
      S.cached.add(id);
      if (!hasArt || !tags.title) enqueueLookup(t);
      n++;
    } catch (e) {
      console.warn('import', f.name, e);
      if (e && e.name === 'QuotaExceededError') { toast('Phone storage full'); break; }
    }
  }
  requestPersist();
  toast(`Added ${n} song${n === 1 ? '' : 's'}${skipped ? ` (${skipped} already in library)` : ''}`);
  render();
}
async function deleteLocal(t) {
  await DB.del('blobs', t.id);
  await DB.del('blobs', t.id + '#art');
  await DB.del('tracks', t.id);
  LyricsDB.del(t.id).catch(() => {});
  S.cached.delete(t.id);
  S.tracks.delete(t.id);
  for (const p of S.playlists) if (p.ids.includes(t.id)) { p.ids = p.ids.filter(x => x !== t.id); await DB.put('playlists', p); }
}

/* ---------------- Playlists / likes ---------------- */
async function toggleLike(t) {
  const c = canon(t);
  c.liked = c.liked ? 0 : Date.now();
  await saveTrack(c);
  toast(c.liked ? 'Added to Liked songs' : 'Removed from Liked songs');
  if (c.liked && settings.autoSave) cacheTrack(c);
  renderPlayer();
  if (S.tab === 'library') render();
}
async function newPlaylist(firstTrack) {
  const name = await askText('New playlist', 'Create');
  if (!name) return;
  const p = { id: uid(), name, ids: [], created: Date.now() };
  if (firstTrack) { const c = canon(firstTrack); await saveTrack(c); p.ids.push(c.id); }
  await DB.put('playlists', p);
  S.playlists.push(p);
  toast(firstTrack ? `Added to ${name}` : `Created ${name}`);
  render();
}
async function addToPlaylist(p, t) {
  const c = canon(t);
  if (p.ids.includes(c.id)) { toast('Already in ' + p.name); return; }
  await saveTrack(c);
  p.ids.push(c.id);
  await DB.put('playlists', p);
  queuePlaylistJob(p);
  toast('Added to ' + p.name);
}

/* ---------------- UI: icons ---------------- */
const ICONS = {
  pin: ['s', '<path d="M8 3h8l-1 6 4 4H5l4-4-1-6ZM12 13v8"/>'],
  album: ['s', '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".6"/>'],
  artist: ['s', '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>'],
  grip: ['s', '<path d="M7 8h10M7 12h10M7 16h10"/>'],
  check: ['s', '<path d="m5 12 4 4L19 6"/>'],
  music: ['s', '<path d="M9 18V5l11-2v13M9 8l11-2"/><ellipse cx="6" cy="18" rx="3" ry="2"/><ellipse cx="17" cy="16" rx="3" ry="2"/>'],
  home: ['f', '<path d="M12 3 3 10.2V21h6.5v-6h5v6H21V10.2z"/>'],
  search: ['s', '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>'],
  library: ['f', '<path d="M4 4h3.2v16H4zM9.6 4h3.2v16H9.6zM15 5.1l3.1-.8 3.9 15-3.1.8z"/>'],
  settings: ['s', '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>'],
  play: ['f', '<path d="M8 4.8v14.4L19.5 12z"/>'],
  pause: ['f', '<path d="M6.5 4.5h4v15h-4zM13.5 4.5h4v15h-4z"/>'],
  next: ['f', '<path d="M5 5.5v13l9-6.5zM15.5 5.5h3v13h-3z"/>'],
  prev: ['f', '<path d="M19 5.5v13l-9-6.5zM5.5 5.5h3v13h-3z"/>'],
  shuffle: ['s', '<path d="M16 4h4v4M4 19 20 4M20 16v4h-4M14.5 14.5 20 20M4 5l5 5"/>'],
  repeat: ['s', '<path d="m17 2 4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="m7 22-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>'],
  heart: ['s', '<path d="M12 20.5s-7.6-4.6-9.4-9.3C1.3 7.7 3.6 4.5 7 4.5c2 0 3.6 1.1 5 2.9 1.4-1.8 3-2.9 5-2.9 3.4 0 5.7 3.2 4.4 6.7-1.8 4.7-9.4 9.3-9.4 9.3z"/>'],
  heartOn: ['f', '<path d="M12 20.5s-7.6-4.6-9.4-9.3C1.3 7.7 3.6 4.5 7 4.5c2 0 3.6 1.1 5 2.9 1.4-1.8 3-2.9 5-2.9 3.4 0 5.7 3.2 4.4 6.7-1.8 4.7-9.4 9.3-9.4 9.3z"/>'],
  moon: ['s', '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>'],
  lyrics: ['s', '<path d="M4 5h16v11H11l-4 4v-4H4zM8 9h8M8 12.5h5"/>'],
  more: ['f', '<circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>'],
  chevron: ['s', '<path d="m9.5 6 6 6-6 6"/>'],
  edit: ['s', '<path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4"/>'],
  trash: ['s', '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'],
  down: ['s', '<path d="m6 9 6 6 6-6"/>'],
  back: ['s', '<path d="m15 18-6-6 6-6"/>'],
  queue: ['s', '<path d="M3 6h13M3 12h13M3 18h8"/><path d="M16 15v6l5-3z" fill="currentColor"/>'],
  download: ['s', '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'],
  clock: ['s', '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'],
  folder: ['s', '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'],
  cloud: ['s', '<path d="M7 18.5a4.5 4.5 0 0 1-.7-8.95A6 6 0 0 1 17.8 8.6 4.5 4.5 0 0 1 17.5 18.5z"/>'],
  sync: ['s', '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/>'],
  list: ['s', '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/>'],
  plus: ['s', '<path d="M12 5v14M5 12h14"/>'],
  x: ['s', '<path d="M6 6l12 12M18 6 6 18"/>'],
};
function icon(n) { const [k, p] = ICONS[n] || ICONS.more; return `<svg class="ic ${k}" viewBox="0 0 24 24" aria-hidden="true">${p}</svg>`; }
function fillIcons(root) { $$('[data-icon]', root).forEach(el => { el.innerHTML = icon(el.dataset.icon); }); }

/* ---------------- UI: views ---------------- */
function fmtLength(seconds) {
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? minutes + ' min' : `${Math.floor(minutes / 60)} hr${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}
// Up to four different covers stand in for a playlist.
function mosaic(tracks, cls) {
  const seen = new Set(), covers = [];
  for (const t of tracks) {
    const key = albumArtworkKey(t) || t.id;
    if (!hasCover(t) || seen.has(key)) continue;
    seen.add(key); covers.push(t);
    if (covers.length === 4) break;
  }
  if (!covers.length) return `<span class="${cls} playlist-placeholder">${icon('music')}</span>`;
  if (covers.length < 4) return art(covers[0], cls);
  return `<span class="${cls} mosaic">${covers.map(t => art(t, 'mosaic-cell')).join('')}</span>`;
}
function detailBar(buttons = '') {
  return `<div class="detail-bar"><button class="glass-button" data-act="back" aria-label="Back to ${libraryBackLabel()}">${icon('back')}</button>${buttons ? `<span class="detail-tools">${buttons}</span>` : ''}</div>`;
}
function playActions(list) {
  return `<div class="play-actions"><button class="btn primary" data-act="play-all" data-list="${esc(list)}">${icon('play')}Play</button><button class="btn" data-act="shuffle-all" data-list="${esc(list)}">${icon('shuffle')}Shuffle</button></div>`;
}
// Imported files always live on this device; only Drive songs need a saved mark.
function savedMark(t) { return t.source !== 'local' && S.cached.has(t.id) ? 'saved' : S.downloading.has(t.id) ? 'dl' : ''; }
function row(list, t, i, act = 'play', numbered = false) {
  const current = curTrack(), swipe = list !== 'queue', queued = swipe && queuedTrackIds().has(t.id);
  const mark = savedMark(t), status = mark ? `<span class="dot ${mark}"></span>` : '';
  const lead = numbered ? `<span class="row-number">${parseInt(t.trackNumber) || i + 1}</span>` : art(t, 'art');
  const content = `${lead}<div class="meta"><div class="t">${esc(t.title)}</div><div class="a">${status}${swipe ? `<span class="in-queue-indicator" aria-label="In queue" title="In queue">${icon('list')}</span>` : ''}<span class="x">${esc(t.artist)}${t.duration ? ' &middot; ' + fmt(t.duration) : ''}</span></div></div>
    <button class="icon song-play" data-act="${act}" data-list="${esc(list)}" data-i="${i}" aria-label="Play ${esc(t.title)}">${icon('play')}</button><button class="icon more" data-act="more" data-list="${esc(list)}" data-i="${i}" aria-label="More">${icon('more')}</button>`;
  return `<div class="row${numbered ? ' numbered' : ''}${current?.id === t.id ? ' cur' : ''}${queued ? ' is-queued' : ''}" data-track-id="${esc(t.id)}" data-list="${esc(list)}" data-i="${i}"${swipe ? ' data-swipe-queue' : ''}>${swipe ? `<div class="row-content">${content}</div>` : content}</div>`;
}
function rows(list, arr, act, numbered = false) {
  arr = arr.filter(canBrowseTrack);
  S.lists[list] = arr;
  return `<div class="list">${arr.map((t, i) => row(list, t, i, act, numbered)).join('')}</div>`;
}
function isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
function isStandalone() { return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches; }

function viewHome() { return renderPersonalHome(); }

function searchSource() { return navigator.onLine ? S.source : 'mine'; }
// Fold accents on both sides of a search without changing displayed metadata.
function searchText(value) { return String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); }
function viewSearch() {
  return `<h1>Search<span class="offline-pill">Offline</span></h1>
    <div class="seg">
      <button data-act="src" data-src="youtube" ${navigator.onLine ? '' : 'disabled'} class="${searchSource() === 'youtube' ? 'on' : ''}">YouTube</button>
      <button data-act="src" data-src="mine" class="${searchSource() === 'mine' ? 'on' : ''}">Library</button>
    </div>
    <form id="searchForm" autocomplete="off"><input id="q" class="searchbox" type="search" enterkeyhint="search" placeholder="${searchSource() === 'mine' ? 'Search your saved songs' : 'Songs, artists'}" value="${esc(S.q)}"></form>
    <div id="results" data-live-content="search-results"></div>`;
}
function renderResults() {
  const el = $('#results');
  if (!el) return;
  const results = S.results.filter(canBrowseTrack);
  let h = '';
  if (searchSource() === 'youtube' && !settings.ytKey) {
    h = `<div class="msg"><b>YouTube needs a free key</b><br><br>1. Open <a href="https://console.cloud.google.com" target="_blank" rel="noopener">console.cloud.google.com</a><br>2. New project, then enable <b>YouTube Data API v3</b><br>3. Credentials, then <b>Create credentials</b>, then <b>API key</b><br>4. Paste it in Settings</div>`;
  } else if (S.searching && !results.length) h = '<div class="msg">Searching…</div>';
  else if (S.searchErr) h = `<div class="msg">${esc(S.searchErr)}</div>`;
  else if (!results.length) h = `<div class="msg">${S.q ? 'No results' : searchSource() === 'mine' ? 'Songs you play, like or add show up here.' : ''}</div>`;
  else {
    const label = S.q ? '' : { youtube: '<h2>Top music videos</h2>' }[searchSource()] || '';
    const note = searchSource() === 'youtube' ? '<div class="small" style="margin:4px 0 8px">YouTube songs play with the player open and the screen on. They are skipped when the phone is locked.</div>' : '';
    h = label + note + rows('search', results.map(canon));
  }
  patchContent(el, h);
  observeVisibleCovers();
}
let sTok = 0, sTimer = null;
async function doSearch() {
  const q = S.q.trim(), tok = ++sTok;
  S.searchErr = '';
  if (searchSource() === 'mine') {
    S.searching = false;
    const ql = searchText(q);
    S.results = visibleLibraryTracks()
      .filter(t => !ql || searchText(t.title + ' ' + t.artist + ' ' + (t.album || '')).includes(ql))
      .sort((a, b) => (b.lastPlayed || b.added || 0) - (a.lastPlayed || a.added || 0)).slice(0, 200);
    renderResults();
    return;
  }
  if (S.source === 'youtube' && !settings.ytKey) { S.searching = false; S.results = []; renderResults(); return; }
  if (!navigator.onLine) { S.searching = false; S.results = []; S.searchErr = "You're offline. Switch to Library to play saved songs."; renderResults(); return; }
  S.searching = true;
  S.results = [];
  renderResults();
  try {
    const r = await searchYouTube(q);
    if (tok !== sTok) return;
    S.results = r;
  } catch (e) {
    if (tok !== sTok) return;
    S.results = [];
    S.searchErr = 'Search failed: ' + e.message;
  }
  S.searching = false;
  renderResults();
}

function listFor(sub) {
  const all = visibleLibraryTracks();
  switch (sub.type) {
    case 'mix': return HOME_MIXES[sub.id] ? { title: HOME_MIXES[sub.id].title, arr: homeMixTracks(sub.id), mix: sub.id, empty: 'Choose a few songs to start this mix. Tempo matches will join as they become available.' } : null;
    case 'album': {
      const album = resolveMusicCollection(musicCollections().albums, sub);
      return album ? { title: album.title, arr: album.tracks, subtitle: album.artist, cover: album.cover } : navigator.onLine ? null : { title: 'Album', arr: [], empty: 'No songs in this album are downloaded yet.' };
    }
    case 'liked': return { title: 'Liked songs', arr: all.filter(t => t.liked).sort((a, b) => b.liked - a.liked), empty: 'Tap the heart on any song to add it here.' };
    case 'offline': return { title: 'Downloaded', arr: all.filter(isDownloadedTrack).sort((a, b) => (b.saved || 0) - (a.saved || 0)), empty: 'Songs save here automatically after you play them.' };
    case 'recent': return { title: 'Recently played', arr: all.filter(t => t.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed).slice(0, 150), empty: 'Nothing played yet.' };
    case 'drive': return {
      title: 'Google Drive',
      arr: all.filter(t => t.source === 'drive').sort((a, b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title)),
      empty: settings.gClientId ? `Put your MP3s in a Google Drive folder called "${settings.gFolder || 'Tunebox'}", then tap Sync.` : 'Set up Google Drive in Settings first.',
    };
    case 'local': return { title: 'My files', arr: all.filter(t => t.source === 'local').sort((a, b) => a.title.localeCompare(b.title)), empty: 'Add MP3/M4A files from the Files app.' };
    case 'pl': {
      const p = S.playlists.find(x => x.id === sub.id);
      if (!p) return null;
      return { title: p.name, arr: visiblePlaylistTracks(p), pl: p, empty: 'Add songs with the ••• button on any song.' };
    }
  }
  return null;
}
function viewLibrary() {
  const all = visibleLibraryTracks(), playlists = visiblePlaylists();
  const groups = musicCollections();
  const c = {
    albums: groups.albums.size, artists: groups.artists.size,
    liked: all.filter(t => t.liked).length,
    offline: all.filter(isDownloadedTrack).length,
    recent: all.filter(t => t.lastPlayed).length,
    local: all.filter(t => t.source === 'local').length,
    drive: all.filter(t => t.source === 'drive').length,
  };
  const item = (type, ic, label) => `<button class="lib-item" data-act="open" data-type="${type}">${icon(ic)}<span>${label}</span><span class="n">${c[type]}</span>${icon('chevron')}</button>`;
  let h = `<h1>Library<span class="offline-pill">Offline</span></h1><p class="library-summary">${all.length} songs · ${playlists.length} playlists</p><div class="lib-group">`
    + item('albums', 'album', 'Albums') + item('artists', 'artist', 'Artists')
    + item('liked', 'heartOn', 'Favorites') + item('offline', 'download', 'Downloads')
    + item('recent', 'clock', 'Recently played')
    + (settings.gClientId || c.drive ? item('drive', 'cloud', 'Google Drive') : '')
    + item('local', 'folder', 'My files') + '</div>';
  h += `<h2>Playlists<button class="section-link" data-act="new-pl">New playlist</button></h2>`;
  h += playlists.length ? `<div class="pl-list">${playlists.map(p => {
    const tracks = visiblePlaylistTracks(p);
    return `<button class="pl-item" data-act="open" data-type="pl" data-id="${esc(p.id)}">${mosaic(tracks, 'pl-cover')}<span class="meta"><span class="t">${esc(p.name)}</span><span class="a">${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}</span></span>${icon('chevron')}</button>`;
  }).join('')}</div>` : '<p class="small">Group songs you like to hear together. Start one here, or from any song\'s menu.</p>';
  const recentAlbums = [...groups.albums.values()].filter(a => a.added).sort((a, b) => b.added - a.added).slice(0, 8);
  if (recentAlbums.length) h += `<h2>Recently added<button class="section-link" data-act="open" data-type="albums">All albums</button></h2><div class="album-grid">${recentAlbums.map(albumCard).join('')}</div>`;
  return h;
}
// The artist under an album title opens that artist's page when there is one.
function heroArtist(list) {
  const name = list.subtitle || '', id = collectionKey(name);
  return musicCollections().artists.has(id)
    ? `<button class="hero-artist" data-act="open" data-type="artist" data-id="${esc(id)}" data-reference="${esc(list.cover.id)}">${esc(name)}</button>`
    : `<p class="hero-artist">${esc(name)}</p>`;
}
function viewList() {
  if (S.sub.type === 'mix-editor') return viewMixEditor(S.sub.id);
  if (['albums', 'artists', 'artist'].includes(S.sub.type)) return viewCollections();
  const L = listFor(S.sub);
  if (!L) { S.sub = null; return viewLibrary(); }
  const key = ['pl', 'album', 'mix'].includes(S.sub.type) ? S.sub.type + ':' + S.sub.id : S.sub.type;
  const lead = L.cover || ((L.pl || L.mix) && L.arr[0]) || null;
  const total = L.arr.reduce((sum, t) => sum + (t.duration || 0), 0);
  const facts = [L.cover ? '' : L.subtitle, `${L.arr.length} ${L.arr.length === 1 ? 'song' : 'songs'}`, total >= 60 ? fmtLength(total) : ''].filter(Boolean);
  let h = detailBar(L.cover ? homePinButton('album', S.sub.id, L.cover.id) : L.pl ? homePinButton('pl', L.pl.id) + `<button class="icon" data-act="pl-menu" data-id="${esc(L.pl.id)}" aria-label="Playlist options">${icon('more')}</button>` : '')
    + `<header class="hero${lead ? ' has-cover' : ''}">${lead ? `<div class="hero-wash"${tintAttributes(lead)}></div>` : ''}${L.cover ? art(L.cover, 'hero-art') : L.pl || L.mix ? mosaic(L.arr, 'hero-art') : ''}
      <h1>${esc(L.title)}</h1>${L.cover ? heroArtist(L) : ''}${L.arr.length ? `<p class="hero-facts">${facts.map(f => `<span>${esc(f)}</span>`).join('')}</p>` : ''}${L.arr.length ? playActions(key) : ''}</header>`;
  if (L.mix) h += mixDetailHTML(L.mix);
  if (L.pl) h += playlistProgressHTML(L.pl);
  if (S.sub.type === 'offline') h += libraryDownloadHTML() + `<div data-download-jobs>${downloadJobsHTML()}</div><p class="small">Tap a song’s play button to listen. Scroll anywhere else safely.</p>`;
  if (S.sub.type === 'local') h += `<div class="list-head"><button class="btn primary" data-act="import">${icon('plus')}Add music files</button></div>`;
  if (S.sub.type === 'drive' && settings.gClientId) {
    const last = store.get('gdLastSync', 0);
    h += `<div class="list-head"><button class="btn primary" data-act="gd-sync">${icon('sync')}${last ? 'Sync' : 'Connect & sync'}</button></div>`
      + (last ? `<div class="small" style="margin:-4px 0 10px">Last synced ${new Date(last).toLocaleString()}. Songs stream from Drive and are kept on the phone after you play them.</div>` : '');
  }
  if (S.sub.type === 'drive' || S.sub.type === 'local') h += `<p class="small" data-lookup-status role="status" aria-live="polite">${esc(lookupStatusText())}</p>`;
  if (L.arr.length) {
    h += rows(key, L.arr, 'play', !!L.cover);
  } else h += `<div class="msg">${esc(navigator.onLine ? L.empty : 'No downloaded songs in this list. Go online to download music for offline listening.')}</div>`;
  return h;
}
function viewSettings() {
  return `<h1>Settings</h1><p class="small">Tunebox · Version 40</p>
  ${libraryDownloadHTML()}
  <div class="group"><label class="set-row"><span>Keep the music going<small>When your queue runs low, add songs from your library using artists, favorites and listening history. Offline, use downloads only.</small></span><input type="checkbox" class="switch" id="autoplay" ${settings.autoplay ? 'checked' : ''}></label></div>
  ${releaseWatchHTML()}
  ${appearanceSettingsHTML()}
  <div class="group"><label class="set-row"><span>Save songs for offline automatically<small>Drive songs you play are kept on this phone. YouTube videos stay online.</small></span><input type="checkbox" class="switch" id="autoSave" ${settings.autoSave ? 'checked' : ''}></label></div>
  <div class="group"><div class="set-head">Google Drive (your own music)</div>
    <div class="small">Connect the Google account where you uploaded your music. Your songs stay private in Drive.</div>
    <label class="small" for="gFolder">Music folder in Google Drive</label>
    <input id="gFolder" class="field" placeholder="Tunebox" value="${esc(settings.gFolder)}" autocapitalize="off" autocorrect="off" spellcheck="false">
    <div class="small" style="margin-bottom:10px">${gdToken() ? 'Connected.' : store.get('gdEver', false) ? 'Signed out (Google sign-ins last about an hour; saved songs still play).' : 'Not connected yet.'}</div>
    <div class="list-head"><button class="btn" data-act="save-gd">Save</button><button class="btn primary" data-act="gd-sync">${gdToken() ? 'Sync now' : 'Connect'}</button></div></div>
  <div class="group"><label class="set-row"><span>Find covers and song names online<small>Drive cover links prepared on your laptop load together when you open Tunebox. Other songs are matched online. Offline covers are saved with downloaded songs.</small></span><input type="checkbox" class="switch" id="lookup" ${settings.lookup ? 'checked' : ''}></label><p class="small" data-lookup-status role="status" aria-live="polite">${esc(lookupStatusText())}</p><button class="btn inline" data-act="retry-lookup" ${settings.lookup ? '' : 'disabled'}>Retry missing covers</button></div>
  <div class="group"><label class="set-row"><span>Find lyrics online<small>Looks up songs you play by title, artist, album and length at LRCLIB, a free lyrics library. Lyrics found once also work offline.</small></span><input type="checkbox" class="switch" id="lyrics" ${settings.lyrics ? 'checked' : ''}></label></div>
  ${backupSettingsHTML()}
  <div class="group"><div class="set-head">YouTube key</div>
    <div class="small">Free, no card needed. At <a href="https://console.cloud.google.com" target="_blank" rel="noopener">console.cloud.google.com</a>: create a project, enable <b>YouTube Data API v3</b>, then Credentials, Create credentials, API key. About 100 new searches a day; repeat searches are remembered and cost nothing.</div>
    <input id="ytKey" class="field" placeholder="AIza…" value="${esc(settings.ytKey)}" autocapitalize="off" autocorrect="off" spellcheck="false">
    <button class="btn inline" data-act="save-yt">Save key</button></div>
  <div class="group"><div class="set-head">Storage</div><div id="storageInfo" class="small">Calculating…</div>
    <div class="list-head" style="margin-top:12px"><button class="btn danger" data-act="clear-dl">Remove all downloads</button></div>
    <div class="small">Your own files and playlists are kept.</div></div>
  <div class="group small">Tunebox plays your music from Google Drive and this device, plus YouTube through its video player. Your saved music supports offline and lock-screen playback.</div>`;
}
async function updateStorageInfo() {
  const el = $('#storageInfo');
  if (!el) return;
  const all = [...S.tracks.values()];
  const off = all.filter(t => S.cached.has(t.id) && t.source !== 'local');
  const loc = all.filter(t => t.source === 'local');
  const sum = a => a.reduce((s, t) => s + (t.size || 0), 0);
  let h = `<div class="stat"><span>Downloaded songs</span><span>${off.length} · ${fmtBytes(sum(off))}</span></div>
           <div class="stat"><span>My files</span><span>${loc.length} · ${fmtBytes(sum(loc))}</span></div>`;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      h += `<div class="stat"><span>Space available to app</span><span>${fmtBytes(Math.max(0, (e.quota || 0) - (e.usage || 0)))}</span></div>`;
    }
    if (navigator.storage && navigator.storage.persisted) {
      const p = await navigator.storage.persisted();
      h += `<div class="stat"><span>Protected from auto-cleanup</span><span>${p ? 'Yes' : 'Not yet'}</span></div>`;
    }
  } catch { /* ignore */ }
  el.innerHTML = h;
}

let retainedSearchView = null;
function render({ background = false } = {}) {
  const leavingSearch = document.body.dataset.view === 'search' && S.tab !== 'search' && $('#view #searchForm');
  if (leavingSearch) {
    const fragment = document.createDocumentFragment();
    while ($('#view').firstChild) fragment.appendChild($('#view').firstChild);
    retainedSearchView = { fragment, query: S.q, source: searchSource() };
  }
  document.body.dataset.view = S.tab;
  document.body.classList.toggle('page-scrolled', pageScroll.scrollTop > 90);
  if (!background) setDockCompact(false, 'view');
  $('#compactTabIcon').innerHTML = icon(S.tab === 'library' ? 'library' : S.tab);
  $$('.tabs button').forEach((b, i) => {
    const selected = b.dataset.tab === S.tab;
    b.classList.toggle('on', selected);
    if (selected) { b.setAttribute('aria-current', 'page'); $('.tabs').style.setProperty('--tab-index', i); }
    else b.removeAttribute('aria-current');
  });
  S.lists = { queue: S.queue, recentH: S.lists.recentH || [] };
  const v = $('#view');
  let h;
  if (S.tab === 'home') h = viewHome();
  else if (S.tab === 'search') h = viewSearch();
  else if (S.tab === 'library') h = S.sub ? viewList() : viewLibrary();
  else h = viewSettings();
  if (S.tab === 'search' && retainedSearchView?.query === S.q && retainedSearchView.source === searchSource()) {
    v.replaceChildren(retainedSearchView.fragment); retainedSearchView = null;
  } else if (background) patchContent(v, h); else v.innerHTML = h;
  if (S.tab === 'search') renderResults();
  if (S.tab === 'settings') updateStorageInfo();
  if (S.sub?.type === 'mix-editor') renderMixCandidates();
  observeVisibleCovers(); paintTints();
}
let rrTimer = null;
function refreshRows() {
  clearTimeout(rrTimer);
  rrTimer = setTimeout(() => {
    syncQueuedRows();
    const c = curTrack();
    $$('.row').forEach(r => {
      const t = (S.lists[r.dataset.list] || [])[+r.dataset.i];
      if (!t) return;
      r.classList.toggle('cur', !!c && c.id === t.id);
      const a = $('.a', r);
      if (!a) return;
      const want = savedMark(t);
      const dot = $('.dot', a);
      const have = dot ? (dot.classList.contains('saved') ? 'saved' : 'dl') : '';
      if (want === have) return;
      if (dot) dot.remove();
      if (want) a.insertAdjacentHTML('afterbegin', `<span class="dot ${want}"></span>`);
    });
  }, 60);
}

/* ---------------- Player UI ---------------- */
function renderPlayState() {
  const playing = engPlaying();
  $('#miniPlay').innerHTML = icon(playing ? 'pause' : 'play');
  $('#npPlay').innerHTML = icon(playing ? 'pause' : 'play');
  $('#miniPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('#npPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('#np').classList.toggle('paused', !playing);
  document.body.classList.toggle('is-playing', playing);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  syncHomeContinue();
  syncQueuedRows();
  tickLyrics(); syncWakeLock();
}
function syncHomeContinue() {
  const card = $('#view .continue-card'), track = curTrack();
  if (!card || !track || S.tab !== 'home') return;
  const image = $('[data-tid]', card);
  if (image && image.dataset.tid !== track.id) image.outerHTML = art(track, 'art');
  if (card.dataset.tint !== track.id) { card.dataset.tint = track.id; paintTints(); }
  $('.meta .t', card).textContent = track.title;
  $('.meta .a', card).textContent = track.artist;
  $('.meta small', card).textContent = engPlaying() ? 'Now playing' : 'Continue listening';
  const kind = engPlaying() ? 'queue' : 'play', indicator = $('.continue-icon', card);
  if (indicator.dataset.icon !== kind) { indicator.dataset.icon = kind; indicator.innerHTML = icon(kind); }
}
function setDockCompact(compact, source = 'manual') {
  const next = !!compact && !!curTrack();
  if (document.body.classList.contains('dock-compact') === next) return;
  document.body.classList.toggle('dock-compact', next);
  $('#mainTabs').inert = next;
  $('#mainTabs').setAttribute('aria-hidden', String(next));
  $('#compactNav').inert = !next;
  $('#compactNav').setAttribute('aria-hidden', String(!next));
  $('[data-act="dock-expand"]').setAttribute('aria-expanded', String(!next));
  $('#miniNext').hidden = next;
  syncOverlayState();
  document.dispatchEvent(new CustomEvent('dock-layout', { detail: { compact: next, source } }));
}
let backdropKey = '', backdropRequest = 0, backdropFront = 0;
function updatePlayerBackdrop(track, source) {
  const layers = [$('#npBackdropA'), $('#npBackdropB')];
  if (!track || !source) {
    backdropKey = ''; backdropRequest++;
    layers.forEach(el => el.classList.remove('visible'));
    return;
  }
  const key = track.id + '|' + source;
  if (key === backdropKey) return;
  backdropKey = key;
  const request = ++backdropRequest;
  const next = 1 - backdropFront, image = layers[next];
  image.onload = () => {
    if (request !== backdropRequest || curTrack()?.id !== track.id) return;
    image.classList.add('visible');
    layers[backdropFront].classList.remove('visible');
    backdropFront = next;
  };
  image.onerror = () => {
    if (request !== backdropRequest) return;
    backdropKey = '';
    layers.forEach(el => el.classList.remove('visible'));
  };
  image.src = source;
}
let lastArtId = null;
function renderPlayer() {
  const t = curTrack();
  const showPlayer = !!t && (canBrowseTrack(t) || engPlaying());
  document.body.classList.toggle('has-player', showPlayer);
  $('#mini').classList.toggle('hidden', !showPlayer);
  if (!t) { setDockCompact(false, 'player'); updatePlayerBackdrop(null, ''); tintPlayer(); return; }
  updatePlayerBackdrop(t, artSrc(t)); tintPlayer();
  if (lastArtId !== t.id || !$('#npArt img, #npArt .ph')) {
    lastArtId = t.id;
    $('#miniArt').innerHTML = art(t, 'art');
    $('#npArt').innerHTML = art(t, 'np-art');
    $('#np').style.setProperty('--npc', '#232326');
    const isYT = t.source === 'youtube';
    $('#npArt').classList.toggle('hidden', isYT);
    $('#ytBox').classList.toggle('hidden', !isYT);
    if (!isYT) ytStop();
    if (!hasRealSrc() && !isYT) {
      $('#tCur').textContent = fmt(S.restorePos);
      $('#tDur').textContent = '-' + fmt(Math.max(0, (t.duration || 0) - S.restorePos));
      const p = t.duration ? (S.restorePos / t.duration) * 100 : 0;
      $('#seek').value = Math.round(p * 10);
      $('#seek').style.setProperty('--p', p + '%');
    }
  }
  enqueueLookup(canon(t), true);
  $('#miniTitle').textContent = t.title;
  $('.mini-open').setAttribute('aria-label', `Open player: ${t.title} by ${t.artist}`);
  $('#miniArtist').textContent = t.artist;
  $('#npTitle').textContent = t.title;
  $('#npArtist').textContent = t.artist;
  const src = t.album || { local: 'My files', drive: 'Google Drive', youtube: 'YouTube' }[t.source] || '';
  $('#npSrc').textContent = src + (S.cached.has(t.id) && t.source !== 'local' ? ' · saved' : S.downloading.has(t.id) ? ' · saving…' : '');
  const liked = !!canon(t).liked;
  const lk = $('#npLike');
  lk.innerHTML = icon(liked ? 'heartOn' : 'heart');
  lk.classList.toggle('on', liked);
  lk.setAttribute('aria-label', liked ? 'Remove from Favorites' : 'Add to Favorites');
  $('#btnShuffle').setAttribute('aria-pressed', String(S.shuffle));
  $('#btnRepeat').setAttribute('aria-label', { off: 'Repeat off', all: 'Repeat all', one: 'Repeat this song' }[S.repeat]);
  $('#btnShuffle').classList.toggle('on', S.shuffle);
  const rp = $('#btnRepeat');
  rp.classList.toggle('on', S.repeat !== 'off');
  rp.classList.toggle('one', S.repeat === 'one');
  renderPlayState();
  renderQueue();
  renderLyrics();
}
function renderQueue() {
  if (queueGestureActive() && S.showQueue && $('#np').classList.contains('open')) return;
  cancelQueueGesture();
  const q = $('#npQueue');
  const key = `${curTrack()?.id || ''}|${S.qi}`;
  const position = !q.classList.contains('hidden') && q.dataset.current === key ? q.scrollTop : 0;
  if (!S.showQueue || q.dataset.current !== key) resetQueueLimit();
  q.dataset.current = key;
  const panelOpen = S.showQueue || S.showLyrics;
  $('#np').classList.toggle('queue-open', panelOpen);
  $('#btnQueue').classList.toggle('on', S.showQueue);
  $('#btnQueue').setAttribute('aria-expanded', String(S.showQueue));
  // the YouTube video must stay visible, so it remains above the queue
  $('#npArtWrap').classList.toggle('hidden', panelOpen && !curIsYT());
  $('#npArtWrap').classList.toggle('compact', panelOpen && curIsYT());
  q.classList.toggle('hidden', !S.showQueue);
  if (!S.showQueue) return;
  S.lists.queue = S.queue;
  patchContent(q, renderQueueContent());
  q.scrollTop = position;
}
let overlayScroll = null, playerReturnFocus = null, sheetReturnFocus = null;
function syncOverlayState() {
  const playerOpen = $('#np').classList.contains('open'), sheetOpen = !$('#sheet').classList.contains('hidden');
  const previewOpen = !!$('#themePreview');
  const open = playerOpen || sheetOpen || previewOpen, compact = document.body.classList.contains('dock-compact');
  if (open && overlayScroll === null) {
    overlayScroll = pageScroll.scrollTop;
    document.body.classList.add('overlay-open');
  } else if (!open && overlayScroll !== null) {
    const position = overlayScroll; overlayScroll = null;
    document.body.classList.remove('overlay-open');
    scrollPageTo(0, position);
  }
  $('#view').inert = open;
  $('#mini').inert = open;
  $('#mainTabs').inert = open || compact;
  $('#mainTabs').setAttribute('aria-hidden', String(open || compact));
  $('#compactNav').inert = open || !compact;
  $('#compactNav').setAttribute('aria-hidden', String(open || !compact));
  $('#np').inert = !playerOpen || sheetOpen || previewOpen;
  $('#np').setAttribute('aria-hidden', String(!playerOpen || sheetOpen || previewOpen));
  document.body.classList.toggle('sheet-open', sheetOpen);
  document.documentElement.classList.toggle('player-open', playerOpen);
  $('meta[name="theme-color"]').content = playerOpen ? '#202023' : { forest: '#f1f3ef', meteor: '#101522', zoro: '#18131b', sophie: '#171827' }[document.documentElement.dataset.theme] || '#101012';
}
function openNP() {
  playerReturnFocus = document.activeElement;
  $('#np').style.transform = '';
  $('#np').classList.add('open'); syncOverlayState();
  renderLyrics(); morphArtwork(true);
  $('#npTop button').focus({ preventScroll: true });
}
// The cover travels between the mini player and the full player.
function morphArtwork(opening) {
  const big = $('#npArt'), small = $('#miniArt').firstElementChild;
  if (!small || !big.offsetParent || $('#npArtWrap').classList.contains('hidden') || matchMedia('(prefers-reduced-motion:reduce)').matches) return;
  big.getAnimations().forEach(a => a.cancel());
  const from = small.getBoundingClientRect(), to = big.getBoundingClientRect();
  if (!from.width || !to.width) return;
  const scale = from.width / to.width;
  const away = { transform: `translate(${from.left + from.width / 2 - to.left - to.width / 2}px, ${from.top + from.height / 2 - to.top - to.height / 2}px) scale(${scale})` };
  $('#np').classList.add('morphing');
  const motion = big.animate(opening ? [away, { transform: 'none' }] : [{ transform: 'none' }, away],
    { duration: opening ? 440 : 300, easing: opening ? 'cubic-bezier(.2,.9,.25,1)' : 'cubic-bezier(.4,0,.2,1)', fill: opening ? 'none' : 'forwards' });
  motion.onfinish = () => { if (!opening) motion.cancel(); $('#np').classList.remove('morphing'); };
}
function closeNP() {
  cancelQueueGesture();
  morphArtwork(false);
  $('#np').classList.remove('open');
  syncOverlayState();
  renderLyrics();
  if (playerReturnFocus?.isConnected && !playerReturnFocus.closest('[inert]')) playerReturnFocus.focus({ preventScroll: true });
  if (curIsYT() && engPlaying()) { ytStop(); toast('YouTube songs play while the player is open'); }
}

// swipe down to close now-playing
(() => {
  const np = $('#np');
  let y0 = null, x0 = null, dy = 0;
  function resetDrag() { y0 = x0 = null; dy = 0; np.classList.remove('drag'); np.style.transform = ''; }
  np.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || !e.target.closest('#npTop, #npArtWrap') || e.target.closest('button, input, a, #ytBox')) { resetDrag(); return; }
    y0 = e.touches[0].clientY; x0 = e.touches[0].clientX; dy = 0;
  }, { passive: true });
  np.addEventListener('touchmove', e => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    if (Math.abs(e.touches[0].clientX - x0) > Math.max(12, dy)) { resetDrag(); return; }
    if (dy > 12) { if (e.cancelable) e.preventDefault(); np.classList.add('drag'); np.style.transform = `translateY(${dy}px)`; }
  }, { passive: false });
  np.addEventListener('touchend', () => {
    if (y0 == null) return;
    if (dy <= 110) { resetDrag(); return; }
    // Close from where the finger let go instead of snapping back up first.
    y0 = x0 = null; dy = 0; np.classList.remove('drag');
    closeNP();
    setTimeout(() => { if (y0 == null) np.style.transform = ''; }, 320);
  });
  np.addEventListener('touchcancel', resetDrag, { passive: true });
})();

/* ---------------- Sheets / toast ---------------- */
let sheetFns = [];
function sheet(titleHtml, items) {
  if (sheetAnswer) { const answer = sheetAnswer; sheetAnswer = null; answer(null); } // A replaced dialog counts as cancelled.
  const el = $('#sheet');
  if (el.classList.contains('hidden')) sheetReturnFocus = document.activeElement;
  sheetFns = items.map(x => x.fn);
  el.innerHTML = `<div class="sheet-bg" data-act="sheet-close"></div><div class="sheet-card" role="dialog" aria-modal="true" aria-label="Song options">
    ${titleHtml ? `<div class="sheet-title">${titleHtml}</div>` : ''}
    ${items.map((x, i) => `<button class="sheet-btn${x.danger ? ' danger' : ''}" data-act="sheet" data-k="${i}">${x.icon ? icon(x.icon) : ''}<span>${esc(x.label)}</span></button>`).join('')}
    <button class="sheet-btn cancel" data-act="sheet-close">Cancel</button></div>`;
  el.classList.remove('hidden');
  syncOverlayState();
  $('.sheet-btn', el)?.focus({ preventScroll: true });
}
// In-app versions of the browser's prompt and confirm boxes.
let sheetAnswer = null;
function openDialog(label, html, focus) {
  return new Promise(resolve => {
    sheet('', []);
    sheetAnswer = resolve;
    $('#sheet .sheet-card').innerHTML = html;
    $('#sheet .sheet-card').classList.add('dialog');
    $('#sheet .sheet-card').setAttribute('aria-label', label);
    const target = $(focus, $('#sheet')); target.focus({ preventScroll: true }); target.select?.();
  });
}
function askText(title, action, value = '') {
  return openDialog(title, `<form id="askForm" autocomplete="off"><h2>${esc(title)}</h2><input id="askInput" class="field" maxlength="80" enterkeyhint="done" aria-label="${esc(title)}" value="${esc(value)}"><div class="dialog-actions"><button type="button" class="btn" data-act="sheet-close">Cancel</button><button class="btn primary">${esc(action)}</button></div></form>`, '#askInput');
}
function askConfirm(title, detail, action) {
  return openDialog(title, `<h2>${esc(title)}</h2><p>${esc(detail)}</p><div class="dialog-actions"><button class="btn" data-act="sheet-close">Cancel</button><button class="btn destructive" data-act="sheet-confirm">${esc(action)}</button></div>`, '.btn');
}
function answerSheet(value) { const answer = sheetAnswer; sheetAnswer = null; closeSheet(); answer?.(value); }
function closeSheet() {
  if (sheetAnswer) { const answer = sheetAnswer; sheetAnswer = null; answer(null); }
  $('#sheet').classList.add('hidden'); $('#sheet').innerHTML = ''; sheetFns = [];
  syncOverlayState();
  if (sheetReturnFocus?.isConnected && !sheetReturnFocus.closest('[inert]')) sheetReturnFocus.focus({ preventScroll: true });
}
let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}
function trackTitleHtml(t) {
  return `${art(t, 'art')}<div class="meta"><div class="t">${esc(t.title)}</div><div class="a">${esc(t.artist)}</div></div>`;
}
function trackMenu(t, ctx = {}) {
  if (!t) return;
  t = canon(t);
  const items = [
    { icon: 'next', label: 'Play next', fn: () => playNext(t) },
    { icon: 'queue', label: 'Add to queue', fn: () => addToQueue(t) },
    { icon: t.liked ? 'heartOn' : 'heart', label: t.liked ? 'Remove from Liked' : 'Like', fn: () => toggleLike(t) },
    { icon: 'plus', label: 'Add to playlist…', fn: () => playlistPicker(t) },
  ];
  if (ownMusic(t)) items.push({ icon: 'music', label: 'Choose mood mix', fn: () => moodMenu(t) });
  if (t.source !== 'local' && t.source !== 'youtube') {
    if (S.cached.has(t.id)) items.push({ icon: 'x', label: 'Remove download', fn: async () => { await removeDownload(t); toast('Download removed'); render(); renderPlayer(); } });
    else if (!S.downloading.has(t.id)) items.push({ icon: 'download', label: 'Save for offline', fn: () => { cacheTrack(canon(t), true); toast('Saving…'); } });
  }
  if (ctx.list && ctx.list.startsWith('pl:')) {
    const p = S.playlists.find(x => 'pl:' + x.id === ctx.list);
    if (p) {
      const occurrence = (S.lists[ctx.list] || []).slice(0, ctx.i).filter(x => x.id === t.id).length;
      let seen = 0;
      const index = p.ids.findIndex(id => id === t.id && seen++ === occurrence);
      items.push({ icon: 'x', label: 'Remove from this playlist', danger: true, fn: async () => { if (index >= 0) p.ids.splice(index, 1); await DB.put('playlists', p); render(); } });
    }
  }
  if (ctx.list === 'queue' && ctx.i !== S.qi) {
    items.push({ icon: 'x', label: 'Remove from queue', danger: true, fn: () => removeQueuedTrack(ctx.i) });
  }
  if (t.source === 'local') {
    items.push({ icon: 'trash', label: 'Delete from phone', danger: true, fn: async () => {
      if (!await askConfirm(`Delete “${t.title}”?`, 'The file is removed from Tunebox on this device.', 'Delete')) return;
      const c = curTrack();
      if (c && c.id === t.id) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
      S.queue = S.queue.filter(x => x.id !== t.id);
      S.qi = Math.min(S.qi, S.queue.length - 1);
      await deleteLocal(t);
      saveQueue(); render(); renderPlayer();
    } });
  }
  sheet(trackTitleHtml(t), items);
}
function playlistPicker(t) {
  const items = [{ icon: 'plus', label: 'New playlist', fn: () => newPlaylist(t) }]
    .concat(S.playlists.map(p => ({ icon: 'list', label: p.name, fn: () => addToPlaylist(p, t) })));
  sheet('<div class="t">Add to playlist</div>', items);
}
function playlistMenu(p) {
  sheet(`<div class="t">${esc(p.name)}</div>`, [
    { icon: 'edit', label: 'Rename', fn: async () => { const n = await askText('Rename playlist', 'Save', p.name); if (n) { p.name = n; await DB.put('playlists', p); render(); } } },
    { icon: 'download', label: 'Download playlist', fn: () => { downloadPlaylist(p); if (S.sub?.type === 'pl') render(); } },
    { icon: 'trash', label: 'Delete playlist', danger: true, fn: async () => {
      if (!await askConfirm(`Delete “${p.name}”?`, 'Its songs stay in your library.', 'Delete')) return;
      pausePlaylistDownload(p.id); playlistDownloadJobs.delete(p.id); savePlaylistJobs();
      await DB.del('playlists', p.id);
      S.playlists = S.playlists.filter(x => x !== p);
      S.sub = null; render();
    } },
  ]);
}

/* ---------------- Events ---------------- */
const PLAY_ACTS = new Set(['play', 'toggle-play', 'play-all', 'shuffle-all', 'q-play', 'next', 'prev', 'resume-current', 'release-play', 'lyric']);
const actions = {
  'home-pin': el => toggleHomePin(el.dataset.type, el.dataset.id, el.dataset.reference),
  'release-play': el => playRelease(el.dataset.id),
  'save-mix': el => saveHomeMix(el.dataset.id),
  'mix-edit': el => { S.libraryTrail.push({ ...S.sub }); S.sub = { type: 'mix-editor', id: el.dataset.id }; mixQuery = ''; resetPageScroll(); render(); },
  'mix-pick': async el => { const track = S.tracks.get(el.dataset.id); await setTrackMood(track, el.dataset.mix, !matchesHomeMix(track, el.dataset.mix)); renderMixCandidates(); },
  'download-library': () => resumeLibraryDownload(true),
  'pause-library': () => pauseLibraryDownload(),
  appearance: el => openThemePreview(el.dataset.theme),
  'theme-cancel': () => closeThemePreview(false),
  'theme-apply': () => closeThemePreview(true),
  'download-pl': el => downloadPlaylist(S.playlists.find(p => p.id === el.dataset.id)),
  'pause-pl': el => pausePlaylistDownload(el.dataset.id),
  'queue-remove': el => removeQueuedTrack(el.dataset.i),
  'queue-move': el => queueMoveMenu(el.dataset.i),
  'resume-current': () => { openNP(); if (!engPlaying()) togglePlay(); },
  tab: el => {
    if (S.tab === 'search' && el.dataset.tab === 'search' && !S.sub) { $('#q')?.focus({ preventScroll: true }); return; }
    resetPageScroll(); S.tab = el.dataset.tab; S.sub = null; S.libraryTrail = []; render();
    if (S.tab === 'search' && (searchSource() === 'mine' || (!S.results.length && !S.searching))) doSearch();
    scrollPageTo(0, 0);
  },
  play: el => playList(S.lists[el.dataset.list], +el.dataset.i, { mix: mixForList(el.dataset.list) }),
  'q-play': el => playIndex(+el.dataset.i),
  more: el => trackMenu((S.lists[el.dataset.list] || [])[+el.dataset.i], { list: el.dataset.list, i: +el.dataset.i }),
  'open-np': () => openNP(),
  'dock-expand': () => setDockCompact(false),
  'close-np': () => closeNP(),
  'toggle-play': () => togglePlay(),
  next: () => next(),
  prev: () => prev(),
  shuffle: () => toggleShuffle(),
  repeat: () => cycleRepeat(),
  'like-cur': () => toggleLike(curTrack()),
  'np-more': () => trackMenu(curTrack(), {}),
  'toggle-queue': () => togglePlayerPanel('queue'),
  'toggle-lyrics': () => togglePlayerPanel('lyrics'),
  lyric: el => seekToLyric(+el.dataset.i),
  'lyrics-shift': el => shiftLyrics(+el.dataset.by),
  'lyrics-retry': () => { const t = curTrack(); if (t) openLyrics(t, true); },
  'sleep-menu': () => sleepMenu(),
  'backup-save': () => saveBackup(),
  'backup-restore': () => $('#restorepick').click(),
  src: el => { resetPageScroll(); S.source = el.dataset.src === 'youtube' ? 'youtube' : 'mine'; store.set('source', S.source); S.results = []; render(); doSearch(); },
  open: el => {
    if (S.tab === 'library' && S.sub) S.libraryTrail.push({ ...S.sub });
    else S.libraryTrail = ['album', 'artist'].includes(el.dataset.type) ? [{ type: el.dataset.type === 'album' ? 'albums' : 'artists' }] : [];
    resetPageScroll(); S.tab = 'library'; S.sub = { type: el.dataset.type, id: el.dataset.id, reference: el.dataset.reference }; render(); scrollPageTo(0, 0);
  },
  back: () => { resetPageScroll(); S.sub = S.libraryTrail.pop() || null; render(); },
  'play-all': el => { const a = S.lists[el.dataset.list]; if (a && a.length) { if (S.shuffle) toggleShuffle(); playList(a, 0, { mix: mixForList(el.dataset.list) }); } },
  'shuffle-all': el => {
    const a = S.lists[el.dataset.list];
    if (!a || !a.length) return;
    if (!S.shuffle) { S.shuffle = true; store.set('shuffle', true); }
    playList(a, Math.floor(Math.random() * a.length), { mix: mixForList(el.dataset.list) });
  },
  'new-pl': () => newPlaylist(null),
  'pl-menu': el => { const p = S.playlists.find(x => x.id === el.dataset.id); if (p) playlistMenu(p); },
  import: () => $('#filepick').click(),
  sheet: el => { const f = sheetFns[+el.dataset.k]; closeSheet(); if (f) f(); },
  'sheet-close': () => closeSheet(),
  'sheet-confirm': () => answerSheet(true),
  'hide-install': () => { store.set('hideInstall', true); render(); },
  'retry-lookup': () => {
    if (!settings.lookup) return;
    lookupError = false;
    [...S.tracks.values()].filter(t => ownMusic(t) && (!hasCover(t) || t.lookupStatus === 'error')).forEach(t => enqueueLookup(t, false, true));
    pumpLookup(); updateLookupStatus();
  },
  'save-gd': () => {
    const folder = $('#gFolder');
    settings.gFolder = folder ? folder.value.trim() || 'Tunebox' : settings.gFolder;
    store.set('gFolder', settings.gFolder);
    toast('Google Drive settings saved');
    render();
  },
  'gd-sync': () => {
    const folder = $('#gFolder');
    if (folder && (folder.value.trim() || 'Tunebox') !== settings.gFolder) actions['save-gd']();
    driveSync();
  },
  'save-yt': () => {
    settings.ytKey = ($('#ytKey').value || '').trim();
    store.set('ytKey', settings.ytKey);
    toast(settings.ytKey ? 'YouTube key saved' : 'YouTube key cleared');
  },
  'clear-dl': async () => {
    const off = [...S.tracks.values()].filter(t => S.cached.has(t.id) && t.source !== 'local');
    if (!off.length) { toast('No downloads to remove'); return; }
    if (!await askConfirm(`Remove ${off.length} downloads?`, 'Likes and playlists are kept. You can download the songs again from Drive.', 'Remove')) return;
    stopPlaylistDownloads();
    const c = curTrack();
    for (const t of off) { if (!(c && c.id === t.id && !audio.paused)) await removeDownload(t); }
    toast('Downloads removed');
    render();
  },
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.matches(':disabled') || el.closest('[inert]')) return;
  const a = el.dataset.act;
  if (PLAY_ACTS.has(a)) unlock();
  const f = actions[a];
  if (f) { e.preventDefault(); f(el, e); }
});
document.addEventListener('input', e => {
  if (e.target.id === 'mixQuery') { mixQuery = e.target.value; renderMixCandidates(); }
  if (e.target.id === 'wallpaperBrightness') updateWallpaperBrightness(e.target.value);
  if (e.target.id === 'previewBrightness') updateWallpaperBrightness(e.target.value, true);
  if (e.target.id === 'q') {
    S.q = e.target.value;
    clearTimeout(sTimer);
    sTimer = setTimeout(doSearch, searchSource() === 'mine' ? 120 : 450);
  }
});
document.addEventListener('submit', e => {
  if (e.target.id === 'askForm') { e.preventDefault(); answerSheet($('#askInput').value.trim()); }
  if (e.target.id === 'searchForm') { e.preventDefault(); clearTimeout(sTimer); doSearch(); $('#q').blur(); }
});
document.addEventListener('change', e => {
  if (e.target.id === 'autoplay') { settings.autoplay = e.target.checked; store.set('autoplay', settings.autoplay); renderQueue(); }
  if (e.target.id === 'previewMotion' && themePreview) { themePreview.motion = e.target.checked; applyAppearance(themePreview.theme, themePreview.brightness, themePreview.motion); }
  if (e.target.id === 'skyMotion') { settings.skyMotion = e.target.checked; store.set('skyMotion', settings.skyMotion); applyAppearance(); }
  if (e.target.id === 'autoSave') { settings.autoSave = e.target.checked; store.set('autoSave', settings.autoSave); }
  if (e.target.id === 'lookup') {
    settings.lookup = e.target.checked;
    store.set('lookup', settings.lookup);
    if (settings.lookup) { [...S.tracks.values()].forEach(t => enqueueLookup(t)); pumpLookup(); }
    updateLookupStatus();
  }
  if (e.target.id === 'lyrics') { settings.lyrics = e.target.checked; store.set('lyrics', settings.lyrics); lyricsView.id = null; }
  if (e.target.id === 'restorepick') { restoreBackup(e.target.files[0]).finally(() => { e.target.value = ''; }); }
  if (e.target.id === 'filepick') { importFiles(e.target.files).finally(() => { e.target.value = ''; }); }
});
const seekEl = $('#seek');
seekEl.addEventListener('input', () => {
  seeking = true;
  const d = dur(), v = seekEl.value / 1000;
  seekEl.style.setProperty('--p', v * 100 + '%');
  $('#tCur').textContent = fmt(v * d);
  $('#tDur').textContent = '-' + fmt(Math.max(0, d - v * d));
});
seekEl.addEventListener('change', () => {
  const d = dur(), v = seekEl.value / 1000;
  if ((hasRealSrc() || (curIsYT() && ytLoaded())) && d) engSeek(v * d);
  else if (S.qi >= 0) S.restorePos = v * (curTrack().duration || 0);
  seeking = false;
  setPositionState();
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveQueue(); });

/* ---------------- Boot ---------------- */
async function init() {
  fillIcons(document);
  if (!navigator.onLine) document.body.classList.add('offline');
  try {
    const [tr, keys, pls] = await Promise.all([DB.all('tracks'), DB.keys('blobs'), DB.all('playlists')]);
    tr.forEach(t => S.tracks.set(t.id, t));
    rememberCatalogMatches(tr.filter(t => t.named === 'catalog' && t.art && !t.artFailed).map(t => ({ trackName: t.title, artistName: t.artist, collectionName: t.album, artworkUrl500: t.art, catalogSource: t.metadataSource, sourceUrl: t.metadataUrl, trackTimeMillis: (t.duration || 0) * 1000 })));
    keys.forEach(k => { if (!String(k).endsWith('#art')) S.cached.add(k); });
    tr.forEach(t => queueArtworkSave(t));
    S.playlists = pls.sort((a, b) => a.created - b.created);
  } catch (e) { toast('Storage unavailable: ' + e.message); }
  restoreQueue();
  const hadHash = /(access_token|error)=/.test(location.hash);
  const justConnected = gdHandleRedirect();
  if (hadHash && !justConnected && store.get('gdEver', false) && !gdToken()) setTimeout(driveAuthSheet, 300);
  render();
  renderPlayer();
  restorePlaylistDownloads();
  backfillCoverKeys();
  if (S.tab === 'search') doSearch();
  if (justConnected) {
    // first connect, or more than 6 h since the last sync: refresh the song list
    if (Date.now() - store.get('gdLastSync', 0) > 6 * 36e5) driveSync();
    else toast('Google Drive connected');
  }
  // Load covers prepared by the laptop before searching for missing metadata.
  refreshDriveCatalog().finally(queueRemainingCoverLookups);
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    let hadController = !!navigator.serviceWorker.controller;
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) { hadController = true; return; }
      if (refreshing) return;
      if (engPlaying()) { toast('Update ready. Reopen Tunebox when you finish listening.'); return; }
      refreshing = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      const checkUpdate = () => reg.update().catch(e => console.warn('sw update', e));
      document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });
      checkUpdate();
    }).catch(e => console.warn('sw', e));
  }
}
init();
