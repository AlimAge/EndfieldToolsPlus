(() => {
  'use strict';
  if (window.__efMultiSelectLoaded) return;
  window.__efMultiSelectLoaded = true;

  const LOG = '[EndfieldToolsPlus]';
  const SEL_ATTR = 'data-efms-selected';

  /** keys of selected markers: "left|top|label" (stable map coordinates) */
  const selected = new Set();
  let swallowLeft = false;
  let swallowTimer = 0;
  let toastTimer = 0;
  let menuEl = null;
  let hudEl = null;
  let busy = false;
  let preferredMode = 'contextmenu'; // which simulated right-click worked last time

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ------------------------------------------------------------------ */
  /* Marker helpers                                                      */
  /* Marker DOM:  div.pointer-events-auto[style=left/top] > button[aria-label]
     Completed markers have "(completed)" at the end of aria-label.      */
  /* ------------------------------------------------------------------ */

  // "(completed)" may sit anywhere in the label (e.g. "Chest (completed) (30 Originium)"),
  // and completed markers are also dimmed with the opacity-50 class.
  const baseLabel = (btn) =>
    (btn.getAttribute('aria-label') || '').replace(/\s*\(completed\)/gi, '').trim();
  const isDone = (btn) =>
    /\(completed\)/i.test(btn.getAttribute('aria-label') || '') || btn.classList.contains('opacity-50');
  // The key must survive a layer switch, which appends/removes a "(layer name)" part of the
  // label (and a completed state change): so every parenthesised part is left out of it.
  const keyLabel = (btn) => baseLabel(btn).replace(/\s*\([^()]*\)/g, '').trim();
  const keyOf = (wrap, btn) => `${wrap.style.left}|${wrap.style.top}|${keyLabel(btn)}`;

  function asMarker(btn) {
    const wrap = btn && btn.parentElement;
    if (!wrap || !wrap.classList.contains('pointer-events-auto')) return null;
    // clusters ("Cluster of N POIs") are groups, not single points: leave them to the site
    if (/^Cluster of \d+ POIs/i.test(btn.getAttribute('aria-label') || '')) return null;
    if (!wrap.style.left || !wrap.style.top) return null;
    return { btn, wrap, key: keyOf(wrap, btn) };
  }

  function markerFrom(target) {
    if (!(target instanceof Element)) return null;
    return asMarker(target.closest('button[aria-label]'));
  }

  function* markers() {
    for (const btn of document.querySelectorAll('div.pointer-events-auto > button[aria-label]')) {
      const m = asMarker(btn);
      if (m) yield m;
    }
  }

  function findByKey(key) {
    for (const m of markers()) if (m.key === key) return m;
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Selection + highlight                                               */
  /* ------------------------------------------------------------------ */

  function paint() {
    if (!selected.size) {
      for (const el of document.querySelectorAll(`[${SEL_ATTR}]`)) el.removeAttribute(SEL_ATTR);
      return;
    }
    for (const m of markers()) {
      const on = selected.has(m.key);
      if (on !== m.wrap.hasAttribute(SEL_ATTR)) {
        if (on) m.wrap.setAttribute(SEL_ATTR, '');
        else m.wrap.removeAttribute(SEL_ATTR);
      }
    }
    for (const el of mergedPool.values()) {
      el.toggleAttribute(SEL_ATTR, memberMarkers(el).some((m) => selected.has(m.key)));
    }
  }

  // real markers folded into one of our merged clusters
  const memberMarkers = (el) => ((el._efms && el._efms.members) || []).map((it) => asMarker(it.btn)).filter(Boolean);

  function toggleSelect(m) {
    if (selected.has(m.key)) {
      selected.delete(m.key);
      m.wrap.removeAttribute(SEL_ATTR);
    } else {
      selected.add(m.key);
      m.wrap.setAttribute(SEL_ATTR, '');
    }
    updateHud();
  }

  function clearSelection() {
    selected.clear();
    closeMenu();
    paint();
    updateHud();
  }

  // The site re-renders markers while panning/zooming: re-apply highlight.
  let raf = 0;
  const schedulePaint = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      paint();
    });
  };
  new MutationObserver((muts) => {
    if (!selected.size) return;
    for (const m of muts) {
      if (m.type === 'childList') return schedulePaint();
      const t = m.target;
      if (t.nodeType === 1 && (t.matches('div.pointer-events-auto') || t.matches('button[aria-label]'))) {
        return schedulePaint();
      }
    }
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['style', 'aria-label'],
  });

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

    const idx = new Map();
    for (const m of markers()) idx.set(m.key, m);
    let todo = 0;
    let done = 0;
    let away = 0;
    for (const key of selected) {
      const m = idx.get(key);
      if (!m) away++;
      else if (isDone(m.btn)) done++;
      else todo++;
    }

    console.log(
      LOG,
      'selection',
      [...selected].map((key) => {
        const m = idx.get(key);
        return m
          ? { key, label: m.btn.getAttribute('aria-label'), cls: m.btn.className, done: isDone(m.btn) }
          : { key, missing: true };
      })
    );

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
      note.textContent = `${away} selected marker(s) are not on screen and will be skipped`;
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

  async function waitForChange(key, before, ms) {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      await sleep(40);
      const m = findByKey(key);
      if (!m) return true; // marker vanished (e.g. "hide completed" is on)
      if (isDone(m.btn) !== before) return true;
    }
    return false;
  }

  async function toggleNative(key) {
    const first = findByKey(key);
    if (!first) return false;
    const before = isDone(first.btn);
    const modes = preferredMode === 'contextmenu' ? ['contextmenu', 'pointer'] : ['pointer', 'contextmenu'];
    for (const mode of modes) {
      const m = findByKey(key);
      if (!m) return true;
      simulateRightClick(m.btn, mode);
      if (await waitForChange(key, before, 450)) {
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

    const keys = [...selected];
    let ok = 0;
    let fail = 0;
    let skipped = 0;
    let streak = 0;
    let aborted = false;
    const away = [];

    for (let i = 0; i < keys.length; i++) {
      updateHud(`Working\u2026 ${i + 1}/${keys.length}`);
      const m = findByKey(keys[i]);
      if (!m) {
        away.push(keys[i]);
        continue;
      }
      if (isDone(m.btn) === wantDone) continue; // already in the desired state
      const res = await toggleNative(keys[i]);
      if (res) {
        ok++;
        streak = 0;
      } else {
        fail++;
        console.warn(LOG, 'site did not react to simulated right-click for', keys[i]);
        if (++streak >= 2) {
          aborted = true;
          break;
        }
      }
      await sleep(60);
    }

    // Markers that are not on screen: move the camera to each of them, mark it, come back.
    const unresolved = new Set();
    if (away.length && !aborted) {
      const home = readView();
      const origin = home && { cx: (home.rect.width / 2 - home.x) / home.s, cy: (home.rect.height / 2 - home.y) / home.s };
      const pos = (key) => {
        const [l, t] = key.split('|');
        return { l: parseFloat(l), t: parseFloat(t) };
      };
      const todoKeys = away.slice();
      let at = null;
      camRestoring = true; // no smoothing, no saving of the camera while travelling
      snapSmooth();
      try {
        while (todoKeys.length && !aborted) {
          // nearest next
          let bi = 0;
          if (at) {
            let bd = Infinity;
            todoKeys.forEach((k, i) => {
              const p = pos(k);
              const d = Math.hypot(p.l - at.l, p.t - at.t);
              if (d < bd) {
                bd = d;
                bi = i;
              }
            });
          }
          const key = todoKeys.splice(bi, 1)[0];
          at = pos(key);
          updateHud(`Working\u2026 off-screen ${away.length - todoKeys.length}/${away.length}`);
          const point = (w) => {
            const ov = sz.overlayEl && parseOverlayEl(sz.overlayEl);
            return ov ? { x: w.rect.left + ov.x + at.l * ov.s, y: w.rect.top + ov.y + at.t * ov.s } : null;
          };
          await panUntil(point, () => !!findByKey(key));
          await sleep(120);
          const m = findByKey(key);
          if (!m) {
            unresolved.add(key); // e.g. inside a cluster of the site at this zoom
            continue;
          }
          if (isDone(m.btn) === wantDone) continue;
          if (await toggleNative(key)) {
            ok++;
            streak = 0;
          } else {
            fail++;
            if (++streak >= 2) aborted = true;
          }
          await sleep(60);
        }
        if (origin) await panUntil((w) => ({ x: w.rect.left + w.x + origin.cx * w.s, y: w.rect.top + w.y + origin.cy * w.s }), () => false);
      } catch (err) {
        console.warn(LOG, 'visiting off-screen markers failed', err);
      } finally {
        camRestoring = false;
      }
      for (const k of todoKeys) unresolved.add(k); // not reached because of an abort
    }
    skipped = unresolved.size;

    busy = false;
    if (!aborted) {
      // markers that could not be reached stay selected
      selected.clear();
      for (const k of unresolved) selected.add(k);
    }
    paint();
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
  let mergeBtn = null;
  let smoothBtn = null;

  function makeMergeIcon() {
    const svg = svgEl('svg', {
      class: 'lucide lucide-merge h-5 w-5',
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
    svg.appendChild(svgEl('circle', { cx: '8', cy: '7.5', r: '3.5' }));
    svg.appendChild(svgEl('circle', { cx: '17', cy: '9', r: '2.5' }));
    svg.appendChild(svgEl('circle', { cx: '11.5', cy: '17', r: '4.5' }));
    svg.appendChild(svgEl('path', { d: 'M4 4L20 20', class: 'efms-slash' }));
    return svg;
  }

  function renderMergeBtn() {
    if (!mergeBtn) return;
    const label = `Merge nearby markers: ${MERGE_NAMES[mergeLevel]}${mergeLevel ? ' (fades out by 80% zoom)' : ''} - click to change`;
    mergeBtn.setAttribute('aria-pressed', String(mergeLevel > 0));
    mergeBtn.setAttribute('aria-label', label);
    mergeBtn.title = label;
    mergeBtn._lvl.textContent = mergeLevel > 0 ? String(mergeLevel) : '';
  }

  function onMergeClick(e) {
    e.stopPropagation();
    mergeLevel = (mergeLevel + 1) % MERGE_LEVELS.length;
    try {
      localStorage.setItem(MERGE_KEY, String(mergeLevel));
    } catch (_) {
      /* ignore */
    }
    renderMergeBtn();
    recomputeMerge();
    toast(`Merge nearby markers: ${MERGE_NAMES[mergeLevel]}`);
  }

  function ensureToggle() {
    const buttons = () => [toggleBtn, mergeBtn, smoothBtn].filter(Boolean);
    if (!location.pathname.includes('/interactive-map/')) {
      for (const b of buttons()) if (b.isConnected) b.remove();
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
    if (!mergeBtn) {
      mergeBtn = document.createElement('button');
      mergeBtn.type = 'button';
      mergeBtn.className = `efms-toggle efms-merge ${TOGGLE_CLASS}`;
      mergeBtn.appendChild(makeMergeIcon());
      const lvl = document.createElement('span');
      lvl.className = 'efms-level';
      mergeBtn.appendChild(lvl);
      mergeBtn._lvl = lvl;
      mergeBtn.addEventListener('click', onMergeClick);
      renderMergeBtn();
    }
    if (!smoothBtn) {
      smoothBtn = document.createElement('button');
      smoothBtn.type = 'button';
      smoothBtn.className = `efms-toggle efms-smooth-btn ${TOGGLE_CLASS}`;
      smoothBtn.appendChild(makeSmoothIcon());
      smoothBtn.addEventListener('click', onSmoothClick);
      renderSmoothBtn();
    }
    const toolbar = document.querySelector(TOOLBAR_SEL);
    if (toolbar) {
      for (const b of buttons()) b.classList.remove('efms-floating');
      if (
        toolbar.lastElementChild !== smoothBtn ||
        smoothBtn.previousElementSibling !== mergeBtn ||
        mergeBtn.previousElementSibling !== toggleBtn
      ) {
        toolbar.appendChild(toggleBtn);
        toolbar.appendChild(mergeBtn);
        toolbar.appendChild(smoothBtn);
      }
    } else {
      // controls not rendered (yet): float at the right edge instead
      for (const b of buttons()) {
        b.classList.add('efms-floating');
        if (!b.isConnected) document.documentElement.appendChild(b);
      }
    }
  }

  /* ---- marker merging: a second clustering pass in screen space ---- */
  /* The site clusters markers itself, but leaves many of them overlapping.
     Here every marker/cluster that sits closer than N screen pixels to a
     bigger one is folded into it: the originals are hidden and one merged
     cluster is drawn instead. Because the distance is measured on screen,
     merged clusters fall apart by themselves as you zoom in. */

  const MERGE_KEY = 'efms:merge-level';
  const MERGE_LEVELS = [0, 44, 64, 96]; // minimum distance between markers on screen, px (0 = off)
  const MERGE_NAMES = ['Off', 'Light', 'Normal', 'Strong'];
  const MERGED_ATTR = 'data-efms-merged';
  const MERGED_CLASS = 'efms-merged-cluster';
  const BADGE_STYLE =
    'background-color: rgb(0, 0, 0); border: 2px solid rgb(255, 255, 255); box-shadow: rgba(0, 0, 0, 0.5) 0px 1px 3px;';
  const BASE_WRAP = new Set(['absolute', 'pointer-events-auto', 'opacity-25']);
  const BASE_BTN = new Set(['no-btn-accent', 'relative', 'select-none', 'opacity-50']);

  // Merging fades out as you zoom in: full strength at the site's maximum
  // zoom-out (5%), none at all from 80% up. The fade is logarithmic, so every
  // zoom step weakens it by the same amount.
  const MERGE_FULL_AT = 0.05;
  const MERGE_OFF_AT = 0.8;
  function mergeRadius(base, scale) {
    if (!base || scale >= MERGE_OFF_AT) return 0;
    if (scale <= MERGE_FULL_AT) return base;
    const t = Math.log(scale / MERGE_FULL_AT) / Math.log(MERGE_OFF_AT / MERGE_FULL_AT);
    const r = base * (1 - t);
    return r < 8 ? 0 : r; // a few pixels would only fuse markers that sit on top of each other anyway
  }

  let mergeLevel = 2;
  try {
    const v = parseInt(localStorage.getItem(MERGE_KEY), 10);
    if (v >= 0 && v < MERGE_LEVELS.length) mergeLevel = v;
  } catch (_) {
    /* keep default */
  }

  let mergeParent = null;
  let mergeMO = null;
  let lastScale = 0;
  let merging = false;
  const mergedPool = new Map(); // seed position -> merged cluster element

  function readScale(parent) {
    const m = /scale\(\s*([\d.]+(?:e[+-]?\d+)?)\s*\)/i.exec(parent.getAttribute('style') || '');
    return m ? parseFloat(m[1]) : 0;
  }

  // Markers the site styled specially (e.g. the selected one) are never merged away.
  function isPinned(w, btn) {
    if (w.style.zIndex) return true;
    for (const c of w.classList) if (!BASE_WRAP.has(c)) return true;
    for (const c of btn.classList) if (!BASE_BTN.has(c)) return true;
    const circle = btn.firstElementChild;
    return !!(circle && /border-white|ring|outline|shadow|scale-|z-\d/.test(String(circle.className)));
  }

  // Parsing a marker is cached per element and only redone when its
  // position / label / classes really change (zoom frames re-run this often).
  const mergeCache = new WeakMap();

  function readMarker(w) {
    const btn = w.firstElementChild;
    if (!btn || btn.tagName !== 'BUTTON') return null;
    const circle = btn.firstElementChild;
    const style = w.getAttribute('style') || '';
    const label = btn.getAttribute('aria-label') || '';
    const wc = w.className;
    const bc = btn.className;
    const cc = circle ? String(circle.className) : '';
    const c = mergeCache.get(w);
    if (c && c.btn === btn && c.style === style && c.label === label && c.wc === wc && c.bc === bc && c.cc === cc) {
      c.item.taken = false;
      return c.item;
    }
    const left = parseFloat(w.style.left);
    const top = parseFloat(w.style.top);
    if (!isFinite(left) || !isFinite(top)) return null;
    let n = 1;
    let done = 0;
    const cm = /^Cluster of (\d+) POIs(?: \((\d+)\/(\d+) completed\))?/.exec(label);
    if (cm) {
      n = parseInt(cm[1], 10);
      done = cm[2] !== undefined ? parseInt(cm[2], 10) : 0;
    } else if (/\(completed\)/i.test(label)) {
      done = 1;
    }
    const item = {
      w,
      btn,
      left,
      top,
      n,
      done,
      label,
      ghost: w.classList.contains('opacity-25'), // marker of another layer
      pinned: isPinned(w, btn),
      taken: false,
    };
    mergeCache.set(w, { btn, style, label, wc, bc, cc, item });
    return item;
  }

  function collectForMerge(parent) {
    const items = [];
    for (const w of parent.children) {
      if (w.classList.contains(MERGED_CLASS)) continue;
      const it = readMarker(w);
      if (it) items.push(it);
    }
    return items;
  }

  // Greedy: biggest first; each one absorbs every not-yet-taken marker within R.
  // Two visible markers are therefore always more than R apart, and the
  // biggest cluster of a neighbourhood keeps its position.
  function buildGroups(items, rMap) {
    const groups = [];
    const r2 = rMap * rMap;
    const OFF = 32768;
    const cellKey = (cx, cy) => (cx + OFF) * 65536 + (cy + OFF);
    for (const ghost of [false, true]) {
      const pool = items.filter((it) => it.ghost === ghost && !it.pinned);
      pool.sort((a, b) => b.n - a.n || a.left - b.left || a.top - b.top);
      const grid = new Map();
      for (const it of pool) {
        const k = cellKey(Math.floor(it.left / rMap), Math.floor(it.top / rMap));
        const arr = grid.get(k);
        if (arr) arr.push(it);
        else grid.set(k, [it]);
      }
      for (const seed of pool) {
        if (seed.taken) continue;
        seed.taken = true;
        const members = [seed];
        const cx = Math.floor(seed.left / rMap);
        const cy = Math.floor(seed.top / rMap);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const arr = grid.get(cellKey(cx + dx, cy + dy));
            if (!arr) continue;
            for (const it of arr) {
              if (it.taken) continue;
              const ex = it.left - seed.left;
              const ey = it.top - seed.top;
              if (ex * ex + ey * ey <= r2) {
                it.taken = true;
                members.push(it);
              }
            }
          }
        }
        if (members.length > 1) groups.push({ seed, members, ghost });
      }
    }
    return groups;
  }

  function makeBadge(cls, textCls) {
    const d = document.createElement('div');
    d.className = cls;
    d.setAttribute('style', BADGE_STYLE);
    const sp = document.createElement('span');
    sp.className = textCls;
    d.appendChild(sp);
    return d;
  }

  // Zoom in on a merged cluster by "scrolling the wheel" over it a few notches.
  function zoomInAt(el) {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const target =
      document.querySelector('#map-canvas-wrapper svg') || document.getElementById('map-canvas-wrapper') || el;
    let i = 0;
    const step = () => {
      target.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: x,
          clientY: y,
          deltaY: -100,
          deltaMode: 0,
        })
      );
      if (++i < 3) setTimeout(step, 60);
    };
    step();
  }

  function createMergedEl() {
    const w = document.createElement('div');
    w.className = `absolute pointer-events-auto ${MERGED_CLASS}`;
    w.setAttribute('style', 'transform: translate(-50%, -50%) scale(var(--marker-scale, 1)); touch-action: none;');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('draggable', 'false');
    btn.className = 'no-btn-accent relative select-none';
    const count = makeBadge(
      'absolute -top-1 -right-1 pointer-events-none rounded-full min-w-[20px] h-[20px] flex items-center justify-center px-1',
      'text-2xs font-bold text-white'
    );
    const prog = makeBadge(
      'absolute -top-1 -left-1 pointer-events-none rounded-full px-1 py-0 min-w-[20px] text-center',
      'text-[9px] font-bold text-white'
    );
    btn.append(count, prog);
    w.appendChild(btn);
    w._efms = { count, prog, circle: null, iconSig: '' };

    let down = null;
    btn.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY };
    });
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const moved = down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6;
      down = null;
      if (!moved) zoomInAt(w);
    });
    return w;
  }

  function updateMergedEl(el, g) {
    const st = el._efms;
    st.members = g.members;
    for (const it of g.members) it.w._efmsGroup = el;
    let n = 0;
    let done = 0;
    for (const m of g.members) {
      n += m.n;
      done += m.done;
    }
    el.style.left = `${g.seed.left}px`;
    el.style.top = `${g.seed.top}px`;
    el.classList.toggle('opacity-25', g.ghost);

    const btn = el.firstElementChild;
    const layer = g.ghost ? /\(([^()]+)\)\s*$/.exec(g.seed.label) : null;
    btn.setAttribute(
      'aria-label',
      `Cluster of ${n} POIs (${done}/${n} completed)${layer ? ` (${layer[1]})` : ''}`
    );
    btn.classList.toggle('opacity-50', done === n);
    st.count.firstElementChild.textContent = String(n);
    st.prog.firstElementChild.textContent = `${done}/${n}`;

    // look of the biggest member (icon + colour)
    const circle = g.seed.btn.firstElementChild;
    const img = circle ? circle.querySelector('img') : null;
    const sig = circle
      ? `${circle.getAttribute('style') || ''}|${circle.className}|${img ? img.getAttribute('src') : ''}`
      : '';
    if (sig !== st.iconSig) {
      if (st.circle) st.circle.remove();
      st.circle = circle ? circle.cloneNode(true) : document.createElement('div');
      btn.insertBefore(st.circle, btn.firstChild);
      st.iconSig = sig;
    }
  }

  function applyGroups(parent, items, groups) {
    const hidden = new Set();
    for (const g of groups) for (const m of g.members) hidden.add(m.w);
    for (const it of items) {
      const want = hidden.has(it.w);
      if (want !== it.w.hasAttribute(MERGED_ATTR)) {
        if (want) it.w.setAttribute(MERGED_ATTR, '');
        else it.w.removeAttribute(MERGED_ATTR);
      }
    }
    const used = new Set();
    for (const g of groups) {
      const key = `${g.seed.left}|${g.seed.top}|${g.ghost}`;
      let el = mergedPool.get(key);
      if (!el) {
        el = createMergedEl();
        mergedPool.set(key, el);
      }
      updateMergedEl(el, g);
      if (el.parentElement !== parent) parent.appendChild(el);
      used.add(key);
    }
    if (selected.size) schedulePaint();
    for (const [key, el] of mergedPool) {
      if (!used.has(key)) {
        el.remove();
        mergedPool.delete(key);
      }
    }
  }

  function recomputeMerge() {
    const parent = mergeParent;
    if (merging || !parent || !parent.isConnected) return;
    merging = true;
    try {
      const scale = readScale(parent);
      const radius = mergeRadius(MERGE_LEVELS[mergeLevel], scale);
      lastScale = scale;
      const items = collectForMerge(parent);
      const groups = radius > 0 && scale > 0 ? buildGroups(items, radius / scale) : [];
      applyGroups(parent, items, groups);
    } catch (err) {
      console.warn(LOG, 'marker merging failed', err);
    } finally {
      merging = false;
    }
  }

  function onMergeMutations(records) {
    const parent = mergeParent;
    if (!parent) return;
    const isOurs = (n) => n.nodeType === 1 && n.classList.contains(MERGED_CLASS);
    for (const r of records) {
      if (r.type === 'childList') {
        for (const n of r.addedNodes) if (!isOurs(n)) return recomputeMerge();
        for (const n of r.removedNodes) if (!isOurs(n)) return recomputeMerge();
      } else if (readScale(parent) !== lastScale) {
        return recomputeMerge(); // zoomed (a pure pan does not change the grouping)
      }
    }
  }

  function ensureMergeObserver() {
    const parent = findOverlayEl();
    if (parent === mergeParent) return;
    if (mergeMO) mergeMO.disconnect();
    mergeMO = null;
    mergedPool.clear();
    mergeParent = parent;
    lastScale = 0;
    if (!parent) return;
    mergeMO = new MutationObserver(onMergeMutations);
    mergeMO.observe(parent, { childList: true, attributes: true, attributeFilter: ['style'] });
    recomputeMerge();
  }

  /* ---- smooth zoom ---- */
  /* The site changes the map scale in jumps (one jump per wheel notch).
     Here every scale change the site writes is caught before it is painted
     and replaced by an animation: the displayed transform glides to the new
     one in about 200 ms and keeps the same point under the cursor. Panning
     is not delayed. Three things carry the view and are animated together:
     the tile layer (svg <g transform>), the marker layer (div style) and the
     zone names (svg <text x y>, which the site recomputes in screen space). */

  const SMOOTH_KEY = 'efms:smooth-zoom';
  const SMOOTH_TAU = 75; // ms: the displayed scale closes ~63% of the remaining gap every 75 ms
  const SMOOTH_MAX_JUMP = 8; // bigger scale jumps (e.g. "fit map") are shown at once
  const NUM = '(-?[\\d.]+(?:e[+-]?\\d+)?)';
  const RE_TILES = new RegExp(`translate\\(\\s*${NUM}[\\s,]+${NUM}\\s*\\)\\s*scale\\(\\s*${NUM}\\s*\\)`, 'i');
  const RE_OVERLAY = new RegExp(`translate\\(\\s*${NUM}px\\s*,\\s*${NUM}px\\s*\\)\\s*scale\\(\\s*${NUM}\\s*\\)`, 'i');
  const RE_MSCALE = new RegExp(`--marker-scale:\\s*${NUM}`);

  let smoothOn = true;
  try {
    smoothOn = localStorage.getItem(SMOOTH_KEY) !== '0';
  } catch (_) {
    /* keep default */
  }

  let camRestoring = false; // see "Remember the camera position"

  // tiles / overlay: { t: what the site wants, d: what is shown, anchor: map point that stays put }
  const sz = { tilesEl: null, overlayEl: null, floorEl: null, labelsEl: null, mo: null, tiles: null, overlay: null, floor: null, raf: 0, last: 0 };

  function parseTilesEl(el) {
    const m = RE_TILES.exec(el.getAttribute('transform') || '');
    return m ? { x: +m[1], y: +m[2], s: +m[3], m: 1 } : null;
  }

  function parseOverlayEl(el) {
    const st = el.getAttribute('style') || '';
    const m = RE_OVERLAY.exec(st);
    if (!m) return null;
    const ms = RE_MSCALE.exec(st);
    return { x: +m[1], y: +m[2], s: +m[3], m: ms ? +ms[1] : 1 / +m[3] };
  }

  function writeTiles(el, v) {
    const str = `translate(${v.x}, ${v.y}) scale(${v.s})`;
    if (el.getAttribute('transform') !== str) el.setAttribute('transform', str);
  }

  function writeOverlay(el, v) {
    const st = el.getAttribute('style') || '';
    const n = st
      .replace(RE_OVERLAY, `translate(${v.x}px, ${v.y}px) scale(${v.s})`)
      .replace(RE_MSCALE, `--marker-scale: ${v.m}`);
    if (n !== st) el.setAttribute('style', n);
  }

  const newLayer = (v) => ({ t: { ...v }, d: { ...v }, anchor: null });
  const finite = (v) => v && isFinite(v.x) && isFinite(v.y) && isFinite(v.s) && v.s > 0 && isFinite(v.m) && v.m > 0;

  // The site wrote a new view: remember it as the target, decide what to show.
  function siteWrite(L, v) {
    const prev = L.t;
    L.t = { ...v };
    const lnStep = Math.log(v.s / prev.s);
    if (!smoothOn || camRestoring || Math.abs(lnStep) > Math.log(SMOOTH_MAX_JUMP)) {
      L.d = { ...v };
      L.anchor = null;
    } else if (Math.abs(lnStep) > 1e-4) {
      // zoom step: the point that stays fixed on screen is the zoom anchor (the cursor)
      const k = prev.s - v.s;
      L.anchor = { x: (v.x - prev.x) / k, y: (v.y - prev.y) / k };
    } else {
      // pan: follow at once, a running zoom animation carries on
      L.d.x += v.x - prev.x;
      L.d.y += v.y - prev.y;
    }
  }

  function stepLayer(L, a) {
    const T = L.t;
    const D = L.d;
    const lnS = Math.log(T.s / D.s);
    const lnM = Math.log(T.m / D.m);
    if (Math.abs(lnS) < 2e-4 && Math.abs(lnM) < 2e-4 && Math.hypot(T.x - D.x, T.y - D.y) < 0.1) {
      L.d = { ...T };
      L.anchor = null;
      return false;
    }
    const sNew = D.s * Math.exp(lnS * a);
    const A = L.anchor;
    // continuous path: the anchor keeps its current screen position ...
    let cx = D.x;
    let cy = D.y;
    // ... blended with the ideal one: the anchor on its target screen position
    let ix = T.x;
    let iy = T.y;
    if (A) {
      cx = D.x + (D.s - sNew) * A.x;
      cy = D.y + (D.s - sNew) * A.y;
      ix = T.x + (T.s - sNew) * A.x;
      iy = T.y + (T.s - sNew) * A.y;
    }
    D.x = cx + (ix - cx) * a;
    D.y = cy + (iy - cy) * a;
    D.s = sNew;
    D.m = D.m * Math.exp(lnM * a);
    return true;
  }

  const labelTexts = () => (sz.labelsEl ? sz.labelsEl.querySelectorAll('text') : []);

  function setNum(el, name, v, exact) {
    const cur = el.getAttribute(name);
    if (exact !== undefined) {
      if (cur !== exact) el.setAttribute(name, exact);
    } else if (Math.abs(parseFloat(cur) - v) > 0.0005) {
      el.setAttribute(name, String(Math.round(v * 1000) / 1000));
    }
  }

  // Zone names sit in screen space: place them from the displayed view.
  function syncLabels(final) {
    if (!sz.tiles) return;
    const D = sz.tiles.d;
    for (const t of labelTexts()) {
      const L = t._efms;
      if (!L) continue;
      if (final) {
        setNum(t, 'x', 0, L.sx);
        setNum(t, 'y', 0, L.sy);
      } else {
        setNum(t, 'x', D.x + D.s * L.xm);
        setNum(t, 'y', D.y + D.s * L.ym);
      }
    }
  }

  function syncDisplay(final) {
    if (sz.tilesEl && sz.tiles) writeTiles(sz.tilesEl, sz.tiles.d);
    if (sz.overlayEl && sz.overlay) writeOverlay(sz.overlayEl, sz.overlay.d);
    if (sz.floorEl && sz.floor) writeOverlay(sz.floorEl, sz.floor.d);
    syncLabels(final);
  }

  function readLabel(t) {
    const x = parseFloat(t.getAttribute('x'));
    const y = parseFloat(t.getAttribute('y'));
    const T = sz.tiles && sz.tiles.t;
    if (!T || !isFinite(x) || !isFinite(y)) return;
    t._efms = { xm: (x - T.x) / T.s, ym: (y - T.y) / T.s, sx: t.getAttribute('x'), sy: t.getAttribute('y') };
  }

  function smoothFrame(now) {
    sz.raf = 0;
    const dt = Math.min(64, Math.max(1, now - sz.last));
    sz.last = now;
    const a = 1 - Math.exp(-dt / SMOOTH_TAU);
    let moving = false;
    for (const L of [sz.tiles, sz.overlay, sz.floor]) if (L && stepLayer(L, a)) moving = true;
    syncDisplay(!moving);
    if (sz.mo) sz.mo.takeRecords(); // our own writes are not "site writes"
    if (moving) sz.raf = requestAnimationFrame(smoothFrame);
  }

  function startSmoothLoop() {
    if (sz.raf) return;
    sz.last = performance.now();
    sz.raf = requestAnimationFrame(smoothFrame);
  }

  function layersDiffer() {
    for (const L of [sz.tiles, sz.overlay, sz.floor]) {
      if (L && (L.d.s !== L.t.s || L.d.m !== L.t.m || L.d.x !== L.t.x || L.d.y !== L.t.y)) return true;
    }
    return false;
  }

  function onSmoothMutations(records) {
    let tilesDirty = false;
    let overlayDirty = false;
    let floorDirty = false;
    const labels = new Set();
    for (const r of records) {
      if (r.target === sz.tilesEl) tilesDirty = true;
      else if (r.target === sz.overlayEl) overlayDirty = true;
      else if (r.target === sz.floorEl) floorDirty = true;
      else if (r.type === 'attributes') labels.add(r.target);
      else {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'text') labels.add(n);
          else for (const t of n.querySelectorAll('text')) labels.add(t);
        }
      }
    }
    // the tile layer first: label positions are derived from it
    if (tilesDirty && sz.tilesEl) {
      const v = parseTilesEl(sz.tilesEl);
      if (finite(v)) {
        if (sz.tiles) siteWrite(sz.tiles, v);
        else sz.tiles = newLayer(v);
      }
    }
    if (overlayDirty && sz.overlayEl) {
      const v = parseOverlayEl(sz.overlayEl);
      if (finite(v)) {
        if (sz.overlay) siteWrite(sz.overlay, v);
        else sz.overlay = newLayer(v);
      }
    }
    if (floorDirty && sz.floorEl) {
      const v = parseOverlayEl(sz.floorEl);
      if (finite(v)) {
        if (sz.floor) siteWrite(sz.floor, v);
        else sz.floor = newLayer(v);
      }
    }
    for (const t of labels) readLabel(t);

    if (layersDiffer()) {
      syncDisplay(false); // put the displayed values back before anything is painted
      startSmoothLoop();
    }
    sz.mo.takeRecords();
  }

  /* Main map: <g> around #tiles-layer. Extra layers (interiors / sub-levels) may
     render their tiles without that id, so fall back to the pan/zoom <g> that is a
     direct child of the map <svg> and carries "translate(x, y) scale(s)". */
  function findTilesEl() {
    const byId = (document.getElementById('tiles-layer') || {}).parentElement;
    if (byId && parseTilesEl(byId)) return byId;
    const svg = document.querySelector('#map-svg-canvas-container > svg') || document.querySelector('#interactive-map-page svg');
    if (svg) {
      for (const g of svg.children) {
        if (g.tagName === 'g' && g !== byId && parseTilesEl(g)) return g;
      }
    }
    return byId || null;
  }

  /* Marker layer: the div that carries "translate(Xpx, Ypx) scale(s)". */
  function findOverlayEl() {
    const root = document.getElementById('poi-markers-overlay');
    if (root) {
      for (const d of root.querySelectorAll(':scope > div, :scope > div > div')) {
        if (parseOverlayEl(d)) return d;
      }
      const first = root.querySelector(':scope > div');
      if (first) return first;
    }
    const page = document.querySelector('#map-canvas-wrapper') || document.querySelector('#interactive-map-page');
    if (page) {
      for (const d of page.querySelectorAll('div[style*="--marker-scale"]')) {
        if (parseOverlayEl(d)) return d;
      }
    }
    return null;
  }

  /* Interior / floor layer: the site draws the floor plan images in a separate
     div (#map-v2-floor-layer > div with "translate(Xpx, Ypx) scale(s)"). */
  function findFloorEl() {
    const root = document.getElementById('map-v2-floor-layer');
    if (!root) return null;
    for (const d of root.children) {
      if (d.tagName === 'DIV' && parseOverlayEl(d)) return d;
    }
    return null;
  }

  function ensureSmoothZoom() {
    const tilesEl = findTilesEl();
    const overlayEl = findOverlayEl();
    const floorEl = findFloorEl();
    const labelsEl = document.getElementById('zone-labels-layer');
    if (tilesEl === sz.tilesEl && overlayEl === sz.overlayEl && floorEl === sz.floorEl && labelsEl === sz.labelsEl) return;

    if (sz.mo) sz.mo.disconnect();
    cancelAnimationFrame(sz.raf);
    sz.raf = 0;
    sz.tilesEl = tilesEl;
    sz.overlayEl = overlayEl;
    sz.floorEl = floorEl;
    sz.labelsEl = labelsEl;
    const tv = tilesEl && parseTilesEl(tilesEl);
    const ov = overlayEl && parseOverlayEl(overlayEl);
    sz.tiles = finite(tv) ? newLayer(tv) : null;
    sz.overlay = finite(ov) ? newLayer(ov) : null;
    const fv = floorEl && parseOverlayEl(floorEl);
    sz.floor = finite(fv) ? newLayer(fv) : null;
    for (const t of labelTexts()) readLabel(t);

    sz.mo = new MutationObserver(onSmoothMutations);
    if (tilesEl) sz.mo.observe(tilesEl, { attributes: true, attributeFilter: ['transform'] });
    if (overlayEl) sz.mo.observe(overlayEl, { attributes: true, attributeFilter: ['style'] });
    if (floorEl) sz.mo.observe(floorEl, { attributes: true, attributeFilter: ['style'] });
    if (labelsEl) sz.mo.observe(labelsEl, { subtree: true, childList: true, attributes: true, attributeFilter: ['x', 'y'] });
  }

  // switching off: show the site's own values at once
  function snapSmooth() {
    cancelAnimationFrame(sz.raf);
    sz.raf = 0;
    for (const L of [sz.tiles, sz.overlay, sz.floor]) {
      if (L) {
        L.d = { ...L.t };
        L.anchor = null;
      }
    }
    syncDisplay(true);
    if (sz.mo) sz.mo.takeRecords();
  }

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
    const mk = document.querySelector('#poi-markers-overlay div.pointer-events-auto:hover > button');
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
          for (const r of records) for (const n of r.addedNodes) if (n.id === TIP_ID) bindTip(n);
        });
        tipMO.observe(page, { childList: true });
      }
    }
    const tip = document.getElementById(TIP_ID);
    if (tip && !tip._efms) bindTip(tip);
  }

  function sidebarTick() {
    ensureToggle();
    ensurePanelObserver();
    ensureMergeObserver();
    ensureSmoothZoom();
    ensureTipObserver();
    if (!sidebarEnabled && location.pathname.includes('/interactive-map/')) hidePanelNow();
  }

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
    lastActionOnMarker = t instanceof Element && !!t.closest('div.pointer-events-auto');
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
  const FLOOR_BTN_SEL = `${TOOLBAR_SEL} button[aria-label="Map Layers"]`;
  const FADE_IDS = ['poi-markers-overlay', 'map-v2-floor-layer', 'zone-labels-layer'];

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

  const floorPanel = () => document.querySelector(FLOOR_PANEL_SEL);
  const floorRows = (panel) => [...panel.querySelectorAll('div.overflow-y-auto > div > button[aria-pressed]')];

  // reads the open panel; returns true if it held a floor list
  function readFloorPanel() {
    const panel = floorPanel();
    if (!panel) return false;
    const rows = floorRows(panel);
    if (rows.length < 2) return false;
    const list = rows.map((b) => {
      const sp = b.querySelectorAll(':scope > span');
      const nameEl = sp[1];
      return {
        short: (sp[0] && sp[0].textContent.trim()) || '',
        name: (nameEl && nameEl.childNodes[0] && nameEl.childNodes[0].textContent.trim()) || '',
        sub: (nameEl && nameEl.querySelector('small') && nameEl.querySelector('small').textContent.trim()) || '',
        count: (sp[2] && sp[2].textContent.trim()) || '',
        on: b.getAttribute('aria-pressed') === 'true',
      };
    });
    list.reverse(); // the site lists the highest floor first
    const act = list.findIndex((f) => f.on);
    const next = list.map(({ short, name, sub, count }) => ({ short, name, sub, count }));
    const changed = JSON.stringify(next.map((f) => f.short + f.name)) !== JSON.stringify(floors.map((f) => f.short + f.name));
    floors = next;
    floorActive = act;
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
        const btn = document.querySelector(FLOOR_BTN_SEL);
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
          const btn = document.querySelector(FLOOR_BTN_SEL);
          if (floorPanel() && btn) btn.click();
          for (let i = 0; i < 60 && floorPanel(); i++) await sleep(16);
          html.classList.remove('efms-floor-hold');
        }
      }
    };
    floorLock = floorLock.then(job, job);
    return floorLock;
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
      if (rows[at].getAttribute('aria-pressed') !== 'true') {
        dimNow(); // the old floor is cut away at once; only the new one fades in
        rows[at].click();
      }
      for (let i = 0; i < 90; i++) {
        await sleep(16);
        const p = floorPanel();
        if (!p) break;
        const r = floorRows(p)[at];
        if (r && r.getAttribute('aria-pressed') === 'true') break;
      }
      await sleep(40); // let the site draw the new floor
      fadeIn();
      readFloorPanel();
      return true;
    });
  }

  // Map layers are dimmed with no transition (instantly), then released with a short one.
  let fadeTimer = 0;
  const fadeTargets = () => FADE_IDS.map((id) => document.getElementById(id)).concat([sz.tilesEl && sz.tilesEl.ownerSVGElement]).filter(Boolean);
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
      return;
    }
    if (floorProbed !== location.pathname && !floorBusy) {
      floorProbed = location.pathname;
      probeFloors(); // learn the floors and which one is active
    }
    if (floorPanel()) readFloorPanel();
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

  function readView() {
    const el = sz.tilesEl;
    if (!el || !el.isConnected || !el.ownerSVGElement) return null;
    const v = (sz.tiles && sz.tiles.t) || parseTilesEl(el);
    const rect = el.ownerSVGElement.getBoundingClientRect();
    if (!finite(v) || !rect.width || !rect.height) return null;
    return { x: v.x, y: v.y, s: v.s, rect, svg: el.ownerSVGElement };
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

  async function restoreCamera(target) {
    camRestoring = true;
    snapSmooth();
    try {
      // 1) zoom: learn how strongly the site reacts to the wheel and close the gap
      let v = readView();
      let dy = 100;
      const state = { way: 0 };
      const startScale = v && v.s;
      for (let i = 0; i < 40 && v && !camTouched; i++) {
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
      await panUntil((w) => ({ x: w.rect.left + w.x + target.cx * w.s, y: w.rect.top + w.y + target.cy * w.s }), () => camTouched);
    } catch (err) {
      console.warn(LOG, 'camera restore failed', err);
    } finally {
      camRestoring = false;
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
      camPath = path;
      camSaved = loadCamera(path);
      camTouched = false;
      camSince = camStableAt = now;
      camLast = '';
    }
    if (camRestoring) return;
    if (camSaved && !camTouched) {
      const sig = viewSig();
      if (sig !== camLast) {
        camLast = sig;
        camStableAt = now;
      } else if (sig && now - camStableAt > 900) {
        const target = camSaved;
        camSaved = null;
        restoreCamera(target);
      } else if (now - camSince > 20000) {
        camSaved = null;
      }
      return;
    }
    saveCamera();
  }

  function noteCameraAction(e) {
    if (e.isTrusted) camTouched = true;
  }
  for (const type of ['pointerdown', 'wheel', 'keydown']) {
    window.addEventListener(type, noteCameraAction, { capture: true, passive: true });
  }
  window.addEventListener('pagehide', saveCamera);
  setInterval(cameraTick, 300);

  /* ------------------------------------------------------------------ */
  /* Area selection: hold Ctrl and drag a rectangle over the map         */
  /* ------------------------------------------------------------------ */

  const MAP_SEL = '#map-canvas-wrapper, #poi-markers-overlay, #map-v2-floor-layer';
  const DRAG_MIN = 6; // px: shorter movements count as a click
  let area = null; // { id, x, y, target, box }

  function endArea() {
    if (area && area.box) area.box.remove();
    area = null;
    clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => (swallowLeft = false), 300);
  }

  function selectInRect(x1, y1, x2, y2) {
    for (const m of markers()) {
      if (m.wrap.classList.contains('opacity-25')) continue; // dimmed: another layer
      // a merged marker is where its cluster is drawn
      const shown = m.wrap.hasAttribute(MERGED_ATTR) ? m.wrap._efmsGroup : m.wrap;
      const btn = shown && shown.firstElementChild;
      if (!btn) continue;
      const r = btn.getBoundingClientRect();
      if (!r.width) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2) selected.add(m.key);
    }
    paint();
    updateHud();
  }

  // Ctrl+click without dragging: toggle the marker, or all markers of a merged cluster
  function clickSelect(target) {
    const m = markerFrom(target);
    if (m) return toggleSelect(m);
    const group = target.closest(`.${MERGED_CLASS}`);
    if (!group) return;
    const members = memberMarkers(group);
    const all = members.every((it) => selected.has(it.key));
    for (const it of members) {
      if (all) selected.delete(it.key);
      else selected.add(it.key);
    }
    paint();
    updateHud();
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
        clickSelect(a.target);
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

      const m = markerFrom(e.target);

      // Ctrl + LMB on the map: click or area selection, hidden from the site
      if (
        e.button === 0 &&
        (e.ctrlKey || e.metaKey) &&
        location.pathname.includes('/interactive-map/') &&
        e.target instanceof Element &&
        (m || e.target.closest(MAP_SEL))
      ) {
        stop(e);
        e.preventDefault();
        swallowLeft = true;
        clearTimeout(swallowTimer);
        area = { id: e.pointerId, x: e.clientX, y: e.clientY, target: e.target, box: null };
        return;
      }

      if (!m) return;

      // Plain click while the side panel is off: the site still gets the click
      // (layer switch, camera, outline); only its details panel is hidden.
      if (e.button === 0 && !sidebarEnabled) watchPanel();

      // RMB on a selected marker: stop the site from marking just this one
      if (e.button === 2 && selected.has(m.key)) stop(e);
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
          const m = markerFrom(e.target);
          if (m && selected.has(m.key)) stop(e);
        }
      },
      true
    );
  }

  window.addEventListener(
    'contextmenu',
    (e) => {
      if (!e.isTrusted) return;
      const m = markerFrom(e.target);
      const group = e.target instanceof Element && e.target.closest(`.${MERGED_CLASS}[${SEL_ATTR}]`);
      if (group || (m && selected.has(m.key))) {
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
