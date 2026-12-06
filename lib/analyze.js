// Transforme un média détecté en « modèle » affichable : qualités vidéo, pistes audio, formats possibles.
// S'exécute dans une page d'extension (DOMParser et <video> nécessaires).
import { parseM3U8 } from './hls.js';
import { parseMpd } from './dash.js';
import { ensureHeaders } from './headers.js';
import { FORMATS, VIDEO_FORMATS, AUDIO_FORMATS } from './formats.js';
import {
  extOf, fetchText, formatBitrate, formatBytes, codecLabel, audioCodecLabel,
  hasVideoCodec, resolutionLabel, languageLabel,
} from './util.js';

const channelsLabel = (c) => {
  const n = parseInt(c, 10);
  if (!n) return '';
  return n === 1 ? 'mono' : n === 2 ? 'stéréo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} canaux`;
};

export async function analyzeItem(item, pageUrl) {
  const referer = item.referer || pageUrl || '';
  await ensureHeaders(item.url, referer);
  if (item.kind === 'hls') return analyzeHls(item, referer);
  if (item.kind === 'dash') return analyzeDash(item, referer);
  return analyzeDirect(item);
}

async function analyzeHls(item, referer) {
  const pl = parseM3U8(await fetchText(item.url), item.url);
  const model = { kind: 'hls', typeLabel: 'HLS', videos: [], audios: [], duration: 0, protected: false, live: false };

  if (pl.type === 'media') {
    model.duration = pl.duration;
    model.protected = pl.protected;
    model.live = pl.live;
    const audioOnly = ['aac', 'mp3', 'ac3', 'ec3'].includes(pl.segExt);
    const entry = { id: item.url, label: 'Flux unique', detail: '', height: 0, sizeEst: 0, src: { type: 'hls', url: item.url } };
    if (audioOnly) model.audios.push({ ...entry, label: 'Piste audio' });
    else model.videos.push(entry);
    return finish(model);
  }

  const isVideo = (v) => v.height > 0 || hasVideoCodec(v.codecs) || !v.codecs;
  const vv = pl.variants.filter(isVideo).sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  const av = pl.variants.filter((v) => !isVideo(v)).sort((a, b) => b.bandwidth - a.bandwidth);
  const probe = vv[0] || av[0];
  if (!probe) throw new Error('Playlist HLS vide.');

  // La playlist de la meilleure variante donne la durée et révèle un éventuel DRM.
  await ensureHeaders(probe.url, referer);
  const media = parseM3U8(await fetchText(probe.url), probe.url);
  model.duration = media.duration;
  model.protected = pl.protected || media.protected;
  model.live = media.live;

  model.videos = vv.map((v) => ({
    id: v.url,
    height: v.height,
    label: resolutionLabel(v.height, v.fps) || formatBitrate(v.bandwidth) || 'Variante',
    detail: [codecLabel(v.codecs), v.hdr ? 'HDR' : '', formatBitrate(v.bandwidth)].filter(Boolean).join(' · '),
    sizeEst: model.duration ? (v.bandwidth * model.duration) / 8 : 0,
    group: v.audioGroup,
    src: { type: 'hls', url: v.url },
  }));

  const seen = new Set();
  const renditions = pl.audios.filter((a) => a.url && !seen.has(a.url) && seen.add(a.url));
  // Le nom n'est affiché que s'il départage plusieurs pistes d'une même langue (ex. audiodescription).
  const perLang = renditions.reduce((m, a) => m.set(a.language, (m.get(a.language) || 0) + 1), new Map());
  model.audios = renditions
    .map((a) => ({
      id: a.url,
      group: a.groupId,
      isDefault: a.isDefault,
      label: [
        languageLabel(a.language) || a.name || 'Audio',
        languageLabel(a.language) && perLang.get(a.language) > 1 ? a.name : '',
        channelsLabel(a.channels),
      ].filter(Boolean).join(' · '),
      sizeEst: 0,
      src: { type: 'hls', url: a.url },
    }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));

  if (!model.audios.length && av.length && !vv.length) {
    model.audios = av.map((v) => ({
      id: v.url, group: '', label: [audioCodecLabel(v.codecs) || 'Audio', formatBitrate(v.bandwidth)].filter(Boolean).join(' · '),
      sizeEst: model.duration ? (v.bandwidth * model.duration) / 8 : 0, src: { type: 'hls', url: v.url },
    }));
  }
  return finish(model);
}

async function analyzeDash(item, referer) {
  const m = parseMpd(await fetchText(item.url), item.url);
  const model = { kind: 'dash', typeLabel: 'DASH', videos: [], audios: [], duration: m.duration, protected: m.protected, live: m.live, multiPeriod: m.multiPeriod };
  const firstParts = [...m.videos, ...m.audios].map((r) => r.parts[0]?.url).filter(Boolean);
  await Promise.all([...new Set(firstParts.map((u) => new URL(u).hostname))].map((h) => {
    const u = firstParts.find((x) => new URL(x).hostname === h);
    return ensureHeaders(u, referer);
  }));

  model.audios = m.audios
    .sort((a, b) => b.bandwidth - a.bandwidth)
    .map((r) => ({
      id: `a:${r.id}:${r.bandwidth}`,
      label: [languageLabel(r.lang) || r.label || 'Audio', audioCodecLabel(r.codecs), formatBitrate(r.bandwidth), channelsLabel(r.channels)].filter(Boolean).join(' · '),
      isDefault: r.role === 'main',
      sizeEst: m.duration ? (r.bandwidth * m.duration) / 8 : 0,
      src: { type: 'dash', mpdUrl: item.url, role: 'audio', repId: r.id, bandwidth: r.bandwidth },
    }));
  const bestAudio = model.audios[0]?.sizeEst || 0;

  model.videos = m.videos
    .sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))
    .map((r) => ({
      id: `v:${r.id}:${r.bandwidth}`,
      height: r.height,
      label: resolutionLabel(r.height, r.fps) || formatBitrate(r.bandwidth),
      detail: [codecLabel(r.codecs), formatBitrate(r.bandwidth)].filter(Boolean).join(' · '),
      sizeEst: m.duration ? (r.bandwidth * m.duration) / 8 + bestAudio : 0,
      src: { type: 'dash', mpdUrl: item.url, role: 'video', repId: r.id, bandwidth: r.bandwidth },
    }));
  return finish(model);
}

function probeMedia(url, kind) {
  return new Promise((resolve) => {
    const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
    el.preload = 'metadata';
    el.muted = true;
    const done = (v) => {
      clearTimeout(timer);
      el.removeAttribute('src');
      try { el.load(); } catch { /* ignore */ }
      resolve(v);
    };
    const timer = setTimeout(() => done(null), 6000);
    el.onloadedmetadata = () => done({ width: el.videoWidth || 0, height: el.videoHeight || 0, duration: el.duration });
    el.onerror = () => done(null);
    el.src = url;
  });
}

async function analyzeDirect(item) {
  let size = item.size || 0;
  if (!size) {
    try {
      const ctrl = new AbortController();
      const r = await fetch(item.url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', signal: ctrl.signal });
      const cr = r.headers.get('content-range');
      size = cr ? Number(cr.split('/')[1]) || 0 : Number(r.headers.get('content-length')) || 0;
      ctrl.abort();
    } catch { /* taille inconnue */ }
  }
  const meta = await probeMedia(item.url, item.kind);
  const ext = extOf(item.url) || (item.mime || '').split('/')[1] || (item.kind === 'audio' ? 'audio' : 'video');
  const model = {
    kind: item.kind,
    typeLabel: ext.toUpperCase().slice(0, 5),
    videos: [],
    audios: [],
    duration: meta && Number.isFinite(meta.duration) ? meta.duration : 0,
    protected: false,
    live: false,
    size,
  };
  const entry = {
    id: item.url,
    height: meta?.height || 0,
    label: meta?.height ? resolutionLabel(meta.height) : 'Fichier unique',
    detail: [meta?.width && meta?.height ? `${meta.width}×${meta.height}` : '', formatBytes(size)].filter(Boolean).join(' · '),
    sizeEst: size,
    src: { type: 'direct', url: item.url, size },
  };
  if (item.kind === 'audio') {
    model.audios.push({ ...entry, label: 'Piste audio' });
  } else model.videos.push(entry);
  return finish(model);
}

function finish(model) {
  model.formats = model.videos.length ? [...VIDEO_FORMATS, 'raw'] : [...AUDIO_FORMATS, 'raw'];
  return model;
}

// Pistes audio séparées compatibles avec la variante vidéo choisie.
export function audiosFor(model, video) {
  if (!model.audios.length) return [];
  if (model.kind === 'hls') {
    if (!video) return model.audios;
    return model.audios.filter((a) => a.group && a.group === video.group);
  }
  if (model.kind === 'dash') return model.audios;
  return video ? [] : model.audios;
}

export function resolveSelection(model, { videoId, audioId, format }) {
  const video = model.videos.find((v) => v.id === videoId) || model.videos[0] || null;
  const tracks = audiosFor(model, video);
  const audio = tracks.find((a) => a.id === audioId) || tracks[0] || null;
  if (FORMATS[format]?.kind === 'audio') {
    return audio ? { video: null, audio } : { video, audio: null };
  }
  return { video, audio };
}

export function selectionSize(model, sel) {
  if (model.kind === 'dash') {
    const audio = sel.audio?.sizeEst || 0;
    if (!sel.video) return audio;
    // sizeEst vidéo inclut déjà la meilleure piste audio : on corrige si une autre piste est choisie.
    const best = model.audios[0]?.sizeEst || 0;
    return sel.video.sizeEst - best + audio;
  }
  return (sel.video?.sizeEst || 0) || (sel.audio?.sizeEst || 0);
}
