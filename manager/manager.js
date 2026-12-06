// Gestionnaire de téléchargements : file d'attente, progression, fusion/conversion, enregistrement.
import { parseM3U8, hlsParts, hlsRawExt } from '../lib/hls.js';
import { parseMpd, dashRawExt } from '../lib/dash.js';
import { ensureHeaders, ensureHeadersForAll } from '../lib/headers.js';
import { FORMATS } from '../lib/formats.js';
import { getSettings } from '../lib/settings.js';
import { extOf, fetchText, formatBytes, formatDuration, hostOf } from '../lib/util.js';
import { Decryptor, downloadParts, planDirect, streamToSink } from './downloader.js';
import { createTemp, clearAllTemps } from './store.js';
import { convert, stopFFmpeg } from './muxer.js';

const MAX_ACTIVE = 2;
const FFMPEG_LIMIT = 1.8e9; // au-delà, la conversion en mémoire WebAssembly devient risquée
const ACTIVE = new Set(['preparing', 'downloading', 'processing', 'saving']);

const jobs = [];
const seen = new Set();
const pendingDownloads = new Map(); // downloadId -> { job, url, cleanup }
let ffmpegLock = Promise.resolve();

const $ = (s) => document.querySelector(s);

// ——— Rendu ———

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function buildCard(job) {
  const refs = {};
  refs.fmt = h('div', { class: 'fmt' });
  refs.name = h('div', { class: 'name' });
  refs.meta = h('div', { class: 'meta' });
  refs.acts = h('div', { class: 'acts' });
  refs.fill = h('i');
  refs.bar = h('div', { class: 'bar' }, refs.fill);
  refs.left = h('span');
  refs.right = h('span', { class: 'right num' });
  refs.msg = h('div', { class: 'msg', hidden: true });
  refs.el = h('article', { class: 'job' },
    h('div', { class: 'row1' }, refs.fmt, h('div', { class: 'info' }, refs.name, refs.meta), refs.acts),
    refs.bar,
    h('div', { class: 'status' }, refs.left, refs.right),
    refs.msg);
  job.card = refs;
  job.renderedStatus = null;
  return refs.el;
}

function actionButtons(job) {
  const b = (label, fn, cls = 'btn') => h('button', { class: cls, onclick: fn }, label);
  if (ACTIVE.has(job.status) || job.status === 'queued') return [b('Annuler', () => cancelJob(job))];
  const out = [];
  if (job.status === 'done' && job.downloadIds.length) {
    out.push(b('Afficher', () => chrome.downloads.show(job.downloadIds[0]), 'btn primary'));
  }
  if (job.status === 'error' || job.status === 'canceled') out.push(b('Réessayer', () => retryJob(job), 'btn primary'));
  out.push(b('Retirer', () => removeJob(job)));
  return out;
}

function renderJob(job) {
  const c = job.card;
  if (!c) return;
  const fmt = FORMATS[job.effectiveFormat || job.format];
  c.el.className = `job ${ACTIVE.has(job.status) ? 'active' : job.status}`;
  c.fmt.textContent = (fmt?.ext || job.rawExt || 'src').toUpperCase().slice(0, 4);
  c.name.textContent = job.filename;
  c.name.title = job.filename;
  c.meta.replaceChildren(...[
    job.quality, FORMATS[job.format]?.label, hostOf(job.pageUrl),
    job.duration ? formatDuration(job.duration) : '',
    job.finalSize ? formatBytes(job.finalSize) : (job.sizeEst ? `≈ ${formatBytes(job.sizeEst)}` : ''),
  ].filter(Boolean).map((t) => h('span', {}, t)));

  if (job.renderedStatus !== job.status) {
    c.acts.replaceChildren(...actionButtons(job));
    job.renderedStatus = job.status;
  }

  const indeterminate = ACTIVE.has(job.status) && (job.progress == null);
  c.bar.classList.toggle('indeterminate', indeterminate);
  const pct = job.status === 'done' ? 1 : (job.progress || 0);
  c.fill.style.width = `${(pct * 100).toFixed(1)}%`;

  c.left.textContent = job.phase || '';
  const right = [];
  if (job.status === 'downloading') {
    if (job.progress != null) right.push(`${Math.floor(job.progress * 100)} %`);
    if (job.bytes) right.push(formatBytes(job.bytes));
    if (job.speed) right.push(`${formatBytes(job.speed)}/s`);
    if (job.eta) right.push(`reste ${formatDuration(job.eta)}`);
  } else if (job.status === 'processing' && job.progress != null) {
    right.push(`${Math.floor(job.progress * 100)} %`);
  }
  c.right.textContent = right.join(' · ');

  const msg = job.error || job.warning;
  c.msg.hidden = !msg;
  c.msg.className = `msg ${job.error ? 'err' : 'warn'}`;
  c.msg.textContent = msg || '';
}

let renderQueued = false;
function scheduleRender(job) {
  if (job) job.dirty = true;
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    for (const j of jobs) if (j.dirty) { j.dirty = false; renderJob(j); }
    renderSummary();
  }, 150);
}

function renderSummary() {
  const active = jobs.filter((j) => ACTIVE.has(j.status));
  const queued = jobs.filter((j) => j.status === 'queued');
  const done = jobs.filter((j) => j.status === 'done');
  $('#summary').hidden = !jobs.length;
  $('#empty').hidden = jobs.length > 0;
  $('#clearBtn').hidden = !jobs.some((j) => ['done', 'error', 'canceled'].includes(j.status));
  $('#sumActive').textContent = active.length;
  $('#sumQueued').textContent = queued.length;
  $('#sumDone').textContent = done.length;
  const speed = active.reduce((s, j) => s + (j.status === 'downloading' ? j.speed || 0 : 0), 0);
  $('#sumSpeed').textContent = speed ? `${formatBytes(speed)}/s` : '—';

  const withProgress = active.filter((j) => j.progress != null);
  if (withProgress.length) {
    const avg = withProgress.reduce((s, j) => s + j.progress, 0) / withProgress.length;
    document.title = `${Math.floor(avg * 100)} % · Téléchargements · GrabFlux`;
  } else {
    document.title = active.length ? 'En cours · Téléchargements · GrabFlux' : 'Téléchargements · GrabFlux';
  }
}

// ——— File d'attente ———

function addJob(spec) {
  if (seen.has(spec.id)) return;
  seen.add(spec.id);
  const job = { ...spec, status: 'queued', phase: 'En attente', progress: 0, downloadIds: [], temps: [] };
  jobs.unshift(job);
  $('#jobs').prepend(buildCard(job));
  scheduleRender(job);
}

function pump() {
  let running = jobs.filter((j) => ACTIVE.has(j.status)).length;
  const queued = jobs.filter((j) => j.status === 'queued').reverse(); // plus ancien d'abord
  for (const job of queued) {
    if (running >= MAX_ACTIVE) break;
    running++;
    runJob(job).finally(pump);
  }
  scheduleRender();
}

let ingesting = Promise.resolve();
function ingest() {
  ingesting = ingesting.then(async () => {
    const all = await chrome.storage.session.get(null);
    const entries = Object.entries(all).filter(([k]) => k.startsWith('job:'));
    if (!entries.length) return;
    await chrome.storage.session.remove(entries.map(([k]) => k));
    entries.map(([, v]) => v).sort((a, b) => a.createdAt - b.createdAt).forEach(addJob);
    pump();
  }).catch((e) => console.error(e));
}

function cancelJob(job) {
  if (job.status === 'queued') {
    job.status = 'canceled';
    job.phase = 'Annulé';
    scheduleRender(job);
    return;
  }
  job.ctrl?.abort(new DOMException('Annulé', 'AbortError'));
}

function retryJob(job) {
  Object.assign(job, { status: 'queued', phase: 'En attente', progress: 0, error: null, warning: null, bytes: 0, speed: 0, eta: null, downloadIds: [], finalSize: 0, effectiveFormat: null });
  scheduleRender(job);
  pump();
}

function removeJob(job) {
  if (ACTIVE.has(job.status)) cancelJob(job);
  const i = jobs.indexOf(job);
  if (i >= 0) jobs.splice(i, 1);
  job.card?.el.remove();
  scheduleRender();
}

// ——— Résolution des pistes ———

async function resolveTrack(src, role, job, signal) {
  let parts;
  let ext;
  if (src.type === 'hls') {
    await ensureHeaders(src.url, job.referer);
    let pl = parseM3U8(await fetchText(src.url, { signal }), src.url);
    if (pl.type === 'master') {
      const best = [...pl.variants].sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))[0];
      await ensureHeaders(best.url, job.referer);
      pl = parseM3U8(await fetchText(best.url, { signal }), best.url);
    }
    if (pl.protected) throw new Error('Ce flux est protégé par DRM : téléchargement impossible.');
    if (!pl.segments.length) throw new Error('La playlist ne contient aucun segment.');
    parts = hlsParts(pl);
    ext = hlsRawExt(pl, role);
  } else if (src.type === 'dash') {
    await ensureHeaders(src.mpdUrl, job.referer);
    const m = parseMpd(await fetchText(src.mpdUrl, { signal }), src.mpdUrl);
    if (m.protected) throw new Error('Ce flux est protégé par DRM : téléchargement impossible.');
    const list = src.role === 'audio' ? m.audios : m.videos;
    const rep = list.find((r) => r.id === src.repId && r.bandwidth === src.bandwidth) || list.find((r) => r.id === src.repId);
    if (!rep) throw new Error('Qualité introuvable dans le manifeste (il a peut-être changé). Relancez l’analyse.');
    parts = rep.parts;
    ext = dashRawExt(rep, role);
  } else {
    parts = [{ url: src.url }];
    ext = extOf(src.url);
  }

  // Un fichier unique (MP4 direct, DASH SegmentBase…) est découpé en plages parallèles si possible.
  if (parts.length === 1 && !parts[0].range && !parts[0].key) {
    const url = parts[0].url;
    await ensureHeaders(url, job.referer);
    const plan = await planDirect(url, signal);
    const finalExt = (['mp4', 'm4v', 'webm', 'mov', 'mkv', 'flv', 'ogv', '3gp', 'mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba', 'avi', 'wmv'].includes(ext) ? ext : '')
      || plan.mimeExt || (role === 'audio' ? 'm4a' : 'mp4');
    return { role, url, ext: finalExt, whole: true, ...plan };
  }
  return { role, parts, ext };
}

// ——— Exécution d'un job ———

class Meter {
  constructor() { this.samples = []; }
  add(n) {
    const t = performance.now();
    this.samples.push([t, n]);
    while (this.samples.length > 2 && t - this.samples[0][0] > 5000) this.samples.shift();
  }
  rate() {
    if (this.samples.length < 2) return 0;
    const span = (performance.now() - this.samples[0][0]) / 1000;
    const sum = this.samples.reduce((s, x) => s + x[1], 0);
    return span > 0.3 ? Math.max(0, sum / span) : 0;
  }
}

function describeError(e) {
  if (e?.name === 'AbortError') return null;
  const m = String(e?.message || e);
  if (/Failed to fetch|NetworkError|network/i.test(m)) return 'Connexion au serveur impossible. Vérifiez votre réseau, relancez la lecture de la vidéo puis réessayez.';
  return m;
}

const withFFmpeg = (fn) => {
  const run = ffmpegLock.then(fn);
  ffmpegLock = run.catch(() => {});
  return run;
};

async function saveFile(job, blob, name, settings, cleanup) {
  const url = URL.createObjectURL(blob);
  const filename = settings.subfolder ? `${settings.subfolder}/${name}` : name;
  const id = await chrome.downloads.download({ url, filename, saveAs: settings.saveAs, conflictAction: 'uniquify' });
  job.downloadIds.push(id);
  return new Promise((resolve) => {
    pendingDownloads.set(id, { job, url, cleanup, resolve });
  });
}

chrome.downloads.onChanged.addListener((d) => {
  const p = pendingDownloads.get(d.id);
  const state = d.state?.current;
  if (!p || (state !== 'complete' && state !== 'interrupted')) return;
  pendingDownloads.delete(d.id);
  URL.revokeObjectURL(p.url);
  Promise.resolve(p.cleanup?.()).catch(() => {});
  if (state === 'interrupted') {
    p.job.warning = d.error?.current === 'USER_CANCELED'
      ? 'Enregistrement annulé.'
      : `Enregistrement interrompu (${d.error?.current || 'erreur inconnue'}).`;
  }
  p.resolve(state);
});

async function runJob(job) {
  job.ctrl = new AbortController();
  const { signal } = job.ctrl;
  const settings = await getSettings();
  const set = (patch) => { Object.assign(job, patch); scheduleRender(job); };
  const temps = [];

  try {
    set({ status: 'preparing', phase: 'Analyse des flux…', progress: null, error: null, warning: null });
    const tracks = [];
    if (job.video) tracks.push(await resolveTrack(job.video, 'video', job, signal));
    if (job.audio) tracks.push(await resolveTrack(job.audio, 'audio', job, signal));
    if (!tracks.length) throw new Error('Rien à télécharger.');

    await ensureHeadersForAll(tracks.flatMap((t) => (t.parts ? t.parts.map((p) => p.url) : [t.url])), job.referer);
    const keyUrls = tracks.flatMap((t) => (t.parts || []).filter((p) => p.key).map((p) => p.key.uri));
    if (keyUrls.length) await ensureHeadersForAll(keyUrls, job.referer);

    // — Téléchargement —
    const totalParts = tracks.reduce((s, t) => s + (t.parts ? t.parts.length : 1), 0);
    const knownBytes = tracks.every((t) => t.size) ? tracks.reduce((s, t) => s + t.size, 0) : 0;
    let doneParts = 0;
    let bytes = 0;
    const meter = new Meter();
    const started = performance.now();
    const decryptor = new Decryptor(signal);
    const tick = () => {
      const progress = knownBytes ? bytes / knownBytes : totalParts > 1 ? doneParts / totalParts : null;
      const elapsed = (performance.now() - started) / 1000;
      const eta = progress > 0.02 && progress < 1 ? (elapsed / progress) * (1 - progress) : null;
      set({ bytes, speed: meter.rate(), progress: progress == null ? null : Math.min(1, progress), eta });
    };
    set({ status: 'downloading', phase: 'Téléchargement' });

    for (const t of tracks) {
      if (tracks.length > 1) set({ phase: t.role === 'audio' ? 'Téléchargement de l’audio' : 'Téléchargement de la vidéo' });
      const temp = await createTemp(`${job.id}-${t.role}.${t.ext}`);
      temps.push(temp);
      const onBytes = (n) => { bytes += n; meter.add(n); tick(); };
      if (t.stream) {
        await streamToSink(t.url, temp, { signal, onBytes });
      } else {
        await downloadParts(t.parts, temp, {
          concurrency: settings.concurrency,
          signal,
          decryptor,
          onBytes,
          onPart: () => { doneParts++; tick(); },
        });
      }
      await temp.close();
      t.file = await temp.file();
      if (!t.file.size) throw new Error('Le serveur a renvoyé un fichier vide.');
    }
    set({ progress: 1, speed: 0, eta: null });

    // — Conversion / fusion —
    let format = job.format;
    const inputBytes = tracks.reduce((s, t) => s + t.file.size, 0);
    const single = tracks.length === 1 ? tracks[0] : null;
    const target = FORMATS[format];
    const cleanupInputs = () => Promise.all(temps.map((x) => x.remove()));

    if (format !== 'raw' && single?.whole && target.kind === 'video' && format !== 'h264' && single.ext === target.ext) {
      format = 'raw'; // fichier complet déjà dans le bon conteneur : ffmpeg inutile
    }
    if (format !== 'raw' && inputBytes > FFMPEG_LIMIT) {
      format = 'raw';
      job.warning = `Fichier trop volumineux (${formatBytes(inputBytes)}) pour être converti dans le navigateur : les sources ont été enregistrées telles quelles (lisibles avec VLC).`;
    }
    job.effectiveFormat = format;

    if (format === 'raw') {
      set({ status: 'saving', phase: 'Enregistrement…', progress: null });
      job.finalSize = inputBytes;
      const results = await Promise.all(tracks.map((t, i) => {
        const suffix = tracks.length > 1 ? (t.role === 'audio' ? ' (audio)' : ' (vidéo)') : '';
        return saveFile(job, t.file, `${job.filename}${suffix}.${t.ext}`, settings, () => temps[i].remove());
      }));
      job.rawExt = tracks[0].ext;
      finishSaved(job, results);
      return;
    }

    set({ status: 'processing', phase: 'En attente du moteur de conversion…', progress: null });
    const { data, attempt } = await withFFmpeg(() => {
      if (signal.aborted) throw signal.reason;
      return convert({
        inputs: tracks.map((t) => ({
          file: t.file,
          name: `${t.role}.${t.ext}`,
          role: t.role === 'video' && tracks.length === 1 ? 'av' : t.role,
        })),
        format,
        signal,
        onStage: (label) => set({ phase: label.charAt(0).toUpperCase() + label.slice(1) + '…' }),
        onProgress: (p) => set({ progress: p }),
      });
    });
    await cleanupInputs();
    if (/réencodage|encodage/.test(attempt) && !['h264', 'mp3'].includes(format)) {
      job.warning = `Les codecs d’origine n’étaient pas compatibles avec ${target.label} : la vidéo a été convertie (${attempt}).`;
    }

    set({ status: 'saving', phase: 'Enregistrement…', progress: null });
    const blob = new Blob([data], { type: mimeOf(target.ext) });
    job.finalSize = blob.size;
    const result = await saveFile(job, blob, `${job.filename}.${target.ext}`, settings, null);
    finishSaved(job, [result]);
  } catch (e) {
    await Promise.all(temps.map((t) => t.abort?.().then(() => t.remove()).catch(() => {})));
    if (signal.aborted) {
      set({ status: 'canceled', phase: 'Annulé', speed: 0, eta: null });
    } else {
      console.error(e);
      set({ status: 'error', phase: 'Échec', error: describeError(e), speed: 0, eta: null });
    }
  }
}

function finishSaved(job, states) {
  const ok = states.some((s) => s === 'complete');
  Object.assign(job, ok
    ? { status: 'done', phase: 'Terminé', progress: 1 }
    : { status: 'error', phase: 'Non enregistré', error: job.warning || 'Le fichier n’a pas été enregistré.', warning: null });
  scheduleRender(job);
}

function mimeOf(ext) {
  return ({ mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4' })[ext] || 'application/octet-stream';
}

// ——— Démarrage ———

$('#clearBtn').addEventListener('click', () => {
  for (const j of [...jobs]) if (['done', 'error', 'canceled'].includes(j.status)) removeJob(j);
});

window.addEventListener('beforeunload', (e) => {
  if (jobs.some((j) => ACTIVE.has(j.status) || j.status === 'queued')) {
    e.preventDefault();
    e.returnValue = '';
  }
});
window.addEventListener('pagehide', () => stopFFmpeg());

chrome.storage.session.onChanged.addListener((changes) => {
  if (Object.entries(changes).some(([k, c]) => k.startsWith('job:') && c.newValue)) ingest();
});

(async () => {
  await clearAllTemps();
  renderSummary();
  ingest();
})();
