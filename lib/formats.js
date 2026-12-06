// Formats de sortie et commandes ffmpeg associées.
// Chaque format propose une liste de tentatives, de la plus rapide (copie des flux, sans perte)
// à la plus lourde (réencodage) : la première qui réussit est retenue.

export const FORMATS = {
  mp4:  { label: 'MP4',        note: 'recommandé · sans perte',            ext: 'mp4',  kind: 'video' },
  mkv:  { label: 'MKV',        note: 'sans perte · accepte tous les codecs', ext: 'mkv',  kind: 'video' },
  webm: { label: 'WebM',       note: 'VP8-VP9/Opus · conversion lente si besoin', ext: 'webm', kind: 'video' },
  h264: { label: 'MP4 H.264',  note: 'réencodé · lisible partout (lent)',  ext: 'mp4',  kind: 'video' },
  mp3:  { label: 'MP3',        note: 'audio seul · 320 kb/s',              ext: 'mp3',  kind: 'audio' },
  m4a:  { label: 'M4A',        note: 'audio seul · AAC sans perte si possible', ext: 'm4a', kind: 'audio' },
  raw:  { label: 'Original',   note: 'fichier source tel quel',            ext: null,   kind: 'any' },
};

export const VIDEO_FORMATS = ['mp4', 'mkv', 'webm', 'h264', 'mp3', 'm4a'];
export const AUDIO_FORMATS = ['mp3', 'm4a'];

const H264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
// libvpx-vp9 plante dans ffmpeg.wasm 0.12 (accès mémoire hors limites) : le réencodage WebM utilise VP8.
const VP8 = ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-crf', '10', '-b:v', '8M', '-pix_fmt', 'yuv420p'];

/**
 * @param {string} format  clé de FORMATS (hors « raw »)
 * @param {{path:string, role:'video'|'audio'|'av'}[]} inputs
 * @param {{faststart?: boolean}} opts
 * @returns {{out: string, attempts: {label: string, args: string[]}[]}}
 */
export function ffmpegPlans(format, inputs, { faststart = true } = {}) {
  const f = FORMATS[format];
  if (!f || !f.ext) throw new Error(`Format inconnu : ${format}`);
  const out = `/work/output.${f.ext}`;
  const inArgs = inputs.flatMap((i) => ['-i', i.path]);
  const vi = inputs.findIndex((i) => i.role !== 'audio');
  const ai = inputs.findIndex((i) => i.role === 'audio');

  const vMap = vi >= 0 ? ['-map', `${vi}:v:0?`] : [];
  const aMap = ai >= 0 ? ['-map', `${ai}:a:0?`] : vi >= 0 ? ['-map', `${vi}:a?`] : [];
  const aOne = ai >= 0 ? ['-map', `${ai}:a:0`] : ['-map', `${vi}:a:0`];
  const fs = faststart ? ['-movflags', '+faststart'] : [];
  const av = [...inArgs, ...vMap, ...aMap];
  const a = [...inArgs, ...aOne, '-vn'];

  const plans = {
    mp4: [
      { label: 'copie des flux', args: [...av, '-c', 'copy', ...fs, out] },
      { label: 'copie vidéo + audio AAC', args: [...av, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', ...fs, out] },
      { label: 'réencodage H.264', args: [...av, ...H264, '-c:a', 'aac', '-b:a', '192k', ...fs, out] },
    ],
    mkv: [
      { label: 'copie des flux', args: [...av, '-c', 'copy', out] },
      { label: 'copie vidéo + audio AAC', args: [...av, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', out] },
    ],
    webm: [
      { label: 'copie des flux', args: [...av, '-c', 'copy', out] },
      { label: 'copie vidéo + audio Opus', args: [...av, '-c:v', 'copy', '-c:a', 'libopus', '-b:a', '160k', out] },
      { label: 'réencodage VP8', args: [...av, ...VP8, '-c:a', 'libopus', '-b:a', '160k', out] },
    ],
    h264: [
      { label: 'réencodage H.264', args: [...av, ...H264, '-c:a', 'aac', '-b:a', '192k', ...fs, out] },
    ],
    mp3: [
      { label: 'encodage MP3', args: [...a, '-c:a', 'libmp3lame', '-b:a', '320k', out] },
    ],
    m4a: [
      { label: 'copie audio', args: [...a, '-c:a', 'copy', ...fs, out] },
      { label: 'encodage AAC', args: [...a, '-c:a', 'aac', '-b:a', '256k', ...fs, out] },
    ],
  };
  return { out, attempts: plans[format] };
}
