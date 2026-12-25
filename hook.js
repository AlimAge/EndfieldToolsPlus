// Runs in the PAGE's world at document_start (see manifest "world": "MAIN").
// The site loads a marker's comments when you hover it. This forwards a copy of
// those responses (public comment data) to the extension's content script, which
// uses the text of the top comment in the hover card. Nothing is sent anywhere else.
(() => {
  if (window.__efmsHook) return;
  window.__efmsHook = true;
  const RE = /\/api\/cache\/v1\/comments/;
  const send = (url, text) => {
    try {
      window.postMessage({ __efms: 'comments', url: String(url).slice(0, 300), body: text }, location.origin);
    } catch (_) {
      /* ignore */
    }
  };

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      const p = nativeFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || String(input);
        if (RE.test(url)) {
          p.then((r) => {
            if (r && r.ok) r.clone().text().then((t) => send(url, t)).catch(() => {});
          }).catch(() => {});
        }
      } catch (_) {
        /* never break the site's request */
      }
      return p;
    };
  }

  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__efmsUrl = url;
    return xhrOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (RE.test(String(this.__efmsUrl))) {
      this.addEventListener('load', () => {
        try {
          if (this.status >= 200 && this.status < 300) send(this.__efmsUrl, this.responseText);
        } catch (_) {
          /* ignore */
        }
      });
    }
    return xhrSend.apply(this, arguments);
  };
})();
