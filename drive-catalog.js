'use strict';
const DRIVE_CATALOG_NAME = '_tunebox_library.json';
let driveCatalogRefresh = null, lastDriveCatalogCheck = 0;

function catalogEntry(entry) {
  if (!entry || typeof entry.driveId !== 'string' || !entry.driveId.trim() || typeof entry.title !== 'string' || !entry.title.trim()) return null;
  const clean = value => typeof value === 'string' ? value.slice(0, 1000).trim() : '';
  const names = Array.isArray(entry.artistCredits) ? [...new Set(entry.artistCredits.filter(n => typeof n === 'string').map(clean).filter(Boolean))].slice(0, 50) : [];
  return { driveId: entry.driveId, title: clean(entry.title), artist: clean(entry.artist) || names.join(' / '),
    artistCredits: names, album: clean(entry.album), albumArtist: clean(entry.albumArtist),
    catalogAlbumId: clean(entry.catalogAlbumId), art: /^https:\/\//i.test(entry.art || '') ? clean(entry.art) : '',
    duration: Number.isFinite(+entry.duration) && +entry.duration > 0 && +entry.duration < 86400 ? +entry.duration : 0,
    trackNumber: clean(String(entry.trackNumber || '')), discNumber: clean(String(entry.discNumber || '')),
    bpm: +entry.bpm >= 40 && +entry.bpm <= 220 ? +entry.bpm : 0,
    tempoConfidence: +entry.tempoConfidence >= 0 && +entry.tempoConfidence <= 1 ? +entry.tempoConfidence : 0,
    energy: +entry.energy >= 0 && +entry.energy <= 1 ? +entry.energy : 0,
    featureSource: clean(entry.featureSource), releaseDate: clean(entry.releaseDate), releaseArtist: clean(entry.releaseArtist),
    releaseDiscoveredAt: Number.isFinite(+entry.releaseDiscoveredAt) && +entry.releaseDiscoveredAt <= Date.now() + 864e5 ? +entry.releaseDiscoveredAt : 0 };
}
async function applyDriveCatalog(document) {
  if (document?.schema !== 1 || document.source !== 'tunebox-uploader' || !Array.isArray(document.tracks) || document.tracks.length > 100000) return 0;
  const byDriveId = new Map([...S.tracks.values()].filter(t => t.source === 'drive').map(t => [t.rid, t]));
  const knownLibrary = document.tracks.some(entry => byDriveId.has(entry?.driveId));
  if (!knownLibrary) return 0;
  if (document.releaseWatch && typeof document.releaseWatch.enabled === 'boolean') store.set('releaseWatch', document.releaseWatch);
  const changed = [], matched = new Set();
  for (const raw of document.tracks) {
    const entry = catalogEntry(raw);
    let track = entry && byDriveId.get(entry.driveId);
    if (!track && entry?.releaseArtist && entry.releaseDiscoveredAt > Date.now() - 30 * 864e5) {
      track = { id: 'gd:' + entry.driveId, rid: entry.driveId, source: 'drive', artist: entry.releaseArtist, added: Date.now() };
      byDriveId.set(entry.driveId, track); S.tracks.set(track.id, track);
    }
    if (!track) continue;
    const before = JSON.stringify(track);
    // These credits are from the exact recording uploaded, not a name search.
    for (const key of ['title', 'artist', 'album', 'albumArtist', 'catalogAlbumId', 'trackNumber', 'discNumber']) if (entry[key]) track[key] = entry[key];
    if (entry.artistCredits.length && (track.artistCredits?.length !== entry.artistCredits.length ||
        entry.artistCredits.some((name, i) => track.artistCredits[i] !== name))) track.artistCredits = entry.artistCredits;
    if (entry.duration && !track.duration) track.duration = entry.duration;
    if (entry.bpm) { track.bpm = entry.bpm; track.tempoConfidence = entry.tempoConfidence; track.energy = entry.energy; track.featureSource = entry.featureSource; }
    if (entry.releaseDate) track.releaseDate = entry.releaseDate;
    if (entry.releaseArtist) { track.releaseArtist = entry.releaseArtist; track.releaseDiscoveredAt = entry.releaseDiscoveredAt; }
    // Keep the online fallback even when the embedded image is available.
    // Removing a download deletes its image, but the album must stay intact.
    if (entry.art) { track.art = entry.art; track.artFailed = false; }
    track.metadataSource = 'drive-catalog'; track.named = 'drive-catalog';
    if (entry.art || track.hasArt) {
      track.looked = 1; track.lookupStatus = 'matched'; track.lookupVersion = LOOKUP_VERSION; track.lookupRetryAt = 0;
      matched.add(track.id);
    }
    if (JSON.stringify(track) !== before) changed.push(track);
  }
  // Filter outstanding searches once, even for a full-library refresh.
  let pending = 0;
  for (const track of lookupQ) if (!matched.has(track.id)) lookupQ[pending++] = track;
  lookupQ.length = pending;
  if (!changed.length) return 0;
  await DB.putMany('tracks', changed);
  const mounted = new Map(), currentId = curTrack()?.id;
  for (const el of $$('[data-tid]')) {
    const id = el.dataset.tid;
    if (!mounted.has(id)) mounted.set(id, []);
    mounted.get(id).push(el);
  }
  for (const track of changed) {
    queueArtworkSave(track);
    if (mounted.has(track.id) || track.id === currentId) refreshLookupTrack(track, mounted.get(track.id) || []);
  }
  return changed.length;
}
async function fetchDriveCatalog(id) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await gdFetch(`${GDAPI}/files/${encodeURIComponent(id)}?alt=media`, { signal: controller.signal });
    if (!response.ok) throw new Error('Cover catalog HTTP ' + response.status);
    const data = await response.text();
    if (data.length > 10 * 1024 * 1024) throw new Error('Cover catalog is too large');
    return applyDriveCatalog(JSON.parse(data));
  } finally { clearTimeout(timer); }
}
async function refreshDriveCatalog(ids = null, force = false) {
  // Startup can still be reading a catalog saved before a manual folder
  // scan. An explicit sync must apply its own catalog to the newly found IDs.
  while (driveCatalogRefresh) {
    if (!force) return driveCatalogRefresh;
    await driveCatalogRefresh;
  }
  if (!navigator.onLine || !gdToken() || (!force && Date.now() - lastDriveCatalogCheck < 300000)) return 0;
  if (!ids && ![...S.tracks.values()].some(t => t.source === 'drive')) return 0;
  const task = (async () => {
    try {
      if (!ids) {
        const q = encodeURIComponent(`name='${DRIVE_CATALOG_NAME}' and mimeType='application/json' and trashed=false`);
        const response = await gdJSON(`${GDAPI}/files?q=${q}&fields=files(id)&pageSize=100`);
        ids = (response.files || []).map(f => f.id);
      }
      let count = 0, failed = false;
      for (const id of [...new Set(ids)].slice(0, 20)) {
        try { count += await fetchDriveCatalog(id); }
        catch (error) {
          failed = true;
          console.warn('Drive cover catalog', error.message);
          if (error.message === 'DRIVE_AUTH' || error.name === 'AbortError' || !navigator.onLine) break;
        }
      }
      if (!failed || count) lastDriveCatalogCheck = Date.now();
      if (count) {
        const top = pageScroll.scrollTop, compact = document.body.classList.contains('dock-compact');
        if (['home', 'library'].includes(S.tab) && !document.body.classList.contains('overlay-open') && S.sub?.type !== 'mix-editor') {
          render({ background: true }); scrollPageTo(0, top); if (compact) setDockCompact(true, 'covers');
        } else if (S.tab === 'search' && searchSource() === 'mine') doSearch();
        renderPlayer(); updateLookupStatus();
      }
      return count;
    } catch (error) { console.warn('Drive cover catalog', error.message); return 0; }
  })();
  driveCatalogRefresh = task;
  try { return await task; }
  finally { if (driveCatalogRefresh === task) driveCatalogRefresh = null; }
}
function queueRemainingCoverLookups() {
  [...S.tracks.values()].forEach(t => enqueueLookup(t));
}
