'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

function player(size, downloaded = []) {
  const queue = Array.from({ length: size }, (_, i) => ({ id: i, title: 'Track ' + i, source: 'drive' }));
  const S = { queue, qi: 0, pn: 0, repeat: 'off', tracks: new Map(queue.map(t => [t.id, t])), cached: new Set(downloaded) };
  const navigator = { onLine: false };
  const isDownloadedTrack = t => t.source !== 'youtube' && S.cached.has(t.id);
  const noop = () => {};
  const context = vm.createContext({
    S, settings: { autoplay: true }, navigator, document: { addEventListener: noop }, window: { addEventListener: noop },
    isDownloadedTrack, canBrowseTrack: t => navigator.onLine || isDownloadedTrack(t),
    curTrack: () => S.queue[S.qi], curIsYT: () => S.queue[S.qi].source === 'youtube',
    gdToken: () => null, renderQueue: noop, saveQueue: noop, refreshRows: noop, shuffleArr: rows => rows.reverse(),
    esc: String, icon: () => '', row: () => '', $: () => null,
  });
  for (const file of ['queue.js', 'listening.js']) vm.runInContext(readFileSync(join(__dirname, '..', file), 'utf8'), context);
  return context;
}

test('natural playback stops at the last downloaded song, manual skips can wrap', () => {
  const p = player(20000, [0, 13000]);
  assert.equal(p.nextPlayableIndex(1), 13000);
  assert.equal(p.nextPlayableIndex(13001, { wrap: false }), -1);
  assert.equal(p.nextPlayableIndex(13001), 0);
  assert.equal(p.nextPlayableIndex(-1, { dir: -1 }), 13000);
  p.S.cached.clear();
  assert.equal(p.nextPlayableIndex(1), -1);
});

test('locked player skips unavailable Drive tracks and videos', () => {
  const p = player(4, [0, 3]);
  p.S.queue[1].source = 'youtube';
  p.navigator.onLine = true;
  assert.equal(p.nextPlayableIndex(1), 1);
  p.document.hidden = true;
  assert.equal(p.nextPlayableIndex(1), 3);
  p.gdToken = () => 'mock';
  assert.equal(p.nextPlayableIndex(1), 2);
});

test('autoplay counts only available songs and keeps the original queue intact', () => {
  const p = player(100, [0, 1]);
  p.S.qi = 1;
  assert.equal(p.fillAutoplay(), true);
  assert.equal(p.S.queue.length, 101);
  assert.equal(p.S.queue[2].id, 2);
  assert.equal(p.nextPlayableIndex(2, { wrap: false }), 100);
  assert.equal(p.S.queue[100].id, 0);
  assert.equal(p.fillAutoplay(), false);
});

test('Play next survives resume, hidden songs and removal of a queued item', () => {
  const p = player(10, [0, 2, 4]);
  p.S.pn = 4;
  p.setPlayingIndex(0);
  assert.equal(p.S.pn, 4);
  p.setPlayingIndex(p.nextPlayableIndex(1));
  assert.equal(p.S.pn, 2);
  assert.equal(p.removeQueuedTrack(4), true);
  assert.equal(p.S.pn, 1);
  assert.equal(p.S.queue[3].id, 3);
  assert.equal(p.S.queue[4].id, 5);
});

test('shuffle preserves Play next order including duplicates added while shuffled', () => {
  const p = player(5);
  p.S.qi = 2;
  p.insertPlayNext(p.S.tracks.get(1));
  p.insertPlayNext(p.S.tracks.get(4));
  p.S.shuffle = true; p.applyQueueShuffle();
  assert.deepEqual(p.S.queue.map(t => t.id), [2, 1, 4, 4, 3, 1, 0]);
  p.setPlayingIndex(1);
  p.insertPlayNext(p.S.tracks.get(0));
  p.S.shuffle = false; p.applyQueueShuffle();
  assert.equal(p.S.qi, 3);
  assert.equal(p.S.pn, 2);
  assert.deepEqual(p.S.queue.map(t => t.id), [0, 1, 2, 1, 4, 0, 3, 4]);
});

test('removing songs in shuffle keeps the original order and the right Play next copy', () => {
  const p = player(6);
  p.S.qi = 2;
  p.insertPlayNext(p.S.tracks.get(1));
  p.insertPlayNext(p.S.tracks.get(4));
  p.S.shuffle = true; p.applyQueueShuffle();
  p.removeQueuedTrack(1); // The priority copy of song 1.
  p.removeQueuedTrack(3); // The regular copy of song 4.
  p.S.shuffle = false; p.applyQueueShuffle();
  assert.equal(p.S.pn, 1);
  assert.deepEqual(p.S.queue.map(t => t.id), [0, 1, 2, 4, 3, 5]);
});

test('large queues render in batches with true queue indices across offline gaps', () => {
  const p = player(3000, Array.from({ length: 91 }, (_, i) => i * 2));
  const first = p.renderQueueContent();
  assert.equal(first.match(/data-queue-index=/g).length, 60);
  assert.match(first, /90 songs · Autoplay on/);
  assert.match(first, /Show 30 more/);
  assert.match(first, /data-queue-index="120"/);
  assert.doesNotMatch(first, /data-queue-index="121"/);
  p.showMoreQueuedSongs();
  assert.match(p.renderQueueContent(), /data-queue-index="180"/);
  p.setPlayingIndex(2);
  assert.doesNotMatch(p.renderQueueContent(), /data-queue-index="180"/);
});

test('preparation stops at three distinct upcoming songs', () => {
  const p = player(3000);
  p.navigator.onLine = true;
  p.S.queue[2] = p.S.queue[1];
  let tokenReads = 0;
  const ids = [];
  p.gdToken = () => { tokenReads++; return 'mock'; };
  p.doCache = async track => { ids.push(track.id); return null; };
  p.prepareUpcoming();
  assert.deepEqual(ids, [1, 3, 4]);
  assert.ok(tokenReads <= 4);
});
