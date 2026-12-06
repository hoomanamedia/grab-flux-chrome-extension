// Beaucoup de CDN vérifient Referer/Origin. Les requêtes de l'extension partent sans ces en-têtes :
// une règle declarativeNetRequest de session les réécrit, uniquement pour les requêtes initiées
// par l'extension elle-même vers l'hôte du média.

const applied = new Map(); // hôte -> referer déjà appliqué dans ce contexte

function ruleIdFor(host) {
  let h = 2166136261;
  for (let i = 0; i < host.length; i++) {
    h ^= host.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (Math.abs(h) % 1_000_000_000) + 1;
}

export async function ensureHeaders(mediaUrl, referer) {
  if (!referer || !/^https?:/i.test(referer)) return;
  let host, origin;
  try {
    host = new URL(mediaUrl).hostname;
    origin = new URL(referer).origin;
  } catch { return; }
  if (applied.get(host) === referer) return;

  const id = ruleIdFor(host);
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{
      id,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'referer', operation: 'set', value: referer },
          { header: 'origin', operation: 'set', value: origin },
        ],
      },
      condition: {
        requestDomains: [host],
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ['xmlhttprequest', 'media', 'other'],
      },
    }],
  });
  applied.set(host, referer);
}

// Applique la règle pour toutes les URL d'un job (manifeste, segments sur d'autres CDN, clés…).
export async function ensureHeadersForAll(urls, referer) {
  const hosts = new Map();
  for (const u of urls) {
    try { hosts.set(new URL(u).hostname, u); } catch { /* ignore */ }
  }
  await Promise.all([...hosts.values()].map((u) => ensureHeaders(u, referer)));
}
