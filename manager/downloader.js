// Téléchargement robuste : requêtes parallèles, reprises avec backoff, plages d'octets,
// déchiffrement AES-128 (HLS), écriture ordonnée vers un fichier temporaire.

export class HttpError extends Error {
  constructor(status, url) {
    super(status === 403 ? 'Accès refusé par le serveur (403) — le lien a peut-être expiré, relancez la lecture puis réessayez.'
      : status === 404 ? 'Fichier introuvable sur le serveur (404).'
      : `Erreur HTTP ${status}`);
    this.status = status;
    this.url = url;
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

async function readBody(res, onBytes) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    onBytes?.(value.byteLength);
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

const FATAL = new Set([400, 401, 403, 404, 410, 451]);

export async function fetchBytes(url, { range, signal, onBytes, retries = 5 } = {}) {
  let attempt = 0;
  for (;;) {
    let counted = 0;
    try {
      const headers = {};
      if (range) headers.Range = `bytes=${range.start}-${range.end ?? ''}`;
      const res = await fetch(url, { headers, signal, credentials: 'include', cache: 'no-store' });
      if (!res.ok) throw new HttpError(res.status, url);
      let data = await readBody(res, (n) => { counted += n; onBytes?.(n); });
      if (range && res.status === 200) {
        // Le serveur a ignoré l'en-tête Range : on découpe nous-mêmes.
        data = data.subarray(range.start, range.end != null ? range.end + 1 : undefined);
      }
      return data;
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      if (counted) onBytes?.(-counted);
      if ((e instanceof HttpError && FATAL.has(e.status)) || ++attempt > retries) throw e;
      await sleep(Math.min(10000, 500 * 2 ** attempt), signal);
    }
  }
}

// ——— AES-128 (HLS) ———

function hexToBytes(hex) {
  const clean = hex.replace(/^0x/i, '').padStart(32, '0');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

function ivFromSequence(seq) {
  const iv = new Uint8Array(16);
  const dv = new DataView(iv.buffer);
  dv.setUint32(8, Math.floor(seq / 2 ** 32));
  dv.setUint32(12, seq >>> 0);
  return iv;
}

export class Decryptor {
  constructor(signal) {
    this.signal = signal;
    this.keys = new Map();
  }

  key(uri) {
    if (!this.keys.has(uri)) {
      const p = fetchBytes(uri, { signal: this.signal })
        .then((raw) => {
          if (raw.byteLength !== 16) throw new Error('Clé AES-128 invalide.');
          return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
        });
      p.catch(() => this.keys.delete(uri));
      this.keys.set(uri, p);
    }
    return this.keys.get(uri);
  }

  async decrypt(data, info) {
    const key = await this.key(info.uri);
    const iv = info.iv ? hexToBytes(info.iv) : ivFromSequence(info.seq || 0);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data));
  }
}

// ——— Plan pour un fichier direct ———

const MIME_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
  'video/x-flv': 'flv', 'video/ogg': 'ogv', 'video/3gpp': '3gp', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/ogg': 'ogg', 'audio/webm': 'weba', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac',
};

export async function planDirect(url, signal) {
  const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', cache: 'no-store', signal });
  if (!res.ok) throw new HttpError(res.status, url);
  const mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const cr = res.headers.get('content-range') || '';
  try { await res.body?.cancel(); } catch { /* ignore */ }
  const extFromMime = MIME_EXT[mime] || '';
  const total = Number(cr.split('/')[1]);
  if (res.status === 206 && total > 0) {
    // Plages en parallèle : bien plus rapide qu'un flux unique sur la plupart des CDN.
    const chunk = total > 512 * 1024 * 1024 ? 16 * 1024 * 1024 : total > 64 * 1024 * 1024 ? 8 * 1024 * 1024 : 4 * 1024 * 1024;
    const parts = [];
    for (let start = 0; start < total; start += chunk) {
      parts.push({ url, range: { start, end: Math.min(total, start + chunk) - 1 } });
    }
    return { parts, size: total, mimeExt: extFromMime };
  }
  return { stream: true, size: Number(res.headers.get('content-length')) || 0, mimeExt: extFromMime };
}

export async function streamToSink(url, sink, { signal, onBytes }) {
  const res = await fetch(url, { credentials: 'include', signal });
  if (!res.ok) throw new HttpError(res.status, url);
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await sink.write(value);
    onBytes?.(value.byteLength);
  }
}

/**
 * Télécharge `parts` en parallèle et les écrit dans l'ordre dans `sink`.
 * La fenêtre d'avance borne la mémoire utilisée par les morceaux en attente d'écriture.
 */
export async function downloadParts(parts, sink, { concurrency = 6, signal, onBytes, onPart, decryptor }) {
  const results = new Map();
  const windowSize = Math.max(concurrency * 3, 8);
  let next = 0;
  let written = 0;
  let failed = null;
  let waiters = [];
  let writing = Promise.resolve();

  const wakeAll = () => { const w = waiters; waiters = []; w.forEach((fn) => fn()); };

  const flush = async () => {
    while (results.has(written)) {
      const data = results.get(written);
      results.delete(written);
      await sink.write(data);
      written++;
      onPart?.(written, parts.length);
    }
    wakeAll();
  };

  const worker = async () => {
    while (!failed && next < parts.length) {
      if (next - written >= windowSize) {
        await new Promise((r) => waiters.push(r));
        continue;
      }
      const i = next++;
      const p = parts[i];
      let data = await fetchBytes(p.url, { range: p.range, signal, onBytes });
      if (p.key) data = await decryptor.decrypt(data, p.key);
      results.set(i, data);
      writing = writing.then(flush);
      await writing;
    }
  };

  const n = Math.max(1, Math.min(concurrency, parts.length));
  await Promise.all(Array.from({ length: n }, () => worker().catch((e) => {
    failed ||= e;
    wakeAll();
  })));
  if (failed) throw failed;
  await writing;
}
