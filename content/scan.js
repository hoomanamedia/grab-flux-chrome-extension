// Content script : complète la détection réseau en lisant le DOM
// (<video>/<audio>/<source>, balises Open Graph, données structurées JSON-LD VideoObject).
(() => {
  if (window.__grabfluxScan) return;
  window.__grabfluxScan = true;

  const sent = new Set();

  function collect() {
    const found = [];
    const push = (raw, hint) => {
      if (!raw) return;
      let url;
      try { url = new URL(raw, location.href).href; } catch { return; }
      if (!/^https?:/i.test(url) || sent.has(url)) return;
      sent.add(url);
      found.push({ url, hint });
    };

    document.querySelectorAll('video, audio').forEach((el) => {
      const hint = el.tagName === 'AUDIO' ? 'audio' : 'video';
      push(el.currentSrc || el.getAttribute('src'), hint);
      el.querySelectorAll('source[src]').forEach((s) => push(s.getAttribute('src'), hint));
    });

    document
      .querySelectorAll('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[name="twitter:player:stream"]')
      .forEach((m) => push(m.getAttribute('content'), 'meta'));

    document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
      try {
        const walk = (o) => {
          if (!o || typeof o !== 'object') return;
          if (Array.isArray(o)) { o.forEach(walk); return; }
          const type = [].concat(o['@type'] || []).join(' ');
          if (/VideoObject/.test(type) && typeof o.contentUrl === 'string') push(o.contentUrl, 'meta');
          Object.values(o).forEach(walk);
        };
        walk(JSON.parse(s.textContent));
      } catch { /* JSON-LD invalide */ }
    });

    if (found.length) {
      chrome.runtime.sendMessage({ type: 'media:dom', items: found }).catch(() => {});
    }
  }

  collect();
  let timer = null;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(collect, 700); };
  new MutationObserver(schedule).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src'],
  });
  document.addEventListener('loadedmetadata', schedule, true);
  document.addEventListener('play', schedule, true);
})();
