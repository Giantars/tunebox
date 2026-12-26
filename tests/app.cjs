'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const app = read('app.js');
function section(start, end) {
  const i = app.indexOf(start), j = app.indexOf(end, i + 1);
  assert.ok(i >= 0 && j > i);
  return app.slice(i, j);
}

test('the offline shell includes all styles and scripts used by the same release', () => {
  const html = read('index.html');
  const sw = vm.runInNewContext(read('sw.js') + '\n;({ VERSION, SHELL })', { self: { addEventListener() {} } });
  const version = sw.VERSION.split('-v')[1];
  for (const [, file] of html.matchAll(/(?:href|src)="([^"]+\.(?:css|js)\?v=\d+)"/g)) {
    assert.ok(sw.SHELL.includes(file), file);
    assert.ok(file.endsWith('?v=' + version), file);
    assert.ok(read(file.split('?')[0]).length);
  }
  assert.ok(app.includes('Tunebox · Version ' + version));
});

test('Library search matches credits and accents and retains results after the first page', async () => {
  const context = vm.createContext({
    S: { q: 'etais guest' }, searchSource: () => 'mine', renderResults() {},
    visibleLibraryTracks: () => Array.from({ length: 250 }, (_, i) => ({
      title: 'T’étais où', artist: 'Example', artistCredits: ['Example', { name: 'Guest' }], added: i,
    })),
  });
  vm.runInContext(section('function searchText(', 'function viewSearch(')
    + section('let sTok =', 'function listFor('), context);
  await context.doSearch();
  assert.equal(context.S.results.length, 250);
  assert.equal(context.S.results[0].added, 249);
  assert.equal(context.searchText("T'etais ou"), context.searchText('T’étais où'));
});

test('removing earlier songs and priority entries cannot shift the current song', () => {
  const queue = ['before', 'before', 'now', 'first', 'other', 'last'].map(id => ({ id }));
  const S = { queue, orig: queue.slice(), qi: 2, pn: 2 };
  const ctx = vm.createContext({ S, curTrack: () => S.queue[S.qi], saveQueue() {}, renderPlayer() {} });
  vm.runInContext(section('function removeFromPlayback(', '/* ---------------- Playlists'), ctx);
  ctx.removeFromPlayback(new Set(['before', 'first']));
  assert.equal(ctx.curTrack().id, 'now');
  assert.equal(S.qi, 0);
  assert.equal(S.pn, 1);
  assert.deepEqual(S.orig.map(t => t.id), ['now', 'other', 'last']);
});

test('Home opens the same ordered release as Library and filters unavailable songs', () => {
  const tracks = [2, 1, 3].map(n => ({
    id: 'song' + n, source: 'drive', album: 'Example album', artist: 'Artist', title: 'Song ' + n,
    trackNumber: n, releaseArtist: 'Artist', releaseDiscoveredAt: Date.now(),
  }));
  const ctx = vm.createContext({
    navigator: { onLine: false },
    S: { tracks: new Map(tracks.map(t => [t.id, t])), cached: new Set(['song1', 'song2']) },
    document: { addEventListener() {} }, ownMusic: () => true, hasCover: () => false,
    icon: () => '', art: () => '', esc: String, playList(arr) { ctx.played = arr; },
  });
  vm.runInContext(read('library.js') + '\n' + read('home-mixes.js'), ctx);
  const groups = ctx.musicCollections();
  const html = ctx.renderReleaseHighlights(groups);
  assert.equal(html.match(/class="record-open"/g).length, 1);
  ctx.playRelease({ dataset: { id: [...groups.albums.keys()][0] } });
  assert.deepEqual(Array.from(ctx.played, t => t.id), ['song1', 'song2']);
});
