const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(file) {
  const handlers = {}, queued = [];
  class Element {
    classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    style = { setProperty() {}, removeProperty() {} };
    dataset = {};
    isConnected = true;
    matches() { return false; }
    closest(selector) { return selector === '[inert]' ? null : this; }
  }
  const document = {
    body: new Element(), querySelectorAll: () => [],
    addEventListener(type, fn) { handlers[type] = fn; },
  };
  const ctx = vm.createContext({
    window: { addEventListener() {} }, document, Element, performance: { now: () => 400 },
    S: { lists: { search: [{ id: 'song', title: 'Title' }] }, queue: [], qi: 0 },
    curTrack: () => null, canBrowseTrack: () => true, pageScroll: { scrollTop: 0 },
    playNext: (track, opts) => queued.push([track.id, opts.startIfEmpty]),
    announceQueue() {}, setTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), ctx, { filename: file });
  return { handlers, Element, document, queued };
}

test('a search tap dismisses the keyboard, but stopping a moving shelf or sheet never activates it', () => {
  const { handlers, Element, document } = fixture('interactions.js');
  const control = new Element(), page = new Element(), shelf = new Element(), sheet = new Element();
  const actions = [];
  let surface = page;
  document.activeElement = { id: 'q', blur: () => actions.push('blur') };
  control.click = () => actions.push('press');
  control.closest = selector => {
    if (selector === '[data-act]') return control;
    if (selector === '.cards' && surface === page) return shelf;
    if (selector.includes(surface === page ? '#pageScroll' : '.sheet-card')) return surface;
    return null;
  };
  const point = { identifier: 1, clientX: 120, clientY: 120 };
  const event = { target: control, changedTouches: [point], touches: [point] };
  function tap(move = () => {}) { handlers.touchstart(event); move(); handlers.touchend(event); }
  tap(() => { shelf.scrollLeft = 25; });
  tap(() => { surface.scrollTop = 90; });
  assert.deepEqual(actions, []);
  tap();
  assert.deepEqual(actions.splice(0), ['blur', 'press']);
  handlers.scroll({ target: shelf });
  tap();
  surface = sheet;
  handlers.scroll({ target: sheet });
  tap();
  assert.deepEqual(actions, []);
});

test('Play next uses the final swipe distance and direction, including a retracted swipe', () => {
  const { handlers, Element, queued } = fixture('song-swipes.js');
  const row = new Element();
  row.dataset = { trackId: 'song', list: 'search', i: '0' };
  row.clientWidth = 340;
  const target = new Element();
  target.closest = selector => selector.includes('[data-swipe-queue]') ? row : null;
  function swipe(mid, end, dy = 0) {
    handlers.pointerdown({ target, button: 0, pointerId: 1, isPrimary: true, clientX: 245, clientY: 150 });
    handlers.pointermove({ pointerId: 1, clientX: 245 - mid, clientY: 150 });
    handlers.pointerup({ pointerId: 1, clientX: 245 - end, clientY: 150 + dy });
  }
  swipe(110, 30);
  swipe(100, 110, 150);
  assert.deepEqual(queued, []);
  swipe(42, 105);
  assert.deepEqual(queued, [['song', false]]);
});
