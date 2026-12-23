'use strict';
/* Colour taken from the cover. Only hue and saturation come from the artwork. The
   stylesheet sets lightness, and --art-l darkens hues the eye sees as bright (yellow,
   green, cyan), so light text keeps its contrast on every cover. */
const artTints = new Map();   // track id -> { h, s, h2 }, or a pending promise
const NEUTRAL_TINT = { h: 240, s: 4, h2: 240, l: 1 };

// How far a colour used at 31% lightness must come down for secondary text to reach 4.5:1.
function tintLightness(h, s) {
  const linear = v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
  const luminance = l => {
    const a = s / 100 * Math.min(l, 1 - l);
    const channel = n => { const k = (n + h / 30) % 12; return linear(l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
    return .2126 * channel(0) + .7152 * channel(8) + .0722 * channel(4);
  };
  let factor = 1;
  while (factor > .5 && luminance(.31 * factor) > .072) factor -= .02;
  return Math.round(factor * 100) / 100;
}
function measureTint(image) {
  const size = 28, canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, size, size);
  const data = context.getImageData(0, 0, size, size).data;
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, x: 0, y: 0, s: 0 }));
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), chroma = max - min;
    if (chroma < .06) continue;
    const hue = (max === r ? ((g - b) / chroma + 6) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4) * 60;
    const light = (max + min) / 2, saturation = chroma / (1 - Math.abs(2 * light - 1) || 1);
    const bin = bins[Math.floor(hue / 15) % 24], angle = hue * Math.PI / 180;
    bin.weight += chroma; bin.s += saturation * chroma;
    bin.x += Math.cos(angle) * chroma; bin.y += Math.sin(angle) * chroma;
    total += chroma;
  }
  if (total / (size * size) < .035) return NEUTRAL_TINT; // Black, white and grey covers stay neutral.
  const hueOf = bin => (Math.atan2(bin.y, bin.x) * 180 / Math.PI + 360) % 360;
  const ranked = bins.filter(b => b.weight).sort((a, b) => b.weight - a.weight), main = ranked[0], h = hueOf(main);
  const apart = value => Math.abs(((value - h + 540) % 360) - 180);
  const second = ranked.find(b => b.weight > main.weight * .22 && apart(hueOf(b)) > 35);
  const s = Math.round(Math.min(62, Math.max(20, main.s / main.weight * 78)));
  return { h: Math.round(h), s, l: tintLightness(h, s), h2: Math.round(second ? hueOf(second) : h + 16) };
}
function tintOf(track) { const tint = artTints.get(track?.id); return tint && !(tint instanceof Promise) ? tint : null; }
function loadTint(track) {
  const known = artTints.get(track.id);
  if (known) return Promise.resolve(known);
  const src = artUrls.get(track.id) || (navigator.onLine && !track.hasArt ? track.art : '');
  if (!src) return Promise.resolve(null); // loadArt asks again once the stored cover is ready.
  const task = (async () => {
    let tint = NEUTRAL_TINT;
    try {
      const image = new Image();
      if (!src.startsWith('blob:')) image.crossOrigin = 'anonymous';
      image.src = src; await image.decode();
      tint = measureTint(image);
    } catch { /* The cover's server does not allow reading it. */ }
    artTints.set(track.id, tint);
    if (artTints.size > 400) artTints.delete(artTints.keys().next().value);
    return tint;
  })();
  artTints.set(track.id, task);
  return task;
}
function forgetTint(id) { artTints.delete(id); }
function tintVars(tint) { return `--art-h:${tint.h};--art-s:${tint.s}%;--art-h2:${tint.h2};--art-l:${tint.l}`; }
// Attributes for an element that takes its colour from a track's cover.
function tintAttributes(track) {
  if (!track) return '';
  const tint = tintOf(track);
  return ` data-tint="${esc(track.id)}"${tint ? ` style="${tintVars(tint)}"` : ''}`;
}
function setTint(el, tint) {
  if (!tint) { for (const name of ['--art-h', '--art-s', '--art-h2', '--art-l']) el.style.removeProperty(name); return; }
  el.style.setProperty('--art-h', tint.h); el.style.setProperty('--art-s', tint.s + '%'); el.style.setProperty('--art-h2', tint.h2); el.style.setProperty('--art-l', tint.l);
}
function paintTints() {
  $$('[data-tint]').forEach(el => {
    const id = el.dataset.tint, track = S.tracks.get(id) || (curTrack()?.id === id ? curTrack() : null);
    if (!track) return;
    const ready = tintOf(track);
    if (ready) { setTint(el, ready); return; }
    loadTint(track).then(tint => { if (tint && el.dataset.tint === id) setTint(el, tint); });
  });
}
function tintPlayer() {
  const track = curTrack();
  for (const el of [$('#np'), $('#mini')]) {
    if (!track) { delete el.dataset.tint; setTint(el, null); continue; }
    if (el.dataset.tint !== track.id) { el.dataset.tint = track.id; if (!hasCover(track)) setTint(el, NEUTRAL_TINT); }
  }
  paintTints();
}
