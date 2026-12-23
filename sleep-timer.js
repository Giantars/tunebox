'use strict';
/* Sleep timer. Playback progress drives it, because iOS slows ordinary timers
   down while the phone is locked but keeps reporting progress of playing audio. */
const SLEEP_FADE_MS = 10000;
let sleepTimer = null;   // { until } or { endOfSong: true }

function sleepLabel() {
  if (!sleepTimer) return '';
  return sleepTimer.endOfSong ? 'End of song' : Math.max(1, Math.ceil((sleepTimer.until - Date.now()) / 60000)) + ' min';
}
function renderSleepTimer() {
  const button = $('#btnSleep'), label = sleepLabel();
  if (button.dataset.label === label) return;
  button.dataset.label = label;
  button.classList.toggle('on', !!label);
  button.setAttribute('aria-label', label ? 'Sleep timer: ' + label : 'Sleep timer');
  $('#sleepText').textContent = label || 'Sleep';
}
function setSleepTimer(timer) {
  sleepTimer = timer;
  audio.volume = 1;
  renderSleepTimer();
}
function sleepMenu() {
  const minutes = n => ({ label: n + ' minutes', fn: () => { setSleepTimer({ until: Date.now() + n * 60000 }); toast(`Music stops in ${n} minutes`); } });
  const items = [15, 30, 45, 60].map(minutes);
  if (curTrack()) items.push({ label: 'End of this song', fn: () => { setSleepTimer({ endOfSong: true }); toast('Music stops after this song'); } });
  if (sleepTimer) items.unshift({ label: 'Turn off timer', danger: true, fn: () => { setSleepTimer(null); toast('Sleep timer off'); } });
  sheet(`<div class="t">Sleep timer${sleepTimer ? ' · ' + sleepLabel() : ''}</div>`, items);
}
function tickSleepTimer() {
  if (!sleepTimer?.until) return;
  const left = sleepTimer.until - Date.now();
  if (left <= 0) { engPause(); setSleepTimer(null); renderPlayer(); return; }
  // iPhones ignore volume set by web pages, so there the music simply stops.
  if (left < SLEEP_FADE_MS) audio.volume = Math.max(0, left / SLEEP_FADE_MS);
  renderSleepTimer();
}
// Pressing play after the time ran out while paused should play, not stop again.
function forgetPastSleepTimer() { if (sleepTimer?.until && sleepTimer.until <= Date.now()) setSleepTimer(null); }
// Called when a song finishes by itself. Returns true when the music should stop there.
function sleepAfterSong() {
  if (!sleepTimer?.endOfSong) return false;
  setSleepTimer(null);
  engPause();
  if (S.repeat !== 'one' && S.qi + 1 < S.queue.length) {
    // Leave the next song ready, so tomorrow starts there instead of on a finished one.
    S.qi++; if (S.pn > 0) S.pn--;
    S.restorePos = 0;
    audio.removeAttribute('src'); audio.load();
    if (curObjUrl) { URL.revokeObjectURL(curObjUrl); curObjUrl = null; }
    saveQueue();
  } else if (!curIsYT()) audio.currentTime = 0;
  renderPlayer(); refreshRows();
  return true;
}
setInterval(() => { if (!document.hidden) { if (!engPlaying()) forgetPastSleepTimer(); renderSleepTimer(); } }, 5000);
