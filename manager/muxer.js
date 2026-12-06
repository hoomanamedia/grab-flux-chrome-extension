// Fusion audio+vidéo et conversion de format avec ffmpeg.wasm (exécuté localement, dans un Worker).
// Les entrées sont montées en WORKERFS : ffmpeg les lit directement depuis le disque, sans copie en mémoire.
// Si une tentative fait planter le moteur (certains encodeurs wasm le font), l'instance est recréée
// et la tentative suivante repart d'un état propre.
import { FFmpeg } from '../vendor/ffmpeg/index.js';
import { ffmpegPlans } from '../lib/formats.js';

const MOUNT = '/in';
let instance = null;
let loading = null;
let mounted = null; // { ff, inputs }
const logs = [];

async function getFFmpeg() {
  if (instance) return instance;
  loading ??= (async () => {
    const ff = new FFmpeg();
    ff.on('log', ({ message }) => {
      logs.push(message);
      if (logs.length > 300) logs.shift();
    });
    await ff.load({
      coreURL: chrome.runtime.getURL('vendor/ffmpeg-core/ffmpeg-core.js'),
      wasmURL: chrome.runtime.getURL('vendor/ffmpeg-core/ffmpeg-core.wasm'),
    });
    instance = ff;
    return ff;
  })().finally(() => { loading = null; });
  return loading;
}

export function stopFFmpeg() {
  if (instance) {
    try { instance.terminate(); } catch { /* déjà arrêté */ }
  }
  instance = null;
  mounted = null;
}

async function prepare(inputs) {
  const ff = await getFFmpeg();
  if (mounted?.ff === ff && mounted.inputs === inputs) return ff;
  if (mounted?.ff === ff) await ff.unmount(MOUNT).catch(() => {});
  for (const dir of [MOUNT, '/work']) {
    try { await ff.createDir(dir); } catch { /* existe déjà */ }
  }
  await ff.mount('WORKERFS', { blobs: inputs.map((i) => ({ name: i.name, data: i.file })) }, MOUNT);
  mounted = { ff, inputs };
  return ff;
}

function lastErrorLine() {
  const interesting = logs.filter((l) => /error|invalid|could not|not supported|unsupported|failed|incorrect/i.test(l));
  return (interesting.pop() || '').trim();
}

/**
 * @param {{inputs: {file: Blob, name: string, role: string}[], format: string,
 *          onProgress?: (p:number)=>void, onStage?: (label:string)=>void, signal?: AbortSignal}} opts
 * @returns {Promise<{data: Uint8Array, attempt: string}>}
 */
export async function convert({ inputs, format, onProgress, onStage, signal }) {
  const totalBytes = inputs.reduce((s, i) => s + i.file.size, 0);
  const { out, attempts } = ffmpegPlans(
    format,
    inputs.map((i) => ({ path: `${MOUNT}/${i.name}`, role: i.role })),
    { faststart: totalBytes < 1.2e9 },
  );
  const onAbort = () => stopFFmpeg();
  signal?.addEventListener('abort', onAbort, { once: true });
  const progress = ({ progress: p }) => {
    if (Number.isFinite(p)) onProgress?.(Math.max(0, Math.min(1, p)));
  };
  let lastError = '';

  try {
    for (const attempt of attempts) {
      if (signal?.aborted) throw signal.reason;
      if (!instance) onStage?.('chargement du moteur de conversion');
      const ff = await prepare(inputs);
      onStage?.(attempt.label);
      onProgress?.(0);
      logs.length = 0;
      ff.on('progress', progress);
      try {
        const code = await ff.exec(attempt.args);
        if (signal?.aborted) throw signal.reason;
        if (code === 0) {
          const data = await ff.readFile(out);
          await ff.deleteFile(out).catch(() => {});
          if (data && data.byteLength > 0) return { data, attempt: attempt.label };
        }
        lastError = lastErrorLine() || `code ${code}`;
        await ff.deleteFile(out).catch(() => {});
      } catch (e) {
        if (signal?.aborted) throw signal.reason ?? e;
        const msg = String(e?.message || e);
        lastError = /enlarge memory|out of memory|allocation failed/i.test(msg)
          ? 'mémoire insuffisante dans le navigateur — choisissez le format « Original »'
          : msg;
        stopFFmpeg(); // instance potentiellement corrompue : la tentative suivante repart à neuf
      } finally {
        ff.off('progress', progress);
      }
    }
    throw new Error(`Conversion impossible : ${lastError || 'erreur inconnue'}.`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (mounted && mounted.inputs === inputs) {
      await mounted.ff.unmount(MOUNT).catch(() => {});
      mounted = null;
    }
  }
}
