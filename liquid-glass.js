'use strict';
/* Bends the page behind the glass, the way a thick lens does at its rim.
   Only Chromium can run an SVG filter on what lies behind an element. Safari and
   Firefox keep the blurred glass from app.css, so nothing here is required. */
(() => {
  const chromium = /\bChrome\//.test(navigator.userAgent) && CSS.supports('backdrop-filter', 'url(#a)');
  if (!chromium || matchMedia('(prefers-reduced-transparency:reduce)').matches) return;
  const NS = 'http://www.w3.org/2000/svg';
  const defs = document.createElementNS(NS, 'svg');
  defs.setAttribute('aria-hidden', 'true');
  defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  document.body.append(defs);

  // Two pictures per size: how far each pixel is bent, and where the frosted middle sits.
  const pictures = new Map();
  function draw(width, height, radius) {
    const key = [width, height, radius].join('x');
    if (pictures.has(key)) return pictures.get(key);
    const band = Math.min(20, height * .34), reach = Math.min(25, height * .42);
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d'), bend = context.createImageData(width, height), frost = context.createImageData(width, height);
    for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) {
      const px = x + .5 - width / 2, py = y + .5 - height / 2;
      const qx = Math.abs(px) - (width / 2 - radius), qy = Math.abs(py) - (height / 2 - radius);
      const corner = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const depth = radius - corner - Math.min(Math.max(qx, qy), 0);
      let nx = 0, ny = 0;
      if (corner > 0) { nx = Math.max(qx, 0) / corner * Math.sign(px); ny = Math.max(qy, 0) / corner * Math.sign(py); }
      else if (qx > qy) nx = Math.sign(px); else ny = Math.sign(py);
      const t = Math.min(1, Math.max(0, 1 - depth / band)), pull = 1 - Math.sqrt(1 - t * t); // Profile of a rounded glass edge.
      bend.data[i] = 128 - nx * pull * 127; bend.data[i + 1] = 128 - ny * pull * 127; bend.data[i + 2] = 128; bend.data[i + 3] = 255;
      const middle = Math.min(1, Math.max(0, (depth - band * .3) / (band * .7)));
      frost.data[i + 3] = 255 * middle * middle * (3 - 2 * middle);
    }
    const save = data => { context.putImageData(data, 0, 0); return canvas.toDataURL(); };
    const made = { bend: save(bend), frost: save(frost), reach };
    pictures.set(key, made);
    if (pictures.size > 24) pictures.delete(pictures.keys().next().value);
    return made;
  }
  const make = (name, attributes) => { const el = document.createElementNS(NS, name); for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v); return el; };
  let count = 0;
  function lens(width, height, radius) {
    const { bend, frost, reach } = draw(width, height, radius), box = { x: 0, y: 0, width, height };
    const filter = make('filter', { id: 'lens' + ++count, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB', ...box });
    const middle = make('feMerge', {});
    middle.append(make('feMergeNode', { in: 'bent' }), make('feMergeNode', { in: 'core' }));
    filter.append(
      make('feImage', { href: bend, preserveAspectRatio: 'none', result: 'bend', ...box }),
      make('feImage', { href: frost, preserveAspectRatio: 'none', result: 'middle', ...box }),
      make('feDisplacementMap', { in: 'SourceGraphic', in2: 'bend', scale: reach * 2, xChannelSelector: 'R', yChannelSelector: 'G', result: 'bent' }),
      make('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: 6, result: 'soft' }),
      make('feComposite', { in: 'soft', in2: 'middle', operator: 'in', result: 'core' }), middle);
    defs.append(filter);
    return filter;
  }
  const ready = pics => Promise.all([pics.bend, pics.frost].map(src => { const image = new Image(); image.src = src; return image.decode().catch(() => {}); }));

  // The bar and mini player change size as they morph: stretch the current lens
  // while they move, then cut an exact one once they rest.
  function follow(el) {
    let filter = null, timer = null, request = 0;
    const size = () => [el.offsetWidth, el.offsetHeight];
    async function cut() {
      const [width, height] = size(), mine = ++request;
      if (width < 20 || height < 20) return;
      const radius = Math.min(height / 2, parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0);
      await ready(draw(width, height, radius));
      if (mine !== request || size().join() !== [width, height].join()) return;
      const old = filter;
      filter = lens(width, height, radius);
      el.style.setProperty('--refract', `url(#${filter.id})`);
      el.classList.add('refracts');
      if (old) requestAnimationFrame(() => requestAnimationFrame(() => old.remove()));
    }
    new ResizeObserver(() => {
      const [width, height] = size();
      request++;
      if (filter) for (const part of [filter, ...filter.querySelectorAll('feImage')]) { part.setAttribute('width', width); part.setAttribute('height', height); }
      clearTimeout(timer); timer = setTimeout(cut, filter ? 90 : 0);
    }).observe(el);
  }
  document.querySelectorAll('#mainTabs, #mini').forEach(follow);

  // Fixed-size buttons share one lens per size.
  const style = document.createElement('style');
  const shared = [['.glass-button,.profile-button,.detail-tools', 44, 44, 22], ['.detail-tools:has(>:nth-child(2))', 88, 44, 22], ['.compact-search', 48, 48, 24]];
  Promise.all(shared.map(([, w, h, r]) => ready(draw(w, h, r)))).then(() => {
    style.textContent = shared.map(([selector, w, h, r]) => `${selector}{--refract:url(#${lens(w, h, r).id});--frost:0px}`).join('\n');
    document.head.append(style);
  });
})();
