'use strict';
/* Likes, playlists and play counts exist only in this browser's storage. A backup
   file moves them to a new phone. It holds no audio, sign-ins or API keys. */
const BACKUP_FIELDS = ['id', 'source', 'rid', 'title', 'artist', 'album', 'albumArtist', 'trackNumber', 'discNumber', 'duration', 'art',
  'fname', 'ext', 'size', 'added', 'liked', 'plays', 'lastPlayed', 'moodOverrides'];

function buildBackup() {
  const listed = new Set(S.playlists.flatMap(p => p.ids));
  const tracks = [...S.tracks.values()].filter(t => t.source === 'drive' || t.liked || t.plays || t.lastPlayed || t.moodOverrides || listed.has(t.id));
  return {
    app: 'tunebox', schema: 1, created: new Date().toISOString(),
    tracks: tracks.map(t => Object.fromEntries(BACKUP_FIELDS.filter(k => t[k]).map(k => [k, t[k]]))),
    playlists: S.playlists.map(({ id, name, ids, created }) => ({ id, name, ids, created })),
    settings: { gFolder: settings.gFolder, appearance: settings.appearance, wallpaperBrightness: settings.wallpaperBrightness, homePins: homePins() },
  };
}
async function saveBackup() {
  const name = `tunebox-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([JSON.stringify(buildBackup())], name, { type: 'application/json' });
  if (isIOS() && navigator.canShare?.({ files: [file] })) {
    // The share sheet offers Save to Files, which an installed iPhone app handles reliably.
    try { await navigator.share({ files: [file] }); }
    catch (e) { if (e.name !== 'AbortError') toast("Couldn't save the backup: " + e.message); return; }
  } else {
    const link = document.createElement('a'), url = URL.createObjectURL(file);
    link.href = url; link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  store.set('lastBackup', Date.now());
  toast('Backup saved');
  if (S.tab === 'settings') render({ background: true });
}

// A backup is a file from outside the app: accept only known fields of the expected type.
function backupTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = key => (['string', 'number'].includes(typeof raw[key]) ? String(raw[key]).slice(0, 1000) : '');
  const number = key => (Number.isFinite(raw[key]) && raw[key] > 0 ? raw[key] : 0);
  const t = { id: text('id'), source: text('source'), rid: text('rid') };
  const prefix = { drive: 'gd:', youtube: 'yt:', local: 'lo:' }[t.source];
  if (!prefix || !t.id.startsWith(prefix) || (t.source !== 'local' && t.id !== prefix + t.rid)) return null;
  for (const key of ['title', 'artist', 'album', 'albumArtist', 'trackNumber', 'discNumber', 'fname', 'ext']) t[key] = text(key);
  for (const key of ['duration', 'size', 'added', 'liked', 'plays', 'lastPlayed']) t[key] = number(key);
  t.art = /^https:\/\//i.test(text('art')) ? text('art') : '';
  t.title ||= 'Untitled'; t.artist ||= 'Unknown artist';
  const moods = Object.keys(HOME_MIXES).filter(id => typeof raw.moodOverrides?.[id] === 'boolean').map(id => [id, raw.moodOverrides[id]]);
  if (moods.length) t.moodOverrides = Object.fromEntries(moods);
  return t;
}
// Adds to what is here and never removes anything, so restoring twice is harmless.
async function applyBackup(data) {
  if (data?.app !== 'tunebox' || data.schema !== 1 || !Array.isArray(data.tracks) || !Array.isArray(data.playlists)) throw new Error('This is not a Tunebox backup.');
  const localFiles = new Map([...S.tracks.values()].filter(t => t.source === 'local').map(t => [t.fname + '|' + t.size, t]));
  const ids = new Map(), changed = [];
  let missing = 0;
  for (const raw of data.tracks) {
    const saved = backupTrack(raw);
    if (!saved) continue;
    // Imported files get a new ID on each device, so recognise them by name and size.
    let track = S.tracks.get(saved.id) || (saved.source === 'local' ? localFiles.get(saved.fname + '|' + saved.size) : null);
    if (!track) {
      if (saved.source === 'local') { missing++; continue; }
      const { liked, plays, lastPlayed, moodOverrides, ...details } = saved;
      track = details;
    }
    ids.set(saved.id, track.id);
    track.liked = track.liked || saved.liked;
    track.plays = Math.max(track.plays || 0, saved.plays);
    track.lastPlayed = Math.max(track.lastPlayed || 0, saved.lastPlayed);
    if (saved.moodOverrides) track.moodOverrides = { ...saved.moodOverrides, ...track.moodOverrides };
    changed.push(track);
  }
  const playlists = [];
  for (const raw of data.playlists) {
    if (typeof raw?.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !Array.isArray(raw.ids)) continue;
    const songs = raw.ids.map(id => ids.get(id)).filter(Boolean);
    const existing = S.playlists.find(p => p.id === raw.id);
    const p = existing ? { ...existing, ids: [...existing.ids] } : { id: raw.id, name: raw.name.slice(0, 200) || 'Playlist', ids: [], created: Number(raw.created) || Date.now() };
    p.ids.push(...songs.filter(id => !p.ids.includes(id)));
    playlists.push(p);
  }
  // Store everything before the library starts showing new songs and playlists.
  if (changed.length) await DB.putMany('tracks', changed);
  if (playlists.length) await DB.putMany('playlists', playlists);
  changed.forEach(t => S.tracks.set(t.id, t));
  S.playlists = [...S.playlists.map(p => playlists.find(x => x.id === p.id) || p), ...playlists.filter(p => !S.playlists.some(x => x.id === p.id))];
  const extra = data.settings || {};
  if (typeof extra.gFolder === 'string' && extra.gFolder.trim() && !store.get('gdEver', false)) { settings.gFolder = extra.gFolder.trim().slice(0, 200); store.set('gFolder', settings.gFolder); }
  if (Array.isArray(extra.homePins) && !homePins().length) {
    store.set('homePins', extra.homePins.filter(p => ['album', 'pl'].includes(p?.type) && typeof p.id === 'string')
      .map(p => ({ type: p.type, id: p.id, ...(p.type === 'album' ? { reference: ids.get(p.reference) || '' } : {}) })).slice(0, 6));
  }
  return { songs: changed.length, playlists: playlists.length, missing };
}
async function restoreBackup(file) {
  if (!file) return;
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error('This file is too large to be a Tunebox backup.');
    let data;
    try { data = JSON.parse(await file.text()); } catch { throw new Error('This is not a Tunebox backup.'); }
    const r = await applyBackup(data);
    render(); renderPlayer(); queueRemainingCoverLookups();
    sheet(`<div class="meta"><div class="t">Backup restored</div><div class="a restore-note">${r.songs} songs and ${r.playlists} playlists are up to date.${r.missing ? ` ${r.missing} imported files are not on this device. Add them in My files, then restore again to bring back their likes and playlists.` : ''}</div></div>`, []);
  } catch (e) { toast(e.message || "Couldn't read this backup"); }
}
function backupSettingsHTML() {
  const last = store.get('lastBackup', 0);
  return `<div class="group"><div class="set-head">Backup</div>
    <div class="small">Your favorites, playlists and play counts live only on this device. Save a copy before changing phones or clearing Safari data. Songs and sign-ins are not included.</div>
    <div class="list-head" style="margin:14px 0 8px"><button class="btn" data-act="backup-save">Save backup</button><button class="btn" data-act="backup-restore">Restore</button></div>
    <div class="small">${last ? 'Last saved ' + new Date(last).toLocaleDateString(undefined, { dateStyle: 'medium' }) + '.' : 'No backup saved yet.'} Restoring adds to what is here and removes nothing.</div></div>`;
}
