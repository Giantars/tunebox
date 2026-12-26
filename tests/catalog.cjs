const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(...tracks) {
  const ctx = vm.createContext({
    S: { tracks: new Map(tracks.map(t => [t.id, t])), cached: new Set(), tab: 'search', source: 'mine' },
    navigator: { onLine: true }, URL, AbortController, setTimeout, clearTimeout,
    ownMusic: t => t.source === 'drive' || t.source === 'local',
    hasCover: t => t.hasArt || (t.art && !t.artFailed),
    GDAPI: 'https://example.invalid', LOOKUP_VERSION: 4, lookupQ: [...tracks],
    store: { set() {} }, DB: { async putMany() {} }, gdToken: () => true,
    gdFetch: async () => ({ ok: true, text: async () => JSON.stringify(ctx.catalog) }),
    document: { body: { classList: { contains: () => false } } }, pageScroll: { scrollTop: 0 },
    renderPlayer() {}, updateLookupStatus() {}, queueArtworkSave() {}, refreshLookupTrack() {},
    $$: () => [], curTrack: () => null, searchSource: () => ctx.S.source,
    searches: 0, doSearch: () => ctx.searches++,
    catalog: { schema: 1, source: 'tunebox-uploader', tracks: [{ driveId: 'aa', title: 'Updated', art: 'https://example.invalid/a' }] },
  });
  for (const name of ['library.js', 'drive-catalog.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), ctx, { filename: name });
  }
  return ctx;
}

function song(rid, fields = {}) {
  return { id: 'gd:' + rid, rid, source: 'drive', title: 'Track ' + rid, artist: 'Artist', album: 'Album', ...fields };
}

test('manual sync discovers new files even when a startup refresh is still pending', async () => {
  const track = song('aa');
  const ctx = fixture(track);
  let finish;
  ctx.gdJSON = () => new Promise(resolve => { finish = resolve; });
  const startup = ctx.refreshDriveCatalog();
  const manual = ctx.refreshDriveCatalog(['folder-catalog'], true);
  finish({ files: [] });
  await Promise.all([startup, manual]);
  assert.equal(track.title, 'Updated');
  assert.equal(ctx.searches, 1);
});

test('a stale catalog cannot block the next catalog, or trigger a YouTube search', async () => {
  const track = song('aa');
  const ctx = fixture(track);
  ctx.S.source = 'youtube';
  const valid = ctx.gdFetch;
  ctx.gdFetch = url => url.includes('/old?') ? { ok: false, status: 404 } : valid();
  assert.equal(await ctx.refreshDriveCatalog(['old', 'valid'], true), 1);
  assert.equal(track.title, 'Updated');
  assert.equal(ctx.searches, 0);
});

test('catalog retains a remote fallback for downloaded covers and refreshes Library search once', async () => {
  const track = song('aa', { hasArt: true, liked: 9 });
  const ctx = fixture(track, song('bb'));
  await ctx.refreshDriveCatalog(['catalog'], true);
  await ctx.refreshDriveCatalog(['catalog'], true);
  assert.equal(track.art, ctx.catalog.tracks[0].art);
  assert.ok(track.hasArt);
  assert.equal(track.liked, 9);
  assert.deepEqual(ctx.lookupQ.map(t => t.rid), ['bb']);
  assert.equal(ctx.searches, 1);
});

test('one scan finds all on-screen copies without scanning again per offscreen song', async () => {
  const tracks = Array.from({ length: 500 }, (_, i) => song(String(i)));
  const ctx = fixture(...tracks);
  const elements = [{ dataset: { tid: 'gd:2' } }, { dataset: { tid: 'gd:2' } }];
  const touched = [];
  let scans = 0;
  ctx.$$ = () => { scans++; return elements; };
  ctx.refreshLookupTrack = (track, copies) => touched.push([track.id, copies.length]);
  ctx.catalog.tracks = tracks.map(t => ({ driveId: t.rid, title: t.title, art: 'https://example.invalid/a' }));
  assert.equal(await ctx.applyDriveCatalog(ctx.catalog), 500);
  assert.equal(ctx.lookupQ.length, 0);
  assert.equal(scans, 1);
  assert.deepEqual(touched, [['gd:2', 2]]);
});

test('grouping keeps a downloaded song with its album and respects later edits and offline visibility', () => {
  const art = 'https://example.invalid/shared.jpg';
  const a = song('aa', { art, hasArt: true, coverKey: 'embedded', metadataSource: 'drive-catalog' });
  const b = song('bb', { art, album: 'Other', artist: 'Other' });
  const ctx = fixture(a, b);
  const groups = ctx.musicCollections();
  assert.equal(groups.albums.size, 1);
  assert.equal(groups.artists.size, 2);
  assert.equal(ctx.musicCollections(), groups);
  b.art = 'https://example.invalid/different.jpg';
  b.artistCredits = ['Artist', 'Guest'];
  b.liked = 5;
  const edited = ctx.musicCollections();
  assert.equal(edited.albums.size, 2);
  assert.ok(edited.artists.has('guest'));
  assert.equal([...edited.albums.values()].find(group => group.tracks.includes(b)).liked, 1);
  ctx.S.cached.add(a.id);
  ctx.navigator.onLine = false;
  assert.equal(ctx.musicCollections().albums.size, 1);
  assert.equal(ctx.musicCollections().artists.size, 1);
});

test('a placeholder credit does not invent artists N and A', () => {
  const ctx = fixture(song('aa', { artist: 'N/A' }), song('bb', { artist: 'AC/DC' }));
  assert.deepEqual([...ctx.musicCollections().artists.keys()], ['ac/dc']);
});

test('new release metadata needs a known library and a valid ID and always supplies a sortable artist', async () => {
  const ctx = fixture(song('aa'));
  const release = { title: 'Release', releaseArtist: 'Guest', releaseDiscoveredAt: Date.now() };
  const doc = { ...ctx.catalog, tracks: [{ ...release, driveId: 'new' }, { ...release, driveId: ' ' }] };
  assert.equal(await ctx.applyDriveCatalog(doc), 0);
  doc.tracks.push(...ctx.catalog.tracks);
  assert.equal(await ctx.applyDriveCatalog(doc), 2);
  assert.equal(ctx.S.tracks.get('gd:new').artist, 'Guest');
  assert.equal(ctx.S.tracks.size, 2);
});

test('stored artwork waits for nearby rows while the player and sheet load immediately', async () => {
  const views = ['player', 'sheet', 'queue', ...Array(500).fill('page')];
  const tracks = views.map((view, i) => song(String(i), { hasArt: true }));
  const elements = views.map((view, i) => ({ dataset: { tid: tracks[i].id }, view, isConnected: true }));
  const reads = [], observers = [];
  class Observer {
    constructor(callback, { root }) { this.root = root; this.callback = callback; this.targets = new Set(); observers.push(this); }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    intersect(target) { this.callback([{ target, isIntersecting: true }], this); }
  }
  const player = fixture(...tracks);
  const queue = { contains: el => el.view === 'queue' };
  Object.assign(player, {
    window: { IntersectionObserver: Observer }, IntersectionObserver: Observer, queueMicrotask,
    artUrls: new Map(), curTrack: () => tracks[0], getBlob: async id => { reads.push(id); return null; },
    document: { addEventListener() {} }, pageScroll: { contains: el => el.view === 'page' },
    $: () => queue, $$: () => elements,
  });
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  vm.runInContext(app.slice(app.indexOf('function artSrc('), app.indexOf('function swapArt(')), player);
  tracks.forEach(t => player.artSrc(t));
  await Promise.resolve();
  assert.deepEqual(reads, ['gd:0#art', 'gd:1#art']);
  const pageObserver = observers.find(o => o.root === player.pageScroll);
  assert.equal(pageObserver.targets.size, 500);
  pageObserver.intersect(elements[80]);
  observers.find(o => o.root === queue).intersect(elements[2]);
  assert.deepEqual(reads.slice(2), ['gd:80#art', 'gd:2#art']);
});
