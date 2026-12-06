// Service worker : écoute le trafic de chaque onglet, repère les médias et tient à jour le badge.
import { classify, mediaKey, skeletonOf, sizeFromHeaders, headerValue } from './lib/detect.js';
import { parseM3U8 } from './lib/hls.js';
import { ensureHeaders } from './lib/headers.js';
import { fetchText } from './lib/util.js';

const SELF_ORIGIN = `chrome-extension://${chrome.runtime.id}`;
const MAX_ITEMS_PER_TAB = 150;
const WATCHED_TYPES = ['media', 'xmlhttprequest', 'other', 'object'];

/** tabId -> Map<key, item> ; copie persistée dans storage.session (le SW peut être arrêté). */
const tabs = new Map();
const referers = new Map(); // requestId -> Referer envoyé par la page

let loaded = null;
function load() {
  loaded ??= chrome.storage.session.get(null).then((all) => {
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('tab:') && Array.isArray(v)) {
        tabs.set(Number(k.slice(4)), new Map(v.map((i) => [i.key, i])));
      }
    }
  });
  return loaded;
}

const dirty = new Set();
let flushTimer = null;
function persist(tabId) {
  dirty.add(tabId);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, 200);
}
async function flush() {
  const set = {};
  const remove = [];
  for (const id of dirty) {
    const m = tabs.get(id);
    if (m && m.size) set[`tab:${id}`] = [...m.values()];
    else remove.push(`tab:${id}`);
  }
  dirty.clear();
  if (Object.keys(set).length) await chrome.storage.session.set(set);
  if (remove.length) await chrome.storage.session.remove(remove);
}

function visibleItems(map) {
  return [...(map?.values() || [])].filter((i) => !i.hiddenBy && !i.segment);
}

async function updateBadge(tabId) {
  const n = visibleItems(tabs.get(tabId)).length;
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#E8265E' });
    await chrome.action.setBadgeTextColor?.({ tabId, color: '#FFFFFF' });
    await chrome.action.setBadgeText({ tabId, text: n ? String(n > 99 ? '99+' : n) : '' });
  } catch { /* onglet fermé */ }
}

async function resetTab(tabId) {
  await load();
  navTime.delete(tabId);
  if (!tabs.has(tabId)) return;
  tabs.delete(tabId);
  persist(tabId);
  updateBadge(tabId);
}

// Nouvelle page dans l'onglet : on oublie ce qui a été vu avant l'instant de la navigation.
// L'horodatage (et non l'ordre d'arrivée des événements) évite d'effacer les médias de la nouvelle page.
const navTime = new Map(); // tabId -> horodatage de la dernière navigation principale
async function pruneBefore(tabId, time) {
  await load();
  navTime.set(tabId, Math.max(navTime.get(tabId) || 0, time));
  const map = tabs.get(tabId);
  if (!map) return;
  for (const [k, i] of map) if ((i.lastSeen || 0) < time) map.delete(k);
  persist(tabId);
  updateBadge(tabId);
}

async function addItem(tabId, item) {
  await load();
  if (item.lastSeen < (navTime.get(tabId) || 0)) return; // requête de la page précédente, arrivée en retard
  let map = tabs.get(tabId);
  if (!map) { map = new Map(); tabs.set(tabId, map); }

  const existing = map.get(item.key);
  if (existing) {
    // Même média revu : on garde l'URL la plus récente (jetons frais) et les infos les plus complètes.
    existing.url = item.url;
    existing.size = Math.max(existing.size || 0, item.size || 0);
    existing.referer ||= item.referer;
    existing.mime ||= item.mime;
    existing.lastSeen = Math.max(existing.lastSeen || 0, item.lastSeen);
    persist(tabId);
    return;
  }
  if (map.size >= MAX_ITEMS_PER_TAB) return;
  map.set(item.key, item);

  // Une même forme d'URL vue 3 fois ou plus = série de segments, pas des vidéos distinctes.
  if (item.kind === 'video' || item.kind === 'audio') {
    const twins = [...map.values()].filter((i) => (i.kind === 'video' || i.kind === 'audio') && i.skeleton === item.skeleton && i.source === 'network');
    if (twins.length >= 3) twins.forEach((i) => { i.segment = true; });
  }

  // Une playlist de variante déjà référencée par une playlist maître est masquée.
  for (const other of map.values()) {
    if (other.children?.includes(item.key)) { item.hiddenBy = other.key; break; }
  }

  persist(tabId);
  updateBadge(tabId);
  if (item.kind === 'hls' && !item.hiddenBy) inspectHls(tabId, item);
}

// Lit la playlist HLS pour savoir si c'est une maître et masquer ses variantes dans la liste.
async function inspectHls(tabId, item) {
  try {
    await ensureHeaders(item.url, item.referer);
    const pl = parseM3U8(await fetchText(item.url), item.url);
    const map = tabs.get(tabId);
    if (!map || !map.has(item.key)) return;
    if (pl.type === 'master') {
      item.isMaster = true;
      item.children = [
        ...pl.variants.map((v) => mediaKey(v.url)),
        ...pl.audios.filter((a) => a.url).map((a) => mediaKey(a.url)),
        ...pl.subtitles.map((s) => mediaKey(s.url)),
      ];
      item.maxHeight = Math.max(0, ...pl.variants.map((v) => v.height));
      for (const other of map.values()) {
        if (other !== item && item.children.includes(other.key)) other.hiddenBy = item.key;
      }
    } else {
      item.isMaster = false;
      item.duration = pl.duration;
    }
    persist(tabId);
    updateBadge(tabId);
  } catch { /* l'analyse complète sera retentée depuis le popup */ }
}

// ——— Écoute réseau ———

chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.tabId < 0) return;
    const ref = d.requestHeaders?.find((h) => h.name.toLowerCase() === 'referer');
    if (ref) {
      referers.set(d.requestId, ref.value);
      if (referers.size > 3000) referers.delete(referers.keys().next().value);
    }
  },
  { urls: ['<all_urls>'], types: WATCHED_TYPES },
  ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    const referer = referers.get(d.requestId);
    referers.delete(d.requestId);
    if (d.tabId < 0) return;
    if (d.initiator && d.initiator.startsWith(SELF_ORIGIN)) return;
    if (d.statusCode >= 300) return;

    const mime = headerValue(d.responseHeaders, 'content-type');
    const size = sizeFromHeaders(d.responseHeaders);
    const kind = classify({ url: d.url, mime, size });
    if (!kind) return;

    addItem(d.tabId, {
      key: mediaKey(d.url),
      skeleton: skeletonOf(d.url),
      url: d.url,
      kind,
      mime: mime.split(';')[0],
      size,
      referer: referer || d.documentUrl || d.initiator || '',
      source: 'network',
      firstSeen: d.timeStamp,
      lastSeen: d.timeStamp,
    });
  },
  { urls: ['<all_urls>'], types: WATCHED_TYPES },
  ['responseHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0 || (d.statusCode >= 300 && d.statusCode < 400) || d.statusCode === 204) return;
    if (d.documentLifecycle === 'prerender') return;
    // Un lien de téléchargement ne remplace pas la page affichée.
    if (/attachment/i.test(headerValue(d.responseHeaders, 'content-disposition'))) return;
    pruneBefore(d.tabId, d.timeStamp);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
  ['responseHeaders'],
);

// ——— Cycle de vie des onglets ———

chrome.tabs.onRemoved.addListener((tabId) => resetTab(tabId));

// ——— Messages (content script, popup) ———

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'media:dom': {
        const tabId = sender.tab?.id;
        if (tabId == null) return;
        for (const it of msg.items || []) {
          const tagHint = it.hint === 'video' || it.hint === 'audio' ? it.hint : '';
          const kind = classify({ url: it.url, hint: tagHint });
          if (!kind) continue;
          await addItem(tabId, {
            key: mediaKey(it.url),
            skeleton: skeletonOf(it.url),
            url: it.url,
            kind,
            mime: '',
            size: 0,
            referer: sender.url || '',
            source: 'dom',
            firstSeen: Date.now(),
            lastSeen: Date.now(),
          });
        }
        return;
      }
      case 'media:list': {
        await load();
        const items = visibleItems(tabs.get(msg.tabId)).sort((a, b) => a.firstSeen - b.firstSeen);
        sendResponse({ items });
        return;
      }
      case 'media:clear': {
        await resetTab(msg.tabId);
        sendResponse({ ok: true });
        return;
      }
      default:
    }
  })();
  return true;
});

// ——— Menu contextuel sur les éléments <video>/<audio> ———

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'grabflux-media',
    title: 'Télécharger avec GrabFlux',
    contexts: ['video', 'audio'],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'grabflux-media' || !tab?.id) return;
  if (info.srcUrl && /^https?:/i.test(info.srcUrl)) {
    const kind = classify({ url: info.srcUrl, hint: info.mediaType === 'audio' ? 'audio' : 'video' });
    if (kind) {
      await addItem(tab.id, {
        key: mediaKey(info.srcUrl),
        skeleton: skeletonOf(info.srcUrl),
        url: info.srcUrl,
        kind,
        mime: '',
        size: 0,
        referer: info.frameUrl || info.pageUrl || '',
        source: 'dom',
        firstSeen: Date.now(),
        lastSeen: Date.now(),
      });
    }
  }
  // Les sources blob: (MSE) sont couvertes par les manifestes capturés sur le réseau.
  try { await chrome.action.openPopup(); } catch { /* indisponible : l'utilisateur clique sur l'icône */ }
});
