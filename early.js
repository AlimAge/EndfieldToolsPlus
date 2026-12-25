// Runs at document_start (before the page renders): if the filter panel was left
// collapsed, hide it until content.js has collapsed it, so it does not flash open.
(() => {
  try {
    if (localStorage.getItem('efms:dock-collapsed') === '1' && location.pathname.includes('/interactive-map/')) {
      document.documentElement.classList.add('efms-dock-hold');
      // failsafe: never leave the panel hidden
      setTimeout(() => document.documentElement.classList.remove('efms-dock-hold'), 6000);
    }
  } catch (_) {
    /* storage unavailable */
  }
})();
