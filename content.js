(() => {
  'use strict';
  if (window.__efMultiSelectLoaded) return;
  window.__efMultiSelectLoaded = true;

  const LOG = '[EndfieldToolsPlus]';

  /** selected markers: key "x|y|label" (map coordinates, stable while zooming) -> { x, y, l } */
  const selected = new Map();
  let swallowLeft = false;
  let swallowTimer = 0;
  let toastTimer = 0;
  let menuEl = null;
  let hudEl = null;
  let busy = false;
  let preferredMode = 'contextmenu'; // which simulated right-click worked last time

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ------------------------------------------------------------------ */
  /* Marker layer                                                        */
  /* The site paints the pins on <canvas id="map-pins">. What can be     */
  /* clicked are invisible buttons in the shadow root of #map-pin-buttons: */
  /*   <button aria-label="Chest (Completed) (15 Oroberyl)"               */
  /*           style="left; top; width; height">   (screen px at this zoom) */
  /* and "Group of N points (n/N completed)" for the site's own groups.  */
  /* A marker's map position is therefore (left + width/2) / zoom.       */
  /* ------------------------------------------------------------------ */

  const PIN_HOST_SEL = '#map-pin-buttons';
  const MAP_BOX_SEL = '#map-svg-canvas-container';
  const NUMRE = '(-?[\\d.]+(?:e[+-]?\\d+)?)';
  const RE_VIEW3D = new RegExp(`translate3d\\(\\s*${NUMRE}px\\s*,\\s*${NUMRE}px[^)]*\\)\\s*scale\\(\\s*${NUMRE}`, 'i');
  const RE_VIEW2D = new RegExp(`translate\\(\\s*${NUMRE}(?:px)?[\\s,]+${NUMRE}(?:px)?\\s*\\)\\s*scale\\(\\s*${NUMRE}`, 'i');

  // "(completed)" may sit anywhere in the label (e.g. "Chest (Completed) (30 Oroberyl)")
  const baseLabel = (btn) =>
    (btn.getAttribute('aria-label') || '').replace(/\s*\(completed\)/gi, '').trim();
  const isDone = (btn) => /\(completed\)/i.test(btn.getAttribute('aria-label') || '');
  // The key must survive a floor switch (which adds/removes "(Underground)" and the like) and a
  // change of the completed state: so every parenthesised part is left out of it.
  const keyLabel = (btn) => baseLabel(btn).replace(/\s*\([^()]*\)/g, '').trim();
  const GROUP_RE = /^Group of \d+ points/i;
  // markers of another floor are faded by the site and carry the floor name at the end
  const GHOST_RE = /\((?:Underground|Surface|Interior|Basement\s*-?\d+|Floor\s*\+?-?\d+)\)\s*$/i;

  function pinHost() {
    return document.querySelector(PIN_HOST_SEL);
  }

  function pinRoot() {
    const h = pinHost();
    if (!h) return null;
    if (h.shadowRoot) return h.shadowRoot;
    try {
      return (typeof chrome !== 'undefined' && chrome.dom && chrome.dom.openOrClosedShadowRoot && chrome.dom.openOrClosedShadowRoot(h)) || null;
    } catch (_) {
      return null;
    }
  }

  /* The map view (screen = map * s + x/y, relative to the map container).
     The site has two renderers:
     - <svg> in the map container: translate3d(x, y) scale(s);
     - no <svg> (Valley IV and others): x/y are the transform of #map-pin-buttons, the zoom is
       <canvas id="map-pins" data-zoom="..."> (rounded to 4 decimals). */
  const RE_SHIFT = new RegExp(`translate(?:3d)?\\(\\s*${NUMRE}(?:px)?\\s*,\\s*${NUMRE}(?:px)?`, 'i');
  const RE_SCALE = new RegExp(`scale\\(\\s*${NUMRE}`, 'i');

  function svgView(box) {
    const svg = box.querySelector(':scope > svg');
    if (!svg) return null;
    const st = svg.getAttribute('style') || '';
    const m = RE_VIEW3D.exec(st) || RE_VIEW2D.exec(svg.getAttribute('transform') || '') || RE_VIEW2D.exec(st);
    return m && { x: +m[1], y: +m[2], s: +m[3] };
  }

  function canvasView() {
    const host = pinHost();
    const pins = document.getElementById('map-pins');
    if (!host || !pins) return null;
    const m = RE_SHIFT.exec(host.style.transform);
    const k = RE_SCALE.exec(pins.style.transform); // canvas stretched until the next redraw
    return m && { x: +m[1], y: +m[2], s: parseFloat(pins.dataset.zoom) * (k ? +k[1] : 1), rounded: true };
  }

  function getView() {
    const box = document.querySelector(MAP_BOX_SEL);
    if (!box) return null;
    const v = svgView(box) || canvasView();
    if (!v || !(v.s > 0)) return null;
    return { ...v, box, rect: box.getBoundingClientRect() };
  }

  // how far apart two readings of one marker may be: the rounded zoom shifts far coordinates
  const near = (a, b, s) => Math.abs(a - b) <= 2 + (Math.abs(a) * 0.0001) / s;
  const samePin = (m, e) => m.kl === e.l && near(m.x, e.x, m.s) && near(m.y, e.y, m.s);

  function asMarker(btn, s) {
    const label = btn.getAttribute('aria-label') || '';
    if (!label || GROUP_RE.test(label)) return null;
    const l = parseFloat(btn.style.left);
    const t = parseFloat(btn.style.top);
    if (!isFinite(l) || !isFinite(t) || !(s > 0)) return null;
    const w = parseFloat(btn.style.width) || 40;
    const h = parseFloat(btn.style.height) || 40;
    const x = (l + w / 2) / s;
    const y = (t + h / 2) / s;
    const kl = keyLabel(btn);
    return { btn, label, kl, x, y, s, key: `${Math.round(x)}|${Math.round(y)}|${kl}`, ghost: GHOST_RE.test(label) };
  }

  function* markers() {
    const root = pinRoot();
    const v = getView();
    if (!root || !v) return;
    for (const btn of root.querySelectorAll('button[aria-label]')) {
      const m = asMarker(btn, v.s);
      if (m) yield m;
    }
  }

  // The pin (single marker) under an event, found through the shadow root's event path.
  function pinButtonFrom(e) {
    const path = e.composedPath ? e.composedPath() : [];
    for (const n of path) {
      if (n instanceof HTMLButtonElement && n.hasAttribute('aria-label')) {
        const root = n.getRootNode();
        if (root instanceof ShadowRoot && root.host && root.host.matches(PIN_HOST_SEL)) return n;
      }
    }
    return null;
  }

  function markerFromEvent(e) {
    const btn = pinButtonFrom(e);
    const v = btn && getView();
    return btn && v ? asMarker(btn, v.s) : null;
  }

  const isGroupEvent = (e) => {
    const b = pinButtonFrom(e);
    return !!b && GROUP_RE.test(b.getAttribute('aria-label') || '');
  };

  // all single markers by label, for quick matching of many selected entries
  function indexMarkers() {
    const idx = new Map();
    for (const m of markers()) {
      const a = idx.get(m.kl);
      if (a) a.push(m);
      else idx.set(m.kl, [m]);
    }
    return idx;
  }
  const lookup = (idx, e) => (idx.get(e.l) || []).find((m) => samePin(m, e)) || null;
  function findEntry(e) {
    for (const m of markers()) {
      if (samePin(m, e)) return m;
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Selection + highlight                                               */
  /* The pins are canvas pixels, so the highlight is a canvas of our own */
  /* over the marker layer: one ring per selected marker, positioned     */
  /* from the map coordinates in the selection.                          */
  /* ------------------------------------------------------------------ */

  // key of a selected marker, tolerant to rounding differences between zoom levels
  function selKey(m) {
    for (const [k, e] of selected) if (samePin(m, e)) return k;
    return null;
  }
  const isSel = (m) => !!selKey(m);
  const selEntry = (m) => ({ x: m.x, y: m.y, l: m.kl });

  function toggleSelect(m) {
    const k = selKey(m);
    if (k) selected.delete(k);
    else selected.set(m.key, selEntry(m));
    startPaint();
    paint(true);
    updateHud();
  }

  function clearSelection() {
    selected.clear();
    closeMenu();
    paint(true);
    updateHud();
  }

  let hl = null;
  let hlSig = '';
  let hlRaf = 0;

  function paint(force) {
    if (!selected.size) {
      if (hl && hl.dataset.drawn === '1') {
        hl.getContext('2d').clearRect(0, 0, hl.width, hl.height);
        hl.dataset.drawn = '0';
        hlSig = '';
      }
      return;
    }
    const layer = document.getElementById('poi-markers-overlay');
    const host = pinHost();
    const v = getView();
    if (!layer || !host || !v) return;
    if (!hl || hl.parentElement !== layer) {
      if (hl) hl.remove();
      hl = document.createElement('canvas');
      hl.className = 'efms-hl';
      hl.setAttribute('aria-hidden', 'true');
      layer.appendChild(hl);
    }
    const box = layer.getBoundingClientRect();
    const pr = host.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const sig = `${pr.left.toFixed(1)}|${pr.top.toFixed(1)}|${v.s}|${box.width}|${box.height}|${dpr}|${selected.size}`;
    if (sig === hlSig && !force) return;
    hlSig = sig;
    const W = Math.max(1, Math.round(box.width * dpr));
    const H = Math.max(1, Math.round(box.height * dpr));
    if (hl.width !== W || hl.height !== H) {
      hl.width = W;
      hl.height = H;
    }
    const ctx = hl.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, box.width, box.height);
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#22d3ee';
    ctx.fillStyle = 'rgba(34, 211, 238, 0.14)';
    ctx.shadowColor = 'rgba(34, 211, 238, 0.85)';
    ctx.shadowBlur = 12;
    const ox = pr.left - box.left;
    const oy = pr.top - box.top;
    for (const e of selected.values()) {
      const px = ox + e.x * v.s;
      const py = oy + e.y * v.s;
      if (px < -30 || py < -30 || px > box.width + 30 || py > box.height + 30) continue;
      ctx.beginPath();
      ctx.arc(px, py, 19, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    hl.dataset.drawn = '1';
  }

  // follows panning / zooming while something is selected
  function paintLoop() {
    hlRaf = 0;
    paint();
    if (selected.size) hlRaf = requestAnimationFrame(paintLoop);
  }
  function startPaint() {
    if (!hlRaf) hlRaf = requestAnimationFrame(paintLoop);
  }

  /* ------------------------------------------------------------------ */
  /* HUD / toast                                                         */
  /* ------------------------------------------------------------------ */

  function updateHud(msg) {
    if (!selected.size && !msg) {
      if (hudEl) hudEl.remove();
      hudEl = null;
      return;
    }
    if (!hudEl) {
      hudEl = document.createElement('div');
      hudEl.className = 'efms-hud';
      document.documentElement.appendChild(hudEl);
    }
    hudEl.textContent = msg || `Selected: ${selected.size} \u00b7 right-click a selected marker for actions \u00b7 Esc to clear`;
  }

  function toast(msg) {
    updateHud(msg);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => updateHud(), 4000);
  }

  /* ------------------------------------------------------------------ */
  /* Context menu                                                        */
  /* ------------------------------------------------------------------ */

  function closeMenu() {
    if (menuEl) menuEl.remove();
    menuEl = null;
  }

  function openMenu(x, y) {
    closeMenu();

    const idx = indexMarkers();
    let todo = 0;
    let done = 0;
    let away = 0;
    for (const e of selected.values()) {
      const m = lookup(idx, e);
      if (!m) away++;
      else if (isDone(m.btn)) done++;
      else todo++;
    }

    const el = document.createElement('div');
    el.className = 'efms-menu';

    const item = (text, count, onClick, disabled) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'efms-item';
      b.disabled = !!disabled;
      const s = document.createElement('span');
      s.textContent = text;
      b.appendChild(s);
      if (count !== null) {
        const c = document.createElement('b');
        c.textContent = String(count);
        b.appendChild(c);
      }
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        onClick();
      });
      el.appendChild(b);
    };

    item('Mark as complete', todo, () => apply(true), todo === 0);
    item('Unmark', done, () => apply(false), done === 0);
    const sep = document.createElement('div');
    sep.className = 'efms-sep';
    el.appendChild(sep);
    item('Clear selection', selected.size, clearSelection, false);

    if (away) {
      const note = document.createElement('div');
      note.className = 'efms-note';
      note.textContent = `${away} selected marker(s) are off screen: the camera will visit them`;
      el.appendChild(note);
    }

    el.addEventListener('contextmenu', (ev) => ev.preventDefault());
    document.documentElement.appendChild(el);
    const r = el.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
    menuEl = el;
  }

  /* ------------------------------------------------------------------ */
  /* Applying the action: simulate the site's own right-click on a marker */
  /* ------------------------------------------------------------------ */

  function simulateRightClick(btn, mode) {
    const r = btn.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      button: 2,
      buttons: 2,
    };
    if (mode === 'contextmenu') {
      btn.dispatchEvent(new MouseEvent('contextmenu', base));
      return;
    }
    const p = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    const up = { ...base, buttons: 0 };
    btn.dispatchEvent(new PointerEvent('pointerdown', p));
    btn.dispatchEvent(new MouseEvent('mousedown', base));
    btn.dispatchEvent(new PointerEvent('pointerup', { ...p, buttons: 0 }));
    btn.dispatchEvent(new MouseEvent('mouseup', up));
    btn.dispatchEvent(new MouseEvent('auxclick', up));
  }

  async function waitForChange(entry, before, ms) {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      await sleep(40);
      const m = findEntry(entry);
      if (!m) return true; // marker vanished (e.g. "hide completed" is on)
      if (isDone(m.btn) !== before) return true;
    }
    return false;
  }

  async function toggleNative(entry) {
    const first = findEntry(entry);
    if (!first) return false;
    const before = isDone(first.btn);
    const modes = preferredMode === 'contextmenu' ? ['contextmenu', 'pointer'] : ['pointer', 'contextmenu'];
    for (const mode of modes) {
      const m = findEntry(entry);
      if (!m) return true;
      simulateRightClick(m.btn, mode);
      if (await waitForChange(entry, before, 450)) {
        preferredMode = mode;
        return true;
      }
    }
    return false;
  }

  async function apply(wantDone) {
    if (busy) return;
    busy = true;
    closeMenu();

    const entries = [...selected.entries()];
    let ok = 0;
    let fail = 0;
    let streak = 0;
    let aborted = false;
    const away = [];

    for (let i = 0; i < entries.length; i++) {
      updateHud(`Working\u2026 ${i + 1}/${entries.length}`);
      const [key, entry] = entries[i];
      const m = findEntry(entry);
      if (!m) {
        away.push([key, entry]);
        continue;
      }
      if (isDone(m.btn) === wantDone) continue; // already in the desired state
      const res = await toggleNative(entry);
      if (res) {
        ok++;
        streak = 0;
      } else {
        fail++;
        console.warn(LOG, 'site did not react to simulated right-click for', key);
        if (++streak >= 2) {
          aborted = true;
          break;
        }
      }
      await sleep(60);
    }

    // Markers that are not on screen (or hidden inside a group of the site): move the camera
    // to each of them, zoom in a little if needed, mark it, and come back.
    const unresolved = new Map();
    if (away.length && !aborted) {
      const home = readView();
      const origin = home && { cx: (home.rect.width / 2 - home.x) / home.s, cy: (home.rect.height / 2 - home.y) / home.s, s: home.s };
      const todoList = away.slice();
      let at = null;
      camRestoring = true; // no smoothing, no saving of the camera while travelling
      snapSmooth();
      try {
        while (todoList.length && !aborted) {
          let bi = 0;
          if (at) {
            let bd = Infinity;
            todoList.forEach(([, e], i) => {
              const d = Math.hypot(e.x - at.x, e.y - at.y);
              if (d < bd) {
                bd = d;
                bi = i;
              }
            });
          }
          const [key, entry] = todoList.splice(bi, 1)[0];
          at = entry;
          updateHud(`Working\u2026 off-screen ${away.length - todoList.length}/${away.length}`);
          const point = (w) => ({ x: w.rect.left + w.x + entry.x * w.s, y: w.rect.top + w.y + entry.y * w.s });
          const zstate = { way: 0 };
          await panUntil(point, () => !!findEntry(entry));
          for (let z = 0; z < 4 && !findEntry(entry); z++) {
            const v = readView();
            if (!v) break;
            await zoomStep(v, -100, zstate); // it may sit inside a group of the site
            await panUntil(point, () => !!findEntry(entry));
          }
          await sleep(120);
          if (!findEntry(entry)) {
            unresolved.set(key, entry);
            continue;
          }
          const m = findEntry(entry);
          if (isDone(m.btn) === wantDone) continue;
          if (await toggleNative(entry)) {
            ok++;
            streak = 0;
          } else {
            fail++;
            if (++streak >= 2) aborted = true;
          }
          await sleep(60);
        }
        if (origin) await restoreCamera(origin, true);
      } catch (err) {
        console.warn(LOG, 'visiting off-screen markers failed', err);
      } finally {
        camRestoring = false;
      }
      for (const [k, e] of todoList) unresolved.set(k, e); // not reached because of an abort
    }
    const skipped = unresolved.size;

    busy = false;
    if (!aborted) {
      // markers that could not be reached stay selected
      selected.clear();
      for (const [k, e] of unresolved) selected.set(k, e);
    }
    paint(true);
    updateHud();

    let msg = `${wantDone ? 'Marked' : 'Unmarked'}: ${ok}`;
    if (fail) msg += ` \u00b7 failed: ${fail}`;
    if (skipped) msg += ` \u00b7 not found (still selected): ${skipped}`;
    if (aborted) msg += ' \u00b7 stopped: the site ignored the simulated right-click (see console)';
    toast(msg);
  }

  /* ------------------------------------------------------------------ */
  /* Side panel on marker click: on / off                                */
  /* A click on a marker still reaches the site (layer switch, camera,   */
  /* white outline); only the details panel is hidden.                   */
  /* ------------------------------------------------------------------ */

  const PREF_KEY = 'efms:sidebar-on-click';
  const PANEL_ATTR = 'data-efms-hide';
  const PAGE_SEL = '#interactive-map-page';
  // children of the map page that are NOT the details panel
  const KEEP_SEL = '#map-canvas-wrapper, #map-v2-dock, #map-v2-controls';
  const TOOLBAR_SEL = '[role="toolbar"][aria-label="Map controls"]';
  // exactly the classes the site uses for its round control buttons
  const TOGGLE_CLASS =
    'no-btn-accent relative grid h-12 w-12 place-items-center rounded-full border shadow-[0_8px_20px_-8px_rgba(0,0,0,0.85)] transition-colors disabled:cursor-not-allowed disabled:opacity-45 border-white/15 bg-[#17180f]/95 text-white hover:bg-[#262719] hover:text-primary';

  let sidebarEnabled = true;
  let warnedPanel = false;
  try {
    sidebarEnabled = localStorage.getItem(PREF_KEY) !== '0';
  } catch (_) {
    /* storage unavailable: keep default */
  }

  function applySidebarMode() {
    document.documentElement.classList.toggle('efms-nopanel', !sidebarEnabled);
  }

  /* ---- find and hide the details panel (recognised by its contents) ---- */

  // Something only the marker details panel contains: the comment box or the
  // "Mark as complete" / "Post Comment" buttons.
  function findPanelAnchor() {
    const ta = document.querySelector('textarea[placeholder*="discussion" i]');
    if (ta) return ta;
    return document.evaluate(
      ".//*[self::button or @role='button'][contains(normalize-space(.),'Post Comment') or contains(normalize-space(.),'Mark as')][not(ancestor-or-self::*[contains(@class,'efms-')])]",
      document,
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
      null
    ).singleNodeValue;
  }

  // Fallback when the panel is not inside the map page: outermost tall,
  // narrow, right-docked ancestor that does not hold the map controls.
  function climbRoot(anchor) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let best = null;
    for (let el = anchor.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      const r = el.getBoundingClientRect();
      if (r.width > 720) break;
      if (r.height >= vh * 0.55 && r.width >= 240 && r.right >= vw - 40 && !el.querySelector(KEEP_SEL)) best = el;
    }
    return best;
  }

  function detailsRootFor(anchor) {
    const page = anchor.closest(PAGE_SEL);
    if (page) {
      let el = anchor;
      while (el.parentElement && el.parentElement !== page) el = el.parentElement;
      // direct child of the map page, and not the canvas / filter dock / controls
      return el.parentElement === page && !el.matches(KEEP_SEL) ? el : null;
    }
    return climbRoot(anchor);
  }

  function hidePanelNow() {
    const anchor = findPanelAnchor();
    if (!anchor || anchor.closest(`[${PANEL_ATTR}]`)) return;
    const root = detailsRootFor(anchor);
    if (root) {
      root.setAttribute(PANEL_ATTR, '');
    } else if (!warnedPanel && !anchor.closest(KEEP_SEL)) {
      warnedPanel = true;
      console.warn(LOG, 'details panel found, but its container was not recognised', anchor);
    }
  }

  function showPanels() {
    for (const el of document.querySelectorAll(`[${PANEL_ATTR}]`)) el.removeAttribute(PANEL_ATTR);
  }

  // After a click on a marker, check every frame for a short while so the
  // panel is hidden before it is first painted.
  let watchUntil = 0;
  let watchRaf = 0;
  function watchPanel() {
    watchUntil = performance.now() + 2500;
    if (watchRaf) return;
    const tick = () => {
      watchRaf = 0;
      if (sidebarEnabled) return;
      hidePanelNow();
      if (performance.now() < watchUntil) watchRaf = requestAnimationFrame(tick);
    };
    watchRaf = requestAnimationFrame(tick);
  }

  // Panels added straight under the map page are hidden in the same task
  // (mutation observers run before the browser paints).
  let panelMO = null;
  let observedPage = null;
  function ensurePanelObserver() {
    const page = document.querySelector(PAGE_SEL);
    if (page === observedPage) return;
    if (panelMO) panelMO.disconnect();
    panelMO = null;
    observedPage = page;
    if (!page) return;
    panelMO = new MutationObserver((records) => {
      if (sidebarEnabled) return;
      for (const r of records) {
        if (r.target === page && r.addedNodes.length) {
          hidePanelNow();
          return;
        }
      }
    });
    panelMO.observe(page, { childList: true });
  }

  /* ---- the toggle button (last button in the site's control column) ---- */

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svgEl = (name, attrs) => {
    const el = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };

  let toggleBtn = null;

  function makeToggleIcon() {
    const svg = svgEl('svg', {
      class: 'lucide lucide-panel-right h-5 w-5',
      xmlns: SVG_NS,
      width: '24',
      height: '24',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
    svg.appendChild(svgEl('rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }));
    svg.appendChild(svgEl('path', { d: 'M15 3v18' }));
    svg.appendChild(svgEl('path', { d: 'M4 20L20 4', class: 'efms-slash' }));
    return svg;
  }

  function renderToggle() {
    if (!toggleBtn) return;
    const label = `Side panel on marker click: ${sidebarEnabled ? 'ON' : 'OFF'}`;
    toggleBtn.setAttribute('aria-pressed', String(sidebarEnabled));
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.title = label;
  }

  function onToggleClick(e) {
    e.stopPropagation();
    sidebarEnabled = !sidebarEnabled;
    try {
      localStorage.setItem(PREF_KEY, sidebarEnabled ? '1' : '0');
    } catch (_) {
      /* ignore */
    }
    applySidebarMode();
    renderToggle();
    if (sidebarEnabled) showPanels();
    else hidePanelNow();
    toast(`Side panel on marker click: ${sidebarEnabled ? 'ON' : 'OFF'}`);
  }

  // The site is a React SPA and may re-render the column: keep re-attaching.
  let smoothBtn = null;
  let styleBtn = null;
  let tipBtn = null;
  let mapStyle = { names: [], active: -1 }; // the site's "Map style" tiles (Game map / Aerial view)

  function makeStyleIcon() {
    const svg = svgEl('svg', {
      class: 'lucide lucide-map h-5 w-5',
      xmlns: SVG_NS,
      width: '24',
      height: '24',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
    svg.appendChild(svgEl('polygon', { points: '3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21' }));
    svg.appendChild(svgEl('line', { x1: '9', x2: '9', y1: '3', y2: '18' }));
    svg.appendChild(svgEl('line', { x1: '15', x2: '15', y1: '6', y2: '21' }));
    return svg;
  }

  // The "Map style" button replaces the site's own "Map Layers" button (floors are on the slider).
  function renderStyleBtn() {
    if (!styleBtn) return;
    const { names, active } = mapStyle;
    const known = active >= 0 && names.length > 1;
    const label = known
      ? `Map view: ${names[active]} - click to switch to ${names[(active + 1) % names.length]}`
      : 'Map view: click to switch between the game map and the aerial view';
    styleBtn.setAttribute('aria-pressed', String(known && active > 0));
    styleBtn.setAttribute('aria-label', label);
    styleBtn.title = label;
  }

  const layersBtn = () =>
    document.querySelector(`${TOOLBAR_SEL} button[aria-label="Map Layers"]`) ||
    [...document.querySelectorAll(`${TOOLBAR_SEL} button`)].find((b) => /layers/i.test(`${b.getAttribute('aria-label') || ''} ${b.title || ''}`) && !b.classList.contains('efms-toggle')) ||
    null;

  function ensureToggle() {
    const buttons = () => [toggleBtn, smoothBtn, tipBtn].filter(Boolean);
    if (!location.pathname.includes('/interactive-map/')) {
      for (const b of [...buttons(), styleBtn]) if (b && b.isConnected) b.remove();
      closeTipBox();
      return;
    }
    if (!toggleBtn) {
      toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `efms-toggle ${TOGGLE_CLASS}`;
      toggleBtn.appendChild(makeToggleIcon());
      toggleBtn.addEventListener('click', onToggleClick);
      renderToggle();
    }
    if (!smoothBtn) {
      smoothBtn = document.createElement('button');
      smoothBtn.type = 'button';
      smoothBtn.className = `efms-toggle efms-smooth-btn ${TOGGLE_CLASS}`;
      smoothBtn.appendChild(makeSmoothIcon());
      smoothBtn.addEventListener('click', onSmoothClick);
      renderSmoothBtn();
    }
    if (!tipBtn) {
      tipBtn = document.createElement('button');
      tipBtn.type = 'button';
      tipBtn.className = `efms-toggle efms-tip-btn ${TOGGLE_CLASS}`;
      tipBtn.appendChild(makeTipIcon());
      tipBtn.addEventListener('click', onTipClick);
      renderTipBtn();
    }
    if (!styleBtn) {
      styleBtn = document.createElement('button');
      styleBtn.type = 'button';
      styleBtn.className = `efms-toggle efms-style-btn ${TOGGLE_CLASS}`;
      styleBtn.appendChild(makeStyleIcon());
      styleBtn.addEventListener('click', onStyleClick);
      renderStyleBtn();
    }
    const toolbar = document.querySelector(TOOLBAR_SEL);
    if (toolbar) {
      for (const b of [...buttons(), styleBtn]) b.classList.remove('efms-floating');
      if (toolbar.lastElementChild !== tipBtn || tipBtn.previousElementSibling !== smoothBtn || smoothBtn.previousElementSibling !== toggleBtn) {
        toolbar.appendChild(toggleBtn);
        toolbar.appendChild(smoothBtn);
        toolbar.appendChild(tipBtn);
      }
      // the site's own "Map Layers" button is hidden (the floor slider does its job);
      // the map view button takes its place
      const lb = layersBtn();
      if (lb) {
        if (!lb.hasAttribute('data-efms-layers-btn')) lb.setAttribute('data-efms-layers-btn', '');
        if (styleBtn.nextElementSibling !== lb) lb.before(styleBtn);
      } else if (!styleBtn.isConnected) {
        toolbar.insertBefore(styleBtn, toolbar.firstElementChild);
      }
    } else {
      // controls not rendered (yet): float at the right edge instead
      for (const b of buttons()) {
        b.classList.add('efms-floating');
        if (!b.isConnected) document.documentElement.appendChild(b);
      }
    }
  }

  /* ---- smooth zoom ---- */
  /* The site paints the markers on a canvas and redraws everything for every
     new scale, so the old trick (animating the site's own transforms) cannot
     work any more. Instead one wheel notch is split into many small wheel
     events that are sent to the site frame by frame: the site zooms in small
     steps and the zoom looks smooth.
     The first wheel input of a page load is left alone and only measured (how
     much the site zooms per pixel of wheel delta). That is what makes the
     splitting safe: it only works if the site's zoom is proportional to the
     wheel delta. If a check shows it is not, smooth zoom switches itself off. */

  const SMOOTH_KEY = 'efms:smooth-zoom';
  const SMOOTH_TAU = 80; // ms: the remaining wheel delta shrinks by ~63% every 80 ms

  let smoothOn = true;
  try {
    smoothOn = localStorage.getItem(SMOOTH_KEY) !== '0';
  } catch (_) {
    /* keep default */
  }

  let camRestoring = false; // see "Remember the camera position"

  const wz = { pending: 0, x: 0, y: 0, target: null, raf: 0, last: 0, k: 0, cal: null, run: null, bad: false, verified: false };
  const zoomNow = () => {
    const v = getView();
    return v ? v.s : 0;
  };
  const wheelPx = (e) => e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1);

  // switching off / starting a camera move: forget what is still waiting to be sent
  function snapSmooth() {
    cancelAnimationFrame(wz.raf);
    wz.raf = 0;
    wz.pending = 0;
    wz.run = null;
  }

  // kept for the periodic tick: nothing to attach, the wheel listener is global
  function ensureSmoothZoom() {}

  function finishCalibration() {
    const c = wz.cal;
    wz.cal = null;
    if (!c) return;
    const s1 = zoomNow();
    if (!(c.s0 > 0 && s1 > 0 && c.sum)) return;
    const ln = Math.log(s1 / c.s0);
    if (Math.abs(ln) > 0.01 && ln * -c.sum > 0) wz.k = ln / -c.sum;
  }

  function checkRun(run) {
    const actual = Math.log(zoomNow() / run.s0);
    const expected = -wz.k * run.sum;
    // the site zooming far MORE than the delta predicts: its zoom is not proportional to it
    if (Math.abs(expected) > 0.05 && actual * expected > 0 && Math.abs(actual) > Math.abs(expected) * 1.8) {
      wz.bad = true;
      console.warn(LOG, 'smooth zoom switched off: the site does not zoom in proportion to the wheel delta', { actual, expected });
      toast('Smooth zoom switched off: this site version zooms in fixed steps');
    }
  }

  function wzFrame(now) {
    wz.raf = 0;
    const dt = Math.min(64, Math.max(1, now - wz.last));
    wz.last = now;
    // first smoothed input of the session: after two small events make sure the site really zooms
    // in proportion to them; if it zooms in fixed steps, stop before it jumps further
    if (wz.run && !wz.verified && wz.run.n >= 2) {
      const actual = Math.log(zoomNow() / wz.run.s0);
      const expected = -wz.k * wz.run.sum;
      if (Math.abs(expected) > 0.005 && actual * expected > 0 && Math.abs(actual) > Math.abs(expected) * 2.5) {
        wz.bad = true;
        snapSmooth();
        console.warn(LOG, 'smooth zoom switched off: the site does not zoom in proportion to the wheel delta', { actual, expected });
        toast('Smooth zoom switched off: this site version zooms in fixed steps');
        return;
      }
      if (wz.run.n >= 3) wz.verified = true;
    }
    let chunk = wz.pending * (1 - Math.exp(-dt / SMOOTH_TAU));
    if (Math.abs(wz.pending) < 2 || Math.abs(chunk) < 0.5) chunk = wz.pending;
    wz.pending -= chunk;
    if (wz.run) {
      wz.run.sum += chunk;
      wz.run.n++;
    }
    const t = wz.target && wz.target.isConnected ? wz.target : document.querySelector(MAP_BOX_SEL);
    if (t) {
      t.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: wz.x,
          clientY: wz.y,
          deltaY: chunk,
          deltaMode: 0,
        })
      );
    }
    if (wz.pending) {
      wz.raf = requestAnimationFrame(wzFrame);
    } else if (wz.run) {
      const run = wz.run;
      wz.run = null;
      setTimeout(() => {
        if (!wz.pending && !wz.raf) checkRun(run);
      }, 250);
    }
  }

  function queueWheel(d, x, y, target) {
    wz.pending += d;
    wz.x = x;
    wz.y = y;
    wz.target = target;
    if (!wz.run) wz.run = { s0: zoomNow(), sum: 0, n: 0 };
    if (!wz.raf) {
      wz.last = performance.now();
      wz.raf = requestAnimationFrame(wzFrame);
    }
  }

  window.addEventListener(
    'wheel',
    (e) => {
      if (!e.isTrusted || !smoothOn || wz.bad || camRestoring || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (!location.pathname.includes('/interactive-map/')) return;
      if (!(e.target instanceof Element) || !e.target.closest('#map-canvas-wrapper')) return;
      const d = wheelPx(e);
      if (!d) return;
      if (!wz.k) {
        // not measured yet: the site handles this input itself, we only watch its effect
        if (!wz.cal) {
          wz.cal = { s0: zoomNow(), sum: 0 };
          setTimeout(finishCalibration, 400);
        }
        wz.cal.sum += d;
        return;
      }
      e.preventDefault();
      stop(e);
      queueWheel(d, e.clientX, e.clientY, (e.composedPath && e.composedPath()[0]) || e.target);
    },
    { capture: true, passive: false }
  );

  function makeSmoothIcon() {
    const svg = svgEl('svg', {
      class: 'lucide lucide-chart-spline h-5 w-5',
      xmlns: SVG_NS,
      width: '24',
      height: '24',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
    svg.appendChild(svgEl('path', { d: 'M3 20C10 20 8 4 21 4' }));
    svg.appendChild(svgEl('circle', { cx: '3', cy: '20', r: '1' }));
    svg.appendChild(svgEl('circle', { cx: '21', cy: '4', r: '1' }));
    svg.appendChild(svgEl('path', { d: 'M4 4L20 20', class: 'efms-slash' }));
    return svg;
  }

  function renderSmoothBtn() {
    if (!smoothBtn) return;
    const label = `Smooth zoom: ${smoothOn ? 'ON' : 'OFF'} (click to switch)`;
    smoothBtn.setAttribute('aria-pressed', String(smoothOn));
    smoothBtn.setAttribute('aria-label', label);
    smoothBtn.title = label;
  }

  function onSmoothClick(e) {
    e.stopPropagation();
    smoothOn = !smoothOn;
    try {
      localStorage.setItem(SMOOTH_KEY, smoothOn ? '1' : '0');
    } catch (_) {
      /* ignore */
    }
    if (!smoothOn) snapSmooth();
    renderSmoothBtn();
    toast(`Smooth zoom: ${smoothOn ? 'ON' : 'OFF'}`);
  }

  /* ---- hover card: screenshot 50% bigger + the comment under it ---- */
  /* Hovering an icon shows #map-v2-poi-hover-preview: a fixed 256 px card (screenshot
     144 px high + a "likes" row) that the site places above the icon. hook.js (page
     world) forwards the site's own comment responses; the comment whose screenshot_url
     is the card's picture gives the text. The card is widened with CSS (.efms-tip) and
     moved so that the edge next to the icon and its centre stay where the site put them. */

  const TIP_ID = 'map-v2-poi-hover-preview';
  const shotComments = new Map(); // screenshot url and file name -> comment text
  let tipMO = null;
  let tipInnerMO = null;
  let tipPage = null;

  const shotName = (u) => String(u || '').split('?')[0].split('/').pop();

  // plain text, spoilers hidden (||...||), light markdown removed
  function formatComment(s) {
    return String(s)
      .replace(/\|\|[\s\S]+?\|\|/g, '\u2592\u2592\u2592')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  window.addEventListener('message', (e) => {
    if ((e.source && e.source !== window) || !e.data || e.data.__efms !== 'comments') return;
    let list;
    try {
      list = JSON.parse(e.data.body);
    } catch (_) {
      return;
    }
    if (!Array.isArray(list)) return;
    for (const c of list) {
      if (!c || typeof c.screenshot_url !== 'string' || !c.screenshot_url) continue;
      const text = typeof c.content === 'string' ? c.content : '';
      shotComments.set(c.screenshot_url, text);
      shotComments.set(shotName(c.screenshot_url), text);
    }
    while (shotComments.size > 1000) shotComments.delete(shotComments.keys().next().value);
    enhanceTip(); // the card may be on screen already
  });

  function setVar(el, name, px) {
    const v = `${Math.round(px * 100) / 100}px`;
    if (el.style.getPropertyValue(name) !== v) el.style.setProperty(name, v);
  }

  // Keep the site's anchor: it centres the card above the icon (or below it when
  // there is no room). Growing around that anchor keeps the card next to the icon.
  function placeTip(tip, st) {
    const w1 = tip.offsetWidth;
    const h1 = tip.offsetHeight;
    const left0 = parseFloat(tip.style.left);
    const top0 = parseFloat(tip.style.top);
    if (!isFinite(left0) || !isFinite(top0) || !w1 || !h1) return;
    const pr = pinRoot();
    const mk = pr && pr.querySelector('button:hover');
    const mr = mk ? mk.getBoundingClientRect() : null;
    const below = !!mr && top0 >= mr.bottom - 6; // the site put it under the icon

    let dx = -(w1 - st.w0) / 2;
    let dy = below ? 0 : -(h1 - st.h0);
    const M = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let T = top0 + dy;
    if (T < M && mr && !below && mr.bottom + 8 + h1 <= vh - M) {
      T = mr.bottom + 8; // no room above: put it under the icon
      dy = T - top0;
    }
    if (T < M) {
      dy += M - T;
      T = M;
    } else if (T + h1 > vh - M) {
      dy -= T + h1 - (vh - M);
    }
    const L = left0 + dx;
    if (L < M) dx += M - L;
    else if (L + w1 > vw - M) dx -= L + w1 - (vw - M);
    setVar(tip, '--efms-dx', dx);
    setVar(tip, '--efms-dy', dy);
    // the card grows out of the edge that touches the icon
    const origin = below ? '50% 0%' : '50% 100%';
    if (tip.style.getPropertyValue('--efms-tip-origin') !== origin) tip.style.setProperty('--efms-tip-origin', origin);
  }

  const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // The site removes the card the moment the cursor leaves the icon. A copy of it fades out in its place.
  function ghostTip(node, page) {
    if (reducedMotion()) return;
    const g = node.cloneNode(true);
    g.removeAttribute('id'); // the real card is found by its id: the copy must not be
    g.classList.add('efms-tip-ghost');
    g.setAttribute('aria-hidden', 'true');
    page.appendChild(g);
    setTimeout(() => g.remove(), 220);
  }

  function enhanceTip() {
    const tip = document.getElementById(TIP_ID);
    if (!tip) return;
    const img = tip.querySelector('img');
    const imgBox = img && img.parentElement;
    if (!imgBox || imgBox === tip) return;

    let st = tip._efms;
    if (!st) {
      const r = tip.getBoundingClientRect(); // the site's own size, before we change anything
      if (r.width < 50 || r.height < 50) return;
      st = tip._efms = { w0: r.width, h0: r.height, comment: null, text: null };
      tip.classList.add('efms-tip');
    }

    // Load the picture at once and with high priority: if the site marks it lazy, the browser
    // waits until it has laid the new card out before it even asks for the file.
    if (!img._efmsEager) {
      img._efmsEager = true;
      try {
        if (img.loading !== 'eager') img.loading = 'eager';
        img.fetchPriority = 'high';
      } catch (_) {
        /* older browser: leave it */
      }
      const done = () => tip.classList.remove('efms-loading');
      img.addEventListener('load', done);
      img.addEventListener('error', done);
    }
    // a light shimmer instead of a black box until the picture is there
    tip.classList.toggle('efms-loading', !(img.complete && img.naturalWidth > 0));

    const src = img.getAttribute('src') || '';
    const raw = shotComments.has(src) ? shotComments.get(src) : shotComments.get(shotName(src));
    const text = raw ? formatComment(raw) : '';
    if (text) {
      if (!st.comment) {
        st.comment = document.createElement('div');
        st.comment.className = 'efms-tip-comment';
        st.comment.appendChild(document.createElement('span'));
        imgBox.after(st.comment);
      }
      if (st.text !== text) {
        st.comment.firstChild.textContent = text;
        st.text = text;
      }
    } else if (st.comment) {
      st.comment.remove();
      st.comment = null;
      st.text = null;
    }
    placeTip(tip, st);
  }

  function bindTip(tip) {
    if (tipInnerMO) tipInnerMO.disconnect();
    tipInnerMO = new MutationObserver(() => {
      enhanceTip();
      tipInnerMO.takeRecords(); // our own changes are not news
    });
    tipInnerMO.observe(tip, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'style'] });
    enhanceTip();
    tipInnerMO.takeRecords();
  }

  // The card is added straight under the map page every time you hover an icon;
  // the observer runs before the browser paints, so it never shows in the old size.
  function ensureTipObserver() {
    const page = document.querySelector(PAGE_SEL);
    if (page !== tipPage) {
      if (tipMO) tipMO.disconnect();
      tipMO = null;
      tipPage = page;
      if (page) {
        tipMO = new MutationObserver((records) => {
          for (const r of records) {
            for (const n of r.addedNodes) if (n.id === TIP_ID) bindTip(n);
            for (const n of r.removedNodes) if (n.id === TIP_ID && n._efms && !document.getElementById(TIP_ID)) ghostTip(n, page);
          }
        });
        tipMO.observe(page, { childList: true });
      }
    }
    const tip = document.getElementById(TIP_ID);
    if (tip && !tip._efms) bindTip(tip);
  }

  /* ---- hover card size: a button with a slider ---- */
  /* 100% is the size the site gives the card (256 x 144 picture); the default is 150%. */

  const TIP_SCALE_KEY = 'efms:tip-scale';
  const TIP_MIN = 50;
  const TIP_MAX = 300;
  const TIP_DEFAULT = 150;
  let tipScale = TIP_DEFAULT;
  try {
    const v = parseInt(localStorage.getItem(TIP_SCALE_KEY), 10);
    if (v >= TIP_MIN && v <= TIP_MAX) tipScale = v;
  } catch (_) {
    /* keep default */
  }
  let tipBox = null;
  let demo = null; // { icon, card } a sample icon with a sample card, shown while the panel is open

  function applyTipScale() {
    document.documentElement.style.setProperty('--efms-tip-scale', String(tipScale / 100));
    const tip = document.getElementById(TIP_ID);
    if (tip && tip._efms) enhanceTip(); // a card on screen follows the slider
  }

  function makeTipIcon() {
    const svg = svgEl('svg', {
      class: 'lucide lucide-image h-5 w-5',
      xmlns: SVG_NS,
      width: '24',
      height: '24',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
    svg.appendChild(svgEl('rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', ry: '2' }));
    svg.appendChild(svgEl('circle', { cx: '9', cy: '9', r: '2' }));
    svg.appendChild(svgEl('path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }));
    return svg;
  }

  function renderTipBtn() {
    if (!tipBtn) return;
    const label = `Icon preview size: ${tipScale}%`;
    tipBtn.setAttribute('aria-pressed', String(!!tipBox));
    tipBtn.setAttribute('aria-label', label);
    tipBtn.title = label;
  }

  function closeTipBox() {
    if (tipBox) {
      tipBox.remove();
      tipBox = null;
    }
    removeDemo();
    renderTipBtn();
  }

  /* A sample icon with a sample card in the middle of the map, so that the size can be judged
     while the slider moves. The card is placed above the icon like the site does it (or below,
     or moved in when there is no room) and kept clear of the panel. */
  function showDemo() {
    removeDemo(true);
    const icon = document.createElement('i');
    icon.className = 'efms-demo-icon';
    const card = document.createElement('div');
    card.className = 'efms-demo-card';
    card.innerHTML =
      '<div class="efms-demo-shot"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg></div>' +
      '<div class="efms-demo-likes"><span>\u2665</span> 4 <b>Top player screenshot</b></div>' +
      '<div class="efms-tip-comment"><span>Sample comment: this is how the top comment looks under the screenshot.</span></div>';
    for (const el of [icon, card]) {
      el.setAttribute('aria-hidden', 'true');
      document.body.appendChild(el);
    }
    demo = { icon, card };
    placeDemo();
  }

  function removeDemo(now) {
    if (!demo) return;
    const { icon, card } = demo;
    demo = null;
    if (now || reducedMotion()) {
      icon.remove();
      card.remove();
      return;
    }
    icon.classList.add('efms-demo-out');
    card.classList.add('efms-demo-out');
    setTimeout(() => {
      icon.remove();
      card.remove();
    }, 200);
  }

  function placeDemo() {
    if (!demo || !tipBox) return;
    const { icon, card } = demo;
    const wrap = document.getElementById('map-canvas-wrapper');
    const wr = (wrap || document.body).getBoundingClientRect();
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    const M = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const limitRight = tipBox.getBoundingClientRect().left - 12; // stay clear of the panel
    let cx = wr.left + wr.width / 2;
    const cy = Math.min(vh - 40, wr.top + wr.height / 2);
    // keep the icon under the card's middle
    const lo = M + w / 2;
    const hi = Math.min(vw - M, limitRight) - w / 2;
    cx = hi >= lo ? Math.max(lo, Math.min(hi, cx)) : (M + Math.min(vw - M, limitRight)) / 2;
    let top = cy - 20 - 10 - h; // above the icon
    if (top < M) {
      top = cy + 20 + 10; // no room above: under it
      if (top + h > vh - M) top = Math.max(M, vh - M - h);
    }
    icon.style.left = `${Math.round(cx - 20)}px`;
    icon.style.top = `${Math.round(cy - 20)}px`;
    card.style.left = `${Math.round(cx - w / 2)}px`;
    card.style.top = `${Math.round(top)}px`;
  }

  function placeTipBox() {
    if (!tipBox || !tipBtn) return;
    const r = tipBtn.getBoundingClientRect();
    const w = tipBox.offsetWidth;
    const h = tipBox.offsetHeight;
    const left = Math.max(8, r.left - w - 12);
    const top = Math.max(8, Math.min(window.innerHeight - h - 8, r.top + r.height / 2 - h / 2));
    tipBox.style.left = `${left}px`;
    tipBox.style.top = `${top}px`;
  }

  function openTipBox() {
    closeTipBox();
    const box = document.createElement('div');
    box.className = 'efms-tipbox';
    box.setAttribute('role', 'group'); // not "dialog": the site styles dialogs
    box.setAttribute('aria-label', 'Icon preview size');
    box.innerHTML =
      '<div class="efms-tb-head"><b>Icon preview size</b><output></output></div>' +
      '<div class="efms-tb-demo"><i class="efms-tb-base"></i><i class="efms-tb-cur"></i></div>' +
      `<input class="efms-tb-range" type="range" min="${TIP_MIN}" max="${TIP_MAX}" step="5" aria-label="Icon preview size, percent">` +
      '<div class="efms-tb-foot"><span>' + TIP_MIN + '%</span><button type="button">Reset to ' + TIP_DEFAULT + '%</button><span>' + TIP_MAX + '%</span></div>' +
      '<div class="efms-tb-note">100% is the size the site uses.</div>';
    document.body.appendChild(box);
    tipBox = box;
    showDemo();
    const range = box.querySelector('input');
    const out = box.querySelector('output');
    const cur = box.querySelector('.efms-tb-cur');
    const base = box.querySelector('.efms-tb-base');
    // the demo field is sized so that the biggest card (300%) just fits into it
    const demo = box.querySelector('.efms-tb-demo');
    const K = Math.max(0.1, demo.clientWidth - 24) / (256 * (TIP_MAX / 100));
    demo.style.height = `${Math.ceil(144 * (TIP_MAX / 100) * K) + 24}px`;
    base.style.width = `${256 * K}px`;
    base.style.height = `${144 * K}px`;
    const show = () => {
      range.value = String(tipScale);
      out.textContent = `${tipScale}%`;
      cur.style.width = `${256 * (tipScale / 100) * K}px`;
      cur.style.height = `${144 * (tipScale / 100) * K}px`;
      range.style.setProperty('--efms-fill', `${((tipScale - TIP_MIN) / (TIP_MAX - TIP_MIN)) * 100}%`);
      renderTipBtn();
    };
    const set = (v) => {
      tipScale = Math.max(TIP_MIN, Math.min(TIP_MAX, Math.round(v)));
      try {
        localStorage.setItem(TIP_SCALE_KEY, String(tipScale));
      } catch (_) {
        /* ignore */
      }
      applyTipScale();
      show();
      placeDemo();
    };
    range.addEventListener('input', () => set(parseFloat(range.value)));
    box.querySelector('.efms-tb-foot button').addEventListener('click', () => set(TIP_DEFAULT));
    show();
    placeTipBox();
  }

  function onTipClick(e) {
    e.stopPropagation();
    if (tipBox) closeTipBox();
    else openTipBox();
  }

  window.addEventListener(
    'pointerdown',
    (e) => {
      if (tipBox && !tipBox.contains(e.target) && !(tipBtn && tipBtn.contains(e.target))) closeTipBox();
    },
    true
  );
  window.addEventListener('keydown', (e) => e.key === 'Escape' && tipBox && closeTipBox(), true);
  window.addEventListener('resize', () => {
    placeTipBox();
    placeDemo();
  });

  function sidebarTick() {
    ensureToggle();
    ensurePanelObserver();
    ensureSmoothZoom();
    ensureTipObserver();
    if (tipBox) {
      placeTipBox();
      placeDemo();
    }
    if (!sidebarEnabled && location.pathname.includes('/interactive-map/')) hidePanelNow();
  }

  applyTipScale();
  applySidebarMode();
  sidebarTick();
  setInterval(sidebarTick, 400);

  /* ------------------------------------------------------------------ */
  /* Remember whether the filter panel (left dock) is collapsed          */
  /* The site always opens it expanded; we collapse it again on load if  */
  /* that is how the user left it.                                       */
  /* ------------------------------------------------------------------ */

  const DOCK_KEY = 'efms:dock-collapsed';
  const DOCK_SEL = '#map-v2-dock';
  const DOCK_COLLAPSE_SEL = 'button[aria-label="Collapse panel"]';

  let dockPrevOpen = null;
  let dockRestored = false;
  let dockRestoringUntil = 0;
  let dockPageSeenAt = 0;
  let lastUserActionAt = 0;
  let lastActionOnMarker = false;

  const getDockPref = () => {
    try {
      return localStorage.getItem(DOCK_KEY) === '1';
    } catch (_) {
      return false;
    }
  };
  const setDockPref = (collapsed) => {
    try {
      localStorage.setItem(DOCK_KEY, collapsed ? '1' : '0');
    } catch (_) {
      /* ignore */
    }
  };
  // early.js hides the dock while we collapse it, so it does not flash open
  const releaseDockHold = () => document.documentElement.classList.remove('efms-dock-hold');

  // "open" = present, and actually on screen (it may be unmounted, hidden or slid away when collapsed)
  function isDockOpen(dock) {
    if (!dock) return false;
    const r = dock.getBoundingClientRect();
    return r.width > 100 && r.right > 60 && r.bottom > 60;
  }

  // Only real user actions count as "the user changed it"
  function noteUserAction(e) {
    if (!e.isTrusted) return;
    lastUserActionAt = performance.now();
    const t = e.target;
    lastActionOnMarker = t instanceof Element && !!t.closest('div.pointer-events-auto, #poi-markers-overlay');
  }
  for (const type of ['pointerdown', 'click', 'keydown']) window.addEventListener(type, noteUserAction, true);

  function sampleDock() {
    if (!location.pathname.includes('/interactive-map/')) {
      dockPrevOpen = null;
      dockRestored = false;
      dockPageSeenAt = 0;
      releaseDockHold();
      return;
    }
    if (!document.querySelector(PAGE_SEL)) {
      dockPrevOpen = null;
      dockRestored = false;
      dockPageSeenAt = 0;
      return;
    }
    const now = performance.now();
    if (!dockPageSeenAt) dockPageSeenAt = now;

    const dock = document.querySelector(DOCK_SEL);
    const open = isDockOpen(dock);

    // 1) restore once per visit
    if (!dockRestored) {
      if (!getDockPref()) {
        dockRestored = true;
        releaseDockHold();
      } else if (dock && open) {
        const btn = dock.querySelector(DOCK_COLLAPSE_SEL);
        if (btn) {
          dockRestored = true;
          dockRestoringUntil = now + 1500;
          btn.click(); // synthetic: not recorded as a user change
          setTimeout(releaseDockHold, 350);
        }
      } else if (dock || now - dockPageSeenAt > 3000) {
        // already collapsed by the site, or never rendered: nothing to do
        dockRestored = true;
        releaseDockHold();
      }
    }

    // 2) record the user's choice: the dock opened/closed right after a click or key press
    if (
      dockRestored &&
      dockPrevOpen !== null &&
      open !== dockPrevOpen &&
      now > dockRestoringUntil &&
      now - lastUserActionAt < 1500 &&
      !lastActionOnMarker
    ) {
      setDockPref(!open);
    }
    dockPrevOpen = open;
  }

  sampleDock();
  setInterval(sampleDock, 300);

  /* ------------------------------------------------------------------ */
  /* Floor slider: a bar at the top of the map, visible only on hover    */
  /* The site keeps its floors in the "Map Layers" panel, which exists    */
  /* in the DOM only while it is open. So the slider opens it out of      */
  /* sight (visibility:hidden), reads or clicks a row, and closes it.    */
  /* ------------------------------------------------------------------ */

  const FLOORS_KEY = 'efms:floors';
  const FLOOR_PANEL_SEL = '#map-v2-floor-panel';
  const FADE_IDS = ['tiles-layer', 'poi-markers-overlay', 'zone-labels-layer', 'map-v2-floor-layer'];

  let floors = []; // lowest floor first: { short, name, sub, count }
  let floorActive = -1; // index in floors of the floor the site shows
  let floorWant = -1;
  let floorBusy = false;
  let floorLock = Promise.resolve();
  let floorProbeAt = 0;
  let bar = null; // { el, lane, thumb, fill, name, count, ticks }
  let barShown = false;
  let barDrag = false;
  let barPos = 0; // 0..1 position of the thumb
  let barTimer = 0;

  try {
    const c = JSON.parse(localStorage.getItem(FLOORS_KEY));
    if (Array.isArray(c) && c.length > 1) floors = c;
  } catch (_) {
    /* ignore */
  }

  // The panel has a "Map style" block (Game map / Aerial view) above the floors.
  const floorPanel = () =>
    document.querySelector(FLOOR_PANEL_SEL) ||
    [...document.querySelectorAll(`${PAGE_SEL} [role="dialog"], ${PAGE_SEL} aside`)].find((el) => /map\s*layers/i.test((el.textContent || '').slice(0, 80))) ||
    null;
  const isFloorRow = (b) => /^[+\-\u2212\u2013]?\d+[A-Za-z]/.test((b.textContent || '').trim());
  const floorRows = (panel) => [...panel.querySelectorAll('button')].filter(isFloorRow);
  const isOn = (b) => b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-checked') === 'true' || b.getAttribute('aria-current') === 'true' || b.getAttribute('aria-selected') === 'true';

  // the "Map style" tiles: not floors, not the close button, a picture and/or a name like "Game map"
  function styleTiles(panel) {
    return [...panel.querySelectorAll('button')].filter((b) => {
      if (isFloorRow(b) || /close/i.test(b.getAttribute('aria-label') || '')) return false;
      const t = (b.textContent || '').trim();
      return t.length > 2 && (b.querySelector('img') || /map|view|aerial|satellite|style/i.test(t));
    });
  }
  const styleOn = (b) => isOn(b) || !!b.querySelector('svg[class*="check"]');

  // reads the open panel; returns true if it held a floor list
  function readFloorPanel() {
    const panel = floorPanel();
    if (!panel) return false;
    const tiles = styleTiles(panel);
    if (tiles.length > 1) {
      mapStyle = { names: tiles.map((b) => (b.textContent || '').trim()), active: tiles.findIndex(styleOn) };
      renderStyleBtn();
    }
    const rows = floorRows(panel);
    if (rows.length < 2) return false;
    const list = rows.map((b) => {
      const sp = b.querySelectorAll(':scope > *');
      const nameEl = sp[1];
      return {
        short: (sp[0] && sp[0].textContent.trim()) || '',
        name: (nameEl && nameEl.childNodes[0] && nameEl.childNodes[0].textContent.trim()) || '',
        sub: (nameEl && nameEl.querySelector('small') && nameEl.querySelector('small').textContent.trim()) || '',
        count: (sp[2] && sp[2].textContent.trim()) || '',
        on: isOn(b),
      };
    });
    list.reverse(); // the site lists the highest floor first
    const act = list.findIndex((f) => f.on);
    const next = list.map(({ short, name, sub, count }) => ({ short, name, sub, count }));
    const changed = JSON.stringify(next.map((f) => f.short + f.name)) !== JSON.stringify(floors.map((f) => f.short + f.name));
    floors = next;
    floorActive = act;
    rememberFloor();
    if (changed) {
      try {
        localStorage.setItem(FLOORS_KEY, JSON.stringify(floors));
      } catch (_) {
        /* ignore */
      }
    }
    if (bar && changed) buildTicks();
    return true;
  }

  // Runs fn(panel) with the panel open. If it was closed, it is opened hidden and closed again.
  function withFloorPanel(fn) {
    const job = async () => {
      const html = document.documentElement;
      let panel = floorPanel();
      let opened = false;
      if (!panel) {
        const btn = layersBtn();
        if (!btn) return null;
        html.classList.add('efms-floor-hold');
        opened = true;
        btn.click();
        for (let i = 0; i < 90 && !(panel = floorPanel()); i++) await sleep(16);
      }
      try {
        return panel ? await fn(panel) : null;
      } finally {
        if (opened) {
          const btn = layersBtn();
          if (floorPanel() && btn) btn.click();
          for (let i = 0; i < 60 && floorPanel(); i++) await sleep(16);
          html.classList.remove('efms-floor-hold');
        }
      }
    };
    floorLock = floorLock.then(job, job);
    return floorLock;
  }

  let styleBusy = false;
  async function switchMapStyle() {
    if (styleBusy) return;
    styleBusy = true;
    try {
      const ok = await withFloorPanel(async (panel) => {
        readFloorPanel();
        const tiles = styleTiles(panel);
        if (tiles.length < 2) return false;
        const cur = tiles.findIndex(styleOn);
        const want = (cur + 1) % tiles.length;
        tiles[want].click();
        for (let i = 0; i < 60; i++) {
          await sleep(25);
          const p = floorPanel();
          if (!p) break;
          const t = styleTiles(p);
          if (t[want] && styleOn(t[want])) break;
        }
        await sleep(120);
        readFloorPanel();
        return true;
      });
      if (!ok) toast('Map view: could not find the map style buttons (see console)');
    } catch (err) {
      console.warn(LOG, 'map view switch failed', err);
    } finally {
      styleBusy = false;
      renderStyleBtn();
    }
  }
  function onStyleClick(e) {
    e.stopPropagation();
    switchMapStyle();
  }

  const probeFloors = () => {
    floorProbeAt = Date.now();
    return withFloorPanel(async () => {
      await sleep(40);
      return readFloorPanel();
    });
  };

  async function applyFloor(idx) {
    return withFloorPanel(async (panel) => {
      readFloorPanel();
      const rows = floorRows(panel);
      const at = rows.length - 1 - idx;
      if (!rows[at]) return false;
      if (!isOn(rows[at])) {
        dimNow(); // the old floor is cut away at once; only the new one fades in
        rows[at].click();
      }
      for (let i = 0; i < 90; i++) {
        await sleep(16);
        const p = floorPanel();
        if (!p) break;
        const r = floorRows(p)[at];
        if (r && isOn(r)) break;
      }
      await sleep(40); // let the site draw the new floor
      fadeIn();
      readFloorPanel();
      return true;
    });
  }

  // Map layers are dimmed with no transition (instantly), then released with a short one.
  let fadeTimer = 0;
  const fadeTargets = () => FADE_IDS.map((id) => document.getElementById(id)).concat([document.querySelector(`${MAP_BOX_SEL} > svg`)]).filter(Boolean);
  function dimNow() {
    clearTimeout(fadeTimer);
    const html = document.documentElement;
    html.classList.remove('efms-fx');
    for (const el of fadeTargets()) el.setAttribute('data-efms-fade', '');
    html.classList.add('efms-dim');
    for (const el of fadeTargets()) void getComputedStyle(el).opacity; // make the dimmed state real before the fade
  }
  function fadeIn() {
    const html = document.documentElement;
    if (!html.classList.contains('efms-dim')) return;
    html.classList.add('efms-fx');
    html.classList.remove('efms-dim');
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      html.classList.remove('efms-fx');
      for (const el of document.querySelectorAll('[data-efms-fade]')) el.removeAttribute('data-efms-fade');
    }, 190);
  }

  async function floorWorker() {
    if (floorBusy) return;
    floorBusy = true;
    let failed = false;
    try {
      // always head for the latest wish, also one made while this loop is running
      for (let guard = 0; floorWant >= 0 && floorWant !== floorActive && guard < 12; guard++) {
        const idx = floorWant;
        await applyFloor(idx);
        if (floorActive !== idx && floorWant === idx) {
          failed = true; // the site did not go there: do not loop
          floorWant = -1;
          break;
        }
      }
    } catch (err) {
      failed = true;
      floorWant = -1;
      console.warn(LOG, 'floor switch failed', err);
    } finally {
      fadeIn();
      floorBusy = false; // no await between the last check of floorWant and this line
      if (floorWant === floorActive) floorWant = -1;
    }
    if (!failed && floorWant >= 0 && floorWant !== floorActive) floorWorker();
    else syncBar();
  }

  function requestFloor(idx) {
    if (idx === floorActive && !floorBusy) {
      floorWant = -1;
      syncBar();
      return;
    }
    floorWant = idx;
    floorWorker();
  }

  /* ---- the bar itself ---- */

  const clamp01 = (n) => Math.max(0, Math.min(1, n));
  const stopAt = (f) => Math.round(clamp01(f) * (floors.length - 1));

  function buildTicks() {
    if (!bar) return;
    bar.ticks.textContent = '';
    floors.forEach((f, i) => {
      const t = document.createElement('div');
      t.className = 'efms-fb-tick';
      t.style.left = `${(i / (floors.length - 1)) * 100}%`;
      t.dataset.idx = String(i);
      t.innerHTML = '<i></i><span></span>';
      t.lastChild.textContent = f.short;
      bar.ticks.appendChild(t);
    });
    syncBar();
  }

  function paintBar(f) {
    if (!bar || floors.length < 2) return;
    const i = stopAt(f);
    const fl = floors[i];
    bar.el.style.setProperty('--p', String(f));
    bar.thumb.textContent = fl.short;
    bar.name.textContent = fl.name || fl.short;
    bar.count.textContent = fl.sub ? fl.sub : fl.count ? `${fl.count} points` : '';
    bar.lane.setAttribute('aria-valuenow', String(i));
    bar.lane.setAttribute('aria-valuemax', String(floors.length - 1));
    bar.lane.setAttribute('aria-valuetext', fl.name || fl.short);
    for (const t of bar.ticks.children) t.classList.toggle('efms-on', Number(t.dataset.idx) === i);
  }

  function setBarPos(f, dragging) {
    barPos = clamp01(f);
    bar.el.classList.toggle('efms-dragging', dragging);
    paintBar(barPos);
  }

  // thumb follows the site's real floor when nobody is touching the slider
  function syncBar() {
    if (!bar || barDrag || floorBusy || floorWant >= 0 || floorActive < 0 || floors.length < 2) return;
    paintBar(floorActive / (floors.length - 1));
    barPos = floorActive / (floors.length - 1);
  }

  // The site's "Floor N / Back to surface" pill: found by its button, then moved to the right of our bar.
  let floorPill = null;
  function findPill() {
    if (floorPill && floorPill.isConnected) return floorPill;
    floorPill = null;
    for (const b of document.querySelectorAll('button')) {
      if (b.textContent.length > 40 || !/back to surface/i.test(b.textContent) || b.closest('#poi-markers-overlay')) continue;
      let el = b;
      while (el.parentElement) {
        const p = el.parentElement;
        if (p === document.body || p.id === 'map-canvas-wrapper' || p.matches(PAGE_SEL)) break;
        const r = p.getBoundingClientRect();
        if (r.width > 720 || r.height > 100) break;
        el = p;
      }
      floorPill = el;
      el.setAttribute('data-efms-pill', '');
      break;
    }
    return floorPill;
  }

  // The slider never moves and never changes size: it is centred between the left edge of
  // the map and where the site's control column sits when the right details panel is closed
  // (the site shifts that column to the left while the panel is open, which must not matter).
  // The site's floor pill goes into the free space to the right of the slider, or under it
  // when that space is too narrow.
  function placeBar() {
    const wrap = document.getElementById('map-canvas-wrapper');
    if (!wrap || !bar) return;
    const r = wrap.getBoundingClientRect();
    const ctrl = document.getElementById('map-v2-controls');
    const cr = ctrl ? ctrl.getBoundingClientRect() : null;
    const left = r.left + 12;
    const right = (cr && cr.width ? r.right - 12 - cr.width : r.right) - 12;
    const avail = Math.max(300, right - left);
    const barW = Math.min(660, avail);
    const gl = left + (avail - barW) / 2;
    const top = r.top + 10;
    const BAR_H = 62;
    bar.el.style.width = `${barW}px`;
    bar.el.style.left = `${gl + barW / 2}px`;
    bar.el.style.top = `${top}px`;

    const root = document.documentElement.style;
    const pill = findPill();
    const pr = pill && pill.getBoundingClientRect();
    if (!pill || !pr || !pr.width) {
      root.removeProperty('--efms-pill-x');
      root.removeProperty('--efms-pill-y');
      return;
    }
    const m = /^(-?[\d.]+)px(?:\s+(-?[\d.]+)px)?/.exec(getComputedStyle(pill).translate || '');
    const tx = m ? parseFloat(m[1]) : 0;
    const ty = m && m[2] ? parseFloat(m[2]) : 0;
    const zoneLeft = gl + barW + 24;
    const zoneRight = (cr && cr.width ? cr.left : r.right) - 12;
    let wantLeft;
    let wantCenterY;
    if (zoneRight - zoneLeft >= pr.width) {
      wantLeft = zoneLeft;
      wantCenterY = top + BAR_H / 2;
    } else {
      wantLeft = gl + barW / 2 - pr.width / 2; // not enough room beside it: just under the slider
      wantCenterY = top + BAR_H + 10 + pr.height / 2;
    }
    root.setProperty('--efms-pill-x', `${wantLeft - (pr.left - tx)}px`);
    root.setProperty('--efms-pill-y', `${wantCenterY - (pr.top - ty + pr.height / 2)}px`);
  }

  function showBar(on) {
    if (!bar || barShown === on) return;
    barShown = on;
    if (on) {
      placeBar();
      if (!floorBusy && !floorPanel() && Date.now() - floorProbeAt > 4000) probeFloors(); // refresh the active floor
    }
    bar.el.classList.toggle('efms-open', on);
    document.documentElement.classList.toggle('efms-bar-open', on);
  }

  function buildBar() {
    const el = document.createElement('div');
    el.className = 'efms-floorbar';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Map floors');
    el.innerHTML =
      '<div class="efms-fb-info"><b></b><small></small></div>' +
      '<div class="efms-fb-lane" role="slider" tabindex="0" aria-orientation="horizontal" aria-valuemin="0">' +
      '<div class="efms-fb-rail"><div class="efms-fb-fill"></div></div><div class="efms-fb-ticks"></div><div class="efms-fb-thumb"></div></div>';
    document.body.appendChild(el);
    bar = {
      el,
      name: el.querySelector('.efms-fb-info b'),
      count: el.querySelector('.efms-fb-info small'),
      lane: el.querySelector('.efms-fb-lane'),
      ticks: el.querySelector('.efms-fb-ticks'),
      thumb: el.querySelector('.efms-fb-thumb'),
    };

    const fromEvent = (e) => {
      const r = bar.ticks.getBoundingClientRect();
      return clamp01((e.clientX - r.left) / r.width);
    };
    bar.lane.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || floors.length < 2) return;
      e.preventDefault();
      barDrag = true;
      bar.lane.setPointerCapture(e.pointerId);
      setBarPos(fromEvent(e), true);
      clearTimeout(barTimer);
      barTimer = setTimeout(() => requestFloor(stopAt(barPos)), 120);
    });
    bar.lane.addEventListener('pointermove', (e) => {
      if (!barDrag) return;
      const before = stopAt(barPos);
      setBarPos(fromEvent(e), true);
      if (stopAt(barPos) !== before) {
        clearTimeout(barTimer);
        barTimer = setTimeout(() => requestFloor(stopAt(barPos)), 120); // only once it rests on a stop
      }
    });
    const end = (e) => {
      if (!barDrag) return;
      barDrag = false;
      clearTimeout(barTimer);
      const i = stopAt(barPos);
      setBarPos(i / (floors.length - 1), false); // glides onto the stop
      requestFloor(i);
    };
    bar.lane.addEventListener('pointerup', end);
    bar.lane.addEventListener('pointercancel', end);
    bar.lane.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
      if (!d || floors.length < 2) return;
      e.preventDefault();
      const i = Math.max(0, Math.min(floors.length - 1, stopAt(barPos) + d));
      setBarPos(i / (floors.length - 1), false);
      clearTimeout(barTimer);
      barTimer = setTimeout(() => requestFloor(i), 200);
    });
    buildTicks();
    placeBar();
  }

  // appears when the cursor comes near the top of the map
  document.addEventListener(
    'mousemove',
    (e) => {
      if (!bar) return;
      const r = bar.el.getBoundingClientRect();
      const padX = barShown ? 28 : 10;
      const padY = barShown ? 26 : 8;
      const inside = e.clientX >= r.left - padX && e.clientX <= r.right + padX && e.clientY >= r.top - padY && e.clientY <= r.bottom + padY;
      if (inside) showBar(true);
      else if (!barDrag && !floorBusy) showBar(false);
    },
    { passive: true }
  );
  document.addEventListener('mouseleave', () => !barDrag && showBar(false));
  window.addEventListener('resize', () => bar && placeBar());

  /* ---- remember the floor per map ---- */
  const FLOOR_KEY = 'efms:floor:';
  let floorDone = ''; // map whose saved floor has been dealt with: only then is saving allowed
  let floorJob = null;
  let pillText = '';

  function rememberFloor() {
    if (floorDone !== location.pathname || floorActive < 0 || !floors[floorActive]) return;
    try {
      localStorage.setItem(FLOOR_KEY + floorDone, floors[floorActive].short);
    } catch (_) {
      /* ignore */
    }
  }

  // interiors are opened by the "Interior" icons on the map; the open one has a filled button
  const INTERIOR_KEY = 'efms:interior:';
  const interiors = () => [...document.querySelectorAll('g[id^="sublevel-btn-"]')];
  const isOpen = (g) => !!g.querySelector(':scope > g > rect[fill="#fdfd1f" i]');

  const stored = (key) => {
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  };

  function rememberInterior() {
    const all = interiors();
    if (floorDone !== location.pathname || !all.length) return;
    const open = all.find(isOpen);
    try {
      if (open) localStorage.setItem(INTERIOR_KEY + floorDone, open.id);
      else localStorage.removeItem(INTERIOR_KEY + floorDone);
    } catch (_) {
      /* ignore */
    }
  }

  async function openInterior(path) {
    const id = stored(INTERIOR_KEY + path);
    if (!id) return;
    let g = null;
    for (let i = 0; i < 40 && !(g = document.getElementById(id)) && location.pathname === path; i++) await sleep(100);
    if (!g || isOpen(g) || !g.firstElementChild || location.pathname !== path) return;
    g.firstElementChild.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    await sleep(150);
  }

  function restoreFloor(path) {
    if (floorDone === path) return Promise.resolve();
    if (floorJob && floorJob.path === path) return floorJob.done;
    const done = (async () => {
      let want = null;
      try {
        want = localStorage.getItem(FLOOR_KEY + path);
      } catch (_) {
        /* ignore */
      }
      // the layers button may not be there yet
      let read = null;
      for (let i = 0; i < 20 && read === null && location.pathname === path; i++) {
        read = await probeFloors();
        if (read === null) await sleep(100);
      }
      const idx = floors.findIndex((f) => f.short === want);
      // not if the user is already choosing a floor
      if (read && idx >= 0 && idx !== floorActive && floorWant < 0 && location.pathname === path) await applyFloor(idx);
      await openInterior(path);
      if (location.pathname === path) floorDone = path;
    })().catch((err) => console.warn(LOG, 'floor restore failed', err))
      .finally(() => {
        floorJob = null;
        syncBar();
      });
    floorJob = { path, done };
    return done;
  }

  document.addEventListener(
    'click',
    (e) => {
      const b = e.isTrusted && e.target.closest && e.target.closest('button, a, [role="button"]');
      if (!b || !/back to (the )?(main map|surface)/i.test(`${b.textContent} ${b.getAttribute('aria-label') || ''}`)) return;
      try {
        localStorage.removeItem(FLOOR_KEY + location.pathname); // back to the default floor
      } catch (_) {
        /* ignore */
      }
      setTimeout(probeFloors, 700); // let the slider catch up
    },
    true
  );

  let floorProbed = '';
  function floorTick() {
    const onMap = location.pathname.includes('/interactive-map/') && document.querySelector(TOOLBAR_SEL) && document.getElementById('map-canvas-wrapper');
    if (!onMap) {
      if (bar) {
        bar.el.remove();
        bar = null;
        barShown = false;
        document.documentElement.classList.remove('efms-bar-open');
      }
      floorProbed = '';
      floorDone = '';
      return;
    }
    if (floorProbed !== location.pathname && !floorBusy) {
      floorProbed = location.pathname;
      restoreFloor(location.pathname); // learns the floors and goes to the saved one
    }
    // the floor can also be changed by the site itself ("Back to surface")
    const back = [...document.querySelectorAll('button')].find((b) => /back to (the )?(main map|surface)/i.test(`${b.getAttribute('aria-label') || ''} ${b.textContent}`));
    const text = back && back.parentElement ? back.parentElement.textContent : '';
    if (text !== pillText && floorDone === location.pathname && !floorBusy) {
      pillText = text;
      probeFloors();
    }
    if (floorPanel()) readFloorPanel();
    rememberInterior();
    if (!bar && floors.length > 1) buildBar();
    if (bar) placeBar();
    syncBar();
  }
  setInterval(floorTick, 500);

  /* ------------------------------------------------------------------ */
  /* Remember the camera position (per map)                              */
  /* The view is stored as the map point in the middle of the screen plus */
  /* the zoom. The site has no API for it, so it is restored by sending  */
  /* the site synthetic wheel and drag events.                           */
  /* ------------------------------------------------------------------ */

  const CAM_KEY = 'efms:camera:';
  let camPath = null;
  let camSaved = null; // view still to be restored
  let camTouched = false; // the user has moved something since arriving on this map
  let camSince = 0;
  let camLast = '';
  let camStableAt = 0;
  let camSavedAt = 0;

  function readView() {
    const v = getView();
    if (!v || !v.rect.width || !v.rect.height) return null;
    return { x: v.x, y: v.y, s: v.s, rect: v.rect, svg: v.box, rounded: v.rounded };
  }

  function loadCamera(path) {
    try {
      const c = JSON.parse(localStorage.getItem(CAM_KEY + path));
      return c && isFinite(c.cx) && isFinite(c.cy) && c.s > 0 ? c : null;
    } catch (_) {
      return null;
    }
  }

  function saveCamera() {
    // never save before the user moved: the site's default view must not overwrite ours
    if (!camTouched || camRestoring || camPath !== location.pathname) return;
    const v = readView();
    if (!v) return;
    const c = { cx: (v.rect.width / 2 - v.x) / v.s, cy: (v.rect.height / 2 - v.y) / v.s, s: v.s };
    try {
      localStorage.setItem(CAM_KEY + camPath, JSON.stringify(c));
    } catch (_) {
      /* ignore */
    }
  }

  const viewSig = () => {
    const v = readView();
    return v ? `${v.x.toFixed(1)}|${v.y.toFixed(1)}|${v.s.toFixed(5)}` : '';
  };

  // wait until the site has finished reacting (it may animate)
  async function settle() {
    let prev = '';
    for (let i = 0; i < 20; i++) {
      await sleep(70);
      const cur = viewSig();
      if (cur === prev) break;
      prev = cur;
    }
    return readView();
  }

  function sendWheel(v, target, deltaY) {
    target.dispatchEvent(
      new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: v.rect.left + v.rect.width / 2,
        clientY: v.rect.top + v.rect.height / 2,
        deltaY,
        deltaMode: 0,
      })
    );
  }

  // the site may react late: wait for the view to change before judging
  async function waitForView(before) {
    const end = performance.now() + 900;
    while (performance.now() < end && viewSig() === before) await sleep(50);
    return settle();
  }

  // One zoom step. Tries the wheel on the map, then on whatever is under the
  // middle of the screen, then the site's own zoom buttons (if it has them).
  async function zoomStep(v, deltaY, state) {
    const before = viewSig();
    const x = v.rect.left + v.rect.width / 2;
    const y = v.rect.top + v.rect.height / 2;
    const ways = [
      () => sendWheel(v, v.svg, deltaY),
      () => {
        const el = document.elementFromPoint(x, y);
        if (el) sendWheel(v, el, deltaY);
      },
      () => {
        const word = deltaY < 0 ? 'zoom in' : 'zoom out';
        const btn = document.querySelector(`${TOOLBAR_SEL} button[aria-label*="${word}" i]`);
        if (btn) btn.click();
      },
    ];
    for (let i = state.way; i < ways.length; i++) {
      ways[i]();
      const next = await waitForView(before);
      if (!next || viewSig() !== before) {
        state.way = i;
        return next;
      }
    }
    return readView();
  }

  async function sendDrag(v, dx, dy, kind) {
    const x0 = v.rect.left + v.rect.width / 2 - dx / 2;
    const y0 = v.rect.top + v.rect.height / 2 - dy / 2;
    const fire = (phase, x, y, buttons) => {
      const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, buttons };
      v.svg.dispatchEvent(
        kind === 'pointer'
          ? new PointerEvent(`pointer${phase}`, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true })
          : new MouseEvent(`mouse${phase}`, init)
      );
    };
    fire('down', x0, y0, 1);
    for (let i = 1; i <= 4; i++) {
      await sleep(16);
      fire('move', x0 + (dx * i) / 4, y0 + (dy * i) / 4, 1);
    }
    await sleep(120); // stand still before release, so there is no fling
    fire('move', x0 + dx, y0 + dy, 1);
    fire('up', x0 + dx, y0 + dy, 0);
  }

  // Drags the map until the point given by getPoint(view) (screen px) is in the middle of
  // the screen, or until stop() says so. Returns false if the map would not move.
  let panKind = 'pointer';
  async function panUntil(getPoint, stop) {
    let v = readView();
    for (let i = 0; i < 25 && v; i++) {
      if (stop()) return true;
      const p = getPoint(v);
      if (!p) return false;
      const gapX = v.rect.left + v.rect.width / 2 - p.x;
      const gapY = v.rect.top + v.rect.height / 2 - p.y;
      if (Math.hypot(gapX, gapY) < 3) return true;
      const limX = v.rect.width * 0.6;
      const limY = v.rect.height * 0.6;
      await sendDrag(v, Math.max(-limX, Math.min(limX, gapX)), Math.max(-limY, Math.min(limY, gapY)), panKind);
      const next = await settle();
      if (!next) return false;
      if (Math.hypot(next.x - v.x, next.y - v.y) < 0.5) {
        if (panKind === 'mouse') {
          console.warn(LOG, 'camera: the map did not move any further');
          return false;
        }
        panKind = 'mouse';
      }
      v = next;
    }
    return !!v;
  }

  // force: go there even if the user has touched the map (used to come back after visiting markers)
  async function restoreCamera(target, force) {
    camRestoring = true;
    snapSmooth();
    try {
      // 1) zoom: learn how strongly the site reacts to the wheel and close the gap
      let v = readView();
      let dy = 100;
      const state = { way: 0 };
      const startScale = v && v.s;
      for (let i = 0; i < 40 && v && (force || !camTouched); i++) {
        const err = Math.log(target.s / v.s);
        if (Math.abs(err) < 0.01) break;
        const sent = err > 0 ? -dy : dy;
        const next = await zoomStep(v, sent, state);
        if (!next) return;
        const step = Math.log(next.s / v.s);
        v = next;
        if (Math.abs(step) < 1e-4) break; // zoom limit reached
        const left = Math.log(target.s / v.s);
        if (left * err < 0) {
          // overshot: take smaller steps, or stop if this one is already close
          if (Math.abs(left) <= Math.abs(step) / 2 || dy < 2) break;
          if (state.way === 2) {
            v = await zoomStep(v, -sent, state); // buttons have a fixed step: go back once
            break;
          }
          dy /= 2;
        } else {
          dy = Math.min(100, Math.max(1, Math.abs(left / (step / sent))));
        }
      }
      if (v && Math.abs(Math.log(target.s / v.s)) > 0.2) {
        console.warn(LOG, 'camera: zoom not restored', { saved: target.s, start: startScale, now: v.s, way: state.way });
        toast('Camera: zoom could not be restored (see console)');
      }
      // 2) pan: drag until the saved point is back in the middle
      await panUntil((w) => ({ x: w.rect.left + w.x + target.cx * w.s, y: w.rect.top + w.y + target.cy * w.s }), () => !force && camTouched);
    } catch (err) {
      console.warn(LOG, 'camera restore failed', err);
    } finally {
      camRestoring = false;
    }
  }

  /* ---- fly to the saved view after a page load ----
     The map is hidden, zoomed all the way out, shown, and then zoomed in by one
     smooth move. All wheel events point at the one screen point that stays still
     between the current and the saved view, so zooming alone also does the panning. */
  const ink = document.createElement('canvas');
  ink.width = ink.height = 48;
  const inkCtx = ink.getContext('2d', { willReadFrequently: true });
  let pinsRun = 0;

  function hasInk(c) {
    try {
      inkCtx.clearRect(0, 0, 48, 48);
      inkCtx.drawImage(c, 0, 0, 48, 48);
      return inkCtx.getImageData(0, 0, 48, 48).data.some((n, i) => i % 4 === 3 && n > 0);
    } catch (_) {
      return +c.dataset.pins > 0;
    }
  }

  // once per map load: wait for the first drawn icons on a visible map
  function watchPins() {
    const run = ++pinsRun;
    const end = performance.now() + 20000;
    const step = () => {
      if (run !== pinsRun || performance.now() > end) return;
      const c = document.getElementById('map-pins');
      if (c && c.width && !document.documentElement.classList.contains(CAM_HOLD) && hasInk(c)) {
        c.classList.add('efms-pins-in');
        setTimeout(() => c.classList.remove('efms-pins-in'), 1400);
      } else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /* The site does not redraw its sharp map layer at once when the zoom changes: it shrinks
     the old picture meanwhile, which shows as a second, smaller map on top of the whole one.
     While the camera is being restored, that layer is hidden whenever it is shrunk. */
  const TILE_SEL = '#tiles-layer canvas, #floor-tiles-layer canvas';
  function hideShrunk(c) {
    const k = RE_SCALE.exec(c.style.transform);
    c.toggleAttribute('data-efms-shrunk', (camRestoring || !!camSaved) && !!k && +k[1] < 0.99);
  }
  new MutationObserver((records) => {
    for (const r of records) if (r.target.tagName === 'CANVAS' && r.target.matches(TILE_SEL)) hideShrunk(r.target);
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['style'] });

  const CAM_FLY_MS = 1100; // length of the fly-in
  const CAM_HOLD = 'efms-cam-hold';
  const WHEEL_KEY = 'efms:wheel';
  let camFirstLoad = true;

  const frame = () => new Promise((r) => requestAnimationFrame(r));
  const reveal = () => {
    const html = document.documentElement;
    if (!html.classList.contains(CAM_HOLD)) return;
    html.classList.remove(CAM_HOLD);
  };
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  function wheelAt(el, x, y, deltaY) {
    el.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, deltaY, deltaMode: 0 })
    );
  }

  const offset = (v, t) => ({
    x: v.rect.width / 2 - t.cx * v.s - v.x,
    y: v.rect.height / 2 - t.cy * v.s - v.y,
  });

  // one smooth drag for whatever the zoom could not cover
  async function glide(target, cancelled) {
    const v = readView();
    if (!v) return;
    const gap = offset(v, target);
    const dist = Math.hypot(gap.x, gap.y);
    if (dist < 3 || dist > Math.max(v.rect.width, v.rect.height)) return; // too far: panUntil handles it
    const x0 = v.rect.left + v.rect.width / 2 - gap.x / 2;
    const y0 = v.rect.top + v.rect.height / 2 - gap.y / 2;
    const fire = (phase, k, buttons) => {
      const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x0 + gap.x * k, clientY: y0 + gap.y * k, button: 0, buttons };
      v.svg.dispatchEvent(
        panKind === 'pointer'
          ? new PointerEvent(`pointer${phase}`, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true })
          : new MouseEvent(`mouse${phase}`, init)
      );
    };
    const before = viewSig();
    fire('down', 0, 1);
    const start = performance.now();
    let t = 0;
    while (t < 1 && !cancelled()) {
      await frame();
      t = Math.min(1, (performance.now() - start) / 300);
      fire('move', ease(t), 1);
    }
    await sleep(100); // stand still before release, so there is no fling
    fire('move', ease(t), 1);
    fire('up', ease(t), 0);
    await settle(before);
  }

  // wait for the site to apply what we sent: some maps update their numbers only after the wheel stops
  async function settle(before) {
    const start = performance.now();
    let last = viewSig();
    let since = start;
    while (performance.now() - start < 2000) {
      await frame();
      const now = performance.now();
      const sig = viewSig();
      if (sig !== last) {
        last = sig;
        since = now;
      } else if (now - since >= 300 && (sig !== before || now - start >= 700)) break;
    }
    return readView();
  }

  /* The flight itself does not read the map: it sends a known amount of wheel along the
     schedule, all at the one screen point that stays still between the start and the target.
     Returns the total deltaY sent. */
  async function zoomRun(el, v, target, k, ms, cancelled) {
    const total = Math.log(target.s / v.s);
    const x1 = v.rect.width / 2 - target.cx * target.s;
    const y1 = v.rect.height / 2 - target.cy * target.s;
    const clamp = (n, size) => Math.max(-size, Math.min(2 * size, n));
    const px = v.rect.left + clamp((target.s * v.x - v.s * x1) / (target.s - v.s), v.rect.width);
    const py = v.rect.top + clamp((target.s * v.y - v.s * y1) / (target.s - v.s), v.rect.height);
    const all = -total / k;
    let sent = 0;
    const start = performance.now();
    while (!cancelled() && Math.abs(all - sent) > 0.5) {
      await frame();
      const t = Math.min(1, (performance.now() - start) / ms);
      const delta = Math.max(-150, Math.min(150, all * ease(t) - sent));
      if (!delta) continue;
      wheelAt(el, px, py, delta);
      sent += delta;
    }
    return sent;
  }

  // the site redraws its sharp map layer late: wait until it covers the whole screen again
  async function redrawn() {
    const c = document.querySelector('#tiles-layer canvas');
    const box = document.querySelector(MAP_BOX_SEL);
    if (!c || !box) return;
    const end = performance.now() + 2000;
    while (performance.now() < end) {
      const a = c.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (a.left <= b.left + 1 && a.top <= b.top + 1 && a.right >= b.right - 1 && a.bottom >= b.bottom - 1 && !(+c.dataset.missing > 0)) break;
      await frame();
    }
    await frame();
    await frame();
  }

  // returns false if this map does not zoom the way we expect
  async function flyTo(target, cancelled) {
    let v = readView();
    if (!v) return false;
    const under = document.elementFromPoint(v.rect.left + v.rect.width / 2, v.rect.top + v.rect.height / 2);
    const el = under && under.closest('#map-canvas-wrapper') ? under : v.svg;
    const mid = (w) => [w.rect.left + w.rect.width / 2, w.rect.top + w.rect.height / 2];

    // 1) all the way out, while the map is still hidden
    let before = viewSig();
    for (let i = 0; i < 16 && !cancelled(); i++) {
      wheelAt(el, ...mid(v), 600);
      await frame();
    }
    v = await settle(before);
    if (!v || cancelled()) return false;

    // 2) how strong is the wheel? Measured by a test step the first time, then remembered
    let k = +localStorage.getItem(WHEEL_KEY);
    if (!(k > 0 && k < 0.02)) {
      const s0 = v.s;
      before = viewSig();
      wheelAt(el, ...mid(v), -100);
      v = await settle(before);
      if (!v) return false;
      k = Math.log(v.s / s0) / 100; // ln(zoom) per wheel pixel
      if (!(k > 0 && k < 0.02)) return false; // no reaction or fixed zoom steps
      before = viewSig();
      wheelAt(el, ...mid(v), 100);
      v = await settle(before);
      if (!v) return false;
      localStorage.setItem(WHEEL_KEY, String(k));
    }
    await redrawn(); // or the old, shrunk picture is seen on top of the map
    reveal();
    await sleep(150);

    // 3) fly in; a short second run covers what is left over
    for (let run = 0; run < 3 && !cancelled(); run++) {
      v = readView();
      if (!v) return false;
      const from = v.s;
      if (Math.abs(Math.log(target.s / from)) < 0.01) break;
      before = viewSig();
      const sent = await zoomRun(el, v, target, k, run ? 300 : CAM_FLY_MS, cancelled);
      v = await settle(before);
      if (!v) return false;
      const got = Math.log(v.s / from) / -sent;
      if (got > 0 && got < 0.02 && Math.abs(sent) > 50) {
        k = got;
        localStorage.setItem(WHEEL_KEY, String(k));
      }
    }
    return Math.abs(Math.log(target.s / v.s)) < 0.05;
  }

  async function arrive(target) {
    const path = camPath;
    const cancelled = () => camTouched || location.pathname !== path;
    camRestoring = true;
    snapSmooth();
    let ok = false;
    try {
      // a saved floor is switched while the map is still hidden; otherwise do not wait for it
      if (stored(FLOOR_KEY + path) || stored(INTERIOR_KEY + path)) await restoreFloor(path);
      document.documentElement.classList.add(CAM_HOLD);
      for (let attempt = 0; attempt < 2 && !cancelled(); attempt++) {
        ok = await flyTo(target, cancelled);
        reveal();
        if (!ok || cancelled()) break;
        await glide(target, cancelled);
        await sleep(500);
        const v = readView();
        ok = !!v && Math.abs(Math.log(target.s / v.s)) <= 0.05;
        if (ok) {
          await glide(target, cancelled);
          break;
        }
      }
    } catch (err) {
      console.warn(LOG, 'camera fly-in failed', err);
    } finally {
      reveal();
      camRestoring = false;
      for (const c of document.querySelectorAll(TILE_SEL)) hideShrunk(c);
    }
    if (!ok && !cancelled()) {
      const end = readView();
      console.warn(LOG, `camera: fly-in failed on ${path} (${end && end.rounded ? 'canvas' : 'svg'} map), saved zoom ${target.s}, got ${end && end.s}`);
    }
  }

  function cameraTick() {
    const path = location.pathname;
    if (!path.includes('/interactive-map/')) {
      camPath = null;
      return;
    }
    const now = performance.now();
    if (path !== camPath) {
      if (camPath !== null) camFirstLoad = false; // switched maps inside the site
      camPath = path;
      watchPins();
      camSaved = loadCamera(path);
      camTouched = false;
      camSince = camStableAt = now;
      camLast = '';
      if (camSaved) document.documentElement.classList.add(CAM_HOLD);
      else reveal();
    }
    if (camRestoring) return;
    if (camSaved && !camTouched) {
      const sig = viewSig();
      // after an in-site switch the old map is still there for a moment: wait longer
      const quiet = camFirstLoad ? 100 : 800;
      if (sig !== camLast) {
        camLast = sig;
        camStableAt = now;
      } else if (sig && now - camStableAt >= quiet) {
        const target = camSaved;
        camSaved = null;
        arrive(target);
      }
      if (camSaved && now - camSince > 30000) {
        console.warn(LOG, 'camera: the map view was not found or never stood still', { path, view: sig });
        camSaved = null;
      }
      if (camSaved && now - camSince > 6000) reveal(); // never leave the map hidden for long
      return;
    }
    reveal();
    if (now - camSavedAt >= 300) {
      camSavedAt = now;
      saveCamera();
    }
  }

  function noteCameraAction(e) {
    // reload shortcuts and modifier keys are not a camera action
    if (e.type === 'keydown' && ['F5', 'Control', 'Meta', 'Shift', 'Alt'].includes(e.key)) return;
    if (e.isTrusted) {
      camTouched = true;
      reveal();
    }
  }
  for (const type of ['pointerdown', 'wheel', 'keydown']) {
    window.addEventListener(type, noteCameraAction, { capture: true, passive: true });
  }
  window.addEventListener('pagehide', saveCamera);
  cameraTick();
  setInterval(cameraTick, 100);

  /* ------------------------------------------------------------------ */
  /* Area selection: hold Ctrl and drag a rectangle over the map         */
  /* ------------------------------------------------------------------ */

  const MAP_SEL = '#map-canvas-wrapper, #poi-markers-overlay, #map-v2-floor-layer';
  const DRAG_MIN = 6; // px: shorter movements count as a click
  let area = null; // { id, x, y, marker, box }

  function endArea() {
    if (area && area.box) area.box.remove();
    area = null;
    clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => (swallowLeft = false), 300);
  }

  function selectInRect(x1, y1, x2, y2) {
    const host = pinHost();
    const v = getView();
    if (!host || !v) return;
    const pr = host.getBoundingClientRect();
    const inside = (x, y) => {
      const cx = pr.left + x * v.s;
      const cy = pr.top + y * v.s;
      return cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2;
    };
    for (const m of markers()) {
      if (m.ghost) continue; // another floor, faded by the site
      if (inside(m.x, m.y) && !isSel(m)) selected.set(m.key, selEntry(m));
    }
    // groups of the site hide their members: say so, the user can zoom in
    let groups = 0;
    const root = pinRoot();
    if (root) {
      for (const b of root.querySelectorAll('button[aria-label]')) {
        if (!GROUP_RE.test(b.getAttribute('aria-label') || '')) continue;
        const l = parseFloat(b.style.left);
        const t = parseFloat(b.style.top);
        if (isFinite(l) && isFinite(t) && inside((l + (parseFloat(b.style.width) || 40) / 2) / v.s, (t + (parseFloat(b.style.height) || 40) / 2) / v.s)) groups++;
      }
    }
    startPaint();
    paint(true);
    updateHud();
    if (groups) toast(`${groups} group(s) of points in the area were skipped: zoom in to select the points inside`);
  }

  window.addEventListener(
    'pointermove',
    (e) => {
      if (!area || e.pointerId !== area.id) return;
      stop(e);
      if (!area.box) {
        if (Math.hypot(e.clientX - area.x, e.clientY - area.y) < DRAG_MIN) return;
        area.box = document.createElement('div');
        area.box.className = 'efms-area';
        document.documentElement.appendChild(area.box);
      }
      Object.assign(area.box.style, {
        left: `${Math.min(area.x, e.clientX)}px`,
        top: `${Math.min(area.y, e.clientY)}px`,
        width: `${Math.abs(e.clientX - area.x)}px`,
        height: `${Math.abs(e.clientY - area.y)}px`,
      });
    },
    true
  );

  window.addEventListener(
    'pointerup',
    (e) => {
      if (!area || e.pointerId !== area.id) return;
      stop(e);
      const a = area;
      endArea();
      if (a.box) {
        selectInRect(Math.min(a.x, e.clientX), Math.min(a.y, e.clientY), Math.max(a.x, e.clientX), Math.max(a.y, e.clientY));
      } else {
        if (a.marker) toggleSelect(a.marker);
      }
    },
    true
  );

  window.addEventListener('pointercancel', () => area && endArea(), true);
  window.addEventListener('blur', () => area && endArea());

  /* ------------------------------------------------------------------ */
  /* Event interception (window, capture phase = before the site)        */
  /* Only real user events are handled; our own synthetic ones pass.     */
  /* ------------------------------------------------------------------ */

  const stop = (e) => {
    e.stopImmediatePropagation();
    e.stopPropagation();
  };

  window.addEventListener(
    'pointerdown',
    (e) => {
      if (!e.isTrusted) return;
      if (menuEl && !menuEl.contains(e.target)) closeMenu();

      const m = markerFromEvent(e);

      // Ctrl + LMB on the map: click or area selection, hidden from the site
      // (not on a group of the site: Ctrl+click there still zooms in)
      if (
        e.button === 0 &&
        (e.ctrlKey || e.metaKey) &&
        location.pathname.includes('/interactive-map/') &&
        e.target instanceof Element &&
        (m || (!isGroupEvent(e) && e.target.closest(MAP_SEL)))
      ) {
        stop(e);
        e.preventDefault();
        swallowLeft = true;
        clearTimeout(swallowTimer);
        area = { id: e.pointerId, x: e.clientX, y: e.clientY, marker: m, box: null };
        return;
      }

      if (!m) return;

      // Plain click while the side panel is off: the site still gets the click
      // (layer switch, camera, outline); only its details panel is hidden.
      if (e.button === 0 && !sidebarEnabled) watchPanel();

      // RMB on a selected marker: stop the site from marking just this one
      if (e.button === 2 && isSel(m)) stop(e);
    },
    true
  );

  for (const type of ['mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'auxclick']) {
    window.addEventListener(
      type,
      (e) => {
        if (!e.isTrusted) return;
        if (swallowLeft && e.button === 0) {
          stop(e);
          e.preventDefault();
          if (type === 'click') swallowLeft = false;
          return;
        }
        if (e.button === 2 && selected.size) {
          const m = markerFromEvent(e);
          if (m && isSel(m)) stop(e);
        }
      },
      true
    );
  }

  window.addEventListener(
    'contextmenu',
    (e) => {
      if (!e.isTrusted) return;
      const m = markerFromEvent(e);
      if (m && isSel(m)) {
        stop(e);
        e.preventDefault();
        openMenu(e.clientX, e.clientY);
      } else if (menuEl && !menuEl.contains(e.target)) {
        closeMenu();
      }
    },
    true
  );

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return;
      if (area) endArea();
      else if (menuEl) closeMenu();
      else if (selected.size && !busy) clearSelection();
    },
    true
  );

  window.addEventListener('wheel', closeMenu, { capture: true, passive: true });
  window.addEventListener('resize', closeMenu);
  window.addEventListener('blur', closeMenu);

  console.log(LOG, 'loaded');
})();
