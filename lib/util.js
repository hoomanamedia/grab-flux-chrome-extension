// Utilitaires partagés (popup, gestionnaire, service worker).

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

export function extOf(url) {
  try {
    const m = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
    return m ? m[1].toLowerCase() : '';
  } catch { return ''; }
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  const digits = n >= 100 || i === 0 ? 0 : 1;
  return `${n.toLocaleString('fr-FR', { maximumFractionDigits: digits, minimumFractionDigits: 0 })} ${units[i]}`;
}

export function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1e6) return `${(bps / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mb/s`;
  return `${Math.round(bps / 1e3)} kb/s`;
}

export function sanitizeFilename(name, fallback = 'video') {
  let s = String(name || '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!s) s = fallback;
  return s.slice(0, 120).trim();
}

// Libellé lisible d'un codec RFC 6381 (« avc1.640028 » → « H.264 »).
export function codecLabel(codecs = '') {
  const c = codecs.toLowerCase();
  const v = /avc1|avc3/.test(c) ? 'H.264'
    : /hvc1|hev1/.test(c) ? 'HEVC'
    : /av01/.test(c) ? 'AV1'
    : /vp09|vp9/.test(c) ? 'VP9'
    : /vp8/.test(c) ? 'VP8' : '';
  return v;
}

export function audioCodecLabel(codecs = '') {
  const c = codecs.toLowerCase();
  return /mp4a/.test(c) ? 'AAC'
    : /opus/.test(c) ? 'Opus'
    : /ec-3|eac3/.test(c) ? 'E-AC-3'
    : /ac-3|ac3/.test(c) ? 'AC-3'
    : /vorbis/.test(c) ? 'Vorbis'
    : /flac/.test(c) ? 'FLAC'
    : /mp3|mp4a\.40\.34/.test(c) ? 'MP3' : '';
}

export function hasVideoCodec(codecs = '') {
  return /avc|hvc|hev|av01|vp0?[89]|theora/i.test(codecs);
}

export function resolutionLabel(height, fps) {
  if (!height) return '';
  const tag = height >= 2160 ? ' 4K' : height >= 1440 ? ' 2K' : '';
  const f = fps && fps > 31 ? Math.round(fps) : '';
  return `${height}p${f}${tag}`;
}

const LANG = new Intl.DisplayNames(['fr'], { type: 'language' });
export function languageLabel(code) {
  if (!code || code === 'und') return '';
  try {
    const n = LANG.of(code);
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : code;
  } catch { return code; }
}

export async function fetchText(url, { signal } = {}) {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${hostOf(url)}`);
  return res.text();
}
