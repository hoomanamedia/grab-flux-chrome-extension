// Parseur HLS (RFC 8216) : playlists maîtres et playlists de médias.
// Le chiffrement AES-128 standard (clé servie en clair par le serveur) est pris en charge ;
// SAMPLE-AES et les DRM (FairPlay, Widevine, PlayReady) sont signalés comme protégés.
import { extOf } from './util.js';

export function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const abs = (u, base) => new URL(u, base).href;
const tagValue = (line) => line.slice(line.indexOf(':') + 1);

function isProtectedKey(attrs) {
  const method = (attrs.METHOD || 'NONE').toUpperCase();
  if (method === 'NONE') return false;
  if (method !== 'AES-128') return true; // SAMPLE-AES, SAMPLE-AES-CTR, ISO-23001-7…
  const fmt = (attrs.KEYFORMAT || 'identity').toLowerCase();
  return fmt !== 'identity';
}

export function parseM3U8(text, baseUrl) {
  if (!/^﻿?\s*#EXTM3U/.test(text)) throw new Error('Ce fichier n’est pas une playlist HLS valide.');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))
    ? parseMaster(lines, baseUrl)
    : parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const media = [];
  let isProtected = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(tagValue(line));
      let uri = '';
      while (++i < lines.length) {
        if (!lines[i].startsWith('#')) { uri = lines[i]; break; }
      }
      if (!uri) continue;
      const [w, h] = (a.RESOLUTION || '').split('x').map(Number);
      variants.push({
        url: abs(uri, baseUrl),
        bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0,
        peakBandwidth: Number(a.BANDWIDTH) || 0,
        width: w || 0,
        height: h || 0,
        codecs: a.CODECS || '',
        fps: Number(a['FRAME-RATE']) || 0,
        hdr: /PQ|HLG/i.test(a['VIDEO-RANGE'] || ''),
        audioGroup: a.AUDIO || '',
      });
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(tagValue(line));
      media.push({
        type: (a.TYPE || '').toUpperCase(),
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || '',
        language: a.LANGUAGE || '',
        isDefault: (a.DEFAULT || '').toUpperCase() === 'YES',
        channels: a.CHANNELS || '',
        url: a.URI ? abs(a.URI, baseUrl) : '',
      });
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      if (isProtectedKey(parseAttrs(tagValue(line)))) isProtected = true;
    }
  }

  // Dédoublonne les variantes qui pointent vers la même playlist.
  const seen = new Set();
  const unique = variants.filter((v) => !seen.has(v.url) && seen.add(v.url));
  return {
    type: 'master',
    variants: unique,
    audios: media.filter((m) => m.type === 'AUDIO'),
    subtitles: media.filter((m) => m.type === 'SUBTITLES' && m.url),
    protected: isProtected,
  };
}

function parseByteRange(value, prevEnd) {
  const [len, off] = value.split('@').map(Number);
  const start = Number.isFinite(off) ? off : prevEnd;
  return { start, end: start + len - 1 };
}

function parseMedia(lines, baseUrl) {
  const segments = [];
  let seq = 0;
  let key = null;
  let map = null;
  let duration = 0;
  let pendingDuration = 0;
  let pendingRange = null;
  let lastRangeEnd = new Map(); // url -> fin de la dernière plage, pour les BYTERANGE sans offset
  let endList = false;
  let isProtected = false;
  let targetDuration = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = Number(tagValue(line)) || 0;
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = Number(tagValue(line)) || 0;
    else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(tagValue(line));
      if (isProtectedKey(a)) { isProtected = true; key = null; }
      else if ((a.METHOD || '').toUpperCase() === 'AES-128') {
        key = { method: 'AES-128', uri: abs(a.URI, baseUrl), iv: a.IV || '' };
      } else key = null;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(tagValue(line));
      const url = abs(a.URI, baseUrl);
      const range = a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null;
      // Une section d'initialisation chiffrée doit porter un IV explicite (RFC 8216 §4.3.2.5).
      map = { url, range, key: key && key.iv ? { ...key } : null, id: `${url}|${range ? range.start : ''}` };
    } else if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(tagValue(line)) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = tagValue(line);
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
    } else if (!line.startsWith('#')) {
      const url = abs(line, baseUrl);
      let range = null;
      if (pendingRange) {
        range = parseByteRange(pendingRange, lastRangeEnd.get(url) ?? 0);
        lastRangeEnd.set(url, range.end + 1);
      }
      const mediaSeq = seq + segments.length;
      segments.push({
        url,
        range,
        duration: pendingDuration,
        key: key ? { ...key, seq: mediaSeq } : null,
        map,
      });
      duration += pendingDuration;
      pendingDuration = 0;
      pendingRange = null;
    }
  }

  const first = segments[0];
  const segExt = first ? extOf(first.url) : '';
  return {
    type: 'media',
    segments,
    duration,
    targetDuration,
    endList,
    live: !endList,
    protected: isProtected,
    fmp4: Boolean(first && first.map) || segExt === 'm4s' || segExt === 'mp4',
    segExt,
  };
}

// Liste ordonnée des morceaux à télécharger (sections d'init insérées à chaque changement).
export function hlsParts(mediaPlaylist) {
  const parts = [];
  let lastMap = null;
  for (const s of mediaPlaylist.segments) {
    if (s.map && s.map.id !== lastMap) {
      parts.push({ url: s.map.url, range: s.map.range, key: s.map.key, init: true });
      lastMap = s.map.id;
    }
    parts.push({ url: s.url, range: s.range, key: s.key, duration: s.duration });
  }
  return parts;
}

// Extension du fichier brut obtenu en concaténant les segments.
export function hlsRawExt(mediaPlaylist, role) {
  if (mediaPlaylist.fmp4) return role === 'audio' ? 'm4a' : 'mp4';
  const e = mediaPlaylist.segExt;
  if (['aac', 'mp3', 'ac3', 'ec3'].includes(e)) return e;
  return 'ts';
}
