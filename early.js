// Runs at document_start (before the page renders):
// - if the filter panel was left collapsed, hide it until content.js has collapsed it, so it
//   does not flash open;
// - if a camera position is saved for this map, hide the map until content.js has brought the
//   camera back, so the map is not seen jumping around after a reload.
(() => {
  try {
    if (!location.pathname.includes('/interactive-map/')) return;
    const html = document.documentElement;
    if (localStorage.getItem('efms:dock-collapsed') === '1') {
      html.classList.add('efms-dock-hold');
      // failsafe: never leave the panel hidden
      setTimeout(() => html.classList.remove('efms-dock-hold'), 6000);
    }
    if (localStorage.getItem('efms:camera:' + location.pathname)) {
      html.classList.add('efms-cam-hold');
      // failsafe: content.js lets go of it as soon as the camera is back
      setTimeout(() => {
        if (html.classList.contains('efms-cam-hold')) {
          html.classList.add('efms-cam-reveal');
          html.classList.remove('efms-cam-hold');
          setTimeout(() => html.classList.remove('efms-cam-reveal'), 400);
        }
      }, 8000);
    }
  } catch (_) {
    /* storage unavailable */
  }
})();
