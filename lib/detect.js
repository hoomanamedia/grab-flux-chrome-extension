// Classement des requêtes réseau : manifeste HLS, manifeste DASH, fichier vidéo/audio direct, ou bruit.
import { extOf } from './util.js';

const HLS_MIME = /^(application|audio)\/(x-)?(vnd\.apple\.)?mpegurl/i;
const DASH_MIME = /^application\/dash\+xml/i;
const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'flv', 'ogv', '3gp', 'avi', 'wmv', 'f4v']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba']);
// Morceaux de flux adaptatifs : jamais listés seuls.
const SEGMENT_EXT = new Set(['ts', 'm4s', 'm4f', 'cmfv', 'cmfa', 'aac', 'ac3', 'ec3', 'vtt', 'webvtt', 'srt', 'key', 'm4i', 'mp2t']);
const SEGMENT_MIME = /^(video\/mp2t|video\/iso\.segment|audio\/iso\.segment|audio\/aac|audio\/x-aac|text\/vtt)/i;
const SEGMENT_PATH = /(^|[\/_.-])(seg|segment|chunk|frag|fragment)[-_]?\d+|(^|\/)init[-_.]?\d*\.(mp4|m4s|m4a)$/i;

const MIN_DIRECT_VIDEO = 300 * 1024;
const MIN_DIRECT_AUDIO = 150 * 1024;

// Plateformes dont les flux ne sont pas exploitables (SABR, signatures, DRM).
export const UNSUPPORTED_HOSTS = /(^|\.)(youtube\.com|youtu\.be|googlevideo\.com|youtube-nocookie\.com)$/i;

export function classify({ url, mime = '', size = 0, hint = '' }) {
  if (!/^https?:/i.test(url)) return null;
  let host = '';
  try { host = new URL(url).hostname; } catch { return null; }
  if (UNSUPPORTED_HOSTS.test(host)) return null;

  mime = (mime || '').split(';')[0].trim().toLowerCase();
  const ext = extOf(url);

  if (ext === 'm3u8' || HLS_MIME.test(mime)) return 'hls';
  if (ext === 'mpd' || DASH_MIME.test(mime)) return 'dash';
  if (SEGMENT_EXT.has(ext) || SEGMENT_MIME.test(mime)) return null;

  const isVideo = mime.startsWith('video/') || VIDEO_EXT.has(ext) || hint === 'video';
  const isAudio = !isVideo && (mime.startsWith('audio/') || AUDIO_EXT.has(ext) || hint === 'audio');
  if (!isVideo && !isAudio) return null;

  // Un élément <video> pointe rarement vers un segment ; la heuristique de chemin ne vaut que pour le réseau.
  if (!hint && SEGMENT_PATH.test(new URL(url).pathname)) return null;
  if (size && size < (isVideo ? MIN_DIRECT_VIDEO : MIN_DIRECT_AUDIO)) return null;
  return isVideo ? 'video' : 'audio';
}

// Paramètres qui changent d'une requête à l'autre sans changer le média.
const VOLATILE_PARAMS = /^(range|bytestart|byteend|rn|rbuf|_|t|ts|cb|cachebust|token|sig|signature|expires?|exp|hdnts|hdnea|policy|key-pair-id|st|e|hash|auth|acl|x-amz-[a-z-]+|x-goog-[a-z-]+)$/i;

export function mediaKey(url) {
  try {
    const u = new URL(url);
    const keep = [];
    for (const [k, v] of u.searchParams) {
      if (VOLATILE_PARAMS.test(k) || v.length > 40) continue;
      keep.push(`${k}=${v}`);
    }
    keep.sort();
    return `${u.origin}${u.pathname}${keep.length ? '?' + keep.join('&') : ''}`;
  } catch { return url; }
}

// Squelette d'URL (chiffres neutralisés) : sert à repérer les séries de segments.
export function skeletonOf(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.replace(/\d+/g, '#')}`;
  } catch { return url; }
}

export function sizeFromHeaders(headers = []) {
  const get = (n) => headers.find((h) => h.name.toLowerCase() === n)?.value;
  const cr = get('content-range');
  if (cr) {
    const m = cr.match(/\/(\d+)\s*$/);
    if (m) return Number(m[1]);
  }
  const cl = get('content-length');
  return cl ? Number(cl) : 0;
}

export function headerValue(headers = [], name) {
  return headers.find((h) => h.name.toLowerCase() === name)?.value || '';
}
